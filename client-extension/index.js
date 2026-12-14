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
const DEFAULT_SETTINGS = Object.freeze({
    allowQuietTasks: false,
    defaultReasoningEffort: '',
    deduplicateTrailingNotes: false,
    trailingDedupMode: 'off',
    trailingRefreshInterval: 5,
    autoRolloverEnabled: false,
    rolloverFloorInterval: 30,
    rolloverKeepFloors: 4,
    rolloverSummaryPrompt: ''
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
    consoleTab: readStoredPref(CONSOLE_TAB_STORAGE_KEY, ['usage', 'details', 'settings'], 'usage'),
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
    modelsCount: 0,
    activeSessions: 0,
    quota: null,
    quotaCachedAt: 0,
    error: '',
    lastSessionId: '',
    lastSessionReused: false,
    lastUsage: null,
    lastContextUsage: null,
    lastChunkCount: 0,
    pendingAuthUrl: '',
    pendingLoginSessionId: '',
    pendingAuthMessage: ''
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
    if (typeof target.defaultReasoningEffort !== 'string') target.defaultReasoningEffort = '';
    if (typeof target.deduplicateTrailingNotes !== 'boolean') target.deduplicateTrailingNotes = false;
    if (!['off', 'balanced', 'full'].includes(String(target.trailingDedupMode || ''))) {
        target.trailingDedupMode = target.deduplicateTrailingNotes ? 'full' : 'off';
    }
    if (!Number.isFinite(Number(target.trailingRefreshInterval)) || Number(target.trailingRefreshInterval) < 0) {
        target.trailingRefreshInterval = DEFAULT_SETTINGS.trailingRefreshInterval;
    } else {
        target.trailingRefreshInterval = Math.max(0, Math.min(50, Math.round(Number(target.trailingRefreshInterval))));
    }
    if (typeof target.autoRolloverEnabled !== 'boolean') target.autoRolloverEnabled = false;
    if (!Number.isFinite(Number(target.rolloverFloorInterval)) || Number(target.rolloverFloorInterval) < 4) {
        target.rolloverFloorInterval = DEFAULT_SETTINGS.rolloverFloorInterval;
    } else {
        target.rolloverFloorInterval = Math.max(4, Math.min(500, Math.round(Number(target.rolloverFloorInterval))));
    }
    if (!Number.isFinite(Number(target.rolloverKeepFloors)) || Number(target.rolloverKeepFloors) < 0) {
        target.rolloverKeepFloors = DEFAULT_SETTINGS.rolloverKeepFloors;
    } else {
        target.rolloverKeepFloors = Math.max(0, Math.min(20, Math.round(Number(target.rolloverKeepFloors))));
    }
    if (typeof target.rolloverSummaryPrompt !== 'string') target.rolloverSummaryPrompt = '';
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
    await ctx.saveMetadata?.();
    await ctx.saveChat?.();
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
        onSessionEvent: (info) => {
            state.lastSessionId = String(info?.sessionId || '');
            state.lastSessionReused = Boolean(info?.reused);
            state.lastChunkCount = Number(info?.chunked?.chunkCount) || 0;
            renderAllPanels();
        },
        onUsageEvent: (usage) => {
            const promptTokens = Number(usage?.prompt_tokens || 0);
            const cachedTokens = Number(usage?.prompt_tokens_details?.cached_tokens || 0);
            if (promptTokens > 0) {
                state.lastUsage = {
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

const clearPendingLogin = () => {
    state.pendingAuthUrl = '';
    state.pendingLoginSessionId = '';
    state.pendingAuthMessage = '';
};

const applyStatusPayload = (payload) => {
    if (!payload || typeof payload !== 'object') return;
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
        const payload = await apiRequest(`/status${query}`);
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
    const status = await refreshStatus({ includeQuota: true, refresh: false, silent: true });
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
    renderAllPanels();
    try {
        const result = await apiRequest('/auth/login', {
            method: 'POST',
            body: {
                methodId: state.selectedAuthMethod || 'oauth-personal',
                forceCodeFlow: Boolean(forceCodeFlow)
            }
        });
        if (result?.status) applyStatusPayload(result.status);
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
        if (result?.status) applyStatusPayload(result.status);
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
        state.authenticated = false;
        state.status = 'unauthenticated';
        state.tierName = '';
        state.quota = null;
        state.modelsCount = 0;
        state.activeSessions = 0;
        state.lastSessionId = '';
        state.lastSessionReused = false;
        state.lastUsage = null;
        state.lastContextUsage = null;
        state.lastChunkCount = 0;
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

const applyRolloverAndResetSession = async ({ summarizeIndices = [], newSummary = '', ctx }) => {
    const cleanSummary = String(newSummary || '').trim();
    const prev = getChatRolloverState();
    let hiddenNow = 0;

    if (Array.isArray(ctx?.chat)) {
        for (const idx of summarizeIndices) {
            const msg = ctx.chat[idx];
            if (!msg || msg.is_system) continue;
            msg.is_system = true;
            hiddenNow += 1;
            document.querySelectorAll(`.mes[mesid="${idx}"]`).forEach((el) => {
                el.setAttribute('is_system', 'true');
            });
        }
    }

    await saveChatRolloverState({
        summary: cleanSummary,
        summarizedFloors: prev.summarizedFloors + hiddenNow
    });

    await apiRequest('/sessions/reset', {
        method: 'POST',
        body: { conversationKey: getCurrentConversationKey() }
    }).catch(() => {});

    state.lastSessionId = '';
    state.lastSessionReused = false;
    state.lastUsage = null;
    state.lastContextUsage = null;
    state.lastChunkCount = 0;
    return { hiddenNow };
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
    if (!plan.shouldRollover) {
        notify('warning', `当前仅 ${plan.visibleCount} 条可见楼层，尚无早于「保留最近 ${settings.rolloverKeepFloors} 楼」的内容可归档；可先调小保留楼数后再试。`);
        return;
    }

    state.rolloverBusy = true;
    renderAllPanels();
    notify('info', `正在通过 ACP 总结前 ${plan.summarizeIndices.length} 楼剧情（完成后供你确认编辑）...`);
    try {
        const draftSummary = await generateRolloverSummaryText(plan, ctx);
        openRolloverModal({
            title: '📝 手动总结并开启新 ACP 会话',
            hint: `确认后将把前 ${plan.summarizeIndices.length} 条对话标记为对 AI 隐藏（你仍可在当前聊天窗口上滑查看），保留最近 ${plan.retainedIndices.length} 条原文衔接，并清空重置 ACP 会话。`,
            initialSummary: draftSummary,
            confirmLabel: '确认写入并开启新会话',
            onConfirm: async (finalSummary) => {
                const { hiddenNow } = await applyRolloverAndResetSession({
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
    const rollover = getChatRolloverState();
    openRolloverModal({
        title: '📄 查看 / 编辑当前对话前情总结',
        hint: `当前已累计归档 ${rollover.summarizedFloors} 楼。保存后会自动重置 ACP 会话，使下一次回复立即采用更新后的前情提要。`,
        initialSummary: rollover.summary,
        confirmLabel: '保存并重置 ACP 会话',
        allowClear: Boolean(rollover.summary),
        onConfirm: async (finalSummary) => {
            await applyRolloverAndResetSession({
                summarizeIndices: [],
                newSummary: finalSummary,
                ctx
            });
            notify('success', '已更新前情总结并重置 ACP 会话');
        },
        onClear: async () => {
            await applyRolloverAndResetSession({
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
        excludeLastUserMessage: true,
        includeManual: false
    });
    if (!plan.shouldRollover) return;

    state.rolloverBusy = true;
    renderAllPanels();
    notify('info', `当前未归档楼层已达 ${plan.priorVisibleCount} 楼，正在静默总结前 ${plan.summarizeIndices.length} 楼并无缝开启新会话...`);
    try {
        const newSummary = await generateRolloverSummaryText(plan, ctx);
        const { hiddenNow } = await applyRolloverAndResetSession({
            summarizeIndices: plan.summarizeIndices,
            newSummary,
            ctx
        });
        notify('success', `已自动总结归档 ${hiddenNow} 楼（保留最近 ${plan.retainedIndices.length} 楼原文衔接），无缝切换至新 ACP 会话！`);
    } catch (error) {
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
        const res = await apiRequest(`/usage?period=${encodeURIComponent(state.usagePeriod)}&limit=60`);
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
                        const pct = Math.max(0, Math.min(100, Math.round((Number(b.remainingFraction) || 0) * 100)));
                        const barCls = pct <= 15 ? 'is-low' : (pct <= 40 ? 'is-mid' : '');
                        return `
                            <div class="st-acp-quota-item">
                                <div class="st-acp-quota-row">
                                    <span>${escapeHtml(b.window === 'weekly' ? '每周剩余' : (b.window === '5h' ? '5 小时剩余' : b.name))}</span>
                                    <span class="st-acp-quota-pct">${pct}%</span>
                                </div>
                                <div class="st-acp-progress-track"><div class="st-acp-progress-fill ${barCls}" style="width:${pct}%"></div></div>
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

const renderConsoleUsageTabHtml = () => {
    const dash = state.usageDashboard;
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
                <span class="st-acp-muted-tag">${state.quotaCachedAt ? `更新于 ${formatTimeShort(state.quotaCachedAt)}` : '按需查询（60 秒缓存）'}</span>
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
                            <th>耗时</th>
                            <th>状态</th>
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
                                <td><span class="st-acp-mini-badge mode-${escapeHtml(r.sessionMode)}">${escapeHtml(modeLabel(r))}</span></td>
                                <td class="st-acp-mono">${escapeHtml(formatCompactTokens(r.inputTokens))} / <b class="st-acp-pct-cell">${escapeHtml(formatCompactTokens(r.cachedTokens))}</b> / ${escapeHtml(formatCompactTokens(r.outputTokens))}</td>
                                <td class="st-acp-pct-cell" title="${r.cacheEstimated ? 'ACP 未返回缓存字段，已按会话前缀本地估算' : 'ACP 原生返回'}">${r.cacheEstimated ? '~' : ''}${r.cacheHitRatePct}%</td>
                                <td class="st-acp-mono">${escapeHtml(formatDurationMs(r.durationMs))}</td>
                                <td>${statusBadge(r)}</td>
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
                    <div class="menu_button" data-acp-action="reset-session"><i class="fa-solid fa-broom"></i> 重置当前会话</div>
                </div>
            </div>
            ${state.error ? `<div class="st-acp-error-box">${escapeHtml(state.error)}</div>` : ''}
            <div class="st-acp-actions">
                <select class="text_pole" data-acp-select="auth-method">${authOptionsHtml}</select>
                <div class="menu_button" data-acp-action="login-code"><i class="fa-solid fa-key"></i> ${state.authenticated ? '重新授权' : '授权码登录'}</div>
                <div class="menu_button" data-acp-action="login-auto">${state.authenticated ? '验证授权' : '直接登录'}</div>
                ${state.authenticated ? `<div class="menu_button" data-acp-action="logout"><i class="fa-solid fa-right-from-bracket"></i> 退出</div>` : ''}
            </div>
            ${renderLoginBoxHtml()}
        </div>

        <label class="st-acp-toggle-row" title="开启后将拦截 AutoSummarizer 等后台 quiet 请求，仅允许主对话走 ACP">
            <span class="st-acp-toggle-label"><b>仅主对话走 ACP</b><span class="st-acp-muted-tag">拦截自动总结等后台 quiet 任务，避免风控</span></span>
            <span class="st-acp-switch-wrap">
                <input type="checkbox" class="st-acp-switch-input" data-acp-check="block-quiet" ${settings.allowQuietTasks ? '' : 'checked'}>
                <span class="st-acp-switch"></span>
            </span>
        </label>

        <div class="st-acp-rollover-box">
            <div class="st-acp-rollover-head">
                <b>尾注去重</b>
                <span class="st-acp-rollover-stat">${dedupStatusText}</span>
            </div>
            <div class="st-acp-seg">
                <button type="button" class="st-acp-seg-btn ${settings.trailingDedupMode === 'off' ? 'is-active' : ''}" data-acp-dedup-mode="off" title="每轮全发静态尾注，最稳过审">关闭</button>
                <button type="button" class="st-acp-seg-btn ${settings.trailingDedupMode === 'balanced' ? 'is-active' : ''}" data-acp-dedup-mode="balanced" title="跳过长规则，保留短格式与破限锚点">均衡 · 推荐</button>
                <button type="button" class="st-acp-seg-btn ${settings.trailingDedupMode === 'full' ? 'is-active' : ''}" data-acp-dedup-mode="full" title="仅发动态项，最高缓存命中率">极限</button>
            </div>
            ${settings.trailingDedupMode !== 'off' ? `
                <div class="st-acp-inline-input">
                    <span title="0 表示本会话不定期重申">每几轮重申完整尾注（0=不重申）</span>
                    <input type="number" min="0" max="50" step="1" class="text_pole" data-acp-input="trailing-refresh-interval" value="${escapeHtml(settings.trailingRefreshInterval)}">
                </div>
            ` : ''}
        </div>

        <div class="st-acp-rollover-box">
            <div class="st-acp-rollover-head">
                <b>长会话总结</b>
                <span class="st-acp-rollover-stat">${escapeHtml(rolloverSummaryStatus)}</span>
            </div>
            <div class="st-acp-rollover-top">
                <div class="st-acp-actions" style="margin:0;">
                    <div class="menu_button ${state.rolloverBusy ? 'disabled' : ''}" data-acp-action="manual-rollover">
                        <i class="fa-solid fa-file-pen"></i> ${state.rolloverBusy ? '总结中...' : '立即总结'}
                    </div>
                    <div class="menu_button" data-acp-action="edit-summary">
                        <i class="fa-solid fa-scroll"></i> 前情总结
                    </div>
                </div>
                <label class="st-acp-switch-wrap is-inline" title="满设定楼层后自动静默总结并开启新 ACP 会话（界面仍保留完整聊天记录）">
                    <span><b>自动总结</b></span>
                    <input type="checkbox" class="st-acp-switch-input" data-acp-check="auto-rollover" ${settings.autoRolloverEnabled ? 'checked' : ''}>
                    <span class="st-acp-switch"></span>
                </label>
            </div>
            <div class="st-acp-rollover-inputs" style="${settings.autoRolloverEnabled ? '' : 'grid-template-columns:1fr;'}">
                ${settings.autoRolloverEnabled ? `<label>触发楼数<input type="number" min="4" max="500" step="1" class="text_pole" data-acp-input="rollover-interval" value="${escapeHtml(settings.rolloverFloorInterval)}"></label>` : ''}
                <label>保留最近（楼）<input type="number" min="0" max="20" step="1" class="text_pole" data-acp-input="rollover-keep" value="${escapeHtml(settings.rolloverKeepFloors)}"></label>
            </div>
            <details class="st-acp-rollover-details">
                <summary>自定义总结提示词</summary>
                <textarea class="text_pole st-acp-prompt-textarea" data-acp-input="rollover-prompt" placeholder="${escapeHtml(DEFAULT_ROLLOVER_SUMMARY_PROMPT)}">${escapeHtml(settings.rolloverSummaryPrompt)}</textarea>
            </details>
        </div>
    `;
};

const closeConsoleModal = () => {
    state.consoleOpen = false;
    document.getElementById('st_acp_console_modal')?.remove();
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
        { id: 'usage', icon: 'fa-chart-pie', label: '用量与缓存' },
        { id: 'details', icon: 'fa-list-ul', label: '调用明细' },
        { id: 'settings', icon: 'fa-sliders', label: '设置与开关' }
    ];
    const bodyHtml = state.consoleTab === 'details'
        ? renderConsoleDetailsTabHtml()
        : (state.consoleTab === 'settings' ? renderConsoleSettingsTabHtml() : renderConsoleUsageTabHtml());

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
    if (tab && ['usage', 'details', 'settings'].includes(tab)) {
        state.consoleTab = tab;
        writeStoredPref(CONSOLE_TAB_STORAGE_KEY, tab);
    }
    state.consoleOpen = true;
    renderConsoleModal({ force: true });
    void refreshUsageDashboard({ silent: true });
    if (state.status === 'unknown' || state.quota === null) {
        void refreshStatus({ includeQuota: true, refresh: false, silent: true });
    }
};

const bindCardEvents = (container) => {
    if (!container) return;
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
            else if (action === 'close-console') closeConsoleModal();
            else if (action === 'refresh-usage') await refreshUsageDashboard();
            else if (action === 'clear-usage') await clearUsageDashboard();
            else if (action === 'switch-acp') await switchToAcpMode();
            else if (action === 'refresh') {
                await refreshStatus({ includeQuota: true, refresh: true });
                if (state.authenticated && isCurrentlyUsingAcp()) triggerStReconnect();
            } else if (action === 'reset-session') await resetCurrentSession();
            else if (action === 'login-code') await startLogin({ forceCodeFlow: true });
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
            } else if (action === 'edit-summary') {
                openSummaryEditorModal();
            }
        });
    });

    container.querySelectorAll('[data-acp-tab]').forEach((btn) => {
        btn.addEventListener('click', (ev) => {
            ev.preventDefault();
            const tab = btn.getAttribute('data-acp-tab');
            if (!['usage', 'details', 'settings'].includes(tab)) return;
            state.consoleTab = tab;
            writeStoredPref(CONSOLE_TAB_STORAGE_KEY, tab);
            renderConsoleModal({ force: true });
            if ((tab === 'usage' || tab === 'details') && !state.usageDashboard && !state.usageLoading) {
                void refreshUsageDashboard({ silent: true });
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
            const val = Math.max(4, Math.min(500, Math.round(Number(intervalInput.value) || DEFAULT_SETTINGS.rolloverFloorInterval)));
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

    // 4. 若控制台弹窗已打开，同步刷新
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

    // 4. ESC 优先关闭顶层前情总结弹窗，再关闭控制台弹窗
    if (!document.body.dataset.stAcpEscBound) {
        document.body.dataset.stAcpEscBound = '1';
        document.addEventListener('keydown', (ev) => {
            if (ev.key !== 'Escape') return;
            if (document.getElementById('st_acp_rollover_modal')) {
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
                state.lastUsage = null;
                state.lastContextUsage = null;
                state.lastChunkCount = 0;
                renderAllPanels();
            });
        }
        if (eventTypes.GENERATION_STARTED) {
            eventSource.on(eventTypes.GENERATION_STARTED, (type, _opts, dryRun) => maybeAutoRolloverBeforeGeneration(type, dryRun));
        }
        if (eventTypes.MESSAGE_RECEIVED || eventTypes.MESSAGE_SENT) {
            const refreshCount = () => renderAllPanels();
            if (eventTypes.MESSAGE_RECEIVED) eventSource.on(eventTypes.MESSAGE_RECEIVED, refreshCount);
            if (eventTypes.MESSAGE_SENT) eventSource.on(eventTypes.MESSAGE_SENT, refreshCount);
        }
    }

    renderAllPanels();
    // 仅当当前已选中 Antigravity ACP 时，启动时做一次不含额度的轻量状态探测
    if (isCurrentlyUsingAcp()) {
        refreshStatus({ includeQuota: false, refresh: false, silent: true });
    }
};

if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', () => setTimeout(mountUi, 200));
} else {
    setTimeout(mountUi, 200);
}
