import fs from "node:fs/promises";
import path from "node:path";
import { findCheckoutRootSync } from "@/ipc/utils/git_dir";
import { WORKTREE_BRANCH_PREFIX } from "@/shared/dyad_commit_trailers";

/**
 * Edge functions that chat worktrees of `appPath`'s repository hold. A turn
 * in a worktree deploys to the app's one Supabase project right away, so the
 * chat's own preview can call it, long before the chat merges (or while its
 * merge is blocked). A function the app's folder lacks may therefore be one
 * an unmerged chat still uses: pruning "dangling" functions from the app's
 * folder must keep these.
 *
 * Read from Git, not the workspace rows: the prune only knows the folder it
 * deployed (some callers pass no `appId`), and Git also lists a worktree
 * whose row is gone. Every directory counts, `index.ts` or not, since a
 * function being written may not have one yet. Throws when Git cannot list
 * the worktrees, so the caller skips pruning rather than guess.
 */
export async function listChatWorktreeFunctionNames(
  appPath: string,
): Promise<Set<string>> {
  const names = new Set<string>();
  const checkoutRoot = findCheckoutRootSync(appPath);
  if (!checkoutRoot) return names;
  // Lazy: the management client reaches this module through supabase_utils
  // (rules/supabase-functions.md), and the worktree helpers pull in more.
  const { listGitWorktrees } = await import("@/ipc/utils/git_worktree_utils");
  const appRelativePath = path.relative(checkoutRoot, path.resolve(appPath));
  for (const worktree of await listGitWorktrees(checkoutRoot)) {
    if (!worktree.branch?.startsWith(WORKTREE_BRANCH_PREFIX)) continue;
    const functionsDir = path.join(
      worktree.path,
      appRelativePath,
      "supabase",
      "functions",
    );
    let entries;
    try {
      entries = await fs.readdir(functionsDir, { withFileTypes: true });
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "ENOENT" || code === "ENOTDIR") continue;
      throw error;
    }
    for (const entry of entries) {
      if (entry.isDirectory() && !entry.name.startsWith("_")) {
        names.add(entry.name);
      }
    }
  }
  return names;
}
