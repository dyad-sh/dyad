import type { PlanData } from "@/atoms/planAtoms";
import type { Plan } from "@/ipc/types/plan";
import { canonicalPlanSlug } from "@/shared/plan_slug";

/** The fields of a saved plan that name its file. */
export type SavedPlanFile = Pick<
  Plan,
  "id" | "chatId" | "title" | "summary" | "content"
>;

/**
 * The file name shown for a chat's plan. A saved plan keeps its own slug, so a
 * legacy file such as `chat-1-20260101.md` shows its real name. The saved slug
 * counts only while its title, summary and content are the plan on screen: the
 * plan cache can keep an older legacy plan after a new plan is written, and a
 * new plan can keep the old content with a new title. In other cases the name
 * is the one that the next save writes.
 *
 * `savedPlan` comes from the `plans.forChat` query cache, which keeps the plan
 * for the whole session (see `usePlan`).
 */
export function planFileName(
  chatId: number,
  savedPlan: SavedPlanFile | null,
  currentPlan: PlanData | null | undefined,
): string {
  const savedSlug =
    savedPlan != null &&
    currentPlan != null &&
    savedPlan.chatId === chatId &&
    savedPlan.content === currentPlan.content &&
    savedPlan.title === currentPlan.title &&
    (savedPlan.summary ?? null) === (currentPlan.summary ?? null)
      ? savedPlan.id
      : null;
  return `${savedSlug ?? canonicalPlanSlug(chatId)}.md`;
}
