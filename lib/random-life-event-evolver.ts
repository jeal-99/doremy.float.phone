// 根据角色人设、长期/核心记忆与最近聊天内容，为「随机生活事件池」自动构思新的生活灵感。
// 使用主绑定 API 或记忆总结辅助 API；失败静默降级，不打断正常主动消息发送。

import { simpleLLMCall } from "./api-helpers";
import { loadCharacters } from "./character-storage";
import { loadChatMessages, loadChatSessions, resolveSessionCharacterId } from "./chat-storage";
import { loadMemoryEntriesByType } from "./memory-storage";
import {
    loadRandomLifeEventRules,
    mergeAiIdeasIntoRandomLifePool,
    type RandomLifeEventRule,
} from "./random-life-event-storage";
import { loadApiConfigs, loadBindingConfig, resolveAuxiliaryApiConfig, resolveBinding } from "./settings-storage";

const EVOLVE_MIN_GAP_MS = 4 * 60 * 60 * 1000;
const evolvingRuleSet = new Set<string>();

function resolveIdeaApiConfig(characterId: string) {
    const bindings = loadBindingConfig();
    const slot = resolveBinding(bindings, characterId, "chat");
    const configs = loadApiConfigs();
    const chatApi = slot.apiConfigId ? configs.find(c => c.id === slot.apiConfigId) : null;
    if (chatApi) return chatApi;
    return resolveAuxiliaryApiConfig("memorySummaryApiConfigId");
}

function buildRecentChatDigest(sessionId: string, charName: string): string {
    const msgs = loadChatMessages(sessionId)
        .filter(m => !m.isRetracted && (m.role === "user" || m.role === "assistant") && m.content.trim())
        .slice(-14);
    if (msgs.length === 0) return "";
    return msgs
        .map(m => `${m.role === "user" ? "对方" : charName}: ${m.content.replace(/\s+/g, " ").trim().slice(0, 100)}`)
        .join("\n");
}

/**
 * 为指定随机生活事件规则构思 2~3 条贴合记忆的新事件灵感并合并进事件池。
 * @param options.force true=手动触发立即刷新；false=仅当距上次构思超过冷却且有新对话/记忆时自动构思。
 */
export async function evolveRandomLifeIdeasForRule(
    rule: RandomLifeEventRule,
    options?: { force?: boolean },
): Promise<{ ok: boolean; addedTexts: string[]; reason?: string }> {
    if (typeof window === "undefined") return { ok: false, addedTexts: [], reason: "仅浏览器可用" };
    if (!options?.force && !rule.autoEvolveFromMemory) {
        return { ok: false, addedTexts: [], reason: "未开启自动构思" };
    }
    if (evolvingRuleSet.has(rule.id)) {
        return { ok: false, addedTexts: [], reason: "正在构思中" };
    }

    const now = Date.now();
    if (!options?.force && rule.lastIdeaEvolvedAt && now - rule.lastIdeaEvolvedAt < EVOLVE_MIN_GAP_MS) {
        return { ok: false, addedTexts: [], reason: "冷却时间内跳过" };
    }

    const session = loadChatSessions().find(s => s.id === rule.sessionId);
    const characterId = session ? (resolveSessionCharacterId(session) ?? rule.characterId) : rule.characterId;
    const character = loadCharacters().find(c => c.id === characterId);
    if (!character) return { ok: false, addedTexts: [], reason: "找不到角色" };

    const apiConfig = resolveIdeaApiConfig(characterId);
    if (!apiConfig) return { ok: false, addedTexts: [], reason: "未配置可用 API" };

    evolvingRuleSet.add(rule.id);
    try {
        const [coreMem, longTermMem] = await Promise.all([
            loadMemoryEntriesByType(characterId, "core").catch(() => []),
            loadMemoryEntriesByType(characterId, "long_term").catch(() => []),
        ]);
        const coreDigest = coreMem.slice(-4).map(m => m.content.trim().slice(0, 220)).filter(Boolean).join("\n");
        const ltDigest = longTermMem.slice(-6).map(m => m.content.trim().slice(0, 220)).filter(Boolean).join("\n");
        const chatDigest = buildRecentChatDigest(rule.sessionId, character.name);

        if (!options?.force && !coreDigest && !ltDigest && !chatDigest) {
            return { ok: false, addedTexts: [], reason: "暂无足够记忆或聊天上下文" };
        }

        const existingList = rule.eventPool.map(e => `- ${e.text}`).join("\n");
        const prompt = [
            `请扮演构思助手，根据角色「${character.name}」的人设、记忆和最近聊天，构思 3 条 TA 平时在生活里可能会「突然想给对方发消息」的日常小事件/小念头。`,
            character.persona ? `【角色人设】\n${character.persona.slice(0, 600)}` : "",
            character.personality ? `【角色性格】${character.personality.slice(0, 200)}` : "",
            coreDigest ? `【核心记忆】\n${coreDigest}` : "",
            ltDigest ? `【近期长期记忆】\n${ltDigest}` : "",
            chatDigest ? `【最近聊天片段】\n${chatDigest}` : "",
            existingList ? `【事件池里已有的灵感（不要重复）】\n${existingList}` : "",
            "【要求】",
            "1. 每条写成 12~40 字的简短生活触发场景（第三人称或无主语动作描述），例如：\"路过常去的那家面包店发现出了新品，拍张照顺便问对方要不要带一份\"、\"翻到之前聊起过的那部电影正好上映了，想约对方或者吐槽两句\"。",
            "2. 要自然结合记忆里的共同习惯、喜好、约定、工作/学业生活节奏，不要写成生硬的问候语或写台词原文。",
            "3. 只输出 JSON 字符串数组，如 [\"事件1\", \"事件2\", \"事件3\"]，不要输出任何额外解释或代码块。",
        ].filter(Boolean).join("\n\n");

        const result = await simpleLLMCall(
            apiConfig,
            [{ role: "user", content: prompt }],
            { temperature: 0.85, max_tokens: 400, label: `随机事件构思·${character.name}` },
        );
        if (!result.content) {
            return { ok: false, addedTexts: [], reason: result.error || "模型未返回内容" };
        }

        const raw = result.content.replace(/```(?:json)?/gi, "").replace(/```/g, "").trim();
        let parsed: string[] = [];
        const start = raw.indexOf("[");
        const end = raw.lastIndexOf("]");
        if (start >= 0 && end > start) {
            try {
                const arr = JSON.parse(raw.slice(start, end + 1)) as unknown;
                if (Array.isArray(arr)) {
                    parsed = arr.map(v => String(v ?? "").trim()).filter(Boolean);
                }
            } catch { /* fall through */ }
        }
        if (parsed.length === 0) {
            parsed = raw.split(/\n+/).map(line => line.replace(/^[-*•\d.)、\s"“”]+/, "").replace(/["“”,，]+$/, "").trim()).filter(Boolean);
        }

        const beforeIds = new Set(loadRandomLifeEventRules().find(r => r.id === rule.id)?.eventPool.map(i => i.text) ?? []);
        const merged = mergeAiIdeasIntoRandomLifePool(rule.id, parsed.slice(0, 3), now);
        if (!merged) {
            return { ok: false, addedTexts: [], reason: "未提取到有效新灵感" };
        }
        const addedTexts = merged.eventPool.map(i => i.text).filter(t => !beforeIds.has(t));
        return { ok: true, addedTexts };
    } catch (err) {
        return { ok: false, addedTexts: [], reason: err instanceof Error ? err.message : String(err) };
    } finally {
        evolvingRuleSet.delete(rule.id);
    }
}
