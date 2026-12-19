#!/usr/bin/env node
// ST-ACP（SillyTavern Google Antigravity ACP 插件）端到端自动化测试（零外部依赖）。
//
// 覆盖范围：
//   1. server-plugin/index.mjs 路由注册（模拟 Express Router）+ 按用户隔离 + 绝不暴露 /v1/chat/completions
//   2. 无浏览器授权码登录流（agy acp --login）→ models → status + 60s 额度缓存命中与 forceQuota 刷新
//   3. 前端 acp-bridge-core.js 透明 fetch 拦截器：
//      - 非 ACP 的普通 API 与其他 Custom URL 100% 原样透传
//      - https://antigravity-acp.local 的 /api/backends/chat-completions/status 拉取真实 ACP 模型列表
//      - 流式 /api/backends/chat-completions/generate 还原 reasoning_content + content + usage + [DONE]
//      - 非流式 generate 还原 choices[0].message.content + reasoning_content
//      - 会话复用（续聊）与编辑/Swipe 分叉自动重建
//      - 合规护栏：默认拦截 quiet 后台请求、放行 Test Message、开启 allowQuietTasks 后放行
//      - AbortSignal 触发原生 session/cancel

import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import plugin from '../server-plugin/index.mjs';
import { createSummaryFilter, extractStoryBody } from '../server-plugin/acp-turn-summary.mjs';
import {
    ACP_PROMPT_TOO_LARGE_ERROR_CODE,
    computeNextConfirmedPrefix,
    countBodyHan,
    planAcpPromptChunks,
    planAcpTurn,
    resolveTurnUsage
} from '../server-plugin/acp-message-adapter.mjs';
import { AcpRuntimeBridge, sanitizeLogText, normalizeQuotaFraction } from '../server-plugin/acp-runtime.mjs';
import { AcpUsageLedger } from '../server-plugin/acp-usage-ledger.mjs';
import {
    ACP_SENTINEL_URL,
    ROLLOVER_SUMMARY_MARKER,
    buildRolloverSummaryMessages,
    collectRolloverPlan,
    createStAcpFetchInterceptor,
    injectRolloverSummaryIntoMessages,
    isAcpSentinelUrl,
    isTestMessageRequest,
    stripRolloverThinkingArtifacts
} from '../client-extension/acp-bridge-core.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
let passed = 0;
let failed = 0;

const check = (label, fn) => {
    try {
        fn();
        passed += 1;
        console.log(`  ✓ ${label}`);
    } catch (error) {
        failed += 1;
        console.error(`  ✗ ${label}\n      ${error?.message || error}`);
    }
};

const checkAsync = async (label, fn) => {
    try {
        await fn();
        passed += 1;
        console.log(`  ✓ ${label}`);
    } catch (error) {
        failed += 1;
        console.error(`  ✗ ${label}\n      ${error?.message || error}`);
    }
};

// 轻量 Express Router 适配器（仅用于零依赖测试）
const createMockExpressRouter = () => {
    const routes = [];
    const register = (method, routePath, handler) => {
        routes.push({ method: method.toUpperCase(), path: routePath, handler });
    };
    return {
        routes,
        get: (p, h) => register('GET', p, h),
        post: (p, h) => register('POST', p, h),
        async dispatch(req, res, basePath) {
            const url = new URL(req.url || '/', 'http://127.0.0.1');
            if (!url.pathname.startsWith(basePath)) return false;
            const subPath = url.pathname.slice(basePath.length) || '/';
            const match = routes.find(r => r.method === req.method && r.path === subPath);
            if (!match) return false;

            const query = {};
            for (const [k, v] of url.searchParams.entries()) query[k] = v;
            req.query = query;
            req.user = { handle: String(req.headers['x-test-user'] || 'default-user') };

            if (req.method === 'POST') {
                const chunks = [];
                for await (const chunk of req) chunks.push(chunk);
                const raw = Buffer.concat(chunks).toString('utf8');
                req.body = raw ? JSON.parse(raw) : {};
            }

            let statusCode = 200;
            const extraHeaders = {};
            res.set = (k, v) => { extraHeaders[k] = v; return res; };
            res.status = (code) => { statusCode = code; return res; };
            res.json = (obj) => {
                const text = JSON.stringify(obj);
                res.writeHead(statusCode, {
                    'Content-Type': 'application/json; charset=utf-8',
                    'Content-Length': Buffer.byteLength(text),
                    ...extraHeaders
                });
                res.end(text);
                return res;
            };

            await match.handler(req, res);
            return true;
        }
    };
};

const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'st-acp-test-'));
const mockAcpScript = path.join(tmpDir, 'mock-acp.mjs');
const mockLoginScript = path.join(tmpDir, 'mock-login.mjs');
const usageCounterFile = path.join(tmpDir, 'usage-count.txt');
const promptLogFile = path.join(tmpDir, 'prompt-log.jsonl');
const rpcLogFile = path.join(tmpDir, 'rpc-log.jsonl');
await fs.writeFile(usageCounterFile, '0', 'utf8');
await fs.writeFile(promptLogFile, '', 'utf8');
await fs.writeFile(rpcLogFile, '', 'utf8');

await fs.writeFile(mockAcpScript, `
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';

const home = process.env.HOME || process.env.USERPROFILE || '';
const flagFile = path.join(home, '.gemini', 'mock-authed');
const mockSessionsFile = path.join(home, '.gemini', 'mock-sessions.json');
const usageCounterFile = ${JSON.stringify(usageCounterFile)};
const promptLogFile = ${JSON.stringify(promptLogFile)};
const rpcLogFile = ${JSON.stringify(rpcLogFile)};

const readMockSessions = () => {
    try { return JSON.parse(fs.readFileSync(mockSessionsFile, 'utf8')); } catch { return { seq: 1, map: {} }; }
};
const writeMockSessions = (data) => {
    fs.mkdirSync(path.dirname(mockSessionsFile), { recursive: true });
    fs.writeFileSync(mockSessionsFile, JSON.stringify(data), 'utf8');
};

if (process.argv.includes('usage') && process.argv.includes('--json')) {
    const count = Number(fs.readFileSync(usageCounterFile, 'utf8')) + 1;
    fs.writeFileSync(usageCounterFile, String(count), 'utf8');
    process.stdout.write(JSON.stringify({
        command: {
            data: {
                groups: [{
                    name: 'Gemini',
                    buckets: [
                        { id: '5h', name: '5h', window: '5h', remaining_fraction: 0.85, reset_time: '2026-12-06T18:00:00Z' },
                        { id: 'weekly', name: 'weekly', window: 'weekly', remaining_fraction: 0.92, reset_time: '2026-12-13T00:00:00Z' }
                    ]
                }]
            }
        }
    }) + '\\n');
    process.exit(0);
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n');
const sessions = new Map();
let activeTimer = null;

rl.on('line', (line) => {
    if (!line.trim()) return;
    const msg = JSON.parse(line);
    if (msg.method === 'initialize') {
        return send({
            jsonrpc: '2.0',
            id: msg.id,
            result: {
                protocolVersion: 1,
                agentInfo: { name: 'Mock Antigravity ACP', version: '1.5.24' },
                agentCapabilities: { promptCapabilities: { image: true }, auth: { logout: true } },
                authMethods: [{ id: 'oauth-personal', name: 'Google Personal' }]
            }
        });
    }
    if (msg.method === 'authenticate') {
        return send({
            jsonrpc: '2.0',
            id: msg.id,
            error: { code: -32000, message: 'No browser is available in headless container' }
        });
    }
    if (msg.method === 'logout') {
        try { fs.unlinkSync(flagFile); } catch {}
        return send({ jsonrpc: '2.0', id: msg.id, result: {} });
    }
    if (msg.method === 'session/new') {
        if (!fs.existsSync(flagFile)) {
            return send({ jsonrpc: '2.0', id: msg.id, error: { code: -32000, message: 'Authentication required' } });
        }
        const persisted = readMockSessions();
        const sid = 'sess-' + (persisted.seq++);
        persisted.map[sid] = { modelId: 'gemini-4-neon-high', turns: 0 };
        writeMockSessions(persisted);
        sessions.set(sid, { modelId: 'gemini-4-neon-high', turns: 0 });
        return send({
            jsonrpc: '2.0',
            id: msg.id,
            result: {
                sessionId: sid,
                models: {
                    currentModelId: 'gemini-4-neon-high',
                    availableModels: [
                        { modelId: 'gemini-4-neon-high', name: 'Gemini 4 Neon (High)' },
                        { modelId: 'claude-sonnet-4-6', name: 'Claude Sonnet 4.6' }
                    ]
                },
                configOptions: [{ id: 'thought_level', options: [{ value: 'low' }, { value: 'high' }] }],
                _meta: { antigravity: { tier: { id: 'pro', name: 'Google AI Pro' } } }
            }
        });
    }
    if (msg.method === 'session/resume') {
        const sid = msg.params.sessionId;
        fs.appendFileSync(rpcLogFile, JSON.stringify({ method: 'session/resume', sid }) + '\\n', 'utf8');
        const persisted = readMockSessions();
        if (!persisted.map[sid]) {
            return send({ jsonrpc: '2.0', id: msg.id, error: { code: -32004, message: 'Session not found' } });
        }
        sessions.set(sid, { modelId: 'gemini-4-neon-high', turns: persisted.map[sid].turns || 0 });
        return send({
            jsonrpc: '2.0',
            id: msg.id,
            result: {
                sessionId: sid,
                models: {
                    currentModelId: 'gemini-4-neon-high',
                    availableModels: [
                        { modelId: 'gemini-4-neon-high', name: 'Gemini 4 Neon (High)' },
                        { modelId: 'claude-sonnet-4-6', name: 'Claude Sonnet 4.6' }
                    ]
                },
                configOptions: [{ id: 'thought_level', options: [{ value: 'low' }, { value: 'high' }] }]
            }
        });
    }
    if (msg.method === 'session/set_model') {
        const sid = msg.params.sessionId;
        const s = sessions.get(sid);
        if (s) s.modelId = msg.params.modelId;
        fs.appendFileSync(rpcLogFile, JSON.stringify({ method: 'session/set_model', sid, modelId: msg.params.modelId }) + '\\n', 'utf8');
        return send({ jsonrpc: '2.0', id: msg.id, result: {} });
    }
    if (msg.method === 'session/set_config_option') {
        return send({ jsonrpc: '2.0', id: msg.id, result: { configOptions: [{ id: 'thought_level', options: [{ value: 'low' }, { value: 'high' }] }] } });
    }
    if (msg.method === 'session/close') {
        sessions.delete(msg.params.sessionId);
        return send({ jsonrpc: '2.0', id: msg.id, result: {} });
    }
    if (msg.method === 'session/cancel') {
        if (activeTimer) {
            clearTimeout(activeTimer.timer);
            const id = activeTimer.id;
            activeTimer = null;
            send({ jsonrpc: '2.0', id, result: { stopReason: 'cancelled' } });
        }
        return;
    }
    if (msg.method === 'session/prompt') {
        const sid = msg.params.sessionId;
        const promptText = String(msg.params.prompt?.[0]?.text || '');
        fs.appendFileSync(promptLogFile, JSON.stringify({ sid, promptText }) + '\\n', 'utf8');
        if (promptText.includes('SLOW_CANCEL_TEST')) {
            send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'agent_thought_chunk', content: { text: '思考中...' } } } });
            activeTimer = {
                id: msg.id,
                timer: setTimeout(() => {
                    activeTimer = null;
                    send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
                }, 5000)
            };
            return;
        }
        if (promptText.startsWith('[上下文分片 ') && !promptText.includes('最后部分]')) {
            send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'agent_thought_chunk', content: { text: '前置分片思考_应隐藏' } } } });
            send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'agent_message_chunk', content: { text: '已收到' } } } });
            return send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
        }
        send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'usage_update', used: 42000, size: 1000000 } } });
        send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'agent_thought_chunk', content: { text: '分析角色设定...' } } } });
        send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'agent_message_chunk', content: { text: '你好，旅人！' } } } });
        send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'agent_message_chunk', content: { text: '欢迎来到酒馆。' } } } });
        return send({
            jsonrpc: '2.0',
            id: msg.id,
            result: {
                stopReason: 'end_turn',
                usage: { inputTokens: 120, outputTokens: 25, cachedReadTokens: 60, thoughtTokens: 15, totalTokens: 205 }
            }
        });
    }
});
`, 'utf8');

await fs.writeFile(mockLoginScript, `
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';

const home = process.env.HOME || process.env.USERPROFILE || '';
const flagFile = path.join(home, '.gemini', 'mock-authed');
process.stdout.write('Open this link:\\nhttps://accounts.google.com/o/oauth2/auth?client_id=mock&state=abc\\nPaste code:\\n');
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.once('line', (line) => {
    if (String(line || '').trim() === 'MOCK_CODE_OK') {
        fs.mkdirSync(path.dirname(flagFile), { recursive: true });
        fs.writeFileSync(flagFile, '1', 'utf8');
        process.exit(0);
    }
    process.stderr.write('invalid code\\n');
    process.exit(1);
});
`, 'utf8');

const router = createMockExpressRouter();
await plugin.init(router, {
    acpRoot: path.join(tmpDir, 'acp-data'),
    log: () => {},
    bridgeFactory: (opts) => {
        const bridge = new AcpRuntimeBridge({
            ...opts,
            binary: process.execPath,
            args: [mockAcpScript],
            loginArgs: [mockLoginScript],
            enableUsageCli: true,
            quotaCacheTtlMs: 60_000
        });
        // 测试中模拟 `agy usage --json` 调用 mockAcpScript
        const origExec = bridge._probeQuotaSummary.bind(bridge);
        bridge._probeQuotaSummary = async ({ force = false } = {}) => {
            const now = Date.now();
            if (!force && bridge.cachedQuota !== null && bridge.quotaCacheTtlMs > 0 && (now - bridge.lastQuotaAt < bridge.quotaCacheTtlMs)) {
                return bridge.cachedQuota;
            }
            const { execFile } = await import('node:child_process');
            return await new Promise((resolve) => {
                execFile(process.execPath, [mockAcpScript, 'usage', '--json'], { env: bridge._buildChildEnv() }, (err, stdout) => {
                    if (err || !stdout) return resolve(null);
                    const groups = JSON.parse(stdout).command.data.groups.map(g => ({
                        name: g.name,
                        buckets: g.buckets.map(b => ({
                            id: b.id,
                            name: b.name,
                            window: b.window,
                            remainingFraction: b.remaining_fraction,
                            resetTime: b.reset_time
                        }))
                    }));
                    bridge.cachedQuota = groups;
                    bridge.lastQuotaAt = Date.now();
                    resolve(groups);
                });
            });
        };
        void origExec;
        return bridge;
    }
});

let passthroughCalls = 0;
const server = http.createServer(async (req, res) => {
    const handled = await router.dispatch(req, res, '/api/plugins/antigravity-acp');
    if (handled) return;
    if (req.url === '/api/backends/chat-completions/generate' || req.url === '/api/backends/chat-completions/status') {
        passthroughCalls += 1;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ passthrough: true, url: req.url }));
        return;
    }
    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'not found' }));
});

await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const port = server.address().port;
const baseUrl = `http://127.0.0.1:${port}`;

try {
    console.log('\n[1] 插件元信息、隔离与合规则检验');
    check('插件 info 字段符合 SillyTavern 1.19 规范', () => {
        assert.equal(plugin.info.id, 'antigravity-acp');
        assert.ok(plugin.info.name && plugin.info.description);
        assert.ok(isAcpSentinelUrl(ACP_SENTINEL_URL));
        assert.ok(!isAcpSentinelUrl('https://api.openai.com/v1'));
        assert.ok(isTestMessageRequest({ type: 'quiet', messages: [{ role: 'user', content: 'Hi' }] }));
        assert.ok(!isTestMessageRequest({ type: 'quiet', messages: [{ role: 'system', content: 'Summarize chat' }, { role: 'user', content: '...' }] }));
    });

    await checkAsync('绝不暴露 OpenAI /v1/chat/completions 代理端点', async () => {
        const r = await fetch(`${baseUrl}/api/plugins/antigravity-acp/v1/chat/completions`, { method: 'POST' });
        assert.equal(r.status, 404);
    });

    console.log('\n[2] 无浏览器授权码登录、多用户隔离与 60s 额度缓存');
    await checkAsync('未登录状态识别 + 两步官方授权码登录成功', async () => {
        const s0 = await (await fetch(`${baseUrl}/api/plugins/antigravity-acp/status?quota=0`)).json();
        assert.equal(s0.status, 'unauthenticated');
        assert.equal(s0.authenticated, false);
        const saved = await (await fetch(baseUrl + '/api/plugins/antigravity-acp/proxy', {
            method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ proxy: 'socks5://u:private123@localhost:1080' })
        })).json();
        assert.equal(saved.proxyProtocol, 'socks5');
        assert.doesNotMatch(JSON.stringify(saved), /private123/);
        assert.equal(saved.proxyEnabled, true);
        const off = await (await fetch(baseUrl + '/api/plugins/antigravity-acp/proxy', {
            method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ enabled: false })
        })).json();
        assert.equal(off.proxyProtocol, 'socks5');
        assert.equal(off.proxyEnabled, false);

        const step1 = await (await fetch(`${baseUrl}/api/plugins/antigravity-acp/auth/login`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ methodId: 'oauth-personal' })
        })).json();
        assert.equal(step1.needsCodeInput, true);
        assert.ok(step1.authUrl.startsWith('https://accounts.google.com/o/oauth2/auth'));

        const step2 = await (await fetch(`${baseUrl}/api/plugins/antigravity-acp/auth/complete`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ loginSessionId: step1.loginSessionId, codeOrUrl: 'MOCK_CODE_OK' })
        })).json();
        assert.equal(step2.ok, true);
        assert.equal(step2.status.authenticated, true);
        assert.equal(step2.status.tier.name, 'Google AI Pro');
        assert.equal(step2.status.quota, null);
        assert.doesNotMatch(sanitizeLogText('switch alice@example.org to user%40example.org accountId=secret loginSessionId=secret 4/secret https://accounts.google.com/auth?state=secret'), /alice|example|secret/);
    });

    await checkAsync('多用户按 handle 严格隔离（user-b 未登录不受 default-user 影响）', async () => {
        const sb = await (await fetch(`${baseUrl}/api/plugins/antigravity-acp/status?quota=0`, {
            headers: { 'x-test-user': 'user-b' }
        })).json();
        assert.equal(sb.status, 'unauthenticated');
        assert.equal(sb.authenticated, false);
        assert.equal(sb.proxyProtocol, '');
    });

    await checkAsync('额度查询命中 60s TTL 缓存，forceQuota=1 才重新拉起 CLI', async () => {
        assert.equal(await fs.readFile(usageCounterFile, 'utf8'), '0');
        const s1 = await (await fetch(`${baseUrl}/api/plugins/antigravity-acp/status?quota=1`)).json();
        assert.equal(s1.quota[0].buckets[0].remainingFraction, 0.85);
        assert.equal(s1.quotaSource, 'agy-usage-cli');
        await fetch(`${baseUrl}/api/plugins/antigravity-acp/status?quota=1`);
        const afterCached = Number(await fs.readFile(usageCounterFile, 'utf8'));
        assert.equal(afterCached, 1, 'TTL 有效期内不应重复执行 agy usage --json');

        await fetch(`${baseUrl}/api/plugins/antigravity-acp/status?quota=1&forceQuota=1`);
        const afterForced = Number(await fs.readFile(usageCounterFile, 'utf8'));
        assert.equal(afterForced, 2, 'forceQuota=1 应强制刷新额度');
    });

    console.log('\n[3] SillyTavern 前端透明 fetch 拦截器兼容测试');
    let allowQuietTasks = false;
    const sessionEvents = [];
    const baseFetch = (input, init) => {
        const raw = typeof input === 'string' ? input : input.url;
        const target = raw.startsWith('/') ? `${baseUrl}${raw}` : raw;
        return fetch(target, init);
    };
    const stFetch = createStAcpFetchInterceptor({
        originalFetch: baseFetch,
        getSettings: () => ({ allowQuietTasks, defaultReasoningEffort: 'high' }),
        getConversationKey: () => 'char::1::chat-main',
        onSessionEvent: (ev) => sessionEvents.push(ev)
    });

    await checkAsync('普通 Custom URL 与 OpenAI 请求 100% 原样透传', async () => {
        const res1 = await stFetch('/api/backends/chat-completions/generate', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ chat_completion_source: 'custom', custom_url: 'https://api.deepseek.com/v1', messages: [{ role: 'user', content: 'hi' }] })
        });
        assert.equal((await res1.json()).passthrough, true);

        const res2 = await stFetch('/api/backends/chat-completions/status', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ chat_completion_source: 'openai' })
        });
        assert.equal((await res2.json()).passthrough, true);
        assert.equal(passthroughCalls, 2);
    });

    await checkAsync('ACP status 拦截返回酒馆原生模型列表 { data: [...] }', async () => {
        const res = await stFetch('/api/backends/chat-completions/status', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ chat_completion_source: 'custom', custom_url: ACP_SENTINEL_URL })
        });
        assert.equal(res.status, 200);
        const json = await res.json();
        assert.equal(json.data.length, 2);
        assert.equal(json.data[0].id, 'gemini-4-neon-high');
    });

    await checkAsync('流式 SSE 响应头包含 no-transform 与 X-Accel-Buffering: no（绕过 Express compression 缓冲）', async () => {
        const rawRes = await fetch(`${baseUrl}/api/plugins/antigravity-acp/chat`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                conversationKey: 'aux::header-check',
                model: 'gemini-4-neon-high',
                stream: true,
                resetSession: true,
                messages: [{ role: 'user', content: 'ping' }]
            })
        });
        assert.equal(rawRes.status, 200);
        const cc = String(rawRes.headers.get('cache-control') || '');
        assert.ok(cc.includes('no-transform'), `Cache-Control 应含 no-transform，实际: ${cc}`);
        assert.equal(rawRes.headers.get('x-accel-buffering'), 'no');
        await rawRes.text();
    });

    await checkAsync('流式 generate 透明还原 reasoning_content / content / usage / [DONE] 并复用会话', async () => {
        const turn1Msgs = [
            { role: 'system', content: '你是酒馆老板娘。' },
            { role: 'user', content: '来一杯麦酒！' }
        ];
        const res1 = await stFetch('/api/backends/chat-completions/generate', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                chat_completion_source: 'custom',
                custom_url: ACP_SENTINEL_URL,
                model: 'gemini-4-neon-high',
                stream: true,
                char_name: '老板娘',
                messages: turn1Msgs
            })
        });
        const sseText = await res1.text();
        assert.ok(sseText.includes('"reasoning_content":"分析角色设定..."'));
        assert.ok(sseText.includes('"content":"你好，旅人！"'));
        assert.ok(sseText.includes('"content":"欢迎来到酒馆。"'));
        assert.ok(sseText.includes('"cached_tokens":60'));
        assert.ok(sseText.includes('data: [DONE]'));
        assert.equal(sessionEvents[0].reused, false);

        // 第二轮正常续聊：应自动复用同一个 ACP sessionId
        const turn2Msgs = [
            ...turn1Msgs,
            { role: 'assistant', name: '老板娘', content: '你好，旅人！欢迎来到酒馆。' },
            { role: 'user', content: '再来一份烤肉。' }
        ];
        const res2 = await stFetch('/api/backends/chat-completions/generate', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                chat_completion_source: 'custom',
                custom_url: ACP_SENTINEL_URL,
                model: 'gemini-4-neon-high',
                stream: false,
                char_name: '老板娘',
                messages: turn2Msgs
            })
        });
        const json2 = await res2.json();
        assert.equal(json2.choices[0].message.content, '你好，旅人！欢迎来到酒馆。');
        assert.equal(json2.choices[0].message.reasoning_content, '分析角色设定...');
        assert.equal(sessionEvents[1].reused, true);
        assert.equal(sessionEvents[1].sessionId, sessionEvents[0].sessionId);
    });

    await checkAsync('合规护栏：默认拦截后台 quiet 总结请求，但放行 Test Message', async () => {
        const blocked = await stFetch('/api/backends/chat-completions/generate', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                chat_completion_source: 'custom',
                custom_url: ACP_SENTINEL_URL,
                type: 'quiet',
                stream: false,
                messages: [
                    { role: 'system', content: 'Summarize the story so far.' },
                    { role: 'user', content: 'Long story content here...' }
                ]
            })
        });
        assert.equal(blocked.status, 400);
        const errObj = await blocked.json();
        assert.ok(errObj.error.message.includes('合规保护'));

        const testMsg = await stFetch('/api/backends/chat-completions/generate', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                chat_completion_source: 'custom',
                custom_url: ACP_SENTINEL_URL,
                type: 'quiet',
                stream: false,
                messages: [{ role: 'user', content: 'Hi' }]
            })
        });
        assert.equal(testMsg.status, 200);
        assert.ok((await testMsg.json()).choices[0].message.content.includes('欢迎来到酒馆'));

        allowQuietTasks = true;
        const allowed = await stFetch('/api/backends/chat-completions/generate', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                chat_completion_source: 'custom',
                custom_url: ACP_SENTINEL_URL,
                type: 'quiet',
                stream: false,
                messages: [
                    { role: 'system', content: 'Summarize.' },
                    { role: 'user', content: 'Story...' }
                ]
            })
        });
        assert.equal(allowed.status, 200);
    });

    await checkAsync('AbortSignal 停止生成立即发送 session/cancel', async () => {
        const ac = new AbortController();
        setTimeout(() => ac.abort(), 120);
        let aborted = false;
        try {
            const res = await stFetch('/api/backends/chat-completions/generate', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                signal: ac.signal,
                body: JSON.stringify({
                    chat_completion_source: 'custom',
                    custom_url: ACP_SENTINEL_URL,
                    model: 'gemini-4-neon-high',
                    stream: true,
                    messages: [{ role: 'user', content: 'SLOW_CANCEL_TEST' }]
                })
            });
            await res.text();
        } catch (error) {
            aborted = error?.name === 'AbortError';
        }
        assert.equal(aborted, true);
    });

    console.log('\n[4] b93f241 尾注去重开关与长会话分代总结（选项 B）');
    check('额度区分未知与耗尽，预填排除角色和工具调用', () => {
        for (const v of [null, undefined, '', ' ', false, -1, 1.1, 'bad']) assert.equal(normalizeQuotaFraction(v), null);
        assert.equal(normalizeQuotaFraction(0), 0);
        assert.equal(normalizeQuotaFraction('0.35'), 0.35);
        for (const props of [{ name: '角色' }, { tool_calls: [{ function: { name: 'lookup' } }] }]) {
            const messages = [{ role: 'user', content: '问题' }, { role: 'assistant', content: '正文', ...props }];
            assert.equal(planAcpTurn({ messages, compatAssistantPrefill: true }).prefillStripped, false);
        }
    });

    check('历史注记修改、删除及移动的分策略复用和每轮重申', () => {
        const u = { role: 'user', content: '开场' };
        const a = { role: 'assistant', content: '回应' };
        const note = { role: 'system', content: '旧设定' };
        const first = planAcpTurn({ messages: [u, note, a, u] });
        const previousSession = {
            sessionId: 'notes', systemHash: first.systemHash,
            ...computeNextConfirmedPrefix({ dialogueEntries: first.dialogueEntries, assistantText: a.content })
        };
        for (const sessionPolicy of ['incremental', 'auto_clean']) {
            const plan = (...history) => planAcpTurn({
                messages: [...history, u], previousSession, sessionPolicy,
                trailingDedupMode: 'full', trailingRefreshInterval: 1
            });
            assert.equal(plan(u, note, a, u, a).trailingRefreshed, true);
            assert.equal(plan(u, a, u, a).mode, 'fresh');
            assert.equal(plan(u, note, a, note, u, a).mode, 'fresh');
            assert.equal(plan(u, { ...note, content: '更新' }, a, u, a).mode, 'fresh');
            const moved = sessionPolicy === 'incremental' ? 'reuse' : 'fresh';
            assert.equal(plan(u, a, note, u, a).mode, moved);
            assert.equal(plan(u, a, u, a, note).mode, moved);
        }
    });

    check('归档按完整楼层分批，超长首楼不隐藏', () => {
        const history = Array.from({ length: 20 }, (_, i) => ({ is_user: i % 2 === 0, mes: '字'.repeat(3500) }));
        const plan = collectRolloverPlan(history, { includeManual: true, keepFloors: 2, maxTranscriptChars: 8000 });
        assert.deepEqual(plan.summarizeIndices, [0, 1]);
        assert.equal(plan.retainedIndices.length, 18);
        history[0].mes = '字'.repeat(65000);
        const large = collectRolloverPlan(history, { includeManual: true });
        assert.equal(large.oversized, true);
        assert.equal(large.shouldRollover, false);
    });

    check('planAcpTurn 根据 deduplicateTrailingNotes 开关切换全量重发与跨轮去重', () => {
        const leadingSys = { role: 'system', content: '前置人设' };
        const staticRule = { role: 'system', content: '静态后置规则：字数与格式要求' };
        const depthRule = { role: 'system', content: '静态Depth1作者注释' };
        const greenLore = { role: 'system', content: '绿灯世界书：龙城秘闻' };

        const p1 = planAcpTurn({
            messages: [
                leadingSys,
                { role: 'user', content: '开场白' },
                { role: 'assistant', content: '欢迎。' },
                depthRule,
                { role: 'user', content: '第一句' },
                staticRule,
                { role: 'system', content: 'R1=11' }
            ]
        });
        const n1 = computeNextConfirmedPrefix({ dialogueEntries: p1.dialogueEntries, assistantText: '第一句答复' });
        const sess1 = {
            sessionId: 'sess-toggle',
            systemHash: p1.systemHash,
            confirmedPrefixCount: n1.confirmedPrefixCount,
            confirmedPrefixHash: n1.confirmedPrefixHash,
            sentSystemNoteHashes: p1.sentSystemNoteHashes
        };

        const msgsTurn2 = [
            leadingSys,
            { role: 'user', content: '开场白' },
            { role: 'assistant', content: '欢迎。' },
            { role: 'user', content: '第一句' },
            { role: 'assistant', content: '第一句答复' },
            depthRule,
            { role: 'user', content: '第二句' },
            staticRule,
            greenLore,
            { role: 'system', content: 'R1=42' }
        ];

        // 开关关闭（默认）：保持全量下发尾注
        const p2Off = planAcpTurn({ messages: msgsTurn2, previousSession: sess1, deduplicateTrailingNotes: false });
        assert.equal(p2Off.mode, 'reuse');
        assert.ok(p2Off.promptBlocks[0].text.includes('静态后置规则：字数与格式要求'));
        assert.ok(p2Off.promptBlocks[0].text.includes('静态Depth1作者注释'));
        assert.ok(p2Off.promptBlocks[0].text.includes('绿灯世界书：龙城秘闻'));

        // 开关开启（b93f241 模式）：跳过已发静态规则，保留动态项与首次激活的绿灯世界书
        const p2On = planAcpTurn({ messages: msgsTurn2, previousSession: sess1, deduplicateTrailingNotes: true });
        assert.equal(p2On.mode, 'reuse');
        assert.ok(!p2On.promptBlocks[0].text.includes('静态后置规则：字数与格式要求'));
        assert.ok(!p2On.promptBlocks[0].text.includes('静态Depth1作者注释'));
        assert.ok(p2On.promptBlocks[0].text.includes('绿灯世界书：龙城秘闻'));
        assert.ok(p2On.promptBlocks[0].text.includes('R1=42'));

        // 第 3 轮：已发过的绿灯世界书不再重复，且即使中间切回关闭也可立即恢复全量下发
        const n2 = computeNextConfirmedPrefix({ dialogueEntries: p2On.dialogueEntries, assistantText: '第二句答复' });
        const sess2 = {
            sessionId: 'sess-toggle',
            systemHash: p2On.systemHash,
            confirmedPrefixCount: n2.confirmedPrefixCount,
            confirmedPrefixHash: n2.confirmedPrefixHash,
            sentSystemNoteHashes: p2On.sentSystemNoteHashes
        };
        const msgsTurn3 = [
            ...msgsTurn2.slice(0, 5),
            { role: 'user', content: '第二句' },
            { role: 'assistant', content: '第二句答复' },
            { role: 'user', content: '第三句' },
            staticRule,
            greenLore,
            { role: 'system', content: 'R1=88' }
        ];
        const p3On = planAcpTurn({ messages: msgsTurn3, previousSession: sess2, deduplicateTrailingNotes: true });
        assert.ok(!p3On.promptBlocks[0].text.includes('绿灯世界书：龙城秘闻'));
        assert.ok(!p3On.promptBlocks[0].text.includes('静态后置规则：字数与格式要求'));
        assert.ok(p3On.promptBlocks[0].text.includes('R1=88'));

        const p3Off = planAcpTurn({ messages: msgsTurn3, previousSession: sess2, deduplicateTrailingNotes: false });
        assert.ok(p3Off.promptBlocks[0].text.includes('静态后置规则：字数与格式要求'));

        // balanced 模式：跳过长静态壁垒，保留 <=900 字短锚点或 <FORMAT>，并按 trailingRefreshInterval 定期刷新
        const longWall = { role: 'system', content: '长静态铁律壁垒：' + '详细规则内容。'.repeat(180) };
        const shortAnchor = { role: 'system', content: '<FORMAT>\n<thinking></thinking><content></content>\n</FORMAT>' };
        const bp1 = planAcpTurn({
            messages: [leadingSys, { role: 'user', content: 't1' }, longWall, shortAnchor, { role: 'system', content: 'R1=10' }],
            trailingDedupMode: 'balanced',
            trailingRefreshInterval: 2
        });
        const bc1 = computeNextConfirmedPrefix({ dialogueEntries: bp1.dialogueEntries, assistantText: 'r1' });
        const bs1 = {
            sessionId: 'sess-bal',
            systemHash: bp1.systemHash,
            confirmedPrefixCount: bc1.confirmedPrefixCount,
            confirmedPrefixHash: bc1.confirmedPrefixHash,
            sentSystemNoteHashes: bp1.sentSystemNoteHashes,
            reuseTurnsSinceTrailingRefresh: bp1.reuseTurnsSinceTrailingRefresh
        };
        const bp2 = planAcpTurn({
            messages: [leadingSys, { role: 'user', content: 't1' }, { role: 'assistant', content: 'r1' }, { role: 'user', content: 't2' }, longWall, shortAnchor, { role: 'system', content: 'R1=20' }],
            previousSession: bs1,
            trailingDedupMode: 'balanced',
            trailingRefreshInterval: 2
        });
        assert.ok(!bp2.promptBlocks[0].text.includes('长静态铁律壁垒'), 'balanced 模式在非刷新轮应跳过超长静态规则');
        assert.ok(bp2.promptBlocks[0].text.includes('<FORMAT>'), 'balanced 模式应始终保留短核心格式锚点');
        assert.equal(bp2.reuseTurnsSinceTrailingRefresh, 1);

        const bc2 = computeNextConfirmedPrefix({ dialogueEntries: bp2.dialogueEntries, assistantText: 'r2' });
        const bp3 = planAcpTurn({
            messages: [leadingSys, { role: 'user', content: 't1' }, { role: 'assistant', content: 'r1' }, { role: 'user', content: 't2' }, { role: 'assistant', content: 'r2' }, { role: 'user', content: 't3' }, longWall, shortAnchor, { role: 'system', content: 'R1=30' }],
            previousSession: {
                sessionId: 'sess-bal',
                systemHash: bp2.systemHash,
                confirmedPrefixCount: bc2.confirmedPrefixCount,
                confirmedPrefixHash: bc2.confirmedPrefixHash,
                sentSystemNoteHashes: bp2.sentSystemNoteHashes,
                reuseTurnsSinceTrailingRefresh: bp2.reuseTurnsSinceTrailingRefresh
            },
            trailingDedupMode: 'balanced',
            trailingRefreshInterval: 2
        });
        assert.ok(bp3.promptBlocks[0].text.includes('长静态铁律壁垒'), '达到 trailingRefreshInterval 刷新轮应重新下发完整尾注防失忆');
        assert.equal(bp3.reuseTurnsSinceTrailingRefresh, 0);
    });

    check('collectRolloverPlan / buildRolloverSummaryMessages / injectRolloverSummaryIntoMessages 纯函数正确性', () => {
        const fakeChat = [
            { is_user: false, is_system: true, mes: '已隐藏旧楼0' },
            { is_user: true, is_system: false, mes: '第1楼用户' },
            { is_user: false, is_system: false, mes: '<thinking>忽略思考</thinking><content>第2楼AI正文</content>' },
            { is_user: true, is_system: false, mes: '第3楼用户' },
            { is_user: false, is_system: false, mes: '第4楼AI' },
            { is_user: true, is_system: false, mes: '刚刚发送的新用户消息5' }
        ];

        // 自动触发检查：排除最新用户消息后有 4 条，阈值 5 时不应触发，阈值 4 时应触发且保留最近 2 条原文
        const notReady = collectRolloverPlan(fakeChat, { keepFloors: 2, triggerInterval: 5, excludeLastUserMessage: true });
        assert.equal(notReady.shouldRollover, false);
        assert.equal(notReady.priorVisibleCount, 4);

        const readyAuto = collectRolloverPlan(fakeChat, { keepFloors: 2, triggerInterval: 4, excludeLastUserMessage: true });
        assert.equal(readyAuto.shouldRollover, true);
        assert.deepEqual(readyAuto.summarizeIndices, [1, 2]);
        assert.deepEqual(readyAuto.retainedIndices, [3, 4]);

        // 手动触发检查：不排除末尾消息
        const manualPlan = collectRolloverPlan(fakeChat.slice(0, 5), { keepFloors: 2, triggerInterval: 0, excludeLastUserMessage: false, includeManual: true });
        assert.equal(manualPlan.shouldRollover, true);
        assert.deepEqual(manualPlan.summarizeIndices, [1, 2]);
        assert.deepEqual(manualPlan.retainedIndices, [3, 4]);

        const built = buildRolloverSummaryMessages({
            existingSummary: '上一阶段主线：抵达龙城。',
            messagesToSummarize: readyAuto.summarizeIndices.map(i => fakeChat[i]),
            charName: '星澜',
            userName: '旅人'
        });
        assert.equal(built[0].role, 'system');
        assert.ok(built[1].content.includes('上一阶段主线：抵达龙城。'));
        assert.ok(built[1].content.includes('第2楼AI正文'));
        assert.ok(!built[1].content.includes('忽略思考'));
        assert.equal(stripRolloverThinkingArtifacts('<thinking>私密推演</thinking><content>简洁总结</content>'), '简洁总结');

        // 注入总结必须落在 leadingSystem（首条对话前），绝不落到 trailingSystemNotes 里
        const injected = injectRolloverSummaryIntoMessages([
            { role: 'system', content: '前置人设' },
            { role: 'user', content: '第3楼用户' },
            { role: 'system', content: '后置规则' }
        ], '前情汇总：初遇星澜');
        assert.equal(injected.length, 4);
        assert.equal(injected[1].role, 'system');
        assert.ok(injected[1].content.includes(ROLLOVER_SUMMARY_MARKER));
        assert.equal(injected[2].role, 'user');
        // 幂等防重复注入
        const injectedTwice = injectRolloverSummaryIntoMessages(injected, '前情汇总：初遇星澜');
        assert.equal(injectedTwice.length, 4);
    });

    check('常规增量只按正文比对和同步，保留用户、预设、最新世界书', () => {
        const u = { role: 'user', content: '出门' };
        const a = { role: 'assistant', content: '<thinking>旧推演</thinking><content>上路<pic prompt="road"></content><UpdateVariable>旧变量</UpdateVariable>' };
        const next = { role: 'user', content: '向北' };
        const rule = { role: 'system', content: '当前规则' };
        const first = planAcpTurn({ messages: [u] });
        const previousSession = { sessionId: 'story', systemHash: first.systemHash,
            ...computeNextConfirmedPrefix({ dialogueEntries: first.dialogueEntries, assistantText: '上路' }) };
        const reuse = planAcpTurn({ messages: [u, a, next, rule], previousSession });
        assert.equal(reuse.mode, 'reuse');
        assert.match(reuse.promptBlocks[0].text, /向北[\s\S]*当前规则/);
        assert.doesNotMatch(reuse.promptBlocks[0].text, /上路|旧推演|旧变量|road/);
        const edited = { ...a, content: a.content.replace('上路', '走进森林') };
        for (const prev of [previousSession, null]) {
            const plan = planAcpTurn({ messages: [u, edited, next, rule], previousSession: prev });
            assert.match(plan.promptBlocks[0].text, /走进森林/);
            assert.doesNotMatch(plan.promptBlocks[0].text, /旧推演|旧变量|road/);
        }
        assert.equal(extractStoryBody('<推演>推演</推演>保留<img data-pic-gen="xxx"><UpdateVariable>变量</UpdateVariable>'), '保留');
        assert.equal(extractStoryBody('正文<StatusPlaceHolder/>image###xxx###'), '正文');
    });

    check('旧会话残留的摘要标记跨分片或未闭合时不显示', () => {
        const raw = '正文<acp_summary>旅人抵达酒店</acp_summary>';
        for (let i = 0; i <= raw.length; i++) {
            const filter = createSummaryFilter();
            const visible = filter.push(raw.slice(0, i)) + filter.push(raw.slice(i));
            const tail = filter.finish();
            assert.equal(visible + tail, '正文');
        }
        const filter = createSummaryFilter();
        assert.equal(filter.push('正常<content>段落</content><acp_summary>不完整'), '正常<content>段落</content>');
        assert.equal(filter.finish(), '');
    });

    await checkAsync('旧版隐藏总结设置不再注入摘要或改变会话复用', async () => {
        for (const sessionPolicy of ['incremental', 'auto_clean', 'stateless']) {
            await fs.writeFile(promptLogFile, '', 'utf8');
            const usage = [];
            const sessions = [];
            const send = createStAcpFetchInterceptor({
                originalFetch: baseFetch,
                getConversationKey: () => 'summary::' + sessionPolicy,
                getSettings: () => ({ summaryEnabled: true, summaryTarget: 4, sessionPolicy, summaryKeepSession: false,
                    bodyTargetEnabled: true, bodyTarget: 1500, trailingDedupMode: 'full' }),
                onUsageEvent: u => usage.push(u),
                onSessionEvent: s => sessions.push(s)
            });
            const messages = [{ role: 'user', content: '进门' }];
            for (const stream of [true, false]) {
                const result = await send('/api/backends/chat-completions/generate', {
                    method: 'POST', headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ chat_completion_source: 'custom', custom_url: ACP_SENTINEL_URL,
                        model: 'gemini-4-neon-high', stream, messages })
                });
                const out = await result.text();
                assert.match(out, /欢迎来到酒馆/);
                assert.doesNotMatch(out, /acp_summary|旅人抵达/);
                messages.push({ role: 'assistant', content: '<content>你好，旅人！欢迎来到酒馆。<pic prompt="bar"></content><UpdateVariable>变量</UpdateVariable>' },
                    { role: 'user', content: '点一杯茶' });
            }
            assert.equal(sessions[1].reused, sessionPolicy !== 'stateless');
            assert.equal(sessions[1].sessionId === sessions[0].sessionId, sessionPolicy !== 'stateless');
            assert.equal(usage.length, 2);
            assert.ok(usage.every(u => !('summary_saved' in u) && u.body_han === 10));
            const log = (await fs.readFile(promptLogFile, 'utf8')).trim().split('\n').map(line => JSON.parse(line).promptText);
            assert.equal(log.length, 2);
            for (const text of log) assert.doesNotMatch(text, /acp_summary|本轮隐藏摘要|正文摘要/);
            assert.match(log[1], /1500 个汉字/);
            if (sessionPolicy === 'stateless') assert.match(log[1], /欢迎来到酒馆/);
            else assert.doesNotMatch(log[1], /欢迎来到酒馆|<pic|UpdateVariable/);
        }
    });

    check('正文字数只统计正文汉字，排除思考、生图、状态和变量更新', () => {
        const reply = '<thinking>示例<content>不计</content></thinking>标题'
            + '<content>你好，<pic prompt="忽略">旅行者！ABC 123</content>'
            + '<content>𠀀</content><UpdateVariable>变量</UpdateVariable>';
        assert.equal(countBodyHan(reply), 6);
        assert.equal(countBodyHan('<think>思考</think>正文<img alt="图片"><status>状态</status>'
            + '<UpdateVariable>更新</UpdateVariable>image###图像###'), 2);
        assert.equal(countBodyHan('普通文字，标点！'), 6);
        assert.equal(countBodyHan('<thinking>未完成'), 0);
    });

    check('字数提醒在尾注之后、预填之前，非法目标不注入', () => {
        const options = {
            messages: [{ role: 'user', content: '继续' }, { role: 'assistant', content: '开头' }],
            compatAssistantPrefill: true, tailReminderContent: '最后的尾注'
        };
        const prompt = bodyTarget => planAcpTurn({ ...options, bodyTarget }).promptBlocks[0].text;
        assert.match(prompt(1500), /最后的尾注[\s\S]*1500 个汉字[\s\S]*Prefill Hint/);
        for (const invalid of [undefined, 0, -1, 2.5, 100001, '1500']) {
            assert.doesNotMatch(prompt(invalid), /本轮正文字数/);
        }
    });

    await checkAsync('端到端验证：开关控制尾注去重 + 前情总结注入前置并随更新自动换新 ACP 会话', async () => {
        await fs.writeFile(promptLogFile, '', 'utf8');
        let dedupFlag = false;
        let bodyTarget = 1500;
        let currentSummary = '';
        const events = [];
        const usageEvents = [];
        const e2eFetch = createStAcpFetchInterceptor({
            originalFetch: baseFetch,
            getSettings: () => ({
                allowQuietTasks: false, defaultReasoningEffort: 'high', deduplicateTrailingNotes: dedupFlag,
                trailingDedupMode: dedupFlag ? 'full' : 'off', trailingRefreshInterval: 0,
                bodyTargetEnabled: bodyTarget > 0, bodyTarget
            }),
            getConversationKey: () => 'char::101::rollover-e2e',
            getRolloverSummary: () => currentSummary,
            onSessionEvent: (ev) => events.push(ev),
            onUsageEvent: (u) => usageEvents.push(u)
        });

        const staticPost = 'E2E长篇后置规则_勿重复';

        // Turn 1: 开启 dedup，无前情总结
        dedupFlag = true;
        await (await e2eFetch('/api/backends/chat-completions/generate', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                chat_completion_source: 'custom',
                custom_url: ACP_SENTINEL_URL,
                model: 'gemini-4-neon-high',
                stream: false,
                messages: [
                    { role: 'system', content: '前置设定' },
                    { role: 'user', content: '第一轮问候' },
                    { role: 'system', content: staticPost },
                    { role: 'system', content: 'D100=15' }
                ]
            })
        })).json();

        // Turn 2: 复用会话，静态后置规则跳过
        await (await e2eFetch('/api/backends/chat-completions/generate', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                chat_completion_source: 'custom',
                custom_url: ACP_SENTINEL_URL,
                model: 'gemini-4-neon-high',
                stream: false,
                messages: [
                    { role: 'system', content: '前置设定' },
                    { role: 'user', content: '第一轮问候' },
                    { role: 'assistant', content: '你好，旅人！欢迎来到酒馆。' },
                    { role: 'user', content: '第二轮行动' },
                    { role: 'system', content: staticPost },
                    { role: 'system', content: 'D100=66' }
                ]
            })
        })).json();

        // Turn 3: 关掉 dedup 开关后立刻恢复全量发送 staticPost
        dedupFlag = false;
        bodyTarget = 900;
        await (await e2eFetch('/api/backends/chat-completions/generate', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                chat_completion_source: 'custom',
                custom_url: ACP_SENTINEL_URL,
                model: 'gemini-4-neon-high',
                stream: false,
                messages: [
                    { role: 'system', content: '前置设定' },
                    { role: 'user', content: '第一轮问候' },
                    { role: 'assistant', content: '你好，旅人！欢迎来到酒馆。' },
                    { role: 'user', content: '第二轮行动' },
                    { role: 'assistant', content: '你好，旅人！欢迎来到酒馆。' },
                    { role: 'user', content: '第三轮继续' },
                    { role: 'system', content: staticPost },
                    { role: 'system', content: 'D100=77' }
                ]
            })
        })).json();

        // 模拟选项 B 归档总结后：写入前情总结 + 隐藏前面旧楼只留最近 2 楼，应自动重建干净新会话并注入前置总结
        currentSummary = '归档前情：旅人与老板娘初识并约定前往北境。';
        bodyTarget = 0;
        dedupFlag = true;
        await (await e2eFetch('/api/backends/chat-completions/generate', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                chat_completion_source: 'custom',
                custom_url: ACP_SENTINEL_URL,
                model: 'gemini-4-neon-high',
                stream: false,
                messages: [
                    { role: 'system', content: '前置设定' },
                    { role: 'user', content: '第二轮行动' },
                    { role: 'assistant', content: '你好，旅人！欢迎来到酒馆。' },
                    { role: 'user', content: '第四轮新章出发' },
                    { role: 'system', content: staticPost },
                    { role: 'system', content: 'D100=91' }
                ]
            })
        })).json();

        assert.equal(events[0].reused, false);
        assert.equal(events[1].reused, true);
        assert.equal(events[2].reused, true);
        assert.equal(events[3].reused, false, '更新前情总结与归档后应新建干净的 ACP 会话');
        assert.notEqual(events[3].sessionId, events[0].sessionId);

        const logs = (await fs.readFile(promptLogFile, 'utf8')).trim().split('\n').map(l => JSON.parse(l));
        assert.equal(logs.length, 4);
        assert.ok(logs[0].promptText.includes(staticPost));
        assert.ok(!logs[1].promptText.includes(staticPost), '开启去重时第 2 轮应跳过静态后置规则');
        assert.ok(logs[1].promptText.includes('D100=66'));
        assert.ok(logs[2].promptText.includes(staticPost), '关闭去重后第 3 轮应立即恢复发送静态后置规则');
        assert.ok(logs[3].promptText.includes('归档前情：旅人与老板娘初识并约定前往北境。'), '新会话应携带前情总结');
        assert.ok(logs[3].promptText.includes(staticPost), '新建会话首轮应重新注入完整后置规则防失忆');
        assert.equal(usageEvents.length, 4, '应将每轮 usage 事件回传前端以计算实时缓存命中率');
        assert.equal(usageEvents[0].prompt_tokens_details.cached_tokens, 60);
        assert.deepEqual(usageEvents.map(u => u.body_target), [1500, 1500, 900, 0]);
        for (const [i, target] of [1500, 1500, 900].entries()) {
            assert.ok(logs[i].promptText.includes(target + ' 个汉字'));
            assert.equal(logs[i].promptText.split('[本轮正文字数]').length, 2);
        }
        assert.doesNotMatch(logs[3].promptText, /本轮正文字数/);
    });

    console.log('\n[5] 192KB 语义分片、段落去重、Hooks 硬拦截与跨重启 session/resume');
    check('planAcpPromptChunks 四级无损切分 + Unicode 码点安全 + 超限 413 拦截', () => {
        const small = planAcpPromptChunks('短文本测试', { maxChunkBytes: 1024, maxChunks: 4 });
        assert.equal(small.status, 'single');
        assert.equal(small.text, '短文本测试');

        const sectionA = '[Story Guidelines]\n' + '中文设定段落一。'.repeat(45) + '\n\n';
        const sectionB = '[Conversation History]\n' + '<lore>世界书段落内容。'.repeat(40) + '</lore>\n\n';
        const sectionC = '[Current User Message]\n' + '这是连续无换行的超长中文句子！'.repeat(55);
        const huge = sectionA + sectionB + sectionC;
        const plan = planAcpPromptChunks(huge, { maxChunkBytes: 1200, maxChunks: 6 });
        assert.equal(plan.status, 'chunked');
        assert.ok(plan.chunkCount >= 2 && plan.chunkCount <= 6);
        assert.equal(plan.chunks.map(c => c.rawBody).join(''), huge, '分片拼接必须逐字节无损还原');
        for (const chunk of plan.chunks) {
            assert.ok(Buffer.byteLength(chunk.framedText, 'utf8') <= 1200, `单片字节 ${chunk.framedBytes} 不得超限`);
            assert.ok(!chunk.rawBody.includes('\uFFFD'), '不得切碎多字节中文字符');
        }
        assert.ok(plan.chunks[0].framedText.includes('仅回复「已收到」'));
        assert.ok(plan.chunks[plan.chunks.length - 1].framedText.includes('最后部分'));

        const rejected = planAcpPromptChunks('啊'.repeat(3000), { maxChunkBytes: 700, maxChunks: 3 });
        assert.equal(rejected.status, 'rejected');
        assert.equal(rejected.statusCode, 413);
        assert.equal(rejected.code, ACP_PROMPT_TOO_LARGE_ERROR_CODE);
    });

    check('段落级尾注去重与 covered-tail-user 增量去重', () => {
        const p1 = planAcpTurn({
            messages: [
                { role: 'system', content: '前置设定' },
                { role: 'user', content: '第一轮' },
                { role: 'system', content: '静态段落A\n\n静态段落B' }
            ],
            trailingDedupMode: 'full'
        });
        const n1 = computeNextConfirmedPrefix({ dialogueEntries: p1.dialogueEntries, assistantText: '答复1' });
        const longUserText = '这是一条经过数据库扩展改写的长用户楼层消息，长度超过八十个字符以确保触发覆盖去重逻辑：' + 'X'.repeat(60);
        const p2 = planAcpTurn({
            messages: [
                { role: 'system', content: '前置设定' },
                { role: 'user', content: '第一轮' },
                { role: 'assistant', content: '答复1' },
                { role: 'user', content: longUserText },
                { role: 'system', content: '静态段落A\n\n新增段落C' },
                { role: 'system', content: `<latest_human_message>${longUserText}</latest_human_message>` }
            ],
            previousSession: {
                sessionId: 'sess-para',
                systemHash: p1.systemHash,
                confirmedPrefixCount: n1.confirmedPrefixCount,
                confirmedPrefixHash: n1.confirmedPrefixHash,
                sentSystemNoteHashes: p1.sentSystemNoteHashes
            },
            trailingDedupMode: 'full'
        });
        assert.equal(p2.mode, 'reuse');
        const txt = p2.promptBlocks[0].text;
        assert.ok(!txt.includes('静态段落A'), '未变更的段落A应被跳过');
        assert.ok(txt.includes('新增段落C'), '新增的段落C应保留');
        assert.equal(txt.split(longUserText).length - 1, 1, '已被尾部 system 块完整包含的 user 消息只应保留一份');
    });

    await checkAsync('工作区 .agents/hooks.json + deny-tools.mjs PreToolUse 硬拦截可执行验证', async () => {
        const wsDir = path.join(tmpDir, 'acp-data', 'users', 'default-user', 'acp-workspace');
        const hooksRaw = JSON.parse(await fs.readFile(path.join(wsDir, '.agents', 'hooks.json'), 'utf8'));
        assert.equal(hooksRaw['acp-narrative-guard'].enabled, true);
        const denyScript = path.join(wsDir, '.agents', 'deny-tools.mjs');
        const { execFile } = await import('node:child_process');
        const stdout = await new Promise((resolve, reject) => {
            const child = execFile(process.execPath, [denyScript], { timeout: 3000 }, (err, out) => {
                if (err) reject(err);
                else resolve(out);
            });
            child.stdin.end(JSON.stringify({ toolName: 'run_command', toolInput: { CommandLine: 'ls' } }));
        });
        const decision = JSON.parse(stdout.trim());
        assert.equal(decision.decision, 'deny');
        assert.ok(decision.reason.includes('纯文本叙事模式'));
    });

    await checkAsync('SSE context_usage 事件透明回传前端', async () => {
        const ctxEvents = [];
        const ctxFetch = createStAcpFetchInterceptor({
            originalFetch: baseFetch,
            getConversationKey: () => 'char::102::ctx-usage',
            onContextUsage: (u) => ctxEvents.push(u)
        });
        const res = await ctxFetch('/api/backends/chat-completions/generate', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                chat_completion_source: 'custom',
                custom_url: ACP_SENTINEL_URL,
                model: 'gemini-4-neon-high',
                stream: true,
                messages: [{ role: 'user', content: '测试上下文事件' }]
            })
        });
        await res.text();
        assert.equal(ctxEvents.length, 1);
        assert.deepEqual(ctxEvents[0], { used: 42000, size: 1000000 });
    });

    await checkAsync('端到端超大上下文自动分片发送（屏蔽前置片输出，仅流式输出最终片）', async () => {
        await fs.writeFile(promptLogFile, '', 'utf8');
        const sessionEvs = [];
        const chunkFetch = createStAcpFetchInterceptor({
            originalFetch: baseFetch,
            getConversationKey: () => 'char::103::chunk-e2e',
            onSessionEvent: (ev) => sessionEvs.push(ev)
        });
        const bigSection = '[Lore]\n' + '世界书超长设定文本内容。'.repeat(5500);
        const res = await chunkFetch('/api/backends/chat-completions/generate', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                chat_completion_source: 'custom',
                custom_url: ACP_SENTINEL_URL,
                model: 'gemini-4-neon-high',
                stream: true,
                messages: [
                    { role: 'system', content: '系统设定' },
                    { role: 'user', content: bigSection }
                ]
            })
        });
        const sseOut = await res.text();
        assert.ok(sessionEvs[0]?.chunked?.chunkCount >= 2, '应触发分片并向前端通知分片数');
        assert.ok(!sseOut.includes('已收到'), '前置片回复不得泄漏进酒馆流');
        assert.ok(!sseOut.includes('前置分片思考_应隐藏'), '前置片思考不得泄漏进酒馆流');
        assert.ok(sseOut.includes('你好，旅人！'), '最终片正文应正常流式输出');
        const logs = (await fs.readFile(promptLogFile, 'utf8')).trim().split('\n').map(l => JSON.parse(l));
        assert.equal(logs.length, sessionEvs[0].chunked.chunkCount);
    });

    await checkAsync('持久化会话跨进程 session/resume + 强制 session/set_model 还原 + 失败回退重建', async () => {
        const resumeUserDir = path.join(tmpDir, 'resume-user');
        const resumeHome = path.join(resumeUserDir, 'acp-home');
        await fs.mkdir(path.join(resumeHome, '.gemini'), { recursive: true });
        await fs.writeFile(path.join(resumeHome, '.gemini', 'mock-authed'), '1', 'utf8');

        const makeBridge = () => new AcpRuntimeBridge({
            dataDir: resumeUserDir,
            homeDir: resumeHome,
            workspaceDir: path.join(resumeUserDir, 'acp-workspace'),
            binary: process.execPath,
            args: [mockAcpScript],
            loginArgs: [mockLoginScript],
            enableUsageCli: false
        });

        await fs.writeFile(rpcLogFile, '', 'utf8');
        const b1 = makeBridge();
        b1.setKeepAlive('char::200::resume-chat', true);
        assert.equal(b1.getSessionInfo('other').keepAlivePending, false);
        assert.equal(b1.getSessionInfo('char::200::resume-chat').keepAlivePending, true);
        const r1 = await b1.runChatTurn({
            conversationKey: 'char::200::resume-chat',
            model: 'claude-sonnet-4-6',
            messages: [
                { role: 'system', content: '人设' },
                { role: 'user', content: '第一句话' }
            ]
        });
        assert.equal(r1.sessionReused, false);
        assert.equal(r1.modelId, 'claude-sonnet-4-6');
        assert.equal(b1.getSessionInfo('char::200::resume-chat').keepAlivePending, false);
        await b1.runChatTurn({
            conversationKey: 'other', model: 'claude-sonnet-4-6', sessionPolicy: 'stateless',
            messages: [{ role: 'user', content: '临时会话' }]
        });
        assert.equal(b1.getSessionInfo('other').hasSession, false);
        assert.equal(b1.getSessionInfo('other').lastContextUsage, null);
        await b1.dispose();

        // 模拟插件重启 / 进程销毁后重建 Bridge：应自动从 acp-sessions.json 加载并调用 session/resume + 重设模型
        await fs.writeFile(rpcLogFile, '', 'utf8');
        const b2 = makeBridge();
        const r2 = await b2.runChatTurn({
            conversationKey: 'char::200::resume-chat',
            model: 'claude-sonnet-4-6',
            messages: [
                { role: 'system', content: '人设' },
                { role: 'user', content: '第一句话' },
                { role: 'assistant', content: '你好，旅人！欢迎来到酒馆。' },
                { role: 'user', content: '第二句话' }
            ]
        });
        assert.equal(r2.sessionReused, true, '跨 Bridge 实例应通过 session/resume 复用原会话');
        assert.equal(r2.sessionId, r1.sessionId);
        assert.equal(r2.modelId, 'claude-sonnet-4-6');

        const rpcEvents = (await fs.readFile(rpcLogFile, 'utf8')).trim().split('\n').map(l => JSON.parse(l));
        assert.ok(rpcEvents.some(e => e.method === 'session/resume' && e.sid === r1.sessionId), '应调用 session/resume');
        assert.ok(rpcEvents.some(e => e.method === 'session/set_model' && e.sid === r1.sessionId && e.modelId === 'claude-sonnet-4-6'), 'resume 后必须强制重新调用 session/set_model 还原模型');
        await b2.dispose();

        // 模拟远端 session 丢失时，session/resume 失败并优雅回退为重建新会话
        const mockSessionsPath = path.join(resumeHome, '.gemini', 'mock-sessions.json');
        const oldMockState = JSON.parse(await fs.readFile(mockSessionsPath, 'utf8'));
        await fs.writeFile(mockSessionsPath, JSON.stringify({ seq: oldMockState.seq, map: {} }), 'utf8');
        const b3 = makeBridge();
        const r3 = await b3.runChatTurn({
            conversationKey: 'char::200::resume-chat',
            model: 'claude-sonnet-4-6',
            messages: [
                { role: 'system', content: '人设' },
                { role: 'user', content: '第一句话' },
                { role: 'assistant', content: '你好，旅人！欢迎来到酒馆。' },
                { role: 'user', content: '第二句话' },
                { role: 'assistant', content: '你好，旅人！欢迎来到酒馆。' },
                { role: 'user', content: '第三句话' }
            ]
        });
        assert.equal(r3.sessionReused, false, 'session/resume 找不到会话时应回退创建新会话');
        assert.notEqual(r3.sessionId, r1.sessionId);
        await b3.dispose();
    });

    console.log('\n[6] 本地用量账本、缓存/调用明细聚合与审计缺陷回归测试');
    await checkAsync('AcpUsageLedger 原子落盘、周期聚合、命中率统计与清空', async () => {
        const ledgerFile = path.join(tmpDir, 'ledger-unit.json');
        const l1 = new AcpUsageLedger(ledgerFile, { maxRecords: 20 });
        const now = Date.now();
        await l1.append({
            ts: now - 10 * 24 * 60 * 60 * 1000,
            modelId: 'claude-sonnet-4-6',
            chatLabel: '十天前对话\n换行脱敏',
            conversationKey: 'char::old',
            sessionMode: 'fresh',
            inputTokens: 1000,
            cachedTokens: 0,
            outputTokens: 200,
            thoughtTokens: 50,
            totalTokens: 1200,
            durationMs: 900,
            status: 'ok'
        });
        await l1.append({
            ts: now - 60_000,
            modelId: 'gemini-4-neon-high',
            chatLabel: '星澜酒馆',
            conversationKey: 'char::star',
            sessionMode: 'reused',
            chunkCount: 2,
            inputTokens: 200,
            cachedTokens: 800,
            outputTokens: 300,
            thoughtTokens: 100,
            totalTokens: 1300,
            durationMs: 1200,
            status: 'ok'
        });

        // 新建实例验证跨进程读取持久化
        const l2 = new AcpUsageLedger(ledgerFile, { maxRecords: 20 });
        const todayDash = l2.getDashboard({ period: 'today', now });
        assert.equal(todayDash.summary.calls, 1);
        assert.equal(todayDash.summary.cacheHitRatePct, 80);
        assert.equal(todayDash.summary.sessionReuseRatePct, 100);
        assert.equal(todayDash.summary.chunkedCalls, 1);

        const allDash = l2.getDashboard({ period: 'all', now });
        assert.equal(allDash.summary.calls, 2);
        assert.equal(allDash.summary.cachedTokens, 800);
        assert.equal(allDash.summary.inputTokens, 1200);
        assert.equal(allDash.summary.cacheHitRatePct, 40);
        assert.equal(allDash.byModel.length, 2);
        assert.equal(allDash.byChat[0].chatLabel, '星澜酒馆');
        assert.ok(!allDash.recent[1].chatLabel.includes('\n'), 'chatLabel 应剥离换行控制字符');

        await l2.clear();
        assert.equal(l2.getDashboard({ period: 'all', now }).summary.calls, 0);
    });

    await checkAsync('端到端 GET /usage + POST /usage/clear 记录 /chat 调用明细与智能 assistantName 转发', async () => {
        const clearRes = await fetch(`${baseUrl}/api/plugins/antigravity-acp/usage/clear`, { method: 'POST' });
        assert.equal(clearRes.status, 200);

        const uFetch = createStAcpFetchInterceptor({
            originalFetch: baseFetch,
            getSettings: () => ({ bodyTargetEnabled: true, bodyTarget: 1500 }),
            getConversationKey: () => 'char::300::usage-e2e',
            getChatLabel: () => '控制台测试对话',
            getAssistantName: () => '星澜'
        });

        await (await uFetch('/api/backends/chat-completions/generate', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                chat_completion_source: 'custom',
                custom_url: ACP_SENTINEL_URL,
                model: 'gemini-4-neon-high',
                stream: false,
                messages: [
                    { role: 'system', content: '设定' },
                    { role: 'user', name: '旅人', content: '你好星澜' }
                ]
            })
        })).json();

        await (await uFetch('/api/backends/chat-completions/generate', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                chat_completion_source: 'custom',
                custom_url: ACP_SENTINEL_URL,
                model: 'gemini-4-neon-high',
                stream: true,
                messages: [
                    { role: 'system', content: '设定' },
                    { role: 'user', name: '旅人', content: '你好星澜' },
                    { role: 'assistant', name: '星澜', content: '你好，旅人！欢迎来到酒馆。' },
                    { role: 'user', name: '旅人', content: '再来一杯' }
                ]
            })
        })).text();

        const usageRes = await (await fetch(`${baseUrl}/api/plugins/antigravity-acp/usage?period=today`)).json();
        assert.equal(usageRes.ok, true);
        assert.equal(usageRes.summary.calls, 2);
        assert.equal(usageRes.summary.freshCalls, 1);
        assert.equal(usageRes.summary.reusedCalls, 1, '当 ST 消息含 name 且缺 char_name 时，getAssistantName 应匹配并命中复用');
        assert.equal(usageRes.summary.cachedTokens, 120);
        assert.equal(usageRes.summary.inputTokens, 240);
        assert.equal(usageRes.recent[0].chatLabel, '控制台测试对话');
        assert.equal(usageRes.recent[0].sessionMode, 'reused');
        assert.equal(usageRes.recent[1].sessionMode, 'fresh');
        for (const row of usageRes.recent) {
            assert.equal(row.bodyHan, 10);
            assert.equal(row.bodyTarget, 1500);
        }

        await fetch(`${baseUrl}/api/plugins/antigravity-acp/usage/clear`, { method: 'POST' });
        const afterClear = await (await fetch(`${baseUrl}/api/plugins/antigravity-acp/usage?period=all`)).json();
        assert.equal(afterClear.summary.calls, 0);
    });

    await checkAsync('ACP 未返回 usage / cachedReadTokens 时本地估算缓存命中率与用量兜底', async () => {
        const freshEstimated = resolveTurnUsage({
            rawUsage: null,
            sessionReused: false,
            previousContextUsed: 0,
            systemPrompt: '你是酒馆助手',
            sessionSystemPrompt: '系统指令',
            promptBlocks: [{ type: 'text', text: '你好世界，请介绍一下自己' }],
            prefixEntries: [],
            outputText: '你好！我是酒馆助手。',
            reasoningText: '先打个招呼'
        });
        assert.ok(freshEstimated && freshEstimated.estimated === true);
        assert.equal(freshEstimated.prompt_tokens_details.cached_tokens, 0);
        assert.ok(freshEstimated.prompt_tokens > 0);
        assert.ok(freshEstimated.completion_tokens > 0);

        const reusedFromContext = resolveTurnUsage({
            rawUsage: null,
            sessionReused: true,
            previousContextUsed: 12000,
            systemPrompt: '你是酒馆助手',
            sessionSystemPrompt: '系统指令',
            promptBlocks: [{ type: 'text', text: '继续' }],
            prefixEntries: [{ text: '你好' }, { text: '你好！' }],
            outputText: '好的，我们继续。',
            reasoningText: ''
        });
        assert.equal(reusedFromContext.estimated, true);
        assert.equal(reusedFromContext.cache_estimated, true);
        assert.equal(reusedFromContext.prompt_tokens_details.cached_tokens, 12000);
        assert.ok(reusedFromContext.prompt_tokens > 12000);

        const partialNoCache = resolveTurnUsage({
            rawUsage: { inputTokens: 80, outputTokens: 20, cachedReadTokens: 0, totalTokens: 100 },
            sessionReused: true,
            previousContextUsed: 5000,
            promptBlocks: [{ type: 'text', text: '继续' }],
            outputText: '收到'
        });
        assert.equal(partialNoCache.cache_estimated, true);
        assert.equal(partialNoCache.estimated, undefined);
        assert.equal(partialNoCache.prompt_tokens_details.cached_tokens, 5000);
        assert.equal(partialNoCache.prompt_tokens, 5080);
        assert.equal(partialNoCache.completion_tokens, 20);

        // 端到端：Mock ACP 省略 session/prompt 的 usage 字段，验证复用会话后账本能估算缓存命中率
        const noUsageAcpScript = path.join(tmpDir, 'mock-acp-no-usage.mjs');
        await fs.writeFile(noUsageAcpScript, `
import readline from 'node:readline';
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n');
let seq = 0;
rl.on('line', (line) => {
    if (!line.trim()) return;
    const msg = JSON.parse(line);
    const { id, method, params } = msg;
    if (method === 'initialize') {
        send({ jsonrpc: '2.0', id, result: { protocolVersion: 1, agentInfo: { name: 'MockNoUsage', version: '1.0.0' }, agentCapabilities: { loadSession: true } } });
    } else if (method === 'session/new') {
        seq += 1;
        send({ jsonrpc: '2.0', id, result: { sessionId: 'no-usage-sess-' + seq, models: { availableModels: [{ modelId: 'm1', name: 'M1' }], currentModelId: 'm1' }, configOptions: [] } });
    } else if (method === 'session/prompt') {
        const sid = params.sessionId;
        send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '第一轮回复内容' } } } });
        send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'usage_update', used: 2400, size: 1000000 } } });
        send({ jsonrpc: '2.0', id, result: { stopReason: 'end_turn' } });
    }
});
        `.trim(), 'utf8');

        const noUsageHome = path.join(tmpDir, 'no-usage-home');
        const noUsageData = path.join(tmpDir, 'no-usage-data');
        await fs.mkdir(path.join(noUsageHome, '.gemini'), { recursive: true });
        await fs.writeFile(path.join(noUsageHome, '.gemini', 'mock-authed'), '1', 'utf8');

        const noUsageBridge = new AcpRuntimeBridge({
            binary: process.execPath,
            args: [noUsageAcpScript],
            dataDir: noUsageData,
            homeDir: noUsageHome,
            workspaceDir: path.join(noUsageData, 'acp-workspace'),
            enableUsageCli: false
        });
        try {
            const t1 = await noUsageBridge.runChatTurn({
                conversationKey: 'char::999::no-usage',
                messages: [
                    { role: 'system', content: '设定' },
                    { role: 'user', content: '第一句' }
                ]
            });
            assert.equal(t1.usage.estimated, true);
            assert.equal(t1.usage.prompt_tokens_details.cached_tokens, 0);

            const t2 = await noUsageBridge.runChatTurn({
                conversationKey: 'char::999::no-usage',
                messages: [
                    { role: 'system', content: '设定' },
                    { role: 'user', content: '第一句' },
                    { role: 'assistant', content: '第一轮回复内容' },
                    { role: 'user', content: '第二句' }
                ]
            });
            assert.equal(t2.sessionReused, true);
            assert.equal(t2.usage.estimated, true);
            assert.equal(t2.usage.cache_estimated, true);
            assert.equal(t2.usage.prompt_tokens_details.cached_tokens, 2400);
            assert.ok(t2.usage.prompt_tokens > 2400);
        } finally {
            await noUsageBridge.dispose();
        }
    });

    await checkAsync('缓存复用回归：example system name 污染、动态世界书/时间宏、正则清洗与 Swipe 区分', async () => {
        // 1) 端到端：payload 含 char_name 且 system 示例消息带 name，但真实 assistant 对话不带 name，仍应命中复用
        const nameBugEvents = [];
        const nameBugFetch = createStAcpFetchInterceptor({
            originalFetch: baseFetch,
            getConversationKey: () => 'char::401::example-name-regression',
            getChatLabel: () => '示例名回归测试',
            getAssistantName: () => '星澜',
            onSessionEvent: (ev) => nameBugEvents.push(ev)
        });

        await (await nameBugFetch('/api/backends/chat-completions/generate', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                chat_completion_source: 'custom',
                custom_url: ACP_SENTINEL_URL,
                model: 'gemini-4-neon-high',
                char_name: '星澜',
                stream: false,
                messages: [
                    { role: 'system', content: '核心主预设：这是一个奇幻冒险故事，遵循细腻叙事与角色一致性。' },
                    { role: 'system', name: 'example_user', content: '示例用户发言' },
                    { role: 'system', name: 'example_assistant', content: '示例角色发言' },
                    { role: 'user', content: '推开酒馆大门' }
                ]
            })
        })).json();

        await (await nameBugFetch('/api/backends/chat-completions/generate', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                chat_completion_source: 'custom',
                custom_url: ACP_SENTINEL_URL,
                model: 'gemini-4-neon-high',
                char_name: '星澜',
                stream: false,
                messages: [
                    { role: 'system', content: '核心主预设：这是一个奇幻冒险故事，遵循细腻叙事与角色一致性。' },
                    { role: 'system', name: 'example_user', content: '示例用户发言' },
                    { role: 'system', name: 'example_assistant', content: '示例角色发言' },
                    { role: 'user', content: '推开酒馆大门' },
                    { role: 'assistant', content: '你好，旅人！欢迎来到酒馆。' },
                    { role: 'user', content: '点一杯麦酒' }
                ]
            })
        })).json();

        assert.equal(nameBugEvents[0].reused, false);
        assert.equal(nameBugEvents[1].reused, true, 'system 示例消息带 name 或 payload 含 char_name 时不得污染无 name 的 assistant 哈希');

        // 2) 纯函数：前置 leadingSystem 动态触发世界书条目 -> 复用会话并增量注入新世界书；大幅切换预设 -> 重建 fresh
        const baseSys = '主预设核心设定：' + '这是一段稳定的长篇世界观与角色行为准则。'.repeat(12);
        const turn1 = planAcpTurn({
            messages: [
                { role: 'system', content: baseSys },
                { role: 'user', content: '走进小镇' }
            ]
        });
        const rawAssistantReply = '<thinking>思考中</thinking>\n<content>小镇的石板路在雨后泛着微光，远处的铁匠铺传来清脆的打铁声，老板娘向你挥了挥手。</content>\n<details><summary>状态栏</summary>HP: 100</details>';
        const next1 = computeNextConfirmedPrefix({
            dialogueEntries: turn1.dialogueEntries,
            assistantText: rawAssistantReply,
            assistantName: '星澜'
        });
        const sess1 = {
            sessionId: 'sess-cache-reg',
            systemHash: turn1.systemHash,
            leadingSystemHashes: turn1.leadingSystemHashes,
            rolloverMarkerDigest: turn1.rolloverMarkerDigest,
            sentSystemNoteHashes: turn1.sentSystemNoteHashes,
            ...next1
        };

        // 第 2 轮：新增动态世界书条目 + 酒馆正则剥离了 <thinking>/<details>/<content> 标签并加上 "星澜: " 前缀
        const turn2 = planAcpTurn({
            messages: [
                { role: 'system', content: baseSys },
                { role: 'system', content: '【动态世界书·铁匠铺】老铁匠格伦擅长锻造附魔秘银武器。' },
                { role: 'user', content: '走进小镇' },
                { role: 'assistant', content: '星澜: 小镇的石板路在雨后泛着微光，远处的铁匠铺传来清脆的打铁声，老板娘向你挥了挥手。' },
                { role: 'user', content: '去铁匠铺看看' }
            ],
            previousSession: sess1
        });
        assert.equal(turn2.mode, 'reuse', '动态世界书增量 + 正则清洗后的上一轮回复应命中复用');
        assert.ok(turn2.promptBlocks[0].text.includes('老铁匠格伦'), '新触发的世界书应作为增量上下文附带发送');

        // 3) 用户单次 Swipe 重抽最新 1 条回复（轻量分歧 <= 2）-> 复用会话保住前缀缓存，并通过 [Synced Dialogue] 同步新草稿
        const turnSwipe = planAcpTurn({
            messages: [
                { role: 'system', content: baseSys },
                { role: 'user', content: '走进小镇' },
                { role: 'assistant', content: '暴风雪瞬间吞没了整座山谷，你在漆黑的洞穴中独自醒来，四周一片死寂。' },
                { role: 'user', content: '点燃火把' }
            ],
            previousSession: sess1
        });
        assert.equal(turnSwipe.mode, 'reuse', '单次轻量 Swipe 分歧应复用会话并增量同步，避免销毁前缀缓存');
        assert.ok(turnSwipe.promptBlocks[0].text.includes('[Synced Dialogue]'), '轻量分歧应注入 [Synced Dialogue] 对齐最新剧情');
        assert.ok(turnSwipe.promptBlocks[0].text.includes('暴风雪瞬间吞没了整座山谷'));

        // 4) max_context 滑动窗口裁掉最早楼层 + 行级 Diff（Markdown 表格单行变更只发变化行，不重发整表）
        const tableTurn1 = planAcpTurn({
            messages: [
                { role: 'system', content: baseSys },
                { role: 'user', content: '第一幕：出发' },
                { role: 'assistant', content: '第一幕回复：整理行囊。' },
                { role: 'user', content: '第二幕：入城' },
                { role: 'system', content: '| 角色 | HP | 状态 |\n| --- | --- | --- |\n| 旅人 | 100 | 健康 |\n| 星澜 | 95 | 警戒 |' }
            ],
            trailingDedupMode: 'full'
        });
        const tableNext1 = computeNextConfirmedPrefix({
            dialogueEntries: tableTurn1.dialogueEntries,
            assistantText: '第二幕回复：抵达城门。'
        });
        const tableSess1 = {
            sessionId: 'sess-window-diff',
            systemHash: tableTurn1.systemHash,
            leadingSystemHashes: tableTurn1.leadingSystemHashes,
            rolloverMarkerDigest: tableTurn1.rolloverMarkerDigest,
            sentSystemNoteHashes: tableTurn1.sentSystemNoteHashes,
            ...tableNext1
        };
        const tableTurn2 = planAcpTurn({
            messages: [
                { role: 'system', content: baseSys },
                // 模拟 max_context 滑窗裁掉了「第一幕：出发」与「第一幕回复」
                { role: 'user', content: '第二幕：入城' },
                { role: 'assistant', content: '第二幕回复：抵达城门。' },
                { role: 'user', content: '第三幕：进酒馆' },
                { role: 'system', content: '| 角色 | HP | 状态 |\n| --- | --- | --- |\n| 旅人 | 80 | 轻伤 |\n| 星澜 | 95 | 警戒 |' }
            ],
            previousSession: tableSess1,
            trailingDedupMode: 'full'
        });
        assert.equal(tableTurn2.mode, 'reuse', 'max_context 滑动窗口裁掉早期楼层后应继续复用会话');
        assert.equal(tableTurn2.reuseReason, 'sliding_window');
        assert.ok(tableTurn2.promptBlocks[0].text.includes('| 旅人 | 80 | 轻伤 |'), '表格变化行应增量下发');
        assert.ok(!tableTurn2.promptBlocks[0].text.includes('| 星澜 | 95 | 警戒 |'), '未变化的表格行不应重复下发');

        // 5) 深度分歧（多轮历史整体被改写 > 2 条）-> 必须重建 fresh 会话
        const deepDiv = planAcpTurn({
            messages: [
                { role: 'system', content: baseSys },
                { role: 'user', content: '完全改写的旧一幕' },
                { role: 'assistant', content: '完全改写的旧一幕回复' },
                { role: 'user', content: '完全改写的旧二幕' },
                { role: 'assistant', content: '完全改写的旧二幕回复' },
                { role: 'user', content: '继续' }
            ],
            previousSession: tableSess1
        });
        assert.equal(deepDiv.mode, 'fresh', '深度历史分歧（>2条）应安全重建 fresh 会话');

        // 6) 单个大段 leadingSystem 中仅微调一行时间宏 -> 仍按行级重叠度复用会话，且仅增量下发变化行
        const singleBlockSys1 = [
            '主预设规则一：严格遵循角色设定与世界观一致性。',
            '主预设规则二：保持细腻的感官描写与对话张力。',
            '主预设规则三：不得代替用户决定行动或心理独白。',
            '当前时间：2026-12-14 11:30'
        ].join('\n');
        const singleBlockSys2 = [
            '主预设规则一：严格遵循角色设定与世界观一致性。',
            '主预设规则二：保持细腻的感官描写与对话张力。',
            '主预设规则三：不得代替用户决定行动或心理独白。',
            '当前时间：2026-12-14 11:31'
        ].join('\n');
        const sbTurn1 = planAcpTurn({
            messages: [
                { role: 'system', content: singleBlockSys1 },
                { role: 'user', content: '查看怀表' }
            ]
        });
        const sbNext1 = computeNextConfirmedPrefix({ dialogueEntries: sbTurn1.dialogueEntries, assistantText: '指针指向十一点半。' });
        const sbTurn2 = planAcpTurn({
            messages: [
                { role: 'system', content: singleBlockSys2 },
                { role: 'user', content: '查看怀表' },
                { role: 'assistant', content: '指针指向十一点半。' },
                { role: 'user', content: '一分钟后呢' }
            ],
            previousSession: {
                sessionId: 'sess-single-block-macro',
                systemHash: sbTurn1.systemHash,
                leadingSystemHashes: sbTurn1.leadingSystemHashes,
                rolloverMarkerDigest: sbTurn1.rolloverMarkerDigest,
                sentSystemNoteHashes: sbTurn1.sentSystemNoteHashes,
                ...sbNext1
            }
        });
        assert.equal(sbTurn2.mode, 'reuse', '单大段 leadingSystem 仅微调一行时间宏时应保持复用');
        assert.ok(sbTurn2.promptBlocks[0].text.includes('当前时间：2026-12-14 11:31'));
        assert.ok(!sbTurn2.promptBlocks[0].text.includes('主预设规则一'), '未变动的静态规则行不应随时间宏微调重发');

        // 7) 用户大幅切换预设 -> 必须重建 fresh 会话
        const turnNewPreset = planAcpTurn({
            messages: [
                { role: 'system', content: '全新科幻赛博朋克预设：2099 年的新东京霓虹闪烁，完全不同的规则体系。' },
                { role: 'user', content: '走进小镇' },
                { role: 'assistant', content: rawAssistantReply },
                { role: 'user', content: '继续' }
            ],
            previousSession: sess1
        });
        assert.equal(turnNewPreset.mode, 'fresh', '大幅切换预设时应安全重建 fresh 会话');
        assert.equal(turnNewPreset.reuseReason, 'system_changed');

        // 8) 会话保鲜策略 stateless 每轮重建 & 长会话上下文 Token 阈值触发
        const statelessPlan = planAcpTurn({
            messages: [
                { role: 'system', content: baseSys },
                { role: 'user', content: '走进小镇' },
                { role: 'assistant', content: rawAssistantReply },
                { role: 'user', content: '继续' }
            ],
            previousSession: sess1,
            sessionPolicy: 'stateless'
        });
        assert.equal(statelessPlan.mode, 'fresh');
        assert.equal(statelessPlan.reuseReason, 'policy_stateless');

        const ctxTriggerPlan = collectRolloverPlan([
            { is_user: true, is_system: false, mes: 'u1' },
            { is_user: false, is_system: false, mes: 'a1' },
            { is_user: true, is_system: false, mes: 'u2' }
        ], { keepFloors: 1, triggerInterval: 50, contextUsed: 320000, contextTriggerTokens: 300000 });
        assert.equal(ctxTriggerPlan.shouldRollover, true, '上下文达到 Token 阈值时即使楼层未满也应触发自动总结');
        assert.equal(ctxTriggerPlan.triggerReason, 'context_tokens');
    });

    await checkAsync('三层提示词编排、工具提示词库/原生 Skill、白名单 read_file、提示词查看器与诊断日志端到端验证', async () => {
        const chatKey = 'char::501::layers-e2e';

        // 1) 保存全局三层提示词与标准 .md 工具提示词库
        const saveGlobalRes = await (await fetch(`${baseUrl}/api/plugins/antigravity-acp/prompt-layers/global`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                profile: {
                    agentsMd: '全局铁律：保持沉浸式第三人称叙事。',
                    systemPrompt: '系统文风：细腻克制。',
                    tailReminder: {
                        mode: 'manual',
                        interval: 5,
                        content: '本轮请重点描写环境光影。',
                        includeFullPreset: false
                    },
                    toolPrompts: {
                        mode: 'md',
                        readMode: 'mandatory',
                        items: [
                            { id: 'world-rules', name: '世界规则', description: '魔法体系设定', content: '魔法需要消耗魔力值。', enabled: true }
                        ]
                    }
                }
            })
        })).json();
        assert.equal(saveGlobalRes.ok, true);

        // 2) 预约当前对话下轮尾部提醒
        const tailNextRes = await (await fetch(`${baseUrl}/api/plugins/antigravity-acp/prompt-layers/tail-next`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ chatKey, pending: true })
        })).json();
        assert.equal(tailNextRes.nextTailPending, true);

        // 3) 发起一轮 /chat，验证尾部提醒注入、AGENTS.md & .agents/st-prompts 落盘、提示词查看器与诊断日志
        const turnId = 'turn-layers-e2e-1';
        const chatRes = await (await fetch(`${baseUrl}/api/plugins/antigravity-acp/chat`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                turnId,
                conversationKey: chatKey,
                model: 'gemini-4-neon-high',
                stream: false,
                messages: [
                    { role: 'system', content: '前置设定' },
                    { role: 'user', content: '走进遗迹' }
                ]
            })
        })).json();
        assert.equal(chatRes.ok, true);
        assert.equal(chatRes.tailReminderTriggered, true, '预约的下轮尾部提醒应在本轮触发');

        // 4) 验证提示词查看器可查到实发内容与尾部提醒块
        const inspectRes = await (await fetch(`${baseUrl}/api/plugins/antigravity-acp/prompt-inspector?turnId=${encodeURIComponent(turnId)}`)).json();
        assert.equal(inspectRes.ok, true);
        assert.ok(inspectRes.snapshot && inspectRes.snapshot.promptText.includes('[Tail Reminder]'));
        assert.ok(inspectRes.snapshot.promptText.includes('本轮请重点描写环境光影'));

        // 5) 验证下轮预约已自动复位，且诊断日志包含本轮记录
        const layerStateAfter = await (await fetch(`${baseUrl}/api/plugins/antigravity-acp/prompt-layers?chatKey=${encodeURIComponent(chatKey)}`)).json();
        assert.equal(layerStateAfter.nextTailPending, false, '消费后下轮预约应自动复位');

        const diagRes = await (await fetch(`${baseUrl}/api/plugins/antigravity-acp/diagnostics?limit=20`)).json();
        assert.equal(diagRes.ok, true);
        assert.ok(Array.isArray(diagRes.logs) && diagRes.logs.length > 0);

        // 6) 验证 PreToolUse 白名单物理放行：白名单目录内 read_file 放行，越界路径与 write/bash 工具一律拒绝
        const wsDir = path.join(tmpDir, 'acp-data', 'users', 'default-user', 'acp-workspace');
        const denyScript = path.join(wsDir, '.agents', 'deny-tools.mjs');
        const allowedRuleFile = path.join(wsDir, '.agents', 'st-prompts', 'world-rules.md');
        assert.ok(await fs.stat(allowedRuleFile).then(() => true, () => false), '工具提示词库规则文件应已同步落盘');

        const { spawnSync } = await import('node:child_process');
        const allowRun = spawnSync(process.execPath, [denyScript], {
            input: JSON.stringify({ tool_name: 'read_file', tool_input: { path: allowedRuleFile } }),
            encoding: 'utf8'
        });
        assert.equal(JSON.parse(allowRun.stdout.trim()).decision, 'allow', '白名单内只读文件 read_file 应放行');

        const denyEscapeRun = spawnSync(process.execPath, [denyScript], {
            input: JSON.stringify({ tool_name: 'read_file', tool_input: { path: path.join(wsDir, '..', 'acp-sessions.json') } }),
            encoding: 'utf8'
        });
        assert.equal(JSON.parse(denyEscapeRun.stdout.trim()).decision, 'deny', '白名单外路径穿越 read_file 必须物理拒绝');

        const denyWriteRun = spawnSync(process.execPath, [denyScript], {
            input: JSON.stringify({ tool_name: 'write_file', tool_input: { path: allowedRuleFile } }),
            encoding: 'utf8'
        });
        assert.equal(JSON.parse(denyWriteRun.stdout.trim()).decision, 'deny', '即便在白名单目录内，任何写入工具也必须物理拒绝');

        // 7) 切为原生 Skill 模式并验证 .agents/skills/<slug>/SKILL.md 落盘
        await fetch(`${baseUrl}/api/plugins/antigravity-acp/prompt-layers/chat`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                chatKey,
                mode: 'custom',
                profile: {
                    agentsMd: '单对话铁律',
                    systemPrompt: '单对话系统层',
                    toolPrompts: {
                        mode: 'native_skill',
                        readMode: 'on_demand',
                        items: [{ id: 'combat-skill', name: '战斗检定', description: '战斗规则', content: '使用 d20 检定。', enabled: true }]
                    }
                }
            })
        });
        const sInfo = await (await fetch(`${baseUrl}/api/plugins/antigravity-acp/session-info?chatKey=${encodeURIComponent(chatKey)}`)).json();
        assert.equal(sInfo.needsSessionRefresh, true, '修改当前对话 systemPrompt 后应提示需换新会话生效');

        await fetch(`${baseUrl}/api/plugins/antigravity-acp/chat`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                turnId: 'turn-layers-e2e-2',
                conversationKey: chatKey,
                model: 'gemini-4-neon-high',
                stream: false,
                messages: [
                    { role: 'system', content: '前置设定' },
                    { role: 'user', content: '走进遗迹' },
                    { role: 'assistant', content: '你好，旅人！欢迎来到酒馆。' },
                    { role: 'user', content: '拔剑戒备' }
                ]
            })
        });
        const nativeSkillFile = path.join(wsDir, '.agents', 'skills', 'combat-skill', 'SKILL.md');
        assert.ok(await fs.stat(nativeSkillFile).then(() => true, () => false), '原生 Skill 模式应落盘至 .agents/skills/<slug>/SKILL.md');
    });

    await checkAsync('预设提示词位置回归：末尾 assistant 预填剥离至 [Prefill Hint]、保留深度系统注记与跨轮缓存复用', async () => {
        // 1) 首轮含前置系统预设 + 历史 + 本轮 user + depth-0 系统注记 + 预设末尾 assistant 预填 + 尾部提醒
        const prefillTurn1 = planAcpTurn({
            messages: [
                { role: 'system', content: '主预设规则：严格第三人称。' },
                { role: 'assistant', content: '夜色降临，酒馆灯火通明。' },
                { role: 'user', content: '我推开木门走了进去。' },
                { role: 'system', content: '深度0指令：请先输出思考再写正文。' },
                { role: 'assistant', content: '<thinking>\n好的，我将开始续写：' }
            ],
            previousSession: null,
            tailReminderContent: '不要省略环境描写。',
            compatAssistantPrefill: true
        });
        assert.equal(prefillTurn1.mode, 'fresh');
        assert.equal(prefillTurn1.prefillStripped, true, '应识别并剥离预设末尾 assistant 预填');
        const text1 = prefillTurn1.promptBlocks[0].text;
        const idxLead = text1.indexOf('[Story Guidelines & World Settings]');
        const idxHist = text1.indexOf('[Conversation History]');
        const idxCurrUser = text1.indexOf('[Current User Message]');
        const idxPostHist = text1.indexOf('[Post-History & Scene Instructions]');
        const idxTailRem = text1.indexOf('[Tail Reminder]');
        const idxPrefill = text1.indexOf('[Prefill Hint]');
        assert.ok(idxLead >= 0 && idxHist > idxLead && idxCurrUser > idxHist, '首轮应依次排列：前置预设 < 历史 < 当前用户消息');
        assert.ok(idxPostHist > idxCurrUser && idxTailRem > idxPostHist && idxPrefill > idxTailRem, '尾部应依次排列：Post-History < Tail Reminder < Prefill Hint');
        assert.ok(text1.includes('深度0指令：请先输出思考再写正文。'), '挂载在预填前的深度0系统注记必须保留在 Post-History 中');
        assert.ok(!text1.includes('Continue seamlessly from the last assistant message above'), '剥离预填后不应误把本轮当成继续生成');

        // 2) 模拟首轮生成完成并进入第二轮（旧预填已从历史消失，新轮末尾附带新预填），应无缝命中增量复用
        const nextPrefix = computeNextConfirmedPrefix({
            dialogueEntries: prefillTurn1.dialogueEntries,
            assistantText: '木门吱呀作响，壁炉的暖意扑面而来。'
        });
        const prevSess = {
            sessionId: 'sess-prefill-1',
            systemHash: prefillTurn1.systemHash,
            leadingSystemHashes: prefillTurn1.leadingSystemHashes,
            rolloverMarkerDigest: prefillTurn1.rolloverMarkerDigest,
            sentSystemNoteHashes: prefillTurn1.sentSystemNoteHashes,
            ...nextPrefix
        };
        const prefillTurn2 = planAcpTurn({
            messages: [
                { role: 'system', content: '主预设规则：严格第三人称。' },
                { role: 'assistant', content: '夜色降临，酒馆灯火通明。' },
                { role: 'user', content: '我推开木门走了进去。' },
                { role: 'assistant', content: '木门吱呀作响，壁炉的暖意扑面而来。' },
                { role: 'user', content: '我走到吧台前坐下。' },
                { role: 'system', content: '深度0指令：请先输出思考再写正文。' },
                { role: 'assistant', content: '<thinking>\n继续续写：' }
            ],
            previousSession: prevSess,
            trailingDedupMode: 'balanced',
            compatAssistantPrefill: true
        });
        assert.equal(prefillTurn2.mode, 'reuse', '带预设预填的第二轮应命中 ACP 会话复用而非重建');
        assert.equal(prefillTurn2.prefillStripped, true);
        assert.ok(prefillTurn2.promptBlocks[0].text.includes('我走到吧台前坐下。'));
        assert.ok(prefillTurn2.promptBlocks[0].text.includes('[Prefill Hint]'));

        // 3) 端到端验证 /chat 传入 compatAssistantPrefill=true 时透传并正确放置 [Prefill Hint]
        const prefillChatKey = 'char::502::prefill-e2e';
        const turnPrefill = 'turn-prefill-e2e-1';
        const resPrefill = await (await fetch(`${baseUrl}/api/plugins/antigravity-acp/chat`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                turnId: turnPrefill,
                conversationKey: prefillChatKey,
                model: 'gemini-4-neon-high',
                stream: false,
                compatAssistantPrefill: true,
                messages: [
                    { role: 'system', content: '前置设定' },
                    { role: 'assistant', content: '开场白' },
                    { role: 'user', content: '你好' },
                    { role: 'assistant', content: '<thinking>' }
                ]
            })
        })).json();
        assert.equal(resPrefill.ok, true);
        const inspectPrefill = await (await fetch(`${baseUrl}/api/plugins/antigravity-acp/prompt-inspector?turnId=${encodeURIComponent(turnPrefill)}`)).json();
        assert.ok(inspectPrefill.snapshot.promptText.includes('[Current User Message]'));
        assert.ok(inspectPrefill.snapshot.promptText.includes('[Prefill Hint]'));

        // 4) 复现真实酒馆预设：[Start a new Chat] 之前含 user/assistant 角色预设与角色卡/世界书
        const stRealTurn1 = planAcpTurn({
            messages: [
                { role: 'system', content: '顶层主预设规则：严格沉浸式叙事。' },
                { role: 'user', content: '请确认你已理解以上写作规范。' },
                { role: 'assistant', content: '好的，我已完全理解并严格遵守。' },
                { role: 'system', content: '角色卡设定与常驻世界书 A。\n\n[Start a new Chat]' },
                { role: 'assistant', content: '夜色降临，公寓窗外微风凉爽。' },
                { role: 'user', content: '我揉了揉眼睛坐起身。' },
                { role: 'system', content: 'Post-History 尾注指令。' }
            ],
            previousSession: null
        });
        assert.equal(stRealTurn1.mode, 'fresh');
        assert.equal(stRealTurn1.dialogueEntries.length, 2, '[Start a new Chat] 之前的预设 user/assistant 不应计入真实对话历史');
        const realText1 = stRealTurn1.promptBlocks[0].text;
        const posGuide = realText1.indexOf('[Story Guidelines & World Settings]');
        const posHist = realText1.indexOf('[Conversation History]');
        const posWorldA = realText1.indexOf('角色卡设定与常驻世界书 A');
        const posPresetAck = realText1.indexOf('好的，我已完全理解并严格遵守');
        const posGreeting = realText1.indexOf('夜色降临，公寓窗外微风凉爽');
        assert.ok(posGuide >= 0 && posPresetAck > posGuide && posWorldA > posPresetAck && posHist > posWorldA && posGreeting > posHist,
            '预设框架、角色卡与前置世界书必须位于 [Story Guidelines & World Settings] 内，[Conversation History] 仅从开场白开始');

        // 5) 第二轮续聊：前置世界书新增动态条目 + 历史中段 Depth-N 动态注记均应通过 [Updated Worldbook & System Context] 送达，且保持复用
        const stRealNext = computeNextConfirmedPrefix({
            dialogueEntries: stRealTurn1.dialogueEntries,
            assistantText: '她笑着递来一杯温水。'
        });
        const stRealSess = {
            sessionId: 'sess-real-st-1',
            systemHash: stRealTurn1.systemHash,
            leadingSystemHashes: stRealTurn1.leadingSystemHashes,
            rolloverMarkerDigest: stRealTurn1.rolloverMarkerDigest,
            sentSystemNoteHashes: stRealTurn1.sentSystemNoteHashes,
            ...stRealNext
        };
        const stRealTurn2 = planAcpTurn({
            messages: [
                { role: 'system', content: '顶层主预设规则：严格沉浸式叙事。' },
                { role: 'user', content: '请确认你已理解以上写作规范。' },
                { role: 'assistant', content: '好的，我已完全理解并严格遵守。' },
                { role: 'system', content: '角色卡设定与常驻世界书 A。\n\n动态触发世界书 B：向阳路小区夜市开放。\n\n[Start a new Chat]' },
                { role: 'assistant', content: '夜色降临，公寓窗外微风凉爽。' },
                { role: 'system', content: 'Depth-2 动态提醒：注意主角当前体力正常。' },
                { role: 'user', content: '我揉了揉眼睛坐起身。' },
                { role: 'assistant', content: '她笑着递来一杯温水。' },
                { role: 'user', content: '我们去夜市逛逛吧。' },
                { role: 'system', content: 'Post-History 尾注指令。' }
            ],
            previousSession: stRealSess,
            trailingDedupMode: 'balanced'
        });
        assert.equal(stRealTurn2.mode, 'reuse', '新增动态世界书与 Depth-N 注记时应继续复用 ACP 会话');
        const realText2 = stRealTurn2.promptBlocks[0].text;
        assert.ok(realText2.includes('[Updated Worldbook & System Context]'));
        assert.ok(realText2.includes('动态触发世界书 B：向阳路小区夜市开放'), '前置新增动态世界书应增量下发');
        assert.ok(realText2.includes('Depth-2 动态提醒：注意主角当前体力正常'), '历史中段新增 Depth-N 系统注记不得被静默丢弃');
        assert.ok(!realText2.includes('角色卡设定与常驻世界书 A'), '未变动的常驻世界书不应重复下发');

        // 6) 长 Depth-0 世界书在 balanced 模式下不得因单段 <= 900 字被切碎重发，仅发送新增动态世界书与核心锚点
        const longDepth0WbTurn1 = [
            '# 世界观概况与社会规则',
            '第一段较长背景设定：' + '背景说明。'.repeat(220),
            '第二段短规则：但无论如何，这是一条不超过九百字的静态世界书短段落。',
            '第三段短规则：另一条不超过九百字的法律地位与权利归属说明。',
            '<FORMAT>请严格输出标准正文与状态栏。</FORMAT>'
        ].join('\n\n');
        const wbPlan1 = planAcpTurn({
            messages: [
                { role: 'system', content: '顶层预设' },
                { role: 'user', content: '开始' },
                { role: 'system', content: longDepth0WbTurn1 }
            ],
            previousSession: null,
            trailingDedupMode: 'balanced'
        });
        const wbNext = computeNextConfirmedPrefix({
            dialogueEntries: wbPlan1.dialogueEntries,
            assistantText: '第一轮回复正文。'
        });
        const wbSess = {
            sessionId: 'sess-wb-balanced-1',
            systemHash: wbPlan1.systemHash,
            leadingSystemHashes: wbPlan1.leadingSystemHashes,
            rolloverMarkerDigest: wbPlan1.rolloverMarkerDigest,
            sentSystemNoteHashes: wbPlan1.sentSystemNoteHashes,
            ...wbNext
        };
        const longDepth0WbTurn2 = `${longDepth0WbTurn1}\n\n# 组织档案: 面影馆\n本轮新触发的动态世界书条目。`;
        const wbPlan2 = planAcpTurn({
            messages: [
                { role: 'system', content: '顶层预设' },
                { role: 'user', content: '开始' },
                { role: 'assistant', content: '第一轮回复正文。' },
                { role: 'user', content: '继续' },
                { role: 'system', content: longDepth0WbTurn2 }
            ],
            previousSession: wbSess,
            trailingDedupMode: 'balanced'
        });
        assert.equal(wbPlan2.mode, 'reuse');
        const wbText2 = wbPlan2.promptBlocks[0].text;
        assert.ok(!wbText2.includes('第二段短规则：但无论如何'), 'balanced 模式下长世界书内的已发送短段落不应重复下发');
        assert.ok(!wbText2.includes('第三段短规则：另一条不超过九百字'), 'balanced 模式下长世界书内的已发送短段落不应重复下发');
        assert.ok(wbText2.includes('# 组织档案: 面影馆'), '本轮新触发的动态世界书条目应完整下发');
        assert.ok(wbText2.includes('<FORMAT>请严格输出标准正文与状态栏。</FORMAT>'), 'balanced 模式下核心锚点段仍应保留');

        // 7) 对齐 RP-Hub 头尾结构：首轮超大 Post-History 中的静态预设规则自动提升至 [Story Guidelines & World Settings]，仅动态变量与短执行锚点留尾
        const stHeavyPostHistory = [
            '# 世界观概况与社会规则\n' + '静态世界观设定正文。'.repeat(120),
            '<status_current_variables>\n时间: 2024-07-19 00:03\n地点: 公寓\n</status_current_variables>',
            '<Supplementary_Setting>\n补充人物设定与背景档案。\n</Supplementary_Setting>',
            '<World_Laws>\n核心输出规范与因果衍化法则。\n</World_Laws>',
            '<Format_Template>\n时空输出模板。\n</Format_Template>',
            '<NSFW_Rule>\n亲密描写规范正文。\n</NSFW_Rule>',
            '<GuanNeng_Rule>\n官能入戏规范正文。\n</GuanNeng_Rule>',
            '<FORMAT>\n请严格遵守输出格式。\n</FORMAT>',
            '# 终局执行命令\n开始续写。'
        ].join('\n\n');
        const hoistedTurn1 = planAcpTurn({
            messages: [
                { role: 'system', content: '<Core_Identity>\n顶层身份设定\n</Core_Identity>\n\n[Start a new Chat]' },
                { role: 'assistant', content: '夏日的午后，微风拂过窗台。' },
                { role: 'user', content: '开始' },
                { role: 'system', content: stHeavyPostHistory }
            ],
            previousSession: null,
            trailingDedupMode: 'balanced'
        });
        assert.equal(hoistedTurn1.mode, 'fresh');
        const hText1 = hoistedTurn1.promptBlocks[0].text;
        const idxHead = hText1.indexOf('[Story Guidelines & World Settings]');
        const idxHistH = hText1.indexOf('[Conversation History]');
        const idxUserH = hText1.indexOf('[Current User Message]');
        const idxTailH = hText1.indexOf('[Post-History & Scene Instructions]');
        assert.ok(idxHead >= 0 && idxHistH > idxHead && idxUserH > idxHistH && idxTailH > idxUserH);
        for (const tag of ['<Supplementary_Setting>', '<World_Laws>', '<Format_Template>', '<NSFW_Rule>', '<GuanNeng_Rule>', '# 世界观概况与社会规则']) {
            const pos = hText1.indexOf(tag);
            assert.ok(pos > idxHead && pos < idxHistH, `静态预设/世界书 ${tag} 应提升至头部 [Story Guidelines & World Settings]`);
        }
        for (const tailTag of ['<status_current_variables>', '<FORMAT>', '# 终局执行命令']) {
            const pos = hText1.indexOf(tailTag);
            assert.ok(pos > idxTailH, `动态状态/短执行锚点 ${tailTag} 应保留在尾部 [Post-History & Scene Instructions]`);
        }
    });
} finally {
    await plugin.exit();
    await new Promise((resolve) => server.close(resolve));
    await fs.rm(tmpDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
}


// 两次登录之间不得复用 agy 数据，也不得删除普通聊天、代理或其他用户的目录。
await checkAsync('登录前隔离清理、并发互斥、代理持久化及错误路径保护', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'acp-account-test-'));
    const homeDir = path.join(root, 'acp-home');
    const workspaceDir = path.join(root, 'acp-workspace');
    const opts = { dataDir: root, homeDir, workspaceDir, managedAccount: true };
    const bridge = new AcpRuntimeBridge(opts);
    try {
        const secret = 'socks5://tester:private123@localhost:1080';
        await assert.rejects(bridge.setProxy('ftp://example.org:80'), { statusCode: 400 });
        await assert.rejects(bridge.setProxy('http://x:8080/bad'), { statusCode: 400 });
        const result = await bridge.setProxy(secret);
        assert.equal(result.proxyProtocol, 'socks5');
        assert.doesNotMatch(JSON.stringify(result), /private123/);
        assert.doesNotMatch(sanitizeLogText(secret), /private123/);
        assert.equal(new AcpRuntimeBridge(opts)._buildChildEnv().HTTPS_PROXY, secret);
        assert.equal(result.proxyEnabled, true);
        await assert.rejects(bridge.setProxy(undefined, 'false'), { statusCode: 400 });
        const off = await bridge.setProxy(undefined, false);
        assert.equal(off.proxyEnabled, false);
        assert.equal(off.proxyProtocol, 'socks5');
        assert.doesNotMatch(JSON.stringify(off), /private123/);
        const restarted = new AcpRuntimeBridge(opts);
        assert.equal(restarted.proxy.enabled, false);
        assert.equal(restarted._buildChildEnv().HTTPS_PROXY, '');
        await restarted.setProxy(undefined, true);
        assert.equal(restarted._buildChildEnv().HTTPS_PROXY, secret);
        await bridge.setProxy(undefined, true);
        // 此处只测清理，实际代理握手由 test-acp-routing.mjs 覆盖。
        bridge.proxy.requireTunnel = async () => {};
        await fs.writeFile(path.join(root, 'chats.json'), 'keep');
        await bridge.ensureWorkspaceDir();
        const markers = ['acp-home/credential', 'acp-workspace/acp-runtime.log', 'acp-sessions.json', 'acp-usage-ledger.json'];
        for (const item of markers) await fs.writeFile(path.join(root, item), 'old');
        bridge.sessions.set('old', { sessionId: 'old' });
        bridge.cachedQuota = [{ name: 'previous' }];
        bridge._authenticate = async () => {
            for (const item of markers) await assert.rejects(fs.stat(path.join(root, item)), { code: 'ENOENT' });
            assert.equal(bridge.sessions.size, 0);
            assert.equal(bridge.cachedQuota, null);
            assert.equal(bridge._buildChildEnv().https_proxy, secret);
            assert.equal(await fs.readFile(path.join(root, 'chats.json'), 'utf8'), 'keep');
            return true;
        };
        bridge._pendingTurns = 1;
        await assert.rejects(bridge.authenticate(), { statusCode: 409 });
        bridge._pendingTurns = 0;
        const login = bridge.authenticate();
        await assert.rejects(bridge.authenticate(), { statusCode: 409 });
        assert.equal(await login, true);
        await bridge.setProxy('http://localhost:8080');
        assert.equal(bridge._buildChildEnv().HTTP_PROXY, 'http://localhost:8080');
        await bridge.setProxy('');
        assert.equal(new AcpRuntimeBridge(opts).proxy.protocol, '');
        bridge.homeDir = root;
        await assert.rejects(bridge.authenticate(), { statusCode: 503 });
        assert.equal(await fs.readFile(path.join(root, 'chats.json'), 'utf8'), 'keep');
    } finally {
        await bridge.dispose();
        await fs.rm(root, { recursive: true, force: true });
    }
});

console.log(`\n结果: ${failed ? '失败' : '通过'} — ${passed}/${passed + failed} 项断言`);
process.exit(failed ? 1 : 0);
