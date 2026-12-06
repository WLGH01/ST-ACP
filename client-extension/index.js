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
    createStAcpFetchInterceptor,
    getAuthMethodLabel,
    isAcpSentinelUrl,
    translateAcpError
} from './acp-bridge-core.js';

const MODULE_KEY = 'antigravity_acp';
const DEFAULT_SETTINGS = Object.freeze({
    allowQuietTasks: false,
    defaultReasoningEffort: ''
});

const state = {
    loading: false,
    authBusy: false,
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
    return target;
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
        onSessionEvent: (info) => {
            state.lastSessionId = String(info?.sessionId || '');
            state.lastSessionReused = Boolean(info?.reused);
            renderAllPanels();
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
            <div class="st-acp-quota-note">额度通过官方 CLI <code>agy usage --json</code> 获取（非 ACP 协议字段，服务端缓存 60 秒，点击「刷新状态与额度」强制更新）。</div>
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

    const sessionLine = state.lastSessionId
        ? ` · 当前对话会话：<code>${escapeHtml(state.lastSessionId.slice(0, 12))}</code>（${state.lastSessionReused ? '已复用缓存' : '新会话'}）`
        : '';

    return `
        <div class="st-acp-card" data-acp-scope="${escapeHtml(scope)}">
            <div class="st-acp-header">
                <div class="st-acp-title-row">
                    <b>Google Antigravity ACP（原生直连）</b>
                    <span class="st-acp-badge ${badgeClass}">${escapeHtml(badgeText)}</span>
                    ${state.tierName ? `<span class="st-acp-badge tier">${escapeHtml(state.tierName)}</span>` : ''}
                </div>
                <div class="st-acp-actions" style="margin:0;">
                    ${scope === 'ext' ? `<div class="menu_button" data-acp-action="switch-acp" title="自动切换到 Chat Completion → Custom 并填入 ACP 接入点"><i class="fa-solid fa-bolt"></i> 一键启用 ACP</div>` : ''}
                    <div class="menu_button" data-acp-action="refresh"><i class="fa-solid fa-rotate"></i> 刷新状态与额度</div>
                    <div class="menu_button" data-acp-action="reset-session" title="清空当前对话缓存的 ACP 会话"><i class="fa-solid fa-broom"></i> 重置会话</div>
                </div>
            </div>
            <div class="st-acp-meta">
                容器内直跑未修改官方 <code>agy acp --stdio</code>，零 OpenAI 代理、不提取 OAuth Token、完全兼容酒馆预设 / 世界书 / 正则 / 思考折叠 / 连接配置文件。
                ${state.runtimeName ? `<br>Runtime: <code>${escapeHtml(state.runtimeName)} ${escapeHtml(state.runtimeVersion)}</code>` : ''}${sessionLine}
            </div>
            ${state.error ? `<div class="st-acp-error-box">${escapeHtml(state.error)}</div>` : ''}
            ${quotaHtml}
            <div class="st-acp-actions">
                <select class="text_pole" data-acp-select="auth-method">${authOptionsHtml}</select>
                <div class="menu_button" data-acp-action="login-code"><i class="fa-solid fa-key"></i> ${state.authenticated ? '重新授权（授权码）' : '授权码方式登录（Unraid / Docker）'}</div>
                <div class="menu_button" data-acp-action="login-auto">${state.authenticated ? '验证授权' : '直接登录'}</div>
                ${state.authenticated ? `<div class="menu_button" data-acp-action="logout"><i class="fa-solid fa-right-from-bracket"></i> 退出登录</div>` : ''}
            </div>
            ${loginBoxHtml}
            <label class="st-acp-toggle-row">
                <input type="checkbox" data-acp-check="block-quiet" ${settings.allowQuietTasks ? '' : 'checked'}>
                <span><b>仅主对话走 ACP（拦截后台 quiet 请求，推荐保持开启）</b><br><small style="opacity:0.75;">开启后将拦截 AutoSummarizer 等后台自动任务走 ACP，降低消费级 OAuth 风控风险（酒馆「Test Message」不受影响）。</small></span>
            </label>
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
                renderAllPanels();
            });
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
