import { beforeEach, describe, expect, it, vi } from "vitest";
import { DyadError, DyadErrorKind } from "@/errors/dyad_error";
import type { AgentContext } from "@/pro/main/ipc/handlers/local_agent/tools/types";

const settings = vi.hoisted(() => ({
  agentToolConsents: {} as Record<string, string>,
}));
vi.mock("@/main/settings", () => ({ readSettings: () => settings }));
vi.mock("./workspace_rules", () => ({
  nativeToolRefusal: vi.fn(async () => undefined),
}));
const registry = vi.hoisted(() => ({
  request: vi.fn(() => "request-1"),
  park: vi.fn(async () => ({ kind: "agent-consent", decision: "accept" })),
}));
vi.mock("@/user_input/main", () => ({
  rememberUserInputSubscriber: vi.fn(),
  userInputRegistry: registry,
}));

import { createNativeControlHandler } from "./control_handler";
import { nativeToolRefusal } from "./workspace_rules";
import { nativeToolConsent } from "./consent_rules";
import { createNativeShellLocks, type NativeShellLocks } from "./shell_locks";

const requireConsent = vi.fn(async () => true);
const handler = (shellLocks?: NativeShellLocks) =>
  createNativeControlHandler({
    shellLocks,
    ctx: {
      chatId: 1,
      appPath: "/app",
      event: { sender: {} },
      requireConsent,
    } as unknown as AgentContext,
    workspace: {
      appId: 1,
      appPath: "/app",
      chatId: 1,
      enableAppBlueprint: false,
      referencedApps: new Map(),
      otherAppPaths: [],
    },
    mutations: { afterTool: vi.fn(async () => undefined) } as never,
  });
const signal = new AbortController().signal;
const preTool = (toolName: string, id = "toolu_1") => ({
  subtype: "hook_callback",
  callback_id: "dyad-pre-tool",
  tool_use_id: id,
  input: { tool_name: toolName, tool_input: { command: "ls" } },
});
const canUse = (toolName: string, id = "toolu_1") => ({
  subtype: "can_use_tool",
  tool_name: toolName,
  tool_use_id: id,
  input: { command: "ls" },
});

beforeEach(() => {
  settings.agentToolConsents = {};
  requireConsent.mockClear();
  requireConsent.mockResolvedValue(true);
  registry.request.mockClear();
});

describe("nativeToolConsent", () => {
  it("follows only the user's saved choice for the matching Dyad tool", () => {
    expect(nativeToolConsent("Bash", {})).toEqual({ kind: "allow" });
    // Dyad's web search asks by default, but only a saved choice applies.
    expect(nativeToolConsent("WebSearch", {})).toEqual({ kind: "allow" });
    expect(nativeToolConsent("Edit", { search_replace: "ask" })).toEqual({
      kind: "ask",
      dyadTool: "search_replace",
    });
    expect(nativeToolConsent("Bash", { run_shell: "never" }).kind).toBe("deny");
    expect(nativeToolConsent("Read", { run_shell: "never" })).toEqual({
      kind: "allow",
    });
  });

  it("applies the read, search and subagent settings to Claude Code's tools", () => {
    for (const [tool, dyadTool] of [
      ["Read", "read_file"],
      ["Grep", "grep"],
      ["Glob", "list_files"],
      ["LS", "list_files"],
      ["Task", "spawn_agent"],
      ["Agent", "spawn_agent"],
    ]) {
      expect(nativeToolConsent(tool, { [dyadTool]: "never" }).kind).toBe(
        "deny",
      );
      expect(nativeToolConsent(tool, { [dyadTool]: "ask" })).toEqual({
        kind: "ask",
        dyadTool,
      });
    }
  });
});

describe("saved Dyad approvals in native turns", () => {
  it("refuses a tool the user turned off in Dyad", async () => {
    settings.agentToolConsents = { run_shell: "never" };
    const answer = await handler()(preTool("Bash"), signal);
    expect(answer).toMatchObject({
      hookSpecificOutput: { permissionDecision: "deny" },
    });
  });

  it("asks on Dyad's own card for the Dyad tool, then allows", async () => {
    settings.agentToolConsents = { run_shell: "ask" };
    const answer = handler();
    expect(await answer(preTool("Bash"), signal)).toMatchObject({
      hookSpecificOutput: { permissionDecision: "ask" },
    });
    expect(await answer(canUse("Bash"), signal)).toEqual({
      behavior: "allow",
      updatedInput: { command: "ls" },
    });
    expect(requireConsent).toHaveBeenCalledWith(
      expect.objectContaining({ toolName: "run_shell" }),
    );
    // Not the generic Claude Code card.
    expect(registry.request).not.toHaveBeenCalled();
  });

  it("denies when the user declines", async () => {
    settings.agentToolConsents = { write_file: "ask" };
    requireConsent.mockResolvedValue(false);
    const answer = handler();
    await answer(preTool("Write"), signal);
    expect(await answer(canUse("Write"), signal)).toMatchObject({
      behavior: "deny",
    });
  });

  it("checks the workspace rules again once the user approves", async () => {
    settings.agentToolConsents = { write_file: "ask" };
    const answer = handler();
    await answer(preTool("Write"), signal);
    // A symlink was pointed at another app while the user decided.
    vi.mocked(nativeToolRefusal).mockResolvedValueOnce(
      "This file belongs to a different Dyad app.",
    );
    expect(await answer(canUse("Write"), signal)).toEqual({
      behavior: "deny",
      message: "This file belongs to a different Dyad app.",
    });
  });

  it.each([
    ["Write", "write_file", "This file belongs to a different Dyad app."],
    ["Bash", "run_shell", "Add packages with mcp__dyad__add_dependency."],
  ])(
    "refuses a %s call Dyad would refuse without asking first",
    async (tool, dyadTool, reason) => {
      settings.agentToolConsents = { [dyadTool]: "ask" };
      vi.mocked(nativeToolRefusal).mockResolvedValueOnce(reason);
      const answer = handler();
      expect(await answer(preTool(tool), signal)).toEqual({
        hookSpecificOutput: {
          hookEventName: "PreToolUse",
          permissionDecision: "deny",
          permissionDecisionReason: reason,
        },
      });
      expect(requireConsent).not.toHaveBeenCalled();
    },
  );

  it("applies the saved approval before a rule that shows file contents", async () => {
    const redacted = "Dyad keeps .env values out. Contents: API_KEY=[redacted]";
    for (const tool of ["Read", "Grep"]) {
      const dyadTool = tool === "Read" ? "read_file" : "grep";
      // "Never": no contents at all.
      settings.agentToolConsents = { [dyadTool]: "never" };
      vi.mocked(nativeToolRefusal).mockResolvedValue(redacted);
      const never = await handler()(preTool(tool), signal);
      expect(never).toMatchObject({
        hookSpecificOutput: { permissionDecision: "deny" },
      });
      expect(JSON.stringify(never)).not.toContain("API_KEY");
      // "Ask": the contents only after the user approves.
      settings.agentToolConsents = { [dyadTool]: "ask" };
      requireConsent.mockClear();
      const answer = handler();
      expect(await answer(preTool(tool), signal)).toMatchObject({
        hookSpecificOutput: { permissionDecision: "ask" },
      });
      expect(await answer(canUse(tool), signal)).toEqual({
        behavior: "deny",
        message: redacted,
      });
      expect(requireConsent).toHaveBeenCalledTimes(1);
      vi.mocked(nativeToolRefusal).mockReset();
      vi.mocked(nativeToolRefusal).mockResolvedValue(undefined);
    }
  });

  it("uses the latest setting when the approval request arrives", async () => {
    settings.agentToolConsents = { run_shell: "ask" };
    const answer = handler();
    await answer(preTool("Bash"), signal);
    settings.agentToolConsents = { run_shell: "never" };
    expect(await answer(canUse("Bash"), signal)).toMatchObject({
      behavior: "deny",
    });
    expect(requireConsent).not.toHaveBeenCalled();
  });

  it("leaves other approval requests on the generic Claude Code card", async () => {
    const answer = handler();
    expect(await answer(preTool("Bash"), signal)).toEqual({});
    expect(await answer(canUse("Bash", "toolu_2"), signal)).toMatchObject({
      behavior: "allow",
    });
    expect(registry.request).toHaveBeenCalledWith(
      expect.objectContaining({ toolName: "Claude Code: Bash" }),
    );
    expect(requireConsent).not.toHaveBeenCalled();
  });
});

describe("shell claims in native turns", () => {
  const setup = (acquire = vi.fn(async () => vi.fn())) => {
    const locks = createNativeShellLocks({ appId: 1 }, acquire);
    return { locks, acquire, answer: handler(locks) };
  };
  const postTool = (toolName: string, id = "toolu_1") => ({
    ...preTool(toolName, id),
    callback_id: "dyad-post-tool",
  });

  it("holds run_shell's claims while Bash runs, not for other tools", async () => {
    const { locks, acquire, answer } = setup();
    expect(await answer(preTool("Bash"), signal)).toEqual({});
    expect(locks.isHeld("toolu_1")).toBe(true);
    await answer(postTool("Bash"), signal);
    expect(locks.isHeld("toolu_1")).toBe(false);
    await answer(preTool("Edit", "toolu_2"), signal);
    expect(acquire).toHaveBeenCalledTimes(1);
  });

  it("refuses the command when the claims cannot be taken", async () => {
    const { answer } = setup(
      vi.fn(async () => {
        throw new DyadError(
          "Can't run shell commands while recording.",
          DyadErrorKind.Conflict,
        );
      }),
    );
    expect(await answer(preTool("Bash"), signal)).toMatchObject({
      hookSpecificOutput: {
        permissionDecision: "deny",
        permissionDecisionReason: "Can't run shell commands while recording.",
      },
    });
  });

  it("holds no claims while the user decides, then takes them", async () => {
    settings.agentToolConsents = { run_shell: "ask" };
    const { locks, answer } = setup();
    await answer(preTool("Bash"), signal);
    expect(locks.isHeld("toolu_1")).toBe(false);
    requireConsent.mockImplementation(async () => {
      expect(locks.isHeld("toolu_1")).toBe(false);
      return true;
    });
    expect(await answer(canUse("Bash"), signal)).toMatchObject({
      behavior: "allow",
    });
    expect(locks.isHeld("toolu_1")).toBe(true);
  });

  it("rechecks Git and releases claims after a failed command, not a failed edit", async () => {
    const afterTool = vi.fn(async () => "Dyad deployed hello.");
    const locks = createNativeShellLocks({ appId: 1 }, async () => vi.fn());
    const answer = createNativeControlHandler({
      ctx: { chatId: 1, appPath: "/app" } as unknown as AgentContext,
      workspace: {
        appId: 1,
        appPath: "/app",
        chatId: 1,
        enableAppBlueprint: false,
        referencedApps: new Map(),
        otherAppPaths: [],
      },
      mutations: { afterTool } as never,
      shellLocks: locks,
    });
    await answer(preTool("Bash"), signal);
    const failed = (toolName: string) => ({
      ...preTool(toolName),
      callback_id: "dyad-post-tool-failure",
    });
    expect(await answer(failed("Bash"), signal)).toEqual({
      hookSpecificOutput: {
        hookEventName: "PostToolUseFailure",
        additionalContext: "Dyad deployed hello.",
      },
    });
    expect(locks.isHeld("toolu_1")).toBe(false);
    expect(await answer(failed("Edit"), signal)).toEqual({});
    expect(afterTool).toHaveBeenCalledTimes(1);
    // The user's own MCP tool may have changed files too; Dyad's may not.
    await answer(failed("mcp__filesystem__write_file"), signal);
    await answer(failed("mcp__dyad__run_build"), signal);
    expect(afterTool).toHaveBeenCalledTimes(2);
    expect(afterTool).toHaveBeenLastCalledWith(
      "mcp__filesystem__write_file",
      { command: "ls" },
      { failed: true, signal },
    );
  });

  it("lets go while auto mode asks on the generic card", async () => {
    const { locks, answer } = setup();
    await answer(preTool("Bash"), signal);
    registry.park.mockImplementationOnce(async () => {
      expect(locks.isHeld("toolu_1")).toBe(false);
      return { kind: "agent-consent", decision: "decline" };
    });
    expect(await answer(canUse("Bash"), signal)).toMatchObject({
      behavior: "deny",
    });
    expect(locks.isHeld("toolu_1")).toBe(false);
  });
});
