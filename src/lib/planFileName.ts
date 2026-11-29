import type { SavedPlanFile } from "@/atoms/planAtoms";
import { canonicalPlanSlug } from "@/shared/plan_slug";

/**
 * The file name shown for a chat's plan. A saved plan keeps its own slug, so a
 * legacy file such as `chat-1-20260101.md` shows its real name. The saved slug
 * counts only while its content is the plan on screen: the plan cache can keep
 * an older legacy plan after a new plan is written. In other cases the name is
 * the one that the next save writes.
 *
 * `savedPlan` comes from the query cache. When the cache has dropped it,
 * `loadedFile` is the file that the plan in memory was loaded from.
 */
export function planFileName(
  chatId: number,
  savedPlan: SavedPlanFile | null,
  currentContent: string | null | undefined,
  loadedFile?: SavedPlanFile | null,
): string {
  const savedSlug = [savedPlan, loadedFile].find(
    (file) =>
      file != null && file.chatId === chatId && file.content === currentContent,
  )?.id;
  return `${savedSlug ?? canonicalPlanSlug(chatId)}.md`;
}
