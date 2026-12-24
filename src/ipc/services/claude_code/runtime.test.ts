import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  claudeArguments,
  claudeEnvironment,
  nativeClaudeEnvironment,
  nativeToolsDeniedByClaudeSettings,
  restrictedClaudeSettings,
  wholeToolRule,
} from "./runtime";
import {
  assistantAttribution,
  executionBackendForModel,
} from "@/shared/execution_backend";

describe("Claude Code execution policy", () => {
  it("uses explicit session IDs, real tool restrictions and no fallback", () => {
    const args = claudeArguments({
      cwd: "/app",
      prompt: "untrusted prompt",
      model: "sonnet",
      sessionId: "session",
      resume: true,

      mcpConfigPath: "/private-config",
    });
    expect(args).toContain("--restricted");
    expect(args[args.indexOf("--resume") + 1]).toBe("session");
    expect(args[args.indexOf("--tools") + 1]).toBe("");
    expect(args).not.toContain("--continue");
    expect(args).not.toContain("--fallback-model");
    expect(args).not.toContain("untrusted prompt");
    expect(args).not.toContain("--bare");
  });
  it("gives a Dyad-tools turn its settings as a file, which can hold a key", () => {
    const args = claudeArguments({
      cwd: "/app",
      prompt: "p",
      model: "sonnet",
      sessionId: "s",
      resume: false,
      mcpConfigPath: "/mcp.json",
      restrictedSettingsPath: "/private/settings.json",
    });
    expect(args).toContain("--restricted");
    expect(args[args.indexOf("--settings") + 1]).toBe("/private/settings.json");
  });
  it("passes on only the sign-in from the user's Claude Code settings", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "dyad-claude-config-"));
    const restricted = {
      disableAllHooks: true,
      enabledPlugins: {},
      autoMemoryEnabled: false,
    };
    try {
      expect(await restrictedClaudeSettings(directory)).toEqual(restricted);
      const file = path.join(directory, "settings.json");
      await writeFile(file, "not json");
      expect(await restrictedClaudeSettings(directory)).toEqual(restricted);
      await writeFile(
        file,
        JSON.stringify({
          apiKeyHelper: "get-key",
          env: {
            ANTHROPIC_API_KEY: "key",
            CLAUDE_CODE_USE_BEDROCK: "1",
            AWS_PROFILE: "work",
            NODE_OPTIONS: "--require evil.js",
            CLAUDE_CODE_USE_POWERSHELL_TOOL: "1",
          },
          disableAllHooks: false,
          hooks: { PreToolUse: [] },
          enabledPlugins: { "a@b": true },
          permissions: { allow: ["Bash"] },
        }),
      );
      expect(await restrictedClaudeSettings(directory)).toEqual({
        ...restricted,
        apiKeyHelper: "get-key",
        env: {
          ANTHROPIC_API_KEY: "key",
          CLAUDE_CODE_USE_BEDROCK: "1",
          AWS_PROFILE: "work",
        },
      });
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
  it("does not inherit API authentication, CLI hooks or arbitrary environment", () => {
    expect(
      claudeEnvironment({
        HOME: "/home",
        PATH: "/bin",
        ANTHROPIC_API_KEY: "unused",
        CLAUDE_CODE_OAUTH_TOKEN: "unused",
        ANTHROPIC_BASE_URL: "unused",
        NODE_OPTIONS: "unused",
      }),
    ).toEqual({ HOME: "/home", PATH: "/bin" });
  });
  it("keeps the user's own Claude Code opt-outs and config location", () => {
    expect(
      claudeEnvironment({
        PATH: "/bin",
        DISABLE_TELEMETRY: "1",
        DISABLE_AUTOUPDATER: "1",
        CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
        CLAUDE_CONFIG_DIR: "/home/u/.claude-work",
        CLAUDE_CODE_OAUTH_TOKEN: "unused",
      }),
    ).toEqual({
      PATH: "/bin",
      DISABLE_TELEMETRY: "1",
      DISABLE_AUTOUPDATER: "1",
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
      CLAUDE_CONFIG_DIR: "/home/u/.claude-work",
    });
  });
  it("gives native turns the user's shell setup without secrets", () => {
    const env = nativeClaudeEnvironment({
      PATH: "/bin",
      HTTPS_PROXY: "http://proxy:8080",
      NODE_EXTRA_CA_CERTS: "/certs/corp.pem",
      SSH_AUTH_SOCK: "/tmp/agent.sock",
      ComSpec: "C:\\Windows\\system32\\cmd.exe",
      CLAUDE_CODE_GIT_BASH_PATH: "C:\\Git\\bin\\bash.exe",
      DISABLE_TELEMETRY: "1",
      ANTHROPIC_API_KEY: "secret",
      ANTHROPIC_BASE_URL: "https://elsewhere",
      OPENAI_API_KEY: "secret",
      DYAD_ENGINE_URL: "secret",
      NODE_OPTIONS: "--require=evil",
      CLAUDECODE: "1",
      CLAUDE_CODE_ENTRYPOINT: "cli",
      CLAUDE_CODE_SESSION_ID: "parent",
    });
    expect(env).toMatchObject({
      PATH: "/bin",
      HTTPS_PROXY: "http://proxy:8080",
      NODE_EXTRA_CA_CERTS: "/certs/corp.pem",
      SSH_AUTH_SOCK: "/tmp/agent.sock",
      ComSpec: "C:\\Windows\\system32\\cmd.exe",
      CLAUDE_CODE_GIT_BASH_PATH: "C:\\Git\\bin\\bash.exe",
      DISABLE_TELEMETRY: "1",
    });
    for (const key of [
      "ANTHROPIC_API_KEY",
      "ANTHROPIC_BASE_URL",
      "OPENAI_API_KEY",
      "DYAD_ENGINE_URL",
      "NODE_OPTIONS",
      "CLAUDECODE",
      "CLAUDE_CODE_ENTRYPOINT",
      "CLAUDE_CODE_SESSION_ID",
    ])
      expect(env).not.toHaveProperty(key);
  });
  it("runs Claude Code's subagents and Bash tasks within the turn", () => {
    // Background work would be stopped with the CLI before it reports back.
    expect(
      nativeClaudeEnvironment({ PATH: "/bin" })
        .CLAUDE_CODE_DISABLE_BACKGROUND_TASKS,
    ).toBe("1");
  });
  it("stops repository Git config from running commands on git status", () => {
    expect(nativeClaudeEnvironment({ PATH: "/bin" })).toMatchObject({
      GIT_CONFIG_COUNT: "1",
      GIT_CONFIG_KEY_0: "core.fsmonitor",
      GIT_CONFIG_VALUE_0: "false",
    });
    // The user's own command-line Git config entries are kept, not replaced.
    expect(
      nativeClaudeEnvironment({
        PATH: "/bin",
        GIT_CONFIG_COUNT: "1",
        GIT_CONFIG_KEY_0: "user.name",
        GIT_CONFIG_VALUE_0: "Ada",
      }),
    ).toMatchObject({
      GIT_CONFIG_COUNT: "2",
      GIT_CONFIG_KEY_0: "user.name",
      GIT_CONFIG_KEY_1: "core.fsmonitor",
      GIT_CONFIG_VALUE_1: "false",
    });
  });
  it("keeps persisted model attribution independent of current selection", () => {
    expect(assistantAttribution("claude-code", "resolved-model")).toBe(
      "Claude Code (resolved-model)",
    );
    expect(assistantAttribution("claude-code", null)).toBe(
      "Claude Code (model unavailable)",
    );
    expect(assistantAttribution("dyad", "existing-model")).toBe(
      "existing-model",
    );
    expect(executionBackendForModel({ provider: "anthropic" })).toBe("dyad");
    expect(executionBackendForModel({ provider: "claude-code" })).toBe(
      "claude-code",
    );
  });
});

describe("Claude Code settings that rule out native turns", () => {
  it("recognizes only rules that deny a whole tool", () => {
    expect(wholeToolRule("Bash")).toBe("Bash");
    expect(wholeToolRule("Edit(*)")).toBe("Edit");
    expect(wholeToolRule("Read(**)")).toBe("Read");
    expect(wholeToolRule("Bash(rm:*)")).toBeUndefined();
    expect(wholeToolRule("Read(./.env)")).toBeUndefined();
  });

  it("finds required tools the user's own and managed settings deny", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "dyad-claude-config-"));
    try {
      const configDir = path.join(root, "config");
      const managedDir = path.join(root, "ProgramData", "ClaudeCode");
      await mkdir(configDir);
      // Windows paths point every settings file into the temp folder, so the
      // test never reads this machine's own managed settings.
      const env = {
        Claude_Config_Dir: configDir,
        ProgramFiles: path.join(root, "ProgramFiles"),
        ProgramData: path.join(root, "ProgramData"),
      };
      // No settings file: nothing denied.
      expect(await nativeToolsDeniedByClaudeSettings(env, "win32")).toEqual([]);
      await writeFile(
        path.join(configDir, "settings.json"),
        JSON.stringify({
          permissions: {
            deny: ["Bash", "Edit(*)", "Bash(rm:*)", "WebFetch", 3],
          },
        }),
      );
      expect(
        (await nativeToolsDeniedByClaudeSettings(env, "win32")).sort(),
      ).toEqual(["Bash", "Edit"]);
      await writeFile(path.join(configDir, "settings.json"), "{ not json");
      expect(await nativeToolsDeniedByClaudeSettings(env, "win32")).toEqual([]);
      await mkdir(managedDir, { recursive: true });
      await writeFile(
        path.join(managedDir, "managed-settings.json"),
        JSON.stringify({ permissions: { deny: ["Read"] } }),
      );
      expect(await nativeToolsDeniedByClaudeSettings(env, "win32")).toEqual([
        "Read",
      ]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
