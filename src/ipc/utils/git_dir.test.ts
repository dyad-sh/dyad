// @vitest-environment node
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { findCheckoutRootSync } from "./git_dir";

describe("findCheckoutRootSync", () => {
  let repo: string;

  beforeEach(async () => {
    repo = await fs.promises.realpath(
      await fs.promises.mkdtemp(path.join(os.tmpdir(), "dyad-git-dir-")),
    );
    execFileSync("git", ["init", "-q"], { cwd: repo });
  });

  afterEach(async () => {
    await fs.promises.rm(repo, { recursive: true, force: true });
  });

  it("finds the repository from an app in a subfolder", async () => {
    const app = path.join(repo, "apps", "web");
    await fs.promises.mkdir(app, { recursive: true });
    expect(findCheckoutRootSync(app)).toBe(repo);
  });

  it("skips a .git folder that is not a Git directory, like Git", async () => {
    const app = path.join(repo, "apps", "web");
    await fs.promises.mkdir(path.join(app, ".git"), { recursive: true });
    expect(findCheckoutRootSync(app)).toBe(repo);
    // Git prints forward slashes on Windows.
    expect(
      path.normalize(
        execFileSync("git", ["rev-parse", "--show-toplevel"], {
          cwd: app,
          encoding: "utf8",
        }).trim(),
      ),
    ).toBe(repo);
  });

  it("accepts a linked worktree's .git file", async () => {
    const linked = path.join(repo, "linked");
    await fs.promises.mkdir(linked);
    await fs.promises.writeFile(
      path.join(linked, ".git"),
      "gitdir: /elsewhere/.git/worktrees/linked\n",
    );
    expect(findCheckoutRootSync(linked)).toBe(linked);
  });
});
