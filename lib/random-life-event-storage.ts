// 随机生活主动消息：在随机时间区间内从角色的生活事件池抽选一个灵感，主动向用户发消息。
// 特点：
// 1. 支持自定义最短/最长间隔、每日次数上限、防撞车冷却（与冷场重连等其他主动消息互斥缓冲）。
// 2. 支持用户自由增删改“随机生活事件池”，并允许在每次触发或日常记忆总结后由角色基于记忆/人设自动补充新想法。
// 3. 既可在前台轮询触发，也可挂载到服务端 push_jobs（杀后台后由 push-generate 接管并按随机区间续排）。

import { emitBailoutCancel } from "./bailout-cancel";
import { markBailoutDirty } from "./bailout-dirty";
import { kvGet, kvSet, registerKvMigration } from "./kv-db";

export const RANDOM_LIFE_EVENT_RULES_KEY = "ai_phone_random_life_event_rules_v1";
export const PROACTIVE_COOLDOWN_MINUTES_DEFAULT = 20;

registerKvMigration(RANDOM_LIFE_EVENT_RULES_KEY);

export type RandomLifeEventItem = {
    id: string;
    text: string;
    source: "builtin" | "user" | "ai";
    createdAt: number;
    lastUsedAt?: number;
};

export type RandomLifeEventRule = {
    id: string;
    characterId: string;
    sessionId: string;
    /** 最短随机间隔（分钟），至少 1 分钟 */
    minIntervalMinutes: number;
    /** 最长随机间隔（分钟），不小于最短间隔 */
    maxIntervalMinutes: number;
    /** 每日最多主动触发几次（1 ~ 20） */
    dailyLimit: number;
    /** 刚发过其他主动消息（如冷场重连）后的冷却保护（分钟） */
    cooldownMinutes: number;
    /** 是否启用“根据最近聊天与记忆自动构思新的生活灵感” */
    autoEvolveFromMemory: boolean;
    /** 最多保留多少条 AI 根据记忆自动补充的灵感，防止无限膨胀 */
    maxAiIdeas: number;
    /** 事件灵感池（用户可编辑，AI 也可追加） */
    eventPool: RandomLifeEventItem[];
    /** 下一次计划触发时刻（毫秒） */
    nextFireAt: number;
    /** 下一次预定触发时选定的事件文本（便于前端展示和提前快照） */
    nextEventText?: string;
    /** 今天日期键 YYYY-MM-DD（本地时间） */
    dailyCountDate?: string;
    /** 今日已触发次数 */
    dailyCount: number;
    /** 最近一次触发时刻（毫秒） */
    lastFiredAt?: number;
    /** 上一次选中的事件 ID（尽量避免连续两次撞同一个事件） */
    lastEventId?: string;
    /** 上一次已同步进事件池构思的消息/记忆水位线（毫秒） */
    lastIdeaEvolvedAt?: number;
    /** 用户手动停止当前生成后的短时抑制 */
    suppressedUntil?: number;
    enabled: boolean;
    createdAt: number;
    updatedAt: number;
};

export const DEFAULT_RANDOM_LIFE_EVENTS: string[] = [
    "刚忙完手头的事，有点无聊，随手跟对方分享一个刚发生的日常小插曲",
    "出门或路过某个地方时，看到一个让人想起对方的东西或小画面",
    "突然馋某种吃的/喝的，或者刚点完外卖/泡好饮料，顺嘴找对方聊两句",
    "在听歌、刷到搞笑视频或看见一段有意思的话，忍不住甩过来分享",
    "天气或窗外光线突然变了，抬头看了一眼，顺便问候一下对方在干嘛",
    "刚经历了一点小郁闷或小成就，想找个熟人吐槽/炫耀两句",
    "突然翻到之前某件小事或想起以前聊过的话题，自然地续上一句",
    "准备出门、刚回到家或窝在沙发/床上放空，随口发消息打发时间",
];

export function makeRandomLifeEventId(prefix = "rle"): string {
    return `${prefix}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`;
}

export function getLocalDateKey(atMs = Date.now()): string {
    const d = new Date(atMs);
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

export function buildDefaultEventPool(): RandomLifeEventItem[] {
    const now = Date.now();
    return DEFAULT_RANDOM_LIFE_EVENTS.map((text, index) => ({
        id: `builtin_${index}_${now.toString(36)}`,
        text,
        source: "builtin",
        createdAt: now,
    }));
}

export function normalizeEventPool(raw: unknown): RandomLifeEventItem[] {
    if (!Array.isArray(raw)) return buildDefaultEventPool();
    const out: RandomLifeEventItem[] = [];
    const seen = new Set<string>();
    for (const item of raw) {
        if (!item || typeof item !== "object") continue;
        const rec = item as Partial<RandomLifeEventItem>;
        const text = typeof rec.text === "string" ? rec.text.trim().slice(0, 200) : "";
        if (!text || seen.has(text)) continue;
        seen.add(text);
        const source = rec.source === "user" || rec.source === "ai" ? rec.source : "builtin";
        out.push({
            id: typeof rec.id === "string" && rec.id ? rec.id : makeRandomLifeEventId("evt"),
            text,
            source,
            createdAt: typeof rec.createdAt === "number" && Number.isFinite(rec.createdAt) ? rec.createdAt : Date.now(),
            ...(typeof rec.lastUsedAt === "number" && Number.isFinite(rec.lastUsedAt) ? { lastUsedAt: rec.lastUsedAt } : {}),
        });
    }
    return out.length > 0 ? out : buildDefaultEventPool();
}

export function pickNextDelayMs(minMinutes: number, maxMinutes: number): number {
    const minM = Math.max(1, Math.round(minMinutes));
    const maxM = Math.max(minM, Math.round(maxMinutes));
    if (minM === maxM) return minM * 60_000;
    const minMs = minM * 60_000;
    const maxMs = maxM * 60_000;
    return minMs + Math.floor(Math.random() * (maxMs - minMs + 1));
}

export function pickRandomEventItem(
    pool: RandomLifeEventItem[],
    excludeId?: string,
): RandomLifeEventItem | null {
    if (pool.length === 0) return null;
    const candidates = pool.length > 1 && excludeId
        ? pool.filter(item => item.id !== excludeId)
        : pool;
    const list = candidates.length > 0 ? candidates : pool;
    return list[Math.floor(Math.random() * list.length)] ?? list[0];
}

function isRule(value: unknown): value is RandomLifeEventRule {
    if (!value || typeof value !== "object") return false;
    const item = value as Partial<RandomLifeEventRule>;
    return typeof item.id === "string"
        && typeof item.characterId === "string"
        && typeof item.sessionId === "string"
        && typeof item.minIntervalMinutes === "number"
        && typeof item.maxIntervalMinutes === "number"
        && typeof item.dailyLimit === "number"
        && typeof item.nextFireAt === "number"
        && typeof item.createdAt === "number";
}

function normalizeRule(rule: RandomLifeEventRule): RandomLifeEventRule {
    const minM = Math.max(1, Math.min(7 * 24 * 60, Math.round(rule.minIntervalMinutes || 30)));
    const maxM = Math.max(minM, Math.min(7 * 24 * 60, Math.round(rule.maxIntervalMinutes || minM)));
    const dailyLimit = Math.max(1, Math.min(20, Math.round(rule.dailyLimit || 4)));
    const cooldownMinutes = Math.max(0, Math.min(240, Math.round(
        typeof rule.cooldownMinutes === "number" && Number.isFinite(rule.cooldownMinutes)
            ? rule.cooldownMinutes
            : PROACTIVE_COOLDOWN_MINUTES_DEFAULT,
    )));
    const maxAiIdeas = Math.max(3, Math.min(30, Math.round(
        typeof rule.maxAiIdeas === "number" && Number.isFinite(rule.maxAiIdeas)
            ? rule.maxAiIdeas
            : 12,
    )));
    const pool = normalizeEventPool(rule.eventPool);
    const todayKey = getLocalDateKey();
    const dailyCount = rule.dailyCountDate === todayKey ? Math.max(0, Math.round(rule.dailyCount || 0)) : 0;
    return {
        ...rule,
        minIntervalMinutes: minM,
        maxIntervalMinutes: maxM,
        dailyLimit,
        cooldownMinutes,
        autoEvolveFromMemory: rule.autoEvolveFromMemory !== false,
        maxAiIdeas,
        eventPool: pool,
        dailyCountDate: todayKey,
        dailyCount,
        enabled: rule.enabled !== false,
        updatedAt: typeof rule.updatedAt === "number" ? rule.updatedAt : Date.now(),
    };
}

export function loadRandomLifeEventRules(): RandomLifeEventRule[] {
    if (typeof window === "undefined") return [];
    try {
        const raw = kvGet(RANDOM_LIFE_EVENT_RULES_KEY);
        const parsed = raw ? JSON.parse(raw) : [];
        return Array.isArray(parsed) ? parsed.filter(isRule).map(normalizeRule) : [];
    } catch {
        return [];
    }
}

function saveRules(rules: RandomLifeEventRule[], notifyBailout = true): void {
    if (typeof window === "undefined") return;
    kvSet(RANDOM_LIFE_EVENT_RULES_KEY, JSON.stringify(rules.slice(0, 100)));
    if (notifyBailout) markBailoutDirty();
}

export function getEffectiveDailyCount(rule: Pick<RandomLifeEventRule, "dailyCount" | "dailyCountDate">, atMs = Date.now()): number {
    return rule.dailyCountDate === getLocalDateKey(atMs) ? Math.max(0, rule.dailyCount || 0) : 0;
}

/** 每角色一条：同角色再建即替换；若切换了会话/角色也会清理旧规则的服务端预约。 */
export function upsertRandomLifeEventRule(rule: RandomLifeEventRule): RandomLifeEventRule {
    const existing = loadRandomLifeEventRules();
    const replaced = existing.filter(item => item.characterId === rule.characterId && item.id !== rule.id);
    for (const old of replaced) {
        emitBailoutCancel({ prefix: `randlife:${old.id}:` });
    }
    const normalized = normalizeRule({
        ...rule,
        updatedAt: Date.now(),
    });
    const rest = existing.filter(item => item.characterId !== rule.characterId);
    saveRules([...rest, normalized]);
    return normalized;
}

export function updateRandomLifeEventRule(
    id: string,
    updater: (current: RandomLifeEventRule) => RandomLifeEventRule,
    options?: { notifyBailout?: boolean },
): RandomLifeEventRule | null {
    const rules = loadRandomLifeEventRules();
    const idx = rules.findIndex(item => item.id === id);
    if (idx < 0) return null;
    const updated = normalizeRule({
        ...updater(rules[idx]),
        updatedAt: Date.now(),
    });
    rules[idx] = updated;
    saveRules(rules, options?.notifyBailout !== false);
    return updated;
}

export function removeRandomLifeEventRule(id: string): void {
    saveRules(loadRandomLifeEventRules().filter(item => item.id !== id));
    emitBailoutCancel({ prefix: `randlife:${id}:` });
}

/** 记一次触发并随机抽取下一次的触发时间与事件。 */
export function markRandomLifeEventFired(
    id: string,
    firedAtMs: number,
    usedEventId?: string,
): RandomLifeEventRule | null {
    const rules = loadRandomLifeEventRules();
    const idx = rules.findIndex(item => item.id === id);
    if (idx < 0) return null;
    const rule = rules[idx];
    if (rule.lastFiredAt && firedAtMs <= rule.lastFiredAt) {
        return rule;
    }

    const todayKey = getLocalDateKey(firedAtMs);
    const prevCount = rule.dailyCountDate === todayKey ? rule.dailyCount : 0;
    const nextPool = usedEventId
        ? rule.eventPool.map(evt => evt.id === usedEventId ? { ...evt, lastUsedAt: firedAtMs } : evt)
        : rule.eventPool;
    const nextEvent = pickRandomEventItem(nextPool, usedEventId ?? rule.lastEventId);
    const nextDelayMs = pickNextDelayMs(rule.minIntervalMinutes, rule.maxIntervalMinutes);

    const nextRule = normalizeRule({
        ...rule,
        eventPool: nextPool,
        lastFiredAt: firedAtMs,
        lastEventId: usedEventId ?? rule.lastEventId,
        dailyCountDate: todayKey,
        dailyCount: prevCount + 1,
        nextFireAt: firedAtMs + nextDelayMs,
        nextEventText: nextEvent?.text ?? "",
        suppressedUntil: undefined,
        updatedAt: Date.now(),
    });
    rules[idx] = nextRule;
    saveRules(rules);
    return nextRule;
}

/** 用户手动取消/推迟当前生成时延后下一次触发（不计入今日次数）。 */
export function suppressRandomLifeEventUntil(id: string, untilMs: number): RandomLifeEventRule | null {
    return updateRandomLifeEventRule(id, (rule) => ({
        ...rule,
        suppressedUntil: Math.max(rule.suppressedUntil ?? 0, untilMs),
        nextFireAt: Math.max(rule.nextFireAt, untilMs),
    }));
}

/** 把 AI 根据记忆构思的新想法合并进角色的事件池，超出 maxAiIdeas 时淘汰最老的 AI 灵感（保留用户与内置条目）。 */
export function mergeAiIdeasIntoRandomLifePool(
    id: string,
    ideas: string[],
    evolvedAtMs = Date.now(),
): RandomLifeEventRule | null {
    const cleaned = ideas
        .map(text => text.replace(/^[-*•\d.)、\s]+/, "").trim().slice(0, 120))
        .filter(text => text.length >= 4);
    if (cleaned.length === 0) return null;

    return updateRandomLifeEventRule(id, (rule) => {
        const existingTexts = new Set(rule.eventPool.map(item => item.text));
        const additions: RandomLifeEventItem[] = [];
        for (const text of cleaned) {
            if (existingTexts.has(text)) continue;
            existingTexts.add(text);
            additions.push({
                id: makeRandomLifeEventId("ai"),
                text,
                source: "ai",
                createdAt: evolvedAtMs,
            });
        }
        if (additions.length === 0) {
            return { ...rule, lastIdeaEvolvedAt: evolvedAtMs };
        }
        const pinned = rule.eventPool.filter(item => item.source !== "ai");
        const aiItems = [...rule.eventPool.filter(item => item.source === "ai"), ...additions];
        const trimmedAi = aiItems.length > rule.maxAiIdeas
            ? aiItems.slice(aiItems.length - rule.maxAiIdeas)
            : aiItems;
        return {
            ...rule,
            eventPool: [...pinned, ...trimmedAi],
            lastIdeaEvolvedAt: evolvedAtMs,
        };
    }, { notifyBailout: false });
}

// ── 全局防撞车冷却追踪（与冷场重连 / 定时唤醒 / 随机生活事件共享） ──

const LAST_PROACTIVE_FIRED_KEY = "ai_phone_last_proactive_fired_v1";

function readProactiveFiredMap(): Record<string, number> {
    if (typeof window === "undefined") return {};
    try {
        const raw = kvGet(LAST_PROACTIVE_FIRED_KEY);
        const parsed = raw ? JSON.parse(raw) : null;
        return parsed && typeof parsed === "object" ? (parsed as Record<string, number>) : {};
    } catch {
        return {};
    }
}

/** 记录某角色刚刚触发/收到一条主动消息（含冷场重连、随机生活事件、定时唤醒）。 */
export function recordProactiveContactAt(characterId: string, atMs = Date.now()): void {
    if (typeof window === "undefined" || !characterId) return;
    const map = readProactiveFiredMap();
    if (!map[characterId] || atMs > map[characterId]) {
        map[characterId] = atMs;
        kvSet(LAST_PROACTIVE_FIRED_KEY, JSON.stringify(map));
    }
}

/** 读取该角色最近一次主动消息触发时刻（综合本地记录与持久化规则）。 */
export function getLastProactiveContactAt(characterId: string): number {
    if (!characterId) return 0;
    const map = readProactiveFiredMap();
    let latest = typeof map[characterId] === "number" ? map[characterId] : 0;
    for (const rule of loadRandomLifeEventRules()) {
        if (rule.characterId === characterId && rule.lastFiredAt && rule.lastFiredAt > latest) {
            latest = rule.lastFiredAt;
        }
    }
    return latest;
}
