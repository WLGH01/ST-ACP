// SillyTavern 原生 Google Antigravity ACP 服务端插件。
//
// 挂载路径：/api/plugins/antigravity-acp/*（自动继承 SillyTavern 登录认证与 CSRF 保护）。
// 合规边界：
//   - 仅暴露原生 ACP 交互端点（status / models / auth/* / sessions/reset / cancel / chat），
//     绝不提供 OpenAI /v1/chat/completions 兼容转发代理。
//   - 容器内直跑未修改官方 `agy acp --stdio`（优先读取持久化 data/_acp/bin/agy），
//     按 SillyTavern 用户 handle 严格隔离独立的 HOME 与子进程。

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { AcpRuntimeBridge, sanitizeLogText } from './acp-runtime.mjs';

export const info = {
    id: 'antigravity-acp',
    name: 'Google Antigravity ACP',
    description: 'Native Google Antigravity ACP integration for SillyTavern (container-local official agy, per-user isolated, zero OpenAI proxy).'
};

const IDLE_REAP_MS = Math.max(60_000, Number(process.env.ST_ACP_IDLE_TIMEOUT_MS) || 30 * 60 * 1000);
const PROBE_COOLDOWN_MS = Math.max(0, Number(process.env.ST_ACP_PROBE_COOLDOWN_MS) || 60_000);
const QUOTA_CACHE_TTL_MS = Math.max(0, Number(process.env.ST_ACP_QUOTA_CACHE_TTL_MS) || 60_000);

const sanitizeUserHandle = (rawHandle) => {
    const clean = String(rawHandle || 'default-user')
        .trim()
        .replace(/[^a-zA-Z0-9._-]/g, '_')
        .slice(0, 64);
    if (!clean || clean === '.' || clean === '..') return 'default-user';
    return clean;
};

const resolveAcpDataRoot = (overrideRoot = '') => {
    if (overrideRoot) return path.resolve(overrideRoot);
    const envRoot = String(process.env.ST_ACP_DATA_DIR || '').trim();
    if (envRoot) return path.resolve(envRoot);
    // SillyTavern 默认工作目录为应用根目录，./data 为持久化挂载目录
    return path.resolve(process.cwd(), 'data', '_acp');
};

const writeSseEvent = (res, event, data) => {
    if (res.writableEnded || res.destroyed) return;
    res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    res.flush?.();
};

const createUserAcpPool = ({
    acpRoot,
    bridgeFactory = null,
    log = (...args) => console.log(new Date().toISOString(), ...args)
}) => {
    const pool = new Map();
    const usersRoot = path.join(acpRoot, 'users');
    const persistentBin = path.join(acpRoot, 'bin', process.platform === 'win32' ? 'agy.exe' : 'agy');

    const getOrCreate = (rawHandle) => {
        const handle = sanitizeUserHandle(rawHandle);
        let bridge = pool.get(handle);
        if (bridge) return bridge;

        const userDir = path.join(usersRoot, handle);
        const homeDir = path.join(userDir, 'acp-home');
        const workspaceDir = path.join(userDir, 'acp-workspace');
        fs.mkdirSync(path.join(homeDir, '.gemini'), { recursive: true, mode: 0o700 });
        fs.mkdirSync(workspaceDir, { recursive: true, mode: 0o700 });

        const bridgeOptions = {
            dataDir: userDir,
            homeDir,
            workspaceDir,
            binaryCandidates: [persistentBin],
            probeCooldownMs: PROBE_COOLDOWN_MS,
            quotaCacheTtlMs: QUOTA_CACHE_TTL_MS,
            log: (...args) => log(`[ST-ACP:${handle}]`, ...args)
        };
        bridge = typeof bridgeFactory === 'function'
            ? bridgeFactory(bridgeOptions, handle)
            : new AcpRuntimeBridge(bridgeOptions);

        pool.set(handle, bridge);
        return bridge;
    };

    const disposeUser = async (handle) => {
        const bridge = pool.get(handle);
        if (!bridge) return;
        pool.delete(handle);
        await bridge.dispose().catch(() => {});
    };

    const reaper = setInterval(() => {
        const now = Date.now();
        for (const [handle, bridge] of pool.entries()) {
            const busy = bridge.activeTurnsById.size > 0
                || bridge._pendingTurns > 0
                || Boolean(bridge.initPromise)
                || Boolean(bridge.pendingLogin);
            if (!busy && now - bridge.lastActivityAt > IDLE_REAP_MS) {
                disposeUser(handle).catch(() => {});
            }
        }
    }, 60_000);
    reaper.unref?.();

    const disposeAll = async () => {
        clearInterval(reaper);
        await Promise.all([...pool.keys()].map(h => disposeUser(h)));
    };

    return { getOrCreate, disposeUser, disposeAll, size: () => pool.size };
};

let activePool = null;

/**
 * 注册 SillyTavern Server Plugin 路由。
 * @param {import('express').Router} router
 * @param {object} [options] 仅供单元测试注入自定义数据目录或 Bridge 工厂
 */
export async function init(router, options = {}) {
    const acpRoot = resolveAcpDataRoot(options.acpRoot || '');
    fs.mkdirSync(acpRoot, { recursive: true });
    const log = typeof options.log === 'function'
        ? options.log
        : (...args) => console.log(new Date().toISOString(), ...args);

    const pool = createUserAcpPool({
        acpRoot,
        bridgeFactory: options.bridgeFactory || null,
        log
    });
    activePool = pool;

    const getBridge = (req) => pool.getOrCreate(req?.user?.handle || 'default-user');

    router.get('/status', async (req, res) => {
        try {
            const bridge = getBridge(req);
            const includeQuota = req.query?.quota === '1';
            const refreshModels = req.query?.refresh === '1';
            const forceQuota = refreshModels || req.query?.forceQuota === '1';
            const status = await bridge.getStatus({ includeQuota, refreshModels, forceQuota });
            res.set('Cache-Control', 'no-store');
            return res.status(200).json({ ...status, pluginVersion: '1.0.0', mode: 'st-local' });
        } catch (error) {
            return res.status(error?.statusCode || 502).json({
                ok: false,
                status: 'error',
                error: sanitizeLogText(error?.message || '获取 ACP 状态失败')
            });
        }
    });

    router.get('/models', async (req, res) => {
        try {
            const bridge = getBridge(req);
            const refresh = req.query?.refresh === '1';
            const data = await bridge.listModels({ refresh });
            res.set('Cache-Control', 'no-store');
            return res.status(200).json({ ok: true, ...data });
        } catch (error) {
            return res.status(error?.statusCode || 502).json({
                ok: false,
                error: sanitizeLogText(error?.message || '获取 ACP 模型列表失败'),
                acpStatus: error?.acpStatus || 'error'
            });
        }
    });

    router.post('/auth/login', async (req, res) => {
        try {
            const bridge = getBridge(req);
            const body = req.body && typeof req.body === 'object' ? req.body : {};
            const result = await bridge.authenticate({
                methodId: body.methodId || 'oauth-personal',
                forceCodeFlow: Boolean(body.forceCodeFlow)
            });
            return res.status(200).json(result);
        } catch (error) {
            return res.status(error?.statusCode || 502).json({
                ok: false,
                error: sanitizeLogText(error?.message || 'Google Antigravity 授权失败')
            });
        }
    });

    router.post('/auth/complete', async (req, res) => {
        try {
            const bridge = getBridge(req);
            const body = req.body && typeof req.body === 'object' ? req.body : {};
            const result = await bridge.completeInteractiveLogin({
                loginSessionId: body.loginSessionId || '',
                codeOrUrl: body.codeOrUrl || ''
            });
            return res.status(200).json(result);
        } catch (error) {
            return res.status(error?.statusCode || 400).json({
                ok: false,
                error: sanitizeLogText(error?.message || '提交官方授权码失败')
            });
        }
    });

    router.post('/auth/cancel', (req, res) => {
        const bridge = getBridge(req);
        const cancelled = bridge.cancelInteractiveLogin();
        return res.status(200).json({ ok: true, cancelled });
    });

    router.post('/auth/logout', async (req, res) => {
        try {
            const bridge = getBridge(req);
            const result = await bridge.logout();
            return res.status(200).json(result);
        } catch (error) {
            return res.status(error?.statusCode || 502).json({
                ok: false,
                error: sanitizeLogText(error?.message || '退出登录失败')
            });
        }
    });

    router.post('/sessions/reset', async (req, res) => {
        try {
            const bridge = getBridge(req);
            const body = req.body && typeof req.body === 'object' ? req.body : {};
            const result = await bridge.resetSession(body.conversationKey || '');
            return res.status(200).json(result);
        } catch (error) {
            return res.status(error?.statusCode || 500).json({
                ok: false,
                error: sanitizeLogText(error?.message || '重置 ACP 会话失败')
            });
        }
    });

    router.post('/cancel', (req, res) => {
        const bridge = getBridge(req);
        const body = req.body && typeof req.body === 'object' ? req.body : {};
        const cancelled = bridge.cancelTurn(body.turnId || '');
        return res.status(200).json({ ok: true, cancelled });
    });

    router.post('/chat', async (req, res) => {
        const bridge = getBridge(req);
        const body = req.body && typeof req.body === 'object' ? req.body : {};
        if (!Array.isArray(body.messages) || !body.messages.length) {
            return res.status(400).json({ ok: false, error: '缺少对话上下文 messages' });
        }

        const stream = body.stream !== false;
        const turnId = String(body.turnId || crypto.randomUUID()).slice(0, 100);
        const controller = new AbortController();
        const onClientClose = () => {
            if (!res.writableEnded) controller.abort();
        };
        res.on('close', onClientClose);

        const startedAt = Date.now();
        if (stream) {
            // 关键：SillyTavern 全局启用了 Express compression()（Brotli/Gzip），
            // Cache-Control 必须包含 no-transform 才能让 compression 跳过 SSE 响应，
            // 否则所有流式分片会被 Brotli/Gzip 缓冲到 res.end() 才一次性吐出。
            res.status(200);
            res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
            res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate, no-transform');
            res.setHeader('Connection', 'keep-alive');
            res.setHeader('X-Accel-Buffering', 'no');
            res.socket?.setNoDelay?.(true);
            res.flushHeaders?.();
            // 立即发送一条 SSE 注释帧，推动反代与浏览器立刻建立实时流读取。
            res.write(': stream-open\n\n');
            res.flush?.();

            const heartbeatTimer = setInterval(() => {
                if (!res.writableEnded && !res.destroyed) {
                    res.write(': ping\n\n');
                    res.flush?.();
                }
            }, 15000);

            try {
                const result = await bridge.runChatTurn({
                    turnId,
                    conversationKey: body.conversationKey,
                    model: body.model,
                    messages: body.messages,
                    reasoningEffort: body.reasoningEffort,
                    assistantName: body.assistantName,
                    resetSession: Boolean(body.resetSession),
                    deduplicateTrailingNotes: Boolean(body.deduplicateTrailingNotes),
                    trailingDedupMode: String(body.trailingDedupMode || ''),
                    trailingRefreshInterval: Number(body.trailingRefreshInterval) || 0,
                    timeoutMs: body.timeoutMs,
                    signal: controller.signal,
                    onEvent: (event) => {
                        if (event.type === 'session') writeSseEvent(res, 'session', event);
                        else if (event.type === 'thought') writeSseEvent(res, 'thought', { text: event.text });
                        else if (event.type === 'text') writeSseEvent(res, 'text', { text: event.text });
                        else if (event.type === 'usage') writeSseEvent(res, 'usage', { usage: event.usage });
                        else if (event.type === 'context_usage') writeSseEvent(res, 'context_usage', { used: event.used, size: event.size });
                    }
                });
                log(`[ST-ACP] 对话完成 turn=${turnId} model=${result.modelId} reused=${result.sessionReused} ms=${Date.now() - startedAt}`);
                writeSseEvent(res, 'done', {
                    turnId: result.turnId,
                    sessionId: result.sessionId,
                    sessionReused: result.sessionReused,
                    modelId: result.modelId,
                    stopReason: result.stopReason,
                    usage: result.usage
                });
            } catch (error) {
                if (error?.cancelled || controller.signal.aborted) {
                    writeSseEvent(res, 'done', {
                        turnId,
                        stopReason: 'cancelled',
                        usage: error?.partial?.usage || null
                    });
                } else {
                    log(`[ST-ACP] 对话失败 turn=${turnId}: ${sanitizeLogText(error?.message || error)}`);
                    writeSseEvent(res, 'error', {
                        error: sanitizeLogText(error?.message || 'ACP 对话失败'),
                        code: error?.code || '',
                        statusCode: error?.statusCode || 502
                    });
                }
            } finally {
                clearInterval(heartbeatTimer);
                res.off('close', onClientClose);
                if (!res.writableEnded) res.end();
            }
            return;
        }

        try {
            const result = await bridge.runChatTurn({
                turnId,
                conversationKey: body.conversationKey,
                model: body.model,
                messages: body.messages,
                reasoningEffort: body.reasoningEffort,
                assistantName: body.assistantName,
                resetSession: Boolean(body.resetSession),
                deduplicateTrailingNotes: Boolean(body.deduplicateTrailingNotes),
                trailingDedupMode: String(body.trailingDedupMode || ''),
                trailingRefreshInterval: Number(body.trailingRefreshInterval) || 0,
                timeoutMs: body.timeoutMs,
                signal: controller.signal
            });
            log(`[ST-ACP] 对话完成(非流式) turn=${turnId} model=${result.modelId} reused=${result.sessionReused} ms=${Date.now() - startedAt}`);
            return res.status(200).json({ ok: true, ...result });
        } catch (error) {
            if (error?.cancelled || controller.signal.aborted) {
                return res.status(499).json({ ok: false, cancelled: true, error: '已停止生成' });
            }
            log(`[ST-ACP] 对话失败(非流式) turn=${turnId}: ${sanitizeLogText(error?.message || error)}`);
            return res.status(error?.statusCode || 502).json({
                ok: false,
                error: sanitizeLogText(error?.message || 'ACP 对话失败'),
                code: error?.code || ''
            });
        } finally {
            res.off('close', onClientClose);
        }
    });

    log(`[ST-ACP] 原生服务端插件已加载，持久化目录：${acpRoot}`);
    return pool;
}

export async function exit() {
    if (activePool) {
        const pool = activePool;
        activePool = null;
        await pool.disposeAll();
    }
}

export default { info, init, exit };
