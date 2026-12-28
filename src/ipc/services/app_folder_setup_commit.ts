import fs from "node:fs";
import path from "node:path";
import log from "electron-log";
import { db } from "@/db";
import { apps } from "@/db/schema";
import { eq } from "drizzle-orm";
import { getDyadAppPath } from "@/paths/paths";
import { DyadError, DyadErrorKind } from "@/errors/dyad_error";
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
import { listWorkspacesForApp, updateWorkspace } from "./chat_workspace_store";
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
      (workspace) =>
        workspace.status === "active" || workspace.status === "dormant",
    )
  );
}

/** `file` (app-relative) with forward slashes and no trailing slash. */
function toGitPath(file: string): string {
  return file.split(path.sep).join("/").replace(/\/+$/, "");
}

/** Whether `entry` is `requested` or lies inside it (a setup directory). */
function isAtOrUnder(entry: string, requested: string): boolean {
  return entry === requested || entry.startsWith(`${requested}/`);
}

/**
 * The given app-relative paths that exist and Git would track, plus tracked
 * ones the setup deleted (an older Dyad's shim): staging an ignored or
 * untracked missing path fails the whole `git add`.
 */
async function committablePaths(
  appPath: string,
  paths: readonly string[],
): Promise<string[]> {
  const unique = [...new Set(paths)];
  const existing = unique.filter((file) =>
    fs.existsSync(path.join(appPath, file)),
  );
  const missing = unique.filter((file) => !existing.includes(file));
  let deleted: string[] = [];
  if (missing.length > 0) {
    // Paths relative to the app's folder, like the arguments.
    const tracked = await execGit(
      ["--literal-pathspecs", "ls-files", "-z", "--", ...missing],
      appPath,
    );
    if (tracked.exitCode !== 0) {
      throw new DyadError(
        `git ls-files failed: ${tracked.stderr.trim()}`,
        DyadErrorKind.Conflict,
      );
    }
    const trackedFiles = tracked.stdout.split("\0").filter(Boolean);
    deleted = missing.filter((file) =>
      trackedFiles.some((entry) => isAtOrUnder(entry, toGitPath(file))),
    );
  }
  if (existing.length === 0) return deleted;
  // One path per line (`-z` needs `--stdin`); the setups' paths are plain
  // names, and quotePath off keeps any other byte as it is.
  const ignored = await execGit(
    ["-c", "core.quotePath=false", "check-ignore", "--", ...existing],
    appPath,
  );
  // 0: some are ignored, 1: none are. Anything else: Git could not tell.
  if (ignored.exitCode !== 0 && ignored.exitCode !== 1) {
    throw new DyadError(
      `git check-ignore failed: ${ignored.stderr.trim()}`,
      DyadErrorKind.Conflict,
    );
  }
  const ignoredPaths = new Set(
    ignored.stdout
      .split(/\r?\n/)
      .filter(Boolean)
      .map((file) => path.normalize(file)),
  );
  return [
    ...existing.filter((file) => !ignoredPaths.has(path.normalize(file))),
    ...deleted,
  ];
}

/**
 * Which of `paths` (relative to the app's folder; a directory counts when
 * anything inside it changed) differ from HEAD, staged or not, untracked
 * files included.
 */
async function listChangedPaths(
  appPath: string,
  paths: readonly string[],
): Promise<Set<string>> {
  const prefix = await execGit(["rev-parse", "--show-prefix"], appPath);
  if (prefix.exitCode !== 0) {
    throw new DyadError(
      `git rev-parse failed: ${prefix.stderr.trim()}`,
      DyadErrorKind.Conflict,
    );
  }
  const status = await execGit(
    [
      "--literal-pathspecs",
      "--no-optional-locks",
      "status",
      "--porcelain=v1",
      "-z",
      "--untracked-files=all",
      "--no-renames",
      "--",
      ...paths,
    ],
    appPath,
  );
  if (status.exitCode !== 0) {
    throw new DyadError(
      `git status failed: ${status.stderr.trim()}`,
      DyadErrorKind.Conflict,
    );
  }
  // Porcelain paths are relative to the repository root, which is above the
  // app's folder when the app lives in a subfolder of its repository.
  const appPrefix = prefix.stdout.trim();
  const changed = status.stdout
    .split("\0")
    .filter(Boolean)
    .map((entry) => entry.slice(3))
    .filter((entry) => entry.startsWith(appPrefix))
    .map((entry) => entry.slice(appPrefix.length));
  return new Set(
    paths.filter((file) =>
      changed.some((entry) => isAtOrUnder(entry, toGitPath(file))),
    ),
  );
}

export interface DyadSetupBaseline {
  /** Setup and install-written paths that differed from HEAD beforehand. */
  changedBeforeSetup: ReadonlySet<string>;
}

/**
 * Read before a setup writes into the app's folder: which of its files (and
 * the install-written ones) already had uncommitted changes. Those are the
 * user's own edits, so Dyad's setup commit leaves those files out. Null
 * when the app has no chat worktrees, or when Git cannot tell; nothing is
 * committed then.
 */
export async function readDyadSetupBaseline({
  appId,
  appPath,
  paths,
}: {
  appId: number;
  appPath: string;
  /** The same paths later passed to `commitDyadSetupWhenFree`. */
  paths: readonly string[];
}): Promise<DyadSetupBaseline | null> {
  // Never throws: it runs before the caller's own setup, which must go on.
  try {
    if (!appUsesChatWorktrees(appId)) return null;
    return {
      changedBeforeSetup: await listChangedPaths(appPath, [
        ...paths,
        ...INSTALL_FILES,
      ]),
    };
  } catch (error) {
    logger.warn(
      `Could not read Git status before Dyad's setup for app ${appId}; the setup will not be committed`,
      error,
    );
    return null;
  }
}

export type DyadSetupCommitResult =
  | { status: "committed"; commit: string; branch: string }
  | { status: "nothing-to-commit" }
  /** Not on a branch, or a Git operation is in progress in the folder. */
  | { status: "folder-busy" };

/**
 * Commits `paths` (relative to the app's folder) as they are now, and
 * nothing else: other staged or uncommitted files stay as they were, and so
 * do the paths in `changedBeforeSetup` (the user's own edits, from
 * `readDyadSetupBaseline`). Does nothing when the folder is not on a branch
 * (Version History shows an older version) or a Git operation is in
 * progress there. The caller holds the app's `repository` claim.
 */
export async function commitDyadSetupFiles({
  appPath,
  paths,
  message,
  changedBeforeSetup,
}: {
  appPath: string;
  paths: readonly string[];
  message: string;
  changedBeforeSetup: ReadonlySet<string>;
}): Promise<DyadSetupCommitResult> {
  const health = await inspectRepositoryHealth({ path: appPath });
  if (!health.branch || health.operationInProgress) {
    return { status: "folder-busy" };
  }
  const files = await committablePaths(
    appPath,
    [...paths, ...INSTALL_FILES].filter(
      (file) => !changedBeforeSetup.has(file),
    ),
  );
  if (files.length === 0) return { status: "nothing-to-commit" };
  await stagePaths(appPath, files);
  const staged = await execGit(
    ["--literal-pathspecs", "diff", "--cached", "--quiet", "--", ...files],
    appPath,
  );
  if (staged.exitCode === 0) return { status: "nothing-to-commit" };
  if (staged.exitCode !== 1) {
    throw new DyadError(
      `git diff --cached failed: ${staged.stderr.trim()}`,
      DyadErrorKind.Conflict,
    );
  }
  return {
    status: "committed",
    branch: health.branch,
    commit: await gitCommit({ path: appPath, message, paths: files }),
  };
}

/**
 * After Dyad set something up in the app's folder (a provider's server
 * layer, the test runner), commits it there once the caller's claims are
 * released, then brings idle, fully merged chat worktrees onto it, so chats
 * get the setup and their merges are not blocked by it. A worktree with
 * unmerged work gets it when it next merges. Only for apps with chat
 * worktrees (`baseline` is null otherwise); runs in the background and only
 * logs failures.
 *
 * A folder that is not on a branch, or is mid merge or rebase, gets no
 * commit and no later retry: the setup stays uncommitted, as Git shows it,
 * and a merge it blocks asks the user to commit or discard it. Committing
 * once the user's own Git operation ends could fold their resolution of
 * the same files into Dyad's setup commit.
 */
export function commitDyadSetupWhenFree({
  appId,
  paths,
  message,
  baseline,
}: {
  appId: number;
  /** Paths relative to the app's folder; lockfiles are added. */
  paths: readonly string[];
  message: string;
  /** From `readDyadSetupBaseline`, read before the setup wrote anything. */
  baseline: DyadSetupBaseline | null;
}): Promise<void> {
  if (!baseline) return Promise.resolve();
  return (async () => {
    if (!appUsesChatWorktrees(appId)) return;
    // Queued behind the caller's own claims (it is still running), so the
    // setup is complete when this commits.
    const result = await appOperationCoordinator.run(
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
        const setup = await commitDyadSetupFiles({
          appPath: getDyadAppPath(app.path),
          paths,
          message,
          changedBeforeSetup: baseline.changedBeforeSetup,
        });
        if (setup.status === "committed") {
          // Mark before releasing the repository claim: cleanup could remove
          // an active checkout before the idle sync below gets a turn.
          for (const workspace of listWorkspacesForApp(appId)) {
            if (
              workspace.targetBranch === setup.branch &&
              (workspace.status === "active" || workspace.status === "dormant")
            ) {
              updateWorkspace(workspace.id, { setupSyncPending: true });
            }
          }
        }
        return setup;
      },
    );
    if (result?.status === "folder-busy") {
      logger.info(
        `Left Dyad setup uncommitted for app ${appId} (${message}): the app's folder is not on a branch or a Git operation is in progress`,
      );
      return;
    }
    if (result?.status !== "committed") return;
    if (baseline.changedBeforeSetup.size > 0) {
      logger.info(
        `Left files with the user's own changes out of Dyad's setup commit for app ${appId}: ${[...baseline.changedBeforeSetup].join(", ")}`,
      );
    }
    logger.info(`Committed Dyad setup for app ${appId}: ${message}`);
    for (const workspace of listWorkspacesForApp(appId)) {
      if (
        workspace.status !== "active" ||
        workspace.targetBranch !== result.branch
      )
        continue;
      await chatWorkspaceService.synchronizeIdleWorkspace(workspace.chatId);
    }
  })().catch((error) => {
    logger.warn(`Failed to commit Dyad setup for app ${appId}`, error);
  });
}
