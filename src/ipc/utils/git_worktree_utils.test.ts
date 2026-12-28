import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { execFile, execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";

vi.mock("electron-log", () => ({
  default: {
    scope: () => ({
      debug: vi.fn(),
      error: vi.fn(),
      info: vi.fn(),
      log: vi.fn(),
      warn: vi.fn(),
    }),
  },
}));

import {
  gitListBranches,
  inspectRepositoryHealth,
  isGitMergeInProgress,
  isGitMergeOrRebaseInProgress,
} from "./git_utils";
import {
  isDyadMetadataExcludedSync,
  resolveGitCommonDirSync,
  resolveGitDirSync,
} from "./git_dir";
import {
  addBranchWorktree,
  checkoutBranchWorktree,
  commitInProgressMerge,
  createSquashCommit,
  deleteMergedBranch,
  deleteIntegratedBranch,
  forceDeleteBranch,
  getCommitSubject,
  haveSameTree,
  recordMergedCommit,
  diffPathsByStatus,
  excludeDyadMetadata,
  fastForwardCheckedOutBranch,
  findFilesWithConflictMarkers,
  gitBranchExists,
  isAncestorCommit,
  isMergeInProgress,
  isWorktreeLinkBroken,
  listBranchesContaining,
  listCommitsNotIn,
  listGitWorktrees,
  listPathsChangedByOwnCommits,
  listUncommittedPaths,
  listUntouchedConflictsWithoutMarkers,
  mergeIntoWorkspace,
  removeLinkedWorktree,
  repairLinkedWorktrees,
  revertCommitsAsOne,
  stageAllChanges,
  stashPaths,
  restoreMissingTrackedFiles,
  resetFileLosesNothing,
} from "./git_worktree_utils";

const execFileAsync = promisify(execFile);
const IDENTITY = ["-c", "user.name=Test", "-c", "user.email=test@example.com"];

async function git(cwd: string, args: string[]): Promise<string> {
  const { stdout } = await execFileAsync("git", [...IDENTITY, ...args], {
    cwd,
  });
  return stdout.trim();
}

async function commitFile(
  cwd: string,
  file: string,
  content: string,
  message: string,
): Promise<string> {
  await fs.promises.mkdir(path.dirname(path.join(cwd, file)), {
    recursive: true,
  });
  await fs.promises.writeFile(path.join(cwd, file), content);
  await git(cwd, ["add", "-A"]);
  await git(cwd, ["commit", "-m", message]);
  return git(cwd, ["rev-parse", "HEAD"]);
}

describe("git worktree helpers", () => {
  let root: string;
  let repo: string;
  let worktree: string;

  beforeEach(async () => {
    // The native realpath, like the code under test: on Windows it expands
    // 8.3 short names (RUNNER~1) the way Git writes paths.
    root = await fs.promises.realpath(
      await fs.promises.mkdtemp(path.join(os.tmpdir(), "dyad-worktree-")),
    );
    // The runner's own Git configuration (a global `core.hooksPath`, commit
    // signing, templates) must neither break the fixture nor make the
    // hook-suppression tests pass without exercising the repository's hooks.
    const globalConfig = path.join(root, "gitconfig");
    await fs.promises.writeFile(globalConfig, "");
    vi.stubEnv("GIT_CONFIG_GLOBAL", globalConfig);
    vi.stubEnv("GIT_CONFIG_NOSYSTEM", "1");
    repo = path.join(root, "app");
    worktree = path.join(root, "workspaces", "chat-1");
    await fs.promises.mkdir(repo);
    await git(repo, ["init", "-b", "main"]);
    await commitFile(repo, "src/App.tsx", "line 1\nline 2\nline 3\n", "init");
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    await fs.promises.rm(root, {
      recursive: true,
      force: true,
      maxRetries: 3,
      retryDelay: 100,
    });
  });

  async function createWorkspace() {
    const base = await git(repo, ["rev-parse", "main"]);
    await addBranchWorktree({
      repositoryPath: repo,
      worktreePath: worktree,
      branch: "dyad/chat-1",
      startPoint: base,
    });
    return base;
  }

  it("only deletes an integrated tip once no checkout uses its branch", async () => {
    const expectedCommit = await createWorkspace();
    const branch = "dyad/chat-1";
    const input = { repositoryPath: repo, branch, expectedCommit };
    await deleteIntegratedBranch(input);
    expect(await git(repo, ["rev-parse", branch])).toBe(expectedCommit);
    await removeLinkedWorktree({
      repositoryPath: repo,
      worktreePath: worktree,
    });
    await deleteIntegratedBranch(input);
    expect(await gitBranchExists({ path: repo, branch })).toBe(false);
  });

  it("creates a branch worktree from committed state only", async () => {
    await fs.promises.writeFile(path.join(repo, "uncommitted.txt"), "draft");
    await createWorkspace();
    expect(fs.existsSync(path.join(worktree, "src/App.tsx"))).toBe(true);
    // Another checkout's uncommitted edits never follow into a new workspace.
    expect(fs.existsSync(path.join(worktree, "uncommitted.txt"))).toBe(false);
    expect(fs.statSync(path.join(worktree, ".git")).isFile()).toBe(true);
    expect(await git(worktree, ["branch", "--show-current"])).toBe(
      "dyad/chat-1",
    );
    const worktrees = await listGitWorktrees(repo);
    expect(worktrees.map((entry) => entry.branch)).toEqual([
      "main",
      "dyad/chat-1",
    ]);
    expect(await gitBranchExists({ path: repo, branch: "dyad/chat-1" })).toBe(
      true,
    );
  });

  it("resolves a linked worktree's own and shared Git directories", async () => {
    await createWorkspace();
    // Git for Windows writes forward slashes into the `.git` file.
    const gitDir = path.normalize(resolveGitDirSync(worktree));
    expect(gitDir).toContain(path.join(".git", "worktrees"));
    expect(fs.existsSync(path.join(gitDir, "HEAD"))).toBe(true);
    expect(path.normalize(resolveGitCommonDirSync(worktree))).toBe(
      path.join(repo, ".git"),
    );
    expect(resolveGitDirSync(repo)).toBe(path.join(repo, ".git"));
  });

  it("lists branch names without worktree markers", async () => {
    const base = await createWorkspace();
    // `git branch --list` prints "+ dyad/chat-1" for a branch checked out in
    // another worktree; callers must get the bare name.
    expect((await gitListBranches({ path: repo })).sort()).toEqual([
      "dyad/chat-1",
      "main",
    ]);
    // A tag with a branch's name makes `refname:short` print
    // "heads/<name>", and a detached HEAD adds a "(HEAD detached at …)"
    // entry to `git branch --list`.
    await git(repo, ["tag", "dyad/chat-1"]);
    await git(repo, ["checkout", "--detach"]);
    expect((await gitListBranches({ path: repo })).sort()).toEqual([
      "dyad/chat-1",
      "main",
    ]);
    expect(
      (await listBranchesContaining({ path: repo, commit: base })).sort(),
    ).toEqual(["dyad/chat-1", "main"]);
  });

  it("reports nothing to do, fast-forwards, or merges without rewriting history", async () => {
    await createWorkspace();
    expect(
      await mergeIntoWorkspace({
        worktreePath: worktree,
        ref: "main",
        message: "sync",
        allowFastForward: true,
      }),
    ).toEqual({ kind: "up-to-date" });

    const ahead = await commitFile(repo, "README.md", "hello\n", "docs");
    expect(
      await mergeIntoWorkspace({
        worktreePath: worktree,
        ref: "main",
        message: "sync",
        allowFastForward: true,
      }),
    ).toEqual({ kind: "fast-forward" });
    expect(await git(worktree, ["rev-parse", "HEAD"])).toBe(ahead);

    const ours = await commitFile(worktree, "src/feature.ts", "x\n", "feature");
    const theirs = await commitFile(repo, "src/other.ts", "y\n", "other");
    const merged = await mergeIntoWorkspace({
      worktreePath: worktree,
      ref: "main",
      message: "Combine main",
      allowFastForward: false,
    });
    expect(merged.kind).toBe("merged");
    // Both histories are preserved: the merge contains each side's commit.
    expect(
      await isAncestorCommit({
        path: worktree,
        ancestor: ours,
        descendant: "HEAD",
      }),
    ).toBe(true);
    expect(
      await isAncestorCommit({
        path: worktree,
        ancestor: theirs,
        descendant: "HEAD",
      }),
    ).toBe(true);
    expect(
      await listCommitsNotIn({ path: worktree, from: "HEAD", exclude: "main" }),
    ).toHaveLength(2);
  });

  it("finds conflicts without markers that were left as Git wrote them", async () => {
    // Explicit index stages, as a merge would leave them (a merge can leave
    // stage-0 entries on Windows): the chat changed a file the target
    // deleted, both changed a binary file, and both changed a text file.
    const blob = async (name: string, content: string) => {
      const file = path.join(root, `blob-${name}`);
      await fs.promises.writeFile(file, content);
      return git(repo, ["hash-object", "-w", "--no-filters", file]);
    };
    const [deletedBase, deletedChat] = [
      await blob("deleted-base", "v1\n"),
      await blob("deleted-chat", "chat\n"),
    ];
    const [logoBase, logoChat, logoTarget] = [
      await blob("logo-base", "\0base\n"),
      await blob("logo-chat", "\0chat\n"),
      await blob("logo-target", "\0target\n"),
    ];
    const [textBase, textChat, textTarget] = [
      await blob("text-base", "base\n"),
      await blob("text-chat", "chat\n"),
      await blob("text-target", "target\n"),
    ];
    execFileSync("git", ["update-index", "--index-info"], {
      cwd: repo,
      input: [
        `0 ${"0".repeat(40)}\tsrc/App.tsx`,
        `100644 ${deletedBase} 1\tsrc/deleted.ts`,
        `100644 ${deletedChat} 2\tsrc/deleted.ts`,
        `100644 ${logoBase} 1\tlogo.bin`,
        `100644 ${logoChat} 2\tlogo.bin`,
        `100644 ${logoTarget} 3\tlogo.bin`,
        `100644 ${textBase} 1\tsrc/App.tsx`,
        `100644 ${textChat} 2\tsrc/App.tsx`,
        `100644 ${textTarget} 3\tsrc/App.tsx`,
        "",
      ].join("\n"),
    });
    // What Git writes: the surviving and our binary side as they are, and
    // the text conflict marked up.
    await fs.promises.mkdir(path.join(repo, "src"), { recursive: true });
    await fs.promises.writeFile(path.join(repo, "src/deleted.ts"), "chat\n");
    await fs.promises.writeFile(path.join(repo, "logo.bin"), "\0chat\n");
    await fs.promises.writeFile(
      path.join(repo, "src/App.tsx"),
      "<<<<<<< ours\nchat\n=======\ntarget\n>>>>>>> theirs\n",
    );

    // The text conflict has markers, so only the other two are listed.
    expect((await listUntouchedConflictsWithoutMarkers(repo)).sort()).toEqual([
      "logo.bin",
      "src/deleted.ts",
    ]);
    // Keeping our side of the text conflict exactly is a resolution.
    await fs.promises.writeFile(path.join(repo, "src/App.tsx"), "chat\n");
    expect((await listUntouchedConflictsWithoutMarkers(repo)).sort()).toEqual([
      "logo.bin",
      "src/deleted.ts",
    ]);
    // Staging keeps a file as it is; deleting it resolves it too.
    await git(repo, ["add", "logo.bin"]);
    await fs.promises.rm(path.join(repo, "src/deleted.ts"));
    expect(await listUntouchedConflictsWithoutMarkers(repo)).toEqual([]);
  });

  it("lists submodule conflicts until they are staged or deleted", async () => {
    // A submodule's commits live in its own repository, never in this one.
    const [base, chat, target] = ["1", "2", "3"].map((digit) =>
      digit.repeat(40),
    );
    execFileSync("git", ["update-index", "--index-info"], {
      cwd: repo,
      input: [
        // Both sides moved it, and the target deleted one the chat moved.
        `160000 ${base} 1\tvendor/both`,
        `160000 ${chat} 2\tvendor/both`,
        `160000 ${target} 3\tvendor/both`,
        `160000 ${base} 1\tvendor/kept`,
        `160000 ${chat} 2\tvendor/kept`,
        "",
      ].join("\n"),
    });
    // Git leaves each submodule's folder in place.
    await fs.promises.mkdir(path.join(repo, "vendor/both"), {
      recursive: true,
    });
    await fs.promises.mkdir(path.join(repo, "vendor/kept"));
    expect((await listUntouchedConflictsWithoutMarkers(repo)).sort()).toEqual([
      "vendor/both",
      "vendor/kept",
    ]);
    await git(repo, [
      "update-index",
      "--cacheinfo",
      `160000,${chat},vendor/both`,
    ]);
    await fs.promises.rm(path.join(repo, "vendor/kept"), { recursive: true });
    expect(await listUntouchedConflictsWithoutMarkers(repo)).toEqual([]);
  });

  it.skipIf(process.platform === "win32")(
    "lists a link conflict until the link changes",
    async () => {
      const linkBlob = async (name: string, target: string) => {
        const file = path.join(root, `link-${name}`);
        await fs.promises.writeFile(file, target);
        return git(repo, ["hash-object", "-w", "--no-filters", file]);
      };
      // The target deleted a link the chat pointed elsewhere.
      execFileSync("git", ["update-index", "--index-info"], {
        cwd: repo,
        input: [
          `120000 ${await linkBlob("base", "a.txt")} 1\tsrc/current`,
          `120000 ${await linkBlob("chat", "b.txt")} 2\tsrc/current`,
          "",
        ].join("\n"),
      });
      const link = path.join(repo, "src/current");
      await fs.promises.symlink("b.txt", link);
      expect(await listUntouchedConflictsWithoutMarkers(repo)).toEqual([
        "src/current",
      ]);
      await fs.promises.rm(link);
      await fs.promises.symlink("c.txt", link);
      expect(await listUntouchedConflictsWithoutMarkers(repo)).toEqual([]);
    },
  );

  it("leaves a conflicted merge in progress that linked-worktree checks can see", async () => {
    await createWorkspace();
    await commitFile(worktree, "src/App.tsx", "line 1\nOURS\nline 3\n", "ours");
    await commitFile(repo, "src/App.tsx", "line 1\nTHEIRS\nline 3\n", "theirs");
    const result = await mergeIntoWorkspace({
      worktreePath: worktree,
      ref: "main",
      message: "Combine main",
      allowFastForward: false,
    });
    expect(result).toEqual({
      kind: "conflicts",
      conflictedFiles: ["src/App.tsx"],
    });
    expect(isMergeInProgress(worktree)).toBe(true);
    // Also from an app folder inside the checkout.
    expect(isMergeInProgress(path.join(worktree, "src"))).toBe(true);
    // These previously looked for `<worktree>/.git/MERGE_HEAD`, which never
    // exists in a linked worktree.
    expect(isGitMergeInProgress({ path: worktree })).toBe(true);
    expect(isGitMergeOrRebaseInProgress({ path: worktree })).toBe(true);
    // An app in a subfolder of its checkout has no `.git` of its own.
    expect(isGitMergeInProgress({ path: path.join(worktree, "src") })).toBe(
      true,
    );
    expect(
      isGitMergeOrRebaseInProgress({ path: path.join(worktree, "src") }),
    ).toBe(true);
    expect(isGitMergeInProgress({ path: repo })).toBe(false);
    expect(isGitMergeInProgress({ path: path.join(repo, "src") })).toBe(false);
    expect(
      (await inspectRepositoryHealth({ path: worktree })).operationInProgress,
    ).toBe("merge");

    expect(
      await findFilesWithConflictMarkers(worktree, ["src/App.tsx"]),
    ).toEqual(["src/App.tsx"]);
    await fs.promises.writeFile(
      path.join(worktree, "src/App.tsx"),
      "line 1\nOURS and THEIRS\nline 3\n",
    );
    expect(
      await findFilesWithConflictMarkers(worktree, ["src/App.tsx"]),
    ).toEqual([]);
    // A Markdown heading underline is content, not a leftover separator.
    await fs.promises.writeFile(
      path.join(worktree, "README.md"),
      "Welcome\n=======\n\nText.\n",
    );
    expect(await findFilesWithConflictMarkers(worktree, ["README.md"])).toEqual(
      [],
    );
    await fs.promises.rm(path.join(worktree, "README.md"));
    // A file the resolution deleted has no markers left to find.
    expect(await findFilesWithConflictMarkers(worktree, ["README.md"])).toEqual(
      [],
    );
    await stageAllChanges(worktree);
    const mergeCommit = await commitInProgressMerge(worktree);
    expect(isMergeInProgress(worktree)).toBe(false);
    expect(await git(worktree, ["rev-parse", "HEAD"])).toBe(mergeCommit);
    expect(
      (await git(worktree, ["log", "-1", "--format=%P"])).split(" "),
    ).toHaveLength(2);
  });

  it("finds conflict markers in files too large to read whole", async () => {
    // Over the whole-file limit, with the marker straddling a 1 MiB chunk.
    const filler = "x".repeat(1024 * 1024 - 3) + "\n";
    const big = path.join(repo, "big.txt");
    await fs.promises.writeFile(
      big,
      filler.repeat(2) + "<<<<<<< HEAD\nours\n=======\n" + filler,
    );
    const clean = path.join(repo, "clean.txt");
    await fs.promises.writeFile(clean, filler.repeat(3) + "=======\n");
    const binary = path.join(repo, "binary.bin");
    await fs.promises.writeFile(
      binary,
      Buffer.concat([Buffer.from([0]), Buffer.from(filler.repeat(3))]),
    );
    await fs.promises.appendFile(binary, "<<<<<<< HEAD\n");

    expect(
      await findFilesWithConflictMarkers(repo, [
        "big.txt",
        "clean.txt",
        "binary.bin",
      ]),
    ).toEqual(["big.txt"]);
  });

  it("scans a large file with no newlines without carrying it whole", async () => {
    // Only a line's start can make it a marker line, so a long line split
    // across chunks is still read correctly.
    const longLine = "x".repeat(3 * 1024 * 1024);
    await fs.promises.writeFile(
      path.join(repo, "one-line.txt"),
      `<<<<<<<${longLine}\n`,
    );
    await fs.promises.writeFile(
      path.join(repo, "marker-after.txt"),
      `${longLine}\n<<<<<<< HEAD`,
    );
    await fs.promises.writeFile(
      path.join(repo, "marker-first.txt"),
      `<<<<<<< ${longLine}`,
    );

    expect(
      await findFilesWithConflictMarkers(repo, [
        "one-line.txt",
        "marker-after.txt",
        "marker-first.txt",
      ]),
    ).toEqual(["marker-after.txt", "marker-first.txt"]);
  });

  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "fails instead of passing a conflicted file it cannot read",
    async () => {
      const unreadable = path.join(repo, "src/App.tsx");
      await fs.promises.writeFile(unreadable, "<<<<<<< HEAD\nours\n");
      await fs.promises.chmod(unreadable, 0o000);
      try {
        await expect(
          findFilesWithConflictMarkers(repo, ["src/App.tsx"]),
        ).rejects.toMatchObject({ code: "EACCES" });
      } finally {
        await fs.promises.chmod(unreadable, 0o644);
      }
    },
  );

  it("fast-forwards the target only to a result that contains it", async () => {
    await createWorkspace();
    const work = await commitFile(worktree, "src/feature.ts", "x\n", "feature");
    await fastForwardCheckedOutBranch({ worktreePath: repo, ref: work });
    expect(await git(repo, ["rev-parse", "main"])).toBe(work);
    expect(fs.existsSync(path.join(repo, "src/feature.ts"))).toBe(true);

    await commitFile(repo, "src/main-only.ts", "z\n", "main moved");
    const diverged = await commitFile(worktree, "src/more.ts", "m\n", "more");
    await expect(
      fastForwardCheckedOutBranch({ worktreePath: repo, ref: diverged }),
    ).rejects.toThrow();
  });

  it("lands a worktree as one squash and records it so later merges start from it", async () => {
    const base = await createWorkspace();
    await commitFile(
      worktree,
      "src/App.tsx",
      "line 1\nchanged once\nline 3\n",
      "first",
    );
    await commitFile(worktree, "src/extra.ts", "e\n", "second");
    const head = await git(worktree, ["rev-parse", "HEAD"]);

    const squash = await createSquashCommit({
      path: repo,
      source: head,
      parent: base,
      message: "Add extra\n\nDyad-Chat: 1",
    });
    expect(await git(repo, ["rev-parse", `${squash}^`])).toBe(base);
    expect(await haveSameTree({ path: repo, a: squash, b: head })).toBe(true);
    expect(await getCommitSubject({ path: repo, ref: squash })).toBe(
      "Add extra",
    );
    // Creating it moves no branch or checkout.
    expect(await git(repo, ["rev-parse", "main"])).toBe(base);
    await fastForwardCheckedOutBranch({ worktreePath: repo, ref: squash });
    expect(fs.readFileSync(path.join(repo, "src/App.tsx"), "utf8")).toContain(
      "changed once",
    );

    const recorded = await recordMergedCommit({
      worktreePath: worktree,
      commit: squash,
      message: "Record squash",
    });
    expect(await haveSameTree({ path: worktree, a: recorded, b: head })).toBe(
      true,
    );
    expect(
      await isAncestorCommit({
        path: worktree,
        ancestor: squash,
        descendant: recorded,
      }),
    ).toBe(true);
    expect(
      await recordMergedCommit({
        worktreePath: worktree,
        commit: squash,
        message: "Record squash",
      }),
    ).toBe(recorded);

    // Changing the same line again does not conflict with the earlier squash.
    await commitFile(
      worktree,
      "src/App.tsx",
      "line 1\nchanged twice\nline 3\n",
      "third",
    );
    await commitFile(repo, "src/other.ts", "o\n", "other chat");
    expect(
      (
        await mergeIntoWorkspace({
          worktreePath: worktree,
          ref: "main",
          message: "Combine main",
          allowFastForward: false,
        })
      ).kind,
    ).toBe("merged");
    expect(
      fs.readFileSync(path.join(worktree, "src/App.tsx"), "utf8"),
    ).toContain("changed twice");

    // Git never sees a squashed branch as merged, and this one has work
    // ("changed twice") that is not on main.
    await removeLinkedWorktree({
      repositoryPath: repo,
      worktreePath: worktree,
    });
    expect(
      await deleteMergedBranch({ repositoryPath: repo, branch: "dyad/chat-1" }),
    ).toBe(false);
    expect(
      await forceDeleteBranch({ repositoryPath: repo, branch: "dyad/chat-1" }),
    ).toBe(true);
    expect(await gitBranchExists({ path: repo, branch: "dyad/chat-1" })).toBe(
      false,
    );
  });

  it("lists uncommitted paths and tells when the repository ignores .dyad", async () => {
    await createWorkspace();
    await fs.promises.writeFile(
      path.join(worktree, "src/App.tsx"),
      "changed\n",
    );
    await fs.promises.writeFile(path.join(worktree, "new.txt"), "new\n");
    expect((await listUncommittedPaths(worktree)).sort()).toEqual([
      "new.txt",
      "src/App.tsx",
    ]);

    expect(isDyadMetadataExcludedSync(repo)).toBe(false);
    await excludeDyadMetadata(worktree);
    // Shared by the app's own checkout and every worktree.
    expect(isDyadMetadataExcludedSync(repo)).toBe(true);
    expect(isDyadMetadataExcludedSync(worktree)).toBe(true);
  });

  it("reads uncommitted paths without writing the index or running fsmonitor", async () => {
    await createWorkspace();
    // Stale stat data makes a plain `git status` save a refreshed index,
    // which takes index.lock while a turn may be staging in this worktree.
    const tracked = path.join(worktree, "src/App.tsx");
    const past = new Date("2020-01-01T00:00:00Z");
    await fs.promises.utimes(tracked, past, past);
    const indexPath = path.join(resolveGitDirSync(worktree), "index");
    const indexBefore = await fs.promises.readFile(indexPath);
    if (process.platform !== "win32") {
      const marker = path.join(root, "fsmonitor-ran");
      const hook = path.join(root, "fsmonitor.sh");
      await fs.promises.writeFile(
        hook,
        `#!/bin/sh\ntouch "${marker}"\nexit 1\n`,
        { mode: 0o755 },
      );
      await git(repo, ["config", "core.fsmonitor", hook]);
      expect(await listUncommittedPaths(worktree)).toEqual([]);
      expect(fs.existsSync(marker)).toBe(false);
    } else {
      expect(await listUncommittedPaths(worktree)).toEqual([]);
    }
    expect((await fs.promises.readFile(indexPath)).equals(indexBefore)).toBe(
      true,
    );
  });

  it("restores a branch's worktree without running the repository's hooks", async () => {
    await git(repo, ["branch", "dyad/chat-1"]);
    const marker = path.join(root, "hook-ran");
    const hook = path.join(repo, ".git", "hooks", "post-checkout");
    await fs.promises.mkdir(path.dirname(hook), { recursive: true });
    await fs.promises.writeFile(
      hook,
      `#!/bin/sh\necho ran > "${marker.split(path.sep).join("/")}"\n`,
    );
    await fs.promises.chmod(hook, 0o755);

    await checkoutBranchWorktree({
      repositoryPath: repo,
      worktreePath: worktree,
      branch: "dyad/chat-1",
    });
    expect(await git(worktree, ["branch", "--show-current"])).toBe(
      "dyad/chat-1",
    );
    expect(fs.existsSync(path.join(worktree, "src/App.tsx"))).toBe(true);
    expect(fs.existsSync(marker)).toBe(false);

    // The fixture does run the hook for an ordinary checkout, so the check
    // above proves the suppression rather than a missing hook.
    await git(repo, ["branch", "control"]);
    await git(repo, ["worktree", "add", path.join(root, "control"), "control"]);
    expect(fs.existsSync(marker)).toBe(true);
  });

  it("undoes a chat's own commits without touching other work", async () => {
    await createWorkspace();
    const own = await commitFile(worktree, "src/feature.ts", "x\n", "feature");
    // Other work integrated into the workspace after the chat's commit.
    await commitFile(repo, "src/other.ts", "y\n", "other");
    await mergeIntoWorkspace({
      worktreePath: worktree,
      ref: "main",
      message: "Combine main",
      allowFastForward: false,
    });
    const undo = await revertCommitsAsOne({
      worktreePath: worktree,
      commits: [own],
      message: "Undo feature",
    });
    expect(undo).toMatch(/^[0-9a-f]{40,64}$/);
    expect(fs.existsSync(path.join(worktree, "src/feature.ts"))).toBe(false);
    expect(fs.existsSync(path.join(worktree, "src/other.ts"))).toBe(true);
  });

  it("puts the files back when the undo commit fails", async () => {
    await createWorkspace();
    const own = await commitFile(worktree, "src/feature.ts", "x\n", "feature");
    await commitFile(worktree, "src/kept.ts", "kept\n", "kept");
    await fs.promises.writeFile(path.join(worktree, "src/kept.ts"), "edit\n");
    const head = await git(worktree, ["rev-parse", "HEAD"]);

    // Git refuses an empty commit message after the revert is applied.
    await expect(
      revertCommitsAsOne({
        worktreePath: worktree,
        commits: [own],
        message: "",
      }),
    ).rejects.toThrow(/Failed to commit the undo:/);
    expect(await git(worktree, ["rev-parse", "HEAD"])).toBe(head);
    expect(fs.existsSync(path.join(worktree, "src/feature.ts"))).toBe(true);
    // An unrelated uncommitted edit survives the abort.
    expect(fs.readFileSync(path.join(worktree, "src/kept.ts"), "utf8")).toBe(
      "edit\n",
    );
    expect(
      await git(worktree, ["status", "--porcelain", "--untracked-files=no"]),
    ).toBe("M src/kept.ts");
  });

  it("writes back tracked files a failed removal deleted, keeping edits", async () => {
    await commitFile(repo, "README.md", "hello\n", "docs");
    await createWorkspace();
    await fs.promises.writeFile(path.join(worktree, "src/App.tsx"), "edited\n");
    await fs.promises.rm(path.join(worktree, "README.md"));

    expect(await restoreMissingTrackedFiles(worktree)).toBe(true);
    expect(fs.existsSync(path.join(worktree, "README.md"))).toBe(true);
    expect(fs.readFileSync(path.join(worktree, "src/App.tsx"), "utf8")).toBe(
      "edited\n",
    );
  });

  it("deletes a branch whose work was squashed into the checked-out branch", async () => {
    await createWorkspace();
    const base = await git(repo, ["rev-parse", "main"]);
    const head = await commitFile(worktree, "src/feature.ts", "x\n", "feature");
    const squash = await createSquashCommit({
      path: repo,
      source: head,
      parent: base,
      message: "Add feature",
    });
    await fastForwardCheckedOutBranch({ worktreePath: repo, ref: squash });
    await recordMergedCommit({
      worktreePath: worktree,
      commit: squash,
      message: "Record squash",
    });
    await removeLinkedWorktree({
      repositoryPath: repo,
      worktreePath: worktree,
    });

    expect(
      await deleteMergedBranch({ repositoryPath: repo, branch: "dyad/chat-1" }),
    ).toBe(true);
    expect(await gitBranchExists({ path: repo, branch: "dyad/chat-1" })).toBe(
      false,
    );
  });

  it("removes a workspace and only deletes a fully merged branch", async () => {
    await createWorkspace();
    const work = await commitFile(worktree, "src/feature.ts", "x\n", "feature");
    expect(
      await deleteMergedBranch({ repositoryPath: repo, branch: "dyad/chat-1" }),
    ).toBe(false);
    await removeLinkedWorktree({
      repositoryPath: repo,
      worktreePath: worktree,
    });
    expect(fs.existsSync(worktree)).toBe(false);
    // Unmerged commits stay reachable on the branch.
    expect(await git(repo, ["rev-parse", "dyad/chat-1"])).toBe(work);
    await fastForwardCheckedOutBranch({ worktreePath: repo, ref: work });
    expect(
      await deleteMergedBranch({ repositoryPath: repo, branch: "dyad/chat-1" }),
    ).toBe(true);
  });
  it("reconnects a workspace after the app's folder is copied elsewhere", async () => {
    await createWorkspace();
    // Renaming or relocating an app copies its folder and deletes the old one.
    const moved = path.join(root, "moved-app");
    await fs.promises.cp(repo, moved, { recursive: true });
    await fs.promises.rm(repo, { recursive: true, force: true });
    expect(isWorktreeLinkBroken(worktree)).toBe(true);
    expect(isWorktreeLinkBroken(moved)).toBe(false);

    await repairLinkedWorktrees({
      repositoryPath: moved,
      worktreePaths: [worktree],
    });
    expect(isWorktreeLinkBroken(worktree)).toBe(false);
    expect(await git(worktree, ["branch", "--show-current"])).toBe(
      "dyad/chat-1",
    );
    // Git for Windows prints forward-slash paths.
    expect(path.normalize(resolveGitCommonDirSync(worktree))).toBe(
      path.join(moved, ".git"),
    );
    expect(
      (await listGitWorktrees(moved)).map((entry) =>
        path.normalize(entry.path),
      ),
    ).toEqual([moved, worktree]);
  });

  it("lists each own commit's files, skipping merges that brought other work in", async () => {
    const base = await createWorkspace();
    await commitFile(worktree, "supabase/functions/a/index.ts", "1\n", "turn");
    // An Undo: the endpoints match again, but the change was made.
    await git(worktree, ["revert", "--no-edit", "HEAD"]);
    await commitFile(repo, "from-main.txt", "x\n", "another chat landed");
    await git(worktree, ["merge", "--no-edit", "main"]);
    await commitFile(
      worktree,
      "web/supabase/functions/c/index.ts",
      "c\n",
      "web",
    );

    expect(
      (
        await listPathsChangedByOwnCommits({
          path: worktree,
          from: base,
          to: "HEAD",
        })
      ).sort(),
    ).toEqual([
      "supabase/functions/a/index.ts",
      "web/supabase/functions/c/index.ts",
    ]);
    // Relative to an app in a subfolder, and only its own files.
    expect(
      await listPathsChangedByOwnCommits({
        path: path.join(worktree, "web"),
        from: base,
        to: "HEAD",
      }),
    ).toEqual(["supabase/functions/c/index.ts"]);
  });

  it("deletes a worktree folder by hand only once Git has unregistered it", async () => {
    await createWorkspace();
    await git(repo, ["worktree", "lock", worktree]);
    // Git refuses a locked worktree on purpose; its folder stays.
    await expect(
      removeLinkedWorktree({ repositoryPath: repo, worktreePath: worktree }),
    ).rejects.toThrow(/Could not remove the worktree/);
    expect(fs.existsSync(path.join(worktree, "src/App.tsx"))).toBe(true);
    await git(repo, ["worktree", "unlock", worktree]);

    // A folder Git no longer knows (its registration was pruned) is
    // removed by hand.
    const gitDir = resolveGitDirSync(worktree);
    await fs.promises.rm(gitDir, { recursive: true, force: true });
    await removeLinkedWorktree({
      repositoryPath: repo,
      worktreePath: worktree,
    });
    expect(fs.existsSync(worktree)).toBe(false);

    // A repository of its own at that path is never deleted.
    const standalone = path.join(root, "standalone");
    await fs.promises.mkdir(standalone);
    await git(standalone, ["init", "-b", "main"]);
    await expect(
      removeLinkedWorktree({ repositoryPath: repo, worktreePath: standalone }),
    ).rejects.toThrow(/Could not remove the worktree/);
    expect(fs.existsSync(path.join(standalone, ".git"))).toBe(true);
  });

  it("deletes a workspace's install without following its links", async () => {
    // Git for Windows deletes through a junction, erasing an npm `file:` or
    // pnpm `link:` dependency's real files (rules/windows-spawn.md), and
    // fails on pnpm's links between packages once their targets are gone.
    await createWorkspace();
    const outside = path.join(root, "users-local-package");
    await fs.promises.mkdir(outside);
    await fs.promises.writeFile(path.join(outside, "precious.txt"), "keep me");
    const pnpmRoot = path.join(worktree, "node_modules", ".pnpm");
    const target = path.join(pnpmRoot, "a@1", "node_modules", "a");
    const dependent = path.join(pnpmRoot, "b@1", "node_modules");
    await fs.promises.mkdir(target, { recursive: true });
    await fs.promises.mkdir(dependent, { recursive: true });
    await fs.promises.writeFile(path.join(target, "index.js"), "a\n");
    await fs.promises.symlink(target, path.join(dependent, "a"), "junction");
    await fs.promises.symlink(
      outside,
      path.join(worktree, "node_modules", "local-dep"),
      "junction",
    );

    await removeLinkedWorktree({
      repositoryPath: repo,
      worktreePath: worktree,
    });

    expect(fs.existsSync(worktree)).toBe(false);
    expect(fs.readFileSync(path.join(outside, "precious.txt"), "utf8")).toBe(
      "keep me",
    );
    expect(
      (await listGitWorktrees(repo)).map((entry) => path.normalize(entry.path)),
    ).toEqual([repo]);
    // Nothing still has the branch checked out.
    expect(
      await forceDeleteBranch({ repositoryPath: repo, branch: "dyad/chat-1" }),
    ).toBe(true);
  });

  it("withdraws only its own registration, never the user's stale ones", async () => {
    // Pruning is repository-wide: a worktree on a drive that is unplugged
    // right now looks stale too, and is not Dyad's to forget.
    const usersWorktree = path.join(root, "external-drive-worktree");
    await git(repo, ["worktree", "add", "--detach", usersWorktree, "HEAD"]);
    await fs.promises.rm(usersWorktree, { recursive: true, force: true });
    await createWorkspace();
    // Git already dropped this workspace's registration (a removal it could
    // not finish), which is when the folder used to be deleted, then pruned.
    await fs.promises.rm(resolveGitDirSync(worktree), {
      recursive: true,
      force: true,
    });

    await removeLinkedWorktree({
      repositoryPath: repo,
      worktreePath: worktree,
    });

    expect(fs.existsSync(worktree)).toBe(false);
    expect(
      (await listGitWorktrees(repo)).map((entry) => path.normalize(entry.path)),
    ).toEqual([repo, usersWorktree]);
  });

  it("keeps a worktree whose .git cannot be inspected", async () => {
    await createWorkspace();
    const dotGit = path.join(worktree, ".git");
    const lstatSync = fs.lstatSync;
    // Only a definite "not there" means Git dropped the registration.
    const spy = vi.spyOn(fs, "lstatSync").mockImplementation(((
      target: fs.PathLike,
      ...rest: unknown[]
    ) => {
      if (String(target) === dotGit) {
        throw Object.assign(new Error("permission denied"), {
          code: "EACCES",
        });
      }
      return (lstatSync as (...args: unknown[]) => fs.Stats)(target, ...rest);
    }) as typeof fs.lstatSync);
    try {
      await expect(
        removeLinkedWorktree({ repositoryPath: repo, worktreePath: worktree }),
      ).rejects.toThrow(/Could not remove the worktree/);
    } finally {
      spy.mockRestore();
    }
    expect(fs.existsSync(path.join(worktree, "src/App.tsx"))).toBe(true);
    expect(
      (await listGitWorktrees(repo)).map((entry) => path.normalize(entry.path)),
    ).toEqual([repo, worktree]);
  });

  it("sets aside uncommitted changes to named files in the stash", async () => {
    await commitFile(repo, "package-lock.json", "v1\n", "lockfile");
    const next = await commitFile(repo, "package-lock.json", "v2\n", "bump");
    await git(repo, ["reset", "--hard", "HEAD~1"]);
    await fs.promises.writeFile(path.join(repo, "package-lock.json"), "v2\n");
    // The working file already has the content `next` brings.
    expect(
      await resetFileLosesNothing({
        checkoutPath: repo,
        file: "package-lock.json",
        ref: next,
      }),
    ).toBe(true);
    // Staging that same content loses nothing either; staging another
    // version would, though the working file still matches.
    await git(repo, ["add", "package-lock.json"]);
    expect(
      await resetFileLosesNothing({
        checkoutPath: repo,
        file: "package-lock.json",
        ref: next,
      }),
    ).toBe(true);
    await fs.promises.writeFile(
      path.join(repo, "package-lock.json"),
      "staged\n",
    );
    await git(repo, ["add", "package-lock.json"]);
    await fs.promises.writeFile(path.join(repo, "package-lock.json"), "v2\n");
    expect(
      await resetFileLosesNothing({
        checkoutPath: repo,
        file: "package-lock.json",
        ref: next,
      }),
    ).toBe(false);
    await git(repo, ["reset", "-q", "--", "package-lock.json"]);

    await fs.promises.writeFile(
      path.join(repo, "package-lock.json"),
      "user edit\n",
    );
    await fs.promises.writeFile(path.join(repo, "src/App.tsx"), "other edit\n");
    expect(
      await resetFileLosesNothing({
        checkoutPath: repo,
        file: "package-lock.json",
        ref: next,
      }),
    ).toBe(false);
    await stashPaths({
      checkoutPath: repo,
      files: ["package-lock.json"],
      message: "Dyad: set aside",
    });
    expect(
      await fs.promises.readFile(path.join(repo, "package-lock.json"), "utf8"),
    ).toBe("v1\n");
    // Only the named file moved; the edit is kept in the stash.
    expect(await git(repo, ["status", "--porcelain"])).toBe("M src/App.tsx");
    expect(await git(repo, ["stash", "list"])).toContain("Dyad: set aside");
    expect(await git(repo, ["show", "stash@{0}:package-lock.json"])).toBe(
      "user edit",
    );
  });

  it("never resets a file whose mode change or conflict would be lost", async () => {
    await commitFile(repo, "package-lock.json", "v1\n", "lockfile");
    await fs.promises.writeFile(path.join(repo, "yarn.lock"), "y\n");
    const next = await commitFile(repo, "package-lock.json", "v2\n", "bump");
    await git(repo, ["reset", "--hard", "HEAD~1"]);
    // Both already have the content `next` brings; HEAD has no yarn.lock.
    await fs.promises.writeFile(path.join(repo, "package-lock.json"), "v2\n");
    await fs.promises.writeFile(path.join(repo, "yarn.lock"), "y\n");
    const losesNothing = (file: string) =>
      resetFileLosesNothing({ checkoutPath: repo, file, ref: next });
    expect(await losesNothing("package-lock.json")).toBe(true);
    expect(await losesNothing("yarn.lock")).toBe(true);

    // A staged mode change keeps HEAD's blob, and the reset would drop it.
    const headBlob = await git(repo, ["rev-parse", "HEAD:package-lock.json"]);
    await git(repo, [
      "update-index",
      "--cacheinfo",
      `100755,${headBlob},package-lock.json`,
    ]);
    expect(await losesNothing("package-lock.json")).toBe(false);
    await git(repo, ["reset", "-q", "--", "package-lock.json"]);
    expect(await losesNothing("package-lock.json")).toBe(true);
    if (process.platform !== "win32") {
      // So would one made in the working tree only (core.fileMode is on).
      await fs.promises.chmod(path.join(repo, "package-lock.json"), 0o755);
      expect(await losesNothing("package-lock.json")).toBe(false);
    }

    // A conflict over a file HEAD lacks has no stage 0 and no HEAD entry,
    // yet the reset would end it.
    const oursFile = path.join(root, "yarn-ours");
    await fs.promises.writeFile(oursFile, "ours\n");
    const ours = await git(repo, [
      "hash-object",
      "-w",
      "--no-filters",
      oursFile,
    ]);
    const theirs = await git(repo, ["rev-parse", `${next}:yarn.lock`]);
    execFileSync("git", ["update-index", "--index-info"], {
      cwd: repo,
      input: `100644 ${ours} 2\tyarn.lock\n100644 ${theirs} 3\tyarn.lock\n`,
    });
    expect(await losesNothing("yarn.lock")).toBe(false);
  });
  it("splits changed and deleted files relative to an app folder", async () => {
    const base = await commitFile(repo, "web/src/old.ts", "old\n", "web app");
    await commitFile(repo, "other/readme.md", "x\n", "unrelated");
    await fs.promises.rm(path.join(repo, "web/src/old.ts"));
    await commitFile(repo, "web/src/new.ts", "new\n", "replace");
    // From the app's own folder inside the repository.
    expect(
      await diffPathsByStatus({
        path: path.join(repo, "web"),
        from: base,
        to: "HEAD",
      }),
    ).toEqual({ changed: ["src/new.ts"], deleted: ["src/old.ts"] });
  });
  it("lists a committed submodule update whatever the repository ignores", async () => {
    const gitlink = (sha: string) => [
      "update-index",
      "--add",
      "--cacheinfo",
      `160000,${sha},vendor/lib`,
    ];
    const base = await git(repo, ["rev-parse", "HEAD"]);
    await git(repo, gitlink(base));
    await git(repo, ["commit", "-m", "add submodule"]);
    const before = await git(repo, ["rev-parse", "HEAD"]);
    await git(repo, gitlink(before));
    await git(repo, ["commit", "-m", "update submodule"]);
    await git(repo, ["config", "diff.ignoreSubmodules", "all"]);
    expect(
      await diffPathsByStatus({ path: repo, from: before, to: "HEAD" }),
    ).toEqual({ changed: ["vendor/lib"], deleted: [] });
  });
  it("keeps untracked .dyad metadata out of every worktree without touching tracked files", async () => {
    await commitFile(repo, ".dyad/rules.md", "tracked\n", "track a rule");
    await createWorkspace();
    await excludeDyadMetadata(worktree);
    await excludeDyadMetadata(worktree);
    for (const checkout of [repo, worktree]) {
      await fs.promises.mkdir(path.join(checkout, ".dyad/media"), {
        recursive: true,
      });
      await fs.promises.writeFile(
        path.join(checkout, ".dyad/media/a.png"),
        "x",
      );
      expect(await git(checkout, ["status", "--porcelain"])).toBe("");
    }
    // Tracked files under .dyad are still tracked.
    await fs.promises.writeFile(
      path.join(worktree, ".dyad/rules.md"),
      "edited\n",
    );
    expect(await git(worktree, ["status", "--porcelain"])).toBe(
      "M .dyad/rules.md",
    );
    expect(
      (
        await fs.promises.readFile(path.join(repo, ".git/info/exclude"), "utf8")
      ).match(/^\.dyad\/$/gm),
    ).toHaveLength(1);
    expect(await git(repo, ["status", "--porcelain"])).toBe("");
  });
});
