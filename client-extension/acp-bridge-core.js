// Google Antigravity ACP 前端兼容拦截器核心（纯浏览器 ESM，无外部依赖，可独立单测）。
//
// 设计原理：
//   - 在 SillyTavern「API 连接 → Chat Completion → Custom (OpenAI-compatible)」中，
//     当 Custom Endpoint 为 `https://antigravity-acp.local` 时，透明将
//     `/api/backends/chat-completions/status` 与 `/api/backends/chat-completions/generate`
//     改写为原生 `/api/plugins/antigravity-acp/*` 请求。
//   - 服务端绝不暴露通用 OpenAI `/v1/chat/completions` 接口；仅在浏览器端将原生 ACP SSE
//     事件（thought / text / usage / done / error）还原为 SillyTavern 前端原生解析格式，
//     从而 100% 兼容酒馆原有预设、世界书、正则、宏、思考折叠、Swipe、重生成、停止生成、
//     Connection Profiles 以及各类第三方扩展。

export const ACP_SENTINEL_URL = 'https://antigravity-acp.local';
export const ACP_PLUGIN_BASE = '/api/plugins/antigravity-acp';

const ACP_SENTINEL_RE = /^https?:\/\/antigravity-acp\.local(?:\/.*)?$/i;

export const AUTH_METHOD_LABELS = Object.freeze({
    'oauth-personal': '使用 Google 个人账号登录',
    'oauth-business': '使用 Gemini Enterprise 企业账号登录',
    'gemini-api-key': '使用 Gemini API 密钥',
    'agent-platform': '使用 Gemini Enterprise Agent Platform（ADC）'
});

export const getAuthMethodLabel = (method) => {
    const id = typeof method === 'string' ? method : String(method?.id || '').trim();
    if (AUTH_METHOD_LABELS[id]) return AUTH_METHOD_LABELS[id];
    if (method && typeof method === 'object' && method.name) return String(method.name);
    return id || AUTH_METHOD_LABELS['oauth-personal'];
};

export const isAcpSentinelUrl = (rawUrl) => ACP_SENTINEL_RE.test(String(rawUrl || '').trim());

export const translateAcpError = (message, statusCode = 0, code = '', acpStatus = '') => {
    const raw = String(message || '').trim();
    const lower = raw.toLowerCase();
    if (code === 'ENOENT' || lower.includes('未检测到官方 antigravity cli')) {
        return raw || '未检测到容器内官方 Antigravity CLI（agy），请运行 scripts/install-docker.sh 安装到持久化目录 data/_acp/bin/agy';
    }
    if (statusCode === 404) {
        return '未检测到 ST-ACP 服务端插件（返回 404）：请确认 config.yaml 已开启 enableServerPlugins: true 并重启了 SillyTavern 容器';
    }
    if (statusCode === 401 || acpStatus === 'unauthenticated' || lower.includes('unauthenticated') || lower.includes('尚未登录')) {
        return raw || 'Google Antigravity 尚未登录或授权已过期，请在 ACP 面板中点击「授权码方式登录」完成官方授权';
    }
    if (lower.includes('content safety filter') || lower.includes('prohibited use policy') || lower.includes('could not be submitted')) {
        return '内容被模型上游安全过滤器拦截，请调整预设或切换模型后重试';
    }
    if (statusCode === 429 || lower.includes('resource_exhausted') || lower.includes('code 429') || lower.includes('http 429') || lower.includes('too many requests')) {
        return 'Google Antigravity 返回 429（RESOURCE_EXHAUSTED）：可能是当前模型瞬时限流或提示词触发上游过滤，请稍后重试或切换模型';
    }
    if (code === 'ACP_MODEL_UNAVAILABLE' || statusCode === 503 || lower.includes('model unavailable')) {
        return 'Google Antigravity 上游模型暂时不可用并已熔断重试循环，请稍后重试或切换其他模型';
    }
    if (code === 'ACP_PROMPT_TOO_LARGE' || statusCode === 413) {
        return raw || '单轮提示词体积过大，已超出安全分片上限，请开启「长对话前情总结」归档旧楼层或精简世界书后再试';
    }
    if (statusCode === 504 || lower.includes('timeout') || lower.includes('超时')) {
        return raw || 'Antigravity ACP 响应超时，请稍后重试';
    }
    return raw || `Antigravity ACP 请求失败（HTTP ${statusCode || '未知'}）`;
};

export const isTestMessageRequest = (body) => {
    if (!body || body.type !== 'quiet') return false;
    const msgs = Array.isArray(body.messages) ? body.messages : [];
    if (msgs.length !== 1) return false;
    const only = msgs[0];
    if (!only || only.role !== 'user') return false;
    const content = typeof only.content === 'string' ? only.content.trim() : '';
    return content.length > 0 && content.length <= 32;
};

export const ROLLOVER_SUMMARY_MARKER = '[ST-ACP 前情提要与已归档剧情摘要]';

export const DEFAULT_ROLLOVER_SUMMARY_PROMPT = [
    '你是一个严谨的剧情档案整理员。请将「已有前情总结」（如有）与「新增对话正文」合并整理为一份高密度、忠于原文的前情摘要，用于无缝开启下一阶段对话。',
    '要求：',
    '1. 严格保留已发生的关键事件顺序、人物关系/立场/情绪变化、核心承诺/冲突、关键物品/数值/地点与时间线，以及尚未回收的伏笔。',
    '2. 不得编造原文未出现的情节，不得输出思考过程（<thinking>）或正文续写。',
    '3. 请直接按以下结构输出简洁清晰的摘要正文：',
    '【主线进展】',
    '【人物关系与状态】',
    '【关键设定与物品变化】',
    '【未完伏笔与悬念】',
    '【当前场景与衔接要点】'
].join('\n');

export const stripRolloverThinkingArtifacts = (rawText = '') => {
    let text = String(rawText ?? '')
        .replace(/<(?:cot|thinking|think|thought)>[\s\S]*?<\/(?:cot|thinking|think|thought)>/gi, '')
        .trim();
    const contentMatch = /^[\s\S]*?<content>([\s\S]*?)<\/content>[\s\S]*$/i.exec(text);
    if (contentMatch && contentMatch[1].trim()) {
        text = contentMatch[1].trim();
    }
    return text.trim();
};

export const collectRolloverPlan = (chat = [], {
    keepFloors = 4,
    triggerInterval = 30,
    contextUsed = 0,
    contextTriggerTokens = 0,
    excludeLastUserMessage = true,
    maxTranscriptChars = 60000,
    includeManual = false
} = {}) => {
    const list = Array.isArray(chat) ? chat : [];
    const visibleIndices = [];
    for (let i = 0; i < list.length; i += 1) {
        const msg = list[i];
        if (!msg || msg.is_system) continue;
        visibleIndices.push(i);
    }

    const candidatePool = visibleIndices.slice();
    if (excludeLastUserMessage && candidatePool.length > 0) {
        const lastIdx = candidatePool[candidatePool.length - 1];
        if (list[lastIdx]?.is_user) {
            candidatePool.pop();
        }
    }

    const priorVisibleCount = candidatePool.length;
    const safeKeep = Math.max(0, Math.min(20, Math.floor(Number(keepFloors) || 0)));
    const safeTrigger = Math.max(0, Math.floor(Number(triggerInterval) || 0));
    const safeCtxUsed = Math.max(0, Math.floor(Number(contextUsed) || 0));
    const safeCtxTrigger = Math.max(0, Math.floor(Number(contextTriggerTokens) || 0));
    const keepCount = Math.min(safeKeep, priorVisibleCount);
    // 仅归档能完整放入本批的连续楼层，避免截断正文后隐藏原文。
    const budget = Math.max(8000, Math.floor(Number(maxTranscriptChars) || 60000));
    const summarizeIndices = [];
    let chars = 0;
    let oversized = false;
    for (const idx of candidatePool.slice(0, priorVisibleCount - keepCount)) {
        const msg = list[idx];
        const size = String(msg.mes || msg.content || '').length + String(msg.name || '').length + 5;
        if (chars + size > budget) {
            oversized = !summarizeIndices.length;
            break;
        }
        chars += size;
        summarizeIndices.push(idx);
    }
    const retainedIndices = candidatePool.slice(summarizeIndices.length);

    const hasUserTurn = summarizeIndices.some(idx => Boolean(list[idx]?.is_user));
    const floorTriggered = safeTrigger > 0 && priorVisibleCount >= safeTrigger;
    const contextTriggered = safeCtxTrigger > 0 && safeCtxUsed >= safeCtxTrigger;
    const thresholdReached = includeManual
        ? summarizeIndices.length > 0
        : ((floorTriggered || contextTriggered) && summarizeIndices.length > 0 && hasUserTurn);

    return {
        oversized,
        shouldRollover: Boolean(thresholdReached),
        triggerReason: includeManual ? 'manual' : (contextTriggered ? 'context_tokens' : (floorTriggered ? 'floor_interval' : '')),
        priorVisibleCount,
        visibleCount: visibleIndices.length,
        summarizeIndices,
        retainedIndices
    };
};

export const buildRolloverSummaryMessages = ({
    existingSummary = '',
    messagesToSummarize = [],
    charName = '角色',
    userName = '用户',
    promptTemplate = ''
} = {}) => {
    const cleanExisting = String(existingSummary || '').trim();
    const cleanPrompt = String(promptTemplate || '').trim() || DEFAULT_ROLLOVER_SUMMARY_PROMPT;
    const lines = [];

    for (const msg of (Array.isArray(messagesToSummarize) ? messagesToSummarize : [])) {
        if (!msg) continue;
        const speaker = msg.name
            ? String(msg.name).trim()
            : (msg.is_user ? String(userName || '用户').trim() : String(charName || '角色').trim());
        const cleaned = stripRolloverThinkingArtifacts(msg.mes || msg.content || '');
        if (!cleaned) continue;
        lines.push(`[${speaker}]\n${cleaned}`);
    }

    const sections = [];
    if (cleanExisting) {
        sections.push(`[已有前情总结]\n${cleanExisting}`);
    }
    sections.push(`[新增待归档对话正文]\n${lines.join('\n\n') || '（无正文）'}`);

    return [
        { role: 'system', content: cleanPrompt },
        { role: 'user', content: sections.join('\n\n---\n\n') }
    ];
};

export const injectRolloverSummaryIntoMessages = (messages = [], summary = '') => {
    const list = Array.isArray(messages) ? messages : [];
    const cleanSummary = String(summary || '').trim();
    if (!cleanSummary) return list;

    const alreadyHas = list.some(m => typeof m?.content === 'string' && m.content.includes(ROLLOVER_SUMMARY_MARKER));
    if (alreadyHas) return list;

    const noteContent = `${ROLLOVER_SUMMARY_MARKER}\n${cleanSummary}\n\n（以上为本对话早期已归档剧情的连贯总结；紧随其后的对话记录为最近衔接原文，请在此基础上无缝续写。）`;
    const firstDialogueIdx = list.findIndex((msg) => {
        const role = String(msg?.role || 'user').toLowerCase().trim();
        return role !== 'system' && role !== 'developer';
    });

    const injected = { role: 'system', content: noteContent };
    if (firstDialogueIdx === -1) {
        return [...list, injected];
    }
    return [
        ...list.slice(0, firstDialogueIdx),
        injected,
        ...list.slice(firstDialogueIdx)
    ];
};

const generateTurnId = () => {
    if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
        return crypto.randomUUID();
    }
    return `st_acp_${Date.now()}_${Math.random().toString(16).slice(2, 10)}`;
};

const extractPathname = (input) => {
    try {
        const raw = typeof input === 'string'
            ? input
            : (input && typeof input === 'object' && 'url' in input ? String(input.url) : '');
        if (!raw) return '';
        const base = (typeof window !== 'undefined' && window.location?.origin)
            ? window.location.origin
            : 'http://localhost';
        return new URL(raw, base).pathname;
    } catch {
        return '';
    }
};

const parseJsonBodySafe = (body) => {
    if (typeof body !== 'string' || !body.trim()) return null;
    try {
        const parsed = JSON.parse(body);
        return parsed && typeof parsed === 'object' ? parsed : null;
    } catch {
        return null;
    }
};

const makeJsonResponse = (obj, status = 200) => new Response(JSON.stringify(obj), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8' }
});

/**
 * 将原生 `/api/plugins/antigravity-acp/chat` 的 SSE 流转换为 SillyTavern 前端
 * `CUSTOM` Chat Completion 解析器原生识别的 SSE 流（支持 reasoning_content / content / usage / [DONE]）。
 */
export const adaptAcpSseToStStream = (acpResponse, { model = '', turnId = '', signal = null, onSession, onUsage, onContextUsage, onFinally } = {}) => {
    const encoder = new TextEncoder();
    const decoder = new TextDecoder();
    const reader = acpResponse.body.getReader();

    let buffer = '';
    let currentEvent = 'message';
    let dataLines = [];
    let activeModel = String(model || '');
    let lastUsage = null;
    let finished = false;
    let cleanedUp = false;
    const cleanup = () => {
        if (cleanedUp) return;
        cleanedUp = true;
        onFinally?.();
    };

    const stream = new ReadableStream({
        async start(controller) {
            const enqueueChunk = (payload) => {
                controller.enqueue(encoder.encode(`data: ${JSON.stringify(payload)}\n\n`));
            };
            const enqueueDone = () => {
                if (finished) return;
                finished = true;
                controller.enqueue(encoder.encode('data: [DONE]\n\n'));
            };

            const dispatch = () => {
                if (!dataLines.length) {
                    currentEvent = 'message';
                    return;
                }
                const rawPayload = dataLines.join('\n').trim();
                const eventName = currentEvent;
                currentEvent = 'message';
                dataLines = [];
                if (!rawPayload) return;

                let payload;
                try {
                    payload = JSON.parse(rawPayload);
                } catch {
                    return;
                }

                if (eventName === 'session') {
                    if (payload.modelId) activeModel = String(payload.modelId);
                    onSession?.(payload);
                    return;
                }
                if (eventName === 'thought') {
                    const text = String(payload.text || '');
                    if (text) {
                        enqueueChunk({
                            id: `acp-${turnId}`,
                            object: 'chat.completion.chunk',
                            model: activeModel,
                            choices: [{ index: 0, delta: { reasoning_content: text }, finish_reason: null }]
                        });
                    }
                    return;
                }
                if (eventName === 'text') {
                    const text = String(payload.text || '');
                    if (text) {
                        enqueueChunk({
                            id: `acp-${turnId}`,
                            object: 'chat.completion.chunk',
                            model: activeModel,
                            choices: [{ index: 0, delta: { content: text }, finish_reason: null }]
                        });
                    }
                    return;
                }
                if (eventName === 'usage') {
                    if (payload.usage) lastUsage = payload.usage;
                    return;
                }
                if (eventName === 'context_usage') {
                    onContextUsage?.({
                        used: Number(payload.used) || 0,
                        size: Number(payload.size) || 0
                    });
                    return;
                }
                if (eventName === 'done') {
                    if (payload.usage) lastUsage = payload.usage;
                    if (lastUsage) onUsage?.(lastUsage);
                    if (payload.modelId) activeModel = String(payload.modelId);
                    enqueueChunk({
                        id: `acp-${turnId}`,
                        object: 'chat.completion.chunk',
                        model: activeModel,
                        choices: [{ index: 0, delta: {}, finish_reason: payload.stopReason === 'cancelled' ? 'cancelled' : 'stop' }],
                        ...(lastUsage ? { usage: lastUsage } : {})
                    });
                    enqueueDone();
                    return;
                }
                if (eventName === 'error') {
                    const msg = translateAcpError(payload.error, payload.statusCode, payload.code, payload.acpStatus);
                    enqueueChunk({
                        error: {
                            message: msg,
                            code: payload.code || payload.statusCode || 502
                        }
                    });
                    enqueueDone();
                }
            };

            const processLine = (line) => {
                if (!line.trim()) {
                    dispatch();
                    return;
                }
                if (line.startsWith(':')) return;
                if (line.startsWith('event:')) {
                    currentEvent = line.slice(6).trim() || 'message';
                } else if (line.startsWith('data:')) {
                    dataLines.push(line.slice(5).replace(/^ /, ''));
                }
            };

            try {
                while (true) {
                    if (signal?.aborted) {
                        const abortErr = typeof DOMException === 'function'
                            ? new DOMException('Aborted', 'AbortError')
                            : Object.assign(new Error('Aborted'), { name: 'AbortError' });
                        throw abortErr;
                    }
                    const { done, value } = await reader.read();
                    if (done) break;
                    buffer += decoder.decode(value, { stream: true });
                    const lines = buffer.split(/\r\n|\n|\r(?!$)/);
                    buffer = lines.pop() || '';
                    for (const line of lines) processLine(line);
                }
                buffer += decoder.decode();
                if (buffer.trim()) processLine(buffer.replace(/\r$/, ''));
                dispatch();
                enqueueDone();
                controller.close();
            } catch (error) {
                controller.error(error);
            } finally {
                try { reader.releaseLock(); } catch { }
                cleanup();
            }
        },
        cancel() {
            try { reader.cancel(); } catch { }
            cleanup();
        }
    });

    return new Response(stream, {
        status: 200,
        headers: { 'Content-Type': 'text/event-stream; charset=utf-8' }
    });
};

/**
 * 创建 SillyTavern 前端 fetch 透明拦截器。
 * 仅拦截 chat_completion_source === 'custom' 且 custom_url 为 https://antigravity-acp.local 的请求；
 * 其他全部 API 请求零开销原样透传。
 */
export const createStAcpFetchInterceptor = ({
    originalFetch,
    pluginBase = ACP_PLUGIN_BASE,
    getHeaders = () => ({ 'Content-Type': 'application/json' }),
    getSettings = () => ({ allowQuietTasks: false, defaultReasoningEffort: '', sessionPolicy: 'incremental', compatAssistantPrefill: true, deduplicateTrailingNotes: false, trailingDedupMode: 'off', trailingRefreshInterval: 0 }),
    getConversationKey = () => 'default',
    getChatLabel = () => '',
    getAssistantName = () => '',
    getRolloverSummary = () => '',
    getExpandedToolItems = () => null,
    onSessionEvent = null,
    onUsageEvent = null,
    onContextUsage = null,
    onStatusError = null
}) => {
    const buildHeaders = (initHeaders) => {
        const merged = { ...(getHeaders() || {}) };
        if (initHeaders) {
            if (typeof Headers !== 'undefined' && initHeaders instanceof Headers) {
                initHeaders.forEach((v, k) => { merged[k] = v; });
            } else if (typeof initHeaders === 'object') {
                Object.assign(merged, initHeaders);
            }
        }
        if (!merged['Content-Type'] && !merged['content-type']) {
            merged['Content-Type'] = 'application/json';
        }
        return merged;
    };

    const sendCancel = (turnId, headers) => {
        if (!turnId) return;
        originalFetch(`${pluginBase}/cancel`, {
            method: 'POST',
            headers: buildHeaders(headers),
            body: JSON.stringify({ turnId })
        }).catch(() => {});
    };

    return async (input, init = undefined) => {
        const method = String(init?.method || (input && typeof input === 'object' ? input.method : 'GET') || 'GET').toUpperCase();
        if (method !== 'POST') {
            return originalFetch(input, init);
        }

        const pathname = extractPathname(input);
        const isStatus = pathname === '/api/backends/chat-completions/status';
        const isGenerate = pathname === '/api/backends/chat-completions/generate';
        if (!isStatus && !isGenerate) {
            return originalFetch(input, init);
        }

        const payload = parseJsonBodySafe(init?.body);
        if (!payload || payload.chat_completion_source !== 'custom' || !isAcpSentinelUrl(payload.custom_url)) {
            return originalFetch(input, init);
        }

        const reqHeaders = buildHeaders(init?.headers);

        if (isStatus) {
            try {
                const res = await originalFetch(`${pluginBase}/models?refresh=1`, {
                    method: 'GET',
                    headers: reqHeaders,
                    signal: init?.signal
                });
                const text = await res.text();
                let data = null;
                try { data = text ? JSON.parse(text) : null; } catch { data = null; }
                if (!res.ok || data?.ok === false) {
                    const msg = translateAcpError(data?.error || text, res.status, data?.code, data?.acpStatus);
                    onStatusError?.(msg, data);
                    return makeJsonResponse({ error: { message: msg } }, 200);
                }
                const models = Array.isArray(data?.models) ? data.models : [];
                return makeJsonResponse({
                    data: models.map(m => ({
                        id: String(m.id || m.modelId || '').trim(),
                        name: String(m.name || m.id || m.modelId || '').trim()
                    })).filter(m => m.id)
                }, 200);
            } catch (error) {
                if (error?.name === 'AbortError') throw error;
                const msg = translateAcpError(error?.message || error);
                onStatusError?.(msg, null);
                return makeJsonResponse({ error: { message: msg } }, 200);
            }
        }

        // POST /api/backends/chat-completions/generate
        const settings = getSettings() || {};
        const isQuiet = payload.type === 'quiet';
        const isTest = isTestMessageRequest(payload);
        if (isQuiet && !isTest && !settings.allowQuietTasks) {
            return makeJsonResponse({
                error: {
                    message: 'ST-ACP 合规保护已拦截后台 quiet 请求（如自动总结/后台扩展）。如需允许，请在「扩展 → Google Antigravity ACP」关闭拦截开关，或为后台扩展绑定独立的 API Key 连接配置。'
                }
            }, 400);
        }

        const turnId = generateTurnId();
        const stream = payload.stream !== false;
        const conversationKey = (isQuiet || isTest)
            ? `aux::${isTest ? 'test' : 'quiet'}::${turnId}`
            : String(getConversationKey() || 'default');
        const isCurrentChat = () => !isQuiet && !isTest && conversationKey === String(getConversationKey() || 'default');
        const reasoningEffort = String(payload.reasoning_effort || settings.defaultReasoningEffort || '').trim();
        const rawMessages = Array.isArray(payload.messages) ? payload.messages : [];
        const finalMessages = (!isQuiet && !isTest)
            ? injectRolloverSummaryIntoMessages(rawMessages, getRolloverSummary?.() || '')
            : rawMessages;
        const explicitAssistantName = String(payload.char_name || '').trim();
        const dialogueMessagesUseName = rawMessages.some((m) => {
            if (!m || typeof m !== 'object') return false;
            const role = String(m.role || 'user').toLowerCase().trim();
            if (role === 'system' || role === 'developer') return false;
            return Boolean(String(m.name || '').trim());
        });
        const existingAssistantName = rawMessages
            .map((m) => (m && typeof m === 'object' && String(m.role || '').toLowerCase().trim() === 'assistant' ? String(m.name || '').trim() : ''))
            .filter(Boolean)
            .pop() || '';
        const assistantName = existingAssistantName
            || (dialogueMessagesUseName ? (explicitAssistantName || (!isQuiet && !isTest ? String(getAssistantName?.() || '').trim() : '')) : '');
        const chatLabel = isTest
            ? '连接测试'
            : (isQuiet ? '后台任务' : String(getChatLabel?.() || '').trim());

        const onAbort = () => sendCancel(turnId, reqHeaders);
        if (init?.signal?.aborted) {
            const err = typeof DOMException === 'function' ? new DOMException('Aborted', 'AbortError') : Object.assign(new Error('Aborted'), { name: 'AbortError' });
            throw err;
        }
        init?.signal?.addEventListener('abort', onAbort, { once: true });

        let keepAbortListener = false;
        try {
            const acpRes = await originalFetch(`${pluginBase}/chat`, {
                method: 'POST',
                headers: {
                    ...reqHeaders,
                    Accept: stream ? 'text/event-stream, application/json' : 'application/json'
                },
                body: JSON.stringify({
                    turnId,
                    conversationKey,
                    model: String(payload.model || ''),
                    messages: finalMessages,
                    bodyTarget: !isQuiet && !isTest && settings.bodyTargetEnabled === true ? settings.bodyTarget : 0,
                    summaryTarget: !isQuiet && !isTest && settings.summaryEnabled === true ? settings.summaryTarget : 0,
                    summaryKeepSession: settings.summaryKeepSession === true,
                    reasoningEffort,
                    assistantName,
                    chatLabel,
                    resetSession: Boolean(isQuiet || isTest),
                    sessionPolicy: String(settings.sessionPolicy || 'incremental'),
                    compatAssistantPrefill: Boolean(!isQuiet && !isTest && payload.type !== 'continue' && settings.compatAssistantPrefill),
                    deduplicateTrailingNotes: Boolean(settings.deduplicateTrailingNotes),
                    trailingDedupMode: String(settings.trailingDedupMode || ''),
                    trailingRefreshInterval: Number(settings.trailingRefreshInterval) || 0,
                    expandedToolItems: (!isQuiet && !isTest) ? (getExpandedToolItems?.() || null) : null,
                    stream
                }),
                signal: init?.signal
            });

            if (!acpRes.ok) {
                const rawText = await acpRes.text();
                let errJson = null;
                try { errJson = rawText ? JSON.parse(rawText) : null; } catch { errJson = null; }
                const msg = translateAcpError(errJson?.error || rawText, acpRes.status, errJson?.code, errJson?.acpStatus);
                return makeJsonResponse({ error: { message: msg, code: errJson?.code || acpRes.status } }, acpRes.status);
            }

            const contentType = String(acpRes.headers.get('content-type') || '').toLowerCase();
            if (stream && contentType.includes('text/event-stream') && acpRes.body) {
                keepAbortListener = true;
                return adaptAcpSseToStStream(acpRes, {
                    model: payload.model,
                    turnId,
                    signal: init?.signal,
                    onSession: (info) => {
                        if (isCurrentChat()) onSessionEvent?.(info);
                    },
                    onUsage: (usage) => {
                        if (isCurrentChat()) onUsageEvent?.(usage);
                    },
                    onContextUsage: (ctxUsage) => {
                        if (isCurrentChat()) onContextUsage?.(ctxUsage);
                    },
                    onFinally: () => {
                        init?.signal?.removeEventListener('abort', onAbort);
                    }
                });
            }

            const data = await acpRes.json();
            if (data?.ok === false) {
                const msg = translateAcpError(data.error, acpRes.status, data.code, data.acpStatus);
                return makeJsonResponse({ error: { message: msg, code: data.code || 502 } }, 502);
            }
            if (isCurrentChat() && data?.sessionId) {
                onSessionEvent?.({
                    sessionId: data.sessionId,
                    reused: Boolean(data.sessionReused),
                    resumed: Boolean(data.sessionResumed),
                    modelId: data.modelId || payload.model || '',
                    ...(Number(data.chunkCount) > 1 ? { chunked: { chunkCount: Number(data.chunkCount) } } : {})
                });
            }
            if (isCurrentChat() && data?.usage) {
                onUsageEvent?.(data.usage);
            }
            if (isCurrentChat() && data?.contextUsage) {
                onContextUsage?.(data.contextUsage);
            }

            const message = {
                role: 'assistant',
                content: String(data?.content || '')
            };
            if (data?.reasoning) {
                message.reasoning_content = String(data.reasoning);
            }
            return makeJsonResponse({
                id: `acp-${turnId}`,
                object: 'chat.completion',
                created: Math.floor(Date.now() / 1000),
                model: String(data?.modelId || payload.model || ''),
                choices: [{
                    index: 0,
                    message,
                    finish_reason: data?.stopReason === 'cancelled' ? 'cancelled' : 'stop'
                }],
                ...(data?.usage ? { usage: data.usage } : {})
            }, 200);
        } finally {
            if (!keepAbortListener) {
                init?.signal?.removeEventListener('abort', onAbort);
            }
        }
    };
};
