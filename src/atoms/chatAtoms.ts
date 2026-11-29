import type {
  Chat,
  FileAttachment,
  Message,
  AgentTodo,
  ComponentSelection,
} from "@/ipc/types";
import type { ListedApp } from "@/ipc/types/app";
import type { Getter, Setter } from "jotai";
import { atom } from "jotai";
import { atomWithStorage } from "jotai/utils";
import {
  chatAnnotationsAtom,
  clearChatAnnotations,
} from "@/atoms/chatAnnotationAtoms";
import {
  planAcceptInNewChatByChatIdAtom,
  savedPlanFileByChatIdAtom,
} from "@/atoms/planAtoms";
import { dismissedSuggestedPromptsByChatIdAtom } from "@/atoms/suggestedPromptsAtoms";
import { createChatTabSessionStorage } from "@/window_infrastructure/chat_tab_session_storage";

// Per-chat atoms implemented with maps keyed by chatId
export const chatMessagesByIdAtom = atom<Map<number, Message[]>>(new Map());

// Atom to hold the currently selected chat ID
export const selectedChatIdAtom = atom<number | null>(null);

export const chatInputValuesByIdAtom = atom<Map<number, string>>(new Map());
export const chatInputValueAtom = atom(
  (get) => {
    const chatId = get(selectedChatIdAtom);
    if (chatId === null) return "";
    return get(chatInputValuesByIdAtom).get(chatId) ?? "";
  },
  (get, set, newValue: string | ((prev: string) => string)) => {
    const chatId = get(selectedChatIdAtom);
    // Intentionally a no-op when no chat is selected (e.g. before the URL
    // sync effect in chat.tsx has run). Callers on the chat page always have
    // a valid chatId by the time they write, so no queuing is needed.
    if (chatId === null) return;
    const currentMap = get(chatInputValuesByIdAtom);
    const prev = currentMap.get(chatId) ?? "";
    const next = typeof newValue === "function" ? newValue(prev) : newValue;
    const newMap = new Map(currentMap);
    newMap.set(chatId, next);
    set(chatInputValuesByIdAtom, newMap);
  },
);
export const homeChatInputValueAtom = atom<string>("");
homeChatInputValueAtom.debugLabel = "homeChatInputValueAtom";

export const homeSelectedAppAtom = atom<ListedApp | null>(null);
homeSelectedAppAtom.debugLabel = "homeSelectedAppAtom";

// Latched when the user explicitly picks a chat mode outside a chat. While
// false, the home page keeps settings.selectedChatMode synced to the
// effective default chat mode as quota/provider state loads or changes.
export const hasManuallySelectedChatModeAtom = atom<boolean>(false);
hasManuallySelectedChatModeAtom.debugLabel = "hasManuallySelectedChatModeAtom";

export const scrollToBottomRequestedChatIdsAtom = atom<Set<number>>(
  new Set<number>(),
);
export const recentViewedChatIdsAtom = atom<number[]>([]);
// Track explicitly closed tabs - these should not reappear in the tab bar
export const closedChatIdsAtom = atom<Set<number>>(new Set<number>());
// Track chats opened in the current session - tabs are only shown for these
export const sessionOpenedChatIdsAtom = atom<Set<number>>(new Set<number>());

export interface ChatTabSession {
  openChatIds: number[];
  selectedChatId: number | null;
  closedChatIds: number[];
  updatedAt: number;
}

export const EMPTY_CHAT_TAB_SESSION: ChatTabSession = {
  openChatIds: [],
  selectedChatId: null,
  closedChatIds: [],
  updatedAt: 0,
};

function isNumberArray(value: unknown): value is number[] {
  return (
    Array.isArray(value) && value.every((item) => typeof item === "number")
  );
}

function isChatTabSession(value: unknown): value is ChatTabSession {
  if (value === null || typeof value !== "object") {
    return false;
  }

  const session = value as Partial<ChatTabSession>;
  return (
    isNumberArray(session.openChatIds) &&
    (session.selectedChatId === null ||
      typeof session.selectedChatId === "number") &&
    isNumberArray(session.closedChatIds) &&
    typeof session.updatedAt === "number"
  );
}

function sessionsHaveSameShape(
  left: ChatTabSession,
  right: ChatTabSession,
): boolean {
  return (
    left.selectedChatId === right.selectedChatId &&
    left.openChatIds.length === right.openChatIds.length &&
    left.openChatIds.every(
      (chatId, index) => right.openChatIds[index] === chatId,
    ) &&
    left.closedChatIds.length === right.closedChatIds.length &&
    left.closedChatIds.every(
      (chatId, index) => right.closedChatIds[index] === chatId,
    )
  );
}

const chatTabSessionStorage = createChatTabSessionStorage(() =>
  typeof window === "undefined" ? undefined : window.localStorage,
);

export const chatTabSessionStorageAtom = atomWithStorage<ChatTabSession>(
  "chat-tab-session",
  EMPTY_CHAT_TAB_SESSION,
  chatTabSessionStorage,
  { getOnInit: true },
);

export const initializeChatTabSessionStorageAtom = atom(null, (_get, set) => {
  const configuredSession = chatTabSessionStorage.getItem(
    "chat-tab-session",
    EMPTY_CHAT_TAB_SESSION,
  );
  set(chatTabSessionStorageAtom, configuredSession);
});

// When enabled, tabs are kept grouped by app on every render (a live layout),
// so newly opened chats automatically slot into their app's group. Turned off
// as soon as the user manually reorders tabs via drag.
export const groupTabsByAppAtom = atomWithStorage<boolean>(
  "group-tabs-by-app",
  false,
  undefined,
  { getOnInit: true },
);

// Closed tab history for "Reopen closed tab"
export interface ClosedTabRecord {
  chatId: number;
  appId: number;
  title: string | null;
}

// LIFO stack of recently closed tabs

export const closedTabHistoryAtom = atom<ClosedTabRecord[]>([]);
const MAX_CLOSED_TAB_HISTORY = 10;
const MAX_RECENT_VIEWED_CHAT_IDS = 100;

function dedupeValidChatIds(
  chatIds: number[],
  validChatIds: Set<number>,
  limit = MAX_RECENT_VIEWED_CHAT_IDS,
) {
  const deduped: number[] = [];
  const seen = new Set<number>();

  for (const chatId of chatIds) {
    if (!validChatIds.has(chatId) || seen.has(chatId)) {
      continue;
    }
    seen.add(chatId);
    deduped.push(chatId);
    if (deduped.length >= limit) {
      break;
    }
  }

  return deduped;
}

export const hydrateChatTabSessionAtom = atom(
  null,
  (get, set, validChatIds: Set<number>) => {
    const storedSession = get(chatTabSessionStorageAtom);
    const session = isChatTabSession(storedSession)
      ? storedSession
      : EMPTY_CHAT_TAB_SESSION;
    const currentSelectedChatId = get(selectedChatIdAtom);
    const selectedChatIdOpenedBeforeHydration =
      currentSelectedChatId !== null && validChatIds.has(currentSelectedChatId)
        ? currentSelectedChatId
        : null;
    const currentOpenChatIds = dedupeValidChatIds(
      [
        ...get(recentViewedChatIdsAtom),
        ...get(sessionOpenedChatIdsAtom),
        ...(selectedChatIdOpenedBeforeHydration === null
          ? []
          : [selectedChatIdOpenedBeforeHydration]),
      ],
      validChatIds,
    );
    if (
      selectedChatIdOpenedBeforeHydration !== null &&
      !currentOpenChatIds.includes(selectedChatIdOpenedBeforeHydration)
    ) {
      currentOpenChatIds.pop();
      currentOpenChatIds.push(selectedChatIdOpenedBeforeHydration);
    }
    const currentOpenChatIdSet = new Set(currentOpenChatIds);
    const openChatIds = dedupeValidChatIds(
      [...session.openChatIds, ...currentOpenChatIds],
      validChatIds,
      Number.POSITIVE_INFINITY,
    );
    // Stored order remains first, but live tabs have priority at the cap:
    // evict stored-only tail entries before dropping anything opened during
    // this startup window.
    for (
      let index = openChatIds.length - 1;
      openChatIds.length > MAX_RECENT_VIEWED_CHAT_IDS && index >= 0;
      index -= 1
    ) {
      if (!currentOpenChatIdSet.has(openChatIds[index])) {
        openChatIds.splice(index, 1);
      }
    }
    while (openChatIds.length > MAX_RECENT_VIEWED_CHAT_IDS) {
      const removableIndex = openChatIds.findIndex(
        (chatId) => chatId !== selectedChatIdOpenedBeforeHydration,
      );
      if (removableIndex < 0) break;
      openChatIds.splice(removableIndex, 1);
    }
    const openChatIdSet = new Set(openChatIds);
    const closedChatIds = dedupeValidChatIds(
      [...session.closedChatIds, ...get(closedChatIdsAtom)].filter(
        (chatId) =>
          !openChatIdSet.has(chatId) && !currentOpenChatIdSet.has(chatId),
      ),
      validChatIds,
    );
    const selectedChatId =
      selectedChatIdOpenedBeforeHydration ??
      (session.selectedChatId !== null &&
      openChatIds.includes(session.selectedChatId)
        ? session.selectedChatId
        : null);

    set(recentViewedChatIdsAtom, openChatIds);
    set(sessionOpenedChatIdsAtom, new Set(openChatIds));
    set(closedChatIdsAtom, new Set(closedChatIds));

    return {
      ...session,
      openChatIds,
      selectedChatId,
      closedChatIds,
    };
  },
);

export const persistChatTabSessionAtom = atom(null, (get, set) => {
  const openChatIds = get(recentViewedChatIdsAtom).filter((chatId) =>
    get(sessionOpenedChatIdsAtom).has(chatId),
  );
  const selectedChatId = get(selectedChatIdAtom);
  const currentSession = get(chatTabSessionStorageAtom);
  const session: ChatTabSession = {
    openChatIds,
    selectedChatId:
      selectedChatId !== null && openChatIds.includes(selectedChatId)
        ? selectedChatId
        : null,
    closedChatIds: Array.from(get(closedChatIdsAtom)),
    updatedAt: Date.now(),
  };

  if (
    isChatTabSession(currentSession) &&
    sessionsHaveSameShape(currentSession, session)
  ) {
    return;
  }

  set(chatTabSessionStorageAtom, session);
});

// Atom to pop the most recent closed tab from history
export const popClosedTabAtom = atom(
  null,
  (get, set): ClosedTabRecord | null => {
    const history = get(closedTabHistoryAtom);
    if (history.length === 0) return null;
    const [record, ...rest] = history;
    set(closedTabHistoryAtom, rest);
    return record;
  },
);

// Helper to remove a chat ID from the closed set (used when a closed tab is re-opened)
function removeFromClosedSet(get: Getter, set: Setter, chatId: number): void {
  const closedIds = get(closedChatIdsAtom);
  if (closedIds.has(chatId)) {
    const newClosedIds = new Set(closedIds);
    newClosedIds.delete(chatId);
    set(closedChatIdsAtom, newClosedIds);
  }
}

function pushClosedTabHistory(
  get: Getter,
  set: Setter,
  records: ClosedTabRecord[],
): void {
  if (records.length === 0) return;
  const history = get(closedTabHistoryAtom);
  const closedSet = new Set(records.map((r) => r.chatId));
  const deduped = history.filter((record) => !closedSet.has(record.chatId));
  const next = [...records, ...deduped];
  if (next.length > MAX_CLOSED_TAB_HISTORY) {
    next.length = MAX_CLOSED_TAB_HISTORY;
  }
  set(closedTabHistoryAtom, next);
}

function removeFromClosedTabHistory(
  get: Getter,
  set: Setter,
  chatId: number,
): void {
  const closedHistory = get(closedTabHistoryAtom);
  const filteredHistory = closedHistory.filter(
    (record) => record.chatId !== chatId,
  );
  if (filteredHistory.length !== closedHistory.length) {
    set(closedTabHistoryAtom, filteredHistory);
  }
}
export const setRecentViewedChatIdsAtom = atom(
  null,
  (_get, set, chatIds: number[]) => {
    if (chatIds.length > MAX_RECENT_VIEWED_CHAT_IDS) {
      set(
        recentViewedChatIdsAtom,
        chatIds.slice(0, MAX_RECENT_VIEWED_CHAT_IDS),
      );
    } else {
      set(recentViewedChatIdsAtom, chatIds);
    }
  },
);
// Helper to add a chat ID to the session-opened set
function addToSessionSet(get: Getter, set: Setter, chatId: number): void {
  const sessionIds = get(sessionOpenedChatIdsAtom);
  if (!sessionIds.has(chatId)) {
    const newSessionIds = new Set(sessionIds);
    newSessionIds.add(chatId);
    set(sessionOpenedChatIdsAtom, newSessionIds);
  }
}
// Add a chat ID to the recent list only if it's not already present.
// Unlike pushRecentViewedChatIdAtom, this does NOT move existing IDs to the front,
// preserving the current tab order for chats already tracked.
// Also adds to session tracking so the tab appears in the tab bar.
export const ensureRecentViewedChatIdAtom = atom(
  null,
  (get, set, chatId: number) => {
    const currentIds = get(recentViewedChatIdsAtom);
    if (!currentIds.includes(chatId)) {
      const nextIds = [chatId, ...currentIds];
      if (nextIds.length > MAX_RECENT_VIEWED_CHAT_IDS) {
        nextIds.length = MAX_RECENT_VIEWED_CHAT_IDS;
      }
      set(recentViewedChatIdsAtom, nextIds);
    }
    // Remove from closed set when explicitly selected
    removeFromClosedSet(get, set, chatId);
    // Remove from history when re-opened
    removeFromClosedTabHistory(get, set, chatId);
    // Track in session so the tab appears
    addToSessionSet(get, set, chatId);
  },
);
export const pushRecentViewedChatIdAtom = atom(
  null,
  (get, set, chatId: number) => {
    const nextIds = get(recentViewedChatIdsAtom).filter((id) => id !== chatId);
    nextIds.unshift(chatId);
    if (nextIds.length > MAX_RECENT_VIEWED_CHAT_IDS) {
      nextIds.length = MAX_RECENT_VIEWED_CHAT_IDS;
    }
    set(recentViewedChatIdsAtom, nextIds);
    // Remove from closed set when explicitly selected
    removeFromClosedSet(get, set, chatId);
    // Remove from history when re-opened
    removeFromClosedTabHistory(get, set, chatId);
    // Track in session so the tab appears (fixes re-open after bulk close)
    addToSessionSet(get, set, chatId);
  },
);
export const removeTransferredChatTabAtom = atom(
  null,
  (get, set, chatId: number) => {
    set(
      recentViewedChatIdsAtom,
      get(recentViewedChatIdsAtom).filter((id) => id !== chatId),
    );
    removeFromSessionSet(get, set, [chatId]);
    const inputs = get(chatInputValuesByIdAtom);
    if (inputs.has(chatId)) {
      const next = new Map(inputs);
      next.delete(chatId);
      set(chatInputValuesByIdAtom, next);
    }
  },
);
// Prune closed chat IDs that no longer exist in the chats list
export const pruneClosedChatIdsAtom = atom(
  null,
  (get, set, validChatIds: Set<number>) => {
    const closedIds = get(closedChatIdsAtom);
    let changed = false;
    const pruned = new Set<number>();
    for (const id of closedIds) {
      if (validChatIds.has(id)) {
        pruned.add(id);
      } else {
        changed = true;
      }
    }
    if (changed) {
      set(closedChatIdsAtom, pruned);
    }

    const closedHistory = get(closedTabHistoryAtom);
    const prunedHistory = closedHistory.filter((record) =>
      validChatIds.has(record.chatId),
    );
    if (prunedHistory.length !== closedHistory.length) {
      set(closedTabHistoryAtom, prunedHistory);
    }
  },
);
// Add a chat ID to the session-opened set (delegates to helper)
export const addSessionOpenedChatIdAtom = atom(
  null,
  (get, set, chatId: number) => addToSessionSet(get, set, chatId),
);
// Helper to remove chat IDs from the session-opened set
function removeFromSessionSet(
  get: Getter,
  set: Setter,
  chatIds: number[],
): void {
  const sessionIds = get(sessionOpenedChatIdsAtom);
  let changed = false;
  const newSessionIds = new Set(sessionIds);
  for (const id of chatIds) {
    if (newSessionIds.has(id)) {
      newSessionIds.delete(id);
      changed = true;
    }
  }
  if (changed) {
    set(sessionOpenedChatIdsAtom, newSessionIds);
  }
}
// Close multiple tabs at once (for "Close other tabs" / "Close tabs to the right")
export const closeMultipleTabsAtom = atom(
  null,
  (get, set, records: ClosedTabRecord[]) => {
    if (records.length === 0) return;

    const chatIdsToClose = records.map((r) => r.chatId);

    // Remove from recent viewed
    const currentIds = get(recentViewedChatIdsAtom);
    const closeSet = new Set(chatIdsToClose);
    set(
      recentViewedChatIdsAtom,
      currentIds.filter((id) => !closeSet.has(id)),
    );

    // Add to closed set
    const closedIds = get(closedChatIdsAtom);
    const newClosedIds = new Set(closedIds);
    for (const id of chatIdsToClose) {
      newClosedIds.add(id);
    }
    set(closedChatIdsAtom, newClosedIds);

    // Remove from session tracking to prevent unbounded growth
    removeFromSessionSet(get, set, chatIdsToClose);

    pushClosedTabHistory(get, set, records);
  },
);
// Remove a chat ID from all tracking (used when chat is deleted)
export const removeChatIdFromAllTrackingAtom = atom(
  null,
  (get, set, chatId: number) => {
    set(
      recentViewedChatIdsAtom,
      get(recentViewedChatIdsAtom).filter((id) => id !== chatId),
    );
    removeFromClosedSet(get, set, chatId);
    // Also remove from session tracking
    removeFromSessionSet(get, set, [chatId]);
    // Remove from closed-tab history
    removeFromClosedTabHistory(get, set, chatId);
    // Clear per-chat input
    const attachmentDrafts = get(chatAttachmentsByIdAtom);
    if (attachmentDrafts.has(chatId)) {
      const next = new Map(attachmentDrafts);
      next.delete(chatId);
      set(chatAttachmentsByIdAtom, next);
    }
    const inputs = get(chatInputValuesByIdAtom);
    if (inputs.has(chatId)) {
      const next = new Map(inputs);
      next.delete(chatId);
      set(chatInputValuesByIdAtom, next);
    }
    // Clear the recorded plan-acceptance choice (new chat vs. continue here)
    const planAcceptChoices = get(planAcceptInNewChatByChatIdAtom);
    if (planAcceptChoices.has(chatId)) {
      const next = new Map(planAcceptChoices);
      next.delete(chatId);
      set(planAcceptInNewChatByChatIdAtom, next);
    }
    const savedPlanFiles = get(savedPlanFileByChatIdAtom);
    if (savedPlanFiles.has(chatId)) {
      const next = new Map(savedPlanFiles);
      next.delete(chatId);
      set(savedPlanFileByChatIdAtom, next);
    }
    const dismissedSuggestions = get(dismissedSuggestedPromptsByChatIdAtom);
    if (dismissedSuggestions.has(chatId)) {
      const next = new Map(dismissedSuggestions);
      next.delete(chatId);
      set(dismissedSuggestedPromptsByChatIdAtom, next);
    }
    // Clear unsent message annotations so they don't accumulate for a chat
    // that no longer exists (or resurface if the id is ever reused)
    const annotations = get(chatAnnotationsAtom);
    if (annotations.has(chatId)) {
      set(chatAnnotationsAtom, clearChatAnnotations(annotations, chatId));
    }
  },
);

export const attachmentsAtom = atom<FileAttachment[]>([]);
attachmentsAtom.debugLabel = "attachmentsAtom";

// The home composer has no chat yet; its attachments remain in attachmentsAtom.
export const chatAttachmentsByIdAtom = atom<Map<number, FileAttachment[]>>(
  new Map(),
);

// Agent todos per chat
export const agentTodosByChatIdAtom = atom<Map<number, AgentTodo[]>>(new Map());

// Queued messages (multiple messages per chat, sent in sequence after streams complete)
export interface QueuedMessageItem {
  id: string; // UUID for stable identification during reordering/editing
  prompt: string;
  attachments?: FileAttachment[];
  selectedComponents?: ComponentSelection[];
  // Extra stream-request fields projected from the main-owned queue snapshot.
  redo?: boolean;
  appId?: number;
  requestedChatMode?: Chat["chatMode"] | null;
  editable?: boolean;
  removable?: boolean;
  /** Legacy persisted marker; never written by current queue code. */
  userInputRequestId?: string;
}
