import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

let appRows: { path: string; gitlabInstanceUrl?: string | null }[] = [];
let appsBaseDir = "";

vi.mock("@/db", () => ({
  db: {
    select: vi.fn(() => ({
      from: vi.fn(async () => appRows),
    })),
  },
}));

vi.mock("@/db/schema", () => ({
  apps: { path: "path" },
}));

vi.mock("@/paths/paths", () => ({
  getDyadAppPath: vi.fn((p: string) => path.join(appsBaseDir, p)),
}));

vi.mock("electron-log", () => ({
  default: {
    scope: () => ({
      log: vi.fn(),
      info: vi.fn(),
      warn: vi.fn(),
      debug: vi.fn(),
    }),
  },
}));

import { scrubTokensFromRemotes } from "./git_remote_token_scrub";

async function createAppWithGitConfig(
  appName: string,
  configContents: string,
): Promise<string> {
  const configPath = path.join(appsBaseDir, appName, ".git", "config");
  await fs.mkdir(path.dirname(configPath), { recursive: true });
  await fs.writeFile(
    path.join(path.dirname(configPath), "HEAD"),
    "ref: refs/heads/main\n",
  );
  await fs.writeFile(configPath, configContents, "utf8");
  return configPath;
}

describe("apps that share a repository config", () => {
  beforeEach(async () => {
    appsBaseDir = await fs.mkdtemp(path.join(os.tmpdir(), "dyad-token-scrub-"));
    appRows = [];
  });

  afterEach(async () => {
    await fs.rm(appsBaseDir, { recursive: true, force: true });
  });

  it("scrubs the config of the repository an app lives in a subfolder of", async () => {
    const configPath = await createAppWithGitConfig(
      "monorepo",
      [
        '[remote "origin"]',
        "\turl = https://gho_secret@github.com/owner/monorepo.git",
        "",
      ].join("\n"),
    );
    await fs.mkdir(path.join(appsBaseDir, "monorepo", "apps", "web"), {
      recursive: true,
    });
    appRows = [{ path: path.join("monorepo", "apps", "web") }];

    await scrubTokensFromRemotes();

    expect(await fs.readFile(configPath, "utf8")).toContain(
      "url = https://github.com/owner/monorepo.git",
    );
  });

  it("leaves the repository around a deleted app's old folder alone", async () => {
    const original = [
      '[remote "origin"]',
      "\turl = https://gho_mine@github.com/owner/unrelated.git",
      "",
    ].join("\n");
    const configPath = await createAppWithGitConfig("unrelated", original);
    // The app's folder is gone; only an unrelated checkout contains its path.
    appRows = [{ path: path.join("unrelated", "deleted-app") }];

    await scrubTokensFromRemotes();

    expect(await fs.readFile(configPath, "utf8")).toBe(original);
  });

  it("scrubs a shared config once, for every app's managed hosts", async () => {
    const configPath = await createAppWithGitConfig(
      "main-checkout",
      [
        '[remote "origin"]',
        "\turl = https://oauth2:one@gitlab.one.example/g/a.git",
        '[remote "other"]',
        "\turl = https://oauth2:two@gitlab.two.example/g/a.git",
        "",
      ].join("\n"),
    );
    // An imported linked worktree of the same repository.
    const linkedGitDir = path.join(
      appsBaseDir,
      "main-checkout",
      ".git",
      "worktrees",
      "linked",
    );
    await fs.mkdir(linkedGitDir, { recursive: true });
    await fs.writeFile(path.join(linkedGitDir, "commondir"), "../..\n");
    await fs.mkdir(path.join(appsBaseDir, "linked"));
    await fs.writeFile(
      path.join(appsBaseDir, "linked", ".git"),
      `gitdir: ${linkedGitDir}\n`,
    );
    appRows = [
      {
        path: "main-checkout",
        gitlabInstanceUrl: "https://gitlab.one.example",
      },
      { path: "linked", gitlabInstanceUrl: "https://gitlab.two.example" },
    ];
    const rename = vi.spyOn(fs, "rename");

    try {
      await scrubTokensFromRemotes();
      expect(rename).toHaveBeenCalledTimes(1);
    } finally {
      rename.mockRestore();
    }

    const written = await fs.readFile(configPath, "utf8");
    expect(written).toContain("url = https://gitlab.one.example/g/a.git");
    expect(written).toContain("url = https://gitlab.two.example/g/a.git");
  });
});

describe("scrubTokensFromRemotes", () => {
  beforeEach(async () => {
    appsBaseDir = await fs.mkdtemp(path.join(os.tmpdir(), "dyad-token-scrub-"));
    appRows = [];
  });

  afterEach(async () => {
    await fs.rm(appsBaseDir, { recursive: true, force: true });
  });

  it("removes embedded credentials from GitHub remote URLs", async () => {
    const configPath = await createAppWithGitConfig(
      "my-app",
      [
        "[core]",
        "\trepositoryformatversion = 0",
        '[remote "origin"]',
        "\turl = https://gho_secret123:x-oauth-basic@github.com/owner/repo.git",
        "\tfetch = +refs/heads/*:refs/remotes/origin/*",
        "",
      ].join("\n"),
    );
    appRows = [{ path: "my-app" }];

    await scrubTokensFromRemotes();

    const scrubbed = await fs.readFile(configPath, "utf8");
    expect(scrubbed).toContain("url = https://github.com/owner/repo.git");
    expect(scrubbed).not.toContain("gho_secret123");
    // The rest of the config is untouched
    expect(scrubbed).toContain("repositoryformatversion = 0");
    expect(scrubbed).toContain("fetch = +refs/heads/*:refs/remotes/origin/*");
  });

  it("leaves configs without embedded credentials unchanged", async () => {
    const original = [
      '[remote "origin"]',
      "\turl = https://github.com/owner/repo.git",
      "",
    ].join("\n");
    const configPath = await createAppWithGitConfig("clean-app", original);
    appRows = [{ path: "clean-app" }];

    await scrubTokensFromRemotes();

    expect(await fs.readFile(configPath, "utf8")).toBe(original);
  });

  it("does not touch credentials for non-GitHub hosts", async () => {
    const original = [
      '[remote "origin"]',
      "\turl = https://user:pass@gitlab.com/owner/repo.git",
      "",
    ].join("\n");
    const configPath = await createAppWithGitConfig("gitlab-app", original);
    appRows = [{ path: "gitlab-app" }];

    await scrubTokensFromRemotes();

    expect(await fs.readFile(configPath, "utf8")).toBe(original);
  });

  it("does not touch credentials for hosts that merely start with github.com", async () => {
    const original = [
      '[remote "origin"]',
      "\turl = https://user:pass@github.company.com/owner/repo.git",
      "",
    ].join("\n");
    const configPath = await createAppWithGitConfig("enterprise-app", original);
    appRows = [{ path: "enterprise-app" }];

    await scrubTokensFromRemotes();

    expect(await fs.readFile(configPath, "utf8")).toBe(original);
  });

  it("ignores apps without a .git/config", async () => {
    appRows = [{ path: "no-git-app" }];

    await expect(scrubTokensFromRemotes()).resolves.toBeUndefined();
  });
});

describe("scrubbing the app's own GitLab host", () => {
  it("strips credentials for the instance the app is linked to, and only that one", async () => {
    const original = [
      '[remote "origin"]',
      "\turl = https://oauth2:glpat-secret@gitlab.example.com/group/app.git",
      '[remote "mirror"]',
      "\turl = https://user:pass@git.other.example/group/app.git",
      "",
    ].join("\n");
    const configPath = await createAppWithGitConfig("gitlab-linked", original);
    appRows = [
      {
        path: "gitlab-linked",
        gitlabInstanceUrl: "https://gitlab.example.com",
      } as { path: string },
    ];

    await scrubTokensFromRemotes();

    expect(await fs.readFile(configPath, "utf8")).toBe(
      [
        '[remote "origin"]',
        "\turl = https://gitlab.example.com/group/app.git",
        '[remote "mirror"]',
        "\turl = https://user:pass@git.other.example/group/app.git",
        "",
      ].join("\n"),
    );
  });

  it("escapes a host with a port so the pattern stays exact", async () => {
    const original = [
      '[remote "origin"]',
      "\turl = https://oauth2:tok@gitlab.example.com:8443/g/a.git",
      "",
    ].join("\n");
    const configPath = await createAppWithGitConfig("gitlab-port", original);
    appRows = [
      {
        path: "gitlab-port",
        gitlabInstanceUrl: "https://gitlab.example.com:8443",
      } as { path: string },
    ];

    await scrubTokensFromRemotes();

    expect(await fs.readFile(configPath, "utf8")).toContain(
      "url = https://gitlab.example.com:8443/g/a.git",
    );
  });

  it("leaves another instance on the same name but a different port alone", async () => {
    // The app is linked to the portless instance. A remote on :8443 is a
    // different GitLab, so its credentials are the user's own and must
    // survive — the port is part of the host, not a terminator.
    const original = [
      '[remote "origin"]',
      "\turl = https://oauth2:mine@gitlab.example.com/g/a.git",
      '[remote "other"]',
      "\turl = https://oauth2:theirs@gitlab.example.com:8443/g/b.git",
      "",
    ].join("\n");
    const configPath = await createAppWithGitConfig(
      "gitlab-other-port",
      original,
    );
    appRows = [
      {
        path: "gitlab-other-port",
        gitlabInstanceUrl: "https://gitlab.example.com",
      } as { path: string },
    ];

    await scrubTokensFromRemotes();

    const written = await fs.readFile(configPath, "utf8");
    expect(written).toContain("url = https://gitlab.example.com/g/a.git");
    expect(written).toContain(
      "url = https://oauth2:theirs@gitlab.example.com:8443/g/b.git",
    );
  });
});
