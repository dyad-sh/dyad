import { atom } from "jotai";

export interface PlanData {
  content: string;
  title: string;
  summary?: string;
}

// The transient "transitioning" display state is not tracked here: it is the
// plan-handoff machine's `transitioning` state (src/plan_handoff/), read via
// usePlanHandoffState.
export interface PlanState {
  plansByChatId: Map<number, PlanData>;
  acceptedChatIds: Set<number>;
}

/** The saved plan file that a plan in memory was loaded from. */
export interface SavedPlanFile {
  id: string;
  chatId: number | null;
  title: string;
  summary: string | null;
  content: string;
}

// The saved plan file for each chat whose plan was loaded from disk. It keeps
// the file's slug for the plan in memory, also after the query cache drops the
// saved plan. It is not part of PlanData, because the plan document schema is
// strict.
export const savedPlanFileByChatIdAtom = atom<Map<number, SavedPlanFile>>(
  new Map(),
);

export const planStateAtom = atom<PlanState>({
  plansByChatId: new Map(),
  acceptedChatIds: new Set<number>(),
});

// Records, per plan chatId, whether the user chose to implement in a brand-new
// chat (true) or to continue in the current chat (false) when accepting the
// plan. Read by the plan-handoff machine once the exit_plan event fires so it
// can route the implementation accordingly.
export const planAcceptInNewChatByChatIdAtom = atom<Map<number, boolean>>(
  new Map(),
);

export interface PlanAnnotation {
  id: string;
  chatId: number;
  selectedText: string;
  comment: string;
  createdAt: number;
  /** Character offset from the rendered plan text, excluding annotation UI chrome */
  startOffset: number;
  /** Length of the selected text in characters */
  selectionLength: number;
}

export const planAnnotationsAtom = atom<Map<number, PlanAnnotation[]>>(
  new Map(),
);

type AnnotationsMap = Map<number, PlanAnnotation[]>;

export function addPlanAnnotation(
  prev: AnnotationsMap,
  chatId: number,
  annotation: PlanAnnotation,
): AnnotationsMap {
  const next = new Map(prev);
  const list = next.get(chatId) ?? [];
  next.set(chatId, [...list, annotation]);
  return next;
}

export function updatePlanAnnotation(
  prev: AnnotationsMap,
  chatId: number,
  annotationId: string,
  comment: string,
): AnnotationsMap {
  const next = new Map(prev);
  const list = (next.get(chatId) ?? []).map((a) =>
    a.id === annotationId ? { ...a, comment } : a,
  );
  next.set(chatId, list);
  return next;
}

export function removePlanAnnotation(
  prev: AnnotationsMap,
  chatId: number,
  annotationId: string,
): AnnotationsMap {
  const next = new Map(prev);
  const list = next.get(chatId) ?? [];
  next.set(
    chatId,
    list.filter((a) => a.id !== annotationId),
  );
  return next;
}

export function clearPlanAnnotations(
  prev: AnnotationsMap,
  chatId: number,
): AnnotationsMap {
  const next = new Map(prev);
  next.delete(chatId);
  return next;
}
