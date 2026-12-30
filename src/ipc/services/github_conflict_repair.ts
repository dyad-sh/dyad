import { DyadError, DyadErrorKind } from "@/errors/dyad_error";
import { findCheckoutRootSync } from "@/ipc/utils/git_dir";
import {
  execGit,
  getCurrentCommitHash,
  gitCurrentBranch,
  isGitMergeInProgress,
  isGitRebaseInProgress,
} from "@/ipc/utils/git_utils";
import {
  commitInProgressMerge,
  excludeDyadMetadata,
  findFilesWithConflictMarkers,
  listUntouchedConflictsWithoutMarkers,
  readMergeConflicts,
  stagePaths,
} from "@/ipc/utils/git_worktree_utils";
import { queryInvalidationBus } from "@/window_infrastructure/main/query_invalidation_bus";
import {
  appOperationCoordinator,
  readAppResource,
} from "./app_operation_coordinator";
import { getOriginalAppPath } from "./chat_workspace_store";
import type { GithubConflictResolution } from "./github_ops_actor_service";

function repairChanged(): never {
  throw new DyadError(
    "The Git operation or its conflicts changed. Review the app's Git status before retrying.",
    DyadErrorKind.Conflict,
  );
}

async function readOperation(root: string) {
  const rebase = isGitRebaseInProgress({ path: root });
  if (!rebase && !isGitMergeInProgress({ path: root })) repairChanged();
  return {
    rebase,
    branch: await gitCurrentBranch({ path: root }),
    head: await getCurrentCommitHash({ path: root }),
    incoming: await getCurrentCommitHash({
      path: root,
      ref: rebase ? "REBASE_HEAD" : "MERGE_HEAD",
    }),
  };
}

// A merge commit includes the entire index. Git's AUTO_MERGE tree contains
// the paths Git merged automatically, before anyone edited the conflicts.
// Without that tree only a merge with no other staged changes is safe.
async function checkStagedChanges(
  root: string,
  conflicts: ReadonlySet<string>,
) {
  const baseline = await execGit(
    ["rev-parse", "--verify", "-q", "AUTO_MERGE^{tree}"],
    root,
  );
  const staged = await execGit(
    [
      "diff",
      "--cached",
      "--name-only",
      "--no-renames",
      // `diff.ignoreSubmodules` or a `.gitmodules` `ignore` setting would
      // otherwise hide a staged submodule update that the commit includes.
      "--ignore-submodules=none",
      "-z",
      baseline.exitCode === 0 ? baseline.stdout.trim() : "HEAD",
      "--",
    ],
    root,
  );
  if (
    staged.exitCode !== 0 ||
    staged.stdout.split("\0").some((file) => file && !conflicts.has(file))
  ) {
    throw new DyadError(
      "Dyad couldn't verify that all staged changes belong to this merge. Review the staged files before completing it.",
      DyadErrorKind.Conflict,
    );
  }
}

/**
 * Accepts conflicts that were already staged during the repair, as
 * `delete_file` does with `git rm`. Only the working files are checked for
 * markers, so what is staged must match them.
 */
async function checkStagedResolutions(root: string, files: readonly string[]) {
  if (!files.length) return;
  const unstaged = await execGit(
    [
      "--literal-pathspecs",
      "--no-optional-locks",
      "diff-files",
      "--name-only",
      "--ignore-submodules=none",
      "-z",
      "--",
      ...files,
    ],
    root,
  );
  if (unstaged.exitCode !== 0 || unstaged.stdout) repairChanged();
  // `diff-files` lists only paths in the index, so it can't see a file that
  // was written again after its deletion was staged.
  const untracked = await execGit(
    ["--literal-pathspecs", "ls-files", "--others", "-z", "--", ...files],
    root,
  );
  if (untracked.exitCode !== 0 || untracked.stdout) repairChanged();
}

/** Capture the operation before the agent edits, then recheck it under the
 * repository claim. Never hold that claim while waiting for the agent's tools. */
export async function prepareGithubConflictRepair({
  appId,
  repair,
  signal,
}: {
  appId: number;
  repair: GithubConflictResolution;
  signal: AbortSignal;
}) {
  const claim = {
    appId,
    signal,
    operation: "resolve Git conflicts in the app checkout",
    resources: [readAppResource("app-path"), "repository"] as const,
    refuseWhenRecording: "resolve Git conflicts",
  };
  const conflicts = new Set(repair.files);
  function checkOwner() {
    signal.throwIfAborted();
    if (!repair.isCurrent()) repairChanged();
  }
  async function checkout() {
    checkOwner();
    const appPath = await getOriginalAppPath(appId);
    const root = appPath && findCheckoutRootSync(appPath);
    if (!root) repairChanged();
    return root;
  }
  async function readOwnConflicts(root: string) {
    const unmerged = await readMergeConflicts(root);
    if (unmerged.some((file) => !conflicts.has(file))) repairChanged();
    return unmerged;
  }
  const initial = await appOperationCoordinator.run(claim, async () => {
    const root = await checkout();
    const unmerged = await readOwnConflicts(root);
    if (!unmerged.length || unmerged.length !== conflicts.size) repairChanged();
    const operation = await readOperation(root);
    // Keep the agent's metadata local without editing a tracked .gitignore
    // in the middle of the merge, even when chat isolation is turned off.
    await excludeDyadMetadata(root);
    return { root, ...operation };
  });

  return async () => {
    try {
      return await appOperationCoordinator.run(claim, async () => {
        const root = await checkout();
        const current = await readOperation(root);
        if (
          root !== initial.root ||
          current.rebase !== initial.rebase ||
          current.branch !== initial.branch ||
          current.head !== initial.head ||
          current.incoming !== initial.incoming
        ) {
          repairChanged();
        }
        const unmerged = await readOwnConflicts(root);
        await checkStagedResolutions(
          root,
          repair.files.filter((file) => !unmerged.includes(file)),
        );
        const marked = await findFilesWithConflictMarkers(root, repair.files);
        const untouched = await listUntouchedConflictsWithoutMarkers(root);
        if (marked.length || untouched.length) {
          throw new DyadError(
            "Some Git conflicts still need attention. Review the remaining files and retry Resolve with AI.",
            DyadErrorKind.Conflict,
          );
        }
        if (!current.rebase) await checkStagedChanges(root, conflicts);
        checkOwner();
        // Git refuses a path whose deletion is already staged.
        await stagePaths(root, unmerged);
        if ((await readMergeConflicts(root)).length) repairChanged();
        // The GitHub flow offers Continue Rebase separately. A normal commit
        // here would create a detached commit in the middle of the rebase.
        if (current.rebase) return undefined;
        checkOwner();
        return commitInProgressMerge(root);
      });
    } finally {
      queryInvalidationBus.publish([
        { family: "branches", appId },
        { family: "versions", appId },
        { family: "uncommitted-files", appId },
        { family: "workspaces", appId },
      ]);
    }
  };
}
