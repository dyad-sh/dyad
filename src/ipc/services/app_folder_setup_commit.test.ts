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
const workspaceMocks = vi.hoisted(() => ({
  listWorkspacesForApp: vi.fn<() => { status: string }[]>(() => []),
  isWorktreeIsolationEnabled: vi.fn(() => true),
}));
vi.mock("./chat_workspace_store", () => ({
  listWorkspacesForApp: workspaceMocks.listWorkspacesForApp,
}));
vi.mock("./chat_workspace_service", () => ({
  chatWorkspaceService: {},
  isWorktreeIsolationEnabled: workspaceMocks.isWorktreeIsolationEnabled,
}));

import {
  commitDyadSetupFiles,
  readDyadSetupBaseline,
} from "./app_folder_setup_commit";

const NOTHING_CHANGED_BEFORE: ReadonlySet<string> = new Set();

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

  it("captures setup for a dormant chat after isolation is disabled", async () => {
    workspaceMocks.isWorktreeIsolationEnabled.mockReturnValueOnce(false);
    workspaceMocks.listWorkspacesForApp.mockReturnValueOnce([
      { status: "dormant" },
    ]);
    expect(
      await readDyadSetupBaseline({
        appId: 1,
        appPath,
        paths: ["package.json"],
      }),
    ).not.toBeNull();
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

    const result = await commitDyadSetupFiles({
      appPath,
      paths: [
        "package.json",
        "e2e-tests/fixtures/dyad",
        "settings.local",
        "never-written.ts",
      ],
      message: "Set up tests",
      changedBeforeSetup: NOTHING_CHANGED_BEFORE,
    });

    expect(result).toEqual({
      status: "committed",
      branch: git(["branch", "--show-current"]),
      commit: git(["rev-parse", "HEAD"]),
    });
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

  it("leaves out files that held the user's own edits before the setup ran", async () => {
    write("package-lock.json", '{"lockfileVersion":3}\n');
    git(["add", "package-lock.json"]);
    git(["commit", "-q", "-m", "lockfile"]);
    // The user's own uncommitted dependency change, before the setup.
    write("package.json", '{"name":"app","dependencies":{"mine":"1"}}\n');
    write("pnpm-workspace.yaml", "packages: []\n");
    const baseline = await readDyadSetupBaseline({
      appId: 1,
      appPath,
      paths: ["package.json", "e2e-tests/fixtures/dyad"],
    });
    expect(baseline).not.toBeNull();
    expect([...baseline!.changedBeforeSetup].sort()).toEqual([
      "package.json",
      "pnpm-workspace.yaml",
    ]);

    // The setup then edits package.json too, writes its own files, and
    // rewrites the lockfile.
    write(
      "package.json",
      '{"name":"app","dependencies":{"mine":"1"},"scripts":{"test":"x"}}\n',
    );
    write("e2e-tests/fixtures/dyad/dyad-test.ts", "export {};\n");
    write("package-lock.json", '{"lockfileVersion":3,"packages":{}}\n');
    const result = await commitDyadSetupFiles({
      appPath,
      paths: ["package.json", "e2e-tests/fixtures/dyad"],
      message: "Set up tests",
      changedBeforeSetup: baseline!.changedBeforeSetup,
    });

    expect(result.status).toBe("committed");
    expect(
      git(["show", "--name-only", "--format=", "HEAD"]).split("\n").sort(),
    ).toEqual(["e2e-tests/fixtures/dyad/dyad-test.ts", "package-lock.json"]);
    // Both still hold the user's edits (with the setup's), uncommitted.
    expect(git(["diff", "--name-only", "HEAD"])).toBe("package.json");
    expect(git(["ls-files", "--others", "--exclude-standard"])).toBe(
      "pnpm-workspace.yaml",
    );
  });

  it("reads the baseline relative to an app in a subfolder of its repository", async () => {
    const nested = path.join(appPath, "apps", "web");
    fs.mkdirSync(nested, { recursive: true });
    fs.writeFileSync(path.join(nested, "package.json"), '{"name":"web"}\n');
    // The same name at the repository root is not the app's file.
    write("yarn.lock", "# root\n");
    const baseline = await readDyadSetupBaseline({
      appId: 1,
      appPath: nested,
      paths: ["package.json", "playwright.config.ts"],
    });
    expect([...baseline!.changedBeforeSetup]).toEqual(["package.json"]);
  });

  it("commits a tracked file the setup deleted", async () => {
    write("e2e-tests/fixtures/dyad-test.ts", "export {};\n");
    git(["add", "-A"]);
    git(["commit", "-q", "-m", "older shim"]);
    fs.rmSync(path.join(appPath, "e2e-tests/fixtures/dyad-test.ts"));

    const result = await commitDyadSetupFiles({
      appPath,
      paths: ["e2e-tests/fixtures/dyad-test.ts", "never-written.ts"],
      message: "Set up tests",
      changedBeforeSetup: NOTHING_CHANGED_BEFORE,
    });

    expect(result.status).toBe("committed");
    expect(git(["show", "--name-status", "--format=", "HEAD"])).toBe(
      "D\te2e-tests/fixtures/dyad-test.ts",
    );
    expect(git(["status", "--porcelain"])).toBe("");
  });

  it("does nothing when there is nothing new, or when the folder is not on a branch", async () => {
    const head = git(["rev-parse", "HEAD"]);
    expect(
      await commitDyadSetupFiles({
        appPath,
        paths: ["package.json"],
        message: "Set up tests",
        changedBeforeSetup: NOTHING_CHANGED_BEFORE,
      }),
    ).toEqual({ status: "nothing-to-commit" });

    // Version History shows an older version: never commit onto it.
    git(["checkout", "-q", "--detach", head]);
    write("package.json", '{"name":"app","scripts":{"test":"x"}}\n');
    expect(
      await commitDyadSetupFiles({
        appPath,
        paths: ["package.json"],
        message: "Set up tests",
        changedBeforeSetup: NOTHING_CHANGED_BEFORE,
      }),
    ).toEqual({ status: "folder-busy" });
    expect(git(["rev-parse", "HEAD"])).toBe(head);
  });
});
