import { loadCharacters } from "./character-storage";
import {
  loadBindingConfig,
  loadApiConfigs,
  loadPresets,
  loadRegexes,
  loadWorldBooks,
  resolveBinding,
  resolveUserIdentity,
} from "./settings-storage";
import type { ApiConfig, PresetConfig, RegexConfig, WorldBookConfig } from "./settings-types";
import { assemblePromptPayload, type LLMMessage } from "./llm-prompt-assembler";
import { previewMessagesForApi, sendLLMRequest, ChatEngineError } from "./chat-engine";
import { loadMemoryConfig, loadMemoryEntriesByType } from "./memory-storage";
import { retrieveCoreMemoriesForPrompt, retrieveMemoriesForPrompt } from "./memory-service";
import { formatCoreMemories, formatLongTermMemories } from "./memory-injector";
import { prepareShortTermContext } from "./short-term-assembler";
import { buildCalendarScheduleMarker, getCurrentCalendarScheduleForPrompt } from "./calendar-storage";
import { getWeekStartIso } from "./calendar-utils";
import { parseStoryResponse } from "./story-parser";
import { STORY_PARSER_VERSION } from "./story-parser";
import { loadStoryMessages, replaceStoryMessages, resolveActiveStorySchemes, loadStorySessionsForOwner, resolveStoryMemorySettings, type StoryCharacterSettings, type StoryMessage, type StoryMemorySettings } from "./story-storage";
import type { ChatMessage } from "./chat-storage";
import { MacroEngine } from "./macro-engine";

const DEFAULT_STORY_FOLD_TAGS = "think,thinking,summary,story_status,story_theater";
const DEFAULT_STORY_CONTEXT_EXCLUDED_TAGS = "think,thinking,story_theater";
const STORY_VOICE_FORMAT_PROMPT = `# 剧情正文格式
请使用与“独家特调”一致的正文语义格式：
- 「对白」：仅包裹角色真正说出口的人声；每次说话分别包裹，不要在括号内重复角色名。
- *心声*：包裹角色没有说出口的内心想法。
- 【场景】：单独一行，用于地点、时间或场景过场。
- ~强调~：只强调需要突出的短语。
- “……”：只用于物品、动作、环境等非人声发出的声音，不作为角色对白。
- 对白标点唯一格式：无论用户或历史消息里的对话使用什么标点形式（“”、""、『』、''等），你输出的角色对白一律使用「」，不要模仿用户的标点。
旁白、动作以及用户的话不得写进「」；不要解释这些格式，也不要输出额外的语音清单。`;

export type StoryGenerationOptions = {
  sessionFoldTags?: string;
  sessionContextExcludedTags?: string;
  settings?: StoryCharacterSettings;
  floatingChatContext?: string;
  /** 多人剧情角色列表；第一个角色仍作为 API、预设和语音绑定的主角色。 */
  participantIds?: string[];
  storyMemory?: {
    independent?: boolean;
    inheritRecentMemory?: boolean;
    startedAt?: string;
    sessionId?: string;
    ownerType?: "single" | "group";
    ownerId?: string;
    memorySettings?: StoryMemorySettings;
  };
  signal?: AbortSignal;
};

function selectStoryPresetPrompts(preset: PresetConfig | null, selectedIds?: string[]): PresetConfig | null {
  if (!preset || selectedIds === undefined) return preset;
  const allowed = new Set(selectedIds);
  // 条目最终是否生效以 prompt_order 为准（见 llm-prompt-assembler 的 isPromptEnabled），
  // 所以勾选结果要同时写到条目和顺序表，只改条目的 enabled 不会生效。
  const isTicked = (identifier: string, enabled: boolean) => enabled && allowed.has(identifier);
  return {
    ...preset,
    prompts: preset.prompts.map((prompt) => prompt.marker ? prompt : { ...prompt, enabled: isTicked(prompt.identifier, prompt.enabled) }),
    prompt_order: (preset.prompt_order || []).map((entry) => {
      const prompt = preset.prompts.find((item) => item.identifier === entry.identifier);
      return prompt && !prompt.marker ? { ...entry, enabled: isTicked(entry.identifier, entry.enabled) } : entry;
    }),
  };
}

function buildStorySettingsPrompt(settings: StoryCharacterSettings | undefined, userName: string): string {
  if (!settings) return "";
  // 字数收敛到 50–10000：用户存 0/负数按 50 生效，超过 10000 按 10000 生效
  const minChars = Math.max(50, Math.min(10000, settings.minChars ?? 800));
  const maxChars = Math.max(minChars, Math.min(10000, settings.maxChars ?? 1500));
  const perspective = settings.userPerspective === "third"
    ? "使用第三人称“TA”称呼用户"
    : settings.userPerspective === "username"
      ? `使用用户名“${userName}”称呼用户`
      : "使用第二人称“你”称呼用户";
  // 方案定义统一存于公用仓库，角色设置只带“启用哪一个”的 id
  const { proseStyle, status, theater } = resolveActiveStorySchemes(settings);
  return [
    "# 当前剧情 APP 专属生成设置",
    `正文长度以 ${minChars}—${maxChars} 字为目标；不得为了凑字数重复内容。`,
    perspective + "。",
    // 新建方案 prompt 留空时不注入（避免出现“文风方案【xxx】：”这样的空行）
    proseStyle?.prompt?.trim() ? `正文文风方案【${proseStyle.name}】（仅约束写作风格，不是尾部输出格式）：${proseStyle.prompt.trim()}` : (settings.proseStyle ? `文风：${settings.proseStyle}。` : ""),
    proseStyle?.prompt?.trim() ? "" : (settings.proseStylePrompt?.trim() || ""),
    settings.extraPrompt?.trim() || "",
    ...(settings.customPromptEntries || []).filter((item) => item.enabled && item.content.trim()).map((item) => `专属条目【${item.name || "未命名"}】：${item.content.trim()}`),
    status?.prompt?.trim() || "",
    theater?.prompt?.trim() || "",
  ].filter(Boolean).join("\n");
}

export type StoryGenerationResult = {
  rawText: string;
  renderedText: string;
  storySummary: string;
  regexSignature: string;
  parserVersion: number;
  promptMessages: LLMMessage[];
  model: string;
  presetName: string;
};

export type StoryPreviewResult = {
  messages: LLMMessage[];
  characterName: string;
  model: string;
  presetName: string;
};

function escapeTagName(tag: string): string {
  return tag.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function stripContextExcludedTags(text: string, excludedTags?: string): string {
  const tags = Array.from(new Set((excludedTags ?? DEFAULT_STORY_CONTEXT_EXCLUDED_TAGS).split(",").map(t => t.trim()).filter(Boolean)));
  if (tags.length === 0) return text;

  const tagAlternation = tags.map(escapeTagName).join("|");
  const rx = new RegExp(`<(${tagAlternation})>[\\s\\S]*?<\\/\\1>`, "gi");
  return text.replace(rx, "").replace(/\n{3,}/g, "\n\n").trim();
}

function toHistoryMessage(message: StoryMessage, contextExcludedTags?: string): ChatMessage {
  return {
    id: message.id,
    sessionId: message.sessionId,
    role: message.role,
    content: stripContextExcludedTags(message.rawContent, contextExcludedTags),
    status: "sent",
    createdAt: message.createdAt,
  };
}

function resolveStoryConfigs(characterId: string): {
  apiConfig: ApiConfig;
  preset: PresetConfig | null;
  regexes: RegexConfig[];
  worldBooks: WorldBookConfig[];
  regexSignature: string;
  summaryTag: string;
} {
  const character = loadCharacters().find((item) => item.id === characterId);
  if (!character) {
    throw new ChatEngineError(`Character not found: ${characterId}`);
  }

  const bindings = loadBindingConfig();
  const activeSlot = resolveBinding(bindings, characterId, "story");
  if (!activeSlot.apiConfigId) {
    throw new ChatEngineError(`No API Configuration bound for ${character.name}. Please go to Settings -> 绑定管理 -> 剧情 to assign one.`);
  }

  const apiConfig = loadApiConfigs().find((config) => config.id === activeSlot.apiConfigId);
  if (!apiConfig) {
    throw new ChatEngineError(`API Configuration not found for ${character.name}.`);
  }

  const presets = loadPresets();
  let preset = activeSlot.presetId ? presets.find((item) => item.id === activeSlot.presetId) || null : null;
  if (!preset) {
    preset = presets.find((item) => item.builtIn) ?? null;
  }

  const allRegexes = loadRegexes();
  const charBinding = bindings.characterBindings.find((item) => item.characterId === characterId);
  const storyOverrideRegexIds = charBinding?.appOverrides.story?.regexIds;
  const regexIds = storyOverrideRegexIds && storyOverrideRegexIds.length > 0
    ? storyOverrideRegexIds
    : activeSlot.regexIds || [];
  const regexes = regexIds
    .map((id) => allRegexes.find((regex) => regex.id === id))
    .filter(Boolean) as RegexConfig[];

  const allWorldBooks = loadWorldBooks();
  const worldBooks = (activeSlot.worldBookIds || [])
    .map((id) => allWorldBooks.find((worldBook) => worldBook.id === id))
    .filter(Boolean) as WorldBookConfig[];
  const summaryTag = preset?.story_summary_tag?.trim() || "summary";

  return {
    apiConfig,
    preset,
    regexes,
    worldBooks,
    regexSignature: [...regexes.map((regex) => `${regex.id}:${regex.updatedAt}`), `summary:${summaryTag}`].join("|"),
    summaryTag,
  };
}

export function getStoryRenderSignature(characterId: string): { regexSignature: string; parserVersion: number; regexes: RegexConfig[] } {
  const { regexSignature, regexes } = resolveStoryConfigs(characterId);
  return {
    regexSignature,
    parserVersion: STORY_PARSER_VERSION,
    regexes,
  };
}

export async function generateStoryCompletion(
  characterId: string,
  history: StoryMessage[],
  options?: StoryGenerationOptions,
): Promise<StoryGenerationResult> {
  const character = loadCharacters().find((item) => item.id === characterId);
  if (!character) {
    throw new ChatEngineError(`Character not found: ${characterId}`);
  }

  const { apiConfig, preset: resolvedPreset, regexes, worldBooks, regexSignature, summaryTag } = resolveStoryConfigs(characterId);
  const preset = selectStoryPresetPrompts(resolvedPreset, options?.settings?.enabledPresetPromptIds);
  const effectiveFoldTags = options?.sessionFoldTags?.trim() || DEFAULT_STORY_FOLD_TAGS;
  const effectiveContextExcludedTags = options?.sessionContextExcludedTags?.trim() || DEFAULT_STORY_CONTEXT_EXCLUDED_TAGS;
  const llmMessages = await buildStoryPromptMessages(
    characterId,
    history,
    preset,
    regexes,
    worldBooks,
    effectiveContextExcludedTags,
    options?.settings,
    options?.floatingChatContext,
    options?.participantIds,
    options?.storyMemory,
  );

  const userIdentity = resolveUserIdentity(characterId, "story");
  const macroEngine = new MacroEngine(character.name, userIdentity?.name ?? "用户");

  const rawOutput = await sendLLMRequest(apiConfig, preset, llmMessages, regexes, {
    characterName: character.name,
  }, { skipOutputRegex: true, includeReasoning: true, appId: "story", appTags: ["story"], signal: options?.signal });

  const parsed = parseStoryResponse(rawOutput, regexes, {
    summaryTag,
    foldTags: effectiveFoldTags,
    macroEngine,
    activeTags: ["story"],
  });
  return {
    rawText: parsed.rawText,
    renderedText: parsed.renderedText,
    storySummary: parsed.summaryText,
    regexSignature,
    parserVersion: STORY_PARSER_VERSION,
    promptMessages: llmMessages,
    model: apiConfig.defaultModel,
    presetName: preset?.name || "默认预设",
  };
}

async function buildStoryPromptMessages(
  characterId: string,
  history: StoryMessage[],
  preset: PresetConfig | null,
  regexes: RegexConfig[],
  worldBooks: WorldBookConfig[],
  contextExcludedTags: string = DEFAULT_STORY_CONTEXT_EXCLUDED_TAGS,
  settings?: StoryCharacterSettings,
  floatingChatContext?: string,
  participantIds?: string[],
  storyMemory?: StoryGenerationOptions["storyMemory"],
): Promise<LLMMessage[]> {
  const character = loadCharacters().find((item) => item.id === characterId);
  if (!character) {
    throw new ChatEngineError(`Character not found: ${characterId}`);
  }

  const userIdentity = resolveUserIdentity(characterId, "story");
  const historyMessages = history.map((message) => toHistoryMessage(message, contextExcludedTags));
  const memConfig = loadMemoryConfig();
  const memorySettings = storyMemory?.memorySettings
    ? { ...resolveStoryMemorySettings(), ...storyMemory.memorySettings }
    : resolveStoryMemorySettings({ independentStory: storyMemory?.independent });
  // 分线自己的完整聊天历史始终进入上下文；各开关只控制外部记忆来源。
  // ── 按剧情目录时间线与故事日期锚点自动过滤前序/未来记忆 ──
  const timelineSessions = storyMemory?.ownerId
    ? loadStorySessionsForOwner(storyMemory.ownerType || "single", storyMemory.ownerId)
    : [];
  const currentTimelineIdx = storyMemory?.sessionId
    ? timelineSessions.findIndex((session) => session.id === storyMemory.sessionId)
    : -1;
  const currentStorySession = currentTimelineIdx >= 0 ? timelineSessions[currentTimelineIdx] : undefined;
  const timelineAutoIsolate = memorySettings.timelineAutoIsolate !== false && currentTimelineIdx >= 0;
  // 排在当前节前面的章节（第 1..N-1 节）视为“已发生的前序故事”，排在当前节及之后的视为“未来/平行章节”。
  const priorSessions = timelineAutoIsolate ? timelineSessions.slice(0, currentTimelineIdx) : [];
  const futureSessionIds = new Set(
    timelineAutoIsolate ? timelineSessions.slice(currentTimelineIdx + 1).map((session) => session.id) : [],
  );
  const priorSessionIds = priorSessions.map((session) => session.id);

  // 若当前章节设置了故事日期锚点（如 2024-11-28），则把该日期当天 23:59:59 作为其他 APP（如聊天）与长期记忆的截止线；
  // 没设日期锚点但排在前面有未来章节时，取最早未来章节的创建时间/消息时间作为时间上限防剧透。
  const parseAnchorCutoffIso = (anchor?: string): string | undefined => {
    const trimmed = anchor?.trim();
    if (!trimmed) return undefined;
    if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) {
      const endOfDay = new Date(`${trimmed}T23:59:59.999`);
      return Number.isFinite(endOfDay.getTime()) ? endOfDay.toISOString() : undefined;
    }
    const parsed = new Date(trimmed);
    return Number.isFinite(parsed.getTime()) ? parsed.toISOString() : undefined;
  };
  const anchorCutoffIso = parseAnchorCutoffIso(currentStorySession?.storyDateAnchor);

  const usePublicShortTerm = memorySettings.readPublicShortTermMemory || memorySettings.readOtherAppsMemory;
  const context = usePublicShortTerm
    ? prepareShortTermContext(characterId, "story", {
      userName: userIdentity?.name ?? "用户",
      history: historyMessages,
      afterTimestamp: !storyMemory?.memorySettings && storyMemory?.inheritRecentMemory === false ? storyMemory.startedAt : undefined,
      beforeTimestamp: timelineAutoIsolate ? anchorCutoffIso : undefined,
      allowedStorySessionIds: timelineAutoIsolate ? priorSessionIds : undefined,
      includeOtherApps: memorySettings.readOtherAppsMemory,
      includeStoryPublic: memorySettings.readPublicShortTermMemory,
    })
    : {
      recentBlocks: [],
      truncatedHistory: historyMessages,
      wbActivationContext: historyMessages.slice(-10).map((message) => message.content).join("\n"),
      unifiedRecentItems: [],
    };
  const { recentBlocks, truncatedHistory, wbActivationContext, unifiedRecentItems } = context;

  let memories: Awaited<ReturnType<typeof retrieveMemoriesForPrompt>> | null = null;
  let coreMemories: Awaited<ReturnType<typeof retrieveCoreMemoriesForPrompt>> | null = null;
  [memories, coreMemories] = await Promise.all([
    memorySettings.readLongTermMemory
      ? retrieveMemoriesForPrompt(characterId, wbActivationContext, memConfig).catch(() => null)
      : Promise.resolve(null),
    memorySettings.readCoreMemory
      ? retrieveCoreMemoriesForPrompt(characterId, memConfig).catch(() => null)
      : Promise.resolve(null),
  ]);

  if (timelineAutoIsolate) {
    const storySessionById = new Map(timelineSessions.map((session) => [session.id, session]));
    const isAllowedMemoryEntry = (entry: { createdAt?: string; metadata?: Record<string, unknown> }) => {
      const sourceIds = Array.isArray(entry.metadata?.sourceSessionIds)
        ? entry.metadata.sourceSessionIds.map(String)
        : [];
      // 只要该记忆总结中包含当前节或未来章节的内容，就在写当前节时整条屏蔽，避免剧透后续发展。
      if (sourceIds.some((id) => id === storyMemory?.sessionId || futureSessionIds.has(id))) {
        return false;
      }
      // 如果这条记忆专门来自排在当前节前面的章节，则即使后来才总结，也放行。
      const fromPriorStory = sourceIds.length > 0 && sourceIds.every((id) => {
        const idx = timelineSessions.findIndex((session) => session.id === id);
        return idx >= 0 && idx < currentTimelineIdx;
      });
      if (fromPriorStory) return true;
      // 若当前章节设置了故事日期锚点，则屏蔽锚点日期之后才产生的非前序剧情记忆（如未来日期的聊天总结）。
      if (anchorCutoffIso && entry.createdAt && entry.createdAt > anchorCutoffIso) {
        // 例外：如果条目的故事日期锚点早于当前锚点，也不应屏蔽；目前由 sourceIds 已判断前序剧情。
        const hasAnyPriorSession = sourceIds.some((id) => {
          const s = storySessionById.get(id);
          const sAnchor = parseAnchorCutoffIso(s?.storyDateAnchor);
          return Boolean(sAnchor && sAnchor <= anchorCutoffIso);
        });
        if (!hasAnyPriorSession) return false;
      }
      return true;
    };
    if (memories) memories = memories.filter(isAllowedMemoryEntry);
    if (coreMemories) coreMemories = coreMemories.filter(isAllowedMemoryEntry);
  }

  // 自动前序剧情 + 用户手动指定的其他分线（两者去重合并，不再要求手动两头互勾才能读前几节）。
  let sharedBranchContext = "";
  const collectSessions: Array<{ session: (typeof timelineSessions)[number]; autoPrior: boolean }> = [];
  const seenCollectIds = new Set<string>();
  if (timelineAutoIsolate) {
    for (const prior of priorSessions) {
      if (!seenCollectIds.has(prior.id)) {
        seenCollectIds.add(prior.id);
        collectSessions.push({ session: prior, autoPrior: true });
      }
    }
  }
  if (memorySettings.readOtherBranchMemory && storyMemory?.sessionId && storyMemory.ownerId) {
    const allowedIds = new Set(memorySettings.readableBranchIds || []);
    const siblingSessions = loadStorySessionsForOwner(storyMemory.ownerType || "single", storyMemory.ownerId)
      .filter((session) => session.id !== storyMemory.sessionId && allowedIds.has(session.id) && !futureSessionIds.has(session.id));
    for (const sibling of siblingSessions) {
      if (!seenCollectIds.has(sibling.id)) {
        seenCollectIds.add(sibling.id);
        collectSessions.push({ session: sibling, autoPrior: false });
      }
    }
  }

  if (collectSessions.length > 0) {
    const snippets: string[] = [];
    for (const { session: sibling, autoPrior } of collectSessions) {
      const siblingSettings = resolveStoryMemorySettings(sibling);
      // 自动时间线模式下只跳过明确关闭共享的；手选模式照旧要求双方勾选。
      if (!autoPrior && !siblingSettings.allowOtherBranchesRead) continue;
      if (autoPrior && siblingSettings.allowOtherBranchesRead === false) continue;
      const baseLabel = (sibling.branchId || "main") === "main"
        ? (sibling.branchName?.trim() || "主线剧情")
        : (sibling.branchName?.trim() || "未命名分线");
      const timeTag = [sibling.storyDateAnchor?.trim(), sibling.storyTimeLabel?.trim()].filter(Boolean).join(" · ");
      const label = timeTag ? `${baseLabel}（${timeTag}）` : baseLabel;

      const shouldReadBranch = autoPrior
        ? (siblingSettings.writeBranchMemory || siblingSettings.writePublicShortTermMemory)
        : (siblingSettings.sharedMemoryTypes.includes("branch") && siblingSettings.writeBranchMemory);
      if (shouldReadBranch) {
        const msgs = loadStoryMessages(sibling.id).filter((message) => message.role === "assistant");
        const branchSummary = msgs
          .map((message) => {
            const explicitBranch = message.branchMemorySummary?.trim();
            const fallbackSummary = message.storySummary?.trim();
            return explicitBranch || fallbackSummary || "";
          })
          .filter(Boolean)
          .slice(-12);
        // 如果这节还没有提取 <summary>（比如是粘贴导入的文章），回退取正文前 260 字作前情摘要，保证“第 3 节能读到第 1、2 节”。
        const fallbackExcerpt = branchSummary.length === 0 && msgs.length > 0
          ? msgs.slice(-2).map((m) => stripMarkupForTimelineAnalysis(m.rawContent).slice(0, 260)).filter(Boolean)
          : [];
        const finalSummary = branchSummary.length ? branchSummary : fallbackExcerpt;
        if (finalSummary.length) snippets.push(`【${autoPrior ? "前序剧情" : "分线摘要"}：${label}】\n${finalSummary.join("\n")}`);
      }

      if (!autoPrior && siblingSettings.sharedMemoryTypes.includes("public_short_term") && siblingSettings.writePublicShortTermMemory) {
        const publicSummary = loadStoryMessages(sibling.id)
          .filter((message) => message.role === "assistant" && Boolean(message.storySummary))
          .slice(-12)
          .map((message) => message.storySummary?.trim())
          .filter((value): value is string => Boolean(value));
        if (publicSummary.length) snippets.push(`【分线公共短期事件：${label}】\n${publicSummary.join("\n")}`);
      }

      const belongsExclusivelyToSibling = (entry: { metadata?: Record<string, unknown> }) => {
        const ids = Array.isArray(entry.metadata?.sourceSessionIds) ? entry.metadata?.sourceSessionIds.map(String) : [];
        return ids.length === 1 && ids[0] === sibling.id;
      };
      if (!autoPrior && siblingSettings.sharedMemoryTypes.includes("long_term") && siblingSettings.writeLongTermMemory) {
        const entries = (await loadMemoryEntriesByType(characterId, "long_term")).filter(belongsExclusivelyToSibling);
        if (entries.length) snippets.push(`【分线长期记忆：${label}】\n${entries.slice(-8).map((entry) => entry.content).join("\n")}`);
      }
      if (!autoPrior && siblingSettings.sharedMemoryTypes.includes("core") && siblingSettings.writeCoreMemory) {
        const entries = (await loadMemoryEntriesByType(characterId, "core")).filter(belongsExclusivelyToSibling);
        if (entries.length) snippets.push(`【分线核心记忆：${label}】\n${entries.slice(-8).map((entry) => entry.content).join("\n")}`);
      }
    }
    sharedBranchContext = snippets.join("\n\n");
  }

  const now = new Date();

  const messages = assemblePromptPayload({
    character,
    history: truncatedHistory,
    preset,
    worldBooks,
    regexes,
    userIdentity,
    appId: "story",
    // 本分线自己的聊天记录始终带上，不取决于预设里有没有开「短期记忆」标记。
    // 各记忆开关只管要不要读别的来源（公共短期记忆、长期 / 核心记忆、其他分线）。
    alwaysInjectHistory: true,
    scheduleSummary: buildCalendarScheduleMarker("character", characterId, getWeekStartIso(now)),
    currentSchedule: getCurrentCalendarScheduleForPrompt("character", characterId, now),
    coreMemories: coreMemories ? formatCoreMemories(coreMemories) : "",
    longTermMemories: memories ? formatLongTermMemories(memories) : "",
    worldBookActivationContext: wbActivationContext,
    recentBlocks,
    unifiedRecentItems,
  });
  const settingsPrompt = buildStorySettingsPrompt(settings, userIdentity?.name ?? "用户");
  const participantCharacters = Array.from(new Set(participantIds || []))
    .map((id) => loadCharacters().find((item) => item.id === id))
    .filter((item): item is NonNullable<typeof item> => Boolean(item));
  if (participantCharacters.length > 1) {
    const roster = participantCharacters.map((item, index) => {
      const profile = item.briefPersona?.trim() || item.personality?.trim() || item.persona?.trim();
      return `${index + 1}. ${item.name}${profile ? `：${profile}` : ""}`;
    }).join("\n");
    messages.push({
      role: "system",
      content: `# 多人见面剧情\n当前场景共有以下角色：\n${roster}\n请让每个角色保持各自人设、称呼和行动逻辑，按场景自然分配对白与反应；不要把多人合并成同一个说话者，也不要代替用户决定行动。`,
    });
  }
  if (currentStorySession && (currentStorySession.storyDateAnchor?.trim() || currentStorySession.storyTimeLabel?.trim())) {
    const anchorInfo = [
      currentStorySession.storyDateAnchor?.trim() ? `故事发生日期：${currentStorySession.storyDateAnchor.trim()}` : "",
      currentStorySession.storyTimeLabel?.trim() ? `时间线阶段：${currentStorySession.storyTimeLabel.trim()}` : "",
    ].filter(Boolean).join("；");
    messages.push({
      role: "system",
      content: `# 当前章节时间锚点\n当前剧情处于「${anchorInfo}」。请严格以该时间点与角色当时的关系状态推进描写；切勿引用该时间点之后才发生的未来事件或记忆。`,
    });
  }
  if (sharedBranchContext.trim()) {
    messages.push({ role: "system", content: `# 前序剧情与获准共享的分线记忆\n以下是按剧情时间线位于当前章节之前的故事摘要，或获准共享的分线摘要；可作为人物已有经历与伏笔承接，不要把未发生或平行分线里的细节当作当前正在发生的对话：\n${sharedBranchContext}` });
  }
  if (!memorySettings.readCoreMemory && !memorySettings.readLongTermMemory && !memorySettings.readPublicShortTermMemory && !sharedBranchContext) {
    messages.push({ role: "system", content: "# 分线记忆隔离\n本分线不读取角色公共核心、长期或短期记忆；只根据角色设定与本分线自身聊天历史继续。" });
  }
  if (settingsPrompt) messages.push({ role: "system", content: settingsPrompt });
  if (settings?.floatingPhoneInContext && floatingChatContext?.trim()) {
    messages.push({ role: "system", content: `# 悬浮小手机最近线上聊天\n以下记录用于衔接线上与线下剧情，不要逐字复述：\n${floatingChatContext.trim()}` });
  }
  messages.push({ role: "system", content: STORY_VOICE_FORMAT_PROMPT });
  return messages;
}

export async function previewStoryPromptPayload(
  characterId: string,
  history: StoryMessage[],
  options?: { sessionContextExcludedTags?: string },
): Promise<StoryPreviewResult> {
  const character = loadCharacters().find((item) => item.id === characterId);
  if (!character) {
    throw new ChatEngineError(`Character not found: ${characterId}`);
  }
  const { apiConfig, preset, regexes, worldBooks } = resolveStoryConfigs(characterId);
  const effectiveContextExcludedTags = options?.sessionContextExcludedTags?.trim() || DEFAULT_STORY_CONTEXT_EXCLUDED_TAGS;
  const llmMessages = await buildStoryPromptMessages(characterId, history, preset, regexes, worldBooks, effectiveContextExcludedTags);
  return {
    messages: previewMessagesForApi(apiConfig, preset, llmMessages),
    characterName: character.name,
    model: apiConfig.defaultModel,
    presetName: preset?.name || "默认预设",
  };
}

export function rebuildStorySessionRenderCache(characterId: string, sessionId: string, options?: { sessionFoldTags?: string }): StoryMessage[] {
  const { regexSignature, parserVersion } = getStoryRenderSignature(characterId);
  const { regexes, summaryTag } = resolveStoryConfigs(characterId);
  const effectiveFoldTags = options?.sessionFoldTags?.trim() || DEFAULT_STORY_FOLD_TAGS;

  const character = loadCharacters().find((c) => c.id === characterId);
  const userIdentity = resolveUserIdentity(characterId, "story");
  const macroEngine = new MacroEngine(character?.name ?? "", userIdentity?.name ?? "用户");

  const rebuilt = loadStoryMessages(sessionId).map((message) => {
    if (message.role !== "assistant") {
      return {
        ...message,
        renderedContent: message.renderedContent || message.rawContent,
        regexSignature,
        parserVersion,
      };
    }
    const parsed = parseStoryResponse(message.rawContent, regexes, {
      summaryTag,
      foldTags: effectiveFoldTags,
      macroEngine,
      activeTags: ["story"],
    });
    return {
      ...message,
      renderedContent: parsed.renderedText,
      storySummary: parsed.summaryText || message.storySummary,
      regexSignature,
      parserVersion,
    };
  });
  replaceStoryMessages(sessionId, rebuilt);
  return rebuilt;
}

export type StoryTimelinePlacementRecommendation = {
  /** 建议插入到排序后第几个位置（0 表示最前面，sessions.length 表示最后面）。 */
  recommendedIndex: number;
  /** 从文章/剧情标题或正文提取的建议时间线标签（如「三年前 · 初雪」）。 */
  suggestedTimeLabel: string;
  /** 从内容识别出的可选故事日期锚点（YYYY-MM-DD，无法确定具体日期则为空）。 */
  suggestedDateAnchor?: string;
  /** 识别理由说明。 */
  reason: string;
  /** 识别方式：ai 或 rule。 */
  source: "ai" | "rule";
};

function stripMarkupForTimelineAnalysis(text: string): string {
  return text
    .replace(/<(?:think|thinking|story_status|story_theater|summary)[^>]*>[\s\S]*?<\/(?:think|thinking|story_status|story_theater|summary)>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function inferTimeLabelByRules(title: string, content: string): string {
  const combined = `${title}\n${content}`;
  const explicitMatch = combined.match(/(\d{4}\s*年(?:\s*\d{1,2}\s*月(?:\s*\d{1,2}\s*日)?)?|[一二三四五六七八九十百\d]+\s*年前(?:\s*[春夏秋冬初雪盛夏深秋寒冬]*)?|(?:少年|童年|中学|高中|大学|相遇前|初遇|重逢|旧日|过去|去年|那年)(?:[·\s]*[春夏秋冬夜晚雨雪晴]*))/);
  if (explicitMatch && explicitMatch[1]) {
    return explicitMatch[1].replace(/\s+/g, " ").trim().slice(0, 24);
  }
  return "";
}

function inferDateAnchorByRules(title: string, content: string, fallbackCreatedAt?: string): string {
  const combined = `${title}\n${content}`;
  const full = combined.match(/(\d{4})[-/.年]\s*(\d{1,2})[-/.月]\s*(\d{1,2})\s*日?/);
  if (full) {
    const y = full[1];
    const m = full[2].padStart(2, "0");
    const d = full[3].padStart(2, "0");
    return `${y}-${m}-${d}`;
  }
  const md = combined.match(/(?:^|[^\d])(\d{1,2})[.月/](\d{1,2})(?:日|号)?(?=$|[^\d])/);
  if (md) {
    const month = Number(md[1]);
    const day = Number(md[2]);
    if (month >= 1 && month <= 12 && day >= 1 && day <= 31) {
      const refYear = fallbackCreatedAt ? new Date(fallbackCreatedAt).getFullYear() : new Date().getFullYear();
      const year = Number.isFinite(refYear) && refYear > 1900 ? refYear : new Date().getFullYear();
      return `${year}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
    }
  }
  return "";
}

export type BatchStoryTimelineStampResult = {
  sessionId: string;
  suggestedDateAnchor: string;
  suggestedTimeLabel: string;
  recommendedOrderIndex: number;
  reason: string;
  source: "ai" | "rule";
};

/**
 * 批量识别已有多个剧情章节的故事时间线：
 * 结合标题、正文前几段与已有标签，一次性推断每节的建议时间标签、日期锚点与先后顺序。
 */
export async function analyzeBatchStoryTimelines(
  characterId: string,
  sessions: Array<{
    id: string;
    branchId?: string;
    branchName?: string;
    storyTimeLabel?: string;
    storyDateAnchor?: string;
    createdAt?: string;
    lastMessagePreview?: string;
  }>,
): Promise<BatchStoryTimelineStampResult[]> {
  if (!sessions.length) return [];

  const sessionSummaries = sessions.map((session, idx) => {
    const msgs = loadStoryMessages(session.id);
    const title = (session.branchId || "main") === "main"
      ? (session.branchName?.trim() || "主线剧情")
      : (session.branchName?.trim() || `分线 ${idx + 1}`);
    const bodyExcerpt = msgs
      .slice(0, 4)
      .map((msg) => stripMarkupForTimelineAnalysis(msg.rawContent))
      .filter(Boolean)
      .join(" / ")
      .slice(0, 420) || session.lastMessagePreview || "（暂无正文）";
    const ruleLabel = session.storyTimeLabel?.trim() || inferTimeLabelByRules(title, bodyExcerpt);
    const ruleDate = session.storyDateAnchor?.trim() || inferDateAnchorByRules(title, bodyExcerpt, session.createdAt);
    return {
      session,
      idx,
      title,
      bodyExcerpt,
      ruleLabel,
      ruleDate,
    };
  });

  try {
    const { apiConfig, preset, regexes } = resolveStoryConfigs(characterId);
    const catalogText = sessionSummaries.map((item) => [
      `[${item.idx}] id=${item.session.id}`,
      `名称=${item.title}`,
      item.session.storyDateAnchor ? `现有日期=${item.session.storyDateAnchor}` : "",
      item.session.storyTimeLabel ? `现有标签=${item.session.storyTimeLabel}` : "",
      `正文摘录=${item.bodyExcerpt}`,
    ].filter(Boolean).join("｜")).join("\n");

    const prompt = `你是一个剧情时间线整理助手。下面列出同一角色名下的 ${sessions.length} 个剧情章节，请根据正文与标题判断每个章节各自发生的时间点与先后顺序。\n\n章节列表：\n${catalogText}\n\n请只输出一个 JSON 数组（不要 markdown 代码块），每个元素对应一个章节：\n[{"id":"章节id","dateAnchor":"YYYY-MM-DD格式日期（若文中只有月日如11.28可补全合理年份；实在无法判断具体日期填空字符串）","timeLabel":"简短时间阶段标签，不超过14字，如：三年前·初雪 / 11月28日·雨夜","orderIndex":从早到晚的排序序号(0起始整数),"reason":"不超过25字说明"}]`;

    const raw = await sendLLMRequest(
      apiConfig,
      preset,
      [{ role: "user", content: prompt }],
      regexes,
      { characterName: "时间线助手", userName: "用户" },
      { skipOutputRegex: true, appId: "story", appTags: ["story", "timeline_batch_analyze"] },
    );

    const arrMatch = raw.match(/\[[\s\S]*\]/);
    if (arrMatch) {
      const parsed = JSON.parse(arrMatch[0]) as Array<{
        id?: unknown;
        dateAnchor?: unknown;
        timeLabel?: unknown;
        orderIndex?: unknown;
        reason?: unknown;
      }>;
      if (Array.isArray(parsed) && parsed.length > 0) {
        const byId = new Map(parsed.map((row) => [String(row.id ?? ""), row]));
        return sessionSummaries.map((item) => {
          const hit = byId.get(item.session.id);
          const dateStr = typeof hit?.dateAnchor === "string" && /^\d{4}-\d{2}-\d{2}$/.test(hit.dateAnchor.trim())
            ? hit.dateAnchor.trim()
            : item.ruleDate;
          const labelStr = typeof hit?.timeLabel === "string" && hit.timeLabel.trim()
            ? hit.timeLabel.trim().slice(0, 24)
            : (item.ruleLabel || (dateStr ? dateStr : `时间点 ${item.idx + 1}`));
          const orderNum = Number(hit?.orderIndex);
          const recommendedOrderIndex = Number.isFinite(orderNum) ? Math.max(0, Math.trunc(orderNum)) : item.idx;
          const reason = typeof hit?.reason === "string" && hit.reason.trim()
            ? hit.reason.trim().slice(0, 60)
            : "已根据章节正文自动识别时间线索";
          return {
            sessionId: item.session.id,
            suggestedDateAnchor: dateStr,
            suggestedTimeLabel: labelStr,
            recommendedOrderIndex,
            reason,
            source: "ai",
          };
        });
      }
    }
  } catch {
    // AI 不可用时无缝回落规则推断
  }

  return sessionSummaries.map((item) => ({
    sessionId: item.session.id,
    suggestedDateAnchor: item.ruleDate,
    suggestedTimeLabel: item.ruleLabel || (item.ruleDate ? item.ruleDate : `时间点 ${item.idx + 1}`),
    recommendedOrderIndex: item.idx,
    reason: item.ruleDate || item.ruleLabel ? "已按正文时间关键词识别" : "未发现明确日期词，可手动微调",
    source: "rule",
  }));
}

/** 根据文章内容与已有主线/分线目录，识别合适的放置时间线位置与时间标签。 */
export async function analyzeStoryTimelinePlacement(
  characterId: string,
  params: {
    articleTitle: string;
    articleContent: string;
    existingSessions: Array<{
      id: string;
      branchId?: string;
      branchName?: string;
      storyTimeLabel?: string;
      lastMessagePreview?: string;
      createdAt?: string;
    }>;
  },
): Promise<StoryTimelinePlacementRecommendation> {
  const existing = params.existingSessions;
  const fallbackLabel = inferTimeLabelByRules(params.articleTitle, params.articleContent) || "新故事节点";
  const cleanedBody = stripMarkupForTimelineAnalysis(params.articleContent).slice(0, 1800);
  const titleText = params.articleTitle.trim() || "未命名故事";

  if (!existing.length) {
    return {
      recommendedIndex: 0,
      suggestedTimeLabel: fallbackLabel,
      reason: "当前目录为空，将作为第 1 节放入时间线。",
      source: "rule",
    };
  }

  try {
    const { apiConfig, preset, regexes } = resolveStoryConfigs(characterId);
    const directoryDesc = existing.map((item, idx) => {
      const name = (item.branchId || "main") === "main" ? "主线剧情" : (item.branchName || `分线 ${idx + 1}`);
      const timeTag = item.storyTimeLabel ? `时间线标签「${item.storyTimeLabel}」` : "未标时间";
      const snippet = loadStoryMessages(item.id)
        .slice(0, 2)
        .map((msg) => stripMarkupForTimelineAnalysis(msg.rawContent).slice(0, 120))
        .filter(Boolean)
        .join(" / ") || item.lastMessagePreview || "（暂无正文）";
      return `[位置 ${idx}] ${name}｜${timeTag}｜摘要：${snippet}`;
    }).join("\n");

    const prompt = `你是一个剧情时间线编辑助手。请阅读「待插入故事内容」以及「当前故事目录（按时间线从早到晚排列）」，判断新故事按剧情发生的时间先后应该放在第几个位置。\n\n当前目录（索引 0 到 ${existing.length - 1}，共 ${existing.length} 节）：\n${directoryDesc}\n\n待插入故事标题：${titleText}\n待插入故事内容：\n${cleanedBody || "（仅提供了标题）"}\n\n请只输出一行合法 JSON（不要 markdown 代码块），格式如下：\n{"insertIndex": 整数(0到${existing.length}之间，0表示放在最前面，${existing.length}表示放在最后面), "dateAnchor": "YYYY-MM-DD格式日期（若文中只有月日可补全合理年份，无明确日期填空字符串）", "timeLabel": "从内容提炼的简短时间标签（不超过14字，例如：三年前·初雪 / 相遇后·夏夜）", "reason": "不超过40字的判断依据"}`;

    const raw = await sendLLMRequest(
      apiConfig,
      preset,
      [{ role: "user", content: prompt }],
      regexes,
      { characterName: "时间线助手", userName: "用户" },
      { skipOutputRegex: true, appId: "story", appTags: ["story", "timeline_analyze"] },
    );

    const jsonMatch = raw.match(/\{[\s\S]*\}/);
    if (jsonMatch) {
      const parsed = JSON.parse(jsonMatch[0]) as { insertIndex?: unknown; dateAnchor?: unknown; timeLabel?: unknown; reason?: unknown };
      const idxRaw = Number(parsed.insertIndex);
      const recommendedIndex = Number.isFinite(idxRaw)
        ? Math.max(0, Math.min(existing.length, Math.trunc(idxRaw)))
        : existing.length;
      const suggestedDateAnchor = typeof parsed.dateAnchor === "string" && /^\d{4}-\d{2}-\d{2}$/.test(parsed.dateAnchor.trim())
        ? parsed.dateAnchor.trim()
        : inferDateAnchorByRules(params.articleTitle, params.articleContent);
      const suggestedTimeLabel = typeof parsed.timeLabel === "string" && parsed.timeLabel.trim()
        ? parsed.timeLabel.trim().slice(0, 24)
        : fallbackLabel;
      const reason = typeof parsed.reason === "string" && parsed.reason.trim()
        ? parsed.reason.trim().slice(0, 80)
        : "已结合既有章节时间线与正文脉络给出放置建议。";
      return {
        recommendedIndex,
        suggestedTimeLabel,
        suggestedDateAnchor,
        reason,
        source: "ai",
      };
    }
  } catch {
    // AI 未配置或调用失败时回落规则启发式识别，保证始终可用
  }

  // 规则兜底：若能识别出“前/少年/过去/旧”倾向往前排，否则放到末尾
  const lowerHint = `${titleText} ${cleanedBody}`;
  const isPastHint = /(年前|以前|过去|童年|少年|中学|高中|大学|相遇前|从前|旧事|回忆|初遇)/.test(lowerHint);
  const recommendedIndex = isPastHint ? 0 : existing.length;
  return {
    recommendedIndex,
    suggestedTimeLabel: fallbackLabel,
    reason: isPastHint
      ? "内容包含早期/回忆时间线索，建议放在较前位置（可在下方手动微调）。"
      : "未检测到更早时间线索，建议追加到末尾或手动选择插入位置。",
    source: "rule",
  };
}
