"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import {
  ChevronLeftIcon,
  ChevronRightIcon,
  ArrowDownTrayIcon,
  LockClosedIcon,
  LockOpenIcon,
  PlusIcon,
  SparklesIcon,
  TrashIcon,
  XMarkIcon,
} from "@heroicons/react/24/solid";
import { GripVertical } from "lucide-react";
import { Avatar } from "@/components/ui/primitives";
import type { Character } from "@/lib/character-types";
import { analyzeBatchStoryTimelines, analyzeStoryTimelinePlacement } from "@/lib/story-engine";
import { DEFAULT_STORY_MEMORY_SETTINGS, resolveStoryMemorySettings, type StoryGroup, type StorySession, type StoryMemorySettings } from "@/lib/story-storage";
import { fileToUserAvatarDataUrl } from "@/lib/user-avatar-image";

export type StoryBranchCreateInput = {
  name: string;
  inheritRecentMemory: boolean;
  independentStory: boolean;
  memorySettings: StoryMemorySettings;
  insertIndex?: number;
  storyTimeLabel?: string;
  storyDateAnchor?: string;
  initialContent?: string;
};

type StoryPaginationManagerProps = {
  characters: Character[];
  activeCharacterId: string;
  activeGroupId: string;
  groups: StoryGroup[];
  sessions: StorySession[];
  activeSessionId: string;
  userName: string;
  onCharacterChange: (characterId: string) => void;
  onGroupSelect: (groupId: string) => void;
  onGroupCreate: (characterIds: string[], name: string) => void;
  onGroupRename: (groupId: string, name: string) => void;
  onGroupDelete: (groupId: string) => void;
  onSessionSelect: (sessionId: string) => void;
  onBranchCreate: (input: StoryBranchCreateInput) => void;
  onBranchDelete: (sessionIds: string[]) => void;
  onSessionUpdate: (sessionId: string, updates: Partial<StorySession>) => void;
  onSessionsReorder: (orderedSessionIds: string[]) => void;
  onExportSession: (sessionId: string) => void;
  onExportAll: () => void;
};

function AvatarCollage({ characters, large = false, customAvatar }: { characters: Character[]; large?: boolean; customAvatar?: string }) {
  if (customAvatar) {
    return <span className={`story-custom-avatar${large ? " is-large" : ""}`}><img src={customAvatar} alt="剧情头像" /></span>;
  }
  const visible = characters.slice(0, 4);
  if (visible.length <= 1) {
    const character = visible[0];
    return <Avatar src={character?.avatar || undefined} name={character?.name || "剧情"} size="lg" />;
  }
  return (
    <div className={`story-group-avatar-grid${large ? " is-large" : ""}`} data-count={Math.min(visible.length, 4)}>
      {visible.map((character) => (
        <span key={character.id}><Avatar src={character.avatar || undefined} name={character.name} size={large ? "lg" : "sm"} /></span>
      ))}
    </div>
  );
}

export function StoryPaginationManager(props: StoryPaginationManagerProps) {
  const [catalogOpen, setCatalogOpen] = useState(false);
  const [groupModalOpen, setGroupModalOpen] = useState(false);
  const [branchModalOpen, setBranchModalOpen] = useState(false);
  const [selectedCharacterIds, setSelectedCharacterIds] = useState<string[]>([]);
  const [groupName, setGroupName] = useState("");
  const [branchName, setBranchName] = useState("");
  const [editingMemorySessionId, setEditingMemorySessionId] = useState<string | null>(null);
  const [memorySettingsDraft, setMemorySettingsDraft] = useState<StoryMemorySettings>({ ...DEFAULT_STORY_MEMORY_SETTINGS, readableBranchIds: [], sharedMemoryTypes: [...DEFAULT_STORY_MEMORY_SETTINGS.sharedMemoryTypes] });
  const [deleteSelection, setDeleteSelection] = useState<string[]>([]);
  const [tagDraft, setTagDraft] = useState("");
  const [insertIndexDraft, setInsertIndexDraft] = useState<number>(props.sessions.length);
  const [storyTimeLabelDraft, setStoryTimeLabelDraft] = useState("");
  const [storyDateAnchorDraft, setStoryDateAnchorDraft] = useState("");
  const [initialContentDraft, setInitialContentDraft] = useState("");
  const [analyzingPlacement, setAnalyzingPlacement] = useState(false);
  const [placementHint, setPlacementHint] = useState("");
  const [batchModalOpen, setBatchModalOpen] = useState(false);
  const [batchAnalyzing, setBatchAnalyzing] = useState(false);
  const [batchNotice, setBatchNotice] = useState("");
  const [batchDrafts, setBatchDrafts] = useState<Array<{
    sessionId: string;
    title: string;
    isMain: boolean;
    dateAnchor: string;
    timeLabel: string;
    reason: string;
    orderIndex: number;
  }>>([]);
  const [batchReorderByTime, setBatchReorderByTime] = useState(true);
  const [draggingSessionId, setDraggingSessionId] = useState<string | null>(null);
  const [dropIndicator, setDropIndicator] = useState<{ sessionId: string; position: "before" | "after" } | null>(null);
  const directoryListRef = useRef<HTMLDivElement>(null);
  const storyAvatarInputRef = useRef<HTMLInputElement>(null);

  const activeGroup = props.groups.find((group) => group.id === props.activeGroupId) || null;
  const activeOwnerCharacters = useMemo(() => {
    const ids = activeGroup?.characterIds || [props.activeCharacterId];
    return ids.map((id) => props.characters.find((character) => character.id === id)).filter((item): item is Character => Boolean(item));
  }, [activeGroup, props.activeCharacterId, props.characters]);
  const mainSession = props.sessions.find((session) => (session.branchId || "main") === "main") || props.sessions[0] || null;
  const activeSession = props.sessions.find((session) => session.id === props.activeSessionId) || mainSession;
  const title = activeGroup?.name || activeOwnerCharacters[0]?.name || "剧情";
  const pairText = activeGroup
    ? `${activeOwnerCharacters.map((character) => character.name).join(" × ")} × ${props.userName}`
    : `${activeOwnerCharacters[0]?.name || "char"} × ${props.userName}`;
  const tags = mainSession?.catalogTags || [];

  useEffect(() => {
    setDeleteSelection((current) => current.filter((id) => props.sessions.some((session) => session.id === id && (session.branchId || "main") !== "main")));
  }, [props.sessions]);

  const openGroupModal = () => {
    setSelectedCharacterIds([]);
    setGroupName("");
    setGroupModalOpen(true);
  };

  const createGroup = () => {
    if (selectedCharacterIds.length < 2) return;
    const fallbackName = selectedCharacterIds
      .map((id) => props.characters.find((character) => character.id === id)?.name)
      .filter(Boolean)
      .join("、");
    props.onGroupCreate(selectedCharacterIds, groupName.trim() || fallbackName || "多人剧情");
    setGroupModalOpen(false);
  };

  const sortLocked = mainSession ? mainSession.timelineSortLocked !== false : true;

  const toggleSortLock = () => {
    if (!mainSession) return;
    props.onSessionUpdate(mainSession.id, { timelineSortLocked: !sortLocked, updatedAt: mainSession.updatedAt });
  };

  const openNewBranch = (targetInsertIndex?: number) => {
    setEditingMemorySessionId(null);
    setBranchName("");
    setStoryTimeLabelDraft("");
    setStoryDateAnchorDraft("");
    setInitialContentDraft("");
    setPlacementHint("");
    setInsertIndexDraft(typeof targetInsertIndex === "number" ? targetInsertIndex : props.sessions.length);
    setMemorySettingsDraft({ ...DEFAULT_STORY_MEMORY_SETTINGS, readableBranchIds: [], sharedMemoryTypes: [...DEFAULT_STORY_MEMORY_SETTINGS.sharedMemoryTypes] });
    setBranchModalOpen(true);
  };

  const openBranchMemorySettings = (session: StorySession) => {
    setEditingMemorySessionId(session.id);
    setBranchName((session.branchId || "main") === "main" ? (session.branchName || "主线剧情") : (session.branchName || "分线剧情"));
    setStoryTimeLabelDraft(session.storyTimeLabel || "");
    setStoryDateAnchorDraft(session.storyDateAnchor || "");
    setInitialContentDraft("");
    setPlacementHint("");
    setMemorySettingsDraft(resolveStoryMemorySettings(session));
    setBranchModalOpen(true);
  };

  const openBatchTimeModal = () => {
    setBatchNotice("");
    setBatchDrafts(props.sessions.map((session, idx) => {
      const isMain = (session.branchId || "main") === "main";
      return {
        sessionId: session.id,
        title: isMain ? (session.branchName || "主线剧情") : (session.branchName || `分线 ${idx + 1}`),
        isMain,
        dateAnchor: session.storyDateAnchor || "",
        timeLabel: session.storyTimeLabel || "",
        reason: "",
        orderIndex: idx,
      };
    }));
    setBatchModalOpen(true);
  };

  const handleBatchAnalyzeTimelines = async () => {
    if (!props.activeCharacterId || batchAnalyzing) return;
    setBatchAnalyzing(true);
    setBatchNotice("");
    try {
      const results = await analyzeBatchStoryTimelines(props.activeCharacterId, props.sessions);
      const resultMap = new Map(results.map((item) => [item.sessionId, item]));
      setBatchDrafts((current) => current.map((draft) => {
        const hit = resultMap.get(draft.sessionId);
        if (!hit) return draft;
        return {
          ...draft,
          dateAnchor: hit.suggestedDateAnchor || draft.dateAnchor,
          timeLabel: hit.suggestedTimeLabel || draft.timeLabel,
          reason: hit.reason,
          orderIndex: hit.recommendedOrderIndex,
        };
      }));
      const usedAi = results.some((item) => item.source === "ai");
      setBatchNotice(usedAi ? "AI 已完成整组章节的时间点与顺序识别，可在下方微调后一键保存。" : "已按正文关键词初步识别时间线索，可在下方手动补充或调整日期。");
    } catch {
      setBatchNotice("自动识别失败，你仍可以在下方手动修改每节的故事日期与时间标签。");
    } finally {
      setBatchAnalyzing(false);
    }
  };

  const applyBatchTimelines = () => {
    for (const draft of batchDrafts) {
      const session = props.sessions.find((item) => item.id === draft.sessionId);
      if (!session) continue;
      props.onSessionUpdate(draft.sessionId, {
        storyDateAnchor: draft.dateAnchor.trim() || undefined,
        storyTimeLabel: draft.timeLabel.trim() || undefined,
        // 改故事时间戳不改最后聊天活跃时间，避免列表排序错乱
        updatedAt: session.updatedAt,
      });
    }
    if (batchReorderByTime && batchDrafts.length > 1) {
      const sortedIds = [...batchDrafts]
        .sort((a, b) => {
          if (a.dateAnchor && b.dateAnchor && a.dateAnchor !== b.dateAnchor) {
            return a.dateAnchor.localeCompare(b.dateAnchor);
          }
          if (a.orderIndex !== b.orderIndex) return a.orderIndex - b.orderIndex;
          return 0;
        })
        .map((item) => item.sessionId);
      props.onSessionsReorder(sortedIds);
    }
    setBatchModalOpen(false);
  };

  const handleAnalyzePlacement = async () => {
    if (!props.activeCharacterId || analyzingPlacement) return;
    setAnalyzingPlacement(true);
    setPlacementHint("");
    try {
      const result = await analyzeStoryTimelinePlacement(props.activeCharacterId, {
        articleTitle: branchName,
        articleContent: initialContentDraft,
        existingSessions: props.sessions,
      });
      setInsertIndexDraft(result.recommendedIndex);
      if (result.suggestedTimeLabel && !storyTimeLabelDraft.trim()) {
        setStoryTimeLabelDraft(result.suggestedTimeLabel);
      }
      if (result.suggestedDateAnchor && !storyDateAnchorDraft.trim()) {
        setStoryDateAnchorDraft(result.suggestedDateAnchor);
      }
      const anchor = result.recommendedIndex === 0
        ? "最前面（第 1 节之前）"
        : result.recommendedIndex >= props.sessions.length
          ? "最末尾"
          : `第 ${result.recommendedIndex} 节之后`;
      setPlacementHint(`${result.source === "ai" ? "AI 识别" : "规则识别"}建议放在「${anchor}」：${result.reason}`);
    } catch {
      setPlacementHint("识别未成功，请直接从下方选择插入位置。");
    } finally {
      setAnalyzingPlacement(false);
    }
  };

  const createBranch = () => {
    const name = branchName.trim();
    if (!name) return;
    const memorySettings = {
      ...memorySettingsDraft,
      readableBranchIds: [...memorySettingsDraft.readableBranchIds],
      sharedMemoryTypes: [...memorySettingsDraft.sharedMemoryTypes],
    };
    if (editingMemorySessionId) {
      const existing = props.sessions.find((item) => item.id === editingMemorySessionId);
      props.onSessionUpdate(editingMemorySessionId, {
        branchName: name,
        storyTimeLabel: storyTimeLabelDraft.trim() || undefined,
        storyDateAnchor: storyDateAnchorDraft.trim() || undefined,
        memorySettings,
        updatedAt: existing?.updatedAt || new Date().toISOString(),
      });
    } else {
      props.onBranchCreate({
        name,
        inheritRecentMemory: true,
        independentStory: false,
        memorySettings,
        insertIndex: insertIndexDraft,
        storyTimeLabel: storyTimeLabelDraft.trim() || undefined,
        storyDateAnchor: storyDateAnchorDraft.trim() || undefined,
        initialContent: initialContentDraft.trim() || undefined,
      });
    }
    setBranchName("");
    setStoryTimeLabelDraft("");
    setStoryDateAnchorDraft("");
    setInitialContentDraft("");
    setPlacementHint("");
    setEditingMemorySessionId(null);
    setBranchModalOpen(false);
  };

  const commitReorder = (movedId: string, targetId: string, position: "before" | "after") => {
    const ordered = props.sessions.map((item) => item.id);
    const fromIdx = ordered.indexOf(movedId);
    if (fromIdx < 0) return;
    ordered.splice(fromIdx, 1);
    let targetIdx = ordered.indexOf(targetId);
    if (targetIdx < 0) return;
    if (position === "after") targetIdx += 1;
    ordered.splice(targetIdx, 0, movedId);
    props.onSessionsReorder(ordered);
  };

  const startRowDrag = (event: React.PointerEvent<HTMLButtonElement>, sessionId: string) => {
    if (sortLocked || props.sessions.length < 2) return;
    event.preventDefault();
    event.stopPropagation();
    const handle = event.currentTarget;
    try { handle.setPointerCapture(event.pointerId); } catch {}
    setDraggingSessionId(sessionId);
    let latestTarget: { sessionId: string; position: "before" | "after" } | null = null;

    const onMove = (moveEvent: PointerEvent) => {
      const listNode = directoryListRef.current;
      if (!listNode) return;
      const rows = Array.from(listNode.querySelectorAll<HTMLElement>("[data-directory-session-id]"));
      let bestId: string | null = null;
      let bestPos: "before" | "after" = "after";
      let minDist = Infinity;
      for (const row of rows) {
        const rowId = row.dataset.directorySessionId;
        if (!rowId || rowId === sessionId) continue;
        const rect = row.getBoundingClientRect();
        const mid = rect.top + rect.height / 2;
        const dist = Math.abs(moveEvent.clientY - mid);
        if (dist < minDist) {
          minDist = dist;
          bestId = rowId;
          bestPos = moveEvent.clientY < mid ? "before" : "after";
        }
      }
      if (bestId) {
        latestTarget = { sessionId: bestId, position: bestPos };
        setDropIndicator(latestTarget);
      }
    };

    const onEnd = () => {
      document.removeEventListener("pointermove", onMove);
      document.removeEventListener("pointerup", onEnd);
      document.removeEventListener("pointercancel", onEnd);
      setDraggingSessionId(null);
      setDropIndicator(null);
      if (latestTarget && latestTarget.sessionId !== sessionId) {
        commitReorder(sessionId, latestTarget.sessionId, latestTarget.position);
      }
    };

    document.addEventListener("pointermove", onMove);
    document.addEventListener("pointerup", onEnd);
    document.addEventListener("pointercancel", onEnd);
  };

  const addTag = () => {
    const tag = tagDraft.trim();
    if (!tag || !mainSession) return;
    props.onSessionUpdate(mainSession.id, { catalogTags: Array.from(new Set([...tags, tag])) });
    setTagDraft("");
  };

  const changeStoryAvatar = async (file?: File) => {
    if (!file || !mainSession) return;
    try {
      const avatar = await fileToUserAvatarDataUrl(file);
      props.onSessionUpdate(mainSession.id, { storyAvatar: avatar });
    } catch {
      window.alert("剧情头像处理失败，请换一张图片重试");
    }
  };

  return (
    <>
      <section className="story-settings-card">
        <div className="story-settings-card-head">
          <div><h2>选择见面对象</h2><p>点击角色后进入该角色上次停留的剧情分页</p></div>
        </div>
        <div className="story-meeting-characters">
          {props.characters.map((character) => (
            <button
              key={character.id}
              type="button"
              data-active={!props.activeGroupId && character.id === props.activeCharacterId ? "true" : undefined}
              onClick={() => props.onCharacterChange(character.id)}
            >
              <Avatar src={character.avatar || undefined} name={character.name} size="lg" />
              <span>{character.name}</span>
            </button>
          ))}
        </div>
      </section>

      <section className="story-settings-card">
        <button type="button" className="story-group-heading" onClick={openGroupModal}>
          <span><strong>选择多人见面对象</strong><small>多选角色，建立独立的多人剧情与分页</small></span>
          <ChevronRightIcon width={17} />
        </button>
        {props.groups.length ? (
          <div className="story-group-list">
            {props.groups.map((group) => {
              const members = group.characterIds
                .map((id) => props.characters.find((character) => character.id === id))
                .filter((item): item is Character => Boolean(item));
              return (
                <div key={group.id} className="story-group-card" data-active={group.id === props.activeGroupId ? "true" : undefined}>
                  <button type="button" className="story-group-select" onClick={() => props.onGroupSelect(group.id)}>
                    <AvatarCollage characters={members} />
                    <span><strong>{group.name}</strong><small>{members.map((item) => item.name).join("、")}</small></span>
                  </button>
                  <div className="story-group-card-actions">
                    <button type="button" onClick={() => {
                      const next = window.prompt("修改多人组名称", group.name)?.trim();
                      if (next) props.onGroupRename(group.id, next);
                    }}>改名</button>
                    <button type="button" aria-label={`删除${group.name}`} onClick={() => {
                      if (window.confirm(`删除“${group.name}”及其全部剧情分页？此操作不可恢复。`)) props.onGroupDelete(group.id);
                    }}><TrashIcon width={13} /></button>
                  </div>
                </div>
              );
            })}
          </div>
        ) : null}
      </section>

      <section className="story-settings-card story-owner-avatar-card">
        <div className="story-owner-avatar-preview">
          <AvatarCollage characters={activeOwnerCharacters} customAvatar={mainSession?.storyAvatar} />
        </div>
        <button type="button" className="story-owner-avatar-pick" onClick={() => storyAvatarInputRef.current?.click()}>
          <span><strong>为当前{activeGroup ? "多人组" : "角色"}设置单独头像</strong><small>从相册选取，只用于当前剧情对象</small></span>
          <ChevronRightIcon width={17} />
        </button>
        {mainSession?.storyAvatar ? <button type="button" className="story-owner-avatar-reset" onClick={() => props.onSessionUpdate(mainSession.id, { storyAvatar: undefined })}>恢复默认</button> : null}
        <input ref={storyAvatarInputRef} type="file" accept="image/*" className="hidden" onChange={(event) => {
          void changeStoryAvatar(event.target.files?.[0]);
          event.target.value = "";
        }} />
      </section>

      <section className="story-settings-card">
        <div className="story-settings-card-head">
          <div><h2>剧情分页设置</h2><p>主线固定为第一节；分线拥有各自独立的消息进度</p></div>
        </div>
        <div className="story-pagination-summary">
          <button
            type="button"
            data-active={(activeSession?.branchId || "main") === "main" ? "true" : undefined}
            onClick={() => mainSession && props.onSessionSelect(mainSession.id)}
          >
            <span><strong>主线剧情</strong><small>默认 · 不可删除</small></span>
            <ChevronRightIcon width={16} />
          </button>
          <button type="button" onClick={() => setCatalogOpen(true)}>
            <span><strong>分线剧情</strong><small>{Math.max(0, props.sessions.length - 1)} 条分线 · 打开目录管理</small></span>
            <ChevronRightIcon width={16} />
          </button>
        </div>
      </section>

      {catalogOpen ? (
        <div className="story-catalog-overlay">
          <header className="story-settings-header">
            <button type="button" onClick={() => setCatalogOpen(false)} aria-label="返回剧情设置"><ChevronLeftIcon width={19} /></button>
            <strong>剧情目录</strong>
            <button type="button" onClick={() => setCatalogOpen(false)} aria-label="关闭目录"><XMarkIcon width={17} /></button>
          </header>
          <main className="story-catalog-scroll">
            <section className="story-book-hero">
              <div className="story-book-cover"><AvatarCollage characters={activeOwnerCharacters} large customAvatar={mainSession?.storyAvatar} /></div>
              <div className="story-book-meta">
                <h1>{title}</h1>
                <p>共 {props.sessions.length} 节</p>
                <p>{pairText}</p>
                <div className="story-book-tags">
                  {tags.map((tag) => (
                    <button key={tag} type="button" onClick={() => mainSession && props.onSessionUpdate(mainSession.id, { catalogTags: tags.filter((item) => item !== tag) })}>
                      {tag}<XMarkIcon width={10} />
                    </button>
                  ))}
                  <label><input value={tagDraft} maxLength={12} placeholder="添加标签" onChange={(event) => setTagDraft(event.target.value)} onKeyDown={(event) => {
                    if (event.key === "Enter") { event.preventDefault(); addTag(); }
                  }} /><PlusIcon width={12} /></label>
                </div>
              </div>
            </section>

            <section className="story-directory">
              <div className="story-directory-head">
                <h2>目录</h2>
                <div>
                  <button
                    type="button"
                    className="story-sort-lock-btn"
                    data-unlocked={!sortLocked ? "true" : undefined}
                    onClick={toggleSortLock}
                    aria-pressed={!sortLocked}
                    title={sortLocked ? "点击解锁主线/分线拖动排序" : "点击锁定当前排序"}
                  >
                    {sortLocked ? <LockClosedIcon width={13} /> : <LockOpenIcon width={13} />}
                    {sortLocked ? "已锁定" : "拖动中"}
                  </button>
                  <button type="button" onClick={openBatchTimeModal}><SparklesIcon width={14} />批量识别/改时间</button>
                  <button type="button" onClick={props.onExportAll}><ArrowDownTrayIcon width={14} />导出全部</button>
                  <button type="button" onClick={() => openNewBranch()}><PlusIcon width={14} />增加分线</button>
                  <button
                    type="button"
                    disabled={!deleteSelection.length}
                    onClick={() => {
                      if (!deleteSelection.length) return;
                      if (window.confirm(`删除选中的 ${deleteSelection.length} 条分线？消息也会一并删除。`)) {
                        props.onBranchDelete(deleteSelection);
                        setDeleteSelection([]);
                      }
                    }}
                  ><TrashIcon width={14} />删除</button>
                </div>
              </div>
              <p className="story-directory-timeline-hint">
                {sortLocked
                  ? "已锁定排序，防止误触；点「已锁定」解锁后可拖动主线/分线上下调整顺序，或在任意节之间插入新故事。"
                  : "已解锁排序：按住右侧 ⋮⋮ 把手即可上下拖动主线与分线；也可点击节间「＋ 在此处插入故事」。"}
              </p>
              <div className="story-directory-list story-directory-timeline" ref={directoryListRef}>
                {!sortLocked ? (
                  <div className="story-insert-slot">
                    <button type="button" onClick={() => openNewBranch(0)}>
                      <PlusIcon width={12} />在此处插入新故事（最前）
                    </button>
                  </div>
                ) : null}
                {props.sessions.map((session, index) => {
                  const isMain = (session.branchId || "main") === "main";
                  const isSelected = deleteSelection.includes(session.id);
                  const isDragging = draggingSessionId === session.id;
                  const dropPos = dropIndicator?.sessionId === session.id ? dropIndicator.position : undefined;
                  const timeTagText = [session.storyDateAnchor?.trim(), session.storyTimeLabel?.trim()].filter(Boolean).join(" · ") || (isMain ? "主线基准" : `时间点 ${index + 1}`);
                  return (
                    <div key={session.id} className="story-timeline-item">
                      <div
                        data-directory-session-id={session.id}
                        className={`story-directory-row${isDragging ? " is-dragging" : ""}`}
                        data-active={session.id === props.activeSessionId ? "true" : undefined}
                        data-drop={dropPos}
                      >
                        <div className="story-timeline-rail" aria-hidden="true">
                          <span className={`story-timeline-dot${isMain ? " is-main" : ""}`} />
                        </div>
                        <label className="story-directory-check">
                          <input
                            type="checkbox"
                            disabled={isMain}
                            checked={!isMain && isSelected}
                            onChange={(event) => setDeleteSelection((current) => event.target.checked ? [...current, session.id] : current.filter((id) => id !== session.id))}
                          />
                        </label>
                        <div className="story-directory-open" role="button" tabIndex={0} onClick={() => {
                          props.onSessionSelect(session.id);
                          setCatalogOpen(false);
                        }} onKeyDown={(event) => {
                          if (event.key === "Enter" || event.key === " ") {
                            event.preventDefault();
                            props.onSessionSelect(session.id);
                            setCatalogOpen(false);
                          }
                        }}>
                          <span className="story-directory-number">
                            <em>第 {index + 1} 节</em>
                            <small className="story-timeline-tag">{timeTagText}</small>
                          </span>
                          <span>
                            {isMain ? <strong>{session.branchName || "主线剧情"}</strong> : (
                              <input
                                value={session.branchName || "分线剧情"}
                                aria-label="分线名称"
                                onClick={(event) => event.stopPropagation()}
                                onKeyDown={(event) => event.stopPropagation()}
                                onChange={(event) => props.onSessionUpdate(session.id, { branchName: event.target.value })}
                              />
                            )}
                            <small>
                              {isMain ? "默认主线 · 不可删除，可拖动排序" : [
                                session.independentStory ? "独立剧情" : "角色记忆",
                                session.inheritRecentMemory ? "已继承最近记忆" : "从创建时开始",
                              ].join(" · ")}
                            </small>
                            <small className="story-directory-date">最近聊天：{session.lastMessageAt || session.lastMessageId ? new Date(session.lastMessageAt || session.updatedAt).toLocaleString() : "还没有聊天"}</small>
                          </span>
                        </div>
                        <div className="story-directory-actions">
                          {!sortLocked ? (
                            <button
                              type="button"
                              className="story-drag-handle"
                              aria-label={`拖动调整${isMain ? "主线剧情" : (session.branchName || "分线")}顺序`}
                              onPointerDown={(event) => startRowDrag(event, session.id)}
                            >
                              <GripVertical size={15} />
                            </button>
                          ) : null}
                          {!isMain && session.independentStory && !session.includedInMemoryAt ? (
                            <button type="button" className="story-branch-memory" onClick={() => {
                              if (window.confirm("结束这条独立剧情并把剧情摘要加入角色记忆？")) {
                                const now = new Date().toISOString();
                                props.onSessionUpdate(session.id, { endedAt: now, includedInMemoryAt: now });
                              }
                            }}>结束并加入记忆</button>
                          ) : null}
                          <button type="button" className="story-branch-memory" onClick={() => openBranchMemorySettings(session)}>记忆设置</button>
                          <button type="button" className="story-branch-export" aria-label={`导出${session.branchName || "剧情"}`} onClick={() => props.onExportSession(session.id)}><ArrowDownTrayIcon width={14} /></button>
                        </div>
                      </div>
                      {!sortLocked ? (
                        <div className="story-insert-slot">
                          <button type="button" onClick={() => openNewBranch(index + 1)}>
                            <PlusIcon width={12} />在此处插入新故事
                          </button>
                        </div>
                      ) : null}
                    </div>
                  );
                })}
              </div>
            </section>
          </main>
        </div>
      ) : null}

      {groupModalOpen ? (
        <div className="story-dialog-backdrop" role="presentation" onMouseDown={(event) => {
          if (event.target === event.currentTarget) setGroupModalOpen(false);
        }}>
          <section className="story-dialog" role="dialog" aria-modal="true" aria-label="选择多人见面对象">
            <header><strong>选择多人见面对象</strong><button type="button" onClick={() => setGroupModalOpen(false)}><XMarkIcon width={16} /></button></header>
            <label className="story-settings-field"><span>多人组名称</span><input value={groupName} onChange={(event) => setGroupName(event.target.value)} placeholder="例如：周末小队" /></label>
            <div className="story-group-picker">
              {props.characters.map((character) => {
                const checked = selectedCharacterIds.includes(character.id);
                return (
                  <label key={character.id} data-selected={checked ? "true" : undefined}>
                    <input type="checkbox" checked={checked} onChange={(event) => setSelectedCharacterIds((current) => event.target.checked ? [...current, character.id] : current.filter((id) => id !== character.id))} />
                    <Avatar src={character.avatar || undefined} name={character.name} size="md" />
                    <span>{character.name}</span>
                  </label>
                );
              })}
            </div>
            <p className="story-settings-note">至少选择两个角色。多人组会保存自己的主线、分线与消息，不会和单人剧情混在一起。</p>
            <footer><button type="button" onClick={() => setGroupModalOpen(false)}>取消</button><button type="button" className="story-settings-primary" disabled={selectedCharacterIds.length < 2} onClick={createGroup}>创建多人组</button></footer>
          </section>
        </div>
      ) : null}

      {branchModalOpen ? (
        <div className="story-dialog-backdrop" role="presentation" onMouseDown={(event) => {
          if (event.target === event.currentTarget) { setBranchModalOpen(false); setEditingMemorySessionId(null); }
        }}>
          <section className="story-dialog" role="dialog" aria-modal="true" aria-label={editingMemorySessionId ? "分线记忆设置" : "增加分线"}>
            <header><strong>{editingMemorySessionId ? "分线记忆设置" : "增加分线 / 插入故事"}</strong><button type="button" onClick={() => { setBranchModalOpen(false); setEditingMemorySessionId(null); }}><XMarkIcon width={16} /></button></header>
            <label className="story-settings-field"><span>{editingMemorySessionId ? "章节名称" : "分线 / 故事名称"}</span><input autoFocus value={branchName} onChange={(event) => setBranchName(event.target.value)} placeholder="例如：雨夜之后 / 五年前的约定" /></label>
            <label className="story-settings-field">
              <span>故事日期锚点（可随时修改，仅影响记忆识别与时间线隔离）</span>
              <input type="date" value={storyDateAnchorDraft} onChange={(event) => setStoryDateAnchorDraft(event.target.value)} />
            </label>
            <label className="story-settings-field"><span>时间线标签（展示在目录左侧时间线上）</span><input value={storyTimeLabelDraft} onChange={(event) => setStoryTimeLabelDraft(event.target.value)} placeholder="例如：三年前 · 初雪夜 / 11.28 雨夜" /></label>
            {!editingMemorySessionId ? (
              <div className="story-timeline-insert-box">
                <label className="story-settings-field">
                  <span>导入或粘贴文章内容（用于 AI/规则自动识别放置位置，可选）</span>
                  <textarea value={initialContentDraft} onChange={(event) => setInitialContentDraft(event.target.value)} placeholder="粘贴已有剧情文章或写一段大纲，点下方识别按钮可自动推荐插入到第几节…" />
                </label>
                <div className="story-timeline-analyze-row">
                  <button type="button" className="story-timeline-analyze-btn" disabled={analyzingPlacement || (!branchName.trim() && !initialContentDraft.trim())} onClick={() => { void handleAnalyzePlacement(); }}>
                    <SparklesIcon width={13} />
                    {analyzingPlacement ? "正在识别时间位置…" : "识别文章内容并确认放置位置"}
                  </button>
                </div>
                {placementHint ? <p className="story-timeline-analyze-hint">{placementHint}</p> : null}
                <label className="story-settings-field">
                  <span>放置到时间线位置</span>
                  <select value={insertIndexDraft} onChange={(event) => setInsertIndexDraft(Number(event.target.value))}>
                    <option value={0}>放在最前面（第 1 节之前）</option>
                    {props.sessions.map((item, idx) => {
                      const label = (item.branchId || "main") === "main" ? (item.branchName || "主线剧情") : (item.branchName || `分线 ${idx + 1}`);
                      return (
                        <option key={item.id} value={idx + 1}>
                          插在「第 {idx + 1} 节 · {label}」之后
                        </option>
                      );
                    })}
                  </select>
                </label>
              </div>
            ) : null}
            <p className="story-settings-note">下面每个开关独立生效。关闭读取不会清空本分线聊天历史；关闭写入只影响之后产生的新记忆，不删除旧数据。</p>
            <div className="story-memory-settings-list">
              {([
                ["timelineAutoIsolate", "按时间线自动承接与隔离（推荐）", "自动读取目录中排在前面的章节作为前情，并屏蔽排在后面的章节、未来长期/核心记忆以及锚点日期之后的消息。"],
                ["readCoreMemory", "读取角色核心记忆", "允许读取角色核心设定/记忆（开启上方隔离时会自动过滤未来部分）。"],
                ["readLongTermMemory", "读取角色长期记忆", "允许检索角色长期记忆库（开启上方隔离时会自动过滤未来部分）。"],
                ["readPublicShortTermMemory", "读取公共短期记忆", "允许读取公共短期事件时间线。"],
                ["readOtherAppsMemory", "读取其他 APP 相关记忆", "允许读取线上聊天、动态等其他功能产生的相关上下文。"],
                ["writePublicShortTermMemory", "写入公共短期记忆", "将本分线新剧情事件加入公共短期时间线。"],
                ["writeLongTermMemory", "允许触发长期记忆总结", "本分线新事件可触发角色级长期记忆总结。"],
                ["writeCoreMemory", "允许更新核心记忆", "允许角色级核心记忆流程处理相关事件。"],
                ["writeBranchMemory", "保存本分线专属记忆", "供后续章节自动承接前情，或授权给其他分线读取。"],
                ["allowOtherBranchesRead", "允许作为前情被其他章节读取", "开启后后续章节才能自动读取本节摘要。"],
              ] as const).map(([key, title, detail]) => (
                <label className="story-settings-toggle-row" key={key}>
                  <span><strong>{title}</strong><small>{detail}</small></span>
                  <input type="checkbox" checked={memorySettingsDraft[key] !== false} onChange={(event) => setMemorySettingsDraft((current) => ({ ...current, [key]: event.target.checked }))} />
                </label>
              ))}
            </div>
            <details className="story-memory-branch-picker">
              <summary style={{ cursor: "pointer", fontSize: 12, fontWeight: 600 }}>高级：手动额外指定读取分线（一般不用管）</summary>
              <small>开启上方「按时间线自动承接与隔离」后，已会自动读取排在前面的所有章节；仅当你想额外跨过时间线读取某条平行分线时，才需要在这里勾选。</small>
              <label className="story-settings-toggle-row" style={{ marginTop: 6 }}>
                <span><strong>额外读取手动指定分线</strong><small>同时满足对方允许共享才生效</small></span>
                <input type="checkbox" checked={memorySettingsDraft.readOtherBranchMemory} onChange={(event) => setMemorySettingsDraft((current) => ({ ...current, readOtherBranchMemory: event.target.checked }))} />
              </label>
              {memorySettingsDraft.readOtherBranchMemory ? (
                <>
                  {props.sessions.filter((session) => session.id !== editingMemorySessionId).map((session) => (
                    <label key={session.id}>
                      <input type="checkbox" checked={memorySettingsDraft.readableBranchIds.includes(session.id)} onChange={(event) => setMemorySettingsDraft((current) => ({
                        ...current,
                        readableBranchIds: event.target.checked ? [...new Set([...current.readableBranchIds, session.id])] : current.readableBranchIds.filter((id) => id !== session.id),
                      }))} />
                      <span>{session.branchName || "未命名分线"}</span>
                    </label>
                  ))}
                  <strong>允许共享的记忆类型</strong>
                  {([
                    ["branch", "本分线摘要"],
                    ["public_short_term", "公共短期记忆"],
                    ["long_term", "长期记忆"],
                    ["core", "核心记忆"],
                  ] as const).map(([key, title]) => (
                    <label key={key}>
                      <input type="checkbox" checked={memorySettingsDraft.sharedMemoryTypes.includes(key)} onChange={(event) => setMemorySettingsDraft((current) => ({
                        ...current,
                        sharedMemoryTypes: event.target.checked ? [...new Set([...current.sharedMemoryTypes, key])] : current.sharedMemoryTypes.filter((item) => item !== key),
                      }))} />
                      <span>{title}</span>
                    </label>
                  ))}
                </>
              ) : null}
            </details>
            <footer><button type="button" onClick={() => { setBranchModalOpen(false); setEditingMemorySessionId(null); }}>取消</button><button type="button" className="story-settings-primary" disabled={!branchName.trim()} onClick={createBranch}>{editingMemorySessionId ? "保存设置" : "创建分线"}</button></footer>
          </section>
        </div>
      ) : null}

      {batchModalOpen ? (
        <div className="story-dialog-backdrop" role="presentation" onMouseDown={(event) => {
          if (event.target === event.currentTarget && !batchAnalyzing) setBatchModalOpen(false);
        }}>
          <section className="story-dialog" role="dialog" aria-modal="true" aria-label="批量识别与修改故事时间戳">
            <header><strong>批量识别 / 修改故事时间</strong><button type="button" disabled={batchAnalyzing} onClick={() => setBatchModalOpen(false)}><XMarkIcon width={16} /></button></header>
            <p className="story-settings-note">只调整故事发生日期与时间线阶段，不会改动已写好的剧情正文。之后随时都能回来改时间；记忆总结与第 N 节前序过滤会自动按新时间生效。</p>
            <div className="story-timeline-analyze-row" style={{ marginTop: 10 }}>
              <button type="button" className="story-timeline-analyze-btn" disabled={batchAnalyzing || !batchDrafts.length} onClick={() => { void handleBatchAnalyzeTimelines(); }}>
                <SparklesIcon width={13} />
                {batchAnalyzing ? "正在通读章节识别时间…" : "一键识别所有章节时间点与顺序"}
              </button>
            </div>
            {batchNotice ? <p className="story-timeline-analyze-hint">{batchNotice}</p> : null}
            <div className="story-memory-settings-list" style={{ marginTop: 12 }}>
              {batchDrafts.map((draft, idx) => (
                <div key={draft.sessionId} className="story-batch-time-card">
                  <div className="story-batch-time-head">
                    <strong>第 {idx + 1} 节 · {draft.title}</strong>
                    {draft.reason ? <small>{draft.reason}</small> : null}
                  </div>
                  <div className="story-batch-time-inputs">
                    <label>
                      <span>故事日期</span>
                      <input
                        type="date"
                        value={draft.dateAnchor}
                        onChange={(event) => {
                          const val = event.target.value;
                          setBatchDrafts((list) => list.map((item) => item.sessionId === draft.sessionId ? { ...item, dateAnchor: val } : item));
                        }}
                      />
                    </label>
                    <label>
                      <span>时间标签</span>
                      <input
                        value={draft.timeLabel}
                        placeholder="如：11.28 雨夜 / 三年前"
                        onChange={(event) => {
                          const val = event.target.value;
                          setBatchDrafts((list) => list.map((item) => item.sessionId === draft.sessionId ? { ...item, timeLabel: val } : item));
                        }}
                      />
                    </label>
                  </div>
                </div>
              ))}
            </div>
            <label className="story-settings-toggle-row" style={{ marginTop: 10 }}>
              <span><strong>保存时按时间自动重排目录顺序</strong><small>取消勾选则只改时间戳，保持当前章节顺序</small></span>
              <input type="checkbox" checked={batchReorderByTime} onChange={(event) => setBatchReorderByTime(event.target.checked)} />
            </label>
            <footer>
              <button type="button" disabled={batchAnalyzing} onClick={() => setBatchModalOpen(false)}>取消</button>
              <button type="button" className="story-settings-primary" disabled={batchAnalyzing} onClick={applyBatchTimelines}>批量保存时间</button>
            </footer>
          </section>
        </div>
      ) : null}
    </>
  );
}
