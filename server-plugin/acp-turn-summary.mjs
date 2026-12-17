import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';

const hash = text => crypto.createHash('sha256').update(text).digest('hex');
export const summaryLimit = n => Number.isSafeInteger(n) && n >= 1 && n <= 5000 ? n : 0;

// 只处理历史里的助手消息，不改当前世界书、用户输入或工具调用。
export function extractStoryBody(text) {
    const clean = String(text || '')
        .replace(/<!--[\s\S]*?(?:-->|$)/g, '')
        .replace(/<(thinking|think|thought|cot|reasoning|analysis|UpdateVariable|MvuUpdate|VariableUpdate|statusblock|status|details|script|style|acp_summary)\b[^>]*>[\s\S]*?(?:<\/\1\s*>|$)/gi, '')
        .replace(/<(推演|思考|状态栏|变量更新)>[\s\S]*?(?:<\/\1>|$)/g, '')
        .replace(/image###[\s\S]*?###/gi, '')
        .replace(/!\[[^\]]*\]\([^)]*\)/g, '')
        .replace(/<\/?(?:pic|img|image|StatusPlaceHolder)\b[^>]*>/gi, '');
    const sections = [...clean.matchAll(/<content\b[^>]*>([\s\S]*?)(?:<\/content\s*>|$)/gi)];
    return (sections.length ? sections.map(m => m[1]).join('\n') : clean)
        .replace(/\n[ \t]*\n(?:[ \t]*\n)+/g, '\n\n').trim();
}

function storyKey(text, name = '') {
    let body = extractStoryBody(text);
    if (name && body.startsWith(name) && /^\s*[:：]/.test(body.slice(name.length))) {
        body = body.slice(name.length).replace(/^\s*[:：]\s*/, '');
    }
    body = body.replace(/<\/?[a-z][^>]*>/gi, '').replace(/\s+/g, '');
    return body ? hash(body) : '';
}

export function limitSummary(text, limit) {
    const clean = extractStoryBody(text).replace(/<[^>]*>/g, '').replace(/\s+/g, ' ').trim();
    let count = 0;
    let result = '';
    for (const char of clean) {
        if (/[\p{L}\p{N}]/u.test(char) && ++count > limit) break;
        result += char;
        if (result.length >= limit * 4 + 32) break;
    }
    return result.trim();
}

// 标记可能跨任意多个分片。先保留尚不能确定的后缀，避免泄漏给酒馆。
export function createSummaryFilter() {
    const start = '<acp_summary>';
    const end = '</acp_summary>';
    let pending = '';
    let hidden = false;
    let buffer = '';
    let summary = '';
    return {
        push(chunk) {
            pending += chunk;
            let visible = '';
            while (pending) {
                const marker = hidden ? end : start;
                const lower = pending.replace(/[A-Z]/g, c => c.toLowerCase());
                const index = lower.indexOf(marker);
                let take = index;
                if (index === -1) {
                    let keep = Math.min(marker.length - 1, pending.length);
                    while (keep && !marker.startsWith(lower.slice(-keep))) keep--;
                    take = pending.length - keep;
                }
                if (hidden) buffer += pending.slice(0, Math.min(take, Math.max(0, 22000 - buffer.length)));
                else visible += pending.slice(0, take);
                pending = pending.slice(take);
                if (index === -1) break;
                pending = pending.slice(marker.length);
                if (hidden) {
                    summary = buffer.trim();
                    buffer = '';
                }
                hidden = !hidden;
            }
            return visible;
        },
        finish() {
            return { text: hidden ? '' : pending, summary: hidden ? '' : summary };
        }
    };
}

// 每个酒馆用户、每个聊天分开保存。只保存摘要和正文指纹，不保存回复原文。
export async function openSummaryStore(dataDir, conversationKey) {
    const dir = path.join(dataDir, 'turn-summaries');
    const file = path.join(dir, hash(conversationKey) + '.json');
    let entries = new Map();
    try {
        entries = new Map(JSON.parse(await fs.readFile(file, 'utf8')));
    } catch (error) {
        if (error.code !== 'ENOENT') throw error;
    }
    return {
        lookup(text, name) {
            return entries.get(storyKey(text, name)) || '';
        },
        async save(text, name, summary) {
            const key = storyKey(text, name);
            if (!key || !summary) return;
            entries.delete(key);
            entries.set(key, summary);
            await fs.mkdir(dir, { recursive: true, mode: 0o700 });
            const temp = file + '.' + crypto.randomUUID() + '.tmp';
            await fs.writeFile(temp, JSON.stringify([...entries].slice(-1000)), { mode: 0o600 });
            await fs.rename(temp, file);
        }
    };
}
