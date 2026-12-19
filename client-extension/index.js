// SillyTavern Google Antigravity ACP 前端扩展主入口。
//
// 特点：
//   - 零相对路径依赖（仅通过 window.SillyTavern.getContext() 与原生 DOM 交互），
//     无论安装在 public/scripts/extensions/third-party/ 还是用户 extensions/ 均可正常运行。
//   - 模块加载即安装轻量级 fetch 拦截器：只接管 Custom Endpoint 为 https://antigravity-acp.local 的请求，
//     保留酒馆全部原有预设、Prompt Manager、世界书、正则、宏、流式思考折叠、Swipe、重抽、
//     停止生成与 Connection Profiles。

import {
    ACP_PLUGIN_BASE,
    ACP_SENTINEL_URL,
    DEFAULT_ROLLOVER_SUMMARY_PROMPT,
    buildRolloverSummaryMessages,
    collectRolloverPlan,
    createStAcpFetchInterceptor,
    getAuthMethodLabel,
    isAcpSentinelUrl,
    stripRolloverThinkingArtifacts,
    translateAcpError
} from './acp-bridge-core.js';

const MODULE_KEY = 'antigravity_acp';
const CONSOLE_TAB_STORAGE_KEY = 'st_acp_console_tab';
const CONSOLE_PERIOD_STORAGE_KEY = 'st_acp_usage_period';
const STATUSBAR_COLLAPSED_STORAGE_KEY = 'st_acp_statusbar_collapsed';
const DEFAULT_SETTINGS = Object.freeze({
    allowQuietTasks: false,
    defaultReasoningEffort: '',
    sessionPolicy: 'incremental', // 'incremental' | 'auto_clean' | 'stateless'
    compatAssistantPrefill: true,
    deduplicateTrailingNotes: true,
    trailingDedupMode: 'balanced',
    trailingRefreshInterval: 0,
    bodyTargetEnabled: false,
    bodyTarget: 1500,
    autoRolloverEnabled: false,
    rolloverFloorInterval: 30,
    rolloverContextTokens: 300000,
    rolloverKeepFloors: 4,
    rolloverSummaryPrompt: '',
    showStatusBar: true
});

const readStoredPref = (key, allowed, fallback) => {
    try {
        const val = window.localStorage?.getItem(key);
        return allowed.includes(val) ? val : fallback;
    } catch {
        return fallback;
    }
};

const writeStoredPref = (key, val) => {
    try { window.localStorage?.setItem(key, val); } catch { }
};

const state = {
    loading: false,
    authBusy: false,
    rolloverBusy: false,
    consoleOpen: false,
    consoleTab: readStoredPref(CONSOLE_TAB_STORAGE_KEY, ['usage', 'details', 'settings', 'prompts', 'diagnostics'], 'usage'),
    usagePeriod: readStoredPref(CONSOLE_PERIOD_STORAGE_KEY, ['today', '7d', '30d', 'all'], 'today'),
    usageLoading: false,
    usageError: '',
    usageDashboard: null,
    status: 'unknown',
    installed: false,
    authenticated: false,
    runtimeName: '',
    runtimeVersion: '',
    tierName: '',
    authMethods: [],
    selectedAuthMethod: 'oauth-personal',
    models: [],
    modelsCount: 0,
    activeSessions: 0,
    quota: null,
    proxyProtocol: '',
    proxyEnabled: false,
    proxyBusy: false,
    quotaCachedAt: 0,
    error: '',
    lastSessionId: '',
    lastSessionReused: false,
    lastTurnAt: 0,
    keepAlivePending: false,
    needsSessionRefresh: false,
    nextTailPending: false,
    lastUsage: null,
    lastContextUsage: null,
    lastChunkCount: 0,
    pendingAuthUrl: '',
    pendingLoginSessionId: '',
    pendingAuthMessage: '',
    statusBarCollapsed: readStoredPref(STATUSBAR_COLLAPSED_STORAGE_KEY, ['0', '1'], '0') === '1',
    // 提示词编排 & 工具提示词库
    promptLayers: null,
    promptLayersLoading: false,
    promptScope: 'global', // 'global' | 'chat'
    promptEditorMode: 'visual', // 'visual' | 'raw'
    promptLayersDirty: false,
    promptDraft: null,
    // 诊断日志
    diagnostics: [],
    diagnosticsLoading: false
};

const getContextSafe = () => {
    try {
        return window.SillyTavern?.getContext?.() || null;
    } catch {
        return null;
    }
};

const getExtSettings = () => {
    const ctx = getContextSafe();
    if (!ctx) return { ...DEFAULT_SETTINGS };
    if (!ctx.extensionSettings) ctx.extensionSettings = {};
    if (!ctx.extensionSettings[MODULE_KEY] || typeof ctx.extensionSettings[MODULE_KEY] !== 'object') {
        ctx.extensionSettings[MODULE_KEY] = { ...DEFAULT_SETTINGS };
    }
    const target = ctx.extensionSettings[MODULE_KEY];
    if (typeof target.allowQuietTasks !== 'boolean') target.allowQuietTasks = false;
    if (typeof target.bodyTargetEnabled !== 'boolean') target.bodyTargetEnabled = false;
    if (!Number.isSafeInteger(target.bodyTarget) || target.bodyTarget < 1 || target.bodyTarget > 100000) {
        target.bodyTarget = DEFAULT_SETTINGS.bodyTarget;
    }
    if (typeof target.defaultReasoningEffort !== 'string') target.defaultReasoningEffort = '';
    if (!['incremental', 'auto_clean', 'stateless'].includes(String(target.sessionPolicy || ''))) {
        target.sessionPolicy = DEFAULT_SETTINGS.sessionPolicy;
    }
    if (typeof target.deduplicateTrailingNotes !== 'boolean') target.deduplicateTrailingNotes = DEFAULT_SETTINGS.deduplicateTrailingNotes;
    if (!['off', 'balanced', 'full'].includes(String(target.trailingDedupMode || ''))) {
        target.trailingDedupMode = target.deduplicateTrailingNotes ? 'balanced' : 'off';
    }
    if (!Number.isFinite(Number(target.trailingRefreshInterval)) || Number(target.trailingRefreshInterval) < 0) {
        target.trailingRefreshInterval = DEFAULT_SETTINGS.trailingRefreshInterval;
    } else {
        target.trailingRefreshInterval = Math.max(0, Math.min(50, Math.round(Number(target.trailingRefreshInterval))));
    }
    if (typeof target.autoRolloverEnabled !== 'boolean') target.autoRolloverEnabled = false;
    if (!Number.isFinite(Number(target.rolloverFloorInterval)) || Number(target.rolloverFloorInterval) < 0) {
        target.rolloverFloorInterval = DEFAULT_SETTINGS.rolloverFloorInterval;
    } else {
        target.rolloverFloorInterval = Math.max(0, Math.min(500, Math.round(Number(target.rolloverFloorInterval))));
    }
    if (!Number.isFinite(Number(target.rolloverContextTokens)) || Number(target.rolloverContextTokens) < 0) {
        target.rolloverContextTokens = DEFAULT_SETTINGS.rolloverContextTokens;
    } else {
        target.rolloverContextTokens = Math.max(0, Math.min(1_000_000, Math.round(Number(target.rolloverContextTokens))));
    }
    if (!Number.isFinite(Number(target.rolloverKeepFloors)) || Number(target.rolloverKeepFloors) < 0) {
        target.rolloverKeepFloors = DEFAULT_SETTINGS.rolloverKeepFloors;
    } else {
        target.rolloverKeepFloors = Math.max(0, Math.min(20, Math.round(Number(target.rolloverKeepFloors))));
    }
    if (typeof target.rolloverSummaryPrompt !== 'string') target.rolloverSummaryPrompt = '';
    if (typeof target.showStatusBar !== 'boolean') target.showStatusBar = true;
    return target;
};

const getChatRolloverState = () => {
    const ctx = getContextSafe();
    const raw = ctx?.chatMetadata?.stAcpRollover;
    if (!raw || typeof raw !== 'object') {
        return { summary: '', summarizedFloors: 0, updatedAt: 0 };
    }
    return {
        summary: String(raw.summary || '').trim(),
        summarizedFloors: Number(raw.summarizedFloors) || 0,
        previousSnapshot: raw.previousSnapshot || null,
        updatedAt: Number(raw.updatedAt) || 0
    };
};

const getActiveRolloverSummary = () => getChatRolloverState().summary;

const saveChatRolloverState = async (patch) => {
    const ctx = getContextSafe();
    if (!ctx) return;
    if (!ctx.chatMetadata || typeof ctx.chatMetadata !== 'object') {
        ctx.chatMetadata = {};
    }
    const prev = getChatRolloverState();
    ctx.chatMetadata.stAcpRollover = {
        ...prev,
        ...(patch || {}),
        updatedAt: Date.now()
    };
    if (!ctx.saveChat) throw new Error('酒馆未提供聊天保存接口');
    await ctx.saveChat();
};

const getActiveAcpModel = () => {
    const ctx = getContextSafe();
    try {
        const fromCtx = ctx?.getChatCompletionModel?.();
        if (fromCtx) return String(fromCtx).trim();
    } catch { }
    const select = document.getElementById('model_custom_select');
    return String(select?.value || '').trim();
};

const saveExtSettings = () => {
    const ctx = getContextSafe();
    try { ctx?.saveSettingsDebounced?.(); } catch { }
};

const getStHeaders = () => {
    const ctx = getContextSafe();
    try {
        const headers = ctx?.getRequestHeaders?.();
        if (headers && typeof headers === 'object') return headers;
    } catch { }
    return { 'Content-Type': 'application/json' };
};

const getCurrentConversationKey = () => {
    const ctx = getContextSafe();
    if (!ctx) return 'st::default';
    const chatId = String(ctx.getCurrentChatId?.() || ctx.chatId || 'default').trim();
    if (ctx.groupId) return `group::${ctx.groupId}::${chatId}`;
    return `char::${ctx.characterId ?? 'none'}::${chatId}`;
};

const getCurrentChatLabel = () => {
    const ctx = getContextSafe();
    if (!ctx) return '';
    if (ctx.groupId && Array.isArray(ctx.groups)) {
        const g = ctx.groups.find(item => String(item?.id || '') === String(ctx.groupId));
        if (g?.name) return String(g.name).trim();
    }
    return String(ctx.name2 || '').trim();
};

const getCurrentAssistantName = () => {
    const ctx = getContextSafe();
    return String(ctx?.name2 || '').trim();
};

const notify = (type, message) => {
    const toast = window.toastr;
    if (toast && typeof toast[type] === 'function') {
        toast[type](message, 'Google Antigravity ACP');
    } else {
        console.log(`[ST-ACP ${type}]`, message);
    }
};

const expandStMacros = (text) => {
    const raw = String(text ?? '');
    if (!raw || !raw.includes('{{')) return raw;
    const ctx = getContextSafe();
    try {
        if (typeof ctx?.substituteParams === 'function') {
            return String(ctx.substituteParams(raw));
        }
    } catch { }
    const charName = String(ctx?.name2 || '').trim();
    const userName = String(ctx?.name1 || '').trim();
    return raw
        .replace(/\{\{char\}\}/gi, charName || '{{char}}')
        .replace(/\{\{user\}\}/gi, userName || '{{user}}');
};

const getExpandedToolItemsForTurn = () => {
    const effective = state.promptLayers?.effective;
    const items = Array.isArray(effective?.toolPrompts?.items) ? effective.toolPrompts.items : [];
    if (!items.length) return null;
    return items.map(it => ({
        ...it,
        content: expandStMacros(it.content || '')
    }));
};

// 尽早挂载 fetch 拦截器（模块顶层执行，loading_order: 1），防止首屏自动连检漏过。
const originalFetch = window.fetch.bind(window);
if (!window.__ST_ACP_FETCH_PATCHED__) {
    window.__ST_ACP_FETCH_PATCHED__ = true;
    window.fetch = createStAcpFetchInterceptor({
        originalFetch,
        pluginBase: ACP_PLUGIN_BASE,
        getHeaders: getStHeaders,
        getSettings: getExtSettings,
        getConversationKey: getCurrentConversationKey,
        getChatLabel: getCurrentChatLabel,
        getAssistantName: getCurrentAssistantName,
        getRolloverSummary: getActiveRolloverSummary,
        getExpandedToolItems: getExpandedToolItemsForTurn,
        onSessionEvent: (info) => {
            state.lastSessionId = String(info?.sessionId || '');
            state.lastSessionReused = Boolean(info?.reused);
            state.lastTurnAt = Date.now();
            state.lastChunkCount = Number(info?.chunked?.chunkCount) || 0;
            if (!state.lastSessionReused) {
                state.needsSessionRefresh = false;
                state.lastContextUsage = null;
            }
            renderAllPanels();
        },
        onUsageEvent: (usage) => {
            const promptTokens = Number(usage?.prompt_tokens || 0);
            const cachedTokens = Number(usage?.prompt_tokens_details?.cached_tokens || 0);
            if (promptTokens > 0) {
                state.lastUsage = {
                    bodyHan: usage.body_han,
                    bodyTarget: usage.body_target,
                    promptTokens,
                    cachedTokens,
                    cacheEstimated: Boolean(usage?.cache_estimated || usage?.estimated),
                    hitRatePct: Math.round((cachedTokens / promptTokens) * 1000) / 10
                };
                renderAllPanels();
            }
            if (state.consoleOpen) {
                void refreshUsageDashboard({ silent: true });
            }
        },
        onContextUsage: (ctxUsage) => {
            const size = Number(ctxUsage?.size) || 0;
            const used = Number(ctxUsage?.used) || 0;
            if (size > 0) {
                state.lastContextUsage = { used, size };
                renderAllPanels();
            }
        },
        onStatusError: (msg) => {
            state.error = msg;
            notify('warning', msg);
            renderAllPanels();
        }
    });
}

const apiRequest = async (subPath, { method = 'GET', body = undefined } = {}) => {
    const headers = { ...getStHeaders(), Accept: 'application/json' };
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    const res = await originalFetch(`${ACP_PLUGIN_BASE}${subPath}`, {
        method,
        headers,
        ...(body === undefined ? {} : { body: JSON.stringify(body) })
    });
    const text = await res.text();
    let data = null;
    try { data = text ? JSON.parse(text) : null; } catch { data = null; }
    if (!res.ok) {
        const err = new Error(translateAcpError(data?.error || text, res.status, data?.code, data?.acpStatus));
        err.statusCode = res.status;
        err.acpStatus = data?.acpStatus || '';
        throw err;
    }
    return data || {};
};

let accountEpoch = 0;
const clearAccountView = () => {
    accountEpoch++;
    Object.assign(state, {
        authenticated: false, status: 'unauthenticated', tierName: '', quota: null, quotaCachedAt: 0,
        models: [], modelsCount: 0, activeSessions: 0, lastSessionId: '', lastSessionReused: false,
        lastUsage: null, lastContextUsage: null, lastChunkCount: 0, lastTurnAt: 0, usageDashboard: null,
        usageError: '', diagnostics: [], keepAlivePending: false, needsSessionRefresh: false, nextTailPending: false
    });
};
const clearPendingLogin = () => {
    state.pendingAuthUrl = '';
    state.pendingLoginSessionId = '';
    state.pendingAuthMessage = '';
};

const applyStatusPayload = (payload) => {
    if (!payload || typeof payload !== 'object') return;
    if (!state.proxyBusy && payload.proxyProtocol !== undefined) {
        state.proxyProtocol = payload.proxyProtocol;
        state.proxyEnabled = payload.proxyEnabled ?? Boolean(payload.proxyProtocol);
    }
    state.status = String(payload.status || (payload.authenticated ? 'ready' : 'error'));
    state.installed = Boolean(payload.installed);
    state.authenticated = Boolean(payload.authenticated);
    state.runtimeName = String(payload.runtime?.name || '');
    state.runtimeVersion = String(payload.runtime?.version || '');
    state.tierName = String(payload.tier?.name || '');
    state.authMethods = Array.isArray(payload.authMethods) ? payload.authMethods : [];
    if (state.authMethods.length && !state.authMethods.some(m => m.id === state.selectedAuthMethod)) {
        state.selectedAuthMethod = state.authMethods[0].id;
    }
    state.modelsCount = Number(payload.modelsCount) || 0;
    state.activeSessions = Number(payload.activeSessions) || 0;
    if (payload.quota !== undefined && payload.quota !== null) {
        state.quota = payload.quota;
    }
    if (payload.quotaCachedAt) {
        state.quotaCachedAt = Number(payload.quotaCachedAt) || 0;
    }
    state.error = String(payload.error || '');
    if (state.authenticated) clearPendingLogin();
};

const refreshStatus = async ({ includeQuota = false, refresh = false, silent = false } = {}) => {
    state.loading = true;
    if (!silent) state.error = '';
    renderAllPanels();
    try {
        const query = `?quota=${includeQuota ? '1' : '0'}${refresh ? '&refresh=1&forceQuota=1' : ''}`;
        const epoch = accountEpoch;
        const payload = await apiRequest(`/status${query}`);
        if (epoch !== accountEpoch) return null;
        if (includeQuota && !payload.quota) {
            state.quota = null;
            state.quotaCachedAt = 0;
        }
        applyStatusPayload(payload);
        return payload;
    } catch (error) {
        state.status = error?.acpStatus || 'error';
        state.authenticated = false;
        state.error = error?.message || '无法连接 ST-ACP 服务端插件';
        if (!silent) notify('error', state.error);
        return null;
    } finally {
        state.loading = false;
        renderAllPanels({ forceConsole: !silent });
    }
};

const triggerStReconnect = () => {
    const btn = document.getElementById('api_button_openai');
    if (btn) btn.click();
};

const switchToAcpMode = async () => {
    const mainApiSelect = document.getElementById('main_api');
    if (mainApiSelect && mainApiSelect.value !== 'openai') {
        mainApiSelect.value = 'openai';
        mainApiSelect.dispatchEvent(new Event('change', { bubbles: true }));
    }
    const sourceSelect = document.getElementById('chat_completion_source');
    if (sourceSelect && sourceSelect.value !== 'custom') {
        sourceSelect.value = 'custom';
        sourceSelect.dispatchEvent(new Event('change', { bubbles: true }));
    }
    const urlInput = document.getElementById('custom_api_url_text');
    if (urlInput) {
        urlInput.value = ACP_SENTINEL_URL;
        urlInput.dispatchEvent(new Event('input', { bubbles: true }));
        urlInput.dispatchEvent(new Event('change', { bubbles: true }));
    }
    renderAllPanels();
    const status = await refreshStatus({ includeQuota: false, refresh: false, silent: true });
    if (status?.authenticated) {
        triggerStReconnect();
        notify('success', '已切换到 Google Antigravity ACP，正在刷新酒馆模型列表...');
    } else {
        notify('info', '已填入 ACP 接入点，请点击「授权码方式登录」完成 Google 官方授权');
    }
};

const startLogin = async ({ forceCodeFlow = false } = {}) => {
    if (state.authBusy) return;
    state.authBusy = true;
    state.error = '';
    clearPendingLogin();
    clearAccountView();
    renderAllPanels();
    try {
        const result = await apiRequest('/auth/login', {
            method: 'POST',
            body: {
                methodId: state.selectedAuthMethod || 'oauth-personal',
                forceCodeFlow: Boolean(forceCodeFlow)
            }
        });
        if (result?.status) {
            state.quota = null;
            state.quotaCachedAt = 0;
            applyStatusPayload(result.status);
        }
        if (result?.needsCodeInput && result?.authUrl) {
            state.pendingAuthUrl = String(result.authUrl);
            state.pendingLoginSessionId = String(result.loginSessionId || '');
            state.pendingAuthMessage = String(result.message || '请打开下方官方链接完成 Google 登录，再粘贴授权码或回调 URL 提交。');
            notify('info', '已生成 Google 官方授权链接，请按页面两步完成登录');
            return;
        }
        if (result?.ok) {
            clearPendingLogin();
            notify('success', 'Google Antigravity 授权成功，正在刷新酒馆模型列表...');
            if (isCurrentlyUsingAcp()) triggerStReconnect();
        } else {
            state.error = result?.status?.error || '未完成 Google 授权，请重试';
            notify('warning', state.error);
        }
    } catch (error) {
        state.error = error?.message || '启动官方登录失败';
        notify('error', state.error);
    } finally {
        state.authBusy = false;
        renderAllPanels({ forceConsole: true });
    }
};

const completeLogin = async (codeOrUrl) => {
    if (state.authBusy) return;
    const cleaned = String(codeOrUrl || '').trim();
    if (!cleaned) {
        notify('warning', '请先粘贴 Google 授权码或完整回调 URL');
        return;
    }
    state.authBusy = true;
    state.error = '';
    renderAllPanels();
    try {
        const result = await apiRequest('/auth/complete', {
            method: 'POST',
            body: {
                loginSessionId: state.pendingLoginSessionId,
                codeOrUrl: cleaned
            }
        });
        if (result?.status) {
            state.quota = null;
            state.quotaCachedAt = 0;
            applyStatusPayload(result.status);
        }
        if (result?.ok) {
            clearPendingLogin();
            notify('success', 'Google Antigravity 授权成功！正在自动刷新酒馆可用模型...');
            if (isCurrentlyUsingAcp()) triggerStReconnect();
        } else {
            state.error = result?.status?.error || '授权尚未生效，请重试';
            notify('warning', state.error);
        }
    } catch (error) {
        state.error = error?.message || '提交官方授权码失败';
        notify('error', state.error);
    } finally {
        state.authBusy = false;
        renderAllPanels({ forceConsole: true });
    }
};

const cancelLogin = async () => {
    clearPendingLogin();
    renderAllPanels({ forceConsole: true });
    await apiRequest('/auth/cancel', { method: 'POST', body: {} }).catch(() => {});
};

const logoutAcp = async () => {
    if (state.authBusy) return;
    if (!window.confirm('确定要退出当前 Google Antigravity 账号吗？退出后需重新登录才能使用 ACP 模型。')) return;
    state.authBusy = true;
    renderAllPanels();
    try {
        await apiRequest('/auth/logout', { method: 'POST', body: {} });
        clearPendingLogin();
        clearAccountView();
        state.error = '已退出登录，请重新授权';
        notify('success', '已退出 Google Antigravity 登录');
    } catch (error) {
        notify('error', error?.message || '退出登录失败');
    } finally {
        state.authBusy = false;
        renderAllPanels({ forceConsole: true });
    }
};

const resetCurrentSession = async () => {
    try {
        await apiRequest('/sessions/reset', {
            method: 'POST',
            body: { conversationKey: getCurrentConversationKey() }
        });
        state.lastSessionId = '';
        state.lastSessionReused = false;
        state.lastUsage = null;
        state.lastContextUsage = null;
        state.lastChunkCount = 0;
        notify('success', '已重置当前对话的 ACP 会话，下一轮将同步完整上下文');
        renderAllPanels({ forceConsole: true });
    } catch (error) {
        notify('error', error?.message || '重置 ACP 会话失败');
    }
};

const generateRolloverSummaryText = async (plan, ctx) => {
    const settings = getExtSettings();
    const existingSummary = getActiveRolloverSummary();
    const messagesToSummarize = plan.summarizeIndices.map(idx => ctx.chat[idx]).filter(Boolean);
    const messages = buildRolloverSummaryMessages({
        existingSummary,
        messagesToSummarize,
        charName: String(ctx?.name2 || '角色').trim(),
        userName: String(ctx?.name1 || '用户').trim(),
        promptTemplate: settings.rolloverSummaryPrompt
    });

    const turnId = (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function')
        ? crypto.randomUUID()
        : `rollover_${Date.now()}`;
    const res = await originalFetch(`${ACP_PLUGIN_BASE}/chat`, {
        method: 'POST',
        headers: { ...getStHeaders(), 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify({
            turnId,
            conversationKey: `aux::rollover::${turnId}`,
            model: getActiveAcpModel(),
            messages,
            resetSession: true,
            stream: false
        })
    });
    const text = await res.text();
    let data = null;
    try { data = text ? JSON.parse(text) : null; } catch { data = null; }
    if (!res.ok || data?.ok === false) {
        throw new Error(translateAcpError(data?.error || text, res.status, data?.code, data?.acpStatus));
    }
    const cleaned = stripRolloverThinkingArtifacts(data?.content || '');
    if (!cleaned) {
        throw new Error('ACP 未返回有效的剧情总结内容');
    }
    return cleaned;
};

// 捕获待归档原文。生成期间发生切换、编辑或另一轮归档时，拒绝提交旧草稿。
const captureRollover = (ctx, indices = []) => {
    const key = getCurrentConversationKey();
    const updatedAt = getChatRolloverState().updatedAt;
    const read = () => JSON.stringify(indices.map(i => {
        const m = ctx.chat[i];
        return [m?.name, m?.is_user, m?.is_system, m?.mes, m?.content, m?.send_date];
    }));
    const original = read();
    return () => {
        if (key !== getCurrentConversationKey() || ctx.chat !== getContextSafe()?.chat
            || updatedAt !== getChatRolloverState().updatedAt || original !== read()) {
            throw new Error('聊天或待归档内容已变化，请重新操作');
        }
    };
};

const applyRolloverAndResetSession = async ({ summarizeIndices = [], newSummary = '', ctx, validate, undo = false }) => {
    validate();
    const key = getCurrentConversationKey();
    const prev = getChatRolloverState();
    const snapshot = prev.previousSnapshot;
    const batchId = undo ? snapshot?.batchId : (globalThis.crypto?.randomUUID?.() || String(Date.now()));
    const indices = undo
        ? ctx.chat.flatMap((msg, i) => msg.extra?.stAcpBatch === batchId && msg.is_system ? [i] : [])
        : summarizeIndices;
    if (undo && (!batchId || !indices.length || indices.length !== snapshot.count)) {
        throw new Error('归档楼层已变化，无法安全撤销');
    }

    const changes = indices.map(i => {
        const msg = ctx.chat[i];
        return { i, msg, hidden: msg.is_system, extra: msg.extra };
    });
    const setHidden = (i, msg, hidden) => {
        msg.is_system = hidden;
        if (key === getCurrentConversationKey()) {
            document.querySelectorAll(`.mes[mesid="${i}"]`).forEach(el => el.setAttribute('is_system', String(Boolean(hidden))));
        }
    };
    const oldMetadata = ctx.chatMetadata?.stAcpRollover;
    try {
        for (const { i, msg } of changes) {
            msg.extra = { ...msg.extra };
            if (undo) delete msg.extra.stAcpBatch;
            else msg.extra.stAcpBatch = batchId;
            setHidden(i, msg, !undo);
        }
        await saveChatRolloverState({
            summary: undo ? snapshot.summary : String(newSummary || '').trim(),
            summarizedFloors: undo ? snapshot.summarizedFloors : prev.summarizedFloors + indices.length,
            previousSnapshot: undo ? null : (indices.length ? {
                batchId, count: indices.length, summary: prev.summary, summarizedFloors: prev.summarizedFloors
            } : snapshot)
        });
    } catch (error) {
        ctx.chatMetadata.stAcpRollover = oldMetadata;
        for (const { i, msg, hidden, extra } of changes) {
            msg.extra = extra;
            setHidden(i, msg, hidden);
        }
        throw error;
    }
    try {
        await apiRequest('/sessions/reset', { method: 'POST', body: { conversationKey: key } });
    } catch (cause) {
        throw Object.assign(new Error('总结已保存，但 ACP 会话重置失败，请手动重置当前会话', { cause }), { saved: true });
    }
    if (key === getCurrentConversationKey()) {
        Object.assign(state, { lastSessionId: '', lastSessionReused: false, lastUsage: null,
            lastContextUsage: null, lastChunkCount: 0, lastTurnAt: 0, keepAlivePending: false });
    }
    return { hiddenNow: indices.length };
};

const closeRolloverModal = () => {
    document.getElementById('st_acp_rollover_modal')?.remove();
};

const openRolloverModal = ({
    title = '前情总结与新会话确认',
    hint = '',
    initialSummary = '',
    confirmLabel = '确认保存并重置 ACP 会话',
    allowClear = false,
    onConfirm,
    onClear = null
}) => {
    closeRolloverModal();
    const overlay = document.createElement('div');
    overlay.id = 'st_acp_rollover_modal';
    overlay.className = 'st-acp-modal-backdrop is-top';
    overlay.innerHTML = `
        <div class="st-acp-modal-card">
            <div class="st-acp-modal-header">
                <b>${escapeHtml(title)}</b>
                <div class="menu_button" data-rollover-close>关闭</div>
            </div>
            ${hint ? `<div class="st-acp-meta" style="margin:0;">${escapeHtml(hint)}</div>` : ''}
            <textarea class="text_pole st-acp-modal-textarea" placeholder="在此编辑同步给下一阶段 ACP 会话的前情提要...">${escapeHtml(initialSummary)}</textarea>
            <div class="st-acp-actions" style="justify-content:flex-end; margin:0;">
                ${allowClear ? `<div class="menu_button" data-rollover-clear>清空前情总结</div>` : ''}
                <div class="menu_button" data-rollover-close>取消</div>
                <div class="menu_button" data-rollover-confirm><i class="fa-solid fa-check"></i> ${escapeHtml(confirmLabel)}</div>
            </div>
        </div>
    `;
    document.body.appendChild(overlay);

    const textarea = overlay.querySelector('textarea');
    overlay.querySelectorAll('[data-rollover-close]').forEach((btn) => {
        btn.addEventListener('click', () => closeRolloverModal());
    });
    overlay.addEventListener('click', (ev) => {
        if (ev.target === overlay) closeRolloverModal();
    });
    const confirmBtn = overlay.querySelector('[data-rollover-confirm]');
    confirmBtn?.addEventListener('click', async () => {
        const value = String(textarea?.value || '').trim();
        if (!value) {
            notify('warning', '前情总结不能为空；如需清除请使用「清空前情总结」');
            return;
        }
        confirmBtn.style.pointerEvents = 'none';
        try {
            await onConfirm?.(value);
            closeRolloverModal();
            renderAllPanels();
        } catch (err) {
            notify('error', err?.message || '保存前情总结失败');
        } finally {
            confirmBtn.style.pointerEvents = '';
        }
    });
    const clearBtn = overlay.querySelector('[data-rollover-clear]');
    clearBtn?.addEventListener('click', async () => {
        try {
            await onClear?.();
            closeRolloverModal();
            renderAllPanels();
        } catch (err) {
            notify('error', err?.message || '清空前情总结失败');
        }
    });
};

const runManualRollover = async () => {
    if (state.rolloverBusy) return;
    if (!isCurrentlyUsingAcp()) {
        notify('warning', '请先切换到 Google Antigravity ACP（Custom）连接后再执行手动总结');
        return;
    }
    const ctx = getContextSafe();
    if (!ctx?.chat?.length) {
        notify('warning', '当前没有可总结的对话内容');
        return;
    }
    const settings = getExtSettings();
    const plan = collectRolloverPlan(ctx.chat, {
        keepFloors: settings.rolloverKeepFloors,
        triggerInterval: 0,
        excludeLastUserMessage: false,
        includeManual: true
    });
    if (plan.oversized) {
        notify('warning', '首条待归档消息超过单批 6 万字符，未隐藏任何内容。');
        return;
    }
    if (!plan.shouldRollover) {
        notify('warning', `当前仅 ${plan.visibleCount} 条可见楼层，尚无早于「保留最近 ${settings.rolloverKeepFloors} 楼」的内容可归档；可先调小保留楼数后再试。`);
        return;
    }

    const validate = captureRollover(ctx, plan.summarizeIndices);
    state.rolloverBusy = true;
    renderAllPanels();
    notify('info', `正在通过 ACP 总结前 ${plan.summarizeIndices.length} 楼剧情（完成后供你确认编辑）...`);
    try {
        const draftSummary = await generateRolloverSummaryText(plan, ctx);
        validate();
        openRolloverModal({
            title: '📝 手动总结并开启新 ACP 会话',
            hint: `确认后将把前 ${plan.summarizeIndices.length} 条对话标记为对 AI 隐藏（你仍可在当前聊天窗口上滑查看），保留最近 ${plan.retainedIndices.length} 条原文衔接，并清空重置 ACP 会话。`,
            initialSummary: draftSummary,
            confirmLabel: '确认写入并开启新会话',
            onConfirm: async (finalSummary) => {
                const { hiddenNow } = await applyRolloverAndResetSession({ validate,
                    summarizeIndices: plan.summarizeIndices,
                    newSummary: finalSummary,
                    ctx
                });
                notify('success', `已归档隐藏 ${hiddenNow} 条旧对话并重置 ACP 会话，下一轮将自动携带前情总结开新上下文！`);
            }
        });
    } catch (error) {
        notify('error', error?.message || '生成前情总结失败');
    } finally {
        state.rolloverBusy = false;
        renderAllPanels();
    }
};

const openSummaryEditorModal = () => {
    const ctx = getContextSafe();
    if (!ctx) return;
    const validate = captureRollover(ctx);
    const rollover = getChatRolloverState();
    openRolloverModal({
        title: '📄 查看 / 编辑当前对话前情总结',
        hint: `当前已累计归档 ${rollover.summarizedFloors} 楼。保存后会自动重置 ACP 会话，使下一次回复立即采用更新后的前情提要。`,
        initialSummary: rollover.summary,
        confirmLabel: '保存并重置 ACP 会话',
        allowClear: Boolean(rollover.summary),
        onConfirm: async (finalSummary) => {
            await applyRolloverAndResetSession({ validate,
                summarizeIndices: [],
                newSummary: finalSummary,
                ctx
            });
            notify('success', '已更新前情总结并重置 ACP 会话');
        },
        onClear: async () => {
            await applyRolloverAndResetSession({ validate,
                summarizeIndices: [],
                newSummary: '',
                ctx
            });
            notify('info', '已清空当前对话的前情总结并重置 ACP 会话');
        }
    });
};

const maybeAutoRolloverBeforeGeneration = async (type, dryRun) => {
    if (dryRun || type !== 'normal' || state.rolloverBusy) return;
    if (!isCurrentlyUsingAcp()) return;
    const settings = getExtSettings();
    if (!settings.autoRolloverEnabled) return;
    const ctx = getContextSafe();
    if (!ctx?.chat?.length) return;

    const plan = collectRolloverPlan(ctx.chat, {
        keepFloors: settings.rolloverKeepFloors,
        triggerInterval: settings.rolloverFloorInterval,
        contextUsed: Number(state.lastContextUsage?.used) || 0,
        contextTriggerTokens: settings.rolloverContextTokens,
        excludeLastUserMessage: true,
        includeManual: false
    });
    if (plan.oversized) return notify('warning', '待归档首楼过长，已跳过本次自动总结');
    if (!plan.shouldRollover) return;

    const validate = captureRollover(ctx, plan.summarizeIndices);
    state.rolloverBusy = true;
    renderAllPanels();
    const triggerDesc = plan.triggerReason === 'context_tokens'
        ? `上下文占用已达 ${formatCompactTokens(state.lastContextUsage?.used || 0)}`
        : `当前未归档楼层已达 ${plan.priorVisibleCount} 楼`;
    notify('info', `${triggerDesc}，正在静默总结前 ${plan.summarizeIndices.length} 楼并无缝开启新会话...`);
    try {
        const newSummary = await generateRolloverSummaryText(plan, ctx);
        const { hiddenNow } = await applyRolloverAndResetSession({ validate,
            summarizeIndices: plan.summarizeIndices,
            newSummary,
            ctx
        });
        notify('success', `已自动总结归档 ${hiddenNow} 楼（保留最近 ${plan.retainedIndices.length} 楼原文衔接），无缝切换至新 ACP 会话！`);
    } catch (error) {
        if (error?.saved) return notify('warning', error.message);
        notify('warning', `自动总结开新会话未完成，本次保持原上下文继续生成：${error?.message || '未知错误'}`);
    } finally {
        state.rolloverBusy = false;
        renderAllPanels();
    }
};

const isCurrentlyUsingAcp = () => {
    const mainApi = document.getElementById('main_api');
    if (mainApi && mainApi.value && mainApi.value !== 'openai') return false;
    const source = document.getElementById('chat_completion_source');
    if (source && source.value && source.value !== 'custom') return false;
    const urlInput = document.getElementById('custom_api_url_text');
    return Boolean(urlInput && isAcpSentinelUrl(urlInput.value));
};

const escapeHtml = (str) => String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');

const formatCompactTokens = (raw) => {
    const n = Number(raw) || 0;
    if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(2).replace(/\.?0+$/, '')}M`;
    if (n >= 1000) return `${(n / 1000).toFixed(1).replace(/\.0$/, '')}k`;
    return String(Math.round(n));
};

const formatDurationMs = (raw) => {
    const ms = Number(raw) || 0;
    if (ms >= 1000) return `${(ms / 1000).toFixed(1).replace(/\.0$/, '')}s`;
    return `${Math.round(ms)}ms`;
};

const formatTimeShort = (ts) => {
    const n = Number(ts) || 0;
    if (!n) return '-';
    const d = new Date(n);
    const pad = (v) => String(v).padStart(2, '0');
    return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
};

const getStatusBadgeInfo = () => {
    const badgeClass = state.authenticated
        ? 'ready'
        : (state.status === 'unauthenticated' ? 'warn' : (state.status === 'error' || state.status === 'binary_missing' ? 'error' : 'warn'));
    const badgeText = state.authenticated
        ? `已就绪 · ${state.modelsCount} 模型`
        : (state.status === 'unauthenticated'
            ? '未登录'
            : (state.status === 'binary_missing'
                ? '未安装 agy'
                : (state.loading ? '检测中...' : '待检测')));
    return { badgeClass, badgeText };
};

const buildMetaParts = () => {
    const parts = [];
    if (state.runtimeName) parts.push(`<code>${escapeHtml(state.runtimeName)} ${escapeHtml(state.runtimeVersion)}</code>`);
    if (state.lastSessionId) parts.push(`会话 <code>${escapeHtml(state.lastSessionId.slice(0, 10))}</code> · ${state.lastSessionReused ? '已复用' : '新会话'}`);
    if (state.lastUsage) parts.push(`命中率 <b>${state.lastUsage.cacheEstimated ? '~' : ''}${escapeHtml(state.lastUsage.hitRatePct)}%</b>`);
    if (state.lastContextUsage?.size > 0) parts.push(`上下文 ${escapeHtml(formatCompactTokens(state.lastContextUsage.used))}/${escapeHtml(formatCompactTokens(state.lastContextUsage.size))}`);
    if (state.lastChunkCount > 1) parts.push(`分片 ${escapeHtml(state.lastChunkCount)} 段`);
    return parts;
};

const renderLoginBoxHtml = () => (state.pendingAuthUrl
    ? `
        <div class="st-acp-login-box">
            <div><b>Google 官方授权码登录（Unraid / Docker 无浏览器）</b></div>
            <div class="st-acp-meta" style="margin:0;">${escapeHtml(state.pendingAuthMessage)}</div>
            <div class="st-acp-actions">
                <a class="menu_button" href="${escapeHtml(state.pendingAuthUrl)}" target="_blank" rel="noopener noreferrer">
                    <i class="fa-solid fa-up-right-from-square"></i> 步骤 1：打开 Google 官方授权页
                </a>
                <div class="menu_button" data-acp-action="copy-url">复制链接</div>
                <div class="menu_button" data-acp-action="cancel-login">取消</div>
            </div>
            <div class="st-acp-code-row">
                <input type="text" class="text_pole" data-acp-input="code" placeholder="步骤 2：粘贴授权码或完整回调 URL 后点击提交">
                <div class="menu_button" data-acp-action="submit-code">提交完成授权</div>
            </div>
        </div>
    `
    : '');

const refreshUsageDashboard = async ({ silent = false } = {}) => {
    state.usageLoading = true;
    if (!silent) state.usageError = '';
    if (state.consoleOpen) renderConsoleModal({ force: true });
    try {
        const epoch = accountEpoch;
        const res = await apiRequest(`/usage?period=${encodeURIComponent(state.usagePeriod)}&limit=60`);
        if (epoch !== accountEpoch) return null;
        state.usageDashboard = res;
        state.usageError = '';
        return res;
    } catch (error) {
        state.usageError = error?.message || '读取 ACP 用量账本失败';
        if (!silent) notify('error', state.usageError);
        return null;
    } finally {
        state.usageLoading = false;
        if (state.consoleOpen) renderConsoleModal({ force: false });
    }
};

const clearUsageDashboard = async () => {
    if (!window.confirm('确定清空当前账号在本地记录的所有 ACP 调用明细与统计数据吗？')) return;
    try {
        await apiRequest('/usage/clear', { method: 'POST', body: {} });
        notify('success', '已清空本地用量明细');
        await refreshUsageDashboard({ silent: true });
    } catch (error) {
        notify('error', error?.message || '清空明细失败');
    }
};

const renderQuotaGridHtml = () => {
    if (!Array.isArray(state.quota) || !state.quota.length) {
        return `<div class="st-acp-empty-hint">暂无官方配额快照，可点击右上角「刷新额度」拉取（60 秒缓存）。</div>`;
    }
    return `
        <div class="st-acp-quota-grid">
            ${state.quota.map(group => `
                <div class="st-acp-quota-card">
                    <div class="st-acp-quota-title">${escapeHtml(group.name)}</div>
                    ${(group.buckets || []).map((b) => {
                        const pct = Number.isFinite(b.remainingFraction) ? Math.round(b.remainingFraction * 100) : null;
                        const barCls = pct <= 15 ? 'is-low' : (pct <= 40 ? 'is-mid' : '');
                        return `
                            <div class="st-acp-quota-item">
                                <div class="st-acp-quota-row">
                                    <span>${escapeHtml(b.window === 'weekly' ? '每周剩余' : (b.window === '5h' ? '5 小时剩余' : b.name))}</span>
                                    <span class="st-acp-quota-pct">${pct === null ? '未知' : pct + '%'}</span>
                                </div>
                                ${pct === null ? '' : `<div class="st-acp-progress-track"><div class="st-acp-progress-fill ${barCls}" style="width:${pct}%"></div></div>`}
                            </div>
                        `;
                    }).join('')}
                </div>
            `).join('')}
        </div>
    `;
};

const renderControlCardHtml = (scope) => {
    const { badgeClass, badgeText } = getStatusBadgeInfo();
    const metaParts = buildMetaParts();
    const loginBoxHtml = renderLoginBoxHtml();
    const activeAcp = isCurrentlyUsingAcp();

    return `
        <div class="st-acp-card" data-acp-scope="${escapeHtml(scope)}">
            <div class="st-acp-header">
                <div class="st-acp-title-row">
                    <b>Google Antigravity ACP</b>
                    <span class="st-acp-badge ${badgeClass}">${escapeHtml(badgeText)}</span>
                    ${state.tierName ? `<span class="st-acp-badge tier">${escapeHtml(state.tierName)}</span>` : ''}
                </div>
                <div class="st-acp-actions" style="margin:0;">
                    <div class="menu_button st-acp-btn-primary" data-acp-action="open-console" title="打开 ACP 用量、缓存、调用明细与全部设置控制台">
                        <i class="fa-solid fa-sliders"></i> 打开控制台
                    </div>
                    ${scope === 'ext' && !activeAcp ? `<div class="menu_button" data-acp-action="switch-acp" title="切换到 Chat Completion → Custom 并填入 ACP 接入点"><i class="fa-solid fa-bolt"></i> 一键启用</div>` : ''}
                    ${!state.authenticated ? `<div class="menu_button" data-acp-action="login-code"><i class="fa-solid fa-key"></i> 授权码登录</div>` : ''}
                    <div class="menu_button" data-acp-action="refresh" title="刷新连接状态与模型列表"><i class="fa-solid fa-rotate"></i> 刷新</div>
                </div>
            </div>
            ${metaParts.length ? `<div class="st-acp-meta">${metaParts.join(' · ')}</div>` : ''}
            ${state.error ? `<div class="st-acp-error-box">${escapeHtml(state.error)}</div>` : ''}
            ${loginBoxHtml}
        </div>
    `;
};

const renderConsolePeriodBarHtml = (extraButtonsHtml = '') => {
    const periods = [
        { id: 'today', label: '今日' },
        { id: '7d', label: '近 7 天' },
        { id: '30d', label: '近 30 天' },
        { id: 'all', label: '全部' }
    ];
    return `
        <div class="st-acp-console-toolbar">
            <div class="st-acp-period-seg">
                ${periods.map(p => `<button type="button" class="st-acp-seg-btn ${state.usagePeriod === p.id ? 'is-active' : ''}" data-acp-period="${p.id}">${p.label}</button>`).join('')}
            </div>
            <div class="st-acp-actions" style="margin:0;">
                <div class="menu_button ${state.usageLoading ? 'disabled' : ''}" data-acp-action="refresh-usage">
                    <i class="fa-solid fa-rotate ${state.usageLoading ? 'fa-spin' : ''}"></i> 刷新统计
                </div>
                ${extraButtonsHtml}
            </div>
        </div>
    `;
};

const formatBodyCount = record => {
    if (!Number.isSafeInteger(record?.bodyHan)) return '';
    const target = record.bodyTarget;
    return target > 0 ? `${record.bodyHan} / ${target} 字` : `${record.bodyHan} 字`;
};

const renderConsoleUsageTabHtml = () => {
    const dash = state.usageDashboard;
    const key = getCurrentConversationKey();
    const lastBody = formatBodyCount(state.lastUsage)
        || formatBodyCount(dash?.recent?.find(r => r.conversationKey === key && r.bodyHan != null));
    const s = dash?.summary || {
        calls: 0, okCalls: 0, errorCalls: 0, cancelledCalls: 0,
        reusedCalls: 0, resumedCalls: 0, freshCalls: 0, chunkedCalls: 0,
        inputTokens: 0, cachedTokens: 0, outputTokens: 0, thoughtTokens: 0, totalTokens: 0,
        cacheHitRatePct: 0, sessionReuseRatePct: 0, avgDurationMs: 0
    };
    const byModel = Array.isArray(dash?.byModel) ? dash.byModel : [];
    const byChat = Array.isArray(dash?.byChat) ? dash.byChat : [];

    const totalBar = s.cachedTokens + s.inputTokens + s.outputTokens;
    const pctCached = totalBar > 0 ? Math.round((s.cachedTokens / totalBar) * 1000) / 10 : 0;
    const pctInput = totalBar > 0 ? Math.round((s.inputTokens / totalBar) * 1000) / 10 : 0;
    const pctOutput = totalBar > 0 ? Math.max(0, Math.round((100 - pctCached - pctInput) * 10) / 10) : 0;

    const ctxUsed = state.lastContextUsage?.used || 0;
    const ctxSize = state.lastContextUsage?.size || 0;
    const ctxText = ctxSize > 0
        ? `${formatCompactTokens(ctxUsed)} / ${formatCompactTokens(ctxSize)}`
        : '待对话后上报';
    const ctxSub = ctxSize > 0
        ? `占用 ${Math.round((ctxUsed / ctxSize) * 1000) / 10}%`
        : (state.lastChunkCount > 1 ? `上次分片 ${state.lastChunkCount} 段` : '实时窗口占用');

    return `
        ${renderConsolePeriodBarHtml(`
            <div class="menu_button" data-acp-action="refresh"><i class="fa-solid fa-gauge"></i> 刷新额度</div>
        `)}
        ${state.usageError ? `<div class="st-acp-error-box">${escapeHtml(state.usageError)}</div>` : ''}
        <div class="st-acp-kpi-grid">
            <div class="st-acp-kpi-card">
                <div class="st-acp-kpi-label">前缀缓存命中率</div>
                <div class="st-acp-kpi-value is-accent">${s.estimatedCalls > 0 ? '~' : ''}${escapeHtml(s.cacheHitRatePct)}%</div>
                <div class="st-acp-kpi-sub">已省 ${escapeHtml(formatCompactTokens(s.cachedTokens))} · 新输入 ${escapeHtml(formatCompactTokens(s.inputTokens))}${s.estimatedCalls > 0 ? ' · 含估算' : ''}</div>
            </div>
            <div class="st-acp-kpi-card">
                <div class="st-acp-kpi-label">总 Token 消耗</div>
                <div class="st-acp-kpi-value">${escapeHtml(formatCompactTokens(s.totalTokens))}</div>
                <div class="st-acp-kpi-sub">输出 ${escapeHtml(formatCompactTokens(s.outputTokens))} · 思考 ${escapeHtml(formatCompactTokens(s.thoughtTokens))}</div>
                <div class="st-acp-kpi-sub" title="当前聊天最近一次完成的回复，按汉字统计，斜线后为当轮目标">本聊天上轮正文 ${escapeHtml(lastBody || '—')}</div>
            </div>
            <div class="st-acp-kpi-card">
                <div class="st-acp-kpi-label">调用与会话复用</div>
                <div class="st-acp-kpi-value">${escapeHtml(s.calls)} 次</div>
                <div class="st-acp-kpi-sub">复用率 ${escapeHtml(s.sessionReuseRatePct)}% · 均耗时 ${escapeHtml(formatDurationMs(s.avgDurationMs))}</div>
            </div>
            <div class="st-acp-kpi-card">
                <div class="st-acp-kpi-label">当前上下文窗口</div>
                <div class="st-acp-kpi-value">${escapeHtml(ctxText)}</div>
                <div class="st-acp-kpi-sub">${escapeHtml(ctxSub)}</div>
            </div>
        </div>

        <div class="st-acp-section-box">
            <div class="st-acp-rollover-head">
                <b>Token 构成分布</b>
                <span class="st-acp-muted-tag">累计记录 ${escapeHtml(dash?.totalStored || 0)} 条</span>
            </div>
            <div class="st-acp-comp-bar">
                ${totalBar > 0 ? `
                    <div class="st-acp-comp-seg is-cached" style="width:${pctCached}%" title="缓存读取 ${pctCached}%"></div>
                    <div class="st-acp-comp-seg is-input" style="width:${pctInput}%" title="新输入 ${pctInput}%"></div>
                    <div class="st-acp-comp-seg is-output" style="width:${pctOutput}%" title="输出 ${pctOutput}%"></div>
                ` : '<div class="st-acp-comp-empty"></div>'}
            </div>
            <div class="st-acp-comp-legend">
                <span><i class="st-acp-dot is-cached"></i>缓存读取 ${escapeHtml(formatCompactTokens(s.cachedTokens))} (${pctCached}%)</span>
                <span><i class="st-acp-dot is-input"></i>新输入 ${escapeHtml(formatCompactTokens(s.inputTokens))} (${pctInput}%)</span>
                <span><i class="st-acp-dot is-output"></i>输出 ${escapeHtml(formatCompactTokens(s.outputTokens))} (${pctOutput}%)</span>
                <span>会话：复用 ${s.reusedCalls} · 恢复 ${s.resumedCalls} · 新建 ${s.freshCalls}${s.chunkedCalls ? ` · 分片 ${s.chunkedCalls}` : ''}</span>
            </div>
        </div>

        <div class="st-acp-section-box">
            <div class="st-acp-rollover-head">
                <b>官方配额剩余</b>
                <span class="st-acp-muted-tag">${state.quotaCachedAt ? `更新于 ${formatTimeShort(state.quotaCachedAt)}` : '点击刷新查询额度'}</span>
            </div>
            ${renderQuotaGridHtml()}
        </div>

        <div class="st-acp-rank-grid">
            <div class="st-acp-section-box" style="margin-top:0;">
                <div class="st-acp-rollover-head"><b>按模型统计</b></div>
                ${byModel.length ? `
                    <div class="st-acp-table-scroll">
                        <table class="st-acp-table">
                            <thead><tr><th>模型</th><th>次数</th><th>总量</th><th>命中率</th></tr></thead>
                            <tbody>
                                ${byModel.map(m => `
                                    <tr>
                                        <td title="${escapeHtml(m.modelId)}"><code>${escapeHtml(m.modelId)}</code></td>
                                        <td>${m.calls}</td>
                                        <td>${escapeHtml(formatCompactTokens(m.totalTokens))}</td>
                                        <td class="st-acp-pct-cell">${m.cacheHitRatePct}%</td>
                                    </tr>
                                `).join('')}
                            </tbody>
                        </table>
                    </div>
                ` : '<div class="st-acp-empty-hint">该时间段暂无模型调用记录</div>'}
            </div>
            <div class="st-acp-section-box" style="margin-top:0;">
                <div class="st-acp-rollover-head"><b>按对话统计</b></div>
                ${byChat.length ? `
                    <div class="st-acp-table-scroll">
                        <table class="st-acp-table">
                            <thead><tr><th>对话</th><th>次数</th><th>总量</th><th>命中率</th></tr></thead>
                            <tbody>
                                ${byChat.map(c => `
                                    <tr>
                                        <td title="${escapeHtml(c.chatLabel)}">${escapeHtml(c.chatLabel)}</td>
                                        <td>${c.calls}</td>
                                        <td>${escapeHtml(formatCompactTokens(c.totalTokens))}</td>
                                        <td class="st-acp-pct-cell">${c.cacheHitRatePct}%</td>
                                    </tr>
                                `).join('')}
                            </tbody>
                        </table>
                    </div>
                ` : '<div class="st-acp-empty-hint">该时间段暂无对话记录</div>'}
            </div>
        </div>
    `;
};

const formatElapsedShort = (ts) => {
    const n = Number(ts) || 0;
    if (!n) return '-';
    const sec = Math.max(0, Math.floor((Date.now() - n) / 1000));
    if (sec < 60) return `${sec}s`;
    const min = Math.floor(sec / 60);
    if (min < 60) return `${min}m`;
    const hr = Math.floor(min / 60);
    return `${hr}h${min % 60}m`;
};

const utf8ByteLen = (str) => {
    try { return new TextEncoder().encode(String(str ?? '')).length; }
    catch { return String(str ?? '').length; }
};

const refreshModelsList = async () => {
    try {
        const epoch = accountEpoch;
        const res = await apiRequest('/models');
        if (epoch !== accountEpoch) return null;
        if (Array.isArray(res?.models)) {
            state.models = res.models;
            state.modelsCount = res.models.length;
        }
    } catch { }
};

const refreshSessionInfo = async () => {
    try {
        const key = getCurrentConversationKey();
        const epoch = accountEpoch;
        const res = await apiRequest(`/session-info?chatKey=${encodeURIComponent(key)}`);
        if (epoch !== accountEpoch) return null;
        if (key !== getCurrentConversationKey()) return;
        if (res?.ok) {
            state.lastSessionId = String(res.sessionId || '');
            state.lastTurnAt = Number(res.lastTurnAt) || 0;
            state.needsSessionRefresh = Boolean(res.needsSessionRefresh);
            state.nextTailPending = Boolean(res.nextTailPending);
            state.keepAlivePending = Boolean(res.keepAlivePending);
            state.lastContextUsage = res.lastContextUsage?.size > 0 ? res.lastContextUsage : null;
            renderAllPanels();
        }
    } catch { }
};

const cloneDraftProfile = (p) => JSON.parse(JSON.stringify(p || {
    agentsMd: '',
    systemPrompt: '',
    tailReminder: { mode: 'off', interval: 5, content: '', includeFullPreset: false },
    toolPrompts: { mode: 'md', readMode: 'mandatory', items: [] }
}));

const syncPromptDraftFromState = () => {
    if (!state.promptLayers) return;
    if (state.promptScope === 'chat') {
        const src = state.promptLayers.chatMode === 'custom'
            ? (state.promptLayers.chatProfile || state.promptLayers.effective)
            : state.promptLayers.global;
        state.promptDraft = cloneDraftProfile(src);
    } else {
        state.promptDraft = cloneDraftProfile(state.promptLayers.global);
    }
    state.promptLayersDirty = false;
};

const refreshPromptLayers = async ({ silent = false } = {}) => {
    state.promptLayersLoading = true;
    try {
        const res = await apiRequest(`/prompt-layers?chatKey=${encodeURIComponent(getCurrentConversationKey())}`);
        if (res?.ok) {
            state.promptLayers = res;
            state.nextTailPending = Boolean(res.nextTailPending);
            if (!state.promptLayersDirty || !state.promptDraft) {
                syncPromptDraftFromState();
            }
        }
        return res;
    } catch (error) {
        if (!silent) notify('error', error?.message || '读取提示词编排失败');
        return null;
    } finally {
        state.promptLayersLoading = false;
        if (state.consoleOpen && state.consoleTab === 'prompts') renderConsoleModal({ force: false });
        renderStatusBar();
    }
};

const savePromptLayers = async () => {
    if (!state.promptDraft) return;
    try {
        if (state.promptScope === 'chat') {
            const res = await apiRequest('/prompt-layers/chat', {
                method: 'POST',
                body: {
                    chatKey: getCurrentConversationKey(),
                    mode: 'custom',
                    profile: state.promptDraft
                }
            });
            state.promptLayers = res;
        } else {
            const res = await apiRequest('/prompt-layers/global', {
                method: 'POST',
                body: { profile: state.promptDraft }
            });
            if (state.promptLayers) state.promptLayers.global = res.global;
            await refreshPromptLayers({ silent: true });
        }
        state.promptLayersDirty = false;
        await refreshSessionInfo();
        notify('success', state.promptScope === 'chat' ? '已保存当前对话定制提示词' : '已保存全局三层提示词与工具提示词库');
        renderAllPanels({ forceConsole: true });
    } catch (error) {
        notify('error', error?.message || '保存提示词编排失败');
    }
};

const toggleNextTailPending = async () => {
    try {
        const nextVal = !state.nextTailPending;
        const res = await apiRequest('/prompt-layers/tail-next', {
            method: 'POST',
            body: { chatKey: getCurrentConversationKey(), pending: nextVal }
        });
        state.nextTailPending = Boolean(res?.nextTailPending);
        notify('info', state.nextTailPending ? '已预约：下一轮将触发一次尾部提醒' : '已取消下轮尾部提醒预约');
        renderAllPanels({ forceConsole: true });
    } catch (error) {
        notify('error', error?.message || '更新下轮尾部提醒预约失败');
    }
};

const refreshDiagnostics = async ({ silent = false } = {}) => {
    state.diagnosticsLoading = true;
    try {
        const epoch = accountEpoch;
        const res = await apiRequest('/diagnostics?limit=120');
        if (epoch !== accountEpoch) return null;
        if (res?.ok && Array.isArray(res.logs)) {
            state.diagnostics = res.logs;
        }
    } catch (error) {
        if (!silent) notify('error', error?.message || '读取诊断日志失败');
    } finally {
        state.diagnosticsLoading = false;
        if (state.consoleOpen && state.consoleTab === 'diagnostics') renderConsoleModal({ force: true });
    }
};

const closeInspectorModal = () => {
    document.getElementById('st_acp_inspector_modal')?.remove();
};

const openPromptInspectorModal = async (turnId = '') => {
    closeInspectorModal();
    try {
        const query = turnId ? `?turnId=${encodeURIComponent(turnId)}` : '';
        const res = await apiRequest(`/prompt-inspector${query}`);
        const snap = turnId ? res?.snapshot : res?.latest;
        if (!snap) {
            notify('info', '该轮次暂无内存提示词快照（仅保留本次服务运行期内最近 30 轮）');
            return;
        }
        const overlay = document.createElement('div');
        overlay.id = 'st_acp_inspector_modal';
        overlay.className = 'st-acp-modal-backdrop is-top';
        overlay.innerHTML = `
            <div class="st-acp-modal-card">
                <div class="st-acp-modal-header">
                    <b>🔍 提示词查看器（实发内容与 Diff 省流）</b>
                    <div class="menu_button" data-inspector-close><i class="fa-solid fa-xmark"></i> 关闭</div>
                </div>
                <div class="st-acp-meta" style="margin:0;">
                    模式 <b>${escapeHtml(snap.mode)}</b> · 原因 <code>${escapeHtml(snap.reuseReason || '-')}</code> ·
                    原始 ${escapeHtml(Math.round((snap.rawInputBytes || 0) / 1024 * 10) / 10)} KB →
                    实发 <b>${escapeHtml(Math.round((snap.sentBytes || 0) / 1024 * 10) / 10)} KB</b>
                    （省流 <b class="st-acp-pct-cell">${escapeHtml(snap.savedPct || 0)}%</b>）
                    ${snap.tailReminderTriggered ? ' · <span class="st-acp-mini-badge ok">含尾部提醒</span>' : ''}
                </div>
                <textarea class="text_pole st-acp-modal-textarea" readonly>${escapeHtml(snap.promptText || '')}</textarea>
                <div class="st-acp-actions" style="justify-content:flex-end; margin:0;">
                    <div class="menu_button" data-inspector-copy><i class="fa-solid fa-copy"></i> 复制实发内容</div>
                    <div class="menu_button" data-inspector-close>关闭</div>
                </div>
            </div>
        `;
        document.body.appendChild(overlay);
        overlay.querySelectorAll('[data-inspector-close]').forEach(b => b.addEventListener('click', closeInspectorModal));
        overlay.addEventListener('click', (ev) => { if (ev.target === overlay) closeInspectorModal(); });
        overlay.querySelector('[data-inspector-copy]')?.addEventListener('click', async () => {
            try {
                await navigator.clipboard.writeText(snap.promptText || '');
                notify('success', '已复制本轮实发提示词');
            } catch { notify('warning', '复制失败'); }
        });
    } catch (error) {
        notify('error', error?.message || '读取提示词快照失败');
    }
};

const serializeProfileToRaw = (p) => {
    if (!p) return '';
    const blocks = [];
    if (String(p.agentsMd || '').trim()) {
        blocks.push(`<prompt name="AGENTS.md">\n${String(p.agentsMd).trim()}\n</prompt>`);
    }
    if (String(p.systemPrompt || '').trim()) {
        blocks.push(`<prompt name="systemPrompt">\n${String(p.systemPrompt).trim()}\n</prompt>`);
    }
    if (String(p.tailReminder?.content || '').trim()) {
        blocks.push(`<prompt name="tailReminder">\n${String(p.tailReminder.content).trim()}\n</prompt>`);
    }
    return blocks.join('\n\n');
};

const parseRawToProfile = (rawText, baseProfile) => {
    const next = cloneDraftProfile(baseProfile);
    const raw = String(rawText || '');
    const tagRe = /<prompt\s+name=["']([^"']+)["']\s*>([\s\S]*?)<\/prompt>/gi;
    let found = false;
    let match;
    while ((match = tagRe.exec(raw)) !== null) {
        found = true;
        const name = String(match[1] || '').trim().toLowerCase();
        const body = String(match[2] || '').trim();
        if (name === 'agents.md' || name === 'agents') next.agentsMd = body;
        else if (name === 'systemprompt' || name === 'system') next.systemPrompt = body;
        else if (name === 'tailreminder' || name === 'tail') next.tailReminder.content = body;
    }
    if (!found && raw.trim()) {
        next.agentsMd = raw.trim();
    }
    return next;
};

const extractPromptsFromStPresetObj = (preset) => {
    const list = Array.isArray(preset?.prompts) ? preset.prompts : [];
    const out = [];
    for (const item of list) {
        if (!item || typeof item !== 'object') continue;
        if (item.marker || item.system_prompt === false) continue;
        const content = String(item.content || '').trim();
        if (!content || content.length < 10) continue;
        out.push({
            id: String(item.identifier || '').trim() || undefined,
            name: String(item.name || item.identifier || '预设条目').trim().slice(0, 80),
            description: `导入自酒馆预设 (${item.role || 'system'})`,
            content,
            enabled: item.enabled !== false
        });
    }
    return out;
};

const importActiveStPresetToTools = () => {
    if (!state.promptDraft) return;
    const ctx = getContextSafe();
    const preset = ctx?.chatCompletionSettings;
    const imported = extractPromptsFromStPresetObj(preset);
    if (!imported.length) {
        notify('warning', '未在当前活跃预设中检测到可导入的非空文本条目，可使用「上传预设 JSON」导入');
        return;
    }
    const existing = state.promptDraft.toolPrompts.items || [];
    const merged = [...existing, ...imported].slice(0, 40);
    state.promptDraft.toolPrompts.items = merged;
    state.promptLayersDirty = true;
    notify('success', `已只读导入 ${imported.length} 条当前预设条目（请点击「保存编排」生效）`);
    renderConsoleModal({ force: true });
};

const importPresetJsonFileToTools = (file) => {
    if (!file || !state.promptDraft) return;
    const reader = new FileReader();
    reader.onload = () => {
        try {
            const parsed = JSON.parse(String(reader.result || ''));
            const imported = extractPromptsFromStPresetObj(parsed);
            if (!imported.length) {
                notify('warning', '该 JSON 中未找到有效的 SillyTavern prompts 条目');
                return;
            }
            const existing = state.promptDraft.toolPrompts.items || [];
            state.promptDraft.toolPrompts.items = [...existing, ...imported].slice(0, 40);
            state.promptLayersDirty = true;
            notify('success', `已从预设文件导入 ${imported.length} 条规则（请点击「保存编排」生效）`);
            renderConsoleModal({ force: true });
        } catch {
            notify('error', '解析预设 JSON 失败，请确认文件格式正确');
        }
    };
    reader.readAsText(file, 'utf-8');
};

const renderConsoleDetailsTabHtml = () => {
    const dash = state.usageDashboard;
    const recent = Array.isArray(dash?.recent) ? dash.recent : [];
    const modeLabel = (r) => {
        const base = r.sessionMode === 'resumed' ? '恢复' : (r.sessionMode === 'reused' ? '复用' : '新会话');
        return r.chunkCount > 1 ? `${base} · ${r.chunkCount}片` : base;
    };
    const statusBadge = (r) => {
        if (r.status === 'ok') return '<span class="st-acp-mini-badge ok">成功</span>';
        if (r.status === 'cancelled') return '<span class="st-acp-mini-badge warn">取消</span>';
        return `<span class="st-acp-mini-badge err" title="${escapeHtml(r.errorCode || 'error')}">失败</span>`;
    };

    return `
        ${renderConsolePeriodBarHtml(`
            <div class="menu_button" data-acp-action="inspect-latest"><i class="fa-solid fa-magnifying-glass"></i> 最新实发</div>
            <div class="menu_button" data-acp-action="clear-usage"><i class="fa-solid fa-trash-can"></i> 清空明细</div>
        `)}
        ${state.usageError ? `<div class="st-acp-error-box">${escapeHtml(state.usageError)}</div>` : ''}
        <div class="st-acp-table-wrap">
            ${recent.length ? `
                <table class="st-acp-table is-details">
                    <thead>
                        <tr>
                            <th>时间</th>
                            <th>对话 / 模型</th>
                            <th>会话</th>
                            <th>输入 / 缓存 / 输出</th>
                            <th>命中率</th>
                            <th>Diff 省流</th>
                            <th>耗时</th>
                            <th>状态</th>
                            <th>查看</th>
                        </tr>
                    </thead>
                    <tbody>
                        ${recent.map(r => `
                            <tr>
                                <td class="st-acp-mono">${escapeHtml(formatTimeShort(r.ts))}</td>
                                <td>
                                    <div class="st-acp-cell-main">${escapeHtml(r.chatLabel)}</div>
                                    <div class="st-acp-cell-sub"><code>${escapeHtml(r.modelId)}</code></div>
                                </td>
                                <td title="${escapeHtml(r.reuseReason || '')}"><span class="st-acp-mini-badge mode-${escapeHtml(r.sessionMode)}">${escapeHtml(modeLabel(r))}</span></td>
                                <td class="st-acp-mono">
                                    ${escapeHtml(formatCompactTokens(r.inputTokens))} / <b class="st-acp-pct-cell">${escapeHtml(formatCompactTokens(r.cachedTokens))}</b> / ${escapeHtml(formatCompactTokens(r.outputTokens))}
                                    ${r.bodyHan != null ? `<div class="st-acp-cell-sub">正文 ${escapeHtml(formatBodyCount(r))}</div>` : ''}
                                </td>
                                <td class="st-acp-pct-cell" title="${r.cacheEstimated ? 'ACP 未返回缓存字段，已按会话前缀本地估算' : 'ACP 原生返回'}">${r.cacheEstimated ? '~' : ''}${r.cacheHitRatePct}%</td>
                                <td class="st-acp-mono">${r.savedPct > 0 ? `<b class="st-acp-pct-cell">-${r.savedPct}%</b>` : '-'}</td>
                                <td class="st-acp-mono">${escapeHtml(formatDurationMs(r.durationMs))}</td>
                                <td>${statusBadge(r)}</td>
                                <td>${r.turnId ? `<button type="button" class="st-acp-mini-btn" data-acp-inspect-turn="${escapeHtml(r.turnId)}" title="查看本轮实发提示词与 Diff 明细"><i class="fa-solid fa-eye"></i></button>` : '-'}</td>
                            </tr>
                        `).join('')}
                    </tbody>
                </table>
            ` : '<div class="st-acp-empty-hint" style="padding:24px 0;">当前时间范围暂无调用明细。开始一段 ACP 对话后这里会自动记录每次请求的缓存与 Token 消耗。</div>'}
        </div>
    `;
};

const renderConsoleSettingsTabHtml = () => {
    const settings = getExtSettings();
    const ctx = getContextSafe();
    const visibleFloors = Array.isArray(ctx?.chat) ? ctx.chat.filter(m => m && !m.is_system).length : 0;
    const rollover = getChatRolloverState();
    const rolloverSummaryStatus = rollover.summary
        ? `已归档 ${rollover.summarizedFloors} · 待归档 ${visibleFloors} 楼`
        : `待归档 ${visibleFloors} 楼`;
    const dedupStatusText = state.lastUsage
        ? `命中率 ${escapeHtml(state.lastUsage.hitRatePct)}%`
        : (settings.trailingDedupMode === 'off' ? '未开启' : (settings.trailingDedupMode === 'balanced' ? '均衡保活' : '极限缓存'));

    const authOptionsHtml = state.authMethods.length
        ? state.authMethods.map(m => `<option value="${escapeHtml(m.id)}" ${m.id === state.selectedAuthMethod ? 'selected' : ''}>${escapeHtml(getAuthMethodLabel(m))}</option>`).join('')
        : '<option value="oauth-personal">使用 Google 个人账号登录</option>';

    return `
        <div class="st-acp-section-box" style="margin-top:0;">
            <div class="st-acp-rollover-head">
                <b>账号授权与会话管理</b>
                <div class="st-acp-actions" style="margin:0;">
                    ${!isCurrentlyUsingAcp() ? `<div class="menu_button" data-acp-action="switch-acp"><i class="fa-solid fa-bolt"></i> 一键启用 ACP</div>` : ''}
                    <div class="menu_button" data-acp-action="refresh"><i class="fa-solid fa-rotate"></i> 刷新状态与额度</div>
                    <div class="menu_button" data-acp-action="reset-session"><i class="fa-solid fa-broom"></i> 换新会话</div>
                </div>
            </div>
            ${state.error ? `<div class="st-acp-error-box">${escapeHtml(state.error)}</div>` : ''}
            <div class="st-acp-actions">
                <label class="st-acp-switch-wrap is-inline">
                    <input type="checkbox" role="switch" class="st-acp-switch-input" data-acp-proxy-switch
                        ${state.proxyEnabled ? 'checked' : ''} ${!state.proxyProtocol || state.proxyBusy || state.authBusy || state.pendingLoginSessionId ? 'disabled' : ''}>
                    <span class="st-acp-switch"></span>
                    启用 agy 代理 · ${!state.proxyProtocol ? '未配置' : state.proxyEnabled ? '已开启' : '已关闭'}
                </label>
            </div>
            <p>首次保存即开启。代理失败时阻止请求，关闭后保留地址和密码。浏览器授权页使用浏览器网络。</p>
            <div class="st-acp-actions">
                <label>代理地址 · ${state.proxyProtocol === 'http' ? 'HTTP' : state.proxyProtocol === 'socks5' ? 'SOCKS5' : '未配置'}
                    <input class="text_pole" type="password" autocomplete="new-password" data-acp-proxy placeholder="http://主机:端口 或 socks5://用户:密码@主机:端口">
                </label>
                <button type="button" class="menu_button" data-acp-action="save-proxy">保存代理</button>
                <button type="button" class="menu_button" data-acp-action="clear-proxy">清除配置</button>
            </div>
            <p>登录前将清除当前用户的 agy 凭据、会话和用量记录，取消登录也无法恢复。普通聊天和代理设置保留。</p>
            <div class="st-acp-actions">
                <select class="text_pole" data-acp-select="auth-method">${authOptionsHtml}</select>
                <div class="menu_button" data-acp-action="login-code"><i class="fa-solid fa-key"></i> ${state.authenticated ? '重新授权' : '授权码登录'}</div>
                <div class="menu_button" data-acp-action="login-auto">${state.authenticated ? '清理并重新登录' : '直接登录'}</div>
                ${state.authenticated ? `<div class="menu_button" data-acp-action="logout"><i class="fa-solid fa-right-from-bracket"></i> 退出</div>` : ''}
            </div>
            ${renderLoginBoxHtml()}
        </div>

        <div class="st-acp-rollover-box">
            <div class="st-acp-rollover-head">
                <b>会话保鲜策略</b>
                <span class="st-acp-rollover-stat">${state.lastTurnAt ? `距上轮 ${escapeHtml(formatElapsedShort(state.lastTurnAt))}` : '待对话'}</span>
            </div>
            <div class="st-acp-seg">
                <button type="button" class="st-acp-seg-btn ${settings.sessionPolicy === 'incremental' ? 'is-active' : ''}" data-acp-policy="incremental" title="常规有状态增量 Diff，单次 Swipe / 滑窗均保留缓存">常规增量 · 推荐</button>
                <button type="button" class="st-acp-seg-btn ${settings.sessionPolicy === 'auto_clean' ? 'is-active' : ''}" data-acp-policy="auto_clean" title="历史分歧 > 1 条或大改时自动洗白重建干净会话">大改自动洗白</button>
                <button type="button" class="st-acp-seg-btn ${settings.sessionPolicy === 'stateless' ? 'is-active' : ''}" data-acp-policy="stateless" title="每轮新建独立临时会话全量直发，零上下文残留">每轮无状态</button>
            </div>
            <label class="st-acp-toggle-row" style="margin:8px 0 0; padding:6px 8px;" title="参考 RPHub：自动剥离酒馆预设附加在末尾的短 assistant 预填楼层并挪至最末尾 [Prefill Hint]，避免把本轮用户消息埋进历史或每轮误判历史分叉（点击「继续生成」时自动豁免）">
                <span class="st-acp-toggle-label"><b>兼容末尾 assistant 预填</b><span class="st-acp-muted-tag">自动将预设末尾预填挪至 [Prefill Hint]，保住缓存复用</span></span>
                <span class="st-acp-switch-wrap">
                    <input type="checkbox" class="st-acp-switch-input" data-acp-check="compat-prefill" ${settings.compatAssistantPrefill !== false ? 'checked' : ''}>
                    <span class="st-acp-switch"></span>
                </span>
            </label>
        </div>

        <label class="st-acp-toggle-row" title="在酒馆聊天输入栏上方显示 ACP 底部状态栏胶囊（可随时收起）">
            <span class="st-acp-toggle-label"><b>底部 ACP 状态栏胶囊</b><span class="st-acp-muted-tag">实时显示模型、思考强度、上下文 %、缓存 % 与额度</span></span>
            <span class="st-acp-switch-wrap">
                <input type="checkbox" class="st-acp-switch-input" data-acp-check="show-statusbar" ${settings.showStatusBar ? 'checked' : ''}>
                <span class="st-acp-switch"></span>
            </span>
        </label>

        <label class="st-acp-toggle-row" title="开启后将拦截 AutoSummarizer 等后台 quiet 请求，仅允许主对话走 ACP">
            <span class="st-acp-toggle-label"><b>仅主对话走 ACP</b><span class="st-acp-muted-tag">拦截自动总结等后台 quiet 任务，避免风控</span></span>
            <span class="st-acp-switch-wrap">
                <input type="checkbox" class="st-acp-switch-input" data-acp-check="block-quiet" ${settings.allowQuietTasks ? '' : 'checked'}>
                <span class="st-acp-switch"></span>
            </span>
        </label>

        <div class="st-acp-rollover-box">
            <label class="st-acp-toggle-row">
                <span class="st-acp-toggle-label"><b>正文字数控制</b><span class="st-acp-muted-tag">每轮重申目标，不截断回复。思考、变量更新和生图标签不计入。</span></span>
                <span class="st-acp-switch-wrap">
                    <input type="checkbox" class="st-acp-switch-input" data-acp-check="body-target" ${settings.bodyTargetEnabled ? 'checked' : ''}>
                    <span class="st-acp-switch"></span>
                </span>
            </label>
            <label class="st-acp-inline-input">
                <span>每轮新增正文目标（汉字）</span>
                <input type="number" min="1" max="100000" step="1" class="text_pole" data-acp-input="body-target" value="${settings.bodyTarget}">
            </label>
        </div>

        <div class="st-acp-rollover-box">
            <div class="st-acp-rollover-head">
                <b>尾注去重（三重段落 / 排序块 / 行级 Diff）</b>
                <span class="st-acp-rollover-stat">${dedupStatusText}</span>
            </div>
            <div class="st-acp-seg">
                <button type="button" class="st-acp-seg-btn ${settings.trailingDedupMode === 'off' ? 'is-active' : ''}" data-acp-dedup-mode="off" title="每轮全发静态尾注，最稳过审">关闭</button>
                <button type="button" class="st-acp-seg-btn ${settings.trailingDedupMode === 'balanced' ? 'is-active' : ''}" data-acp-dedup-mode="balanced" title="跳过长静态规则与未变行，保留短格式与核心锚点">均衡 · 推荐</button>
                <button type="button" class="st-acp-seg-btn ${settings.trailingDedupMode === 'full' ? 'is-active' : ''}" data-acp-dedup-mode="full" title="仅发动态变化行，最高前缀缓存命中率">极限</button>
            </div>
            ${settings.trailingDedupMode !== 'off' ? `
                <button type="button" class="menu_button" data-acp-action="keep-alive">${state.keepAlivePending ? '取消下轮重申' : '下轮重申完整尾注（仅当前聊天）'}</button>
                <div class="st-acp-inline-input">
                    <span title="0 表示默认关闭自动重灌，推荐配合「提示词编排 → 尾部提醒」防遗忘">每几轮重申完整尾注（0=不重申）</span>
                    <input type="number" min="0" max="50" step="1" class="text_pole" data-acp-input="trailing-refresh-interval" value="${escapeHtml(settings.trailingRefreshInterval)}">
                </div>
            ` : ''}
        </div>

        <div class="st-acp-rollover-box">
            <div class="st-acp-rollover-head">
                <b>长会话总结（楼层 + 上下文双条件自动归档）</b>
                <span class="st-acp-rollover-stat">${escapeHtml(rolloverSummaryStatus)}</span>
            </div>
            <div class="st-acp-rollover-top">
                <div class="st-acp-actions" style="margin:0;">
                    <div class="menu_button ${state.rolloverBusy ? 'disabled' : ''}" data-acp-action="manual-rollover">
                        <i class="fa-solid fa-file-pen"></i> ${state.rolloverBusy ? '总结中...' : '立即总结'}
                    </div>
                    ${rollover.previousSnapshot ? '<button class="menu_button" type="button" data-acp-action="undo-rollover">撤销上次归档</button>' : ''}
                    <div class="menu_button" data-acp-action="edit-summary">
                        <i class="fa-solid fa-scroll"></i> 前情总结
                    </div>
                </div>
                <label class="st-acp-switch-wrap is-inline" title="满设定楼层或上下文 Token 阈值后自动静默总结并开启新 ACP 会话">
                    <span><b>自动总结</b></span>
                    <input type="checkbox" class="st-acp-switch-input" data-acp-check="auto-rollover" ${settings.autoRolloverEnabled ? 'checked' : ''}>
                    <span class="st-acp-switch"></span>
                </label>
            </div>
            <div class="st-acp-rollover-inputs" style="${settings.autoRolloverEnabled ? '' : 'grid-template-columns:1fr;'}">
                ${settings.autoRolloverEnabled ? `<label>触发楼数（0=不限）<input type="number" min="0" max="500" step="1" class="text_pole" data-acp-input="rollover-interval" value="${escapeHtml(settings.rolloverFloorInterval)}"></label>` : ''}
                ${settings.autoRolloverEnabled ? `<label>触发上下文 Token（0=不限）<input type="number" min="0" max="1000000" step="10000" class="text_pole" data-acp-input="rollover-ctx-tokens" value="${escapeHtml(settings.rolloverContextTokens)}"></label>` : ''}
                <label>保留最近（楼）<input type="number" min="0" max="20" step="1" class="text_pole" data-acp-input="rollover-keep" value="${escapeHtml(settings.rolloverKeepFloors)}"></label>
            </div>
            <details class="st-acp-rollover-details">
                <summary>自定义总结提示词</summary>
                <textarea class="text_pole st-acp-prompt-textarea" data-acp-input="rollover-prompt" placeholder="${escapeHtml(DEFAULT_ROLLOVER_SUMMARY_PROMPT)}">${escapeHtml(settings.rolloverSummaryPrompt)}</textarea>
            </details>
        </div>
    `;
};

const renderConsolePromptsTabHtml = () => {
    if (!state.promptDraft) {
        return `<div class="st-acp-empty-hint" style="padding:24px 0;">正在加载三层提示词编排与工具提示词库...</div>`;
    }
    const p = state.promptDraft;
    const chatMode = state.promptLayers?.chatMode || 'inherit';
    const agentsBytes = utf8ByteLen(p.agentsMd || '');
    const tr = p.tailReminder || { mode: 'off', interval: 5, content: '', includeFullPreset: false };
    const tp = p.toolPrompts || { mode: 'md', readMode: 'mandatory', items: [] };
    const items = Array.isArray(tp.items) ? tp.items : [];

    return `
        <div class="st-acp-console-toolbar">
            <div class="st-acp-actions" style="margin:0;">
                <div class="st-acp-period-seg" style="grid-template-columns:repeat(2, auto);">
                    <button type="button" class="st-acp-seg-btn ${state.promptScope === 'global' ? 'is-active' : ''}" data-acp-prompt-scope="global">全局默认</button>
                    <button type="button" class="st-acp-seg-btn ${state.promptScope === 'chat' ? 'is-active' : ''}" data-acp-prompt-scope="chat">当前对话 (${chatMode === 'custom' ? '已定制' : '跟随全局'})</button>
                </div>
                <div class="st-acp-period-seg" style="grid-template-columns:repeat(2, auto);">
                    <button type="button" class="st-acp-seg-btn ${state.promptEditorMode === 'visual' ? 'is-active' : ''}" data-acp-prompt-editor="visual">可视化</button>
                    <button type="button" class="st-acp-seg-btn ${state.promptEditorMode === 'raw' ? 'is-active' : ''}" data-acp-prompt-editor="raw">Raw</button>
                </div>
            </div>
            <div class="st-acp-actions" style="margin:0;">
                ${state.promptScope === 'chat' && chatMode === 'inherit'
                    ? `<div class="menu_button" data-acp-action="prompt-copy-global"><i class="fa-solid fa-clone"></i> 从全局复制并定制</div>`
                    : ''}
                ${state.promptScope === 'chat' && chatMode === 'custom'
                    ? `<div class="menu_button" data-acp-action="prompt-reset-inherit"><i class="fa-solid fa-rotate-left"></i> 恢复跟随全局</div>`
                    : ''}
                <div class="menu_button st-acp-btn-primary" data-acp-action="prompt-save">
                    <i class="fa-solid fa-floppy-disk"></i> 保存编排${state.promptLayersDirty ? ' *' : ''}
                </div>
            </div>
        </div>

        ${state.needsSessionRefresh ? `
            <div class="st-acp-error-box" style="display:flex; justify-content:space-between; align-items:center; gap:8px;">
                <span>已修改系统层（systemPrompt）或原生 Skill 配置，对当前已有会话需点击「换新会话」生效。</span>
                <div class="menu_button" data-acp-action="reset-session"><i class="fa-solid fa-sparkles"></i> 立即换新会话</div>
            </div>
        ` : ''}

        ${state.promptEditorMode === 'raw' ? `
            <div class="st-acp-section-box" style="margin-top:0;">
                <div class="st-acp-rollover-head">
                    <b>Raw 双模式编辑器</b>
                    <span class="st-acp-muted-tag">支持 &lt;prompt name="AGENTS.md | systemPrompt | tailReminder"&gt; 闭合标签</span>
                </div>
                <textarea class="text_pole st-acp-prompt-textarea" style="min-height:260px; font-family:monospace;" data-acp-layer-raw>${escapeHtml(serializeProfileToRaw(p))}</textarea>
            </div>
        ` : `
            <div class="st-acp-section-box" style="margin-top:0;">
                <div class="st-acp-rollover-head">
                    <b>1. AGENTS.md（最高优先级硬规则 · 工作区隔离）</b>
                    <span class="st-acp-rollover-stat">${agentsBytes} / 24,000 B</span>
                </div>
                <textarea class="text_pole st-acp-prompt-textarea" data-acp-layer-field="agentsMd" placeholder="放置最高优先级的硬性铁律（建议开新对话前配置，中途修改会令当次前缀缓存重算）...">${escapeHtml(p.agentsMd || '')}</textarea>
            </div>

            <div class="st-acp-section-box">
                <div class="st-acp-rollover-head">
                    <b>2. systemPrompt（系统层 · 新建会话写入）</b>
                    <span class="st-acp-muted-tag">追加在内置禁工具护栏之后，不覆盖护栏</span>
                </div>
                <textarea class="text_pole st-acp-prompt-textarea" data-acp-layer-field="systemPrompt" placeholder="放置文风、人称、叙事结构等稳定系统要求...">${escapeHtml(p.systemPrompt || '')}</textarea>
            </div>

            <div class="st-acp-section-box">
                <div class="st-acp-rollover-head">
                    <b>3. 尾部提醒（回复前敲黑板 · 不破坏前缀缓存）</b>
                    <div class="st-acp-actions" style="margin:0;">
                        <div class="menu_button ${state.nextTailPending ? 'st-acp-btn-primary' : ''}" data-acp-action="toggle-tail-next">
                            <i class="fa-solid fa-bell"></i> ${state.nextTailPending ? '已预约下轮触发（点击取消）' : '预约下轮触发一次'}
                        </div>
                    </div>
                </div>
                <div class="st-acp-period-seg" style="display:grid; width:100%; grid-template-columns:repeat(4, minmax(0, 1fr)); margin-bottom:8px;">
                    <button type="button" class="st-acp-seg-btn ${tr.mode === 'off' ? 'is-active' : ''}" data-acp-tail-mode="off">关闭</button>
                    <button type="button" class="st-acp-seg-btn ${tr.mode === 'every' ? 'is-active' : ''}" data-acp-tail-mode="every">每轮</button>
                    <button type="button" class="st-acp-seg-btn ${tr.mode === 'interval' ? 'is-active' : ''}" data-acp-tail-mode="interval">隔 N 轮</button>
                    <button type="button" class="st-acp-seg-btn ${tr.mode === 'manual' ? 'is-active' : ''}" data-acp-tail-mode="manual">仅手动</button>
                </div>
                <div class="st-acp-rollover-top" style="margin-bottom:6px;">
                    ${tr.mode === 'interval' ? `
                        <label class="st-acp-inline-input" style="margin:0;">
                            <span>间隔轮数</span>
                            <input type="number" min="2" max="50" step="1" class="text_pole" data-acp-tail-interval value="${escapeHtml(tr.interval || 5)}">
                        </label>
                    ` : '<span></span>'}
                    <label class="st-acp-switch-wrap is-inline">
                        <span>触发时同时重灌完整尾注</span>
                        <input type="checkbox" class="st-acp-switch-input" data-acp-tail-full ${tr.includeFullPreset ? 'checked' : ''}>
                        <span class="st-acp-switch"></span>
                    </label>
                </div>
                <textarea class="text_pole st-acp-prompt-textarea" data-acp-layer-field="tailContent" placeholder="每次触发时在模型回复前送达的防遗忘提醒（如格式检查、字数/视角要求）...">${escapeHtml(tr.content || '')}</textarea>
            </div>
        `}

        <div class="st-acp-section-box">
            <div class="st-acp-rollover-head">
                <b>只读工具提示词库 & 原生 Skill（v0.0.3 · 白名单 read_file）</b>
                <div class="st-acp-actions" style="margin:0;">
                    <div class="menu_button" data-acp-action="tool-import-active" title="只读导入当前活跃酒馆预设中的文本条目"><i class="fa-solid fa-file-import"></i> 导入当前预设</div>
                    <label class="menu_button" style="cursor:pointer;" title="上传 SillyTavern 预设 JSON 文件导入">
                        <i class="fa-solid fa-upload"></i> 上传 JSON
                        <input type="file" accept=".json,application/json" style="display:none;" data-acp-tool-upload>
                    </label>
                    <div class="menu_button" data-acp-action="tool-add-item"><i class="fa-solid fa-plus"></i> 新建条目</div>
                </div>
            </div>
            <div class="st-acp-rollover-top" style="margin:6px 0 8px;">
                <div class="st-acp-seg" style="flex:1; min-width:220px;">
                    <button type="button" class="st-acp-seg-btn ${tp.mode === 'md' ? 'is-active' : ''}" data-acp-tool-mode="md">标准 .md</button>
                    <button type="button" class="st-acp-seg-btn ${tp.mode === 'skill_md' ? 'is-active' : ''}" data-acp-tool-mode="skill_md">SKILL.md 封装</button>
                    <button type="button" class="st-acp-seg-btn ${tp.mode === 'native_skill' ? 'is-active' : ''}" data-acp-tool-mode="native_skill">原生 Skill</button>
                </div>
                <div class="st-acp-period-seg" style="grid-template-columns:repeat(2, auto);">
                    <button type="button" class="st-acp-seg-btn ${tp.readMode === 'mandatory' ? 'is-active' : ''}" data-acp-tool-read="mandatory">强制读取</button>
                    <button type="button" class="st-acp-seg-btn ${tp.readMode === 'on_demand' ? 'is-active' : ''}" data-acp-tool-read="on_demand">按需读取</button>
                </div>
            </div>
            ${items.length ? `
                <div class="st-acp-tool-list">
                    ${items.map((item, idx) => `
                        <div class="st-acp-tool-item" data-tool-idx="${idx}">
                            <div class="st-acp-rollover-head" style="margin-bottom:6px;">
                                <label class="st-acp-switch-wrap is-inline" style="flex:1; min-width:0;">
                                    <input type="checkbox" class="st-acp-switch-input" data-acp-tool-enable="${idx}" ${item.enabled !== false ? 'checked' : ''}>
                                    <span class="st-acp-switch"></span>
                                    <input type="text" class="text_pole" style="flex:1; min-width:100px; margin:0;" data-acp-tool-name="${idx}" value="${escapeHtml(item.name || '')}" placeholder="条目名称">
                                </label>
                                <div class="menu_button" data-acp-tool-del="${idx}" title="删除条目"><i class="fa-solid fa-trash-can"></i></div>
                            </div>
                            <input type="text" class="text_pole" style="width:100%; margin:0 0 6px; font-size:0.84em;" data-acp-tool-desc="${idx}" value="${escapeHtml(item.description || '')}" placeholder="简短描述（用于目录索引 / SKILL.md description）">
                            <textarea class="text_pole st-acp-prompt-textarea" style="min-height:64px; margin:0;" data-acp-tool-content="${idx}" placeholder="提示词正文（发包前自动展开 {{char}} / {{user}} 等酒馆宏）...">${escapeHtml(item.content || '')}</textarea>
                        </div>
                    `).join('')}
                </div>
            ` : '<div class="st-acp-empty-hint">暂无只读工具提示词条目。启用后仅对隔离工作区只读提示词目录放行 read_file，平时零占用对话上下文。</div>'}
        </div>
    `;
};

const renderConsoleDiagnosticsTabHtml = () => {
    const logs = Array.isArray(state.diagnostics) ? state.diagnostics : [];
    return `
        <div class="st-acp-console-toolbar">
            <span class="st-acp-muted-tag">仅记录脱敏运行事件与缓存诊断，绝不包含任何提示词或对话正文。</span>
            <div class="st-acp-actions" style="margin:0;">
                <div class="menu_button" data-acp-action="refresh-diagnostics"><i class="fa-solid fa-rotate ${state.diagnosticsLoading ? 'fa-spin' : ''}"></i> 刷新</div>
                <div class="menu_button" data-acp-action="copy-diagnostics"><i class="fa-solid fa-copy"></i> 一键复制</div>
                <div class="menu_button" data-acp-action="clear-diagnostics"><i class="fa-solid fa-trash-can"></i> 清空</div>
            </div>
        </div>
        <div class="st-acp-table-wrap">
            ${logs.length ? `
                <table class="st-acp-table">
                    <thead><tr><th>时间</th><th>级别</th><th>分类</th><th>摘要</th></tr></thead>
                    <tbody>
                        ${logs.map(l => `
                            <tr>
                                <td class="st-acp-mono">${escapeHtml(formatTimeShort(l.ts))}</td>
                                <td><span class="st-acp-mini-badge ${l.level === 'error' ? 'err' : (l.level === 'warn' ? 'warn' : 'ok')}">${escapeHtml(l.level)}</span></td>
                                <td><code>${escapeHtml(l.category)}</code></td>
                                <td>${escapeHtml(l.summary)}${l.meta && Object.keys(l.meta).length ? ` <span class="st-acp-muted-tag">${escapeHtml(JSON.stringify(l.meta))}</span>` : ''}</td>
                            </tr>
                        `).join('')}
                    </tbody>
                </table>
            ` : '<div class="st-acp-empty-hint" style="padding:24px 0;">暂无诊断日志。</div>'}
        </div>
    `;
};

const closeConsoleModal = () => {
    state.consoleOpen = false;
    document.getElementById('st_acp_console_modal')?.remove();
    renderStatusBar();
};

const renderConsoleModal = ({ force = false } = {}) => {
    if (!state.consoleOpen) return;
    let overlay = document.getElementById('st_acp_console_modal');
    if (overlay && !force) {
        const active = document.activeElement;
        if (active && overlay.contains(active) && ['INPUT', 'TEXTAREA', 'SELECT'].includes(active.tagName)) {
            return;
        }
    }

    const prevBody = overlay?.querySelector('.st-acp-console-body');
    const prevScrollTop = prevBody ? prevBody.scrollTop : 0;

    if (!overlay) {
        overlay = document.createElement('div');
        overlay.id = 'st_acp_console_modal';
        overlay.className = 'st-acp-modal-backdrop';
        overlay.addEventListener('click', (ev) => {
            if (ev.target === overlay) closeConsoleModal();
        });
        document.body.appendChild(overlay);
    }

    const { badgeClass, badgeText } = getStatusBadgeInfo();
    const tabs = [
        { id: 'usage', icon: 'fa-chart-pie', label: '用量统计' },
        { id: 'details', icon: 'fa-list-ul', label: '调用明细' },
        { id: 'settings', icon: 'fa-sliders', label: '控制中心' },
        { id: 'prompts', icon: 'fa-layer-group', label: '提示词编排' },
        { id: 'diagnostics', icon: 'fa-stethoscope', label: '诊断日志' }
    ];
    let bodyHtml;
    if (state.consoleTab === 'details') bodyHtml = renderConsoleDetailsTabHtml();
    else if (state.consoleTab === 'settings') bodyHtml = renderConsoleSettingsTabHtml();
    else if (state.consoleTab === 'prompts') bodyHtml = renderConsolePromptsTabHtml();
    else if (state.consoleTab === 'diagnostics') bodyHtml = renderConsoleDiagnosticsTabHtml();
    else bodyHtml = renderConsoleUsageTabHtml();

    overlay.innerHTML = `
        <div class="st-acp-modal-card st-acp-console-card" role="dialog" aria-label="Google Antigravity ACP 控制台">
            <div class="st-acp-console-header">
                <div class="st-acp-title-row">
                    <b>Google Antigravity ACP 控制台</b>
                    <span class="st-acp-badge ${badgeClass}">${escapeHtml(badgeText)}</span>
                    ${state.tierName ? `<span class="st-acp-badge tier">${escapeHtml(state.tierName)}</span>` : ''}
                </div>
                <div class="menu_button" data-acp-action="close-console"><i class="fa-solid fa-xmark"></i> 关闭</div>
            </div>
            <div class="st-acp-console-tabs">
                ${tabs.map(t => `
                    <button type="button" class="st-acp-tab-btn ${state.consoleTab === t.id ? 'is-active' : ''}" data-acp-tab="${t.id}">
                        <i class="fa-solid ${t.icon}"></i> ${t.label}
                    </button>
                `).join('')}
            </div>
            <div class="st-acp-console-body">${bodyHtml}</div>
        </div>
    `;

    const newBody = overlay.querySelector('.st-acp-console-body');
    if (newBody && prevScrollTop > 0) newBody.scrollTop = prevScrollTop;
    bindCardEvents(overlay);
};

const openConsoleModal = (tab = '') => {
    if (tab && ['usage', 'details', 'settings', 'prompts', 'diagnostics'].includes(tab)) {
        state.consoleTab = tab;
        writeStoredPref(CONSOLE_TAB_STORAGE_KEY, tab);
    }
    state.consoleOpen = true;
    renderConsoleModal({ force: true });
    renderStatusBar();
    void refreshUsageDashboard({ silent: true });
    void refreshSessionInfo();
    if (state.consoleTab === 'prompts' || !state.promptLayers) {
        void refreshPromptLayers({ silent: true });
    }
    if (state.consoleTab === 'diagnostics') {
        void refreshDiagnostics({ silent: true });
    }
    if (state.status === 'unknown') {
        void refreshStatus({ includeQuota: false, refresh: false, silent: true });
    }
};

const getQuotaCapsuleText = () => {
    if (!Array.isArray(state.quota) || !state.quota.length) return '';
    let p5h = null;
    let pWeek = null;
    for (const g of state.quota) {
        for (const b of (g.buckets || [])) {
            const pct = Number.isFinite(b.remainingFraction) ? Math.round(b.remainingFraction * 100) : null;
            if (pct === null) continue;
            if (b.window === '5h' && (p5h === null || pct < p5h)) p5h = pct;
            if (b.window === 'weekly' && (pWeek === null || pct < pWeek)) pWeek = pct;
        }
    }
    const parts = [];
    if (p5h !== null) parts.push(`5h:${p5h}%`);
    if (pWeek !== null) parts.push(`周:${pWeek}%`);
    return parts.join(' ');
};

const renderStatusBar = () => {
    const host = document.getElementById('st_acp_status_bar');
    if (!host) return;
    const settings = getExtSettings();
    if (!settings.showStatusBar || !isCurrentlyUsingAcp()) {
        host.style.display = 'none';
        return;
    }
    host.style.display = '';

    const dotCls = state.authenticated ? 'is-ok' : (state.status === 'error' || state.status === 'binary_missing' ? 'is-err' : 'is-warn');
    const ctxPct = state.lastContextUsage?.size > 0
        ? `${Math.round((state.lastContextUsage.used / state.lastContextUsage.size) * 100)}%`
        : '-';
    const cachePct = state.lastUsage ? `${state.lastUsage.cacheEstimated ? '~' : ''}${state.lastUsage.hitRatePct}%` : '-';
    const quotaText = getQuotaCapsuleText();
    const elapsedText = state.lastTurnAt ? formatElapsedShort(state.lastTurnAt) : '';

    if (state.statusBarCollapsed) {
        host.innerHTML = `
            <div class="st-acp-sbar is-collapsed">
                <button type="button" class="st-acp-sbar-pill" data-acp-action="toggle-statusbar-collapse" title="展开 ACP 状态栏">
                    <span class="st-acp-sbar-dot ${dotCls}"></span>
                    <span>ACP</span>
                    ${cachePct !== '-' ? `<span class="st-acp-pct-cell">${escapeHtml(cachePct)}</span>` : ''}
                    <i class="fa-solid fa-chevron-right"></i>
                </button>
                <button type="button" class="st-acp-sbar-pill" data-acp-action="toggle-console" title="打开/关闭 ACP 控制台">
                    <i class="fa-solid fa-sliders"></i>
                </button>
            </div>
        `;
        bindCardEvents(host);
        return;
    }

    const activeModel = getActiveAcpModel();
    const modelSelectEl = document.getElementById('model_custom_select');
    const domModels = modelSelectEl
        ? [...modelSelectEl.options].map(o => ({ id: o.value, name: o.textContent || o.value })).filter(m => m.id)
        : [];
    const modelList = state.models.length ? state.models : domModels;

    host.innerHTML = `
        <div class="st-acp-sbar">
            <span class="st-acp-sbar-tag" title="Google Antigravity ACP 在线状态">
                <span class="st-acp-sbar-dot ${dotCls}"></span><b>ACP</b>
            </span>
            ${modelList.length ? `
                <select class="st-acp-sbar-select" data-acp-sbar-model title="直切 ACP 模型">
                    ${modelList.map(m => `<option value="${escapeHtml(m.id)}" ${m.id === activeModel ? 'selected' : ''}>${escapeHtml(m.name || m.id)}</option>`).join('')}
                </select>
            ` : ''}
            <select class="st-acp-sbar-select is-effort" data-acp-sbar-effort title="思考强度（长对话中建议固定，切换会重算前缀缓存）">
                <option value="" ${!settings.defaultReasoningEffort ? 'selected' : ''}>思考:默认</option>
                <option value="low" ${settings.defaultReasoningEffort === 'low' ? 'selected' : ''}>低</option>
                <option value="medium" ${settings.defaultReasoningEffort === 'medium' ? 'selected' : ''}>中</option>
                <option value="high" ${settings.defaultReasoningEffort === 'high' ? 'selected' : ''}>高</option>
                <option value="max" ${settings.defaultReasoningEffort === 'max' ? 'selected' : ''}>极限</option>
            </select>
            <span class="st-acp-sbar-metric" title="上下文占用 / 前缀缓存命中率">上下文 <b>${escapeHtml(ctxPct)}</b> · 缓存 <b class="st-acp-pct-cell">${escapeHtml(cachePct)}</b></span>
            ${quotaText ? `<span class="st-acp-sbar-metric" title="官方配额剩余">${escapeHtml(quotaText)}</span>` : ''}
            ${elapsedText ? `<span class="st-acp-sbar-metric" title="距上轮发言耗时（缓存保鲜参考）">距上轮 ${escapeHtml(elapsedText)}</span>` : ''}
            <div class="st-acp-sbar-right">
                <button type="button" class="st-acp-sbar-pill ${state.needsSessionRefresh ? 'is-warn' : ''}" data-acp-action="reset-session" title="换新 ACP 会话（清空当前上下文缓存）">
                    <i class="fa-solid fa-sparkles"></i> 换新
                </button>
                <button type="button" class="st-acp-sbar-pill ${state.consoleOpen ? 'is-active' : ''}" data-acp-action="toggle-console" title="打开/关闭 ACP 控制台">
                    <i class="fa-solid fa-sliders"></i> 控制台
                </button>
                <button type="button" class="st-acp-sbar-pill" data-acp-action="toggle-statusbar-collapse" title="收起状态栏">
                    <i class="fa-solid fa-chevron-left"></i>
                </button>
            </div>
        </div>
    `;
    bindCardEvents(host);
};

const bindCardEvents = (container) => {
    if (!container) return;
    const proxySwitch = container.querySelector('[data-acp-proxy-switch]');
    const updateProxy = async (action) => {
        if (state.proxyBusy || state.authBusy) return;
        const input = container.querySelector('[data-acp-proxy]');
        const toggle = action === 'toggle-proxy';
        const proxy = toggle ? undefined : action === 'clear-proxy' ? '' : input?.value.trim();
        if (!proxy && action === 'save-proxy') return notify('warning', '请填写代理地址');
        const enabled = toggle ? !state.proxyEnabled : action !== 'clear-proxy' && (!state.proxyProtocol || state.proxyEnabled);
        state.proxyBusy = true;
        if (proxySwitch) proxySwitch.disabled = true;
        try {
            const result = await apiRequest('/proxy', { method: 'POST', body: { proxy, enabled } });
            state.proxyProtocol = result.proxyProtocol;
            state.proxyEnabled = result.proxyEnabled;
            state.quota = null;
            state.quotaCachedAt = 0;
            if (input && !toggle) input.value = '';
            notify('success', !result.proxyProtocol ? '已清除代理配置' : result.proxyEnabled ? '已启用代理，连接失败将阻止请求' : '代理已关闭，配置已保留');
        } catch (error) {
            notify('error', error.message || '代理保存失败');
        } finally {
            state.proxyBusy = false;
            renderAllPanels({ forceConsole: true });
        }
    };
    proxySwitch?.addEventListener('change', () => void updateProxy('toggle-proxy'));
    container.querySelectorAll('[data-acp-action]').forEach((el) => {
        el.addEventListener('click', async (ev) => {
            ev.preventDefault();
            const action = el.getAttribute('data-acp-action');
            const codeValue = action === 'submit-code'
                ? (container.querySelector('[data-acp-input="code"]')?.value || '')
                : '';
            const active = document.activeElement;
            if (active && container.contains(active) && ['INPUT', 'TEXTAREA', 'SELECT'].includes(active.tagName) && typeof active.blur === 'function') {
                active.blur();
            }
            if (action === 'open-console') openConsoleModal();
            else if (action === 'toggle-console') {
                if (state.consoleOpen) closeConsoleModal();
                else openConsoleModal();
            } else if (action === 'close-console') closeConsoleModal();
            else if (action === 'toggle-statusbar-collapse') {
                state.statusBarCollapsed = !state.statusBarCollapsed;
                writeStoredPref(STATUSBAR_COLLAPSED_STORAGE_KEY, state.statusBarCollapsed ? '1' : '0');
                renderStatusBar();
            } else if (action === 'refresh-usage') await refreshUsageDashboard();
            else if (action === 'clear-usage') await clearUsageDashboard();
            else if (action === 'inspect-latest') await openPromptInspectorModal('');
            else if (action === 'switch-acp') await switchToAcpMode();
            else if (action === 'refresh') {
                await refreshStatus({ includeQuota: true, refresh: true });
                await refreshModelsList();
                if (state.authenticated && isCurrentlyUsingAcp()) triggerStReconnect();
            } else if (action === 'reset-session') {
                await resetCurrentSession();
                state.needsSessionRefresh = false;
                state.lastTurnAt = 0;
                state.keepAlivePending = false;
                renderAllPanels({ forceConsole: true });
            } else if (action === 'save-proxy' || action === 'clear-proxy') {
                await updateProxy(action);
            } else if (action === 'login-code') await startLogin({ forceCodeFlow: true });
            else if (action === 'login-auto') await startLogin({ forceCodeFlow: false });
            else if (action === 'logout') await logoutAcp();
            else if (action === 'cancel-login') await cancelLogin();
            else if (action === 'copy-url') {
                try {
                    await navigator.clipboard.writeText(state.pendingAuthUrl);
                    notify('success', '已复制 Google 官方授权链接');
                } catch {
                    notify('warning', '复制失败，请直接点击链接打开');
                }
            } else if (action === 'submit-code') {
                await completeLogin(codeValue);
            } else if (action === 'manual-rollover') {
                await runManualRollover();
            } else if (action === 'undo-rollover') {
                if (state.rolloverBusy || !window.confirm('恢复上批隐藏的楼层及归档前的总结？之后对总结的编辑也会撤销。')) return;
                const ctx = getContextSafe();
                await applyRolloverAndResetSession({ ctx, validate: captureRollover(ctx), undo: true });
                renderAllPanels({ forceConsole: true });
                notify('success', '已撤销上次归档');
            } else if (action === 'edit-summary') {
                openSummaryEditorModal();
            } else if (action === 'keep-alive') {
                await apiRequest('/sessions/keep-alive', {
                    method: 'POST',
                    body: { conversationKey: getCurrentConversationKey(), enabled: !state.keepAlivePending }
                });
                await refreshSessionInfo();
            } else if (action === 'toggle-tail-next') {
                await toggleNextTailPending();
            } else if (action === 'prompt-save') {
                await savePromptLayers();
            } else if (action === 'prompt-copy-global') {
                try {
                    const res = await apiRequest('/prompt-layers/chat', {
                        method: 'POST',
                        body: { chatKey: getCurrentConversationKey(), mode: 'custom', copyFromGlobal: true }
                    });
                    state.promptLayers = res;
                    syncPromptDraftFromState();
                    notify('success', '已从全局配置复制为当前对话独立定制');
                    renderConsoleModal({ force: true });
                } catch (e) { notify('error', e?.message || '复制失败'); }
            } else if (action === 'prompt-reset-inherit') {
                try {
                    const res = await apiRequest('/prompt-layers/chat', {
                        method: 'POST',
                        body: { chatKey: getCurrentConversationKey(), mode: 'inherit' }
                    });
                    state.promptLayers = res;
                    syncPromptDraftFromState();
                    notify('info', '当前对话已恢复跟随全局提示词配置');
                    renderConsoleModal({ force: true });
                } catch (e) { notify('error', e?.message || '切换失败'); }
            } else if (action === 'tool-import-active') {
                importActiveStPresetToTools();
            } else if (action === 'tool-add-item') {
                if (state.promptDraft) {
                    const list = state.promptDraft.toolPrompts.items || [];
                    list.push({ id: '', name: `规则 ${list.length + 1}`, description: '', content: '', enabled: true });
                    state.promptDraft.toolPrompts.items = list;
                    state.promptLayersDirty = true;
                    renderConsoleModal({ force: true });
                }
            } else if (action === 'refresh-diagnostics') {
                await refreshDiagnostics();
            } else if (action === 'clear-diagnostics') {
                await apiRequest('/diagnostics/clear', { method: 'POST', body: {} }).catch(() => {});
                state.diagnostics = [];
                renderConsoleModal({ force: true });
            } else if (action === 'copy-diagnostics') {
                try {
                    const txt = (state.diagnostics || []).map(l => `[${formatTimeShort(l.ts)}] [${l.level}] [${l.category}] ${l.summary} ${l.meta && Object.keys(l.meta).length ? JSON.stringify(l.meta) : ''}`).join('\n');
                    await navigator.clipboard.writeText(txt || '（无诊断日志）');
                    notify('success', '已复制脱敏诊断日志');
                } catch { notify('warning', '复制失败'); }
            }
        });
    });

    container.querySelectorAll('[data-acp-inspect-turn]').forEach((btn) => {
        btn.addEventListener('click', (ev) => {
            ev.preventDefault();
            void openPromptInspectorModal(btn.getAttribute('data-acp-inspect-turn') || '');
        });
    });

    container.querySelectorAll('[data-acp-tab]').forEach((btn) => {
        btn.addEventListener('click', (ev) => {
            ev.preventDefault();
            const tab = btn.getAttribute('data-acp-tab');
            if (!['usage', 'details', 'settings', 'prompts', 'diagnostics'].includes(tab)) return;
            state.consoleTab = tab;
            writeStoredPref(CONSOLE_TAB_STORAGE_KEY, tab);
            renderConsoleModal({ force: true });
            if ((tab === 'usage' || tab === 'details') && !state.usageDashboard && !state.usageLoading) {
                void refreshUsageDashboard({ silent: true });
            } else if (tab === 'prompts' && !state.promptLayers && !state.promptLayersLoading) {
                void refreshPromptLayers({ silent: true });
            } else if (tab === 'diagnostics') {
                void refreshDiagnostics({ silent: true });
            }
        });
    });

    container.querySelectorAll('[data-acp-policy]').forEach((btn) => {
        btn.addEventListener('click', (ev) => {
            ev.preventDefault();
            const val = btn.getAttribute('data-acp-policy');
            if (!['incremental', 'auto_clean', 'stateless'].includes(val)) return;
            const s = getExtSettings();
            s.sessionPolicy = val;
            saveExtSettings();
            renderAllPanels({ forceConsole: true });
        });
    });

    const showStatusBarCheck = container.querySelector('[data-acp-check="show-statusbar"]');
    if (showStatusBarCheck) {
        showStatusBarCheck.addEventListener('change', () => {
            const s = getExtSettings();
            s.showStatusBar = Boolean(showStatusBarCheck.checked);
            saveExtSettings();
            renderAllPanels({ forceConsole: true });
        });
    }

    const ctxTokensInput = container.querySelector('[data-acp-input="rollover-ctx-tokens"]');
    if (ctxTokensInput) {
        ctxTokensInput.addEventListener('change', () => {
            const s = getExtSettings();
            const parsed = Math.round(Number(ctxTokensInput.value));
            s.rolloverContextTokens = Number.isFinite(parsed) ? Math.max(0, Math.min(1_000_000, parsed)) : 0;
            saveExtSettings();
            renderAllPanels({ forceConsole: true });
        });
    }

    // 底部状态栏模型与思考强度直切
    const sbarModel = container.querySelector('[data-acp-sbar-model]');
    if (sbarModel) {
        sbarModel.addEventListener('change', () => {
            const modelSelect = document.getElementById('model_custom_select');
            if (modelSelect) {
                modelSelect.value = sbarModel.value;
                modelSelect.dispatchEvent(new Event('change', { bubbles: true }));
                notify('info', `已切换 ACP 模型为 ${sbarModel.value}`);
            }
        });
    }
    const sbarEffort = container.querySelector('[data-acp-sbar-effort]');
    if (sbarEffort) {
        sbarEffort.addEventListener('change', () => {
            const s = getExtSettings();
            s.defaultReasoningEffort = String(sbarEffort.value || '');
            saveExtSettings();
            notify('info', s.defaultReasoningEffort ? `思考强度已设为 ${s.defaultReasoningEffort}（建议对话初期固定以保缓存）` : '思考强度已恢复默认');
        });
    }

    // 提示词编排 & 工具提示词库事件
    container.querySelectorAll('[data-acp-prompt-scope]').forEach((btn) => {
        btn.addEventListener('click', (ev) => {
            ev.preventDefault();
            const scope = btn.getAttribute('data-acp-prompt-scope');
            if (!['global', 'chat'].includes(scope) || scope === state.promptScope) return;
            if (state.promptLayersDirty && !window.confirm('当前编辑尚未保存，切换范围将丢弃未保存更改，确认切换？')) return;
            state.promptScope = scope;
            syncPromptDraftFromState();
            renderConsoleModal({ force: true });
        });
    });

    container.querySelectorAll('[data-acp-prompt-editor]').forEach((btn) => {
        btn.addEventListener('click', (ev) => {
            ev.preventDefault();
            const mode = btn.getAttribute('data-acp-prompt-editor');
            if (!['visual', 'raw'].includes(mode)) return;
            state.promptEditorMode = mode;
            renderConsoleModal({ force: true });
        });
    });

    const rawLayerArea = container.querySelector('[data-acp-layer-raw]');
    if (rawLayerArea) {
        rawLayerArea.addEventListener('input', () => {
            state.promptDraft = parseRawToProfile(rawLayerArea.value, state.promptDraft);
            state.promptLayersDirty = true;
        });
    }

    container.querySelectorAll('[data-acp-layer-field]').forEach((el) => {
        el.addEventListener('input', () => {
            if (!state.promptDraft) return;
            const field = el.getAttribute('data-acp-layer-field');
            if (field === 'agentsMd') state.promptDraft.agentsMd = el.value;
            else if (field === 'systemPrompt') state.promptDraft.systemPrompt = el.value;
            else if (field === 'tailContent') state.promptDraft.tailReminder.content = el.value;
            state.promptLayersDirty = true;
        });
    });

    container.querySelectorAll('[data-acp-tail-mode]').forEach((btn) => {
        btn.addEventListener('click', (ev) => {
            ev.preventDefault();
            if (!state.promptDraft) return;
            const m = btn.getAttribute('data-acp-tail-mode');
            if (!['off', 'every', 'interval', 'manual'].includes(m)) return;
            state.promptDraft.tailReminder.mode = m;
            state.promptLayersDirty = true;
            renderConsoleModal({ force: true });
        });
    });

    const tailIntervalEl = container.querySelector('[data-acp-tail-interval]');
    if (tailIntervalEl) {
        tailIntervalEl.addEventListener('change', () => {
            if (!state.promptDraft) return;
            state.promptDraft.tailReminder.interval = Math.max(2, Math.min(50, Math.round(Number(tailIntervalEl.value) || 5)));
            state.promptLayersDirty = true;
        });
    }

    const tailFullEl = container.querySelector('[data-acp-tail-full]');
    if (tailFullEl) {
        tailFullEl.addEventListener('change', () => {
            if (!state.promptDraft) return;
            state.promptDraft.tailReminder.includeFullPreset = Boolean(tailFullEl.checked);
            state.promptLayersDirty = true;
        });
    }

    container.querySelectorAll('[data-acp-tool-mode]').forEach((btn) => {
        btn.addEventListener('click', (ev) => {
            ev.preventDefault();
            if (!state.promptDraft) return;
            const m = btn.getAttribute('data-acp-tool-mode');
            if (!['md', 'skill_md', 'native_skill'].includes(m)) return;
            state.promptDraft.toolPrompts.mode = m;
            state.promptLayersDirty = true;
            renderConsoleModal({ force: true });
        });
    });

    container.querySelectorAll('[data-acp-tool-read]').forEach((btn) => {
        btn.addEventListener('click', (ev) => {
            ev.preventDefault();
            if (!state.promptDraft) return;
            const m = btn.getAttribute('data-acp-tool-read');
            if (!['mandatory', 'on_demand'].includes(m)) return;
            state.promptDraft.toolPrompts.readMode = m;
            state.promptLayersDirty = true;
            renderConsoleModal({ force: true });
        });
    });

    const toolUploadEl = container.querySelector('[data-acp-tool-upload]');
    if (toolUploadEl) {
        toolUploadEl.addEventListener('change', () => {
            const file = toolUploadEl.files?.[0];
            if (file) importPresetJsonFileToTools(file);
            toolUploadEl.value = '';
        });
    }

    container.querySelectorAll('[data-acp-tool-enable]').forEach((el) => {
        el.addEventListener('change', () => {
            const idx = Number(el.getAttribute('data-acp-tool-enable'));
            if (state.promptDraft?.toolPrompts?.items?.[idx]) {
                state.promptDraft.toolPrompts.items[idx].enabled = Boolean(el.checked);
                state.promptLayersDirty = true;
            }
        });
    });
    container.querySelectorAll('[data-acp-tool-name]').forEach((el) => {
        el.addEventListener('input', () => {
            const idx = Number(el.getAttribute('data-acp-tool-name'));
            if (state.promptDraft?.toolPrompts?.items?.[idx]) {
                state.promptDraft.toolPrompts.items[idx].name = el.value;
                state.promptLayersDirty = true;
            }
        });
    });
    container.querySelectorAll('[data-acp-tool-desc]').forEach((el) => {
        el.addEventListener('input', () => {
            const idx = Number(el.getAttribute('data-acp-tool-desc'));
            if (state.promptDraft?.toolPrompts?.items?.[idx]) {
                state.promptDraft.toolPrompts.items[idx].description = el.value;
                state.promptLayersDirty = true;
            }
        });
    });
    container.querySelectorAll('[data-acp-tool-content]').forEach((el) => {
        el.addEventListener('input', () => {
            const idx = Number(el.getAttribute('data-acp-tool-content'));
            if (state.promptDraft?.toolPrompts?.items?.[idx]) {
                state.promptDraft.toolPrompts.items[idx].content = el.value;
                state.promptLayersDirty = true;
            }
        });
    });
    container.querySelectorAll('[data-acp-tool-del]').forEach((btn) => {
        btn.addEventListener('click', (ev) => {
            ev.preventDefault();
            const idx = Number(btn.getAttribute('data-acp-tool-del'));
            if (state.promptDraft?.toolPrompts?.items?.[idx]) {
                state.promptDraft.toolPrompts.items.splice(idx, 1);
                state.promptLayersDirty = true;
                renderConsoleModal({ force: true });
            }
        });
    });

    container.querySelectorAll('[data-acp-period]').forEach((btn) => {
        btn.addEventListener('click', (ev) => {
            ev.preventDefault();
            const period = btn.getAttribute('data-acp-period');
            if (!['today', '7d', '30d', 'all'].includes(period)) return;
            state.usagePeriod = period;
            writeStoredPref(CONSOLE_PERIOD_STORAGE_KEY, period);
            void refreshUsageDashboard();
        });
    });

    const authSelect = container.querySelector('[data-acp-select="auth-method"]');
    if (authSelect) {
        authSelect.addEventListener('change', () => {
            state.selectedAuthMethod = authSelect.value || 'oauth-personal';
        });
    }

    const blockQuiet = container.querySelector('[data-acp-check="block-quiet"]');
    if (blockQuiet) {
        blockQuiet.addEventListener('change', () => {
            const s = getExtSettings();
            s.allowQuietTasks = !blockQuiet.checked;
            saveExtSettings();
            renderAllPanels({ forceConsole: true });
        });
    }

    const compatPrefill = container.querySelector('[data-acp-check="compat-prefill"]');
    if (compatPrefill) {
        compatPrefill.addEventListener('change', () => {
            const s = getExtSettings();
            s.compatAssistantPrefill = Boolean(compatPrefill.checked);
            saveExtSettings();
            renderAllPanels({ forceConsole: true });
        });
    }

    container.querySelectorAll('[data-acp-dedup-mode]').forEach((btn) => {
        btn.addEventListener('click', (ev) => {
            ev.preventDefault();
            const mode = btn.getAttribute('data-acp-dedup-mode');
            const val = ['off', 'balanced', 'full'].includes(mode) ? mode : 'off';
            const s = getExtSettings();
            s.trailingDedupMode = val;
            s.deduplicateTrailingNotes = val !== 'off';
            saveExtSettings();
            renderAllPanels({ forceConsole: true });
        });
    });

    const bodyToggle = container.querySelector('[data-acp-check="body-target"]');
    bodyToggle?.addEventListener('change', () => {
        getExtSettings().bodyTargetEnabled = bodyToggle.checked;
        saveExtSettings();
    });
    const bodyInput = container.querySelector('[data-acp-input="body-target"]');
    bodyInput?.addEventListener('change', () => {
        const settings = getExtSettings();
        if (bodyInput.value && bodyInput.checkValidity()) {
            settings.bodyTarget = bodyInput.valueAsNumber;
            saveExtSettings();
        } else {
            bodyInput.value = String(settings.bodyTarget);
            notify('warning', '请输入 1 至 100000 之间的整数');
        }
    });

    const trailingRefreshInput = container.querySelector('[data-acp-input="trailing-refresh-interval"]');
    if (trailingRefreshInput) {
        trailingRefreshInput.addEventListener('change', () => {
            const s = getExtSettings();
            const parsed = Math.round(Number(trailingRefreshInput.value));
            s.trailingRefreshInterval = Number.isFinite(parsed) ? Math.max(0, Math.min(50, parsed)) : 0;
            saveExtSettings();
            renderAllPanels({ forceConsole: true });
        });
    }

    const autoRolloverToggle = container.querySelector('[data-acp-check="auto-rollover"]');
    if (autoRolloverToggle) {
        autoRolloverToggle.addEventListener('change', () => {
            const s = getExtSettings();
            s.autoRolloverEnabled = Boolean(autoRolloverToggle.checked);
            saveExtSettings();
            renderAllPanels({ forceConsole: true });
        });
    }

    const intervalInput = container.querySelector('[data-acp-input="rollover-interval"]');
    if (intervalInput) {
        intervalInput.addEventListener('change', () => {
            const s = getExtSettings();
            const val = Math.max(0, Math.min(500, Math.round(Number(intervalInput.value) || 0)));
            s.rolloverFloorInterval = val;
            saveExtSettings();
            renderAllPanels({ forceConsole: true });
        });
    }

    const keepInput = container.querySelector('[data-acp-input="rollover-keep"]');
    if (keepInput) {
        keepInput.addEventListener('change', () => {
            const s = getExtSettings();
            const val = Math.max(0, Math.min(20, Math.round(Number(keepInput.value) || 0)));
            s.rolloverKeepFloors = val;
            saveExtSettings();
            renderAllPanels({ forceConsole: true });
        });
    }

    const promptInput = container.querySelector('[data-acp-input="rollover-prompt"]');
    if (promptInput) {
        promptInput.addEventListener('change', () => {
            const s = getExtSettings();
            s.rolloverSummaryPrompt = String(promptInput.value || '').trim();
            saveExtSettings();
        });
    }
};

const renderAllPanels = ({ forceConsole = false } = {}) => {
    // 1. 扩展设置面板（精简入口卡片，开关统一收口进控制台）
    const extHost = document.getElementById('st_acp_ext_container');
    if (extHost) {
        extHost.innerHTML = renderControlCardHtml('ext');
        bindCardEvents(extHost);
    }

    // 2. API 连接 → Custom 表单内联面板
    const customHost = document.getElementById('st_acp_custom_inline');
    if (customHost) {
        if (isCurrentlyUsingAcp()) {
            customHost.innerHTML = renderControlCardHtml('api');
            bindCardEvents(customHost);
        } else {
            customHost.innerHTML = `
                <div class="st-acp-quick-bar">
                    <span>想直接使用容器内置的 <b>Google Antigravity ACP</b>（免 API Key）？</span>
                    <div class="menu_button" data-acp-action="switch-acp"><i class="fa-solid fa-bolt"></i> 一键切换为 Antigravity ACP</div>
                </div>
            `;
            bindCardEvents(customHost);
        }
    }

    // 3. 聊天栏魔棒菜单快捷入口
    const wandBtn = document.getElementById('st_acp_wand_rollover');
    if (wandBtn) {
        wandBtn.style.display = isCurrentlyUsingAcp() ? '' : 'none';
    }

    // 4. 底部 ACP 状态栏胶囊
    renderStatusBar();

    // 5. 若控制台弹窗已打开，同步刷新
    if (state.consoleOpen) {
        renderConsoleModal({ force: forceConsole });
    }
};

const mountUi = () => {
    // 1. 挂载到扩展设置区
    const extSettingsRoot = document.getElementById('extensions_settings');
    if (extSettingsRoot && !document.getElementById('st_acp_drawer')) {
        const wrapper = document.createElement('div');
        wrapper.id = 'st_acp_drawer';
        wrapper.className = 'inline-drawer';
        wrapper.innerHTML = `
            <div class="inline-drawer-toggle inline-drawer-header">
                <b>Google Antigravity ACP</b>
                <div class="inline-drawer-icon fa-solid fa-circle-chevron-down down"></div>
            </div>
            <div class="inline-drawer-content">
                <div id="st_acp_ext_container"></div>
            </div>
        `;
        extSettingsRoot.appendChild(wrapper);
    }

    // 2. 挂载到 API 连接 → Custom 表单下方（仅在 Custom 表单可见时随表单自然显隐）
    const customForm = document.getElementById('custom_form');
    if (customForm && !document.getElementById('st_acp_custom_inline')) {
        const inlineBox = document.createElement('div');
        inlineBox.id = 'st_acp_custom_inline';
        customForm.appendChild(inlineBox);
    }

    // 3. 挂载到聊天输入框魔棒菜单 #extensionsMenu
    const extMenu = document.getElementById('extensionsMenu');
    if (extMenu && !document.getElementById('st_acp_wand_console')) {
        const consoleItem = document.createElement('div');
        consoleItem.id = 'st_acp_wand_console';
        consoleItem.className = 'list-group-item flex-container flexGap5 interactable';
        consoleItem.title = '打开 Google Antigravity ACP 用量、缓存、调用明细与设置控制台';
        consoleItem.innerHTML = '<i class="fa-solid fa-sliders"></i><span>打开 ACP 控制台</span>';
        consoleItem.addEventListener('click', (ev) => {
            ev.preventDefault();
            openConsoleModal();
        });
        extMenu.appendChild(consoleItem);
    }
    if (extMenu && !document.getElementById('st_acp_wand_rollover')) {
        const item = document.createElement('div');
        item.id = 'st_acp_wand_rollover';
        item.className = 'list-group-item flex-container flexGap5 interactable';
        item.title = '总结较早剧情对 AI 隐藏，并同步前情提要开启新 ACP 会话';
        item.innerHTML = '<i class="fa-solid fa-file-pen"></i><span>ACP 总结并开新会话</span>';
        item.addEventListener('click', (ev) => {
            ev.preventDefault();
            void runManualRollover();
        });
        extMenu.appendChild(item);
    }

    // 3.5 挂载底部 ACP 状态栏胶囊（位于 #form_sheld 上方）
    const formSheld = document.getElementById('form_sheld');
    if (formSheld && !document.getElementById('st_acp_status_bar')) {
        const barHost = document.createElement('div');
        barHost.id = 'st_acp_status_bar';
        barHost.className = 'st-acp-sbar-host';
        formSheld.parentNode?.insertBefore(barHost, formSheld);
    }

    // 4. ESC 优先关闭顶层弹窗，再关闭控制台弹窗
    if (!document.body.dataset.stAcpEscBound) {
        document.body.dataset.stAcpEscBound = '1';
        document.addEventListener('keydown', (ev) => {
            if (ev.key !== 'Escape') return;
            if (document.getElementById('st_acp_inspector_modal')) {
                closeInspectorModal();
            } else if (document.getElementById('st_acp_rollover_modal')) {
                closeRolloverModal();
            } else if (state.consoleOpen) {
                closeConsoleModal();
            }
        });
    }

    // 监听 Custom URL 与 API 源切换以动态更新 ACP 状态
    const onApiSourceChange = () => {
        renderAllPanels();
        if (isCurrentlyUsingAcp() && state.status === 'unknown') {
            refreshStatus({ includeQuota: false, refresh: false, silent: true });
        }
    };
    const urlInput = document.getElementById('custom_api_url_text');
    if (urlInput && !urlInput.dataset.stAcpBound) {
        urlInput.dataset.stAcpBound = '1';
        urlInput.addEventListener('input', onApiSourceChange);
        urlInput.addEventListener('change', onApiSourceChange);
    }
    ['main_api', 'chat_completion_source'].forEach((id) => {
        const el = document.getElementById(id);
        if (el && !el.dataset.stAcpBound) {
            el.dataset.stAcpBound = '1';
            el.addEventListener('change', onApiSourceChange);
        }
    });

    // 监听 SillyTavern 生命周期与连接配置文件切换事件，确保 UI 始终同步。
    const ctx = getContextSafe();
    if (ctx?.eventSource && ctx?.eventTypes) {
        const { eventSource, eventTypes } = ctx;
        const syncAfterEvent = () => {
            renderAllPanels();
            if (isCurrentlyUsingAcp() && state.status === 'unknown') {
                refreshStatus({ includeQuota: false, refresh: false, silent: true });
            }
        };
        if (eventTypes.APP_READY) eventSource.on(eventTypes.APP_READY, syncAfterEvent);
        if (eventTypes.CONNECTION_PROFILE_LOADED) eventSource.on(eventTypes.CONNECTION_PROFILE_LOADED, syncAfterEvent);
        if (eventTypes.CHAT_CHANGED) {
            eventSource.on(eventTypes.CHAT_CHANGED, () => {
                state.lastSessionId = '';
                state.lastSessionReused = false;
                state.lastTurnAt = 0;
                state.keepAlivePending = false;
                state.needsSessionRefresh = false;
                state.lastUsage = null;
                state.lastContextUsage = null;
                state.lastChunkCount = 0;
                state.promptLayersDirty = false;
                renderAllPanels();
                if (isCurrentlyUsingAcp()) {
                    void refreshSessionInfo();
                    void refreshPromptLayers({ silent: true });
                }
            });
        }
        if (eventTypes.GENERATION_STARTED) {
            eventSource.on(eventTypes.GENERATION_STARTED, (type, _opts, dryRun) => maybeAutoRolloverBeforeGeneration(type, dryRun));
        }
        if (eventTypes.MESSAGE_RECEIVED || eventTypes.MESSAGE_SENT) {
            const refreshCount = () => {
                renderAllPanels();
                if (state.keepAlivePending && isCurrentlyUsingAcp()) void refreshSessionInfo();
            };
            if (eventTypes.MESSAGE_RECEIVED) eventSource.on(eventTypes.MESSAGE_RECEIVED, refreshCount);
            if (eventTypes.MESSAGE_SENT) eventSource.on(eventTypes.MESSAGE_SENT, refreshCount);
        }
    }

    renderAllPanels();
    // 仅当当前已选中 Antigravity ACP 时，启动时做一次轻量状态探测与编排加载
    if (isCurrentlyUsingAcp()) {
        void refreshStatus({ includeQuota: false, refresh: false, silent: true });
        void refreshModelsList();
        void refreshSessionInfo();
        void refreshPromptLayers({ silent: true });
    }
    // 每 30 秒轻量刷新底部状态栏的「距上轮耗时」
    if (!window.__ST_ACP_ELAPSED_TIMER__) {
        window.__ST_ACP_ELAPSED_TIMER__ = setInterval(() => {
            if (state.lastTurnAt && isCurrentlyUsingAcp()) renderStatusBar();
        }, 30_000);
    }
};

if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', () => setTimeout(mountUi, 200));
} else {
    setTimeout(mountUi, 200);
}
