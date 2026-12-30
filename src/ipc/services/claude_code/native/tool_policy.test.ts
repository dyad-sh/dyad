import { describe, expect, it } from "vitest";
import { TOOL_DEFINITIONS } from "@/pro/main/ipc/handlers/local_agent/tool_definitions";
import {
  DYAD_CREDIT_TOOLS,
  DYAD_TOOL_NATIVE_POLICY,
  NATIVE_TOOL_ALLOWLIST,
  NATIVE_TOOLS_KEPT_OFF,
  isReviewedNativeTool,
  WORKSPACE_DEPENDENT_DYAD_TOOLS,
  keepsDyadMcpTool,
  validateNativeInventory,
} from "./tool_policy";

describe("native tool policy", () => {
  it("classifies every Dyad tool exactly once", () => {
    // A new Dyad tool must be classified before native turns can ship it.
    expect(Object.keys(DYAD_TOOL_NATIVE_POLICY).sort()).toEqual(
      TOOL_DEFINITIONS.map((tool) => tool.name).sort(),
    );
  });

  it("lists every native-turn Dyad tool that uses Dyad's AI service", () => {
    expect([...DYAD_CREDIT_TOOLS].sort()).toEqual(
      TOOL_DEFINITIONS.filter(
        (tool) =>
          "usesEngineEndpoint" in tool &&
          tool.usesEngineEndpoint &&
          keepsDyadMcpTool(tool.name),
      )
        .map((tool) => tool.name)
        .sort(),
    );
  });

  it("only gates Dyad tools that stay on the MCP server", () => {
    for (const name of WORKSPACE_DEPENDENT_DYAD_TOOLS)
      expect(keepsDyadMcpTool(name)).toBe(true);
  });

  it("drops tools Claude Code replaces and keeps Dyad-only ones", () => {
    expect(keepsDyadMcpTool("write_file")).toBe(false);
    expect(keepsDyadMcpTool("run_shell")).toBe(false);
    expect(keepsDyadMcpTool("spawn_agent")).toBe(false);
    expect(keepsDyadMcpTool("execute_sandbox_script")).toBe(false);
    expect(keepsDyadMcpTool("restart_app")).toBe(true);
    expect(keepsDyadMcpTool("execute_sql")).toBe(true);
    expect(keepsDyadMcpTool("update_todos")).toBe(true);
    expect(keepsDyadMcpTool("planning_questionnaire")).toBe(true);
  });

  it("keeps the app's Dyad plugin tools on the bridge", () => {
    expect(keepsDyadMcpTool("linear__create_issue")).toBe(true);
  });

  it("offers only reviewed built-in tools", () => {
    for (const name of ["Read", "Write", "Edit", "Bash", "Task", "Skill"])
      expect(NATIVE_TOOL_ALLOWLIST).toContain(name);
    for (const name of [
      "EnterWorktree",
      "AskUserQuestion",
      "TodoWrite",
      "CronCreate",
      "Monitor",
      "Workflow",
      "SendMessage",
      "RemoteTrigger",
    ]) {
      expect(NATIVE_TOOL_ALLOWLIST).not.toContain(name as never);
      expect(NATIVE_TOOLS_KEPT_OFF[name]).toBeTruthy();
    }
    // A tool is either allowed or kept off, never both.
    for (const name of NATIVE_TOOL_ALLOWLIST)
      expect(NATIVE_TOOLS_KEPT_OFF).not.toHaveProperty(name);
    expect(isReviewedNativeTool("SomeFutureTool")).toBe(false);
    expect(isReviewedNativeTool("EndConversation")).toBe(true);
  });
});

describe("validateNativeInventory", () => {
  const servers = [{ name: "dyad", status: "connected" }];
  const dyad = ["mcp__dyad__restart_app"];

  it("accepts allowed tools and the user's own MCP tools", () => {
    expect(
      validateNativeInventory(
        [
          "Read",
          "Write",
          "Edit",
          "Bash",
          "Task",
          "Skill",
          "EndConversation",
          "mcp__dyad__restart_app",
          "mcp__github__create_pr",
        ],
        [...servers, { name: "github", status: "connected" }],
        dyad,
      ),
    ).toBeUndefined();
  });

  it("refuses a built-in tool Dyad has not reviewed yet", () => {
    expect(
      validateNativeInventory(
        ["Read", "Write", "Edit", "Bash", "SomeFutureTool", ...dyad],
        servers,
        dyad,
      ),
    ).toMatch(/has not allowed: SomeFutureTool/);
  });

  it("rejects built-in tools that are not on the allowlist, such as LSP", () => {
    for (const name of ["LSP", "PowerShell"])
      expect(
        validateNativeInventory(
          ["Read", "Write", "Edit", "Bash", name, ...dyad],
          servers,
          dyad,
        ),
      ).toMatch(new RegExp(name));
  });

  it("rejects a tool Dyad keeps off, which means the CLI ignored --tools", () => {
    expect(
      validateNativeInventory(
        ["Read", "Write", "Edit", "Bash", "EnterWorktree", ...dyad],
        servers,
        dyad,
      ),
    ).toMatch(/EnterWorktree/);
  });

  it("rejects a missing shell, missing core tool or missing Dyad tool", () => {
    expect(
      validateNativeInventory(
        ["Read", "Write", "Edit", ...dyad],
        servers,
        dyad,
      ),
    ).toMatch(/Bash/);
    expect(
      validateNativeInventory(
        ["Read", "Write", "Bash", ...dyad],
        servers,
        dyad,
      ),
    ).toMatch(/Edit/);
    expect(
      validateNativeInventory(["Read", "Write", "Edit", "Bash"], servers, dyad),
    ).toMatch(/restart_app/);
  });

  it("requires Dyad's own server to be connected", () => {
    expect(
      validateNativeInventory(
        ["Read", "Write", "Edit", "Bash", ...dyad],
        [{ name: "dyad", status: "failed" }],
        dyad,
      ),
    ).toMatch(/connect/);
  });
});
