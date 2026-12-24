import fs from "node:fs";
import { promises as fsPromises } from "node:fs";
import path from "node:path";
import { tmpdir } from "node:os";
import log from "electron-log";
import { DyadError, DyadErrorKind } from "@/errors/dyad_error";
import {
  removeWorkspaceDirectory,
  withdrawWorktreeRegistration,
} from "@/ipc/services/git_overlay_workspace";
import { normalizePath } from "../../../shared/normalizePath";
import {
  findCheckoutRootSync,
  resolveGitCommonDirSync,
  resolveGitDirSync,
} from "./git_dir";
import { execGit, gitGetMergeConflicts, withGitAuthor } from "./git_utils";

const logger = log.scope("git_worktree_utils");

/**
 * Git helpers for linked worktrees owned by chat workspaces.
 *
 * Every command that can run repository hooks (worktree checkout, merge,
 * commit) points `core.hooksPath` at a fresh empty directory outside the
 * repository, matching `gitCommit`: these are automatic Dyad operations, and an
 * imported repository must not be able to run code through them.
 */

async function withEmptyHooks<Result>(
  operation: (hooksArgs: string[]) => Promise<Result>,
): Promise<Result> {
  const hooksPath = await fsPromises.mkdtemp(
    path.join(tmpdir(), "dyad-no-git-hooks-"),
  );
  try {
    return await operation([
      "-c",
      `core.hooksPath=${normalizePath(hooksPath)}`,
      "-c",
      "core.fsmonitor=false",
    ]);
  } finally {
    await fsPromises
      .rm(hooksPath, { recursive: true, force: true })
      .catch((error) =>
        logger.warn("Failed to remove temporary Git hooks directory", error),
      );
  }
}

function describeFailure(result: { stderr: string; stdout: string }): string {
  return result.stderr.trim() || result.stdout.trim();
}

async function runOrThrow(
  args: string[],
  cwd: string,
  message: string,
  kind: DyadErrorKind = DyadErrorKind.External,
): Promise<string> {
  const result = await execGit(args, cwd);
  if (result.exitCode !== 0) {
    throw new DyadError(`${message}: ${describeFailure(result)}`, kind);
  }
  return result.stdout;
}

export interface GitWorktreeEntry {
  path: string;
  head: string | null;
  /** Short branch name, or null when detached. */
  branch: string | null;
  prunable: boolean;
}

/** Lists the repository's worktrees, including the primary checkout. */
export async function listGitWorktrees(
  repositoryPath: string,
): Promise<GitWorktreeEntry[]> {
  const stdout = await runOrThrow(
    ["worktree", "list", "--porcelain"],
    repositoryPath,
    "Failed to list Git worktrees",
  );
  const entries: GitWorktreeEntry[] = [];
  let current: GitWorktreeEntry | null = null;
  for (const line of stdout.split("\n")) {
    if (line.startsWith("worktree ")) {
      current = {
        path: line.slice("worktree ".length),
        head: null,
        branch: null,
        prunable: false,
      };
      entries.push(current);
    } else if (!current) {
      continue;
    } else if (line.startsWith("HEAD ")) {
      current.head = line.slice("HEAD ".length);
    } else if (line.startsWith("branch ")) {
      current.branch = line
        .slice("branch ".length)
        .replace(/^refs\/heads\//, "");
    } else if (line.startsWith("prunable")) {
      current.prunable = true;
    }
  }
  return entries;
}

export async function gitBranchExists({
  path: repositoryPath,
  branch,
}: {
  path: string;
  branch: string;
}): Promise<boolean> {
  const result = await execGit(
    ["rev-parse", "--verify", "--quiet", `refs/heads/${branch}^{commit}`],
    repositoryPath,
  );
  return result.exitCode === 0;
}

/**
 * Creates `branch` at `startPoint` and checks it out in a new linked worktree.
 * Only committed state is copied: uncommitted edits in any other checkout are
 * deliberately left behind.
 */
export async function addBranchWorktree({
  repositoryPath,
  worktreePath,
  branch,
  startPoint,
}: {
  repositoryPath: string;
  worktreePath: string;
  branch: string;
  startPoint: string;
}): Promise<void> {
  await withEmptyHooks(async (hooksArgs) => {
    await runOrThrow(
      [...hooksArgs, "worktree", "add", "-b", branch, worktreePath, startPoint],
      repositoryPath,
      "Failed to create the isolated workspace",
    );
  });
}

/**
 * Checks an existing branch out into a new linked worktree (restoring one
 * whose folder was deleted). Like every automatic checkout, it never runs the
 * repository's own hooks or fsmonitor.
 */
export async function checkoutBranchWorktree({
  repositoryPath,
  worktreePath,
  branch,
}: {
  repositoryPath: string;
  worktreePath: string;
  branch: string;
}): Promise<void> {
  await withEmptyHooks(async (hooksArgs) => {
    await runOrThrow(
      [...hooksArgs, "worktree", "add", worktreePath, branch],
      repositoryPath,
      "Could not restore this chat's workspace",
    );
  });
}

/**
 * Deletes a linked worktree and withdraws its registration.
 *
 * The folder is deleted with `fs.rm`, never by `git worktree remove` on the
 * populated tree: Git for Windows deletes through the junctions an install
 * creates, erasing an npm `file:` or pnpm `link:` dependency's real files
 * (rules/windows-spawn.md). So this first decides from the folder whether it
 * is ours to delete ({@link whyWorktreeFolderIsKept}), then removes only this
 * worktree's registration, which Git does without touching any file once the
 * folder is gone.
 */
export async function removeLinkedWorktree({
  repositoryPath,
  worktreePath,
}: {
  repositoryPath: string;
  worktreePath: string;
}): Promise<void> {
  const keptBecause = whyWorktreeFolderIsKept(repositoryPath, worktreePath);
  if (keptBecause) {
    throw new DyadError(
      `Could not remove the worktree at ${worktreePath}: ${keptBecause}`,
      DyadErrorKind.Conflict,
    );
  }
  await removeWorkspaceDirectory(worktreePath);
  await withdrawWorktreeRegistration(repositoryPath, worktreePath);
}

/**
 * How an entry the deletion depends on looks: only a definite "not there"
 * counts as missing. Any other failure (permissions, I/O) leaves it unknown,
 * which never allows a deletion.
 */
function lstatOrMissing(entryPath: string): fs.Stats | "missing" | "unknown" {
  try {
    return fs.lstatSync(entryPath);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return code === "ENOENT" || code === "ENOTDIR" ? "missing" : "unknown";
  }
}

/**
 * Why a worktree folder must be left in place, or null when it may be
 * deleted: it is already gone, it is an unlocked worktree Git has registered
 * with this repository, or Git no longer has it registered (it was
 * unregistered, or Git dropped the registration after deleting part of it,
 * as on Windows when a file is still open). Everything else is kept: a folder
 * with a `.git` directory is a repository of its own, and a locked worktree or
 * one failing Git's validation (a `.git` that no longer points back, or one of
 * another repository) is one Git itself would refuse. Git's messages are
 * localized, so this looks at the folder.
 */
function whyWorktreeFolderIsKept(
  repositoryPath: string,
  worktreePath: string,
): string | null {
  const dotGitPath = path.join(worktreePath, ".git");
  const dotGit = lstatOrMissing(dotGitPath);
  if (dotGit === "missing") return null;
  if (dotGit === "unknown") return "its .git could not be inspected";
  if (!dotGit.isFile()) return "it is a repository of its own";
  const gitDir = resolveGitDirSync(worktreePath);
  // An unreadable `.git` file resolves to itself.
  if (gitDir === dotGitPath) return "its .git file could not be read";
  const registration = lstatOrMissing(gitDir);
  if (registration === "missing") return null;
  if (registration === "unknown") {
    return "its Git directory could not be inspected";
  }
  const lock = lstatOrMissing(path.join(gitDir, "locked"));
  if (lock === "unknown") return "its lock could not be inspected";
  if (lock !== "missing") return "it is locked";
  if (!isRegisteredWorktreeOf(worktreePath, repositoryPath)) {
    return "it is not a worktree of this repository";
  }
  return null;
}

/**
 * Both directions of a linked checkout: its `.git` file names a Git
 * directory that points back at it, in the repository containing
 * `repositoryPath`.
 */
function isRegisteredWorktreeOf(
  worktreePath: string,
  repositoryPath: string,
): boolean {
  try {
    const root = findCheckoutRootSync(repositoryPath);
    if (!root) return false;
    const dotGit = path.join(worktreePath, ".git");
    if (!fs.lstatSync(dotGit).isFile()) return false;
    const gitDir = resolveGitDirSync(worktreePath);
    const backlink = fs
      .readFileSync(path.join(gitDir, "gitdir"), "utf8")
      .trim();
    // The native realpath: on Windows the JS one keeps 8.3 short names and
    // the caller's casing, while Git writes canonical long paths.
    const realpath = fs.realpathSync.native;
    return (
      realpath(path.resolve(gitDir, backlink)) === realpath(dotGit) &&
      realpath(resolveGitCommonDirSync(root)) ===
        realpath(resolveGitCommonDirSync(worktreePath))
    );
  } catch {
    return false;
  }
}

/** Verify both directions of a linked checkout before using its index or HEAD. */
export function isLinkedWorktreeOf(
  worktreePath: string,
  originalAppPath: string,
): boolean {
  try {
    return (
      isRegisteredWorktreeOf(worktreePath, originalAppPath) &&
      fs.statSync(path.join(resolveGitDirSync(worktreePath), "index")).isFile()
    );
  } catch {
    return false;
  }
}

/**
 * Writes back the tracked files missing from a worktree (a deletion that
 * stopped part way), leaving every file that still exists as it is. Returns
 * whether none are missing afterwards.
 */
export async function restoreMissingTrackedFiles(
  worktreePath: string,
): Promise<boolean> {
  // Reports (and exits non-zero for) each file that already exists, which
  // it leaves alone; what matters is whether any is still missing.
  await execGit(["checkout-index", "--all", "--quiet"], worktreePath);
  const missing = await execGit(["ls-files", "--deleted", "-z"], worktreePath);
  return missing.exitCode === 0 && missing.stdout === "";
}

/**
 * Keeps Dyad's internal `.dyad/` folders out of Git in every worktree of a
 * repository without changing tracked files: the entry Dyad otherwise adds to
 * `.gitignore` goes into the repository's local `info/exclude`, which all its
 * worktrees share. Media and plans mirrored into a workspace then never count
 * as uncommitted work or get swept into a commit, even when the branch the
 * workspace started from predates the app's `.gitignore` entry.
 *
 * Returns whether `.dyad/` is excluded afterwards: false when the
 * repository's Git directory could not be found.
 */
export async function excludeDyadMetadata(
  worktreePath: string,
): Promise<boolean> {
  const commonDir = resolveGitCommonDirSync(worktreePath);
  // A worktree whose repository moved points at a folder that is gone;
  // creating `info/` there would recreate the old location.
  if (!fs.existsSync(commonDir)) return false;
  const excludePath = path.join(commonDir, "info", "exclude");
  let content = "";
  try {
    content = await fsPromises.readFile(excludePath, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  if (
    content
      .split(/\r?\n/)
      .some((line) => line.trim() === ".dyad/" || line.trim() === ".dyad")
  ) {
    return true;
  }
  await fsPromises.mkdir(path.dirname(excludePath), { recursive: true });
  const separator = content.length > 0 && !content.endsWith("\n") ? "\n" : "";
  await fsPromises.writeFile(
    excludePath,
    `${content}${separator}.dyad/\n`,
    "utf8",
  );
  return true;
}

/**
 * True when a linked worktree's `.git` file points at a Git directory that no
 * longer exists, which is what renaming or moving the main checkout does:
 * every Git command in the worktree fails until it is repaired.
 */
export function isWorktreeLinkBroken(worktreePath: string): boolean {
  try {
    if (!fs.statSync(path.join(worktreePath, ".git")).isFile()) return false;
  } catch {
    return false;
  }
  return !fs.existsSync(resolveGitDirSync(worktreePath));
}

/**
 * Reconnects linked worktrees with a main checkout that was renamed or moved.
 * Run from the main checkout's new location; naming each worktree lets Git
 * rewrite the links in both directions.
 */
export async function repairLinkedWorktrees({
  repositoryPath,
  worktreePaths,
}: {
  repositoryPath: string;
  worktreePaths: readonly string[];
}): Promise<void> {
  await runOrThrow(
    ["worktree", "repair", ...worktreePaths],
    repositoryPath,
    "Failed to reconnect isolated workspaces with the app's repository",
  );
}

/**
 * Deletes a branch only when its work is already in the checked-out branch:
 * Git agrees it is fully merged, or the branch has exactly the files of its
 * merge-base with the checked-out branch. Squashed work is never "merged" to
 * Git, but once integration records the squash in the worktree
 * (`recordIntegratedSquash`), that merge-base is the squash itself. A branch
 * whose squash was never recorded, or that has commits since, is kept: losing
 * a branch is not recoverable, keeping one costs nothing.
 */
export async function deleteMergedBranch({
  repositoryPath,
  branch,
}: {
  repositoryPath: string;
  branch: string;
}): Promise<boolean> {
  const result = await execGit(["branch", "-d", branch], repositoryPath);
  if (result.exitCode === 0) return true;
  const ref = `refs/heads/${branch}`;
  const base = await execGit(["merge-base", "HEAD", ref], repositoryPath);
  if (
    base.exitCode === 0 &&
    (await haveSameTree({
      path: repositoryPath,
      a: base.stdout.trim(),
      b: ref,
    }).catch(() => false))
  ) {
    return forceDeleteBranch({ repositoryPath, branch });
  }
  logger.info(`Kept branch ${branch}: ${describeFailure(result)}`);
  return false;
}

/** Whether `ancestor` is reachable from `descendant`. */
export async function isAncestorCommit({
  path: repositoryPath,
  ancestor,
  descendant,
}: {
  path: string;
  ancestor: string;
  descendant: string;
}): Promise<boolean> {
  const result = await execGit(
    ["merge-base", "--is-ancestor", ancestor, descendant],
    repositoryPath,
  );
  if (result.exitCode === 0) return true;
  if (result.exitCode === 1) return false;
  throw new DyadError(
    `Failed to compare commits: ${describeFailure(result)}`,
    DyadErrorKind.External,
  );
}

/** A merge can remain in the pending history across retries and restarts. */
export async function isLinearDescendant({
  path: repositoryPath,
  ancestor,
  descendant,
}: {
  path: string;
  ancestor: string;
  descendant: string;
}): Promise<boolean> {
  if (
    !(await isAncestorCommit({ path: repositoryPath, ancestor, descendant }))
  ) {
    return false;
  }
  const merge = await runOrThrow(
    ["rev-list", "--merges", "-n", "1", `${ancestor}..${descendant}`, "--"],
    repositoryPath,
    "Failed to check for pending merges",
  );
  return !merge.trim();
}

/** Commits reachable from `from` but not from `exclude`, newest first. */
export async function listCommitsNotIn({
  path: repositoryPath,
  from,
  exclude,
  firstParent = false,
  noMerges = false,
}: {
  path: string;
  from: string;
  exclude: string;
  firstParent?: boolean;
  noMerges?: boolean;
}): Promise<string[]> {
  const stdout = await runOrThrow(
    [
      "rev-list",
      ...(firstParent ? ["--first-parent"] : []),
      ...(noMerges ? ["--no-merges"] : []),
      from,
      "--not",
      exclude,
      "--",
    ],
    repositoryPath,
    "Failed to list workspace commits",
  );
  return stdout
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);
}

/**
 * Whether a merge is in progress in the checkout containing `folder`. The
 * folder may be an app inside its repository (and so inside a workspace), so
 * the checkout's `.git` is looked up the way Git discovers it.
 */
export function isMergeInProgress(folder: string): boolean {
  const checkout = findCheckoutRootSync(folder);
  if (checkout === null) return false;
  return fs.existsSync(path.join(resolveGitDirSync(checkout), "MERGE_HEAD"));
}

export type MergeIntoWorkspaceResult =
  | { kind: "up-to-date" }
  | { kind: "fast-forward" }
  | { kind: "merged"; mergeCommit: string }
  | { kind: "conflicts"; conflictedFiles: string[] };

/**
 * Brings `ref` into the branch checked out at `worktreePath` without
 * rewriting history: nothing when it is already contained, a fast-forward
 * when the branch is strictly behind, otherwise a merge commit.
 *
 * Conflicts leave the merge in progress (MERGE_HEAD set) so it can be resolved
 * in place; every other failure is aborted and rethrown.
 */
export async function mergeIntoWorkspace({
  worktreePath,
  ref,
  message,
  allowFastForward,
}: {
  worktreePath: string;
  ref: string;
  message: string;
  allowFastForward: boolean;
}): Promise<MergeIntoWorkspaceResult> {
  if (
    await isAncestorCommit({
      path: worktreePath,
      ancestor: ref,
      descendant: "HEAD",
    })
  ) {
    return { kind: "up-to-date" };
  }
  if (
    allowFastForward &&
    (await isAncestorCommit({
      path: worktreePath,
      ancestor: "HEAD",
      descendant: ref,
    }))
  ) {
    await fastForwardCheckedOutBranch({ worktreePath, ref });
    return { kind: "fast-forward" };
  }
  return withEmptyHooks(async (hooksArgs) => {
    const args = await withGitAuthor([
      ...hooksArgs,
      "merge",
      "--no-ff",
      "--no-edit",
      "-m",
      message,
      ref,
    ]);
    const result = await execGit(args, worktreePath);
    if (result.exitCode === 0) {
      const head = await runOrThrow(
        ["rev-parse", "HEAD"],
        worktreePath,
        "Failed to read the merge commit",
      );
      return { kind: "merged" as const, mergeCommit: head.trim() };
    }
    const conflictedFiles = isMergeInProgress(worktreePath)
      ? await readMergeConflicts(worktreePath)
      : [];
    if (conflictedFiles.length > 0) {
      return { kind: "conflicts" as const, conflictedFiles };
    }
    if (isMergeInProgress(worktreePath)) {
      await execGit(["merge", "--abort"], worktreePath);
    }
    throw new DyadError(
      `Failed to merge ${ref}: ${describeFailure(result)}`,
      DyadErrorKind.Conflict,
    );
  });
}

/** Delays between attempts to read the index while Windows still holds it. */
const WINDOWS_INDEX_RETRY_DELAYS_MS = [100, 250, 500];

/**
 * The files a merge left unmerged. On Windows, reading the index right after
 * a merge can fail with "Permission denied" while another process still
 * holds the file Git just replaced; that is retried briefly instead of
 * turning a conflict into a failed merge. The command only reads, so any
 * failure is retried there (Git's messages are localized).
 */
export async function readMergeConflicts(
  worktreePath: string,
): Promise<string[]> {
  for (const delay of process.platform === "win32"
    ? WINDOWS_INDEX_RETRY_DELAYS_MS
    : []) {
    try {
      return await gitGetMergeConflicts({ path: worktreePath });
    } catch (error) {
      logger.warn(
        `Reading merge conflicts in ${worktreePath} failed; retrying`,
        error,
      );
      await new Promise((resolve) => setTimeout(resolve, delay));
    }
  }
  return gitGetMergeConflicts({ path: worktreePath });
}

/**
 * Paths with uncommitted changes (tracked or untracked), relative to the
 * repository root when run from it.
 *
 * Read-only: the chat's status is polled while a turn or integration writes
 * to the same worktree, and a plain `git status` takes `index.lock` to save
 * its index refresh, which would make their `git add` or commit fail. It
 * never runs the repository's fsmonitor (`core.fsmonitor=false`).
 */
export async function listUncommittedPaths(
  worktreePath: string,
): Promise<string[]> {
  const stdout = await runOrThrow(
    [
      "--no-optional-locks",
      "-c",
      "core.fsmonitor=false",
      "status",
      "--porcelain=v1",
      "-z",
      "--untracked-files=all",
    ],
    worktreePath,
    "Failed to read the workspace status",
  );
  const entries = stdout.split("\0").filter(Boolean);
  const paths: string[] = [];
  for (let index = 0; index < entries.length; index++) {
    const entry = entries[index];
    paths.push(entry.slice(3));
    // A rename or copy is followed by its source path.
    if (entry[0] === "R" || entry[0] === "C") index++;
  }
  return paths;
}

/** Local branches whose history contains `commit`. */
export async function listBranchesContaining({
  path: repositoryPath,
  commit,
}: {
  path: string;
  commit: string;
}): Promise<string[]> {
  const stdout = await runOrThrow(
    [
      "for-each-ref",
      // Not `refname:short`, which prints `heads/<name>` for a branch whose
      // name is also a tag's.
      "--format=%(refname:lstrip=2)",
      "--contains",
      commit,
      "refs/heads",
    ],
    repositoryPath,
    "Failed to list the branches that contain a commit",
  );
  return stdout
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);
}

/** The tree (exact set of files) a commit points at. */
export async function getCommitTree({
  path: repositoryPath,
  ref,
}: {
  path: string;
  ref: string;
}): Promise<string> {
  return (
    await runOrThrow(
      ["rev-parse", `${ref}^{tree}`],
      repositoryPath,
      "Failed to read the commit tree",
    )
  ).trim();
}

/** Whether two commits have exactly the same files. */
export async function haveSameTree({
  path: repositoryPath,
  a,
  b,
}: {
  path: string;
  a: string;
  b: string;
}): Promise<boolean> {
  const stdout = await runOrThrow(
    ["rev-parse", `${a}^{tree}`, `${b}^{tree}`],
    repositoryPath,
    "Failed to read commit trees",
  );
  const [first, second] = stdout.trim().split("\n");
  return Boolean(first) && first === second;
}

/** The subject line of a commit. */
export async function getCommitSubject({
  path: repositoryPath,
  ref,
}: {
  path: string;
  ref: string;
}): Promise<string> {
  return (
    await runOrThrow(
      ["log", "-1", "--format=%s", ref, "--"],
      repositoryPath,
      "Failed to read the commit subject",
    )
  ).trim();
}

/**
 * Creates one commit on top of `parent` whose files are exactly `source`'s,
 * without touching any checkout or ref. When `source` already merged
 * `parent`, this is the squash of everything `source` adds to it.
 */
export async function createSquashCommit({
  path: repositoryPath,
  source,
  parent,
  message,
}: {
  path: string;
  source: string;
  parent: string;
  message: string;
}): Promise<string> {
  const args = await withGitAuthor([
    "commit-tree",
    `${source}^{tree}`,
    "-p",
    parent,
    "-m",
    message,
  ]);
  return (
    await runOrThrow(args, repositoryPath, "Failed to create the squash commit")
  ).trim();
}

/**
 * Makes `commit` part of the checked-out branch's history without changing
 * any file (an "ours" merge). Used after a squash of the branch's own
 * content landed on the target, so later merges with the target start from
 * that squash instead of re-applying changes the branch already has. Returns
 * the new HEAD (unchanged when `commit` was already in the history).
 */
export async function recordMergedCommit({
  worktreePath,
  commit,
  message,
}: {
  worktreePath: string;
  commit: string;
  message: string;
}): Promise<string> {
  return withEmptyHooks(async (hooksArgs) => {
    const args = await withGitAuthor([
      ...hooksArgs,
      "merge",
      "-s",
      "ours",
      "--no-ff",
      "--no-edit",
      "-m",
      message,
      commit,
    ]);
    await runOrThrow(
      args,
      worktreePath,
      `Failed to record ${commit} in the workspace history`,
    );
    return (
      await runOrThrow(
        ["rev-parse", "HEAD"],
        worktreePath,
        "Failed to read HEAD",
      )
    ).trim();
  });
}

/**
 * Deletes a branch even though Git does not consider it merged: work that
 * reached the target as a squash is not in the target's history by commit.
 */
export async function forceDeleteBranch({
  repositoryPath,
  branch,
}: {
  repositoryPath: string;
  branch: string;
}): Promise<boolean> {
  const result = await execGit(["branch", "-D", branch], repositoryPath);
  if (result.exitCode !== 0) {
    logger.info(
      `Could not delete branch ${branch}: ${describeFailure(result)}`,
    );
    return false;
  }
  return true;
}

/**
 * A user can commit outside Dyad while the preview and checkout are being
 * removed. Delete only the exact ref we know has already been integrated.
 * update-ref lacks git branch -D's checkout guard. A detached checkout
 * may be mid-rebase, so keep the branch when its ownership is uncertain.
 */
export async function deleteIntegratedBranch({
  repositoryPath,
  branch,
  expectedCommit,
}: {
  repositoryPath: string;
  branch: string;
  expectedCommit: string;
}): Promise<void> {
  const worktrees = await listGitWorktrees(repositoryPath);
  if (worktrees.some((entry) => !entry.branch || entry.branch === branch)) {
    logger.info(`Kept branch ${branch}: another worktree may be using it`);
    return;
  }
  await withEmptyHooks(async (hooksArgs) => {
    const result = await execGit(
      [
        ...hooksArgs,
        "update-ref",
        "--no-deref",
        "-d",
        "refs/heads/" + branch,
        expectedCommit,
      ],
      repositoryPath,
    );
    if (result.exitCode !== 0) {
      logger.info(`Kept branch ${branch}: ${describeFailure(result)}`);
    }
  });
}

/** Moves the checked-out branch forward to `ref`; refuses anything else. */
export async function fastForwardCheckedOutBranch({
  worktreePath,
  ref,
}: {
  worktreePath: string;
  ref: string;
}): Promise<void> {
  await withEmptyHooks(async (hooksArgs) => {
    await runOrThrow(
      [...hooksArgs, "merge", "--ff-only", ref],
      worktreePath,
      `Failed to fast-forward to ${ref}`,
      DyadErrorKind.Conflict,
    );
  });
}

/** Completes an in-progress merge with its prepared message. */
export async function commitInProgressMerge(
  worktreePath: string,
): Promise<string> {
  return withEmptyHooks(async (hooksArgs) => {
    const args = await withGitAuthor([
      ...hooksArgs,
      "commit",
      "--no-edit",
      "--no-verify",
    ]);
    await runOrThrow(
      args,
      worktreePath,
      "Failed to complete the merge",
      DyadErrorKind.Conflict,
    );
    const head = await runOrThrow(
      ["rev-parse", "HEAD"],
      worktreePath,
      "Failed to read the merge commit",
    );
    return head.trim();
  });
}

export async function abortInProgressMerge(
  worktreePath: string,
): Promise<void> {
  if (!isMergeInProgress(worktreePath)) return;
  await runOrThrow(
    ["merge", "--abort"],
    worktreePath,
    "Failed to abort the merge",
    DyadErrorKind.Conflict,
  );
}

// Only the opening and closing markers: a lone "=======" line is ordinary
// content (for example a Markdown heading underline), and a real conflict
// always leaves the other two markers too.
const CONFLICT_MARKER_PATTERN = /^(<{7}|>{7})(?: |$)/m;
/** Larger files are scanned in chunks instead of read whole. */
const MAX_WHOLE_FILE_SCAN_BYTES = 2 * 1024 * 1024;
/** Like Git, a NUL byte in a file's start marks it binary. */
const BINARY_SNIFF_BYTES = 8000;
/** A marker line is told apart by its first 8 characters: 7 markers and a space. */
const MARKER_PREFIX_LENGTH = 8;

/**
 * Scans a large file chunk by chunk, carrying the start of the last partial
 * line over so a marker split across chunks is still seen. Only a line's
 * first characters can make it a marker line, so the carry stays bounded
 * even for a file with no newlines.
 */
async function hasConflictMarkersInLargeFile(
  absolutePath: string,
): Promise<boolean> {
  let carry = "";
  let sniffed = false;
  for await (const chunk of fs.createReadStream(absolutePath, {
    highWaterMark: 1024 * 1024,
  })) {
    const buffer = chunk as Buffer;
    if (!sniffed) {
      sniffed = true;
      if (buffer.subarray(0, BINARY_SNIFF_BYTES).includes(0)) return false;
    }
    const text = carry + buffer.toString("utf8");
    const lastNewline = text.lastIndexOf("\n");
    if (CONFLICT_MARKER_PATTERN.test(text.slice(0, lastNewline + 1))) {
      return true;
    }
    carry = text.slice(lastNewline + 1, lastNewline + 1 + MARKER_PREFIX_LENGTH);
  }
  return CONFLICT_MARKER_PATTERN.test(carry);
}

/**
 * Files that still contain conflict markers. `git add` happily stages a file
 * with markers, which would mark the conflict resolved in the index, so the
 * content is checked before a merge is completed.
 */
export async function findFilesWithConflictMarkers(
  worktreePath: string,
  relativePaths: readonly string[],
): Promise<string[]> {
  const withMarkers: string[] = [];
  for (const relativePath of relativePaths) {
    const absolutePath = path.join(worktreePath, relativePath);
    try {
      const stat = await fsPromises.stat(absolutePath);
      if (!stat.isFile()) continue;
      if (stat.size > MAX_WHOLE_FILE_SCAN_BYTES) {
        if (await hasConflictMarkersInLargeFile(absolutePath)) {
          withMarkers.push(relativePath);
        }
        continue;
      }
      const content = await fsPromises.readFile(absolutePath);
      if (content.includes(0)) continue;
      if (CONFLICT_MARKER_PATTERN.test(content.toString("utf8"))) {
        withMarkers.push(relativePath);
      }
    } catch (error) {
      // A conflict resolved by deleting the file leaves nothing to scan. Any
      // other failure means the file could not be checked, which must not
      // pass as "no markers".
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "ENOENT" || code === "ENOTDIR") continue;
      throw error;
    }
  }
  return withMarkers;
}

/** The index mode of a submodule's commit (a gitlink). */
const GITLINK_MODE = "160000";

/**
 * Unmerged files that are still exactly what Git left in the working tree
 * for a conflict it could not mark up: the surviving side of a modify/delete
 * conflict, or our side of a binary one. They have no markers to find, and
 * staging them as they are would silently pick that side (resurrecting a
 * file the target deleted, say), so they need an explicit resolution: an
 * edit, a deletion, or staging them (`git add`) to keep them as they are.
 * Text conflicts are left to the marker check, since Git marks them up and
 * keeping one side's text exactly is a real resolution. A submodule
 * (gitlink) conflict has no file to compare, so it stays listed until it is
 * staged or deleted. Paths are relative to the repository root, as Git
 * reports them.
 */
export async function listUntouchedConflictsWithoutMarkers(
  worktreePath: string,
): Promise<string[]> {
  const root = (
    await runOrThrow(
      ["rev-parse", "--show-toplevel"],
      worktreePath,
      "Failed to find the repository root",
    )
  ).trim();
  // `<mode> <object> <stage>\t<path>` per unmerged index entry.
  const stages = new Map<
    string,
    Map<number, { mode: string; object: string }>
  >();
  const listed = await runOrThrow(
    ["ls-files", "--unmerged", "-z"],
    root,
    "Failed to list unmerged files",
  );
  for (const record of listed.split("\0").filter(Boolean)) {
    const tab = record.indexOf("\t");
    const [mode, object, stage] = record.slice(0, tab).split(" ");
    const file = record.slice(tab + 1);
    if (!stages.has(file)) stages.set(file, new Map());
    stages.get(file)!.set(Number(stage), { mode, object });
  }
  const untouched: string[] = [];
  for (const [file, entries] of stages) {
    const ours = entries.get(2);
    const theirs = entries.get(3);
    // A submodule's commits are not in this repository to compare, and its
    // folder is not a file to hash.
    const submodule =
      ours?.mode === GITLINK_MODE || theirs?.mode === GITLINK_MODE;
    let leftByGit: string | undefined;
    if (ours && theirs && !submodule) {
      // `-` counts mean Git found it binary (attributes included).
      const numstat = await runOrThrow(
        ["diff", "--numstat", ours.object, theirs.object],
        root,
        "Failed to compare conflicting versions",
      );
      if (!numstat.startsWith("-\t-\t")) continue;
      leftByGit = ours.object;
    } else {
      // One side deleted it (or both did, which needs no choice).
      leftByGit = (ours ?? theirs)?.object;
    }
    if (!leftByGit) continue;
    let stat: fs.Stats;
    try {
      stat = await fsPromises.lstat(path.join(root, file));
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      // Deleted: that is a resolution.
      if (code === "ENOENT" || code === "ENOTDIR") continue;
      throw error;
    }
    if (submodule) {
      untouched.push(file);
      continue;
    }
    if (stat.isSymbolicLink()) {
      // A link's blob holds its target.
      const target = await runOrThrow(
        ["cat-file", "blob", leftByGit],
        root,
        "Failed to read a conflicting version",
      );
      if ((await fsPromises.readlink(path.join(root, file))) === target) {
        untouched.push(file);
      }
      continue;
    }
    // Replaced by a folder: not what Git left.
    if (!stat.isFile()) continue;
    const working = await runOrThrow(
      ["hash-object", "--", file],
      root,
      "Failed to read a conflicted file",
    );
    if (working.trim() === leftByGit) untouched.push(file);
  }
  return untouched;
}

/**
 * Paths that the first-parent, non-merge commits in `from..to` changed,
 * each commit on its own: a change a later commit reverted still counts.
 * Merges that brought other work in are skipped. Relative to `path` (an
 * app's folder can be a subfolder of its repository); a rename lists both
 * its old and its new path.
 */
export async function listPathsChangedByOwnCommits({
  path: cwd,
  from,
  to,
}: {
  path: string;
  from: string;
  to: string;
}): Promise<string[]> {
  const stdout = await runOrThrow(
    [
      "log",
      "--first-parent",
      "--no-merges",
      "--name-only",
      "--no-renames",
      "--relative",
      "--format=",
      "-z",
      `${from}..${to}`,
      "--",
    ],
    cwd,
    "Failed to list the files a chat's commits changed",
  );
  return [
    ...new Set(
      stdout
        .split("\0")
        .map((file) => file.trim())
        .filter(Boolean),
    ),
  ];
}

/**
 * Paths that differ between two commits, or between a commit and the
 * working tree. Never runs the repository's fsmonitor.
 */
export async function listChangedPaths({
  path: repositoryPath,
  from,
  to,
}: {
  path: string;
  from: string;
  to?: string;
}): Promise<string[]> {
  const stdout = await runOrThrow(
    [
      "-c",
      "core.fsmonitor=false",
      "diff",
      "--name-only",
      "-z",
      from,
      ...(to ? [to] : []),
      "--",
    ],
    repositoryPath,
    "Failed to list changed files",
  );
  return stdout.split("\0").filter(Boolean);
}

/**
 * Whether putting `file` (relative to the repository root) back to HEAD, in
 * the index and the working tree, and then checking out `ref` loses nothing:
 * the working-tree file already has exactly `ref`'s content with no mode
 * change of its own, and its index entry (mode and blob) has nothing staged
 * (it is HEAD's) or is `ref`'s too. A different staged version, a staged or
 * unstaged mode change, or an unmerged path would be lost by the reset.
 * False when `ref` has no such file or Git cannot tell.
 */
export async function resetFileLosesNothing({
  checkoutPath,
  file,
  ref,
}: {
  checkoutPath: string;
  file: string;
  ref: string;
}): Promise<boolean> {
  const root = (
    await runOrThrow(
      ["rev-parse", "--show-toplevel"],
      checkoutPath,
      "Failed to find the repository root",
    )
  ).trim();
  const pathspec = `:(literal)${file}`;
  const read = (args: string[]) =>
    execGit(args, root).then((result) =>
      result.exitCode === 0 ? result.stdout : null,
    );
  const [working, indexListing, headListing, refListing, unstagedListing] =
    await Promise.all([
      // Applies the path's clean filters, as committing it would.
      read(["hash-object", "--", file]),
      // `<mode> <blob> <stage>\t<path>` per index entry.
      read(["ls-files", "--stage", "-z", "--", pathspec]),
      // `<mode> <type> <object>\t<path>`.
      read(["ls-tree", "-z", "HEAD", "--", pathspec]),
      read(["ls-tree", "-z", ref, "--", pathspec]),
      // `:<index mode> <working mode> ...` when the working tree differs
      // from the index (honoring core.fileMode). Plumbing: it leaves the
      // index alone.
      read(["diff-files", "-z", "--", pathspec]),
    ]);
  if (
    working === null ||
    indexListing === null ||
    headListing === null ||
    refListing === null ||
    unstagedListing === null
  ) {
    return false;
  }
  const fieldsOf = (listing: string) =>
    listing
      .split("\0")
      .filter(Boolean)
      .map((record) => record.slice(0, record.indexOf("\t")).split(" "));
  const indexEntries = fieldsOf(indexListing);
  // An unmerged path has stages 1-3, and is never "nothing staged".
  if (indexEntries.some(([, , stage]) => stage !== "0")) return false;
  const indexed = indexEntries.length
    ? `${indexEntries[0][0]} ${indexEntries[0][1]}`
    : null;
  const treeEntry = (listing: string) => {
    const [fields] = fieldsOf(listing);
    return fields ? `${fields[0]} ${fields[2]}` : null;
  };
  const head = treeEntry(headListing);
  const committed = treeEntry(refListing);
  if (committed === null || committed.split(" ")[1] !== working.trim()) {
    return false;
  }
  const [unstaged] = unstagedListing.split("\0");
  if (unstaged) {
    const [indexMode, workingMode] = unstaged.slice(1).split(" ");
    if (indexMode !== workingMode) return false;
  }
  return indexed === head || indexed === committed;
}

/**
 * Moves the uncommitted changes to `files` (relative to the repository
 * root), staged, unstaged, or untracked, into a new `git stash` entry and
 * puts those files back the way HEAD has them. Other files are left alone.
 * The entry keeps what was there, so `git stash list` / `git stash pop`
 * bring it back.
 */
export async function stashPaths({
  checkoutPath,
  files,
  message,
}: {
  checkoutPath: string;
  files: readonly string[];
  message: string;
}): Promise<void> {
  if (files.length === 0) return;
  const root = (
    await runOrThrow(
      ["rev-parse", "--show-toplevel"],
      checkoutPath,
      "Failed to find the repository root",
    )
  ).trim();
  await withEmptyHooks(async (hooksArgs) => {
    await runOrThrow(
      await withGitAuthor([
        ...hooksArgs,
        "stash",
        "push",
        "--include-untracked",
        "--message",
        message,
        "--",
        ...files.map((file) => `:(literal)${file}`),
      ]),
      root,
      "Failed to stash files",
    );
  });
}

/**
 * Puts `files` (relative to the repository root) back the way HEAD has them
 * in a checkout: tracked files are restored in the index and working tree,
 * files HEAD does not have are deleted.
 */
export async function restorePathsToHead({
  checkoutPath,
  files,
}: {
  checkoutPath: string;
  files: readonly string[];
}): Promise<void> {
  if (files.length === 0) return;
  const root = (
    await runOrThrow(
      ["rev-parse", "--show-toplevel"],
      checkoutPath,
      "Failed to find the repository root",
    )
  ).trim();
  const pathspecs = files.map((file) => `:(literal)${file}`);
  const known = new Set(
    [
      ...(
        await runOrThrow(
          ["ls-files", "-z", "--", ...pathspecs],
          root,
          "Failed to list tracked files",
        )
      ).split("\0"),
      ...(
        await runOrThrow(
          ["ls-tree", "-z", "--name-only", "HEAD", "--", ...pathspecs],
          root,
          "Failed to list files at HEAD",
        )
      ).split("\0"),
    ].filter(Boolean),
  );
  const restored = files.filter((file) => known.has(file));
  if (restored.length > 0) {
    await runOrThrow(
      [
        "restore",
        "--source=HEAD",
        "--staged",
        "--worktree",
        "--",
        ...restored.map((file) => `:(literal)${file}`),
      ],
      root,
      "Failed to restore files",
    );
  }
  for (const file of files) {
    if (!known.has(file)) {
      await fsPromises.rm(path.join(root, file), { force: true });
    }
  }
}

/**
 * Files that differ between two commits, split into changed and deleted.
 * Paths are relative to `path`, and an app inside a larger repository sees
 * only its own files.
 */
export async function diffPathsByStatus({
  path: cwd,
  from,
  to,
}: {
  path: string;
  from: string;
  to: string;
}): Promise<{ changed: string[]; deleted: string[] }> {
  const stdout = await runOrThrow(
    [
      "diff",
      "--name-status",
      "--no-renames",
      "--relative",
      // `diff.ignoreSubmodules` or a `.gitmodules` `ignore` setting would
      // otherwise hide committed submodule updates.
      "--ignore-submodules=none",
      "-z",
      from,
      to,
      "--",
    ],
    cwd,
    "Failed to list changed files",
  );
  // `-z` output alternates status and path fields.
  const fields = stdout.split("\0");
  const changed: string[] = [];
  const deleted: string[] = [];
  for (let index = 0; index + 1 < fields.length; index += 2) {
    const [status, file] = [fields[index], fields[index + 1]];
    if (!status || !file) continue;
    (status.startsWith("D") ? deleted : changed).push(file);
  }
  return { changed, deleted };
}

/** Stages every change in the worktree, including deletions. */
export async function stageAllChanges(worktreePath: string): Promise<void> {
  await runOrThrow(
    ["-c", "core.fsmonitor=false", "add", "-A", "--", "."],
    worktreePath,
    "Failed to stage changes",
  );
}

/**
 * Stages exactly `files` (paths relative to `worktreePath`, deletions
 * included), never anything else that changed meanwhile.
 */
export async function stagePaths(
  worktreePath: string,
  files: readonly string[],
): Promise<void> {
  if (files.length === 0) return;
  await runOrThrow(
    [
      "--literal-pathspecs",
      "-c",
      "core.fsmonitor=false",
      "add",
      "-A",
      "--",
      ...files,
    ],
    worktreePath,
    "Failed to stage changes",
  );
}

/**
 * Reverts `commits` (newest first) as one new commit. A conflict or a failed
 * commit aborts the revert and leaves the worktree untouched (other
 * uncommitted edits included).
 */
export async function revertCommitsAsOne({
  worktreePath,
  commits,
  message,
}: {
  worktreePath: string;
  commits: readonly string[];
  message: string;
}): Promise<string | null> {
  if (commits.length === 0) return null;
  return withEmptyHooks(async (hooksArgs) => {
    const revert = await execGit(
      [...hooksArgs, "revert", "--no-commit", ...commits],
      worktreePath,
    );
    if (revert.exitCode !== 0) {
      await execGit(["revert", "--abort"], worktreePath);
      throw new DyadError(
        `These changes can't be undone automatically because later work changed the same lines: ${describeFailure(revert)}`,
        DyadErrorKind.Conflict,
      );
    }
    const staged = await execGit(["diff", "--cached", "--quiet"], worktreePath);
    if (staged.exitCode === 0) {
      await execGit(["revert", "--quit"], worktreePath);
      return null;
    }
    const args = await withGitAuthor([
      ...hooksArgs,
      "commit",
      "--no-verify",
      "-m",
      message,
    ]);
    const commit = await execGit(args, worktreePath);
    if (commit.exitCode !== 0) {
      // The inverse is applied but not committed: take it back out, so a
      // failed undo never leaves the reverted files in the worktree.
      const abort = await execGit(["revert", "--abort"], worktreePath);
      throw new DyadError(
        abort.exitCode === 0
          ? `Failed to commit the undo: ${describeFailure(commit)}`
          : `Failed to commit the undo, and its changes are still applied in the worktree: ${describeFailure(commit)}; ${describeFailure(abort)}`,
        DyadErrorKind.External,
      );
    }
    const head = await runOrThrow(
      ["rev-parse", "HEAD"],
      worktreePath,
      "Failed to read the undo commit",
    );
    return head.trim();
  });
}
