import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// Only the Git part is under test here; the worktree suite covers the
// coordinated run and the worktree sync.
vi.mock("@/db", () => ({ db: {} }));
vi.mock("./app_operation_coordinator", () => ({
  appOperationCoordinator: {},
  readAppResource: (resource: string) => resource,
}));
vi.mock("./chat_workspace_store", () => ({ listWorkspacesForApp: () => [] }));
vi.mock("./chat_workspace_service", () => ({
  chatWorkspaceService: {},
  isWorktreeIsolationEnabled: () => false,
}));

import { commitDyadSetupFiles } from "./app_folder_setup_commit";

describe("commitDyadSetupFiles", () => {
  let root: string;
  let appPath: string;
  const git = (args: string[]) =>
    execFileSync(
      "git",
      ["-c", "user.name=Test", "-c", "user.email=test@example.com", ...args],
      { cwd: appPath, encoding: "utf8" },
    ).trim();
  const write = (file: string, content: string) => {
    fs.mkdirSync(path.dirname(path.join(appPath, file)), { recursive: true });
    fs.writeFileSync(path.join(appPath, file), content);
  };

  beforeEach(() => {
    root = fs.realpathSync.native(
      fs.mkdtempSync(path.join(os.tmpdir(), "dyad-setup-commit-")),
    );
    const globalConfig = path.join(root, "gitconfig");
    fs.writeFileSync(globalConfig, "");
    vi.stubEnv("GIT_CONFIG_GLOBAL", globalConfig);
    vi.stubEnv("GIT_CONFIG_NOSYSTEM", "1");
    appPath = path.join(root, "app");
    fs.mkdirSync(appPath);
    git(["init", "-q", "-b", "main"]);
    write("package.json", '{"name":"app"}\n');
    write("src/app.ts", "export {};\n");
    write(".gitignore", "*.local\n");
    git(["add", "-A"]);
    git(["commit", "-q", "-m", "init"]);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    fs.rmSync(root, { recursive: true, force: true });
  });

  it("commits only the setup's files and lockfiles, leaving the user's own changes as they were", async () => {
    write("package.json", '{"name":"app","devDependencies":{"x":"1"}}\n');
    write("package-lock.json", '{"lockfileVersion":3}\n');
    write("e2e-tests/fixtures/dyad/dyad-test.ts", "export {};\n");
    write("settings.local", "ignored\n");
    // The user's own edits: one uncommitted, one staged.
    write("src/app.ts", "export const mine = 1;\n");
    write("notes.md", "staged by the user\n");
    git(["add", "notes.md"]);

    const commit = await commitDyadSetupFiles({
      appPath,
      paths: [
        "package.json",
        "e2e-tests/fixtures/dyad",
        "settings.local",
        "never-written.ts",
      ],
      message: "Set up tests",
    });

    expect(commit).toBe(git(["rev-parse", "HEAD"]));
    expect(
      git(["show", "--name-only", "--format=", "HEAD"]).split("\n").sort(),
    ).toEqual([
      "e2e-tests/fixtures/dyad/dyad-test.ts",
      "package-lock.json",
      "package.json",
    ]);
    expect(git(["status", "--porcelain"]).split("\n").sort()).toEqual([
      " M src/app.ts",
      "A  notes.md",
    ]);
  });

  it("does nothing when there is nothing new, or when the folder is not on a branch", async () => {
    const head = git(["rev-parse", "HEAD"]);
    expect(
      await commitDyadSetupFiles({
        appPath,
        paths: ["package.json"],
        message: "Set up tests",
      }),
    ).toBeNull();

    // Version History shows an older version: never commit onto it.
    git(["checkout", "-q", "--detach", head]);
    write("package.json", '{"name":"app","scripts":{"test":"x"}}\n');
    expect(
      await commitDyadSetupFiles({
        appPath,
        paths: ["package.json"],
        message: "Set up tests",
      }),
    ).toBeNull();
    expect(git(["rev-parse", "HEAD"])).toBe(head);
  });
});
