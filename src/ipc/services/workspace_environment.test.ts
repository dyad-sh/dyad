import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

vi.mock("electron-log", () => ({
  default: {
    scope: () => ({
      debug: vi.fn(),
      warn: vi.fn(),
      info: vi.fn(),
      error: vi.fn(),
    }),
  },
}));

import { syncEnvironmentFiles } from "./workspace_environment";

describe("syncEnvironmentFiles", () => {
  let root: string;
  let app: string;
  let worktree: string;

  beforeEach(async () => {
    root = await fs.promises.mkdtemp(path.join(os.tmpdir(), "dyad-env-"));
    app = path.join(root, "app");
    worktree = path.join(root, "worktree");
    await fs.promises.mkdir(app);
    await fs.promises.mkdir(worktree);
    execFileSync("git", ["init", "-q"], { cwd: app });
    execFileSync("git", ["init", "-q"], { cwd: worktree });
    await fs.promises.writeFile(path.join(worktree, ".gitignore"), ".env*\n");
  });

  function git(cwd: string, args: string[]) {
    execFileSync(
      "git",
      ["-c", "user.name=Test", "-c", "user.email=test@example.com", ...args],
      { cwd },
    );
  }

  afterEach(async () => {
    await fs.promises.rm(root, { recursive: true, force: true });
  });

  async function write(file: string, content: string, ageSeconds: number) {
    await fs.promises.writeFile(file, content);
    const time = new Date(Date.now() - ageSeconds * 1000);
    await fs.promises.utimes(file, time, time);
  }

  it("copies missing files and refreshes ones the app changed since", async () => {
    await write(path.join(app, ".env.local"), "KEY=new\n", 0);
    await write(path.join(worktree, ".env.local"), "KEY=old\n", 60);
    await write(path.join(app, ".env"), "BASE=1\n", 0);
    await write(path.join(app, "README.md"), "not an env file\n", 0);

    await syncEnvironmentFiles(app, worktree);

    expect(
      await fs.promises.readFile(path.join(worktree, ".env.local"), "utf8"),
    ).toBe("KEY=new\n");
    expect(
      await fs.promises.readFile(path.join(worktree, ".env"), "utf8"),
    ).toBe("BASE=1\n");
    expect(fs.existsSync(path.join(worktree, "README.md"))).toBe(false);
  });

  it("keeps a newer edit made inside the worktree", async () => {
    await write(path.join(app, ".env.local"), "KEY=app\n", 60);
    await write(path.join(worktree, ".env.local"), "KEY=agent\n", 0);

    await syncEnvironmentFiles(app, worktree);

    expect(
      await fs.promises.readFile(path.join(worktree, ".env.local"), "utf8"),
    ).toBe("KEY=agent\n");
  });

  it("leaves files Git tracks to arrive through Git", async () => {
    await write(path.join(worktree, ".env"), "TRACKED=committed\n", 60);
    execFileSync("git", ["add", "-f", ".env"], { cwd: worktree });
    // An uncommitted edit in the app's folder would otherwise be committed
    // by the chat's next turn.
    await write(path.join(app, ".env"), "TRACKED=uncommitted\n", 0);
    await write(path.join(app, ".env.local"), "LOCAL=1\n", 0);

    await syncEnvironmentFiles(app, worktree);

    expect(
      await fs.promises.readFile(path.join(worktree, ".env"), "utf8"),
    ).toBe("TRACKED=committed\n");
    expect(
      await fs.promises.readFile(path.join(worktree, ".env.local"), "utf8"),
    ).toBe("LOCAL=1\n");
  });

  it("leaves files the app's folder tracks or has staged", async () => {
    await write(path.join(app, ".env"), "STAGED=1\n", 0);
    execFileSync("git", ["add", ".env"], { cwd: app });
    await write(path.join(app, ".env.local"), "LOCAL=1\n", 0);

    await syncEnvironmentFiles(app, worktree);

    expect(fs.existsSync(path.join(worktree, ".env"))).toBe(false);
    expect(
      await fs.promises.readFile(path.join(worktree, ".env.local"), "utf8"),
    ).toBe("LOCAL=1\n");
  });

  it("leaves files the worktree's Git does not ignore", async () => {
    // The scaffold's `.gitignore` covers only `*.local`: a plain `.env`
    // copied in would be committed by the chat's next turn.
    await fs.promises.writeFile(path.join(worktree, ".gitignore"), "*.local\n");
    await write(path.join(app, ".env"), "SECRET=1\n", 0);
    await write(path.join(app, ".env.local"), "LOCAL=1\n", 0);

    await syncEnvironmentFiles(app, worktree);

    expect(fs.existsSync(path.join(worktree, ".env"))).toBe(false);
    expect(
      await fs.promises.readFile(path.join(worktree, ".env.local"), "utf8"),
    ).toBe("LOCAL=1\n");
  });

  it("leaves a file whose deletion the worktree has staged", async () => {
    await write(path.join(worktree, ".env"), "TRACKED=1\n", 60);
    git(worktree, ["add", "-f", ".env"]);
    git(worktree, ["commit", "-q", "-m", "track env"]);
    git(worktree, ["rm", "-q", ".env"]);
    await write(path.join(app, ".env"), "APP=1\n", 0);

    await syncEnvironmentFiles(app, worktree);

    expect(fs.existsSync(path.join(worktree, ".env"))).toBe(false);
  });

  it("copies nothing when Git cannot list tracked files", async () => {
    await fs.promises.rm(path.join(app, ".git"), {
      recursive: true,
      force: true,
    });
    await write(path.join(app, ".env.local"), "LOCAL=1\n", 0);

    await syncEnvironmentFiles(app, worktree);

    expect(fs.existsSync(path.join(worktree, ".env.local"))).toBe(false);
  });

  it.skipIf(process.platform === "win32")(
    "never writes through a symlink in the worktree",
    async () => {
      const outside = path.join(root, "outside.txt");
      await write(outside, "OUTSIDE\n", 60);
      await fs.promises.symlink(outside, path.join(worktree, ".env.local"));
      await write(path.join(app, ".env.local"), "KEY=app\n", 0);

      await syncEnvironmentFiles(app, worktree);

      expect(await fs.promises.readFile(outside, "utf8")).toBe("OUTSIDE\n");
    },
  );

  it.skipIf(process.platform === "win32")(
    "never writes through a symlink swapped in after the check",
    async () => {
      const outside = path.join(root, "outside.txt");
      await write(outside, "OUTSIDE\n", 60);
      await write(path.join(app, ".env.local"), "KEY=app\n", 0);
      const destination = path.join(worktree, ".env.local");
      const lstat = fs.promises.lstat;
      // At check time the worktree has no file; by the write, a symlink.
      const spy = vi
        .spyOn(fs.promises, "lstat")
        .mockImplementation(async (target, ...rest) => {
          if (target === destination) {
            await fs.promises.symlink(outside, destination);
            throw Object.assign(new Error("missing"), { code: "ENOENT" });
          }
          return lstat(target, ...rest);
        });
      try {
        await syncEnvironmentFiles(app, worktree);
      } finally {
        spy.mockRestore();
      }

      expect(await fs.promises.readFile(outside, "utf8")).toBe("OUTSIDE\n");
    },
  );

  it("keeps the worktree's file whole when writing the copy fails", async () => {
    await write(path.join(app, ".env.local"), "KEY=new\n", 0);
    const destination = path.join(worktree, ".env.local");
    await write(destination, "KEY=old\n", 60);
    const before = await fs.promises.stat(destination);
    const writeFile = fs.promises.writeFile;
    const spy = vi
      .spyOn(fs.promises, "writeFile")
      .mockImplementation(async (file, data, options) => {
        if (String(file).includes("env-sync-")) {
          // A partial write, then the failure.
          await writeFile(file, "KEY=n", options);
          throw Object.assign(new Error("disk full"), { code: "ENOSPC" });
        }
        return writeFile(file, data, options);
      });
    try {
      await syncEnvironmentFiles(app, worktree);
    } finally {
      spy.mockRestore();
    }

    expect(await fs.promises.readFile(destination, "utf8")).toBe("KEY=old\n");
    // Still older than the app's copy, so the next sync retries it.
    expect((await fs.promises.stat(destination)).mtimeMs).toBe(before.mtimeMs);
    expect(await fs.promises.readdir(path.join(worktree, ".dyad"))).toEqual([]);

    await syncEnvironmentFiles(app, worktree);
    expect(await fs.promises.readFile(destination, "utf8")).toBe("KEY=new\n");
  });

  it.runIf(process.platform !== "win32")(
    "never widens a restricted worktree copy's permissions",
    async () => {
      await write(path.join(app, ".env.local"), "KEY=new\n", 0);
      await fs.promises.chmod(path.join(app, ".env.local"), 0o644);
      const destination = path.join(worktree, ".env.local");
      await write(destination, "KEY=old\n", 60);
      await fs.promises.chmod(destination, 0o600);

      await syncEnvironmentFiles(app, worktree);

      expect(await fs.promises.readFile(destination, "utf8")).toBe("KEY=new\n");
      expect((await fs.promises.stat(destination)).mode & 0o777).toBe(0o600);
    },
  );

  it("removes a copy a crashed sync left behind, but not one in flight", async () => {
    const dyad = path.join(worktree, ".dyad");
    await fs.promises.mkdir(dyad);
    const crashed = path.join(dyad, `env-sync-${process.pid + 1}-old.tmp`);
    const ours = path.join(dyad, `env-sync-${process.pid}-in-flight.tmp`);
    const unrelated = path.join(dyad, "notes.tmp");
    for (const file of [crashed, ours, unrelated]) {
      await fs.promises.writeFile(file, "KEY=secret\n");
    }

    await syncEnvironmentFiles(app, worktree);

    expect(fs.existsSync(crashed)).toBe(false);
    expect(fs.existsSync(ours)).toBe(true);
    expect(fs.existsSync(unrelated)).toBe(true);
  });

  it.skipIf(process.platform === "win32")(
    "neither deletes nor writes secrets through a .dyad symlink",
    async () => {
      const outside = path.join(root, "outside");
      await fs.promises.mkdir(outside);
      const foreign = path.join(outside, `env-sync-${process.pid + 1}-old.tmp`);
      await fs.promises.writeFile(foreign, "not the worktree's\n");
      await fs.promises.symlink(outside, path.join(worktree, ".dyad"), "dir");
      await write(path.join(app, ".env.local"), "KEY=secret\n", 0);

      await syncEnvironmentFiles(app, worktree);

      expect(fs.existsSync(foreign)).toBe(true);
      expect(await fs.promises.readdir(outside)).toEqual([
        path.basename(foreign),
      ]);
      expect(fs.existsSync(path.join(worktree, ".env.local"))).toBe(false);
    },
  );

  it("never writes through a hard link to another file", async () => {
    const outside = path.join(root, "outside.txt");
    await write(outside, "OUTSIDE\n", 60);
    await fs.promises.link(outside, path.join(worktree, ".env.local"));
    await write(path.join(app, ".env.local"), "KEY=app\n", 0);

    await syncEnvironmentFiles(app, worktree);

    expect(await fs.promises.readFile(outside, "utf8")).toBe("OUTSIDE\n");
  });
});
