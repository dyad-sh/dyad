import path from "node:path";
import {
  diffPathsByStatus,
  haveSameTree,
  isAncestorCommit,
  isLinearDescendant,
} from "@/ipc/utils/git_worktree_utils";
import type { ChatWorkspaceRow } from "./chat_workspace_store";

/**
 * A "type-check" plan waives the build only if the passing type-check's
 * program includes every changed source file (relative to the app folder).
 */
export type WorkspaceValidationPlan =
  | { mode: "full" }
  | { mode: "type-check"; sourceFiles: string[] };

const FULL: WorkspaceValidationPlan = { mode: "full" };

function isAppSource(file: string, sourcePrefix: string): boolean {
  if (!file.startsWith(sourcePrefix)) return false;
  const relative = file.slice(sourcePrefix.length);
  return (
    /\.tsx?$/.test(relative) &&
    !relative.endsWith(".d.ts") &&
    !/(^|[./])(__tests__|__mocks__|tests?|specs?|config|stories)([./]|$)/i.test(
      relative,
    )
  );
}

/**
 * Compare immutable commits, never a live branch or working directory. By the
 * time we validate, even a conflicted merge contains the target in its history.
 * The checkpoint from *before* the pending work is what must match the target.
 */
export async function selectWorkspaceValidationPlan(
  workspace: Pick<
    ChatWorkspaceRow,
    "path" | "appSubpath" | "lastIntegratedCommit" | "repairAttempts"
  >,
  head: string,
  target: string,
): Promise<WorkspaceValidationPlan> {
  if (workspace.repairAttempts > 0) return FULL;
  const { path: repo, lastIntegratedCommit: checkpoint } = workspace;
  try {
    // Recording a squash or syncing an idle workspace can leave a merge
    // commit at the checkpoint with the target's exact tree.
    if (
      checkpoint !== target &&
      (!(await isAncestorCommit({
        path: repo,
        ancestor: target,
        descendant: checkpoint,
      })) ||
        !(await haveSameTree({ path: repo, a: checkpoint, b: target })))
    ) {
      return FULL;
    }
    if (
      !(await isLinearDescendant({
        path: repo,
        ancestor: checkpoint,
        descendant: head,
      }))
    ) {
      return FULL;
    }
    // Inspect the repository root, including sibling packages and both sides
    // of renames. Any deletion, dependency or non-source change keeps all checks.
    const { changed, deleted } = await diffPathsByStatus({
      path: repo,
      from: target,
      to: head,
    });
    const sourcePrefix =
      path.posix.join(workspace.appSubpath.split(path.sep).join("/"), "src") +
      "/";
    if (
      deleted.length > 0 ||
      changed.length === 0 ||
      !changed.every((file) => isAppSource(file, sourcePrefix))
    ) {
      return FULL;
    }
    return {
      mode: "type-check",
      sourceFiles: changed.map(
        (file) => `src/${file.slice(sourcePrefix.length)}`,
      ),
    };
  } catch {
    // Classification is an optimization. Git uncertainty must never waive checks.
    return FULL;
  }
}
