// Google Antigravity ACP 本地脱敏用量账本（零外部依赖）。
//
// 职责与隐私红线：
//   - 按 SillyTavern 用户 handle 隔离落盘至 `<userDir>/acp-usage-ledger.json`；
//   - 仅记录 Token 数值、缓存命中率、耗时、模型名、脱敏会话标签与状态码，
//     绝不记录任何提示词正文、回复正文或 OAuth 凭据。

import crypto from 'node:crypto';
import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';

export const MAX_LEDGER_RECORDS = 500;
export const LEDGER_FILE_NAME = 'acp-usage-ledger.json';
export const VALID_USAGE_PERIODS = Object.freeze(['today', '7d', '30d', 'all']);

const nonNegInt = (val) => {
    const n = Math.floor(Number(val) || 0);
    return Number.isFinite(n) && n > 0 ? n : 0;
};

export const sanitizeChatLabel = (raw) => {
    const clean = String(raw ?? '')
        .replace(/[\r\n\t\u0000-\u001F\u007F]+/g, ' ')
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, 48);
    return clean || '未命名会话';
};

const normalizePeriod = (raw) => {
    const p = String(raw || '').trim().toLowerCase();
    return VALID_USAGE_PERIODS.includes(p) ? p : 'today';
};

const computePeriodCutoff = (period, now = Date.now()) => {
    if (period === 'all') return 0;
    if (period === '7d') return now - 7 * 24 * 60 * 60 * 1000;
    if (period === '30d') return now - 30 * 24 * 60 * 60 * 1000;
    const d = new Date(now);
    d.setHours(0, 0, 0, 0);
    return d.getTime();
};

const computeHitRatePct = (cachedTokens, inputTokens) => {
    const denom = cachedTokens + inputTokens;
    if (denom <= 0) return 0;
    return Math.round((cachedTokens / denom) * 1000) / 10;
};

const normalizeLedgerRecord = (raw) => {
    if (!raw || typeof raw !== 'object') return null;
    const inputTokens = nonNegInt(raw.inputTokens);
    const cachedTokens = nonNegInt(raw.cachedTokens);
    const outputTokens = nonNegInt(raw.outputTokens);
    const thoughtTokens = nonNegInt(raw.thoughtTokens);
    const fallbackTotal = inputTokens + cachedTokens + outputTokens;
    const totalTokens = Math.max(fallbackTotal, nonNegInt(raw.totalTokens));
    const sessionMode = raw.sessionMode === 'resumed'
        ? 'resumed'
        : (raw.sessionMode === 'reused' ? 'reused' : 'fresh');
    const status = raw.status === 'cancelled'
        ? 'cancelled'
        : (raw.status === 'error' ? 'error' : 'ok');

    return {
        id: String(raw.id || crypto.randomUUID()).slice(0, 80),
        turnId: String(raw.turnId || '').trim().slice(0, 100),
        ts: nonNegInt(raw.ts) || Date.now(),
        modelId: String(raw.modelId || '').trim().slice(0, 120) || 'default',
        chatLabel: sanitizeChatLabel(raw.chatLabel),
        conversationKey: String(raw.conversationKey || '').trim().slice(0, 160),
        sessionId: String(raw.sessionId || '').trim().slice(0, 80),
        sessionMode,
        reuseReason: String(raw.reuseReason || '').trim().slice(0, 64),
        chunkCount: Math.max(1, nonNegInt(raw.chunkCount) || 1),
        inputTokens,
        cachedTokens,
        outputTokens,
        bodyHan: Number.isSafeInteger(raw.bodyHan) ? nonNegInt(raw.bodyHan) : null,
        bodyTarget: nonNegInt(raw.bodyTarget),
        thoughtTokens,
        totalTokens,
        rawInputBytes: nonNegInt(raw.rawInputBytes),
        sentBytes: nonNegInt(raw.sentBytes),
        savedPct: Math.max(0, Math.min(100, Number(raw.savedPct) || 0)),
        contextUsed: nonNegInt(raw.contextUsed),
        contextSize: nonNegInt(raw.contextSize),
        usageEstimated: Boolean(raw.usageEstimated),
        cacheEstimated: Boolean(raw.cacheEstimated),
        durationMs: nonNegInt(raw.durationMs),
        status,
        errorCode: String(raw.errorCode || '').trim().slice(0, 64)
    };
};

export const buildUsageDashboard = (records = [], { period = 'today', now = Date.now(), limit = 50 } = {}) => {
    const activePeriod = normalizePeriod(period);
    const cutoff = computePeriodCutoff(activePeriod, now);
    const safeLimit = Math.max(1, Math.min(200, Math.floor(Number(limit) || 50)));

    const filtered = (Array.isArray(records) ? records : [])
        .filter(r => r && typeof r === 'object' && Number(r.ts) >= cutoff);

    let okCalls = 0;
    let errorCalls = 0;
    let cancelledCalls = 0;
    let reusedCalls = 0;
    let resumedCalls = 0;
    let freshCalls = 0;
    let chunkedCalls = 0;
    let estimatedCalls = 0;
    let inputTokens = 0;
    let cachedTokens = 0;
    let outputTokens = 0;
    let thoughtTokens = 0;
    let totalTokens = 0;
    let totalDurationMs = 0;

    const modelMap = new Map();
    const chatMap = new Map();

    for (const r of filtered) {
        if (r.status === 'ok') okCalls += 1;
        else if (r.status === 'cancelled') cancelledCalls += 1;
        else errorCalls += 1;

        if (r.sessionMode === 'reused') reusedCalls += 1;
        else if (r.sessionMode === 'resumed') resumedCalls += 1;
        else freshCalls += 1;

        if ((Number(r.chunkCount) || 1) > 1) chunkedCalls += 1;
        if (r.cacheEstimated || r.usageEstimated) estimatedCalls += 1;

        const inp = nonNegInt(r.inputTokens);
        const cached = nonNegInt(r.cachedTokens);
        const out = nonNegInt(r.outputTokens);
        const thought = nonNegInt(r.thoughtTokens);
        const tot = nonNegInt(r.totalTokens);

        inputTokens += inp;
        cachedTokens += cached;
        outputTokens += out;
        thoughtTokens += thought;
        totalTokens += tot;
        totalDurationMs += nonNegInt(r.durationMs);

        const modelKey = String(r.modelId || 'default');
        let mAgg = modelMap.get(modelKey);
        if (!mAgg) {
            mAgg = { modelId: modelKey, calls: 0, totalTokens: 0, cachedTokens: 0, inputTokens: 0, outputTokens: 0 };
            modelMap.set(modelKey, mAgg);
        }
        mAgg.calls += 1;
        mAgg.totalTokens += tot;
        mAgg.cachedTokens += cached;
        mAgg.inputTokens += inp;
        mAgg.outputTokens += out;

        const chatKey = String(r.conversationKey || r.chatLabel || 'default');
        let cAgg = chatMap.get(chatKey);
        if (!cAgg) {
            cAgg = { chatLabel: sanitizeChatLabel(r.chatLabel), calls: 0, totalTokens: 0, cachedTokens: 0, inputTokens: 0, lastTs: 0 };
            chatMap.set(chatKey, cAgg);
        }
        cAgg.calls += 1;
        cAgg.totalTokens += tot;
        cAgg.cachedTokens += cached;
        cAgg.inputTokens += inp;
        if (Number(r.ts) >= cAgg.lastTs) {
            cAgg.lastTs = Number(r.ts) || 0;
            if (r.chatLabel) cAgg.chatLabel = sanitizeChatLabel(r.chatLabel);
        }
    }

    const calls = filtered.length;
    const summary = {
        calls,
        okCalls,
        errorCalls,
        cancelledCalls,
        reusedCalls,
        resumedCalls,
        freshCalls,
        chunkedCalls,
        estimatedCalls,
        inputTokens,
        cachedTokens,
        outputTokens,
        thoughtTokens,
        totalTokens,
        cacheHitRatePct: computeHitRatePct(cachedTokens, inputTokens),
        sessionReuseRatePct: calls > 0 ? Math.round(((reusedCalls + resumedCalls) / calls) * 1000) / 10 : 0,
        avgDurationMs: calls > 0 ? Math.round(totalDurationMs / calls) : 0
    };

    const byModel = [...modelMap.values()]
        .map(item => ({
            ...item,
            cacheHitRatePct: computeHitRatePct(item.cachedTokens, item.inputTokens)
        }))
        .sort((a, b) => (b.totalTokens - a.totalTokens) || (b.calls - a.calls))
        .slice(0, 12);

    const byChat = [...chatMap.values()]
        .map(item => ({
            chatLabel: item.chatLabel,
            calls: item.calls,
            totalTokens: item.totalTokens,
            cachedTokens: item.cachedTokens,
            cacheHitRatePct: computeHitRatePct(item.cachedTokens, item.inputTokens),
            lastTs: item.lastTs
        }))
        .sort((a, b) => (b.totalTokens - a.totalTokens) || (b.calls - a.calls))
        .slice(0, 12);

    const recent = [...filtered]
        .sort((a, b) => (Number(b.ts) || 0) - (Number(a.ts) || 0))
        .slice(0, safeLimit)
        .map(r => ({
            ...r,
            cacheHitRatePct: computeHitRatePct(nonNegInt(r.cachedTokens), nonNegInt(r.inputTokens))
        }));

    return {
        period: activePeriod,
        totalStored: Array.isArray(records) ? records.length : 0,
        summary,
        byModel,
        byChat,
        recent
    };
};

export class AcpUsageLedger {
    constructor(filePath, { maxRecords = MAX_LEDGER_RECORDS } = {}) {
        this.filePath = path.resolve(filePath);
        this.maxRecords = Math.max(10, Math.floor(Number(maxRecords) || MAX_LEDGER_RECORDS));
        this.records = [];
        this._loaded = false;
        this._writeChain = Promise.resolve();
    }

    _ensureLoadedSync() {
        if (this._loaded) return;
        this._loaded = true;
        try {
            if (!fsSync.existsSync(this.filePath)) return;
            const raw = fsSync.readFileSync(this.filePath, 'utf8');
            const parsed = JSON.parse(raw);
            const list = Array.isArray(parsed?.records) ? parsed.records : [];
            this.records = list.map(normalizeLedgerRecord).filter(Boolean).slice(-this.maxRecords);
        } catch {
            this.records = [];
        }
    }

    _persist() {
        const payload = JSON.stringify({
            version: 1,
            records: this.records.slice(-this.maxRecords)
        });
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

    async append(rawRecord) {
        this._ensureLoadedSync();
        const normalized = normalizeLedgerRecord(rawRecord);
        if (!normalized) return null;
        this.records.push(normalized);
        if (this.records.length > this.maxRecords) {
            this.records = this.records.slice(-this.maxRecords);
        }
        await this._persist();
        return normalized;
    }

    getDashboard({ period = 'today', limit = 50, now = Date.now() } = {}) {
        this._ensureLoadedSync();
        return buildUsageDashboard(this.records, { period, limit, now });
    }

    async clear() {
        this._ensureLoadedSync();
        this.records = [];
        await this._persist();
    }
}
