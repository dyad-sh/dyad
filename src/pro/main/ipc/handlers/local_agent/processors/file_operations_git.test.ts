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

beforeEach(async () => {
  repo = await fs.mkdtemp(path.join(os.tmpdir(), "dyad-checkpoint-"));
  await git("init", "-q");
  await fs.writeFile(path.join(repo, "a.txt"), "a\n");
  await git("add", "-A");
  await git("commit", "-q", "-m", "init");
});

afterEach(async () => {
  await fs.rm(repo, { recursive: true, force: true });
});

it("tags a chat worktree turn whose command committed its own edits", async () => {
  // A command during the turn edited and committed a file itself.
  await fs.writeFile(path.join(repo, "a.txt"), "b\n");
  await git("commit", "-q", "-am", "Edit a");
  const selfCommit = await git("rev-parse", "HEAD");

  const { commitHash } = await commitAllChanges(
    {
      appId: 1,
      appPath: repo,
      fileMutationCount: 1,
      supabaseProjectId: null,
      chatId: 5,
      messageId: 12,
      isolatedWorkspace: { branch: "dyad/chat-5", targetBranch: "main" },
    } as Parameters<typeof commitAllChanges>[0],
    "Edit a",
  );

  expect(commitHash).toBe(await git("rev-parse", "HEAD"));
  expect(await git("rev-parse", "HEAD~1")).toBe(selfCommit);
  // Same files as the command's commit, now with the chat's trailers.
  expect(await git("diff", "--name-only", selfCommit, "HEAD")).toBe("");
  expect(
    parseDyadCommitTrailers(await git("show", "-s", "--format=%B", "HEAD")),
  ).toEqual({
    chatId: 5,
    workspaceBranch: "dyad/chat-5",
    turnMessageIds: [12],
  });
});
