// Google Antigravity ACP 原生 Runtime 桥接器（SillyTavern Server Plugin 核心，零外部依赖）。
//
// 合规与安全设计原则（对齐 Google Antigravity Section 6 ToS）：
//   - 直接对接未修改的官方 Antigravity ACP Runtime（agy acp --stdio），不暴露通用 OpenAI 兼容转发端点。
//   - 完全使用官方 ACP 认证流程（authenticate / logout / agy acp --login）；
//     绝不提取、读取、伪造、缓存或记录 Google OAuth Token。
//   - 按 SillyTavern 用户严格隔离 HOME 与子进程，不实现账号池、多号轮换或共享额度；
//     自动拒绝所有 session/request_permission 与本机文件/终端工具调用请求。
//   - 额度查询通过未修改官方 CLI `agy usage --json` 实现（原生 ACP 协议不提供剩余配额字段），
//     默认启用 60 秒服务端 TTL 缓存且不做后台定时轮询。

import { spawn, execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import os from 'node:os';
import { AcpProxy, cleanAccountDirs, waitForExit } from './acp-account.mjs';
import path from 'node:path';
import crypto from 'node:crypto';
import { createSummaryFilter, extractStoryBody } from './acp-turn-summary.mjs';
import {
    ACP_PROMPT_TOO_LARGE_ERROR_CODE,
    computeNextConfirmedPrefix,
    countBodyHan,
    normalizeBodyTarget,
    planAcpPromptChunks,
    planAcpTurn,
    resolveAcpModelAndThought,
    resolveTurnUsage
} from './acp-message-adapter.mjs';
import {
    AcpPromptLayersStore,
    PROMPT_LAYERS_FILE_NAME
} from './acp-prompt-layers.mjs';

const PROTOCOL_VERSION = 1;
const CLIENT_INFO = { name: 'st-acp-client', version: '1.0.0' };
const ACP_TEXT_AGENT_NAME = 'acp-text-agent';
const ACP_TEXT_AGENT_MD = [
    '---',
    `name: ${ACP_TEXT_AGENT_NAME}`,
    'description: "Text-only interactive agent without local tools"',
    'tools: []',
    'excludeDefaultComponents: true',
    'mainAgent: true',
    '---',
    'This agent has no local tools; answer directly from the conversation context.',
    'Follow the conversation instructions, character/world settings, and any requested formatting tags faithfully.'
].join('\n');

const MAX_CACHED_SESSIONS = 4;
const MAX_PERSISTED_SESSIONS = 16;
const MAX_PERSISTED_NOTE_HASHES = 20000;
const SESSION_IDLE_TTL_MS = 30 * 60 * 1000;
const PERSISTED_SESSION_TTL_MS = 24 * 60 * 60 * 1000;
const ACP_SESSIONS_FILE_NAME = 'acp-sessions.json';
const ACP_NARRATIVE_HOOK_NAME = 'acp-narrative-guard';
const NARRATIVE_TOOL_DENY_REASON = '当前会话处于纯文本叙事模式，禁止调用文件、终端或外部工具，请直接以纯文本继续回复。';
const DEFAULT_INIT_TIMEOUT_MS = 30000;
const DEFAULT_RPC_TIMEOUT_MS = 60000;
const DEFAULT_AUTH_TIMEOUT_MS = 180000;
const DEFAULT_HEADLESS_LOGIN_TTL_MS = 5 * 60 * 1000;
const DEFAULT_CHAT_IDLE_TIMEOUT_MS = 300000;
const CANCEL_GRACE_TIMEOUT_MS = 6000;

export const sanitizeLogText = (value, maxLen = 400) => {
    const text = String(value ?? '')
        .replace(/((?:https?|socks5):\/\/)[^\s/]+@/gi, '$1[REDACTED]@')
        .replace(/https?:\/\/accounts\.google\.com\/[^\s"'<>]+/gi, '[REDACTED_AUTH_URL]')
        .replace(/[\w.%+-]+(?:@|%40)[\w.-]+/gi, '[REDACTED_EMAIL]')
        .replace(/\b4\/[A-Za-z0-9._~-]+/g, '[REDACTED_CODE]')
        .replace(/(["']?\b(?:loginSessionId|account(?:Id)?|authuser|codeOrUrl|code_verifier|login_hint|authCode|authorization_code)["']?\s*[:=]\s*)(?:"[^"]*"|'[^']*'|[^\s,}&]+)/gi, '$1[REDACTED]')
        .replace(/(Bearer\s+)[A-Za-z0-9._~+/-]+=*/gi, '$1[REDACTED]')
        .replace(/\bya29\.[A-Za-z0-9._-]{10,}/g, '[REDACTED_OAUTH_TOKEN]')
        .replace(/\b1\/\/[A-Za-z0-9._-]{10,}/g, '[REDACTED_REFRESH_TOKEN]')
        .replace(/\bsk-[A-Za-z0-9_-]{12,}/g, '[REDACTED_KEY]')
        .replace(/([?&](?:code|state|access_token|refresh_token|id_token)=)[^&\s"'<>]+/gi, '$1[REDACTED]')
        .replace(/("?(?:access_token|refresh_token|id_token|api_key|apiKey|authorization|codeOrUrl)"?\s*[:=]\s*"?)[^",\s}]+/gi, '$1[REDACTED]');
    return text.length > maxLen ? `${text.slice(0, maxLen)}...` : text;
};

const isNoBrowserError = (error) => {
    const msg = String(error?.message || error || '').toLowerCase();
    return /no browser is available|no graphical display|cannot open browser|xdg-open|unable to open browser/.test(msg);
};

const isAuthError = (error) => {
    if (!error) return false;
    const code = Number(error.code);
    if (code === -32000 || code === 401) return true;
    const msg = String(error.message || error || '').toLowerCase();
    return /auth|unauthenticated|login|log in|sign in|credential|not logged in|oauth/.test(msg);
};

const isSessionNotFoundError = (error) => {
    if (!error) return false;
    const msg = String(error.message || error || '').toLowerCase();
    return /session.*not found|unknown session|invalid session|session.*closed/.test(msg);
};

const ACP_SOFT_ERROR_RE = /^\s*(?:⚠|The prompt could not be submitted|Generative AI Prohibited Use policy|Your prompt contains sensitive words|Model unavailable,\s*retrying|RESOURCE_EXHAUSTED\b|HTTP\s+429\b|Too Many Requests\b)/i;
const ACP_LOG_429_RETRY_LINE_RE = /(?:retrying\s+in\b|attempt\s+\d+(?:\s*\/\s*\d+)?\s+failed|Model unavailable,\s*retrying)[^\n]*(?:ResourceExhausted|HTTP\s+429|code\s+429|status(?:\s+code)?\s*=?\s*429|RESOURCE_EXHAUSTED|Too Many Requests)/gi;
const ACP_LOG_429_ATTEMPT2_RE = /(?:attempt\s+[2-9]\d*(?:\s*\/\s*\d+)?\s+failed[^\n]*(?:ResourceExhausted|HTTP\s+429|code\s+429|status(?:\s+code)?\s*=?\s*429|RESOURCE_EXHAUSTED|Too Many Requests)|Model unavailable,\s*retrying[^\n]*attempt\s+[2-9]\d*)/i;
const ACP_LOG_SAFETY_BLOCK_RE = /blocked by content safety filters/i;

export const detectAcpLogAbortSignal = (delta, { allowSafetyCheck = true } = {}) => {
    const text = String(delta || '');
    if (!text) return null;
    if (allowSafetyCheck && ACP_LOG_SAFETY_BLOCK_RE.test(text)) {
        return {
            kind: 'content_safety',
            message: '⚠ A response attempt was blocked by content safety filters'
        };
    }
    if (ACP_LOG_429_ATTEMPT2_RE.test(text)) {
        const isModelUnavailableOnly = /Model unavailable,\s*retrying/i.test(text)
            && !/(?:ResourceExhausted|HTTP\s+429|code\s+429|status(?:\s+code)?\s*=?\s*429|RESOURCE_EXHAUSTED|Too Many Requests)/i.test(text);
        return {
            kind: isModelUnavailableOnly ? 'model_unavailable_loop' : 'rate_limit_loop',
            message: isModelUnavailableOnly
                ? '⚠ Model unavailable, retrying loop detected by ACP log watcher.'
                : '⚠ RESOURCE_EXHAUSTED (code 429): Resource has been exhausted (e.g. check quota).'
        };
    }
    const retry429Matches = text.match(ACP_LOG_429_RETRY_LINE_RE);
    if (retry429Matches && retry429Matches.length >= 2) {
        return {
            kind: 'rate_limit_loop',
            message: '⚠ RESOURCE_EXHAUSTED (code 429): Resource has been exhausted (e.g. check quota).'
        };
    }
    return null;
};

const extractLogFileArg = (args = []) => {
    if (!Array.isArray(args)) return '';
    for (let i = 0; i < args.length; i += 1) {
        const arg = String(args[i] || '');
        if ((arg === '--log-file' || arg === '--cli_log_file') && args[i + 1]) {
            return String(args[i + 1]).trim();
        }
        if (arg.startsWith('--log-file=')) return arg.slice('--log-file='.length).trim();
        if (arg.startsWith('--cli_log_file=')) return arg.slice('--cli_log_file='.length).trim();
    }
    return '';
};

const classifyAcpSoftError = (text) => {
    const raw = sanitizeLogText(String(text || '').trim(), 300);
    const lower = raw.toLowerCase();
    const err = new Error(raw || 'Antigravity ACP 返回上游错误');
    if (
        lower.includes('resource_exhausted')
        || lower.includes('code 429')
        || lower.includes('http 429')
        || lower.includes('too many requests')
        || lower.includes('quota')
    ) {
        err.statusCode = 429;
        err.code = 'RESOURCE_EXHAUSTED';
    } else if (lower.includes('model unavailable')) {
        err.statusCode = 503;
        err.code = 'ACP_MODEL_UNAVAILABLE';
    } else if (lower.includes('verification required') || lower.includes('valid license') || lower.includes('#3501')) {
        err.statusCode = 403;
        err.code = 'ACP_ACCOUNT_RESTRICTED';
    } else if (lower.includes('authentication') || lower.includes('unauthenticated')) {
        err.statusCode = 401;
        err.code = 'ACP_UNAUTHENTICATED';
    } else {
        err.statusCode = 502;
        err.code = 'ACP_UPSTREAM_ERROR';
    }
    return err;
};

export const resolveDefaultBinary = (extraCandidates = []) => {
    const envBin = String(process.env.ST_ACP_BINARY || process.env.ACP_BINARY || '').trim();
    if (envBin) return envBin;

    const platformCandidates = process.platform === 'win32'
        ? [
            process.env.LOCALAPPDATA ? path.join(process.env.LOCALAPPDATA, 'agy', 'bin', 'agy.exe') : '',
            path.join(os.homedir(), 'AppData', 'Local', 'agy', 'bin', 'agy.exe')
        ]
        : [
            path.join(os.homedir(), '.local', 'bin', 'agy'),
            '/usr/local/bin/agy',
            '/opt/homebrew/bin/agy'
        ];

    for (const candidate of [...extraCandidates, ...platformCandidates]) {
        if (candidate && fsSync.existsSync(candidate)) return candidate;
    }
    return 'agy';
};

const parseConfiguredArgs = (customArgs) => {
    if (Array.isArray(customArgs)) return customArgs.map(String);
    const raw = String(process.env.ST_ACP_ARGS_JSON || process.env.ACP_ARGS_JSON || '').trim();
    if (raw) {
        try {
            const parsed = JSON.parse(raw);
            if (Array.isArray(parsed)) return parsed.map(String);
        } catch {
            // 回退官方默认参数
        }
    }
    return ['acp', '--stdio', '--agent', ACP_TEXT_AGENT_NAME, '--disable-telemetry'];
};

export const normalizeQuotaFraction = (value) => {
    if (typeof value !== 'number' && (typeof value !== 'string' || !value.trim())) return null;
    const fraction = Number(value);
    return Number.isFinite(fraction) && fraction >= 0 && fraction <= 1 ? fraction : null;
};

export class AcpRuntimeBridge {
    constructor(options = {}) {
        const extraBinCandidates = Array.isArray(options.binaryCandidates) ? options.binaryCandidates : [];
        this.binary = options.binary || resolveDefaultBinary(extraBinCandidates);
        this.customArgsProvided = Array.isArray(options.args) || Boolean(String(process.env.ST_ACP_ARGS_JSON || process.env.ACP_ARGS_JSON || '').trim());
        this.args = parseConfiguredArgs(options.args);
        this.loginArgs = Array.isArray(options.loginArgs)
            ? options.loginArgs.map(String)
            : ((process.env.ST_ACP_LOGIN_ARGS_JSON || process.env.ACP_LOGIN_ARGS_JSON)
                ? (() => {
                    try {
                        const parsed = JSON.parse(process.env.ST_ACP_LOGIN_ARGS_JSON || process.env.ACP_LOGIN_ARGS_JSON);
                        return Array.isArray(parsed) ? parsed.map(String) : ['acp', '--login'];
                    } catch {
                        return ['acp', '--login'];
                    }
                })()
                : ['acp', '--login']);
        this.dataDir = options.dataDir || os.tmpdir();
        this.homeDir = options.homeDir ? path.resolve(options.homeDir) : '';
        this.proxy = new AcpProxy(this.dataDir);
        this._resetMarker = path.resolve(this.dataDir, 'acp-reset.pending');
        this._retiring = new Set();
        this.managedAccount = options.managedAccount === true;
        this.usageLedger = options.usageLedger;
        this.workspaceDir = options.workspaceDir || path.join(this.dataDir, 'acp-workspace');
        const configuredLogFile = String(options.logFilePath || '').trim() || extractLogFileArg(this.args);
        this.logFilePath = configuredLogFile || (this.customArgsProvided ? '' : path.join(this.workspaceDir, 'acp-runtime.log'));
        this.cancelGraceTimeoutMs = Math.max(100, Number(options.cancelGraceTimeoutMs) || CANCEL_GRACE_TIMEOUT_MS);
        this.logWatchIntervalMs = Math.max(50, Number(options.logWatchIntervalMs) || 1500);
        this.probeCooldownMs = Math.max(0, Number(options.probeCooldownMs ?? 60_000));
        this.quotaCacheTtlMs = Math.max(0, Number(options.quotaCacheTtlMs ?? 60_000));
        this.log = typeof options.log === 'function' ? options.log : (...args) => console.log(new Date().toISOString(), ...args);
        this.enableUsageCli = options.enableUsageCli ?? !this.customArgsProvided;

        this.child = null;
        this.pendingLogin = null;
        this.stdoutBuffer = '';
        this.nextRpcId = 1;
        this.pendingRequests = new Map();
        this.initPromise = null;
        this.initialized = false;
        this.agentInfo = null;
        this.agentCapabilities = null;
        this.authMethods = [];

        this.cachedTier = null;
        this.cachedModels = [];
        this.cachedConfigOptions = [];
        this.cachedCurrentModelId = '';
        this._invalidateQuota();
        this.lastAuthOkAt = 0;
        this.lastProbeAt = 0;
        this.lastActivityAt = Date.now();

        this.sessions = new Map();
        this.sessionsFilePath = path.join(this.dataDir, ACP_SESSIONS_FILE_NAME);
        this.promptLayersStore = new AcpPromptLayersStore(path.join(this.dataDir, PROMPT_LAYERS_FILE_NAME));
        this.appliedSystemPromptByChat = new Map();
        this.lastContextUsageByChat = new Map();
        this.pendingKeepAlive = new Set();
        this.diagnosticLogs = [];
        this.promptSnapshots = new Map();
        this._allowedReadDirs = [];
        this._persistedSessionsLoaded = false;
        this._persistChain = Promise.resolve();
        this.activeTurnsBySession = new Map();
        this.activeTurnsById = new Map();
        this._turnQueue = Promise.resolve();
        this._pendingTurns = 0;
        this._inFlightConversations = new Set();
        this._probePromise = null;
        this._lastRefreshProbeAt = 0;
        this.disposed = false;
    }

    async ensureWorkspaceDir() {
        await fs.mkdir(this.workspaceDir, { recursive: true });
        const pluginDir = path.join(this.workspaceDir, '.agents', 'plugins', ACP_TEXT_AGENT_NAME);
        const agentsDir = path.join(pluginDir, 'agents');
        await fs.mkdir(agentsDir, { recursive: true });
        await fs.writeFile(
            path.join(pluginDir, 'plugin.json'),
            JSON.stringify({ name: ACP_TEXT_AGENT_NAME }),
            'utf8'
        );
        await fs.writeFile(
            path.join(agentsDir, `${ACP_TEXT_AGENT_NAME}.md`),
            ACP_TEXT_AGENT_MD,
            'utf8'
        );

        // 层 1 PreToolUse 硬拦截护栏（零外部依赖，物理拒绝所有本地文件/终端/外部工具调用；
        // 仅在主动启用工具提示词库时，对白名单只读目录 .agents/st-prompts 与 .agents/skills 放行只读 read_file）
        const dotAgentsDir = path.join(this.workspaceDir, '.agents');
        const denyToolsPath = path.join(dotAgentsDir, 'deny-tools.mjs');
        const hooksPath = path.join(dotAgentsDir, 'hooks.json');
        const whitelistPath = path.join(dotAgentsDir, 'read-whitelist.json');
        const denyToolsSource = [
            '#!/usr/bin/env node',
            'import fs from "node:fs";',
            'import path from "node:path";',
            `const WHITELIST_FILE = ${JSON.stringify(path.resolve(whitelistPath))};`,
            `const DENY_OUT = ${JSON.stringify(JSON.stringify({ decision: 'deny', reason: NARRATIVE_TOOL_DENY_REASON }))};`,
            'const ALLOW_OUT = JSON.stringify({ decision: "allow" });',
            'const READ_TOOL_RE = /^(?:read_file|view_file|read|readfile|file_read|get_file_content)$/i;',
            'let settled = false;',
            'let rawInput = "";',
            'const isPathAllowed = (targetPath, allowedDirs) => {',
            '    if (!targetPath || !Array.isArray(allowedDirs) || !allowedDirs.length) return false;',
            '    const resolved = path.resolve(String(targetPath));',
            '    for (const dir of allowedDirs) {',
            '        const root = path.resolve(String(dir || ""));',
            '        if (!root) continue;',
            '        const rel = path.relative(root, resolved);',
            '        if (rel && !rel.startsWith("..") && !path.isAbsolute(rel)) return true;',
            '    }',
            '    return false;',
            '};',
            'const decide = () => {',
            '    try {',
            '        if (!fs.existsSync(WHITELIST_FILE)) return DENY_OUT;',
            '        const wl = JSON.parse(fs.readFileSync(WHITELIST_FILE, "utf8"));',
            '        const allowedDirs = Array.isArray(wl?.allowedReadDirs) ? wl.allowedReadDirs : [];',
            '        if (!allowedDirs.length) return DENY_OUT;',
            '        const payload = rawInput.trim() ? JSON.parse(rawInput) : null;',
            '        const toolName = String(payload?.tool_name || payload?.toolName || payload?.name || "").trim();',
            '        if (!READ_TOOL_RE.test(toolName)) return DENY_OUT;',
            '        const inp = payload?.tool_input || payload?.input || payload?.arguments || {};',
            '        const candidate = inp?.path || inp?.file_path || inp?.filePath || inp?.AbsolutePath || inp?.target_file || "";',
            '        return isPathAllowed(candidate, allowedDirs) ? ALLOW_OUT : DENY_OUT;',
            '    } catch {',
            '        return DENY_OUT;',
            '    }',
            '};',
            'const emit = () => {',
            '    if (settled) return;',
            '    settled = true;',
            '    clearTimeout(timer);',
            '    try { process.stdout.write(decide() + "\\n"); } catch {}',
            '};',
            'const timer = setTimeout(emit, 180);',
            'try {',
            '    process.stdin.setEncoding("utf8");',
            '    process.stdin.on("data", (chunk) => { if (rawInput.length < 65536) rawInput += chunk; });',
            '    process.stdin.once("end", emit);',
            '    process.stdin.once("close", emit);',
            '    process.stdin.once("error", emit);',
            '} catch {',
            '    emit();',
            '}',
            ''
        ].join('\n');
        await fs.writeFile(denyToolsPath, denyToolsSource, 'utf8');
        if (!fsSync.existsSync(whitelistPath)) {
            await fs.writeFile(whitelistPath, JSON.stringify({ allowedReadDirs: [] }) + '\n', 'utf8');
        }

        let existingHooks = {};
        try {
            const raw = await fs.readFile(hooksPath, 'utf8');
            const parsed = JSON.parse(raw);
            if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
                existingHooks = parsed;
            }
        } catch {
            existingHooks = {};
        }
        const prevGuard = (existingHooks[ACP_NARRATIVE_HOOK_NAME] && typeof existingHooks[ACP_NARRATIVE_HOOK_NAME] === 'object')
            ? existingHooks[ACP_NARRATIVE_HOOK_NAME]
            : {};
        const hookCommand = `${JSON.stringify(process.execPath)} ${JSON.stringify(path.resolve(denyToolsPath))}`;
        const mergedHooks = {
            ...existingHooks,
            [ACP_NARRATIVE_HOOK_NAME]: {
                ...prevGuard,
                enabled: true,
                PreToolUse: [
                    {
                        matcher: '.*',
                        hooks: [
                            {
                                type: 'command',
                                command: hookCommand,
                                timeout: 10
                            }
                        ]
                    }
                ]
            }
        };
        await fs.writeFile(hooksPath, JSON.stringify(mergedHooks, null, 2) + '\n', 'utf8');

        if (this.homeDir) {
            await fs.mkdir(path.join(this.homeDir, '.tmp'), { recursive: true, mode: 0o700 });
            await fs.mkdir(path.join(this.homeDir, '.gemini'), { recursive: true, mode: 0o700 });
            await fs.mkdir(path.join(this.homeDir, '.config'), { recursive: true, mode: 0o700 });
            await fs.mkdir(path.join(this.homeDir, '.local', 'share'), { recursive: true, mode: 0o700 });
        }
        return this.workspaceDir;
    }

    _buildChildEnv() {
        if (!this.homeDir) return { ...process.env, ...this.proxy.env() };
        const temp = path.join(this.homeDir, '.tmp');
        const env = { ...process.env };
        if (this.managedAccount) {
            for (const key of Object.keys(env)) {
                if (/^(?:GOOGLE_APPLICATION_CREDENTIALS|GOOGLE_API_KEY|GEMINI_API_KEY|GOOGLE_GEMINI_BASE_URL|CLOUDSDK_CONFIG|GEMINI_CLI_HOME|GOOGLE_CLOUD_ACCESS_TOKEN)$/i.test(key)) delete env[key];
            }
        }
        return {
            ...env,
            ...this.proxy.env(),
            TMPDIR: temp, TMP: temp, TEMP: temp,
            XDG_CACHE_HOME: path.join(this.homeDir, '.cache'),
            XDG_STATE_HOME: path.join(this.homeDir, '.local', 'state'),
            HOME: this.homeDir,
            USERPROFILE: this.homeDir,
            XDG_CONFIG_HOME: path.join(this.homeDir, '.config'),
            XDG_DATA_HOME: path.join(this.homeDir, '.local', 'share')
        };
    }

    isProcessAlive() {
        return Boolean(this.child && this.child.exitCode === null && !this.child.killed);
    }

    _trackRetiring(child) {
        if (!child?.pid || child.exitCode !== null || child.signalCode != null) return;
        this._retiring.add(child);
        child.once('exit', () => this._retiring.delete(child));
    }

    async _waitForRetiring() {
        await Promise.all([...this._retiring].map(waitForExit));
    }

    _assertIdle() {
        if (this.disposed || this._startingLogin || this._completingLogin || this._changingAccount || this.pendingLogin ||
            this._pendingTurns || this.activeTurnsById.size || this.initPromise || this._probePromise ||
            this.proxy.checking || this._quotaPromise || this.pendingRequests.size) {
            throw Object.assign(new Error('ACP 正在运行任务或等待授权，请先完成或取消后重试'), { statusCode: 409 });
        }
    }

    async setProxy(raw, enabled) {
        this._assertIdle();
        this._changingAccount = true;
        try {
            this.proxy.save(raw, enabled);
            this._cleanupProcessState(new Error('已更新 ACP 代理'));
            this._invalidateQuota();
            await this._waitForRetiring();
            return { ok: true, proxyProtocol: this.proxy.protocol, proxyEnabled: this.proxy.enabled };
        } finally {
            this._changingAccount = false;
        }
    }

    async _resetBeforeLogin() {
        this._changingAccount = true;
        try {
            await fs.mkdir(this.dataDir, { recursive: true, mode: 0o700 });
            await fs.writeFile(this._resetMarker, '', { flag: 'a', mode: 0o600 });
            this._cleanupProcessState(new Error('重新登录 ACP'));
            await this._waitForRetiring();
            this.sessions.clear();
            this.stdoutBuffer = '';
            this.cachedModels = [];
            this.cachedConfigOptions = [];
            this.cachedCurrentModelId = '';
            this.cachedTier = null;
            this.lastAuthOkAt = this.lastProbeAt = this._lastRefreshProbeAt = 0;
            this._invalidateQuota();
            await this._persistChain;
            this._persistedSessionsLoaded = true;
            this.appliedSystemPromptByChat.clear();
            this.lastContextUsageByChat.clear();
            this.pendingKeepAlive.clear();
            this.diagnosticLogs.length = 0;
            this.promptSnapshots.clear();
            this._allowedReadDirs = [];
            await this.usageLedger?.clear();
            await cleanAccountDirs(this.dataDir, this.homeDir, this.workspaceDir);
            await this.ensureWorkspaceDir();
            await fs.unlink(this._resetMarker);
        } catch {
            throw Object.assign(new Error('旧账号数据未清理完成，已停止登录，请检查 ACP 目录或进程'), { statusCode: 503 });
        } finally {
            this._changingAccount = false;
        }
    }

    async authenticate(options = {}) {
        // 等待启动时的只读探测结束，再检查是否有其他操作。
        if (this.initPromise) await this.initPromise.catch(() => {});
        if (this._probePromise) await this._probePromise.catch(() => {});
        this._assertIdle();
        this._startingLogin = true;
        try {
            const method = String(options.methodId || 'oauth-personal').trim();
            if (!options.forceCodeFlow && this.authMethods.length && !this.authMethods.some(m => m.id === method)) {
                throw Object.assign(new Error('不支持的官方认证方式'), { statusCode: 400 });
            }
            // 代理异常时保留旧登录，禁止启动凭据交换或直连。
            if (this.proxy.enabled) await this.proxy.requireTunnel();
            if (this.managedAccount) await this._resetBeforeLogin();
            return await this._authenticate(options);
        } finally {
            this._startingLogin = false;
            this._loginProbe = false;
        }
    }

    startInteractiveLogin() {
        return this.authenticate({ forceCodeFlow: true });
    }

    async ensureConnected({ login = false } = {}) {
        if (this.managedAccount && fsSync.existsSync(this._resetMarker)) throw new Error('旧账号清理未完成，请重新登录');
        if (this._changingAccount || this.pendingLogin || (this._startingLogin && !login && !this._loginProbe)) throw new Error('正在切换 ACP 账号或代理');
        this.lastActivityAt = Date.now();
        if (this.disposed) throw new Error('ACP Runtime 已关闭');
        if (this.proxy.enabled && !login) {
            try { await this.proxy.requireTunnel(); }
            catch (error) { this._invalidateQuota(); throw error; }
        }
        if (this.initialized && this.isProcessAlive()) return;
        if (this.initPromise) return this.initPromise;

        this.initPromise = (async () => {
            this._cleanupProcessState(new Error('重新初始化 ACP Runtime'));
            await this._waitForRetiring();
            await this.ensureWorkspaceDir();

            let child;
            const hasLogFlag = this.args.some(arg => arg === '--log-file' || arg === '--cli_log_file' || String(arg).startsWith('--log-file=') || String(arg).startsWith('--cli_log_file='));
            const spawnArgs = this.logFilePath && !this.customArgsProvided && !hasLogFlag
                ? [...this.args, '--log-file', login ? os.devNull : this.logFilePath]
                : this.args;
            if (this.logFilePath) {
                try { await fs.writeFile(this.logFilePath, '', 'utf8'); } catch { }
            }
            try {
                child = spawn(this.binary, spawnArgs, {
                    cwd: this.workspaceDir,
                    env: this._buildChildEnv(),
                    stdio: ['pipe', 'pipe', 'pipe'],
                    windowsHide: true
                });
            } catch (error) {
                const err = new Error(`无法启动官方 Antigravity ACP Runtime (${this.binary}): ${error.message}`);
                err.code = error.code || 'ACP_SPAWN_FAILED';
                throw err;
            }

            this.child = child;
            this.stdoutBuffer = '';

            let spawnError = null;
            const spawnErrorPromise = new Promise((_, reject) => {
                child.once('error', (error) => {
                    spawnError = error;
                    const err = error.code === 'ENOENT'
                        ? Object.assign(new Error(`未检测到官方 Antigravity CLI（${this.binary}），请先在容器持久化目录安装官方 agy`), { code: 'ENOENT' })
                        : Object.assign(new Error(`Antigravity ACP Runtime 启动失败：${sanitizeLogText(error.message)}`), { code: error.code || 'ACP_SPAWN_FAILED' });
                    reject(err);
                });
            });

            const attachPipeErrorGuard = (stream, label) => {
                stream?.on('error', (error) => {
                    if (process.env.ST_ACP_DEBUG === '1') {
                        this.log(`[ST-ACP ${label} error]`, error?.code || sanitizeLogText(error?.message || 'stream error', 100));
                    }
                });
            };
            attachPipeErrorGuard(child.stdin, 'stdin');
            attachPipeErrorGuard(child.stdout, 'stdout');
            attachPipeErrorGuard(child.stderr, 'stderr');

            child.stdout.on('data', (chunk) => this._handleStdoutChunk(chunk));
            // stderr 可能在任意位置拆分凭据，不转发原始片段。
            child.stderr.resume();
            child.on('exit', (code, signal) => {
                if (this.child !== child) return;
                const reason = new Error(`Antigravity ACP Runtime 已退出 (code=${code ?? 'null'}, signal=${signal ?? 'null'})`);
                reason.code = 'ACP_PROCESS_EXITED';
                this.child = null;
                this.initialized = false;
                this._rejectAllPending(reason);
                this._markSessionsNeedsResume();
            });

            const initResult = await Promise.race([
                this._sendRequest('initialize', {
                    protocolVersion: PROTOCOL_VERSION,
                    clientCapabilities: {
                        fs: { readTextFile: false, writeTextFile: false },
                        terminal: false
                    },
                    clientInfo: CLIENT_INFO
                }, DEFAULT_INIT_TIMEOUT_MS),
                spawnErrorPromise
            ]);

            if (spawnError) throw spawnError;

            this.initialized = true;
            this.agentInfo = initResult?.agentInfo || { name: 'Antigravity ACP Server', version: '' };
            this.agentCapabilities = initResult?.agentCapabilities || {};
            this.authMethods = Array.isArray(initResult?.authMethods) ? initResult.authMethods : [];
            this.log(`[ST-ACP] 已连接 ${this.agentInfo.name || 'Antigravity ACP'} ${this.agentInfo.version || ''}`.trim());
        })();

        try {
            await this.initPromise;
        } catch (error) {
            this._cleanupProcessState(error);
            throw error;
        } finally {
            this.initPromise = null;
        }
    }

    _cleanupProcessState(reason) {
        if (this.child) {
            const old = this.child;
            this.child = null;
            this._trackRetiring(old);
            try { old.kill('SIGTERM'); } catch { }
            const forceKillTimer = setTimeout(() => {
                if (old.exitCode === null && old.signalCode == null) {
                    try { old.kill('SIGKILL'); } catch { }
                }
            }, 3000);
            forceKillTimer.unref?.();
        }
        this.initialized = false;
        this._rejectAllPending(reason);
        this._markSessionsNeedsResume();
    }

    _markSessionsNeedsResume() {
        for (const [key, entry] of this.sessions.entries()) {
            if (key.startsWith('aux::') || !entry?.sessionId || !entry.confirmedPrefixCount) {
                this.sessions.delete(key);
            } else {
                entry.busy = false;
                entry.needsResume = true;
            }
        }
    }

    _loadPersistedSessionsSync() {
        if (this._persistedSessionsLoaded) return;
        this._persistedSessionsLoaded = true;
        try {
            if (!fsSync.existsSync(this.sessionsFilePath)) return;
            const raw = fsSync.readFileSync(this.sessionsFilePath, 'utf8');
            const parsed = JSON.parse(raw);
            if (!parsed || typeof parsed !== 'object' || !parsed.sessions || typeof parsed.sessions !== 'object') return;
            const now = Date.now();
            const entries = Object.entries(parsed.sessions)
                .filter(([key, rec]) => (
                    key
                    && !key.startsWith('aux::')
                    && rec
                    && typeof rec === 'object'
                    && typeof rec.sessionId === 'string'
                    && rec.sessionId.trim()
                    && Number(rec.confirmedPrefixCount) > 0
                    && typeof rec.confirmedPrefixHash === 'string'
                    && rec.confirmedPrefixHash
                    && (now - (Number(rec.updatedAt) || 0) <= PERSISTED_SESSION_TTL_MS)
                ))
                .sort((a, b) => (Number(b[1].updatedAt) || 0) - (Number(a[1].updatedAt) || 0))
                .slice(0, MAX_PERSISTED_SESSIONS);

            for (const [key, rec] of entries) {
                if (this.sessions.has(key)) continue;
                const hashes = Array.isArray(rec.sentSystemNoteHashes)
                    ? rec.sentSystemNoteHashes.map(String).filter(Boolean).slice(-MAX_PERSISTED_NOTE_HASHES)
                    : [];
                const leadingHashes = Array.isArray(rec.leadingSystemHashes)
                    ? rec.leadingSystemHashes.map(String).filter(Boolean).slice(-MAX_PERSISTED_NOTE_HASHES)
                    : [];
                const shingles = Array.isArray(rec.lastAssistantShingles)
                    ? rec.lastAssistantShingles.map(String).filter(Boolean).slice(0, 128)
                    : [];
                const dialogueFingerprints = Array.isArray(rec.dialogueFingerprints)
                    ? rec.dialogueFingerprints
                        .filter(fp => fp && typeof fp === 'object' && typeof fp.role === 'string' && typeof fp.hash === 'string')
                        .slice(-120)
                        .map(fp => ({
                            role: String(fp.role),
                            hash: String(fp.hash).slice(0, 32),
                            looseHash: String(fp.looseHash || '').slice(0, 32)
                        }))
                    : [];
                this.sessions.set(key, {
                    sessionId: String(rec.sessionId).trim(),
                    systemHash: String(rec.systemHash || ''),
                    leadingSystemHashes: new Set(leadingHashes),
                    rolloverMarkerDigest: String(rec.rolloverMarkerDigest || ''),
                    modelId: String(rec.modelId || ''),
                    thoughtLevel: String(rec.thoughtLevel || ''),
                    confirmedPrefixCount: Number(rec.confirmedPrefixCount) || 0,
                    confirmedPrefixHash: String(rec.confirmedPrefixHash || ''),
                    historyNotes: Array.isArray(rec.historyNotes) ? rec.historyNotes : undefined,
                    confirmedInputCount: Number(rec.confirmedInputCount) || 0,
                    confirmedInputHash: String(rec.confirmedInputHash || ''),
                    lastAssistantLooseHash: String(rec.lastAssistantLooseHash || ''),
                    lastAssistantShingles: shingles,
                    lastAssistantName: String(rec.lastAssistantName || ''),
                    dialogueFingerprints,
                    sentSystemNoteHashes: new Set(hashes),
                    reuseTurnsSinceTrailingRefresh: Number(rec.reuseTurnsSinceTrailingRefresh) || 0,
                    lastContextUsed: Number(rec.lastContextUsed) || 0,
                    updatedAt: Number(rec.updatedAt) || now,
                    busy: false,
                    needsResume: true
                });
            }
        } catch {
            // 损坏的持久化索引忽略，自动退化为重建会话
        }
    }

    _persistSessions() {
        const snapshot = {};
        const now = Date.now();
        const valid = [...this.sessions.entries()]
            .filter(([key, entry]) => (
                key
                && !key.startsWith('aux::')
                && entry
                && entry.sessionId
                && entry.confirmedPrefixCount > 0
                && entry.confirmedPrefixHash
                && (now - (Number(entry.updatedAt) || now) <= PERSISTED_SESSION_TTL_MS)
            ))
            .sort((a, b) => (Number(b[1].updatedAt) || 0) - (Number(a[1].updatedAt) || 0))
            .slice(0, MAX_PERSISTED_SESSIONS);

        const trimNoteHashesPrioritized = (rawHashes) => {
            const list = rawHashes instanceof Set ? [...rawHashes] : (Array.isArray(rawHashes) ? rawHashes : []);
            if (list.length <= MAX_PERSISTED_NOTE_HASHES) return list;
            const blockHashes = [];
            const lineHashes = [];
            for (const h of list) {
                const s = String(h || '');
                if (!s) continue;
                if (s.startsWith('line:') || s.startsWith('sline:')) lineHashes.push(s);
                else blockHashes.push(s);
            }
            const keptBlocks = blockHashes.slice(0, MAX_PERSISTED_NOTE_HASHES);
            const remain = Math.max(0, MAX_PERSISTED_NOTE_HASHES - keptBlocks.length);
            return remain > 0 ? [...keptBlocks, ...lineHashes.slice(-remain)] : keptBlocks;
        };

        for (const [key, entry] of valid) {
            const hashes = trimNoteHashesPrioritized(entry.sentSystemNoteHashes);
            const leadingHashes = entry.leadingSystemHashes instanceof Set
                ? [...entry.leadingSystemHashes].slice(-MAX_PERSISTED_NOTE_HASHES)
                : (Array.isArray(entry.leadingSystemHashes) ? entry.leadingSystemHashes.slice(-MAX_PERSISTED_NOTE_HASHES) : []);
            const shingles = Array.isArray(entry.lastAssistantShingles)
                ? entry.lastAssistantShingles.slice(0, 128)
                : [];
            const dialogueFingerprints = Array.isArray(entry.dialogueFingerprints)
                ? entry.dialogueFingerprints.slice(-120)
                : [];
            snapshot[key] = {
                sessionId: entry.sessionId,
                systemHash: entry.systemHash || '',
                leadingSystemHashes: leadingHashes,
                rolloverMarkerDigest: entry.rolloverMarkerDigest || '',
                modelId: entry.modelId || '',
                thoughtLevel: entry.thoughtLevel || '',
                confirmedPrefixCount: entry.confirmedPrefixCount,
                confirmedPrefixHash: entry.confirmedPrefixHash,
                historyNotes: entry.historyNotes,
                confirmedInputCount: Number(entry.confirmedInputCount) || 0,
                confirmedInputHash: String(entry.confirmedInputHash || ''),
                lastAssistantLooseHash: String(entry.lastAssistantLooseHash || ''),
                lastAssistantShingles: shingles,
                lastAssistantName: String(entry.lastAssistantName || ''),
                dialogueFingerprints,
                sentSystemNoteHashes: hashes,
                reuseTurnsSinceTrailingRefresh: Number(entry.reuseTurnsSinceTrailingRefresh) || 0,
                lastContextUsed: Number(entry.lastContextUsed) || 0,
                updatedAt: Number(entry.updatedAt) || now
            };
        }

        const payload = JSON.stringify({ version: 1, sessions: snapshot });
        const target = this.sessionsFilePath;
        this._persistChain = this._persistChain.then(async () => {
            await fs.mkdir(path.dirname(target), { recursive: true });
            const tmp = `${target}.${crypto.randomUUID()}.tmp`;
            try {
                await fs.writeFile(tmp, payload, 'utf8');
                await fs.rename(tmp, target);
            } catch {
                await fs.unlink(tmp).catch(() => {});
            }
        }).catch(() => {});
        return this._persistChain;
    }

    _rejectAllPending(reason) {
        for (const [, pending] of this.pendingRequests.entries()) {
            clearTimeout(pending.timer);
            pending.reject(reason);
        }
        this.pendingRequests.clear();
        for (const [, turn] of this.activeTurnsBySession.entries()) {
            turn.onFatal?.(reason);
        }
        this.activeTurnsBySession.clear();
        this.activeTurnsById.clear();
    }

    _writeJsonRpc(payload) {
        if (!this.isProcessAlive() || !this.child?.stdin?.writable) {
            throw Object.assign(new Error('Antigravity ACP Runtime 未运行'), { code: 'ACP_NOT_RUNNING' });
        }
        this.child.stdin.write(`${JSON.stringify(payload)}\n`);
    }

    _sendNotification(method, params = {}) {
        this._writeJsonRpc({ jsonrpc: '2.0', method, params });
    }

    _sendRequest(method, params = {}, timeoutMs = DEFAULT_RPC_TIMEOUT_MS) {
        return new Promise((resolve, reject) => {
            const id = this.nextRpcId++;
            let timer = null;
            if (Number.isFinite(timeoutMs) && timeoutMs > 0) {
                timer = setTimeout(() => {
                    this.pendingRequests.delete(id);
                    const err = new Error(`ACP 请求超时（${method}）`);
                    err.name = 'TimeoutError';
                    err.code = 'ACP_TIMEOUT';
                    reject(err);
                }, timeoutMs);
            }
            this.pendingRequests.set(id, { resolve, reject, timer, method });
            try {
                this._writeJsonRpc({ jsonrpc: '2.0', id, method, params });
            } catch (error) {
                clearTimeout(timer);
                this.pendingRequests.delete(id);
                reject(error);
            }
        });
    }

    _handleStdoutChunk(chunk) {
        this.stdoutBuffer += chunk.toString('utf8');
        const lines = this.stdoutBuffer.split('\n');
        this.stdoutBuffer = lines.pop() || '';
        for (const rawLine of lines) {
            const line = rawLine.trim();
            if (!line) continue;
            let msg;
            try {
                msg = JSON.parse(line);
            } catch {
                continue;
            }
            this._handleRpcMessage(msg);
        }
    }

    _handleRpcMessage(msg) {
        if (!msg || typeof msg !== 'object') return;

        if (msg.id !== undefined && (msg.result !== undefined || msg.error !== undefined) && !msg.method) {
            const pending = this.pendingRequests.get(msg.id);
            if (!pending) return;
            clearTimeout(pending.timer);
            this.pendingRequests.delete(msg.id);
            if (msg.error) {
                const err = new Error(sanitizeLogText(msg.error.message || 'ACP Runtime 返回错误', 500));
                err.code = msg.error.code;
                err.data = msg.error.data;
                pending.reject(err);
            } else {
                pending.resolve(msg.result);
            }
            return;
        }

        // 合规与安全护栏：严禁执行本机文件/终端工具调用，全部拒绝。
        if (msg.id !== undefined && msg.method) {
            if (msg.method === 'session/request_permission') {
                this.log('[ST-ACP] 拦截并拒绝来自 Runtime 的工具权限请求（纯文本模式）');
                try {
                    this._writeJsonRpc({
                        jsonrpc: '2.0',
                        id: msg.id,
                        result: { outcome: { outcome: 'cancelled' } }
                    });
                } catch { }
                return;
            }
            try {
                this._writeJsonRpc({
                    jsonrpc: '2.0',
                    id: msg.id,
                    error: { code: -32601, message: `Method not supported: ${msg.method}` }
                });
            } catch { }
            return;
        }

        if (msg.method === 'session/update' && msg.params) {
            const sessionId = String(msg.params.sessionId || '');
            const update = msg.params.update;
            if (!sessionId || !update || typeof update !== 'object') return;

            if (update.sessionUpdate === 'config_option_update' && Array.isArray(update.configOptions)) {
                this.cachedConfigOptions = update.configOptions;
            }

            const turn = this.activeTurnsBySession.get(sessionId);
            if (turn) turn.onUpdate?.(update);
        }
    }

    _updateMetadataFromSession(sessionResult) {
        if (!sessionResult || typeof sessionResult !== 'object') return;
        const models = sessionResult.models?.availableModels;
        if (Array.isArray(models) && models.length) {
            this.cachedModels = models.map(item => ({
                id: String(item.modelId || item.id || '').trim(),
                modelId: String(item.modelId || item.id || '').trim(),
                name: String(item.name || item.modelId || item.id || '').trim()
            })).filter(item => item.id);
        }
        if (sessionResult.models?.currentModelId) {
            this.cachedCurrentModelId = String(sessionResult.models.currentModelId);
        }
        if (Array.isArray(sessionResult.configOptions) && sessionResult.configOptions.length) {
            this.cachedConfigOptions = sessionResult.configOptions;
        }
        const tier = sessionResult._meta?.antigravity?.tier;
        if (tier && typeof tier === 'object') {
            this.cachedTier = {
                id: String(tier.id || ''),
                name: String(tier.name || '')
            };
        }
        this.lastAuthOkAt = Date.now();
    }

    async _closeSessionQuietly(sessionId) {
        if (!sessionId || !this.isProcessAlive()) return;
        try {
            await this._sendRequest('session/close', { sessionId }, 5000);
        } catch {
            // ignore
        }
    }

    async _evictStaleSessions() {
        const now = Date.now();
        let mutated = false;
        for (const [key, entry] of this.sessions.entries()) {
            if (entry.busy) continue;
            const age = now - entry.updatedAt;
            if (age > PERSISTED_SESSION_TTL_MS) {
                this.sessions.delete(key);
                mutated = true;
                if (!entry.needsResume) {
                    await this._closeSessionQuietly(entry.sessionId);
                }
            } else if (!entry.needsResume && age > SESSION_IDLE_TTL_MS) {
                // 空闲超时先关闭活跃内存会话释放资源，但保留持久化索引以便 24 小时内 session/resume 复用缓存
                entry.needsResume = true;
                mutated = true;
                await this._closeSessionQuietly(entry.sessionId);
            }
        }
        const countLive = () => {
            let n = 0;
            for (const entry of this.sessions.values()) {
                if (!entry.needsResume) n += 1;
            }
            return n;
        };
        while (countLive() > MAX_CACHED_SESSIONS) {
            let oldestKey = '';
            let oldestAt = Infinity;
            for (const [key, entry] of this.sessions.entries()) {
                if (!entry.busy && !entry.needsResume && entry.updatedAt < oldestAt) {
                    oldestAt = entry.updatedAt;
                    oldestKey = key;
                }
            }
            if (!oldestKey) break;
            const evicted = this.sessions.get(oldestKey);
            this.sessions.delete(oldestKey);
            mutated = true;
            await this._closeSessionQuietly(evicted?.sessionId);
        }
        while (this.sessions.size > MAX_PERSISTED_SESSIONS) {
            let oldestKey = '';
            let oldestAt = Infinity;
            for (const [key, entry] of this.sessions.entries()) {
                if (!entry.busy && entry.updatedAt < oldestAt) {
                    oldestAt = entry.updatedAt;
                    oldestKey = key;
                }
            }
            if (!oldestKey) break;
            const evicted = this.sessions.get(oldestKey);
            this.sessions.delete(oldestKey);
            mutated = true;
            if (!evicted?.needsResume) {
                await this._closeSessionQuietly(evicted?.sessionId);
            }
        }
        if (mutated) {
            await this._persistSessions();
        }
    }

    _invalidateQuota() {
        this.cachedQuota = null;
        this.lastQuotaAt = 0;
        this._quotaPromise = null;
    }

    async _probeQuotaSummary({ force = false } = {}) {
        if (!this.enableUsageCli || this._changingAccount || this._startingLogin || this.pendingLogin || this._completingLogin) return null;
        if (this.managedAccount && fsSync.existsSync(this._resetMarker)) return null;
        const now = Date.now();
        if (!force && this.cachedQuota !== null && this.quotaCacheTtlMs > 0 && (now - this.lastQuotaAt < this.quotaCacheTtlMs)) {
            return this.cachedQuota;
        }
        if (this._quotaPromise) return this._quotaPromise;
        if (this.proxy.enabled) await this.proxy.requireTunnel();
        if (this._quotaPromise) return this._quotaPromise;
        const request = new Promise((resolve) => {
            execFile(this.binary, ['usage', '--json'], { timeout: 6000, cwd: this.workspaceDir, env: this._buildChildEnv(), windowsHide: true }, (error, stdout) => {
                if (this._quotaPromise !== request || error || !stdout) return resolve(null);
                try {
                    const parsed = JSON.parse(String(stdout).trim());
                    const groups = parsed?.command?.data?.groups;
                    if (!Array.isArray(groups)) return resolve(null);
                    const normalized = groups.map(group => ({
                        name: String(group?.name || ''),
                        buckets: (Array.isArray(group?.buckets) ? group.buckets : []).map(bucket => ({
                            id: String(bucket?.id || ''),
                            name: String(bucket?.name || ''),
                            window: String(bucket?.window || ''),
                            remainingFraction: normalizeQuotaFraction(bucket?.remaining_fraction),
                            resetTime: String(bucket?.reset_time || '')
                        }))
                    }));
                    this.cachedQuota = normalized;
                    this.lastQuotaAt = Date.now();
                    resolve(normalized);
                } catch {
                    resolve(null);
                }
            });
        }).finally(() => {
            if (this._quotaPromise === request) this._quotaPromise = null;
        });
        this._quotaPromise = request;
        return request;
    }

    async getStatus({ includeQuota = false, refreshModels = false, forceQuota = false } = {}) {
        this._loadPersistedSessionsSync();
        try {
            await this.ensureConnected();
        } catch (error) {
            const missing = error.code === 'ENOENT';
            return {
                ok: false,
                status: missing ? 'binary_missing' : 'error',
                installed: !missing,
                authenticated: false,
                binary: path.basename(this.binary),
                runtime: null,
                tier: null,
                authMethods: [],
                modelsCount: 0,
                activeSessions: this.sessions.size,
                quota: null,
                quotaSource: '',
                quotaCachedAt: 0,
                error: sanitizeLogText(error.message || '无法连接官方 Antigravity ACP Runtime')
            };
        }

        const now = Date.now();
        const minRefreshCooldown = Math.min(this.probeCooldownMs, 10_000);
        const allowRefresh = refreshModels && (!this._lastRefreshProbeAt || (now - this._lastRefreshProbeAt >= minRefreshCooldown));
        const cooldownExpired = !this.lastProbeAt || (now - this.lastProbeAt >= this.probeCooldownMs);
        const shouldProbeSession = allowRefresh || (!this.cachedModels.length && !this.lastAuthOkAt) || (!this.lastAuthOkAt && cooldownExpired);
        if (shouldProbeSession) {
            if (!this._probePromise) {
                this.lastProbeAt = now;
                if (allowRefresh) this._lastRefreshProbeAt = now;
                this._probePromise = (async () => {
                    const probe = await this._sendRequest('session/new', {
                        cwd: this.workspaceDir,
                        mcpServers: []
                    }, DEFAULT_RPC_TIMEOUT_MS);
                    this._updateMetadataFromSession(probe);
                    await this._closeSessionQuietly(probe?.sessionId);
                })().finally(() => {
                    this._probePromise = null;
                });
            }
            try {
                await this._probePromise;
            } catch (error) {
                if (isAuthError(error)) {
                    this.cachedModels = [];
                    this.cachedTier = null;
                    this.lastAuthOkAt = 0;
                    return {
                        ok: true,
                        status: 'unauthenticated',
                        installed: true,
                        authenticated: false,
                        binary: path.basename(this.binary),
                        runtime: this.agentInfo,
                        capabilities: {
                            image: Boolean(this.agentCapabilities?.promptCapabilities?.image),
                            systemPromptAppend: Boolean(this.agentCapabilities?._meta?.antigravity?.systemPrompt?.append),
                            logout: Boolean(this.agentCapabilities?.auth?.logout)
                        },
                        tier: null,
                        authMethods: this.authMethods,
                        modelsCount: 0,
                        activeSessions: this.sessions.size,
                        quota: null,
                        quotaSource: '',
                        quotaCachedAt: 0,
                        error: 'Google Antigravity 尚未登录或授权已过期，请点击登录完成官方授权。'
                    };
                }
                return {
                    ok: false,
                    status: 'error',
                    installed: true,
                    authenticated: false,
                    binary: path.basename(this.binary),
                    runtime: this.agentInfo,
                    tier: null,
                    authMethods: this.authMethods,
                    modelsCount: 0,
                    activeSessions: this.sessions.size,
                    quota: null,
                    quotaSource: '',
                    quotaCachedAt: 0,
                    error: sanitizeLogText(error.message || 'ACP Runtime 探测失败')
                };
            }
        }

        const quota = includeQuota ? await this._probeQuotaSummary({ force: Boolean(forceQuota || refreshModels) }) : null;
        return {
            ok: true,
            status: 'ready',
            installed: true,
            authenticated: true,
            binary: path.basename(this.binary),
            runtime: this.agentInfo,
            capabilities: {
                image: Boolean(this.agentCapabilities?.promptCapabilities?.image),
                systemPromptAppend: Boolean(this.agentCapabilities?._meta?.antigravity?.systemPrompt?.append),
                logout: Boolean(this.agentCapabilities?.auth?.logout)
            },
            tier: this.cachedTier,
            authMethods: this.authMethods,
            currentModelId: this.cachedCurrentModelId,
            modelsCount: this.cachedModels.length,
            activeSessions: this.sessions.size,
            quota,
            quotaSource: quota ? 'agy-usage-cli' : '',
            quotaCachedAt: quota ? this.lastQuotaAt : 0,
            error: ''
        };
    }

    cancelInteractiveLogin() {
        const pending = this.pendingLogin;
        if (!pending) return false;
        this.pendingLogin = null;
        clearTimeout(pending.timer);
        this._trackRetiring(pending.child);
        try { pending.child.kill(); } catch { }
        return true;
    }

    async _startInteractiveLogin() {
        this.cancelInteractiveLogin();
        if (this.child) {
            const old = this.child;
            this._cleanupProcessState(new Error('切换到官方授权码登录'));
            await waitForExit(old);
        }
        await this.ensureWorkspaceDir();

        const loginSessionId = crypto.randomUUID();
        const child = spawn(this.binary, this.loginArgs.length === 2 && this.loginArgs[0] === 'acp' && this.loginArgs[1] === '--login'
            ? [...this.loginArgs, '--log-file', os.devNull] : this.loginArgs, {
            cwd: this.workspaceDir,
            env: this._buildChildEnv(),
            stdio: ['pipe', 'pipe', 'pipe'],
            windowsHide: true
        });
        child.stdin?.on('error', () => {});
        child.stdout?.on('error', () => {});
        child.stderr?.on('error', () => {});

        let outputBuffer = '';
        let authUrl = '';
        let exited = false;
        let exitCode = null;
        let exitResolve;
        const exitPromise = new Promise((resolve) => { exitResolve = resolve; });

        const urlPromise = new Promise((resolve, reject) => {
            const startupTimer = setTimeout(() => {
                if (!authUrl) {
                    this._trackRetiring(child);
                    try { child.kill(); } catch { }
                    reject(new Error('启动官方 agy acp --login 超时，未获取到 Google 授权链接'));
                }
            }, 15000);

            const inspectText = (chunk) => {
                if (authUrl) return;
                outputBuffer += chunk.toString('utf8');
                const match = outputBuffer.match(/https:\/\/accounts\.google\.com\/[^\s"'<>]+/i);
                if (match) {
                    authUrl = match[0].trim();
                    outputBuffer = '';
                    clearTimeout(startupTimer);
                    resolve(authUrl);
                }
            };

            child.stdout.on('data', inspectText);
            child.stderr.on('data', inspectText);
            child.once('error', (error) => {
                clearTimeout(startupTimer);
                reject(error.code === 'ENOENT'
                    ? new Error(`未检测到官方 Antigravity CLI（${this.binary}），请先安装官方 agy`)
                    : new Error(`启动官方 agy acp --login 失败：${sanitizeLogText(error.message)}`));
            });
            child.once('exit', (code, signal) => {
                exited = true;
                exitCode = code;
                clearTimeout(startupTimer);
                exitResolve({ code, signal });
                if (this.pendingLogin?.id === loginSessionId) {
                    clearTimeout(this.pendingLogin.timer);
                    this.pendingLogin = null;
                }
                if (!authUrl) {
                    if (code === 0) {
                        resolve('');
                    } else {
                        reject(new Error(sanitizeLogText(`agy acp --login 异常退出 (code=${code ?? 'null'})`)));
                    }
                }
            });
        });

        const capturedUrl = await urlPromise;
        if (!capturedUrl && exited && exitCode === 0) {
            this._cleanupProcessState(new Error('刷新登录后的 ACP Runtime'));
            this._invalidateQuota();
            this._loginProbe = true;
            const status = await this.getStatus({ includeQuota: false, refreshModels: true });
            return { ok: status.authenticated, methodId: 'oauth-personal', status };
        }

        const ttlTimer = setTimeout(() => {
            if (this.pendingLogin?.id === loginSessionId) {
                this.cancelInteractiveLogin();
            }
        }, DEFAULT_HEADLESS_LOGIN_TTL_MS);

        this.pendingLogin = {
            id: loginSessionId,
            child,
            authUrl: capturedUrl,
            timer: ttlTimer,
            exitPromise
        };

        this.log('[ST-ACP] 已启动官方 agy acp --login 无浏览器授权码流程');
        return {
            ok: false,
            needsCodeInput: true,
            loginSessionId,
            authUrl: capturedUrl,
            message: '当前运行环境无桌面浏览器（Unraid / Docker），请打开下方官方链接完成 Google 登录，然后将页面显示的授权码或完整回调 URL 粘贴到下方提交。'
        };
    }

    async completeInteractiveLogin(options = {}) {
        if (this._completingLogin) throw Object.assign(new Error('正在提交授权'), { statusCode: 409 });
        this._completingLogin = true;
        try {
            return await this._completeInteractiveLogin(options);
        } finally {
            this._completingLogin = false;
        }
    }

    async _completeInteractiveLogin({ loginSessionId = '', codeOrUrl = '' } = {}) {
        const pending = this.pendingLogin;
        if (!pending) {
            throw Object.assign(new Error('没有进行中的官方授权流程，请重新点击「登录 Google Antigravity」'), { statusCode: 400 });
        }
        if (pending.id !== String(loginSessionId)) {
            throw Object.assign(new Error('授权会话已过期，请重新点击「登录 Google Antigravity」'), { statusCode: 400 });
        }
        const cleaned = String(codeOrUrl || '').replace(/[\r\n]+/g, '').trim();
        if (!cleaned) {
            throw Object.assign(new Error('请先粘贴 Google 授权页面返回的授权码或完整回调 URL'), { statusCode: 400 });
        }
        if (this.proxy.enabled) await this.proxy.requireTunnel();
        if (this.pendingLogin !== pending || !pending.child?.stdin?.writable) {
            this.cancelInteractiveLogin();
            throw Object.assign(new Error('官方登录进程已结束，请重新点击「登录 Google Antigravity」'), { statusCode: 400 });
        }

        pending.child.stdin.write(`${cleaned}\n`);
        try { pending.child.stdin.end(); } catch { }

        let timer;
        let outcome;
        try {
            outcome = await Promise.race([
                pending.exitPromise,
                new Promise((_, reject) => {
                    timer = setTimeout(() => reject(new Error('等待官方授权确认超时，请重试')), 30000);
                })
            ]);
        } finally {
            clearTimeout(timer);
            if (this.pendingLogin === pending) this.cancelInteractiveLogin();
        }
        if (outcome.code !== 0) {
            throw Object.assign(new Error('官方授权码校验失败，请重新获取授权链接并重试'), { statusCode: 401 });
        }

        this._cleanupProcessState(new Error('重新加载官方授权状态'));
        this.cachedModels = [];
        this.cachedTier = null;
        this._invalidateQuota();
        this.lastAuthOkAt = 0;
        this._lastRefreshProbeAt = 0;
        const status = await this.getStatus({ includeQuota: false, refreshModels: true });
        return {
            ok: Boolean(status.authenticated),
            status
        };
    }

    async _authenticate({ methodId = 'oauth-personal', forceCodeFlow = false } = {}) {
        if (forceCodeFlow) {
            return this._startInteractiveLogin();
        }
        await this.ensureConnected({ login: true });
        const chosen = String(methodId || 'oauth-personal').trim();
        if (this.authMethods.length && !this.authMethods.some(m => m.id === chosen)) {
            throw Object.assign(new Error(`不支持的官方认证方式：${chosen}`), { statusCode: 400 });
        }

        let authResult;
        try {
            authResult = await this._sendRequest('authenticate', { methodId: chosen }, DEFAULT_AUTH_TIMEOUT_MS);
        } catch (error) {
            if (isNoBrowserError(error) && (chosen === 'oauth-personal' || chosen === 'oauth-business')) {
                return this._startInteractiveLogin();
            }
            throw error;
        }
        // 认证进程不写原始日志，成功后为普通对话恢复运行时日志监测。
        if (this.managedAccount && !this.customArgsProvided) {
            const old = this.child;
            this._cleanupProcessState(new Error('刷新官方登录状态'));
            await waitForExit(old);
        }
        const tier = authResult?._meta?.antigravity?.tier;
        if (tier && typeof tier === 'object') {
            this.cachedTier = { id: String(tier.id || ''), name: String(tier.name || '') };
        }
        this._invalidateQuota();
        this._lastRefreshProbeAt = 0;
        this._loginProbe = true;
        const status = await this.getStatus({ includeQuota: false, refreshModels: true });
        return {
            ok: status.authenticated,
            methodId: chosen,
            status
        };
    }

    async logout() {
        this._assertIdle();
        await this.ensureConnected();
        for (const [, entry] of this.sessions.entries()) {
            if (!entry.needsResume) {
                await this._closeSessionQuietly(entry.sessionId);
            }
        }
        this.sessions.clear();
        await this._persistSessions();
        this.cachedModels = [];
        this.cachedConfigOptions = [];
        this.cachedTier = null;
        this.cachedCurrentModelId = '';
        this._invalidateQuota();
        this.lastAuthOkAt = 0;
        this._lastRefreshProbeAt = 0;

        try {
            await this._sendRequest('logout', {}, 15000);
        } catch (error) {
            if (!isAuthError(error)) throw error;
        }
        return { ok: true, authenticated: false };
    }

    async listModels({ refresh = false } = {}) {
        const status = await this.getStatus({ includeQuota: false, refreshModels: refresh || !this.cachedModels.length });
        if (!status.authenticated) {
            const err = new Error(status.error || '请先完成 Google Antigravity 账号授权');
            err.statusCode = status.status === 'unauthenticated' ? 401 : 503;
            err.acpStatus = status.status;
            throw err;
        }
        return {
            models: this.cachedModels,
            currentModelId: this.cachedCurrentModelId,
            configOptions: this.cachedConfigOptions,
            tier: this.cachedTier,
            runtime: this.agentInfo
        };
    }

    recordDiagnostic(level, category, summary, meta = {}) {
        const entry = {
            ts: Date.now(),
            level: ['info', 'warn', 'error'].includes(level) ? level : 'info',
            category: String(category || 'general').slice(0, 32),
            summary: sanitizeLogText(summary, 240),
            meta: meta && typeof meta === 'object' ? meta : {}
        };
        this.diagnosticLogs.push(entry);
        if (this.diagnosticLogs.length > 200) {
            this.diagnosticLogs.splice(0, this.diagnosticLogs.length - 200);
        }
        return entry;
    }

    getDiagnostics(limit = 100) {
        const safeLimit = Math.max(1, Math.min(200, Math.floor(Number(limit) || 100)));
        return this.diagnosticLogs.slice(-safeLimit).reverse();
    }

    clearDiagnostics() {
        this.diagnosticLogs = [];
    }

    _storePromptSnapshot(snapshot) {
        if (!snapshot?.turnId) return;
        this.promptSnapshots.set(snapshot.turnId, snapshot);
        while (this.promptSnapshots.size > 30) {
            const oldestKey = this.promptSnapshots.keys().next().value;
            if (!oldestKey) break;
            this.promptSnapshots.delete(oldestKey);
        }
    }

    getPromptSnapshot(turnId = '') {
        if (turnId) {
            return this.promptSnapshots.get(String(turnId)) || null;
        }
        const all = [...this.promptSnapshots.values()];
        return all.length ? all[all.length - 1] : null;
    }

    listPromptSnapshots(limit = 20) {
        const safeLimit = Math.max(1, Math.min(30, Math.floor(Number(limit) || 20)));
        return [...this.promptSnapshots.values()]
            .slice(-safeLimit)
            .reverse()
            .map(s => ({
                turnId: s.turnId,
                ts: s.ts,
                conversationKey: s.conversationKey,
                modelId: s.modelId,
                mode: s.mode,
                reuseReason: s.reuseReason,
                rawInputBytes: s.rawInputBytes,
                sentBytes: s.sentBytes,
                savedPct: s.savedPct,
                chunkCount: s.chunkCount,
                tailReminderTriggered: s.tailReminderTriggered
            }));
    }

    setKeepAlive(conversationKey, enabled) {
        const key = String(conversationKey || '').trim().slice(0, 160);
        if (!key || key.startsWith('aux::')) throw new Error('请选择有效的聊天');
        if (enabled) this.pendingKeepAlive.add(key);
        else this.pendingKeepAlive.delete(key);
        return { ok: true, keepAlivePending: this.pendingKeepAlive.has(key) };
    }

    getSessionInfo(conversationKey = '') {
        this._loadPersistedSessionsSync();
        const key = String(conversationKey || '').trim().slice(0, 160);
        const entry = key ? this.sessions.get(key) : null;
        const layerState = this.promptLayersStore.getState(key);
        const appliedSys = key ? this.appliedSystemPromptByChat.get(key) : undefined;
        const desiredSys = String(layerState.effective?.systemPrompt || '').trim();
        const needsSessionRefresh = Boolean(
            entry?.sessionId
            && appliedSys !== undefined
            && appliedSys !== desiredSys
        );
        return {
            chatKey: key,
            hasSession: Boolean(entry?.sessionId),
            sessionId: entry?.sessionId || '',
            modelId: entry?.modelId || this.cachedCurrentModelId || '',
            thoughtLevel: entry?.thoughtLevel || '',
            lastTurnAt: Number(entry?.updatedAt) || 0,
            lastContextUsed: Number(entry?.lastContextUsed) || 0,
            keepAlivePending: this.pendingKeepAlive.has(key),
            lastContextUsage: (entry && key && this.lastContextUsageByChat.get(key)) || null,
            needsSessionRefresh,
            nextTailPending: Boolean(layerState.nextTailPending),
            chatLayerMode: layerState.chatMode
        };
    }

    async _syncReadWhitelist(allowedReadDirs = []) {
        const dirs = Array.isArray(allowedReadDirs) ? allowedReadDirs.map(d => path.resolve(String(d))) : [];
        this._allowedReadDirs = dirs;
        const whitelistPath = path.join(this.workspaceDir, '.agents', 'read-whitelist.json');
        try {
            await fs.mkdir(path.dirname(whitelistPath), { recursive: true });
            await fs.writeFile(whitelistPath, JSON.stringify({ allowedReadDirs: dirs }) + '\n', 'utf8');
        } catch {
            // ignore
        }
    }

    async resetSession(conversationKey = '') {
        this._loadPersistedSessionsSync();
        const key = String(conversationKey || '').trim();
        let closed = 0;
        if (key) {
            const entry = this.sessions.get(key);
            this.appliedSystemPromptByChat.delete(key);
            this.lastContextUsageByChat.delete(key);
            this.pendingKeepAlive.delete(key);
            this.promptLayersStore.resetTailTurnCounter(key);
            if (entry) {
                this.sessions.delete(key);
                if (!entry.needsResume) {
                    await this._closeSessionQuietly(entry.sessionId);
                }
                closed = 1;
            }
        } else {
            this.appliedSystemPromptByChat.clear();
            this.lastContextUsageByChat.clear();
            this.pendingKeepAlive.clear();
            for (const [k, entry] of this.sessions.entries()) {
                if (entry.busy) continue;
                this.sessions.delete(k);
                if (!entry.needsResume) {
                    await this._closeSessionQuietly(entry.sessionId);
                }
                closed += 1;
            }
        }
        if (closed > 0) {
            await this._persistSessions();
        }
        return { ok: true, closed };
    }

    cancelTurn(turnId) {
        const turn = this.activeTurnsById.get(String(turnId || ''));
        if (!turn) return false;
        turn.cancel?.();
        return true;
    }

    async _createConfiguredSession({ systemPrompt, model, reasoningEffort }) {
        const params = {
            cwd: this.workspaceDir,
            mcpServers: []
        };
        if (systemPrompt && this.agentCapabilities?._meta?.antigravity?.systemPrompt?.append !== false) {
            params._meta = {
                antigravity: {
                    systemPrompt: { append: systemPrompt }
                }
            };
        }
        const created = await this._sendRequest('session/new', params, DEFAULT_RPC_TIMEOUT_MS);
        this._updateMetadataFromSession(created);
        const sessionId = String(created?.sessionId || '');
        if (!sessionId) throw new Error('ACP Runtime 未返回有效的 sessionId');

        const applied = await this._applyModelAndThought(sessionId, {
            model,
            reasoningEffort,
            currentModelId: created?.models?.currentModelId || '',
            configOptions: created?.configOptions || this.cachedConfigOptions
        });

        return {
            sessionId,
            modelId: applied.modelId,
            thoughtLevel: applied.thoughtLevel
        };
    }

    async _applyModelAndThought(sessionId, {
        model,
        reasoningEffort,
        currentModelId = '',
        currentThoughtLevel = '',
        configOptions = [],
        forceSetModel = false
    }) {
        const { targetModelId, targetThoughtLevel } = resolveAcpModelAndThought({
            model,
            reasoningEffort,
            availableModels: this.cachedModels,
            configOptions: configOptions.length ? configOptions : this.cachedConfigOptions
        });

        let activeModelId = currentModelId || this.cachedCurrentModelId;
        if (targetModelId && (forceSetModel || targetModelId !== activeModelId)) {
            await this._sendRequest('session/set_model', {
                sessionId,
                modelId: targetModelId
            }, DEFAULT_RPC_TIMEOUT_MS);
            activeModelId = targetModelId;
        }

        let activeThoughtLevel = String(currentThoughtLevel || '');
        if (targetThoughtLevel && (forceSetModel || targetThoughtLevel !== activeThoughtLevel)) {
            try {
                const res = await this._sendRequest('session/set_config_option', {
                    sessionId,
                    configId: 'thought_level',
                    value: targetThoughtLevel
                }, DEFAULT_RPC_TIMEOUT_MS);
                if (Array.isArray(res?.configOptions)) {
                    this.cachedConfigOptions = res.configOptions;
                }
                activeThoughtLevel = targetThoughtLevel;
            } catch {
                // 模型不支持该档位时沿用 Runtime 默认
            }
        }

        return { modelId: activeModelId, thoughtLevel: activeThoughtLevel };
    }

    async runChatTurn({
        turnId = crypto.randomUUID(),
        conversationKey = 'default',
        model = '',
        messages = [],
        reasoningEffort = '',
        assistantName = '',
        resetSession = false,
        sessionPolicy = 'incremental',
        deduplicateTrailingNotes = false,
        trailingDedupMode = '',
        trailingRefreshInterval = 0,
        bodyTarget = 0,
        forceRefreshTrailing = false,
        compatAssistantPrefill = false,
        expandedToolItems = null,
        timeoutMs = DEFAULT_CHAT_IDLE_TIMEOUT_MS,
        signal = null,
        onEvent = null
    }) {
        const key = String(conversationKey || 'default').trim().slice(0, 160) || 'default';
        if (this._inFlightConversations.has(key) || this.sessions.get(key)?.busy) {
            throw Object.assign(new Error('当前对话已有正在生成的 ACP 请求，请等待完成或先点击停止生成'), { statusCode: 409 });
        }

        this._inFlightConversations.add(key);
        this._pendingTurns += 1;

        const prevTurn = this._turnQueue;
        let releaseQueue;
        this._turnQueue = new Promise((resolve) => { releaseQueue = resolve; });

        try {
            await prevTurn;
            if (signal?.aborted) {
                const abortErr = new Error('已停止生成');
                abortErr.name = 'AbortError';
                abortErr.cancelled = true;
                throw abortErr;
            }

            this._loadPersistedSessionsSync();
            await this.ensureConnected();
            await this._evictStaleSessions();

            const existing = this.sessions.get(key) || null;
            if (existing?.busy) {
                throw Object.assign(new Error('当前对话已有正在生成的 ACP 请求，请等待完成或先点击停止生成'), { statusCode: 409 });
            }

            // 同步三层提示词（AGENTS.md / systemPrompt / 尾部提醒）与只读工具提示词库
            const isAuxKey = key.startsWith('aux::');
            const target = isAuxKey ? 0 : normalizeBodyTarget(bodyTarget);
            const bodyOnly = !isAuxKey && sessionPolicy === 'incremental';
            const layerSync = !isAuxKey
                ? await this.promptLayersStore.syncWorkspace(this.workspaceDir, key, { expandedToolItems })
                : { changed: false, toolGuardrailMode: 'none', hasTools: false, systemPromptAppend: '', allowedReadDirs: [] };
            await this._syncReadWhitelist(layerSync.allowedReadDirs);
            const effectiveLayerProfile = !isAuxKey ? this.promptLayersStore.getEffectiveProfile(key) : null;
            const desiredCustomSysPrompt = String(effectiveLayerProfile?.systemPrompt || '').trim();

            const willLikelyBeFresh = Boolean(resetSession || sessionPolicy === 'stateless' || !existing?.sessionId);
            const tailReminder = !isAuxKey
                ? this.promptLayersStore.resolveTailReminderForTurn(key, { isFreshSession: willLikelyBeFresh })
                : { triggered: false, reason: '', content: '', includeFullPreset: false };

            const keepAlivePending = this.pendingKeepAlive.has(key);
            const buildTurnPlan = ({ prevSession = existing, forceReset = Boolean(resetSession) } = {}) => planAcpTurn({
                messages,
                previousSession: prevSession,
                resetSession: forceReset,
                sessionPolicy,
                deduplicateTrailingNotes: Boolean(deduplicateTrailingNotes),
                trailingDedupMode,
                trailingRefreshInterval,
                tailReminderContent: tailReminder.content,
                bodyTarget: target,
                bodyOnly,
                forceRefreshTrailing: Boolean(forceRefreshTrailing || tailReminder.includeFullPreset || keepAlivePending),
                compatAssistantPrefill: Boolean(compatAssistantPrefill)
            });

            const plan = buildTurnPlan();

            const executeWithPlan = async (currentPlan) => {
                let sessionId = currentPlan.sessionId;
                let sessionReused = currentPlan.mode === 'reuse';
                let sessionResumed = false;
                let activeModelId = existing?.modelId || '';
                let activeThoughtLevel = existing?.thoughtLevel || '';

                if (sessionReused) {
                    const effectiveModel = model || existing?.modelId || '';
                    const effectiveEffort = reasoningEffort || existing?.thoughtLevel || '';
                    if (existing?.needsResume) {
                        try {
                            const resumed = await this._sendRequest('session/resume', {
                                sessionId,
                                cwd: this.workspaceDir,
                                mcpServers: []
                            }, DEFAULT_RPC_TIMEOUT_MS);
                            this._updateMetadataFromSession(resumed);
                            const applied = await this._applyModelAndThought(sessionId, {
                                model: effectiveModel,
                                reasoningEffort: effectiveEffort,
                                currentModelId: resumed?.models?.currentModelId || '',
                                configOptions: resumed?.configOptions || this.cachedConfigOptions,
                                forceSetModel: true
                            });
                            activeModelId = applied.modelId;
                            activeThoughtLevel = applied.thoughtLevel;
                            sessionResumed = true;
                        } catch (error) {
                            if (isAuthError(error)) throw error;
                            this.log(`[ST-ACP] session/resume 失败，回退重建新会话: ${sanitizeLogText(error?.message || error, 180)}`);
                            this.sessions.delete(key);
                            this._persistSessions().catch(() => {});
                            sessionReused = false;
                            currentPlan = buildTurnPlan({ prevSession: null, forceReset: true });
                        }
                    } else {
                        try {
                            const applied = await this._applyModelAndThought(sessionId, {
                                model: effectiveModel,
                                reasoningEffort: effectiveEffort,
                                currentModelId: activeModelId,
                                currentThoughtLevel: activeThoughtLevel,
                                configOptions: this.cachedConfigOptions
                            });
                            activeModelId = applied.modelId;
                            activeThoughtLevel = applied.thoughtLevel;
                        } catch (error) {
                            if (isSessionNotFoundError(error)) {
                                this.sessions.delete(key);
                                this._persistSessions().catch(() => {});
                                sessionReused = false;
                                currentPlan = buildTurnPlan({ prevSession: null, forceReset: true });
                            } else {
                                throw error;
                            }
                        }
                    }
                }

                const primaryPromptText = typeof currentPlan.promptBlocks?.[0]?.text === 'string'
                    ? currentPlan.promptBlocks[0].text
                    : '';
                const chunkPlan = planAcpPromptChunks(primaryPromptText);
                if (chunkPlan.status === 'rejected') {
                    throw Object.assign(new Error(chunkPlan.message), {
                        statusCode: chunkPlan.statusCode || 413,
                        code: chunkPlan.code || ACP_PROMPT_TOO_LARGE_ERROR_CODE
                    });
                }
                const chunkCount = chunkPlan.status === 'chunked' ? chunkPlan.chunkCount : 1;

                if (!sessionReused) {
                    this.lastContextUsageByChat.delete(key);
                    if (existing?.sessionId && this.sessions.has(key)) {
                        this.sessions.delete(key);
                        if (!existing.needsResume) {
                            await this._closeSessionQuietly(existing.sessionId);
                        }
                    }
                    const baseSessionSysPrompt = currentPlan.sessionSystemPrompt !== undefined
                        ? currentPlan.sessionSystemPrompt
                        : currentPlan.systemPrompt;
                    const sessionSysPrompt = [
                        String(baseSessionSysPrompt || '').trim(),
                        String(layerSync.systemPromptAppend || '').trim()
                    ].filter(Boolean).join('\n\n');
                    const created = await this._createConfiguredSession({
                        systemPrompt: sessionSysPrompt,
                        model,
                        reasoningEffort
                    });
                    sessionId = created.sessionId;
                    activeModelId = created.modelId;
                    activeThoughtLevel = created.thoughtLevel;
                    if (!isAuxKey) {
                        this.appliedSystemPromptByChat.set(key, desiredCustomSysPrompt);
                    }
                } else if (!isAuxKey && !this.appliedSystemPromptByChat.has(key)) {
                    this.appliedSystemPromptByChat.set(key, desiredCustomSysPrompt);
                }

                if (!isAuxKey) {
                    this._storePromptSnapshot({
                        turnId,
                        ts: Date.now(),
                        conversationKey: key,
                        modelId: activeModelId || model || '',
                        mode: sessionReused ? (sessionResumed ? 'resumed' : 'reused') : 'fresh',
                        reuseReason: currentPlan.reuseReason || '',
                        rawInputBytes: Number(currentPlan.diffStats?.rawInputBytes) || 0,
                        sentBytes: Number(currentPlan.diffStats?.sentBytes) || 0,
                        savedPct: Number(currentPlan.diffStats?.savedPct) || 0,
                        chunkCount,
                        tailReminderTriggered: Boolean(tailReminder.triggered),
                        promptText: primaryPromptText.slice(0, 60_000)
                    });
                    this.recordDiagnostic('info', 'turn', `发起生成 mode=${sessionReused ? (sessionResumed ? 'resumed' : 'reused') : 'fresh'} reason=${currentPlan.reuseReason || '-'}`, {
                        model: activeModelId || model || '',
                        savedPct: Number(currentPlan.diffStats?.savedPct) || 0,
                        sentBytes: Number(currentPlan.diffStats?.sentBytes) || 0,
                        chunkCount,
                        tailReminder: Boolean(tailReminder.triggered)
                    });
                }

                const previousContextUsed = sessionReused ? (Number(existing?.lastContextUsed) || 0) : 0;
                const confirmedPrefixCountForEstimate = sessionReused ? (existing?.confirmedPrefixCount || 0) : 0;
                const sessionEntry = {
                    sessionId,
                    systemHash: currentPlan.systemHash,
                    leadingSystemHashes: currentPlan.leadingSystemHashes instanceof Set
                        ? new Set(currentPlan.leadingSystemHashes)
                        : new Set(currentPlan.leadingSystemHashes || []),
                    rolloverMarkerDigest: String(currentPlan.rolloverMarkerDigest || ''),
                    modelId: activeModelId,
                    thoughtLevel: activeThoughtLevel,
                    confirmedPrefixCount: confirmedPrefixCountForEstimate,
                    confirmedPrefixHash: sessionReused ? (existing?.confirmedPrefixHash || '') : '',
                    historyNotes: sessionReused ? existing?.historyNotes : undefined,
                    confirmedInputCount: sessionReused ? (Number(existing?.confirmedInputCount) || 0) : 0,
                    confirmedInputHash: sessionReused ? (existing?.confirmedInputHash || '') : '',
                    lastAssistantLooseHash: sessionReused ? (existing?.lastAssistantLooseHash || '') : '',
                    lastAssistantShingles: sessionReused && Array.isArray(existing?.lastAssistantShingles)
                        ? existing.lastAssistantShingles.slice(0, 128)
                        : [],
                    lastAssistantName: sessionReused ? (existing?.lastAssistantName || '') : '',
                    dialogueFingerprints: sessionReused && Array.isArray(existing?.dialogueFingerprints)
                        ? existing.dialogueFingerprints.slice(-120)
                        : [],
                    sentSystemNoteHashes: sessionReused
                        ? (existing?.sentSystemNoteHashes instanceof Set
                            ? new Set(existing.sentSystemNoteHashes)
                            : new Set(existing?.sentSystemNoteHashes || []))
                        : new Set(),
                    reuseTurnsSinceTrailingRefresh: sessionReused ? (Number(existing?.reuseTurnsSinceTrailingRefresh) || 0) : 0,
                    lastContextUsed: previousContextUsed,
                    updatedAt: Date.now(),
                    busy: true,
                    needsResume: false
                };
                this.sessions.set(key, sessionEntry);

                onEvent?.({
                    type: 'session',
                    turnId,
                    sessionId,
                    reused: sessionReused,
                    resumed: sessionResumed,
                    modelId: activeModelId,
                    ...(chunkPlan.status === 'chunked'
                        ? { chunked: { totalBytes: chunkPlan.totalBytes, chunkCount: chunkPlan.chunkCount } }
                        : {})
                });

                let fullText = '';
                const summaryFilter = createSummaryFilter();
                const emitVisible = text => {
                    if (!text) return;
                    fullText += text;
                    onEvent?.({ type: 'text', text });
                };
                let fullReasoning = '';
                let softErrorText = '';
                let lastContextUsage = null;
                let cancelSent = false;
                let timedOut = false;
                let idleTimer = null;
                let cancelGraceTimer = null;
                let logWatchTimer = null;
                let forceSettlePrompt = null;
                let logStartOffset = 0;
                if (this.logFilePath) {
                    try { logStartOffset = fsSync.statSync(this.logFilePath).size; } catch { logStartOffset = 0; }
                }
                const idleLimit = Math.max(5000, Number(timeoutMs) || DEFAULT_CHAT_IDLE_TIMEOUT_MS);

                const sendCancel = () => {
                    if (cancelSent) return;
                    cancelSent = true;
                    try {
                        this._sendNotification('session/cancel', { sessionId });
                    } catch { }
                    clearTimeout(cancelGraceTimer);
                    cancelGraceTimer = setTimeout(() => {
                        forceSettlePrompt?.({ stopReason: 'cancelled', _forcedCancel: true });
                    }, this.cancelGraceTimeoutMs);
                };

                const touchIdleTimer = () => {
                    clearTimeout(idleTimer);
                    idleTimer = setTimeout(() => {
                        timedOut = true;
                        sendCancel();
                    }, idleLimit);
                };

                const onAbort = () => sendCancel();
                if (signal?.aborted) sendCancel();
                else signal?.addEventListener('abort', onAbort, { once: true });

                const turnRecord = {
                    turnId,
                    sessionId,
                    suppressOutput: false,
                    cancel: sendCancel,
                    onUpdate: (update) => {
                        touchIdleTimer();
                        const kind = update?.sessionUpdate;
                        if (kind === 'agent_message_chunk') {
                            const text = typeof update.content?.text === 'string' ? update.content.text : '';
                            if (text) {
                                if (!fullText && !softErrorText && ACP_SOFT_ERROR_RE.test(text)) {
                                    softErrorText = text.trim();
                                    sendCancel();
                                    return;
                                }
                                if (softErrorText) {
                                    if (softErrorText.length < 400) softErrorText += text;
                                    return;
                                }
                                if (turnRecord.suppressOutput) return;
                                emitVisible(isAuxKey ? text : summaryFilter.push(text));
                            }
                        } else if (kind === 'agent_thought_chunk') {
                            if (turnRecord.suppressOutput) return;
                            const text = typeof update.content?.text === 'string' ? update.content.text : '';
                            if (text) {
                                fullReasoning += text;
                                onEvent?.({ type: 'thought', text });
                            }
                        } else if (kind === 'usage_update') {
                            lastContextUsage = {
                                used: Number(update.used) || 0,
                                size: Number(update.size) || 0
                            };
                            onEvent?.({
                                type: 'context_usage',
                                used: lastContextUsage.used,
                                size: lastContextUsage.size
                            });
                        }
                    }
                };

                this.activeTurnsBySession.set(sessionId, turnRecord);
                this.activeTurnsById.set(turnId, turnRecord);
                touchIdleTimer();

                if (this.logFilePath) {
                    logWatchTimer = setInterval(() => {
                        if (softErrorText || cancelSent) return;
                        try {
                            const stat = fsSync.statSync(this.logFilePath);
                            if (stat.size <= logStartOffset) return;
                            const readLen = Math.min(stat.size - logStartOffset, 65536);
                            const fd = fsSync.openSync(this.logFilePath, 'r');
                            const buf = Buffer.alloc(readLen);
                            try {
                                fsSync.readSync(fd, buf, 0, readLen, stat.size - readLen);
                            } finally {
                                fsSync.closeSync(fd);
                            }
                            const delta = buf.toString('utf8');
                            const signalHit = detectAcpLogAbortSignal(delta, { allowSafetyCheck: !fullText });
                            if (signalHit) {
                                softErrorText = signalHit.message;
                                this.log(`[ST-ACP upstream] 检测到 ${signalHit.kind}，快速中止避免重试循环`);
                                sendCancel();
                            }
                        } catch {
                            // ignore
                        }
                    }, this.logWatchIntervalMs);
                }

                try {
                    const forceCancelPromise = new Promise((resolve) => {
                        forceSettlePrompt = resolve;
                    });
                    const sendSinglePrompt = async (blocks) => {
                        const promptRpcPromise = this._sendRequest('session/prompt', {
                            sessionId,
                            prompt: blocks
                        }, 0);
                        promptRpcPromise.catch(() => {});
                        const res = await Promise.race([promptRpcPromise, forceCancelPromise]);

                        if (res?._forcedCancel) {
                            this.log('[ST-ACP] Runtime 未在宽限期内响应 session/cancel，强制回收子进程');
                            this._cleanupProcessState(new Error('ACP Runtime 取消超时，已强制回收进程'));
                        }

                        if (softErrorText) {
                            throw classifyAcpSoftError(softErrorText);
                        }

                        if (timedOut) {
                            const err = new Error('Antigravity ACP 响应超时，请稍后重试');
                            err.name = 'TimeoutError';
                            err.statusCode = 504;
                            throw err;
                        }

                        const reason = String(res?.stopReason || 'end_turn');
                        if (reason === 'cancelled' || cancelSent || signal?.aborted) {
                            this.sessions.delete(key);
                            this._persistSessions().catch(() => {});
                            await this._closeSessionQuietly(sessionId);
                            const partialUsage = resolveTurnUsage({
                                rawUsage: res?.usage,
                                sessionReused,
                                previousContextUsed,
                                systemPrompt: currentPlan.systemPrompt,
                                sessionSystemPrompt: currentPlan.sessionSystemPrompt,
                                promptBlocks: currentPlan.promptBlocks,
                                prefixEntries: currentPlan.dialogueEntries.slice(0, confirmedPrefixCountForEstimate),
                                outputText: fullText,
                                reasoningText: fullReasoning
                            });
                            const abortErr = new Error('已停止生成');
                            abortErr.name = 'AbortError';
                            abortErr.cancelled = true;
                            abortErr.partial = {
                                sessionId,
                                sessionReused,
                                sessionResumed,
                                modelId: activeModelId,
                                chunkCount,
                                contextUsage: lastContextUsage,
                                content: fullText,
                                reasoning: fullReasoning,
                                usage: partialUsage,
                                stopReason: 'cancelled'
                            };
                            throw abortErr;
                        }
                        return res;
                    };

                    let promptResult;
                    if (chunkPlan.status === 'chunked') {
                        this.log(`[ST-ACP] 上下文 ${Math.round(chunkPlan.totalBytes / 1024)} KB 触发语义分片，共 ${chunkPlan.chunkCount} 片`);
                        for (let i = 0; i < chunkPlan.chunks.length - 1; i += 1) {
                            turnRecord.suppressOutput = true;
                            await sendSinglePrompt([{ type: 'text', text: chunkPlan.chunks[i].framedText }]);
                        }
                        turnRecord.suppressOutput = false;
                        const finalChunk = chunkPlan.chunks[chunkPlan.chunks.length - 1];
                        const finalBlocks = [
                            { type: 'text', text: finalChunk.framedText },
                            ...currentPlan.promptBlocks.slice(1)
                        ];
                        promptResult = await sendSinglePrompt(finalBlocks);
                    } else {
                        turnRecord.suppressOutput = false;
                        promptResult = await sendSinglePrompt(currentPlan.promptBlocks);
                    }

                    const stopReason = String(promptResult?.stopReason || 'end_turn');
                    emitVisible(summaryFilter.finish());
                    const usage = resolveTurnUsage({
                        rawUsage: promptResult?.usage,
                        sessionReused,
                        previousContextUsed,
                        systemPrompt: currentPlan.systemPrompt,
                        sessionSystemPrompt: currentPlan.sessionSystemPrompt,
                        promptBlocks: currentPlan.promptBlocks,
                        prefixEntries: currentPlan.dialogueEntries.slice(0, confirmedPrefixCountForEstimate),
                        outputText: fullText,
                        reasoningText: fullReasoning
                    });
                    if (usage && !isAuxKey) {
                        usage.body_han = countBodyHan(fullText);
                        usage.body_target = target;
                    }
                    if (usage) onEvent?.({ type: 'usage', usage });

                    if (keepAlivePending) this.pendingKeepAlive.delete(key);
                    if (isAuxKey || sessionPolicy === 'stateless') {
                        this.sessions.delete(key);
                        if (!isAuxKey) {
                            this.promptLayersStore.commitTailReminderTurn(key, tailReminder, { isFreshSession: true });
                            await this._persistSessions();
                        }
                        await this._closeSessionQuietly(sessionId);
                    } else {
                        const nextPrefix = computeNextConfirmedPrefix({
                            dialogueEntries: currentPlan.dialogueEntries,
                            assistantText: bodyOnly ? extractStoryBody(fullText) : fullText,
                            assistantName
                        });
                        sessionEntry.historyNotes = nextPrefix.historyNotes;
                        sessionEntry.confirmedPrefixCount = nextPrefix.confirmedPrefixCount;
                        sessionEntry.confirmedPrefixHash = nextPrefix.confirmedPrefixHash;
                        sessionEntry.confirmedInputCount = nextPrefix.confirmedInputCount;
                        sessionEntry.confirmedInputHash = nextPrefix.confirmedInputHash;
                        sessionEntry.lastAssistantLooseHash = nextPrefix.lastAssistantLooseHash;
                        sessionEntry.lastAssistantShingles = nextPrefix.lastAssistantShingles;
                        sessionEntry.lastAssistantName = nextPrefix.lastAssistantName;
                        sessionEntry.dialogueFingerprints = nextPrefix.dialogueFingerprints;
                        sessionEntry.leadingSystemHashes = currentPlan.leadingSystemHashes instanceof Set
                            ? currentPlan.leadingSystemHashes
                            : new Set(currentPlan.leadingSystemHashes || []);
                        sessionEntry.rolloverMarkerDigest = String(currentPlan.rolloverMarkerDigest || '');
                        sessionEntry.sentSystemNoteHashes = currentPlan.sentSystemNoteHashes instanceof Set
                            ? currentPlan.sentSystemNoteHashes
                            : new Set(currentPlan.sentSystemNoteHashes || []);
                        sessionEntry.reuseTurnsSinceTrailingRefresh = Number(currentPlan.reuseTurnsSinceTrailingRefresh) || 0;
                        sessionEntry.lastContextUsed = Number(lastContextUsage?.used)
                            || ((Number(usage?.prompt_tokens || 0) + Number(usage?.completion_tokens || 0)))
                            || previousContextUsed;
                        if (lastContextUsage && lastContextUsage.size > 0) {
                            this.lastContextUsageByChat.set(key, lastContextUsage);
                        }
                        sessionEntry.updatedAt = Date.now();
                        sessionEntry.busy = false;
                        sessionEntry.needsResume = false;
                        this.promptLayersStore.commitTailReminderTurn(key, tailReminder, { isFreshSession: !sessionReused });
                        await this._persistSessions();
                    }

                    return {
                        turnId,
                        sessionId,
                        sessionReused,
                        sessionResumed,
                        reuseReason: currentPlan.reuseReason || '',
                        diffStats: currentPlan.diffStats || null,
                        tailReminderTriggered: Boolean(tailReminder.triggered),
                        modelId: activeModelId,
                        chunkCount,
                        contextUsage: lastContextUsage,
                        content: fullText,
                        reasoning: fullReasoning,
                        usage,
                        stopReason
                    };
                } catch (error) {
                    sessionEntry.busy = false;
                    if (!error?.cancelled) {
                        this.sessions.delete(key);
                        this._persistSessions().catch(() => {});
                        await this._closeSessionQuietly(sessionId);
                    }
                    if (isAuthError(error)) {
                        this.lastAuthOkAt = 0;
                        error.statusCode = 401;
                    }
                    throw error;
                } finally {
                    clearTimeout(idleTimer);
                    clearTimeout(cancelGraceTimer);
                    clearInterval(logWatchTimer);
                    forceSettlePrompt = null;
                    signal?.removeEventListener('abort', onAbort);
                    this.activeTurnsBySession.delete(sessionId);
                    this.activeTurnsById.delete(turnId);
                }
            };

            try {
                return await executeWithPlan(plan);
            } catch (error) {
                if (plan.mode === 'reuse' && isSessionNotFoundError(error) && !signal?.aborted) {
                    this.sessions.delete(key);
                    this._persistSessions().catch(() => {});
                    const freshPlan = buildTurnPlan({ prevSession: null, forceReset: true });
                    return await executeWithPlan(freshPlan);
                }
                throw error;
            }
        } finally {
            this._inFlightConversations.delete(key);
            this._pendingTurns = Math.max(0, this._pendingTurns - 1);
            this.lastActivityAt = Date.now();
            releaseQueue();
        }
    }

    async dispose() {
        this.disposed = true;
        this.cancelInteractiveLogin();
        await this._persistSessions();
        for (const [key, entry] of this.sessions.entries()) {
            if (key.startsWith('aux::') && !entry.needsResume) {
                await this._closeSessionQuietly(entry.sessionId);
            }
        }
        this._cleanupProcessState(new Error('ACP Runtime 已关闭'));
        await this._waitForRetiring();
        this.sessions.clear();
    }
}
