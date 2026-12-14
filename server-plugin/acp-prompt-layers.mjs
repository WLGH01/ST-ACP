// Google Antigravity ACP 三层提示词编排 + 只读工具提示词库 / 原生 Skill 存储与工作区同步（零外部依赖）。
//
// 核心设计（对齐 antigravity-tavern-plugin v0.0.2 / v0.0.3）：
//   1. 三层提示词：
//      - agentsMd（最高优先级，上限 24,000 B，落盘至隔离工作区 AGENTS.md）
//      - systemPrompt（系统层，追加在内置叙事护栏之后，随 session/new 生效）
//      - tailReminder（尾部提醒 / 回复前敲黑板，不破坏前缀缓存，支持 off/every/interval/manual + 下轮预约）
//   2. 全局默认 + 按单个酒馆对话独立定制（inherit / custom）。
//   3. 只读工具提示词库：三档模式（md / skill_md / native_skill）+ 强制/按需读取切换，
//      仅对工作区白名单只读目录（.agents/st-prompts 与 .agents/skills）放行只读 read_file。

import crypto from 'node:crypto';
import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';

export const PROMPT_LAYERS_FILE_NAME = 'acp-prompt-layers.json';
export const AGENTS_MD_MAX_BYTES = 24_000;
export const MAX_TOOL_PROMPT_ITEMS = 40;

const sha256 = (text) => crypto.createHash('sha256').update(String(text || ''), 'utf8').digest('hex');

const slugify = (raw, fallback = 'prompt') => {
    const clean = String(raw || '')
        .toLowerCase()
        .replace(/[^a-z0-9\u4e00-\u9fff_-]+/g, '-')
        .replace(/^-+|-+$/g, '')
        .slice(0, 48);
    if (clean && /^[a-z0-9_-]+$/.test(clean)) return clean;
    const h = sha256(raw || fallback).slice(0, 8);
    return `${fallback}-${h}`;
};

export const DEFAULT_TAIL_REMINDER = Object.freeze({
    mode: 'off', // 'off' | 'every' | 'interval' | 'manual'
    interval: 5,
    content: '',
    includeFullPreset: false
});

export const DEFAULT_TOOL_PROMPTS = Object.freeze({
    mode: 'md', // 'md' | 'skill_md' | 'native_skill'
    readMode: 'mandatory', // 'mandatory' | 'on_demand'
    items: []
});

export const createEmptyLayerProfile = () => ({
    agentsMd: '',
    systemPrompt: '',
    tailReminder: { ...DEFAULT_TAIL_REMINDER },
    toolPrompts: {
        mode: DEFAULT_TOOL_PROMPTS.mode,
        readMode: DEFAULT_TOOL_PROMPTS.readMode,
        items: []
    },
    updatedAt: Date.now()
});

const clampUtf8Bytes = (text, maxBytes) => {
    const raw = String(text ?? '').replace(/\r\n?/g, '\n');
    if (Buffer.byteLength(raw, 'utf8') <= maxBytes) return raw;
    let acc = '';
    let bytes = 0;
    for (const ch of raw) {
        const b = Buffer.byteLength(ch, 'utf8');
        if (bytes + b > maxBytes) break;
        acc += ch;
        bytes += b;
    }
    return acc;
};

const normalizeToolItem = (raw, idx = 0) => {
    if (!raw || typeof raw !== 'object') return null;
    const name = String(raw.name || '').trim().slice(0, 80) || `规则条目 ${idx + 1}`;
    const id = String(raw.id || '').trim().slice(0, 64) || slugify(name, `rule${idx + 1}`);
    const description = String(raw.description || '').trim().slice(0, 240);
    const content = String(raw.content ?? '').replace(/\r\n?/g, '\n');
    return {
        id,
        name,
        description,
        content,
        enabled: raw.enabled !== false
    };
};

export const normalizeLayerProfile = (raw) => {
    const base = createEmptyLayerProfile();
    if (!raw || typeof raw !== 'object') return base;
    base.agentsMd = clampUtf8Bytes(raw.agentsMd || '', AGENTS_MD_MAX_BYTES);
    base.systemPrompt = String(raw.systemPrompt ?? '').replace(/\r\n?/g, '\n').slice(0, 64_000);

    const tr = raw.tailReminder && typeof raw.tailReminder === 'object' ? raw.tailReminder : {};
    const mode = ['off', 'every', 'interval', 'manual'].includes(String(tr.mode || ''))
        ? String(tr.mode)
        : 'off';
    const interval = Math.max(2, Math.min(50, Math.round(Number(tr.interval) || 5)));
    base.tailReminder = {
        mode,
        interval,
        content: String(tr.content ?? '').replace(/\r\n?/g, '\n').slice(0, 16_000),
        includeFullPreset: Boolean(tr.includeFullPreset)
    };

    const tp = raw.toolPrompts && typeof raw.toolPrompts === 'object' ? raw.toolPrompts : {};
    const tpMode = ['md', 'skill_md', 'native_skill'].includes(String(tp.mode || ''))
        ? String(tp.mode)
        : 'md';
    const readMode = ['mandatory', 'on_demand'].includes(String(tp.readMode || ''))
        ? String(tp.readMode)
        : 'mandatory';
    const rawItems = Array.isArray(tp.items) ? tp.items : [];
    const seenIds = new Set();
    const items = [];
    for (let i = 0; i < rawItems.length && items.length < MAX_TOOL_PROMPT_ITEMS; i += 1) {
        const item = normalizeToolItem(rawItems[i], i);
        if (!item) continue;
        let uniqueId = item.id;
        let suffix = 2;
        while (seenIds.has(uniqueId)) {
            uniqueId = `${item.id}-${suffix++}`;
        }
        item.id = uniqueId;
        seenIds.add(uniqueId);
        items.push(item);
    }
    base.toolPrompts = { mode: tpMode, readMode, items };
    base.updatedAt = Number(raw.updatedAt) || Date.now();
    return base;
};

export const resolveNarrativeGuardrail = (toolGuardrailMode = 'none') => {
    if (toolGuardrailMode === 'mandatory') {
        return [
            'You are operating in narrative mode with a read-only prompt library.',
            'You MUST NOT modify files, run shell commands, or invoke any write/external tools.',
            'Before writing your first narrative response in this session, read any required read-only prompt files listed in AGENTS.md or workspace skills using read-only file reading, and do not re-read files you have already read.'
        ].join('\n');
    }
    if (toolGuardrailMode === 'on_demand') {
        return [
            'You are operating in narrative mode with an optional read-only prompt library.',
            'You MUST NOT modify files, run shell commands, or invoke any write/external tools.',
            'You may use read-only file reading ONLY for prompt library files listed in AGENTS.md or workspace skills when relevant to the current scene.'
        ].join('\n');
    }
    return '';
};

export const composeSessionSystemPrompt = ({ customSystemPrompt = '', toolGuardrailMode = 'none' } = {}) => {
    const guard = resolveNarrativeGuardrail(toolGuardrailMode);
    const custom = String(customSystemPrompt || '').trim();
    if (guard && custom) return `${guard}\n\n${custom}`;
    return guard || custom;
};

export class AcpPromptLayersStore {
    constructor(filePath) {
        this.filePath = path.resolve(filePath);
        this.data = {
            version: 1,
            global: createEmptyLayerProfile(),
            chats: {}, // conversationKey -> { mode: 'inherit' | 'custom', profile: LayerProfile, nextTailPending: boolean }
            tailTurnCounters: {} // conversationKey -> number
        };
        this._loaded = false;
        this._writeChain = Promise.resolve();
        this._lastWorkspaceSyncHash = '';
    }

    _ensureLoadedSync() {
        if (this._loaded) return;
        this._loaded = true;
        try {
            if (!fsSync.existsSync(this.filePath)) return;
            const raw = fsSync.readFileSync(this.filePath, 'utf8');
            const parsed = JSON.parse(raw);
            if (!parsed || typeof parsed !== 'object') return;
            this.data.global = normalizeLayerProfile(parsed.global);
            const rawChats = parsed.chats && typeof parsed.chats === 'object' ? parsed.chats : {};
            const chats = {};
            for (const [k, v] of Object.entries(rawChats)) {
                const key = String(k || '').trim().slice(0, 160);
                if (!key || !v || typeof v !== 'object') continue;
                chats[key] = {
                    mode: v.mode === 'custom' ? 'custom' : 'inherit',
                    profile: normalizeLayerProfile(v.profile),
                    nextTailPending: Boolean(v.nextTailPending)
                };
            }
            this.data.chats = chats;
            this.data.tailTurnCounters = parsed.tailTurnCounters && typeof parsed.tailTurnCounters === 'object'
                ? { ...parsed.tailTurnCounters }
                : {};
        } catch {
            // 忽略损坏文件
        }
    }

    _persist() {
        const payload = JSON.stringify(this.data, null, 2) + '\n';
        const target = this.filePath;
        this._writeChain = this._writeChain.then(async () => {
            await fs.mkdir(path.dirname(target), { recursive: true });
            const tmp = `${target}.${crypto.randomUUID()}.tmp`;
            try {
                await fs.writeFile(tmp, payload, 'utf8');
                await fs.rename(tmp, target);
            } catch {
                await fs.unlink(tmp).catch(() => {});
            }
        }).catch(() => {});
        return this._writeChain;
    }

    getState(conversationKey = '') {
        this._ensureLoadedSync();
        const key = String(conversationKey || '').trim().slice(0, 160);
        const chatRec = key ? this.data.chats[key] : null;
        const effective = (chatRec && chatRec.mode === 'custom')
            ? chatRec.profile
            : this.data.global;
        return {
            global: this.data.global,
            chatKey: key,
            chatMode: chatRec?.mode === 'custom' ? 'custom' : 'inherit',
            chatProfile: chatRec?.profile || null,
            nextTailPending: Boolean(chatRec?.nextTailPending),
            effective,
            customChatKeys: Object.keys(this.data.chats).filter(k => this.data.chats[k]?.mode === 'custom')
        };
    }

    getEffectiveProfile(conversationKey = '') {
        return this.getState(conversationKey).effective;
    }

    async saveGlobal(patch) {
        this._ensureLoadedSync();
        this.data.global = normalizeLayerProfile({ ...this.data.global, ...(patch || {}), updatedAt: Date.now() });
        await this._persist();
        return this.data.global;
    }

    async saveChat(conversationKey, { mode = 'custom', profile = null, copyFromGlobal = false } = {}) {
        this._ensureLoadedSync();
        const key = String(conversationKey || '').trim().slice(0, 160);
        if (!key) throw new Error('缺少 conversationKey');
        const prev = this.data.chats[key] || { mode: 'inherit', profile: createEmptyLayerProfile(), nextTailPending: false };
        if (mode === 'inherit') {
            this.data.chats[key] = {
                mode: 'inherit',
                profile: prev.profile,
                nextTailPending: prev.nextTailPending
            };
        } else {
            const source = copyFromGlobal
                ? JSON.parse(JSON.stringify(this.data.global))
                : (profile ? { ...prev.profile, ...profile } : prev.profile);
            this.data.chats[key] = {
                mode: 'custom',
                profile: normalizeLayerProfile({ ...source, updatedAt: Date.now() }),
                nextTailPending: prev.nextTailPending
            };
        }
        await this._persist();
        return this.getState(key);
    }

    async setNextTailPending(conversationKey, pending) {
        this._ensureLoadedSync();
        const key = String(conversationKey || '').trim().slice(0, 160);
        if (!key) return false;
        const prev = this.data.chats[key] || { mode: 'inherit', profile: createEmptyLayerProfile(), nextTailPending: false };
        prev.nextTailPending = Boolean(pending);
        this.data.chats[key] = prev;
        await this._persist();
        return prev.nextTailPending;
    }

    resetTailTurnCounter(conversationKey) {
        this._ensureLoadedSync();
        const key = String(conversationKey || '').trim().slice(0, 160);
        if (!key) return;
        this.data.tailTurnCounters[key] = 0;
    }

    /**
     * 只读决策本轮是否触发尾部提醒，不提前推进计数或复位预约开关（参考 RPHub）。
     * 仅在轮次成功后调用 commitTailReminderTurn 提交状态，避免失败/取消时丢失预约。
     */
    resolveTailReminderForTurn(conversationKey, { isFreshSession = false } = {}) {
        this._ensureLoadedSync();
        const key = String(conversationKey || '').trim().slice(0, 160);
        const state = this.getState(key);
        const tr = state.effective.tailReminder || DEFAULT_TAIL_REMINDER;
        const pending = Boolean(state.nextTailPending);

        const prevCount = isFreshSession
            ? 0
            : Math.max(0, Math.floor(Number(this.data.tailTurnCounters[key]) || 0));
        const nextCount = isFreshSession ? 1 : prevCount + 1;

        let triggered = false;
        let reason = '';
        if (pending) {
            triggered = true;
            reason = 'manual_next';
        } else if (tr.mode === 'every') {
            triggered = true;
            reason = 'every';
        } else if (tr.mode === 'interval' && tr.interval >= 2 && nextCount >= tr.interval) {
            triggered = true;
            reason = 'interval';
        }

        const content = String(tr.content || '').trim();
        return {
            triggered: Boolean(triggered && (content || tr.includeFullPreset)),
            reason,
            content: triggered ? content : '',
            includeFullPreset: Boolean(triggered && tr.includeFullPreset),
            _pendingConsumed: pending,
            _nextCount: nextCount,
            _mode: tr.mode
        };
    }

    commitTailReminderTurn(conversationKey, resolution = null, { isFreshSession = false } = {}) {
        this._ensureLoadedSync();
        const key = String(conversationKey || '').trim().slice(0, 160);
        if (!key) return;
        const res = resolution || this.resolveTailReminderForTurn(key, { isFreshSession });
        const mode = String(res._mode || this.getState(key).effective.tailReminder?.mode || 'off');
        const nextCount = Number(res._nextCount) || 1;
        this.data.tailTurnCounters[key] = (res.triggered && mode === 'interval' && !res._pendingConsumed) ? 0 : nextCount;
        if (res._pendingConsumed && this.data.chats[key]) {
            this.data.chats[key].nextTailPending = false;
            void this._persist();
        }
    }

    /**
     * 兼容旧调用方：一步完成尾部提醒解析与提交。
     */
    consumeTailReminderForTurn(conversationKey, { isFreshSession = false } = {}) {
        const res = this.resolveTailReminderForTurn(conversationKey, { isFreshSession });
        this.commitTailReminderTurn(conversationKey, res, { isFreshSession });
        return {
            triggered: res.triggered,
            reason: res.reason,
            content: res.content,
            includeFullPreset: res.includeFullPreset
        };
    }

    /**
     * 将当前对话生效的 AGENTS.md 与只读工具提示词库同步到隔离工作区。
     * 按内容哈希增量同步：无变化零写盘。
     */
    async syncWorkspace(workspaceDir, conversationKey, { expandedToolItems = null } = {}) {
        this._ensureLoadedSync();
        const profile = this.getEffectiveProfile(conversationKey);
        const tp = profile.toolPrompts || DEFAULT_TOOL_PROMPTS;
        const sourceItems = Array.isArray(expandedToolItems) ? expandedToolItems : tp.items;
        const enabledItems = sourceItems.filter(it => it && it.enabled !== false && String(it.content || '').trim());

        const hasTools = enabledItems.length > 0;
        const toolGuardrailMode = hasTools ? (tp.readMode === 'on_demand' ? 'on_demand' : 'mandatory') : 'none';
        const promptsDir = path.join(workspaceDir, '.agents', 'st-prompts');
        const skillsDir = path.join(workspaceDir, '.agents', 'skills');

        const filesToWrite = new Map();
        const indexLines = [];

        if (hasTools) {
            if (tp.mode === 'native_skill') {
                for (const item of enabledItems) {
                    const slug = slugify(item.id || item.name, 'skill');
                    const filePath = path.join(skillsDir, slug, 'SKILL.md');
                    const fm = [
                        '---',
                        `name: ${JSON.stringify(item.name || slug)}`,
                        `description: ${JSON.stringify(item.description || item.name || 'Narrative prompt rule')}`,
                        '---',
                        '',
                        String(item.content || '').trim(),
                        ''
                    ].join('\n');
                    filesToWrite.set(filePath, fm);
                }
            } else {
                const readDirective = tp.readMode === 'on_demand'
                    ? '以下为按需只读提示词库（仅当剧情相关时用只读方式读取，禁止写入或修改）：'
                    : '以下为强制只读提示词库（本会话首次回复前必须先用只读方式读取完毕，已读不重读，禁止写入或修改）：';
                indexLines.push('## Read-Only Prompt Library', readDirective);
                for (const item of enabledItems) {
                    const slug = slugify(item.id || item.name, 'rule');
                    const isSkillFmt = tp.mode === 'skill_md';
                    const relPath = isSkillFmt
                        ? `.agents/st-prompts/${slug}/SKILL.md`
                        : `.agents/st-prompts/${slug}.md`;
                    const filePath = path.join(workspaceDir, relPath);
                    const body = isSkillFmt
                        ? [
                            '---',
                            `name: ${JSON.stringify(item.name || slug)}`,
                            `description: ${JSON.stringify(item.description || item.name || 'Narrative prompt rule')}`,
                            '---',
                            '',
                            String(item.content || '').trim(),
                            ''
                        ].join('\n')
                        : `# ${item.name}\n\n${String(item.content || '').trim()}\n`;
                    filesToWrite.set(filePath, body);
                    indexLines.push(`- \`${relPath}\` — ${item.name}${item.description ? `：${item.description}` : ''}`);
                }
            }
        }

        const agentsParts = [];
        if (String(profile.agentsMd || '').trim()) {
            agentsParts.push(String(profile.agentsMd).trim());
        }
        if (indexLines.length) {
            agentsParts.push(indexLines.join('\n'));
        }
        const finalAgentsMd = clampUtf8Bytes(agentsParts.join('\n\n'), AGENTS_MD_MAX_BYTES);

        const syncSignature = sha256(JSON.stringify({
            agentsMd: finalAgentsMd,
            toolMode: tp.mode,
            readMode: tp.readMode,
            files: [...filesToWrite.entries()].sort((a, b) => a[0].localeCompare(b[0]))
        }));

        const systemPromptAppend = composeSessionSystemPrompt({
            customSystemPrompt: profile.systemPrompt,
            toolGuardrailMode
        });

        if (syncSignature === this._lastWorkspaceSyncHash) {
            return {
                changed: false,
                toolGuardrailMode,
                hasTools,
                systemPromptAppend,
                agentsMdBytes: Buffer.byteLength(finalAgentsMd, 'utf8'),
                allowedReadDirs: hasTools ? [promptsDir, skillsDir] : []
            };
        }

        await fs.mkdir(workspaceDir, { recursive: true });
        const agentsPath = path.join(workspaceDir, 'AGENTS.md');
        if (finalAgentsMd) {
            await fs.writeFile(agentsPath, finalAgentsMd + '\n', 'utf8');
        } else {
            await fs.rm(agentsPath, { force: true }).catch(() => {});
        }

        // 重建干净的只读提示词目录（绝不留存已删除或停用的旧规则文件）
        await fs.rm(promptsDir, { recursive: true, force: true }).catch(() => {});
        await fs.rm(skillsDir, { recursive: true, force: true }).catch(() => {});
        for (const [filePath, body] of filesToWrite.entries()) {
            await fs.mkdir(path.dirname(filePath), { recursive: true });
            await fs.writeFile(filePath, body, 'utf8');
        }

        this._lastWorkspaceSyncHash = syncSignature;
        return {
            changed: true,
            toolGuardrailMode,
            hasTools,
            systemPromptAppend,
            agentsMdBytes: Buffer.byteLength(finalAgentsMd, 'utf8'),
            allowedReadDirs: hasTools ? [promptsDir, skillsDir] : []
        };
    }
}
