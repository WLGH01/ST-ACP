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
import { computeNextConfirmedPrefix, planAcpTurn } from '../server-plugin/acp-message-adapter.mjs';
import { AcpRuntimeBridge } from '../server-plugin/acp-runtime.mjs';
import {
    ACP_SENTINEL_URL,
    createStAcpFetchInterceptor,
    isAcpSentinelUrl,
    isTestMessageRequest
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
await fs.writeFile(usageCounterFile, '0', 'utf8');
await fs.writeFile(promptLogFile, '', 'utf8');

await fs.writeFile(mockAcpScript, `
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';

const home = process.env.HOME || process.env.USERPROFILE || '';
const flagFile = path.join(home, '.gemini', 'mock-authed');
const usageCounterFile = ${JSON.stringify(usageCounterFile)};
const promptLogFile = ${JSON.stringify(promptLogFile)};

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
let seq = 1;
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
        const sid = 'sess-' + (seq++);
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
    if (msg.method === 'session/set_model') {
        const s = sessions.get(msg.params.sessionId);
        if (s) s.modelId = msg.params.modelId;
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
        assert.equal(step2.status.quotaSource, 'agy-usage-cli');
    });

    await checkAsync('多用户按 handle 严格隔离（user-b 未登录不受 default-user 影响）', async () => {
        const sb = await (await fetch(`${baseUrl}/api/plugins/antigravity-acp/status?quota=0`, {
            headers: { 'x-test-user': 'user-b' }
        })).json();
        assert.equal(sb.status, 'unauthenticated');
        assert.equal(sb.authenticated, false);
    });

    await checkAsync('额度查询命中 60s TTL 缓存，forceQuota=1 才重新拉起 CLI', async () => {
        const before = Number(await fs.readFile(usageCounterFile, 'utf8'));
        const s1 = await (await fetch(`${baseUrl}/api/plugins/antigravity-acp/status?quota=1`)).json();
        assert.equal(s1.quota[0].buckets[0].remainingFraction, 0.85);
        const afterCached = Number(await fs.readFile(usageCounterFile, 'utf8'));
        assert.equal(afterCached, before, 'TTL 有效期内不应重复执行 agy usage --json');

        await fetch(`${baseUrl}/api/plugins/antigravity-acp/status?quota=1&forceQuota=1`);
        const afterForced = Number(await fs.readFile(usageCounterFile, 'utf8'));
        assert.equal(afterForced, before + 1, 'forceQuota=1 应强制刷新额度');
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

    console.log('\n[4] 尾注跨轮指纹去重与增量缓存优化');
    check('planAcpTurn 复用会话时跳过已发送静态尾注/深度注入，保留动态尾注与新增绿灯词条', () => {
        const leadingSys = { role: 'system', content: '前置系统人设' };
        const staticRule = { role: 'system', content: '静态后置规则：字数要求与格式纪律' };
        const depthRule = { role: 'system', content: '静态Depth1作者注释' };
        const greenLore = { role: 'system', content: '绿灯分流世界书：黑龙王城档案' };

        // Turn 1: fresh（包含前置人设、Depth1注入、静态后置规则与动态骰池）
        const p1 = planAcpTurn({
            messages: [
                leadingSys,
                { role: 'user', content: '开场白' },
                { role: 'assistant', content: '欢迎来到黑龙王城。' },
                depthRule,
                { role: 'user', content: '第一句问候' },
                staticRule,
                { role: 'system', content: 'R1=11\n<USER_INPUT>第一句问候</USER_INPUT>' }
            ]
        });
        assert.equal(p1.mode, 'fresh');
        assert.ok(p1.promptBlocks[0].text.includes('静态后置规则：字数要求与格式纪律'));
        assert.ok(p1.promptBlocks[0].text.includes('静态Depth1作者注释'));
        assert.ok(p1.promptBlocks[0].text.includes('R1=11'));

        const next1 = computeNextConfirmedPrefix({
            dialogueEntries: p1.dialogueEntries,
            assistantText: '第一句回复'
        });
        const sess1 = {
            sessionId: 'sess-dedup',
            systemHash: p1.systemHash,
            confirmedPrefixCount: next1.confirmedPrefixCount,
            confirmedPrefixHash: next1.confirmedPrefixHash,
            sentSystemNoteHashes: p1.sentSystemNoteHashes
        };

        // Turn 2: reuse — 静态后置规则和 Depth1 不应重复发送，动态 Roll 应保留
        const p2 = planAcpTurn({
            messages: [
                leadingSys,
                { role: 'user', content: '开场白' },
                { role: 'assistant', content: '欢迎来到黑龙王城。' },
                { role: 'user', content: '第一句问候' },
                { role: 'assistant', content: '第一句回复' },
                depthRule,
                { role: 'user', content: '第二句探索' },
                staticRule,
                { role: 'system', content: 'R1=42\n<USER_INPUT>第二句探索</USER_INPUT>' }
            ],
            previousSession: sess1
        });
        assert.equal(p2.mode, 'reuse');
        assert.ok(!p2.promptBlocks[0].text.includes('静态后置规则：字数要求与格式纪律'));
        assert.ok(!p2.promptBlocks[0].text.includes('静态Depth1作者注释'));
        assert.ok(p2.promptBlocks[0].text.includes('第二句探索'));
        assert.ok(p2.promptBlocks[0].text.includes('R1=42'));

        // Turn 3: reuse — 激活新的绿灯分流世界书后应发出；Turn 4 保持激活则不再重复
        const next2 = computeNextConfirmedPrefix({
            dialogueEntries: p2.dialogueEntries,
            assistantText: '第二句回复'
        });
        const sess2 = {
            sessionId: 'sess-dedup',
            systemHash: p2.systemHash,
            confirmedPrefixCount: next2.confirmedPrefixCount,
            confirmedPrefixHash: next2.confirmedPrefixHash,
            sentSystemNoteHashes: p2.sentSystemNoteHashes
        };
        const p3 = planAcpTurn({
            messages: [
                leadingSys,
                { role: 'user', content: '开场白' },
                { role: 'assistant', content: '欢迎来到黑龙王城。' },
                { role: 'user', content: '第一句问候' },
                { role: 'assistant', content: '第一句回复' },
                { role: 'user', content: '第二句探索' },
                { role: 'assistant', content: '第二句回复' },
                { role: 'user', content: '前往黑龙王城' },
                staticRule,
                greenLore,
                { role: 'system', content: 'R1=77\n<USER_INPUT>前往黑龙王城</USER_INPUT>' }
            ],
            previousSession: sess2
        });
        assert.equal(p3.mode, 'reuse');
        assert.ok(!p3.promptBlocks[0].text.includes('静态后置规则：字数要求与格式纪律'));
        assert.ok(p3.promptBlocks[0].text.includes('绿灯分流世界书：黑龙王城档案'));
        assert.ok(p3.promptBlocks[0].text.includes('R1=77'));

        const next3 = computeNextConfirmedPrefix({
            dialogueEntries: p3.dialogueEntries,
            assistantText: '第三句回复'
        });
        const p4 = planAcpTurn({
            messages: [
                leadingSys,
                { role: 'user', content: '开场白' },
                { role: 'assistant', content: '欢迎来到黑龙王城。' },
                { role: 'user', content: '第一句问候' },
                { role: 'assistant', content: '第一句回复' },
                { role: 'user', content: '第二句探索' },
                { role: 'assistant', content: '第二句回复' },
                { role: 'user', content: '前往黑龙王城' },
                { role: 'assistant', content: '第三句回复' },
                { role: 'user', content: '继续前进' },
                staticRule,
                greenLore,
                { role: 'system', content: 'R1=88\n<USER_INPUT>继续前进</USER_INPUT>' }
            ],
            previousSession: {
                sessionId: 'sess-dedup',
                systemHash: p3.systemHash,
                confirmedPrefixCount: next3.confirmedPrefixCount,
                confirmedPrefixHash: next3.confirmedPrefixHash,
                sentSystemNoteHashes: p3.sentSystemNoteHashes
            }
        });
        assert.equal(p4.mode, 'reuse');
        assert.ok(!p4.promptBlocks[0].text.includes('绿灯分流世界书：黑龙王城档案'));
        assert.ok(!p4.promptBlocks[0].text.includes('静态后置规则：字数要求与格式纪律'));
        assert.ok(p4.promptBlocks[0].text.includes('R1=88'));

        // resetSession 时全量重新下发
        const pReset = planAcpTurn({
            messages: [
                leadingSys,
                { role: 'user', content: '继续' },
                staticRule
            ],
            previousSession: sess2,
            resetSession: true
        });
        assert.equal(pReset.mode, 'fresh');
        assert.ok(pReset.promptBlocks[0].text.includes('静态后置规则：字数要求与格式纪律'));
    });

    await checkAsync('端到端会话复用：第二轮通过 ACP 发往底层的 prompt 不再重复发送静态后置规则', async () => {
        await fs.writeFile(promptLogFile, '', 'utf8');
        const staticPost = 'E2E静态后置铁律：禁止重复输出。';
        const dedupEvents = [];
        const e2eFetch = createStAcpFetchInterceptor({
            originalFetch: baseFetch,
            getSettings: () => ({ allowQuietTasks: false, defaultReasoningEffort: 'high' }),
            getConversationKey: () => 'char::99::chat-dedup',
            onSessionEvent: (ev) => dedupEvents.push(ev)
        });

        await (await e2eFetch('/api/backends/chat-completions/generate', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                chat_completion_source: 'custom',
                custom_url: ACP_SENTINEL_URL,
                model: 'gemini-4-neon-high',
                stream: false,
                char_name: '老板娘',
                messages: [
                    { role: 'system', content: '你是酒馆老板娘。' },
                    { role: 'user', content: '第一杯酒。' },
                    { role: 'system', content: staticPost },
                    { role: 'system', content: 'D100=12' }
                ]
            })
        })).json();

        await (await e2eFetch('/api/backends/chat-completions/generate', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                chat_completion_source: 'custom',
                custom_url: ACP_SENTINEL_URL,
                model: 'gemini-4-neon-high',
                stream: false,
                char_name: '老板娘',
                messages: [
                    { role: 'system', content: '你是酒馆老板娘。' },
                    { role: 'user', content: '第一杯酒。' },
                    { role: 'assistant', name: '老板娘', content: '你好，旅人！欢迎来到酒馆。' },
                    { role: 'user', content: '第二杯酒。' },
                    { role: 'system', content: staticPost },
                    { role: 'system', content: 'D100=89' }
                ]
            })
        })).json();

        assert.equal(dedupEvents[0].reused, false);
        assert.equal(dedupEvents[1].reused, true);
        const rawLines = (await fs.readFile(promptLogFile, 'utf8')).trim().split('\n').map(l => JSON.parse(l));
        assert.equal(rawLines.length, 2);
        assert.ok(rawLines[0].promptText.includes(staticPost), '第 1 轮应包含静态后置规则');
        assert.ok(rawLines[0].promptText.includes('D100=12'));
        assert.ok(!rawLines[1].promptText.includes(staticPost), '第 2 轮复用会话时不应重复发送静态后置规则');
        assert.ok(rawLines[1].promptText.includes('第二杯酒。'));
        assert.ok(rawLines[1].promptText.includes('D100=89'));
    });
} finally {
    await plugin.exit();
    await new Promise((resolve) => server.close(resolve));
    await fs.rm(tmpDir, { recursive: true, force: true });
}

console.log(`\n结果: ${failed ? '失败' : '通过'} — ${passed}/${passed + failed} 项断言`);
process.exit(failed ? 1 : 0);
