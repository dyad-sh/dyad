import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { execGit } from "@/ipc/utils/git_utils";
import { parseDyadCommitTrailers } from "@/shared/dyad_commit_trailers";

vi.mock("@/db", () => ({
  db: { query: { apps: { findFirst: vi.fn() } } },
}));
vi.mock("@/paths/paths", () => ({ getDyadAppPath: (value: string) => value }));

import { commitAllChanges } from "./file_operations";

let repo: string;
const git = async (...args: string[]) => {
  const result = await execGit(
    ["-c", "user.name=Test", "-c", "user.email=test@example.com", ...args],
    repo,
  );
  if (result.exitCode !== 0) throw new Error(result.stderr);
  return result.stdout.trim();
};
const turn = (messageId: number, turnStartCommitHash: string) =>
  ({
    appId: 1,
    appPath: repo,
    fileMutationCount: 1,
    supabaseProjectId: null,
    chatId: 5,
    messageId,
    isolatedWorkspace: { branch: "dyad/chat-5", targetBranch: "main" },
    turnStartCommitHash,
  }) as Parameters<typeof commitAllChanges>[0];
const headOrigin = async () =>
  parseDyadCommitTrailers(await git("show", "-s", "--format=%B", "HEAD"));

beforeEach(async () => {
  repo = await fs.mkdtemp(path.join(os.tmpdir(), "dyad-checkpoint-"));
  await git("init", "-q");
  await fs.writeFile(path.join(repo, "a.txt"), "a\n");
  await git("add", "-A");
  await git("commit", "-q", "-m", "init");
});

afterEach(async () => {
  // Windows may still hold a handle in the repository for a moment.
  await fs.rm(repo, {
    recursive: true,
    force: true,
    maxRetries: 10,
    retryDelay: 100,
  });
});

it("tags a chat worktree turn whose command committed its own edits", async () => {
  const start = await git("rev-parse", "HEAD");
  // A command during the turn edited and committed a file itself.
  await fs.writeFile(path.join(repo, "a.txt"), "b\n");
  await git("commit", "-q", "-am", "Edit a");
  const selfCommit = await git("rev-parse", "HEAD");

  const { commitHash } = await commitAllChanges(turn(12, start), "Edit a");

  expect(commitHash).toBe(await git("rev-parse", "HEAD"));
  expect(await git("rev-parse", "HEAD~1")).toBe(selfCommit);
  // Same files as the command's commit, now with the chat's trailers.
  expect(await git("diff", "--name-only", selfCommit, "HEAD")).toBe("");
  expect(await headOrigin()).toEqual({
    chatId: 5,
    workspaceBranch: "dyad/chat-5",
    turnMessageIds: [12],
  });
});

it("tags a commit that reused the previous turn's message", async () => {
  // The previous turn's checkpoint.
  await fs.writeFile(path.join(repo, "a.txt"), "b\n");
  await git("add", "-A");
  const first = await commitAllChanges(
    turn(11, await git("rev-parse", "HEAD")),
    "Edit a",
  );
  expect((await headOrigin()).turnMessageIds).toEqual([11]);
  // This turn: a command commits with that checkpoint's message.
  await fs.writeFile(path.join(repo, "a.txt"), "c\n");
  await git("commit", "-q", "-a", "-C", "HEAD");

  const { commitHash } = await commitAllChanges(
    turn(12, first.commitHash!),
    "Edit a again",
  );

  expect(commitHash).toBe(await git("rev-parse", "HEAD"));
  expect((await headOrigin()).turnMessageIds).toEqual([12]);
});
