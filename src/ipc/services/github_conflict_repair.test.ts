import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { prepareGithubConflictRepair } from "./github_conflict_repair";
import { getOriginalAppPath } from "./chat_workspace_store";

vi.mock("./chat_workspace_store", () => ({ getOriginalAppPath: vi.fn() }));
vi.mock("@/window_infrastructure/main/query_invalidation_bus", () => ({
  queryInvalidationBus: { publish: vi.fn() },
}));

describe("Resolve with AI in the app checkout", () => {
  let root: string;
  const file = "résumé[1].txt";
  const git = (args: string[], input?: string) =>
    execFileSync("git", args, { cwd: root, input, encoding: "utf8" }).trim();
  const write = (name: string, content: string) =>
    fs.writeFileSync(path.join(root, name), content);

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "dyad-git-repair-"));
    vi.mocked(getOriginalAppPath).mockResolvedValue(root);
    vi.stubEnv("GIT_CONFIG_GLOBAL", path.join(root, "empty-config"));
    vi.stubEnv("GIT_CONFIG_NOSYSTEM", "1");
    git(["init", "-b", "develop"]);
    write(file, "ours\n");
    git(["add", "."]);
    git([
      "-c",
      "user.name=Test",
      "-c",
      "user.email=test@example.com",
      "commit",
      "-m",
      "base",
    ]);
    const blob = (text: string) => git(["hash-object", "-w", "--stdin"], text);
    // Explicit stages so the fixture doesn't rely on a platform's merge driver.
    git(
      ["update-index", "--index-info"],
      [
        `0 ${"0".repeat(40)}\t${file}`,
        `100644 ${blob("base\n")} 1\t${file}`,
        `100644 ${blob("ours\n")} 2\t${file}`,
        `100644 ${blob("theirs\n")} 3\t${file}`,
        "",
      ].join("\n"),
    );
    write(file, "<<<<<<< HEAD\nours\n=======\ntheirs\n>>>>>>> other\n");
    write(".git/MERGE_HEAD", git(["rev-parse", "HEAD"]) + "\n");
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 });
  });

  function prepare(signal = new AbortController().signal) {
    return prepareGithubConflictRepair({
      appId: 7,
      repair: { files: [file], isCurrent: () => true, finish: vi.fn() },
      signal,
    });
  }

  it("leaves markers and unresolved index entries untouched", async () => {
    const complete = await prepare();
    await expect(complete()).rejects.toThrow("conflicts still need attention");
    expect(git(["ls-files", "-u"])).not.toBe("");
    expect(fs.existsSync(path.join(root, ".git/MERGE_HEAD"))).toBe(true);
  });

  it("does not commit an unrelated staged edit", async () => {
    const complete = await prepare();
    write(file, "resolved\n");
    write("other.txt", "staged by the user\n");
    git(["add", "other.txt"]);
    await expect(complete()).rejects.toThrow("staged changes");
    expect(git(["show", ":other.txt"])).toBe("staged by the user");
    expect(git(["ls-files", "-u"])).not.toBe("");
  });

  it("refuses to stage after the merge is aborted", async () => {
    const complete = await prepare();
    write(file, "resolved\n");
    fs.unlinkSync(path.join(root, ".git/MERGE_HEAD"));
    await expect(complete()).rejects.toThrow(
      "operation or its conflicts changed",
    );
    expect(git(["ls-files", "-u"])).not.toBe("");
  });

  it("does not commit a staged conflict hidden by a later edit", async () => {
    const complete = await prepare();
    git(["--literal-pathspecs", "add", "--", file]);
    write(file, "resolved only in the worktree\n");
    await expect(complete()).rejects.toThrow(
      "operation or its conflicts changed",
    );
    expect(git(["show", `:${file}`])).toContain("<<<<<<< HEAD");
    expect(fs.existsSync(path.join(root, ".git/MERGE_HEAD"))).toBe(true);
  });

  it("leaves a cancelled repair pending", async () => {
    const controller = new AbortController();
    const complete = await prepare(controller.signal);
    write(file, "resolved\n");
    controller.abort();
    await expect(complete()).rejects.toThrow();
    expect(git(["ls-files", "-u"])).not.toBe("");
  });

  it("stages literal paths for Continue Rebase without creating a commit", async () => {
    const before = git(["rev-parse", "HEAD"]);
    fs.renameSync(
      path.join(root, ".git/MERGE_HEAD"),
      path.join(root, ".git/REBASE_HEAD"),
    );
    const complete = await prepare();
    write(file, "resolved\n");
    write("résumé1.txt", "unrelated\n");
    await expect(complete()).resolves.toBeUndefined();
    expect(git(["ls-files", "-u"])).toBe("");
    expect(git(["show", `:${file}`])).toBe("resolved");
    expect(git(["ls-files", "--", "résumé1.txt"])).toBe("");
    expect(git(["rev-parse", "HEAD"])).toBe(before);
  });
});
