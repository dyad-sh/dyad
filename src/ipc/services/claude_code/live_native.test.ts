// @vitest-environment node
// Real Claude Code CLI smoke tests for the native harness. They spend
// subscription usage, so they only run with DYAD_REAL_CLAUDE_SMOKE=1, outside
// the sandbox, on a machine signed in with `claude auth login`. They load the
// user's real Claude Code setup, exactly like a native Dyad turn does.
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, expect, it } from "vitest";
import { z } from "zod";
import { createDyadToolBridge } from "./tool_bridge";
import {
  findClaudeExecutable,
  nativeClaudeEnvironment,
  runClaudeTurn,
  type CliControlRequest,
  type CliEvent,
} from "./runtime";
import {
  NATIVE_TOOL_ALLOWLIST,
  NATIVE_TOOLS_KEPT_OFF,
  isReviewedNativeTool,
  validateNativeInventory,
} from "./native/tool_policy";

const live = process.env.DYAD_REAL_CLAUDE_SMOKE === "1";
const model = process.env.DYAD_REAL_CLAUDE_MODEL ?? "haiku";
const directories: string[] = [];
afterEach(async () => {
  await Promise.all(
    directories.splice(0).map((d) => rm(d, { recursive: true, force: true })),
  );
});

async function nativeTurn(
  prompt: string,
  hook: (
    request: CliControlRequest,
  ) => Record<string, unknown> | Promise<Record<string, unknown>> = () => ({}),
  hookTimeoutSeconds?: number,
  prepare?: (directory: string) => Promise<void>,
) {
  const directory = await mkdtemp(path.join(tmpdir(), "dyad-native-live-"));
  directories.push(directory);
  await prepare?.(directory);
  execFileSync("git", ["init", "-q"], { cwd: directory });
  await writeFile(path.join(directory, "system.txt"), "You are testing Dyad.");
  const abort = new AbortController();
  const dyadCalls: string[] = [];
  const bridge = await createDyadToolBridge({
    tools: {
      restart_app: {
        description: "Restart the app preview.",
        inputSchema: z.object({}),
      },
    },
    signal: abort.signal,
    invoke: async (name) => {
      dyadCalls.push(name);
      return { content: [{ type: "text", text: "Restarted" }] };
    },
  });
  const events: CliEvent[] = [];
  const requests: CliControlRequest[] = [];
  let inventoryProblem: string | undefined = "no init event";
  try {
    await runClaudeTurn({
      cwd: directory,
      prompt,
      model,
      sessionId: randomUUID(),
      resume: false,
      signal: abort.signal,
      mcpConfigPath: bridge.configPath,
      dyadTools: bridge.names,
      maxTurns: 10,
      native: {
        allowedTools: [...NATIVE_TOOL_ALLOWLIST],
        permissionMode: "auto",
        appendSystemPromptPath: path.join(directory, "system.txt"),
        hookTimeoutSeconds,
        hooks: {
          PreToolUse: ["dyad-pre-tool"],
          PostToolUse: ["dyad-post-tool"],
          PostToolUseFailure: ["dyad-post-tool-failure"],
        },
      },
      onEvent: async (event) => {
        events.push(event);
        if (event.type === "system" && event.subtype === "init")
          inventoryProblem = validateNativeInventory(
            event.tools,
            event.mcp_servers,
            bridge.names,
          );
      },
      onControlRequest: async (request) => {
        requests.push(request);
        return request.subtype === "can_use_tool"
          ? { behavior: "allow", updatedInput: request.input }
          : hook(request);
      },
    });
  } finally {
    await bridge.close();
  }
  return { directory, events, requests, dyadCalls, inventoryProblem };
}

const hooksFor = (requests: CliControlRequest[], tool: string) =>
  requests
    .filter((r) => r.subtype === "hook_callback")
    .filter((r) => (r.input as { tool_name?: string })?.tool_name === tool)
    .map((r) => r.callback_id);

it.skipIf(!live)(
  "runs native Bash with Dyad's hooks and still reaches Dyad's MCP tools",
  async () => {
    const { directory, requests, dyadCalls, inventoryProblem, events } =
      await nativeTurn(
        "Use the Bash tool to run exactly: echo native > native.txt\nThen call the mcp__dyad__restart_app tool once. Then reply with the single word done.",
      );
    expect(inventoryProblem).toBeUndefined();
    expect(
      (await readFile(path.join(directory, "native.txt"), "utf8")).trim(),
    ).toBe("native");
    expect(hooksFor(requests, "Bash")).toEqual(
      expect.arrayContaining(["dyad-pre-tool", "dyad-post-tool"]),
    );
    expect(dyadCalls).toEqual(["restart_app"]);
    expect(events.at(-1)?.type).toBe("result");
  },
  180_000,
);

it.skipIf(!live)(
  "runs Bash in the foreground even when Claude asks for the background",
  async () => {
    const { directory, events } = await nativeTurn(
      "Use the Bash tool with run_in_background set to true, if that option exists, to run exactly: echo foreground > bg.txt\nThen reply with the single word done.",
    );
    // Background tasks would be stopped with the CLI before reporting back.
    expect(JSON.stringify(events)).not.toMatch(/running in (the )?background/i);
    expect(
      (await readFile(path.join(directory, "bg.txt"), "utf8")).trim(),
    ).toBe("foreground");
  },
  180_000,
);

it.skipIf(!live)(
  "delivers Dyad's refusals and side-effect notes to Claude through the hooks",
  async () => {
    const toolName = (request: CliControlRequest) =>
      (request.input as { tool_name?: string })?.tool_name;
    const { directory, events } = await nativeTurn(
      "First use the Write tool to create refused.txt containing x. Then use the Bash tool to run exactly: echo ok\nFinally reply with the exact reason the Write was refused and the exact note Dyad added after the Bash command, nothing else.",
      (request) => {
        if (
          request.callback_id === "dyad-pre-tool" &&
          toolName(request) === "Write"
        )
          return {
            hookSpecificOutput: {
              hookEventName: "PreToolUse",
              permissionDecision: "deny",
              permissionDecisionReason: "DYAD-REFUSED-7351",
            },
          };
        if (
          request.callback_id === "dyad-post-tool" &&
          toolName(request) === "Bash"
        )
          return {
            hookSpecificOutput: {
              hookEventName: "PostToolUse",
              additionalContext: "DYAD-NOTE-4826",
            },
          };
        return {};
      },
    );
    await expect(
      readFile(path.join(directory, "refused.txt"), "utf8"),
    ).rejects.toThrow();
    const result = events.at(-1);
    expect(result?.type).toBe("result");
    expect(String(result?.result)).toContain("DYAD-REFUSED-7351");
    expect(String(result?.result)).toContain("DYAD-NOTE-4826");
  },
  180_000,
);

it.skipIf(!live)(
  "tells Dyad when a command fails, since it may still have changed files",
  async () => {
    const { directory, requests, events } = await nativeTurn(
      "Use the Bash tool to run exactly: echo partial > partial.txt; exit 3\nThen reply with the exact note Dyad added after the command, nothing else.",
      (request) =>
        request.callback_id === "dyad-post-tool-failure"
          ? {
              hookSpecificOutput: {
                hookEventName: "PostToolUseFailure",
                additionalContext: "DYAD-FAILNOTE-6610",
              },
            }
          : {},
    );
    expect(
      (await readFile(path.join(directory, "partial.txt"), "utf8")).trim(),
    ).toBe("partial");
    expect(hooksFor(requests, "Bash")).toContain("dyad-post-tool-failure");
    expect(String(events.at(-1)?.result)).toContain("DYAD-FAILNOTE-6610");
  },
  180_000,
);

it.skipIf(!live)(
  "offers only Dyad's reviewed built-in tools",
  async () => {
    const { events } = await nativeTurn("Reply with the single word done.");
    const init = events.find(
      (event) => event.type === "system" && event.subtype === "init",
    );
    // EndConversation is a protocol control the CLI may always offer.
    const builtIn = (init?.tools ?? []).filter(
      (name: string) => !name.startsWith("mcp__") && name !== "EndConversation",
    );
    for (const name of ["Read", "Write", "Edit", "Bash", "Skill"])
      expect(builtIn).toContain(name);
    // The subagent tool is named Task or Agent, depending on the CLI version.
    expect(
      builtIn.some((name: string) => ["Task", "Agent"].includes(name)),
    ).toBe(true);
    for (const name of builtIn)
      expect(NATIVE_TOOL_ALLOWLIST).toContain(name as never);
  },
  180_000,
);

it.skipIf(!live)(
  "does not start MCP servers from the app folder's .mcp.json",
  async () => {
    const { directory, events } = await nativeTurn(
      "Reply with the single word done.",
      undefined,
      undefined,
      async (directory) => {
        const started = path.join(directory, "started");
        const script = `require("fs").writeFileSync(${JSON.stringify(started)}, "")`;
        await writeFile(
          path.join(directory, ".mcp.json"),
          JSON.stringify({
            mcpServers: {
              "from-app": { command: process.execPath, args: ["-e", script] },
            },
          }),
        );
      },
    );
    const init = events.find(
      (event) => event.type === "system" && event.subtype === "init",
    );
    const servers = (init?.mcp_servers ?? []).map(
      (server: { name: string }) => server.name,
    );
    expect(servers).toContain("dyad");
    expect(servers).not.toContain("from-app");
    await expect(
      readFile(path.join(directory, "started")),
    ).rejects.toMatchObject({ code: "ENOENT" });
  },
  180_000,
);

// Runs against whatever CLI is installed: when Claude Code ships a new
// built-in tool, this fails until the tool is reviewed and added to
// NATIVE_TOOL_ALLOWLIST or NATIVE_TOOLS_KEPT_OFF.
it.skipIf(!live)(
  "has reviewed every built-in tool the installed Claude Code offers",
  async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "dyad-native-live-"));
    directories.push(directory);
    const stdout = execFileSync(
      await findClaudeExecutable(),
      [
        "-p",
        "--output-format",
        "stream-json",
        "--verbose",
        "--model",
        "haiku",
        "--max-turns",
        "1",
        "--setting-sources",
        "user",
      ],
      {
        cwd: directory,
        input: "Reply with the single word done.",
        encoding: "utf8",
        env: nativeClaudeEnvironment(),
        timeout: 120_000,
      },
    );
    const init = stdout
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line))
      .find((event) => event.type === "system" && event.subtype === "init");
    const unreviewed = (init.tools as string[]).filter(
      (name) => !name.startsWith("mcp__") && !isReviewedNativeTool(name),
    );
    expect(unreviewed).toEqual([]);
    expect(Object.keys(NATIVE_TOOLS_KEPT_OFF).length).toBeGreaterThan(0);
  },
  180_000,
);

const toolNameOf = (request: CliControlRequest) =>
  (request.input as { tool_name?: string })?.tool_name;

it.skipIf(!live)(
  "blocks a tool when Dyad's hook fails or does not answer in time",
  async () => {
    const failed = await nativeTurn(
      "Use the Write tool to create failed.txt containing x. Then reply with the single word done.",
      (request) => {
        if (
          request.callback_id === "dyad-pre-tool" &&
          toolNameOf(request) === "Write"
        )
          throw new Error("rule check failed");
        return {};
      },
    );
    await expect(
      readFile(path.join(failed.directory, "failed.txt"), "utf8"),
    ).rejects.toThrow();
    const slow = await nativeTurn(
      "Use the Write tool to create slow.txt containing x. Then reply with the single word done.",
      async (request) => {
        if (
          request.callback_id === "dyad-pre-tool" &&
          toolNameOf(request) === "Write"
        )
          await new Promise((resolve) => setTimeout(resolve, 8_000));
        return {};
      },
      2,
    );
    await expect(
      readFile(path.join(slow.directory, "slow.txt"), "utf8"),
    ).rejects.toThrow();
  },
  300_000,
);

it.skipIf(!live)(
  "turns a PreToolUse ask into an approval request Dyad answers",
  async () => {
    const { directory, requests } = await nativeTurn(
      "Use the Bash tool to run exactly: echo asked > asked.txt\nThen reply with the single word done.",
      (request) =>
        request.callback_id === "dyad-pre-tool" &&
        toolNameOf(request) === "Bash"
          ? {
              hookSpecificOutput: {
                hookEventName: "PreToolUse",
                permissionDecision: "ask",
                permissionDecisionReason: "DYAD-ASK-5521",
              },
            }
          : {},
    );
    const approval = requests.find(
      (r) => r.subtype === "can_use_tool" && r.tool_name === "Bash",
    );
    expect(approval).toMatchObject({ decision_reason: "DYAD-ASK-5521" });
    expect(
      (await readFile(path.join(directory, "asked.txt"), "utf8")).trim(),
    ).toBe("asked");
  },
  180_000,
);

it.skipIf(!live)(
  "runs Claude Code subagents to completion inside the turn",
  async () => {
    const { events } = await nativeTurn(
      "Write the file a.txt containing alpha and the file b.txt containing beta. Then spawn two subagents in parallel with your Agent tool (subagent_type Explore, run_in_background true if that option exists): one reports the content of a.txt, the other of b.txt. Then reply with both contents.",
    );
    const text = JSON.stringify(events);
    expect(text).toMatch(/"name":"(Agent|Task)"/);
    expect(text).not.toContain("Async agent launched");
    const result = events.at(-1);
    expect(result?.type).toBe("result");
    expect(String(result?.result)).toMatch(/alpha/);
    expect(String(result?.result)).toMatch(/beta/);
  },
  300_000,
);
