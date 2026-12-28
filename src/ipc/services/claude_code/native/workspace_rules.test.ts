// @vitest-environment node
import {
  mkdtemp,
  mkdir,
  realpath,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import os, { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  appendAttachmentManifestEntries,
  getDyadMediaDir,
} from "@/ipc/utils/media_path_utils";
import { activeRecordings } from "@/ipc/services/recording_registry";
import {
  getAppBlueprintForChat,
  setAppBlueprintForChat,
} from "@/ipc/handlers/app_blueprint_handlers";
import {
  globBase,
  isInside,
  isPackageInstallCommand,
  isPlaywrightTestCommand,
  nativeToolRefusal,
  type NativeWorkspaceContext,
} from "./workspace_rules";

// The real ripgrep binary, as Dyad's own grep tests use.
vi.mock("@/ipc/utils/ripgrep_utils", () => ({
  getRgExecutablePath: () =>
    path.join(
      process.cwd(),
      "node_modules",
      "@vscode",
      "ripgrep",
      "bin",
      process.platform === "win32" ? "rg.exe" : "rg",
    ),
}));

let root: string;
let workspace: NativeWorkspaceContext;

beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), "dyad-native-rules-"));
  await mkdir(path.join(root, "apps", "current", ".dyad"), { recursive: true });
  await mkdir(path.join(root, "apps", "other"), { recursive: true });
  await mkdir(path.join(root, "apps", "ref", ".dyad"), { recursive: true });
  workspace = {
    appId: 1,
    appPath: path.join(root, "apps", "current"),
    chatId: 7,
    enableAppBlueprint: false,
    referencedApps: new Map([["ref", path.join(root, "apps", "ref")]]),
    otherAppPaths: [
      path.join(root, "apps", "other"),
      path.join(root, "apps", "ref"),
      path.join(root, "elsewhere", "imported"),
    ],
    appsRoot: path.join(root, "apps"),
  };
});

afterEach(async () => {
  activeRecordings.clear();
  await rm(root, { recursive: true, force: true });
});

const refusal = (tool: string, input: Record<string, unknown>) =>
  nativeToolRefusal(workspace, tool, input);

/** The refusal for a read outside the app and referenced apps. */
const OUTSIDE = /read only the app's folder/;

describe("native workspace rules", () => {
  it("lets Claude edit and read the current app", async () => {
    expect(await refusal("Edit", { file_path: "src/App.tsx" })).toBeUndefined();
    expect(
      await refusal("Write", {
        file_path: path.join(workspace.appPath, "src/new.ts"),
      }),
    ).toBeUndefined();
    expect(await refusal("Read", { file_path: "src/App.tsx" })).toBeUndefined();
    expect(await refusal("Grep", { pattern: "x" })).toBeUndefined();
    expect(await refusal("Bash", { command: "ls -la" })).toBeUndefined();
  });

  it("blocks edits in other Dyad apps, including apps imported in place", async () => {
    for (const file of [
      path.join(root, "apps", "other", "index.ts"),
      "../other/index.ts",
      path.join(root, "elsewhere", "imported", "src", "a.ts"),
    ])
      expect(await refusal("Write", { file_path: file })).toMatch(
        /different Dyad app/,
      );
  });

  it("keeps referenced apps read-only and hides their .dyad folder", async () => {
    const ref = path.join(root, "apps", "ref");
    expect(
      await refusal("Edit", { file_path: path.join(ref, "src/a.ts") }),
    ).toMatch(/"ref" is a referenced app, which is read-only/);
    expect(
      await refusal("Read", { file_path: path.join(ref, "src/a.ts") }),
    ).toBeUndefined();
    expect(
      await refusal("Read", { file_path: path.join(ref, ".dyad/chat.json") }),
    ).toMatch(/\.dyad\/ paths from referenced apps/);
  });

  it("keeps Git metadata out of file tools", async () => {
    expect(await refusal("Read", { file_path: ".git/config" })).toMatch(
      /Git metadata/,
    );
    expect(await refusal("Grep", { pattern: "token", path: "./.git" })).toMatch(
      /Git metadata/,
    );
  });

  it.runIf(process.platform === "win32")(
    "sees through trailing dots, which Windows ignores, in a Grep path",
    async () => {
      await writeFile(path.join(workspace.appPath, ".env"), "TOKEN=secret\n");
      const grep = (target: string) =>
        refusal("Grep", {
          pattern: "TOKEN",
          path: target,
          output_mode: "content",
        });
      const reason = await grep(".env.");
      expect(reason).toContain("TOKEN=[redacted]");
      expect(reason).not.toContain("secret");
      // Only dots: Windows searches the app folder itself.
      for (const target of ["...", "...."])
        expect(await grep(target)).toContain("TOKEN=[redacted]");
      for (const target of [".git.", ".git./config"])
        expect(await grep(target)).toMatch(/Git metadata/);
    },
  );

  it("shows dotenv files with their values redacted, as Dyad's read_file does", async () => {
    await writeFile(
      path.join(workspace.appPath, ".env.local"),
      "DATABASE_URL=postgres://user:secret@host/db\nPUBLIC_NAME=demo\n",
    );
    const reason = await refusal("Read", { file_path: ".env.local" });
    expect(reason).toContain("DATABASE_URL=[redacted]");
    expect(reason).not.toContain("secret");
  });

  it("refuses a .env file too large to redact without showing any of it", async () => {
    await writeFile(
      path.join(workspace.appPath, ".env"),
      `TOKEN=secret\n#${"x".repeat(1024 * 1024)}\n`,
    );
    for (const reason of [
      await refusal("Read", { file_path: ".env" }),
      await refusal("Grep", { pattern: "TOKEN" }),
    ]) {
      expect(reason).toMatch(/too large for Dyad to show/);
      expect(reason).not.toMatch(/TOKEN|secret|xxx/);
    }
  });

  it("refuses changes while the app is being recorded", async () => {
    activeRecordings.set(1, {} as never);
    expect(await refusal("Edit", { file_path: "src/App.tsx" })).toMatch(
      /Stop the recording session/,
    );
    expect(await refusal("Bash", { command: "rm -rf dist" })).toMatch(
      /Stop the recording session/,
    );
    expect(await refusal("Read", { file_path: "src/App.tsx" })).toBeUndefined();
  });

  it("holds edits and commands until the app blueprint is approved", async () => {
    workspace = { ...workspace, enableAppBlueprint: true, chatId: 991 };
    expect(await refusal("Write", { file_path: "src/App.tsx" })).toMatch(
      /blueprint must be created and approved/,
    );
    expect(await refusal("Bash", { command: "npm test" })).toMatch(/blueprint/);
    expect(await refusal("Read", { file_path: "src/App.tsx" })).toBeUndefined();
    setAppBlueprintForChat(991, {} as never);
    expect(await refusal("Write", { file_path: "src/App.tsx" })).toMatch(
      /blueprint must be approved/,
    );
    getAppBlueprintForChat(991)!.approved = true;
    expect(
      await refusal("Write", { file_path: "src/App.tsx" }),
    ).toBeUndefined();
  });

  it("redirects package installs to add_dependency", async () => {
    expect(await refusal("Bash", { command: "npm install zod" })).toMatch(
      /mcp__dyad__add_dependency/,
    );
    for (const command of [
      "pnpm add -D vitest",
      "cd web && yarn add react-query",
      "bun i lodash",
      "npm i --save left-pad",
      "npm install zod 2>&1 | tail -20",
      "npm install 2>&1 zod",
      "npm install > install.log zod",
      "npm install \\\n  zod",
    ])
      expect(isPackageInstallCommand(command)).toBe(true);
    for (const command of [
      "npm install",
      "pnpm install --frozen-lockfile",
      "npm run add-user",
      "npm install 2>&1 | tail -20",
      "npm install 2>&1",
      "npm install > install.log",
      "npm install >install.log 2>&1",
      "npm install --legacy-peer-deps 2>/dev/null",
      "npm install &> install.log",
      "npm install # restore node_modules",
      "npm install\nnpm run build",
      "(cd web && npm install )",
    ])
      expect(isPackageInstallCommand(command)).toBe(false);
  });

  it("sends Playwright runs to run_tests when the app's testing is on", async () => {
    const command = "npx playwright test e2e-tests/login.spec.ts";
    // Without run_tests there is nothing to redirect to.
    expect(await refusal("Bash", { command })).toBeUndefined();
    workspace.runTestsAvailable = true;
    expect(await refusal("Bash", { command })).toMatch(/mcp__dyad__run_tests/);
    for (const command of [
      "playwright test",
      "pnpm exec playwright test --grep login",
      "cd app && npx playwright test",
      "yarn playwright test",
    ])
      expect(isPlaywrightTestCommand(command)).toBe(true);
    for (const command of [
      "npx playwright install chromium",
      "npx playwright codegen",
      "grep -r playwright tests/",
    ])
      expect(isPlaywrightTestCommand(command)).toBe(false);
  });

  it.skipIf(process.platform === "win32")(
    "accepts the real path of an app folder reached through a symlink",
    async () => {
      const real = path.join(root, "real", "linked-app");
      await mkdir(path.join(real, ".git"), { recursive: true });
      await writeFile(path.join(real, ".env"), "TOKEN=secret-value\n");
      await symlink(path.join(root, "real"), path.join(root, "link"));
      workspace.appPath = path.join(root, "link", "linked-app");
      // Claude Code reports the real path as its working folder.
      const cwd = await realpath(real);
      expect(
        await refusal("Write", { file_path: path.join(cwd, "src", "a.ts") }),
      ).toBeUndefined();
      expect(
        await refusal("Write", { file_path: path.join(cwd, ".git", "config") }),
      ).toMatch(/Git metadata/i);
      const env = await refusal("Read", { file_path: path.join(cwd, ".env") });
      expect(env).toMatch(/redacted/);
      expect(env).not.toContain("secret-value");
    },
  );

  it.skipIf(process.platform === "win32")(
    "checks a search of a symlinked app's real path as Claude wrote it",
    async () => {
      const real = path.join(root, "source", "project");
      await mkdir(real, { recursive: true });
      await writeFile(path.join(real, ".env"), "API_KEY=sk_real_path_1\n");
      await symlink(real, path.join(root, "apps", "my-app"));
      workspace.appPath = path.join(root, "apps", "my-app");
      // The glob hides the app's own spelling, not the real one.
      const search = await refusal("Grep", {
        pattern: "API_KEY",
        path: await realpath(real),
        glob: "!**/my-app/**",
        output_mode: "content",
      });
      expect(search).toMatch(/did not run this search/);
      expect(search).not.toContain("sk_real_path_1");
      // A relative or missing path starts in the real folder too.
      for (const relative of [{}, { path: "." }]) {
        const from = await refusal("Grep", {
          pattern: "API_KEY",
          glob: "!**/my-app/**",
          output_mode: "content",
          ...relative,
        });
        expect(from).toMatch(/did not run this search/);
        expect(from).not.toContain("sk_real_path_1");
      }
    },
  );

  it.skipIf(process.platform === "win32")(
    "shows nothing of a file Claude may not read through a .env link",
    async () => {
      const plan = path.join(root, "apps", "ref", ".dyad", "plan.md");
      const outside = path.join(root, "notes.md");
      await writeFile(plan, "# Private heading\n");
      await writeFile(outside, "# Private heading\n");
      await symlink(plan, path.join(workspace.appPath, ".env"));
      await symlink(outside, path.join(workspace.appPath, ".env.local"));
      const internal = await refusal("Read", { file_path: ".env" });
      expect(internal).toMatch(/\.dyad\/ paths from referenced apps/);
      expect(internal).not.toContain("Private heading");
      const other = await refusal("Read", { file_path: ".env.local" });
      expect(other).toMatch(OUTSIDE);
      expect(other).not.toContain("Private heading");
    },
  );

  // This file system is case-sensitive, like a Mac volume formatted that way.
  it.skipIf(process.platform !== "linux")(
    "does not treat a sibling that differs in case as a symlinked app's own folder",
    async () => {
      const real = path.join(root, "source", "Client");
      const sibling = path.join(root, "source", "client");
      await mkdir(real, { recursive: true });
      await mkdir(sibling, { recursive: true });
      await symlink(real, path.join(root, "apps", "alias"));
      workspace = {
        ...workspace,
        appPath: path.join(root, "apps", "alias"),
        otherAppPaths: [sibling],
        referencedApps: new Map(),
      };
      const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
      Object.defineProperty(process, "platform", { value: "darwin" });
      try {
        expect(
          await refusal("Write", { file_path: path.join(sibling, "x.ts") }),
        ).toMatch(/different Dyad app/);
        expect(
          await refusal("Write", { file_path: path.join(real, "x.ts") }),
        ).toBeUndefined();
      } finally {
        Object.defineProperty(process, "platform", platform);
      }
    },
  );

  it("keeps the internal files of a referenced app that differs only in case private", async () => {
    const upper = path.join(root, "sources", "Client");
    const lower = path.join(root, "sources", "client");
    await mkdir(path.join(upper, ".dyad"), { recursive: true });
    await mkdir(path.join(lower, ".dyad"), { recursive: true });
    await writeFile(path.join(lower, ".dyad", "plan.md"), "private plan\n");
    workspace = {
      ...workspace,
      referencedApps: new Map([
        ["Client", upper],
        ["client", lower],
      ]),
      otherAppPaths: [upper, lower],
    };
    // A case-sensitive macOS volume, faked on Linux.
    const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
    Object.defineProperty(process, "platform", { value: "darwin" });
    try {
      const plan = path.join(lower, ".dyad", "plan.md");
      expect(await refusal("Read", { file_path: plan })).toBeDefined();
      expect(
        await refusal("Grep", { pattern: "private", path: lower }),
      ).toBeDefined();
    } finally {
      Object.defineProperty(process, "platform", platform);
    }
  });

  // Symlinks need extra privileges on Windows.
  it.skipIf(process.platform === "win32")(
    "follows symlinks inside the app like Dyad's own tools do",
    async () => {
      const app = workspace.appPath;
      await mkdir(path.join(app, ".git"), { recursive: true });
      await writeFile(path.join(app, ".git", "config"), "[core]");
      await writeFile(path.join(app, ".env"), "TOKEN=secret-value\n");
      await symlink(path.join(root, "apps", "other"), path.join(app, "other"));
      await symlink(path.join(app, ".git"), path.join(app, "meta"));
      await symlink(path.join(app, ".env"), path.join(app, "notes.txt"));
      // Into another app, including a file that does not exist yet.
      expect(await refusal("Write", { file_path: "other/hacked.txt" })).toMatch(
        /different Dyad app/,
      );
      // Git metadata through an innocent-looking name.
      expect(await refusal("Read", { file_path: "meta/config" })).toMatch(
        /Git metadata/i,
      );
      // .env values stay redacted.
      const env = await refusal("Read", { file_path: "notes.txt" });
      expect(env).toMatch(/redacted/);
      expect(env).not.toContain("secret-value");
      // A .env name pointing at a file with another name.
      await writeFile(path.join(app, "credentials"), "TOKEN=sk_linked_1\n");
      await symlink(
        path.join(app, "credentials"),
        path.join(app, ".env.local"),
      );
      for (const target of [".env.local", "notes.txt"]) {
        const search = await refusal("Grep", {
          pattern: "TOKEN",
          path: target,
          output_mode: "content",
        });
        expect(search).toMatch(/did not run this search/);
        expect(search).not.toMatch(/sk_linked_1|secret-value/);
      }
      // A folder outside the app, reached through a link.
      const outside = path.join(root, "outside");
      await mkdir(outside, { recursive: true });
      await writeFile(path.join(outside, ".env"), "TOKEN=sk_outside_1\n");
      await writeFile(path.join(outside, "notes.md"), "plain\n");
      await symlink(outside, path.join(app, "config"));
      for (const target of ["config/.env", "config"]) {
        const search = await refusal("Grep", {
          pattern: "TOKEN",
          path: target,
          output_mode: "content",
        });
        expect(search).toMatch(OUTSIDE);
        expect(search).not.toContain("sk_outside_1");
      }
      expect(await refusal("Read", { file_path: "config/notes.md" })).toMatch(
        OUTSIDE,
      );
    },
  );

  it("protects other apps where they are now after a move during the turn", async () => {
    const moved = path.join(root, "imported-new");
    await mkdir(moved, { recursive: true });
    await writeFile(path.join(moved, ".env"), "TOKEN=sk_moved_1\n");
    const renamed = path.join(root, "apps", "ref-renamed");
    await mkdir(path.join(renamed, ".dyad"), { recursive: true });
    await writeFile(path.join(renamed, ".dyad", "notes.md"), "internal");
    // Something else is put in the moved app's old folder.
    const old = path.join(root, "imported");
    await mkdir(old, { recursive: true });
    await writeFile(path.join(old, ".env"), "TOKEN=sk_old_1\n");
    const others = workspace.otherAppPaths;
    workspace = {
      ...workspace,
      otherAppPaths: [...others, old],
      currentAppPaths: async () => ({
        referencedApps: new Map([["ref", renamed]]),
        otherAppPaths: [...others, moved],
      }),
    };
    for (const [folder, secret] of [
      [moved, "sk_moved_1"],
      [old, "sk_old_1"],
    ]) {
      const dotenv = await refusal("Read", {
        file_path: path.join(folder, ".env"),
      });
      expect(dotenv).toBeDefined();
      expect(dotenv).not.toContain(secret);
    }
    expect(
      await refusal("Read", {
        file_path: path.join(renamed, ".dyad", "notes.md"),
      }),
    ).toBeDefined();
  });

  it.skipIf(process.platform === "win32")(
    "checks a Grep through a linked folder with the path Claude wrote",
    async () => {
      const app = workspace.appPath;
      await mkdir(path.join(app, "private"), { recursive: true });
      await writeFile(path.join(app, "private", ".env"), "API_KEY=sk_dir_1\n");
      await symlink(path.join(app, "private"), path.join(app, "config-link"));
      // The glob names the link, so it only matches the path as written.
      const search = await refusal("Grep", {
        pattern: "API_KEY",
        path: "config-link",
        glob: "**/config-link/**",
        output_mode: "content",
      });
      expect(search).toMatch(/did not run this search/);
      expect(search).not.toContain("sk_dir_1");
    },
  );

  it.skipIf(process.platform === "win32")(
    "redacts an uploaded .env file when the uploads folder is a link",
    async () => {
      // .dyad/media -> ../uploads, so the file's real path has no .dyad/media.
      const uploads = path.join(workspace.appPath, "uploads");
      await mkdir(uploads, { recursive: true });
      await writeFile(path.join(uploads, "abc123"), "API_KEY=sk_media_link\n");
      await symlink(uploads, getDyadMediaDir(workspace.appPath));
      await appendAttachmentManifestEntries(workspace.appPath, [
        {
          logicalName: ".env",
          originalName: ".env",
          storedFileName: "abc123",
          mimeType: "text/plain",
          sizeBytes: 22,
          createdAt: new Date().toISOString(),
        },
      ]);
      const read = await refusal("Read", { file_path: "uploads/abc123" });
      expect(read).toMatch(/Dyad keeps .env values out/);
      expect(read).not.toContain("sk_media_link");
      const search = await refusal("Grep", {
        pattern: "API_KEY",
        path: "uploads",
        output_mode: "content",
      });
      expect(search).toMatch(/did not run this search/);
      expect(search).not.toContain("sk_media_link");
    },
  );

  it.skipIf(process.platform === "win32")(
    "redacts another app's .env upload stored in a folder of this app",
    async () => {
      // The other app's .dyad/media links into this app's uploads folder.
      const uploads = path.join(workspace.appPath, "uploads");
      const other = path.join(root, "apps", "other");
      await mkdir(uploads, { recursive: true });
      await mkdir(path.join(other, ".dyad"), { recursive: true });
      await writeFile(path.join(uploads, "def456"), "API_KEY=sk_shared_1\n");
      await symlink(uploads, getDyadMediaDir(other));
      await appendAttachmentManifestEntries(other, [
        {
          logicalName: ".env",
          originalName: ".env",
          storedFileName: "def456",
          mimeType: "text/plain",
          sizeBytes: 20,
          createdAt: new Date().toISOString(),
        },
      ]);
      const read = await refusal("Read", { file_path: "uploads/def456" });
      expect(read).toMatch(/Dyad keeps .env values out/);
      expect(read).not.toContain("sk_shared_1");
    },
  );

  it.skipIf(process.platform === "win32")(
    "redacts an uploaded .env file reached through a linked folder",
    async () => {
      const media = getDyadMediaDir(workspace.appPath);
      await mkdir(media, { recursive: true });
      await writeFile(path.join(media, "abc123"), "API_KEY=sk_linked_upload\n");
      await appendAttachmentManifestEntries(workspace.appPath, [
        {
          logicalName: ".env",
          originalName: ".env",
          storedFileName: "abc123",
          mimeType: "text/plain",
          sizeBytes: 24,
          createdAt: new Date().toISOString(),
        },
      ]);
      await symlink(media, path.join(workspace.appPath, "uploads"));
      const search = await refusal("Grep", {
        pattern: "API_KEY",
        path: "uploads",
        output_mode: "content",
      });
      expect(search).toMatch(/did not run this search/);
      expect(search).not.toContain("sk_linked_upload");
    },
  );

  it("keeps .env values out of Grep, which searches hidden files", async () => {
    await mkdir(path.join(workspace.appPath, "src"), { recursive: true });
    await writeFile(
      path.join(workspace.appPath, ".env"),
      "SUPABASE_KEY=sk_secret_1\nPUBLIC_NAME=demo\n",
    );
    await writeFile(
      path.join(workspace.appPath, "src", "a.ts"),
      'const key = "SUPABASE_KEY";\n',
    );
    for (const input of [
      { pattern: "SUPABASE" },
      { pattern: "sk_secret", path: "." },
      { pattern: "supabase", "-i": true },
      { pattern: ".", path: ".env" },
    ]) {
      const reason = await refusal("Grep", input);
      expect(reason).toMatch(/did not run this search/);
      expect(reason).toContain('add "!**/.env*" to the glob');
      expect(reason).not.toContain("sk_secret_1");
    }
    // Searches that cannot show a .env line run as usual.
    for (const input of [
      { pattern: "NOT_THERE" },
      { pattern: "SUPABASE", glob: "!**/.env*" },
      { pattern: "SUPABASE", glob: "*.ts" },
      { pattern: "SUPABASE", type: "ts" },
      { pattern: "SUPABASE", path: "src" },
    ])
      expect(await refusal("Grep", input)).toBeUndefined();
  });

  it("checks Grep patterns that only ripgrep understands, and whole quoted values", async () => {
    await writeFile(
      path.join(workspace.appPath, ".env"),
      'API_KEY=sk_plain_9\nSECRET="first\n#private-token-fragment\nlast"\n',
    );
    const posix = await refusal("Grep", { pattern: "[[:alpha:]]+_KEY" });
    expect(posix).toMatch(/did not run this search/);
    expect(posix).not.toContain("sk_plain_9");
    const quoted = await refusal("Grep", { pattern: "private-token-fragment" });
    expect(quoted).toMatch(/did not run this search/);
    expect(quoted).not.toContain("private-token-fragment");
  });

  it("refuses a Grep that ripgrep cannot run", async () => {
    expect(await refusal("Grep", { pattern: "(" })).toMatch(
      /could not check which files this search matches/,
    );
  });

  it("follows ripgrep's own glob and file type rules", async () => {
    await writeFile(
      path.join(workspace.appPath, ".env"),
      "API_KEY=sk_glob_1\n",
    );
    await writeFile(
      path.join(workspace.appPath, ".env.json"),
      '{"API_KEY": "sk_json_1"}\n',
    );
    for (const input of [
      // ripgrep's "*" matches dotfiles; Node's glob matching does not.
      { pattern: "API_KEY", glob: "*" },
      { pattern: "API_KEY", type: "json" },
      // A file named outright is searched whatever its type or glob.
      { pattern: "API_KEY", path: ".env", type: "ts" },
      // Claude Code splits globs on commas and spaces.
      { pattern: "API_KEY", glob: "*.ts,.env" },
      { pattern: "API_KEY", glob: "{*.ts,*.js},.env" },
    ]) {
      const reason = await refusal("Grep", input);
      expect(reason).toMatch(/did not run this search/);
      expect(reason).not.toMatch(/sk_glob_1|sk_json_1/);
    }
  });

  it("keeps Git metadata out of Grep when the glob brings it back", async () => {
    const gitDir = path.join(workspace.appPath, ".git");
    await mkdir(gitDir, { recursive: true });
    await writeFile(
      path.join(gitDir, "config"),
      "url = https://user:ghp_secret_1@github.com/a/b\n",
    );
    // Claude Code's "!.git" comes before the call's globs, and a later glob wins.
    const reason = await refusal("Grep", { pattern: "ghp_", glob: "*" });
    expect(reason).toMatch(/Git metadata/);
    expect(reason).not.toContain("ghp_secret_1");
    expect(
      await refusal("Grep", { pattern: "ghp_", glob: "* !.git" }),
    ).toBeUndefined();
    expect(await refusal("Grep", { pattern: "ghp_" })).toBeUndefined();
  });

  it("keeps a referenced app's internal files out of Grep", async () => {
    const ref = path.join(root, "apps", "ref");
    await writeFile(path.join(ref, ".dyad", "notes.md"), "private plan\n");
    expect(
      await refusal("Grep", {
        pattern: "private",
        path: ref,
        glob: "**/.dyad/**",
      }),
    ).toMatch(/\.dyad/);
    expect(
      await refusal("Grep", { pattern: "nothing-matches", path: ref }),
    ).toBeUndefined();
  });

  it("reads only the app and referenced apps, as Dyad's own tools do", async () => {
    const other = path.join(root, "apps", "other");
    await writeFile(path.join(other, ".env"), "OTHER_KEY=sk_other_1\n");
    await writeFile(path.join(other, "a.ts"), "OTHER_KEY\n");
    for (const [tool, input] of [
      ["Read", { file_path: path.join(other, ".env") }],
      ["Read", { file_path: path.join(other, "a.ts") }],
      ["Read", { file_path: path.join(root, "home", ".ssh", "id_rsa") }],
      ["Grep", { pattern: "OTHER_KEY", path: ".." }],
      ["Glob", { pattern: "*", path: other }],
      ["Glob", { pattern: path.join(other, "*") }],
      ["Glob", { pattern: "../other/*" }],
      ["Glob", { pattern: "src/**/../../../other/*" }],
    ] as const) {
      const reason = await refusal(tool, input);
      expect(reason).toMatch(OUTSIDE);
      expect(reason).not.toContain("sk_other_1");
    }
    expect(await refusal("Glob", { pattern: "src/**/*.ts" })).toBeUndefined();
    expect(
      await refusal("Glob", { pattern: path.join(workspace.appPath, "*") }),
    ).toBeUndefined();
  });

  it.runIf(process.platform === "win32")(
    "refuses a Glob over a whole Windows drive",
    async () => {
      const drive = path.parse(root).root.slice(0, 2);
      expect(globBase(`${drive}/**/*.json`)).toBe(`${drive}\\`);
      for (const pattern of [`${drive}/**/*.json`, `${drive}\\**\\*.json`])
        expect(await refusal("Glob", { pattern })).toMatch(OUTSIDE);
    },
  );

  it("reads the user's skills and this session's saved output", async () => {
    const config = path.join(root, "claude-config");
    const dotfiles = path.join(root, "dotfiles", "skills");
    await mkdir(dotfiles, { recursive: true });
    await mkdir(config, { recursive: true });
    await writeFile(path.join(dotfiles, "notes.md"), "skill\n");
    if (process.platform !== "win32")
      await symlink(dotfiles, path.join(config, "skills"));
    workspace = {
      ...workspace,
      claudeConfigDir: config,
      claudeSessionId: () => "session-1",
    };
    const saved = (session: string) =>
      path.join(config, "projects", "-apps-current", session, "tool-results");
    expect(
      await refusal("Read", {
        file_path: path.join(saved("session-1"), "a.txt"),
      }),
    ).toBeUndefined();
    expect(
      await refusal("Read", {
        file_path: path.join(saved("session-2"), "a.txt"),
      }),
    ).toMatch(OUTSIDE);
    expect(
      await refusal("Read", {
        file_path: path.join(config, ".credentials.json"),
      }),
    ).toMatch(OUTSIDE);
    if (process.platform !== "win32") {
      expect(
        await refusal("Read", {
          file_path: path.join(config, "skills", "notes.md"),
        }),
      ).toBeUndefined();
      // Only skills and plugins may lead elsewhere through a link.
      await mkdir(saved("session-1"), { recursive: true });
      await symlink(
        path.join(root, "apps", "other"),
        path.join(saved("session-1"), "link"),
      );
      expect(
        await refusal("Read", {
          file_path: path.join(saved("session-1"), "link", "a.ts"),
        }),
      ).toMatch(OUTSIDE);
    }
  });

  it("checks a path under ~ where the tool will look", async () => {
    // Claude Code expands Read's ~ before Dyad sees it, but not Grep's path.
    vi.spyOn(os, "homedir").mockReturnValue(root);
    try {
      const other = path.join(root, "apps", "other");
      await writeFile(path.join(other, ".env"), "OTHER_KEY=sk_tilde_1\n");
      const search = await refusal("Grep", {
        pattern: "OTHER_KEY",
        path: "~/apps/other",
        output_mode: "content",
      });
      expect(search).toMatch(OUTSIDE);
      expect(search).not.toContain("sk_tilde_1");
      expect(
        await refusal("Grep", { pattern: "x", path: "~/apps/current" }),
      ).toBeUndefined();
      expect(await refusal("Glob", { pattern: "~/apps/other/*" })).toMatch(
        OUTSIDE,
      );
      expect(
        await refusal("Write", { file_path: "~/apps/other/x.ts", content: "" }),
      ).toMatch(/different Dyad app/);
      expect(
        await refusal("Write", {
          file_path: "~/apps/current/x.ts",
          content: "",
        }),
      ).toBeUndefined();
    } finally {
      vi.restoreAllMocks();
    }
  });

  it("refuses Grep searches of a folder that contains the app", async () => {
    await writeFile(path.join(workspace.appPath, ".env"), "API_KEY=sk_up_1\n");
    const parent = await refusal("Grep", {
      pattern: "API_KEY",
      path: "..",
      output_mode: "content",
    });
    expect(parent).toMatch(OUTSIDE);
    expect(parent).not.toContain("sk_up_1");
  });

  it("checks multiline Grep patterns that span .env lines", async () => {
    await writeFile(
      path.join(workspace.appPath, ".env"),
      "API_KEY=sk_multi_1\nNAME=x\n",
    );
    const result = await refusal("Grep", {
      pattern: "API_KEY=.*\\nNAME=",
      multiline: true,
    });
    expect(result).toMatch(/did not run this search/);
    expect(result).not.toContain("sk_multi_1");
    expect(
      await refusal("Grep", { pattern: "NAME=.*\\nAPI_KEY", multiline: true }),
    ).toBeUndefined();
  });

  it("redacts an uploaded .env file stored under a hash name", async () => {
    const app = workspace.appPath;
    const media = getDyadMediaDir(app);
    await mkdir(media, { recursive: true });
    await writeFile(path.join(media, "abc123"), "API_KEY=sk_upload_1\n");
    await writeFile(path.join(media, "def456.txt"), "notes\n");
    await appendAttachmentManifestEntries(app, [
      {
        logicalName: ".env",
        originalName: ".env",
        storedFileName: "abc123",
        mimeType: "text/plain",
        sizeBytes: 20,
        createdAt: new Date().toISOString(),
      },
      {
        logicalName: "notes.txt",
        originalName: "notes.txt",
        storedFileName: "def456.txt",
        mimeType: "text/plain",
        sizeBytes: 6,
        createdAt: new Date().toISOString(),
      },
    ]);
    const read = await refusal("Read", {
      file_path: path.join(media, "abc123"),
    });
    expect(read).toMatch(/values redacted/);
    expect(read).not.toContain("sk_upload_1");
    const search = await refusal("Grep", { pattern: "API", path: media });
    expect(search).toMatch(/did not run this search/);
    expect(search).not.toContain("sk_upload_1");
    expect(
      await refusal("Read", { file_path: path.join(media, "def456.txt") }),
    ).toBeUndefined();
    // Another app's uploads, imported from outside the apps folder.
    const imported = getDyadMediaDir(path.join(root, "elsewhere", "imported"));
    await mkdir(imported, { recursive: true });
    await writeFile(path.join(imported, "abc123"), "API_KEY=sk_upload_2\n");
    for (const [tool, input] of [
      ["Read", { file_path: path.join(imported, "abc123") }],
      ["Grep", { pattern: "API", path: imported }],
    ] as const) {
      const reason = await refusal(tool, input);
      expect(reason).toMatch(OUTSIDE);
      expect(reason).not.toContain("sk_upload_2");
    }
  });

  it.skipIf(process.platform === "win32")(
    "checks a relative path from the app's real folder, as the CLI does",
    async () => {
      // The app folder is a link to the project; the project has a sibling
      // with the app's folder name.
      const project = path.join(root, "source", "project");
      const sibling = path.join(root, "source", "linked");
      await mkdir(path.join(project, "src"), { recursive: true });
      await mkdir(sibling, { recursive: true });
      await writeFile(path.join(sibling, ".env"), "API_KEY=sk_sibling_1\n");
      const app = path.join(root, "apps", "linked");
      await symlink(project, app);
      workspace = {
        ...workspace,
        appPath: app,
        otherAppPaths: [...workspace.otherAppPaths, sibling],
      };
      const search = await refusal("Grep", {
        pattern: "API_KEY",
        path: "../linked",
        output_mode: "content",
      });
      expect(search).toMatch(OUTSIDE);
      expect(search).not.toContain("sk_sibling_1");
      expect(
        await refusal("Grep", { pattern: "x", path: "src" }),
      ).toBeUndefined();
    },
  );

  it.skipIf(process.platform === "win32")(
    "checks a relative path when the apps folder is reached through a link",
    async () => {
      // Like a macOS temp folder, reached through /var -> /private/var.
      const via = path.join(root, "via");
      await symlink(path.join(root, "apps"), via);
      workspace = {
        ...workspace,
        appPath: path.join(via, "current"),
        otherAppPaths: [path.join(via, "other")],
        appsRoot: via,
      };
      expect(
        await refusal("Write", { file_path: "../other/index.ts" }),
      ).toMatch(/different Dyad app/);
      workspace = {
        ...workspace,
        appPath: path.join(via, "current", "web"),
        repairRepositoryPath: path.join(via, "current"),
      };
      expect(
        await refusal("Edit", { file_path: "../package-lock.json" }),
      ).toBeUndefined();
    },
  );

  it("refuses edits anywhere outside the app", async () => {
    expect(
      await refusal("Write", { file_path: path.join(root, "notes.txt") }),
    ).toMatch(/outside the app/);
    // A folder named like ".." inside the app is still inside it.
    expect(
      await refusal("Write", { file_path: "..cache/x.txt" }),
    ).toBeUndefined();
  });

  it("redacts a referenced app's .env too", async () => {
    await writeFile(
      path.join(root, "apps", "ref", ".env"),
      "TOKEN=ref_secret\n",
    );
    const reason = await refusal("Read", {
      file_path: path.join(root, "apps", "ref", ".env"),
    });
    expect(reason).toContain("TOKEN=[redacted]");
    expect(reason).not.toContain("ref_secret");
  });

  it.skipIf(process.platform === "win32")(
    "follows a symlink to a file that does not exist yet",
    async () => {
      await symlink(
        path.join(root, "apps", "other", "src", "new.ts"),
        path.join(workspace.appPath, "link"),
      );
      expect(await refusal("Write", { file_path: "link" })).toMatch(
        /different Dyad app/,
      );
    },
  );

  describe("in a chat worktree", () => {
    let original: string;
    let worktrees: string;
    beforeEach(async () => {
      // The app was imported in place, outside the apps folder; worktrees
      // live in Dyad's data folder.
      original = path.join(root, "projects", "shop");
      worktrees = path.join(root, "userData", "chat-workspaces");
      await mkdir(path.join(original, ".git"), { recursive: true });
      await writeFile(
        path.join(original, ".env"),
        "STRIPE_KEY=sk_live_original\n",
      );
      const turnTree = path.join(worktrees, "app-1", "chat-7-abc");
      await mkdir(turnTree, { recursive: true });
      await mkdir(path.join(worktrees, "app-1", "chat-8-def"), {
        recursive: true,
      });
      await writeFile(
        path.join(worktrees, "app-1", "chat-8-def", ".env"),
        "STRIPE_KEY=sk_live_copy\n",
      );
      workspace = {
        ...workspace,
        appPath: turnTree,
        appsRoot: path.join(root, "apps"),
        originalAppPath: original,
        chatWorkspacesRoot: worktrees,
      };
    });

    it("edits only the chat's own worktree", async () => {
      expect(
        await refusal("Edit", { file_path: "src/App.tsx" }),
      ).toBeUndefined();
      expect(
        await refusal("Write", {
          file_path: path.join(original, "src/App.tsx"),
        }),
      ).toMatch(/its own copy of the app at .*chat-7-abc/);
      expect(
        await refusal("Edit", {
          file_path: path.join(worktrees, "app-1", "chat-8-def", "a.ts"),
        }),
      ).toMatch(/another chat's copy/);
    });

    it("can edit above a nested app while Dyad repairs a merge", async () => {
      workspace = {
        ...workspace,
        appPath: path.join(workspace.appPath, "web"),
        repairRepositoryPath: workspace.appPath,
      };
      expect(
        await refusal("Edit", { file_path: "../package-lock.json" }),
      ).toBeUndefined();
    });

    it("keeps the app's Git metadata and .env values out, in every copy", async () => {
      expect(
        await refusal("Read", {
          file_path: path.join(original, ".git", "worktrees", "chat-7", "HEAD"),
        }),
      ).toMatch(OUTSIDE);
      expect(await refusal("Write", { file_path: ".git" })).toMatch(
        /Git metadata/,
      );
      expect(await refusal("Read", { file_path: ".git" })).toMatch(
        /Git metadata/,
      );
      for (const env of [
        path.join(original, ".env"),
        path.join(worktrees, "app-1", "chat-8-def", ".env"),
      ]) {
        const reason = await refusal("Read", { file_path: env });
        expect(reason).toMatch(OUTSIDE);
        expect(reason).not.toContain("sk_live");
      }
    });

    it("reads only its own worktree in Dyad's data folder, and the app's uploads", async () => {
      const userData = path.dirname(worktrees);
      const key = path.join(userData, "coolify_deploy_keys", "repo");
      await mkdir(path.dirname(key), { recursive: true });
      await writeFile(key, "-----BEGIN OPENSSH PRIVATE KEY-----\n");
      await writeFile(path.join(workspace.appPath, "a.ts"), "PRIVATE KEY\n");
      const upload = path.join(getDyadMediaDir(original), "abc.png");
      await mkdir(path.dirname(upload), { recursive: true });
      await writeFile(upload, "png");

      for (const [tool, input] of [
        ["Read", { file_path: key }],
        ["Glob", { pattern: "*", path: path.dirname(key) }],
        ["Grep", { pattern: "PRIVATE KEY", path: root }],
        ["Read", { file_path: path.join(original, "src", "App.tsx") }],
        [
          "Read",
          { file_path: path.join(worktrees, "app-1", "chat-8-def", "a.ts") },
        ],
      ] as const)
        expect(await refusal(tool, input)).toMatch(OUTSIDE);
      expect(await refusal("Read", { file_path: "a.ts" })).toBeUndefined();
      expect(await refusal("Grep", { pattern: "PRIVATE KEY" })).toBeUndefined();
      // Uploads stay in the app's own folder while the chat works in a copy.
      expect(await refusal("Read", { file_path: upload })).toBeUndefined();
    });

    it.skipIf(process.platform === "win32")(
      "follows a symlink in the worktree back to the app's folder",
      async () => {
        await symlink(original, path.join(workspace.appPath, "main"));
        expect(
          await refusal("Write", { file_path: "main/src/App.tsx" }),
        ).toMatch(/its own copy of the app/);
      },
    );
  });

  it("compares paths case-insensitively where the file system does", () => {
    expect(
      isInside("/Users/a/Apps/Other/x.ts", "/users/a/apps/other", "darwin"),
    ).toBe(true);
    expect(isInside("/home/a/Apps/x.ts", "/home/a/apps", "linux")).toBe(false);
    expect(
      isInside("C:\\Users\\A\\Apps\\x.ts", "c:\\users\\a\\apps", "win32"),
    ).toBe(true);
  });

  // This file system is case-sensitive, like a Mac volume formatted that way.
  it.skipIf(process.platform !== "linux")(
    "keeps apps apart that differ only in case on a case-sensitive Mac volume",
    async () => {
      const current = path.join(root, "apps", "Client");
      const other = path.join(root, "apps", "client");
      await mkdir(current, { recursive: true });
      await mkdir(other, { recursive: true });
      workspace = {
        ...workspace,
        appPath: current,
        otherAppPaths: [other],
        referencedApps: new Map(),
      };
      const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
      Object.defineProperty(process, "platform", { value: "darwin" });
      try {
        expect(
          await refusal("Write", { file_path: path.join(other, "x.ts") }),
        ).toMatch(/different Dyad app/);
        expect(
          await refusal("Write", { file_path: path.join(current, "x.ts") }),
        ).toBeUndefined();
      } finally {
        Object.defineProperty(process, "platform", platform);
      }
    },
  );

  it.skipIf(process.platform !== "linux")(
    "keeps apps apart whose folder names have no letters on a case-sensitive Mac volume",
    async () => {
      const current = path.join(root, "apps", "Client", "123");
      const other = path.join(root, "apps", "client", "123");
      await mkdir(current, { recursive: true });
      await mkdir(other, { recursive: true });
      workspace = {
        ...workspace,
        appPath: current,
        otherAppPaths: [other],
        referencedApps: new Map(),
      };
      const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
      Object.defineProperty(process, "platform", { value: "darwin" });
      try {
        expect(
          await refusal("Write", { file_path: path.join(other, "x.ts") }),
        ).toMatch(/different Dyad app/);
        expect(
          await refusal("Write", { file_path: path.join(current, "x.ts") }),
        ).toBeUndefined();
      } finally {
        Object.defineProperty(process, "platform", platform);
      }
    },
  );

  it.skipIf(process.platform !== "linux")(
    "accepts the app's own path in another case on a default Mac volume",
    async () => {
      const current = path.join(root, "apps", "Client");
      await mkdir(current, { recursive: true });
      // The swapped-case name reaching the same folder is what a
      // case-insensitive volume looks like.
      await symlink(current, path.join(root, "apps", "cLIENT"));
      workspace = { ...workspace, appPath: current };
      const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
      Object.defineProperty(process, "platform", { value: "darwin" });
      try {
        expect(
          await refusal("Write", {
            file_path: path.join(root, "apps", "cLIENT", "x.ts"),
          }),
        ).toBeUndefined();
      } finally {
        Object.defineProperty(process, "platform", platform);
      }
    },
  );
});
