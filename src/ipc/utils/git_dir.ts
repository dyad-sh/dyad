import fs from "node:fs";
import path from "node:path";

/**
 * Resolve the directory that holds a checkout's own Git state (HEAD, index,
 * MERGE_HEAD, rebase state) without spawning Git.
 *
 * In a primary checkout `.git` is that directory. In a linked worktree `.git`
 * is a file containing `gitdir: <path>` that points at
 * `<common>/.git/worktrees/<name>`, which is where that worktree's merge and
 * rebase markers live. Joining marker names onto `<path>/.git` would silently
 * report "no merge in progress" for every linked worktree.
 */
export function resolveGitDirSync(repositoryPath: string): string {
  const dotGit = path.join(repositoryPath, ".git");
  try {
    if (fs.statSync(dotGit).isFile()) {
      const match = /^gitdir:\s*(.+?)\s*$/m.exec(
        fs.readFileSync(dotGit, "utf8"),
      );
      if (match) {
        return path.isAbsolute(match[1])
          ? match[1]
          : path.resolve(repositoryPath, match[1]);
      }
    }
  } catch {
    // Missing or unreadable `.git`: fall back to the conventional location so
    // callers keep their existing "no marker found" behavior.
  }
  return dotGit;
}

/**
 * Resolve the directory shared by every worktree of a repository (config,
 * refs, objects). For a linked worktree, its own Git directory records the
 * shared one in a `commondir` file relative to itself.
 */
export function resolveGitCommonDirSync(repositoryPath: string): string {
  const gitDir = resolveGitDirSync(repositoryPath);
  try {
    const commonDir = fs
      .readFileSync(path.join(gitDir, "commondir"), "utf8")
      .trim();
    if (commonDir) {
      return path.isAbsolute(commonDir)
        ? commonDir
        : path.resolve(gitDir, commonDir);
    }
  } catch {
    // A primary checkout has no `commondir`: its Git directory is shared.
  }
  return gitDir;
}

/**
 * Whether the repository's own `info/exclude` (shared by all of its
 * checkouts) already ignores `.dyad/`. Worktree isolation adds it there, so
 * Dyad's metadata stays out of Git without a tracked `.gitignore` edit.
 */
export function isDyadMetadataExcludedSync(repositoryPath: string): boolean {
  try {
    const excludePath = path.join(
      resolveGitCommonDirSync(repositoryPath),
      "info",
      "exclude",
    );
    return fs
      .readFileSync(excludePath, "utf8")
      .split(/\r?\n/)
      .some((line) => line.trim() === ".dyad/" || line.trim() === ".dyad");
  } catch {
    return false;
  }
}

/**
 * Whether a `.git` entry makes its folder a checkout, as in Git's own
 * discovery: a linked worktree's `.git` file always does, but a `.git`
 * directory only when it is a Git directory (it has a `HEAD`). Git skips an
 * empty or stray `.git` folder and keeps searching upward, so it must not hide
 * the real checkout here either.
 */
function isCheckoutDotGit(dotGit: string): boolean {
  try {
    return (
      !fs.statSync(dotGit).isDirectory() ||
      fs.existsSync(path.join(dotGit, "HEAD"))
    );
  } catch {
    return false;
  }
}

/**
 * The checkout containing `startPath`: the nearest folder, from `startPath`
 * up, with a `.git` entry (a Git directory, or a linked worktree's file). An
 * app can live in a subfolder of its repository, so `<appPath>/.git` need not
 * exist. Returns null outside any checkout.
 */
export function findCheckoutRootSync(startPath: string): string | null {
  let candidate = path.resolve(startPath);
  while (true) {
    if (isCheckoutDotGit(path.join(candidate, ".git"))) return candidate;
    const parent = path.dirname(candidate);
    if (parent === candidate) return null;
    candidate = parent;
  }
}
