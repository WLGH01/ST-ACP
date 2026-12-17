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

// 兼容旧会话可能继续生成的摘要标记，跨分片丢弃，不保存摘要。
export function createSummaryFilter() {
    const start = '<acp_summary>';
    const end = '</acp_summary>';
    let pending = '';
    let hidden = false;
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
                if (!hidden) visible += pending.slice(0, take);
                pending = pending.slice(take);
                if (index === -1) break;
                pending = pending.slice(marker.length);
                hidden = !hidden;
            }
            return visible;
        },
        finish() {
            return hidden ? '' : pending;
        }
    };
}
