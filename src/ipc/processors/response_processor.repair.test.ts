import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// Real files in a temporary worktree; Git, the database, and deploys are
// mocked. The other processor suite mocks `node:fs` throughout.
vi.mock("../utils/fs_failure_telemetry", () => ({
  reportFsFailure: vi.fn(),
}));
vi.mock("../../db", () => ({
  db: {
    query: {
      chats: { findFirst: vi.fn() },
      messages: { findFirst: vi.fn() },
    },
    update: vi.fn(() => ({
      set: vi.fn(() => ({ where: vi.fn().mockResolvedValue(undefined) })),
    })),
  },
}));
vi.mock("../utils/git_utils", () => ({
  gitAdd: vi.fn(),
  gitCommit: vi.fn(),
  gitRemove: vi.fn(),
  gitAddAll: vi.fn(),
  getGitUncommittedFiles: vi.fn().mockResolvedValue([]),
  hasStagedChanges: vi.fn().mockResolvedValue(true),
}));
vi.mock("@/main/settings", () => ({ readSettings: () => ({}) }));
vi.mock("../utils/git_worktree_utils", () => ({
  // The repair's merge is still in progress: the resolution stays staged.
  isMergeInProgress: () => true,
}));
vi.mock("../utils/cloud_sandbox_provider", () => ({
  queueCloudSandboxSnapshotSync: vi.fn(),
}));
vi.mock("../../supabase_admin/supabase_management_client", () => ({
  executeSupabaseSql: vi.fn(),
  deleteSupabaseFunction: vi.fn(),
  deploySupabaseFunction: vi.fn(),
}));

import { db } from "../../db";
import { gitAdd, gitCommit, gitRemove } from "../utils/git_utils";
import { processFullResponseActions } from "./response_processor";

describe("processFullResponseActions in a conflict repair", () => {
  let root: string;
  let worktree: string;
  let appPath: string;

  beforeEach(() => {
    vi.clearAllMocks();
    root = fs.realpathSync.native(
      fs.mkdtempSync(path.join(os.tmpdir(), "dyad-repair-edits-")),
    );
    worktree = path.join(root, "worktree");
    appPath = path.join(worktree, "apps", "web");
    fs.mkdirSync(path.join(appPath, "src"), { recursive: true });
    fs.writeFileSync(path.join(worktree, ".git"), "gitdir: elsewhere\n");
    fs.writeFileSync(path.join(worktree, "package-lock.json"), "<<<<<<<\n");
    fs.writeFileSync(path.join(worktree, "old.lock"), "conflict\n");
    vi.mocked(db.query.chats.findFirst).mockResolvedValue({
      id: 1,
      appId: 1,
      app: { id: 1, path: "web" },
    } as any);
    vi.mocked(db.query.messages.findFirst).mockResolvedValue({
      id: 7,
    } as any);
  });

  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  const apply = (response: string, repairRepositoryPath?: string) =>
    processFullResponseActions(response, 1, {
      chatSummary: undefined,
      messageId: 7,
      workspaceAppPath: appPath,
      repairRepositoryPath,
    });

  it("resolves conflicts above a nested app folder within the worktree, staged from its root", async () => {
    const result = await apply(
      [
        '<dyad-write path="../../package-lock.json">{"lockfileVersion":3}</dyad-write>',
        '<dyad-delete path="../../old.lock"></dyad-delete>',
        '<dyad-write path="src/app.ts">export {};</dyad-write>',
      ].join("\n"),
      worktree,
    );

    expect(result.error).toBeUndefined();
    expect(
      fs.readFileSync(path.join(worktree, "package-lock.json"), "utf8"),
    ).toBe('{"lockfileVersion":3}');
    expect(fs.existsSync(path.join(worktree, "old.lock"))).toBe(false);
    expect(gitAdd).toHaveBeenCalledWith({
      path: worktree,
      filepath: "package-lock.json",
    });
    expect(gitRemove).toHaveBeenCalledWith({
      path: worktree,
      filepath: "old.lock",
    });
    expect(gitAdd).toHaveBeenCalledWith({
      path: appPath,
      filepath: "src/app.ts",
    });
    expect(gitCommit).not.toHaveBeenCalled();
  });

  it("refuses paths past the worktree, its Git metadata, and directories above the app", async () => {
    for (const response of [
      '<dyad-write path="../../../outside.txt">x</dyad-write>',
      '<dyad-write path="../../.git">gitdir: /tmp/evil</dyad-write>',
      '<dyad-delete path="../../apps"></dyad-delete>',
    ]) {
      const result = await apply(response, worktree);
      expect(result.error).toBeDefined();
    }
    expect(fs.existsSync(path.join(root, "outside.txt"))).toBe(false);
    expect(fs.readFileSync(path.join(worktree, ".git"), "utf8")).toBe(
      "gitdir: elsewhere\n",
    );
    expect(fs.existsSync(appPath)).toBe(true);
  });

  it("applies nothing from a response when a later edit is refused", async () => {
    const result = await apply(
      [
        '<dyad-rename from="../../old.lock" to="../../new.lock"></dyad-rename>',
        '<dyad-write path="src/app.ts">export {};</dyad-write>',
        '<dyad-write path="../../.git">gitdir: /tmp/evil</dyad-write>',
      ].join("\n"),
      worktree,
    );

    expect(result.error).toContain(
      "No actions from this response were applied",
    );
    expect(fs.existsSync(path.join(worktree, "old.lock"))).toBe(true);
    expect(fs.existsSync(path.join(worktree, "new.lock"))).toBe(false);
    expect(fs.existsSync(path.join(appPath, "src", "app.ts"))).toBe(false);
    expect(fs.readFileSync(path.join(worktree, ".git"), "utf8")).toBe(
      "gitdir: elsewhere\n",
    );
  });

  // A root-level app's folder is the worktree root, so every edit is "in
  // the app" and must still be canonicalized.
  const applyAtRoot = (response: string) =>
    processFullResponseActions(response, 1, {
      chatSummary: undefined,
      messageId: 7,
      workspaceAppPath: worktree,
      repairRepositoryPath: worktree,
    });

  it("refuses a root-level app's Git metadata", async () => {
    for (const response of [
      '<dyad-write path=".git">gitdir: /tmp/evil</dyad-write>',
      '<dyad-rename from="old.lock" to=".git"></dyad-rename>',
      '<dyad-delete path=".git"></dyad-delete>',
    ]) {
      const result = await applyAtRoot(response);
      expect(result.error).toBeDefined();
    }
    expect(fs.readFileSync(path.join(worktree, ".git"), "utf8")).toBe(
      "gitdir: elsewhere\n",
    );
    expect(fs.existsSync(path.join(worktree, "old.lock"))).toBe(true);
  });

  it.runIf(process.platform !== "win32")(
    "refuses a root-level app's edit through a link out of the worktree",
    async () => {
      const outside = path.join(root, "outside");
      fs.mkdirSync(outside);
      fs.symlinkSync(outside, path.join(worktree, "linked"), "dir");

      const result = await applyAtRoot(
        '<dyad-write path="linked/escape.txt">x</dyad-write>',
      );

      expect(result.error).toBeDefined();
      expect(fs.existsSync(path.join(outside, "escape.txt"))).toBe(false);
    },
  );

  it("keeps an ordinary turn inside the app folder", async () => {
    const result = await apply(
      '<dyad-write path="../../package-lock.json">{}</dyad-write>',
    );
    expect(result.error).toBeDefined();
    expect(
      fs.readFileSync(path.join(worktree, "package-lock.json"), "utf8"),
    ).toBe("<<<<<<<\n");
  });
});
