import fs from "node:fs";
import path from "node:path";
import log from "electron-log";
import { db } from "@/db";
import { apps } from "@/db/schema";
import { eq } from "drizzle-orm";
import { getDyadAppPath } from "@/paths/paths";
import {
  execGit,
  gitCommit,
  inspectRepositoryHealth,
} from "@/ipc/utils/git_utils";
import { stagePaths } from "@/ipc/utils/git_worktree_utils";
import {
  appOperationCoordinator,
  readAppResource,
} from "./app_operation_coordinator";
import { listWorkspacesForApp } from "./chat_workspace_store";
import {
  chatWorkspaceService,
  isWorktreeIsolationEnabled,
} from "./chat_workspace_service";

const logger = log.scope("app_folder_setup_commit");

/** Files a dependency install rewrites, which Dyad's setups run. */
const INSTALL_FILES = [
  "package-lock.json",
  "pnpm-lock.yaml",
  "yarn.lock",
  "pnpm-workspace.yaml",
];

/**
 * Whether Dyad must commit setup it writes into the app's folder itself.
 * Without chat worktrees, the next chat turn commits it there, as before.
 * With them, nothing commits in the app's folder: the setup stays
 * uncommitted, never reaches a chat's worktree (a Nitro config, a test
 * script), and blocks every merge that touches the same files.
 */
function appUsesChatWorktrees(appId: number): boolean {
  return (
    isWorktreeIsolationEnabled() ||
    listWorkspacesForApp(appId).some(
      (workspace) => workspace.status === "active",
    )
  );
}

/**
 * The given app-relative paths that exist and Git would track: staging an
 * ignored or missing path fails the whole `git add`.
 */
async function committablePaths(
  appPath: string,
  paths: readonly string[],
): Promise<string[]> {
  const existing = [...new Set(paths)].filter((file) =>
    fs.existsSync(path.join(appPath, file)),
  );
  if (existing.length === 0) return [];
  // One path per line (`-z` needs `--stdin`); the setups' paths are plain
  // names, and quotePath off keeps any other byte as it is.
  const ignored = await execGit(
    ["-c", "core.quotePath=false", "check-ignore", "--", ...existing],
    appPath,
  );
  // 0: some are ignored, 1: none are. Anything else: Git could not tell.
  if (ignored.exitCode !== 0 && ignored.exitCode !== 1) {
    throw new Error(`git check-ignore failed: ${ignored.stderr.trim()}`);
  }
  const ignoredPaths = new Set(
    ignored.stdout
      .split(/\r?\n/)
      .filter(Boolean)
      .map((file) => path.normalize(file)),
  );
  return existing.filter((file) => !ignoredPaths.has(path.normalize(file)));
}

/**
 * Commits `paths` (relative to the app's folder) as they are now, and
 * nothing else: other staged or uncommitted files stay as they were. Does
 * nothing when the folder is not on a branch (Version History shows an
 * older version) or a Git operation is in progress there. The caller holds
 * the app's `repository` claim. Returns the commit, or null.
 */
export async function commitDyadSetupFiles({
  appPath,
  paths,
  message,
}: {
  appPath: string;
  paths: readonly string[];
  message: string;
}): Promise<string | null> {
  const health = await inspectRepositoryHealth({ path: appPath });
  if (!health.branch || health.operationInProgress) return null;
  const files = await committablePaths(appPath, [...paths, ...INSTALL_FILES]);
  if (files.length === 0) return null;
  await stagePaths(appPath, files);
  const staged = await execGit(
    ["--literal-pathspecs", "diff", "--cached", "--quiet", "--", ...files],
    appPath,
  );
  if (staged.exitCode === 0) return null;
  if (staged.exitCode !== 1) {
    throw new Error(`git diff --cached failed: ${staged.stderr.trim()}`);
  }
  return gitCommit({ path: appPath, message, paths: files });
}

/**
 * After Dyad set something up in the app's folder (a provider's server
 * layer, the test runner), commits it there once the caller's claims are
 * released, then brings idle, fully merged chat worktrees onto it, so chats
 * get the setup and their merges are not blocked by it. A worktree with
 * unmerged work gets it when it next merges. Only for apps with chat
 * worktrees; runs in the background and only logs failures.
 */
export function commitDyadSetupWhenFree({
  appId,
  paths,
  message,
}: {
  appId: number;
  /** Paths relative to the app's folder; lockfiles are added. */
  paths: readonly string[];
  message: string;
}): Promise<void> {
  if (!appUsesChatWorktrees(appId)) return Promise.resolve();
  return (async () => {
    // Queued behind the caller's own claims (it is still running), so the
    // setup is complete when this commits.
    const commit = await appOperationCoordinator.run(
      {
        appId,
        operation: "commit Dyad setup in the app folder",
        resources: [readAppResource("app-path"), "repository"],
      },
      async () => {
        const app = await db.query.apps.findFirst({
          columns: { path: true },
          where: eq(apps.id, appId),
        });
        if (!app) return null;
        return commitDyadSetupFiles({
          appPath: getDyadAppPath(app.path),
          paths,
          message,
        });
      },
    );
    if (!commit) return;
    logger.info(`Committed Dyad setup for app ${appId}: ${message}`);
    for (const workspace of listWorkspacesForApp(appId)) {
      if (workspace.status !== "active") continue;
      await chatWorkspaceService.synchronizeIdleWorkspace(workspace.chatId);
    }
  })().catch((error) => {
    logger.warn(`Failed to commit Dyad setup for app ${appId}`, error);
  });
}
