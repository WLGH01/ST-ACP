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

const state = {
    loading: false,
    authBusy: false,
    rolloverBusy: false,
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
                    hitRatePct: Math.round((cachedTokens / promptTokens) * 1000) / 10
                };
                renderAllPanels();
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
        renderAllPanels();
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
        renderAllPanels();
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
        renderAllPanels();
    }
};

const cancelLogin = async () => {
    clearPendingLogin();
    renderAllPanels();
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
        renderAllPanels();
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
        notify('success', '已重置当前对话的 ACP 会话，下一轮将同步完整上下文');
        renderAllPanels();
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
    overlay.className = 'st-acp-modal-backdrop';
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
    const urlInput = document.getElementById('custom_api_url_text');
    return Boolean(urlInput && isAcpSentinelUrl(urlInput.value));
};

const escapeHtml = (str) => String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');

const renderControlCardHtml = (scope) => {
    const settings = getExtSettings();
    const badgeClass = state.authenticated ? 'ready' : (state.status === 'unauthenticated' ? 'warn' : (state.status === 'error' || state.status === 'binary_missing' ? 'error' : 'warn'));
    const badgeText = state.authenticated
        ? `已就绪 · ${state.modelsCount} 模型`
        : (state.status === 'unauthenticated'
            ? '未登录'
            : (state.status === 'binary_missing'
                ? '未安装 agy'
                : (state.loading ? '检测中...' : '待检测')));

    const authOptionsHtml = state.authMethods.length
        ? state.authMethods.map(m => `<option value="${escapeHtml(m.id)}" ${m.id === state.selectedAuthMethod ? 'selected' : ''}>${escapeHtml(getAuthMethodLabel(m))}</option>`).join('')
        : '<option value="oauth-personal">使用 Google 个人账号登录</option>';

    const quotaHtml = (Array.isArray(state.quota) && state.quota.length)
        ? `
            <div class="st-acp-quota-grid">
                ${state.quota.map(group => `
                    <div class="st-acp-quota-card">
                        <div class="st-acp-quota-title">${escapeHtml(group.name)}</div>
                        ${(group.buckets || []).map(b => `
                            <div class="st-acp-quota-row">
                                <span>${escapeHtml(b.window === 'weekly' ? '每周剩余' : (b.window === '5h' ? '5 小时剩余' : b.name))}</span>
                                <span class="st-acp-quota-pct">${Math.round((Number(b.remainingFraction) || 0) * 100)}%</span>
                            </div>
                        `).join('')}
                    </div>
                `).join('')}
            </div>
        `
        : '';

    const loginBoxHtml = state.pendingAuthUrl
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
        : '';

    const formatCompactTokens = (n) => (n >= 1000 ? `${(n / 1000).toFixed(1).replace(/\.0$/, '')}k` : String(n));
    const metaParts = [];
    if (state.runtimeName) metaParts.push(`<code>${escapeHtml(state.runtimeName)} ${escapeHtml(state.runtimeVersion)}</code>`);
    if (state.lastSessionId) metaParts.push(`会话 <code>${escapeHtml(state.lastSessionId.slice(0, 10))}</code> · ${state.lastSessionReused ? '已复用' : '新会话'}`);
    if (state.lastUsage) metaParts.push(`命中率 <b>${escapeHtml(state.lastUsage.hitRatePct)}%</b>`);
    if (state.lastContextUsage?.size > 0) metaParts.push(`上下文 ${escapeHtml(formatCompactTokens(state.lastContextUsage.used))}/${escapeHtml(formatCompactTokens(state.lastContextUsage.size))}`);
    if (state.lastChunkCount > 1) metaParts.push(`分片 ${escapeHtml(state.lastChunkCount)} 段`);

    const ctx = getContextSafe();
    const visibleFloors = Array.isArray(ctx?.chat) ? ctx.chat.filter(m => m && !m.is_system).length : 0;
    const rollover = getChatRolloverState();
    const rolloverSummaryStatus = rollover.summary
        ? `已归档 ${rollover.summarizedFloors} · 待归档 ${visibleFloors} 楼`
        : `待归档 ${visibleFloors} 楼`;
    const dedupStatusText = state.lastUsage
        ? `命中率 ${escapeHtml(state.lastUsage.hitRatePct)}%`
        : (settings.trailingDedupMode === 'off' ? '未开启' : (settings.trailingDedupMode === 'balanced' ? '均衡保活' : '极限缓存'));

    return `
        <div class="st-acp-card" data-acp-scope="${escapeHtml(scope)}">
            <div class="st-acp-header">
                <div class="st-acp-title-row">
                    <b>Google Antigravity ACP</b>
                    <span class="st-acp-badge ${badgeClass}">${escapeHtml(badgeText)}</span>
                    ${state.tierName ? `<span class="st-acp-badge tier">${escapeHtml(state.tierName)}</span>` : ''}
                </div>
                <div class="st-acp-actions" style="margin:0;">
                    ${scope === 'ext' ? `<div class="menu_button" data-acp-action="switch-acp" title="切换到 Chat Completion → Custom 并填入 ACP 接入点"><i class="fa-solid fa-bolt"></i> 一键启用</div>` : ''}
                    <div class="menu_button" data-acp-action="refresh" title="刷新连接状态与剩余额度（额度缓存 60 秒）"><i class="fa-solid fa-rotate"></i> 刷新额度</div>
                    <div class="menu_button" data-acp-action="reset-session" title="清空当前对话缓存的 ACP 会话"><i class="fa-solid fa-broom"></i> 重置会话</div>
                </div>
            </div>
            ${metaParts.length ? `<div class="st-acp-meta">${metaParts.join(' · ')}</div>` : ''}
            ${state.error ? `<div class="st-acp-error-box">${escapeHtml(state.error)}</div>` : ''}
            ${quotaHtml}
            <div class="st-acp-actions">
                <select class="text_pole" data-acp-select="auth-method">${authOptionsHtml}</select>
                <div class="menu_button" data-acp-action="login-code"><i class="fa-solid fa-key"></i> ${state.authenticated ? '重新授权' : '授权码登录'}</div>
                <div class="menu_button" data-acp-action="login-auto">${state.authenticated ? '验证授权' : '直接登录'}</div>
                ${state.authenticated ? `<div class="menu_button" data-acp-action="logout"><i class="fa-solid fa-right-from-bracket"></i> 退出</div>` : ''}
            </div>
            ${loginBoxHtml}
            <label class="st-acp-toggle-row" title="开启后将拦截 AutoSummarizer 等后台 quiet 请求，仅允许主对话走 ACP">
                <span class="st-acp-toggle-label"><b>仅主对话走 ACP</b><span class="st-acp-muted-tag">拦截后台任务</span></span>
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
        </div>
    `;
};

const bindCardEvents = (container) => {
    if (!container) return;
    container.querySelectorAll('[data-acp-action]').forEach((el) => {
        el.addEventListener('click', async (ev) => {
            ev.preventDefault();
            const action = el.getAttribute('data-acp-action');
            if (action === 'switch-acp') await switchToAcpMode();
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
                const input = container.querySelector('[data-acp-input="code"]');
                await completeLogin(input?.value || '');
            } else if (action === 'manual-rollover') {
                await runManualRollover();
            } else if (action === 'edit-summary') {
                openSummaryEditorModal();
            }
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
            renderAllPanels();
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
            renderAllPanels();
        });
    });

    const trailingRefreshInput = container.querySelector('[data-acp-input="trailing-refresh-interval"]');
    if (trailingRefreshInput) {
        trailingRefreshInput.addEventListener('change', () => {
            const s = getExtSettings();
            const parsed = Math.round(Number(trailingRefreshInput.value));
            s.trailingRefreshInterval = Number.isFinite(parsed) ? Math.max(0, Math.min(50, parsed)) : 0;
            saveExtSettings();
            renderAllPanels();
        });
    }

    const autoRolloverToggle = container.querySelector('[data-acp-check="auto-rollover"]');
    if (autoRolloverToggle) {
        autoRolloverToggle.addEventListener('change', () => {
            const s = getExtSettings();
            s.autoRolloverEnabled = Boolean(autoRolloverToggle.checked);
            saveExtSettings();
            renderAllPanels();
        });
    }

    const intervalInput = container.querySelector('[data-acp-input="rollover-interval"]');
    if (intervalInput) {
        intervalInput.addEventListener('change', () => {
            const s = getExtSettings();
            const val = Math.max(4, Math.min(500, Math.round(Number(intervalInput.value) || DEFAULT_SETTINGS.rolloverFloorInterval)));
            s.rolloverFloorInterval = val;
            saveExtSettings();
            renderAllPanels();
        });
    }

    const keepInput = container.querySelector('[data-acp-input="rollover-keep"]');
    if (keepInput) {
        keepInput.addEventListener('change', () => {
            const s = getExtSettings();
            const val = Math.max(0, Math.min(20, Math.round(Number(keepInput.value) || 0)));
            s.rolloverKeepFloors = val;
            saveExtSettings();
            renderAllPanels();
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

const renderAllPanels = () => {
    // 1. 扩展设置面板（始终可用）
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

    // 3. 聊天栏魔棒菜单快捷入口（仅在启用 ACP 时显示）
    const wandBtn = document.getElementById('st_acp_wand_rollover');
    if (wandBtn) {
        wandBtn.style.display = isCurrentlyUsingAcp() ? '' : 'none';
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

    // 3. 挂载到聊天输入框魔棒菜单 #extensionsMenu，方便不展开设置栏直接手动总结
    const extMenu = document.getElementById('extensionsMenu');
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

    // 监听 Custom URL 变化以动态展开/收起内联 ACP 控制条
    const urlInput = document.getElementById('custom_api_url_text');
    if (urlInput && !urlInput.dataset.stAcpBound) {
        urlInput.dataset.stAcpBound = '1';
        const onUrlChange = () => {
            renderAllPanels();
            if (isCurrentlyUsingAcp() && state.status === 'unknown') {
                refreshStatus({ includeQuota: false, refresh: false, silent: true });
            }
        };
        urlInput.addEventListener('input', onUrlChange);
        urlInput.addEventListener('change', onUrlChange);
    }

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
