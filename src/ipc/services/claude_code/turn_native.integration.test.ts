import { afterAll, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { and, eq } from "drizzle-orm";
import { fetch as undiciFetch } from "undici";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { getUserDataPath } from "@/paths/paths";
import {
  setupHybridChatHarness,
  type HybridChatHarness,
} from "@/testing/hybrid_chat_harness";
import { h } from "@/testing/hybrid.setup";
import { chatWorkspaces, chats, messages } from "@/db/schema";
import { execGit } from "@/ipc/utils/git_utils";
import { runningApps } from "@/ipc/utils/process_manager";
import { workspaceRuntimeId } from "../../../../shared/workspace_runtime_id";
import { writeSettings } from "@/main/settings";
import { ipc } from "@/ipc/types";
import type { BackendTurn } from "./runtime";
import { createFakeIpcEvent } from "@/testing/electron_mock";

const calls = vi.hoisted(() => ({
  run: vi.fn(),
  /** Extra work done "by the CLI" in the middle of a turn. */
  during: vi.fn(),
  version: "2.1.325",
  /** Required tools the user's own Claude Code settings deny. */
  denied: [] as string[],
  /** Slash commands the CLI offers. */
  commands: [] as { name: string; description: string; argumentHint: string }[],
}));
vi.mock("./runtime", async (original) => ({
  ...(await original<typeof import("./runtime")>()),
  claudeStatus: async () => ({
    connected: true,
    compatible: true,
    version: calls.version,
    detail: "ready",
  }),
  runClaudeTurn: calls.run,
  // Never the developer's real ~/.claude settings.
  nativeToolsDeniedByClaudeSettings: async () => calls.denied,
  listClaudeCommands: async () => calls.commands,
}));

let harness: HybridChatHarness;
beforeAll(async () => {
  harness = await setupHybridChatHarness({
    electronMock: h,
    settings: { isTestMode: true },
    engine: true,
  });
}, 60_000);
afterAll(async () => harness?.dispose());

let uuidCounter = 0;
/** Simulates one native CLI turn: init, a Write tool call that really edits
 * the app, Dyad's PostToolUse hook, text and a result. */
async function nativeTurn(
  turn: BackendTurn,
  fileName = `native-${uuidCounter}.txt`,
) {
  const sessionId = turn.sessionId;
  await turn.onEvent({
    type: "system",
    subtype: "init",
    session_id: sessionId,
    tools: ["Read", "Write", "Edit", "Bash", ...(turn.dyadTools ?? [])],
    mcp_servers: [{ name: "dyad", status: "connected" }],
  });
  const filePath = path.join(turn.cwd, fileName);
  const input = { file_path: filePath, content: "written natively" };
  await turn.onEvent({
    type: "assistant",
    uuid: `assistant-${++uuidCounter}`,
    parent_tool_use_id: null,
    message: {
      model: "claude-resolved",
      content: [
        { type: "tool_use", id: `w${uuidCounter}`, name: "Write", input },
      ],
    },
  });
  await writeFile(filePath, input.content);
  await turn.onControlRequest!(
    {
      subtype: "hook_callback",
      callback_id: "dyad-post-tool",
      input: {
        hook_event_name: "PostToolUse",
        tool_name: "Write",
        tool_input: input,
      },
    },
    new AbortController().signal,
  );
  await turn.onEvent({
    type: "user",
    parent_tool_use_id: null,
    message: {
      content: [
        { type: "tool_result", tool_use_id: `w${uuidCounter}`, content: "ok" },
      ],
    },
  });
  await calls.during(turn);
  const lastUuid = `assistant-${++uuidCounter}`;
  await turn.onEvent({
    type: "assistant",
    uuid: lastUuid,
    parent_tool_use_id: null,
    message: { model: "claude-resolved", content: [] },
  });
  await turn.onEvent({
    type: "stream_event",
    parent_tool_use_id: null,
    event: {
      type: "content_block_delta",
      delta: { type: "text_delta", text: "Done" },
    },
  });
  await turn.onEvent({
    type: "result",
    result: "Done",
    modelUsage: {
      "claude-resolved": {
        inputTokens: uuidCounter,
        outputTokens: 1,
        cacheReadInputTokens: 0,
        cacheCreationInputTokens: 0,
      },
    },
  });
  return lastUuid;
}

beforeEach(() => {
  writeSettings({
    selectedModel: { provider: "claude-code", name: "sonnet" },
    enableDyadPro: false,
    enableClaudeCodeSubscription: true,
    enableClaudeCodeNativeTools: true,
    selectedChatMode: "local-agent",
    defaultChatMode: "local-agent",
    enableWorktreeIsolation: false,
  });
  calls.run.mockReset();
  calls.during.mockReset();
  calls.version = "2.1.325";
  calls.denied = [];
  calls.run.mockImplementation(nativeTurn);
});

const manifestFor = async (chatId: number) =>
  JSON.parse(
    await readFile(
      path.join(getUserDataPath(), "claude-sessions", `${chatId}.json`),
      "utf8",
    ),
  );
const assistantMessages = (chatId: number) =>
  harness.db.query.messages.findMany({
    where: and(eq(messages.chatId, chatId), eq(messages.role, "assistant")),
    orderBy: (m, { asc }) => [asc(m.id)],
  });

it("runs Agent turns with native tools and only Dyad-specific MCP tools", async () => {
  const chatId = await ipc.chat.createChat({
    appId: harness.appId,
    initialChatMode: "local-agent",
  });
  let prompt = "";
  calls.during.mockImplementationOnce(async (turn: BackendTurn) => {
    // The prompt file only lives as long as the turn.
    prompt = await readFile(turn.native!.appendSystemPromptPath, "utf8");
  });
  const result = await harness.streamChat("Write a file", { chatId });
  expect(result.event("chat:response:error")).toBeUndefined();
  const turn: BackendTurn = calls.run.mock.calls[0][0];
  // Only the built-in tools Dyad has reviewed.
  expect(turn.native?.allowedTools).toEqual(
    expect.arrayContaining(["Bash", "Read", "Edit", "Task", "Skill"]),
  );
  expect(turn.native?.allowedTools).not.toContain("CronCreate");
  expect(turn.native?.allowedTools).not.toContain("AskUserQuestion");
  expect(turn.native?.permissionMode).toBe("auto");
  expect(turn.freshSystemPrompt).toBe(true);
  // Claude Code's own tools replace Dyad's; Dyad-only tools stay on MCP.
  expect(turn.dyadTools).toContain("mcp__dyad__restart_app");
  expect(turn.dyadTools).not.toContain("mcp__dyad__write_file");
  expect(turn.dyadTools).not.toContain("mcp__dyad__run_shell");
  expect(turn.dyadTools).not.toContain("mcp__dyad__spawn_agent");
  expect(prompt).toContain(
    "Bash commands and subagents run to completion within your turn",
  );
  expect(prompt).toContain("mcp__dyad__");

  const [assistant] = await assistantMessages(chatId);
  // The native Write shows as a card in stream order with Claude's text.
  expect(assistant.content).toMatch(/<dyad-claude-tool>[\s\S]*"kind":"write"/);
  expect(assistant.content.indexOf("<dyad-claude-tool>")).toBeLessThan(
    assistant.content.indexOf("Done"),
  );
  // Dyad's finalizer committed the file the CLI wrote.
  expect(assistant.commitHash).toBeTruthy();
  const manifest = await manifestFor(chatId);
  expect(manifest).toMatchObject({
    continuity: true,
    lastMessageId: assistant.id,
  });
});

it("records no commit for a turn that only changed a file Git ignores", async () => {
  await writeFile(path.join(harness.appDir, ".gitignore"), ".env.local\n");
  const chatId = await ipc.chat.createChat({
    appId: harness.appId,
    initialChatMode: "local-agent",
  });
  await harness.streamChat("Write a file", { chatId });
  calls.run.mockImplementationOnce((turn: BackendTurn) =>
    nativeTurn(turn, ".env.local"),
  );
  await harness.streamChat("Set a variable", { chatId });

  const [first, second] = await assistantMessages(chatId);
  expect(first.commitHash).toBeTruthy();
  // With the first turn's commit here, Undo would revert that turn.
  expect(second.commitHash).toBeNull();
  expect(second.sourceCommitHash).toBe(first.commitHash);
});

it("keeps one session across turns and Agent/Ask mode switches", async () => {
  const chatId = await ipc.chat.createChat({
    appId: harness.appId,
    initialChatMode: "local-agent",
  });
  await harness.streamChat("First", { chatId });
  const first: BackendTurn = calls.run.mock.calls[0][0];
  // Ask turns use Dyad's tools, but resume the same CLI session.
  calls.run.mockImplementationOnce(async (turn: BackendTurn) => {
    expect(turn.native).toBeUndefined();
    await turn.onEvent({
      type: "system",
      subtype: "init",
      session_id: turn.sessionId,
      tools: turn.dyadTools,
      mcp_servers: [{ name: "dyad", status: "connected" }],
    });
    await turn.onEvent({
      type: "assistant",
      uuid: "ask-uuid",
      parent_tool_use_id: null,
      message: { model: "claude-resolved", content: [] },
    });
    await turn.onEvent({
      type: "result",
      result: "Answer",
      modelUsage: {
        "claude-resolved": {
          inputTokens: 100,
          outputTokens: 1,
          cacheReadInputTokens: 0,
          cacheCreationInputTokens: 0,
        },
      },
    });
  });
  await harness.streamChat("Explain", { chatId, requestedChatMode: "ask" });
  await harness.streamChat("Third", { chatId });
  const turns: BackendTurn[] = calls.run.mock.calls.map((c) => c[0]);
  expect(turns).toHaveLength(3);
  for (const turn of turns.slice(1)) {
    expect(turn.resume).toBe(true);
    expect(turn.sessionId).toBe(first.sessionId);
  }
});

it("starts a fresh session from Dyad's history when the last answer is gone", async () => {
  const chatId = await ipc.chat.createChat({
    appId: harness.appId,
    initialChatMode: "local-agent",
  });
  await harness.streamChat("First", { chatId });
  await harness.streamChat("Second", { chatId });
  const [, secondAnswer] = await assistantMessages(chatId);
  const first: BackendTurn = calls.run.mock.calls[0][0];
  // Something removed the second exchange from Dyad's history.
  await harness.db.delete(messages).where(eq(messages.id, secondAnswer.id));
  await harness.streamChat("Second, again", { chatId });
  const next: BackendTurn = calls.run.mock.calls[2][0];
  // Never a rewind or fork: a new session that gets Dyad's history.
  expect(next.resume).toBe(false);
  expect(next.sessionId).not.toBe(first.sessionId);
  expect(next.prompt).toContain("First");
  const chat = await harness.db.query.chats.findFirst({
    where: eq(chats.id, chatId),
  });
  expect(chat?.claudeSessionId).toBe(next.sessionId);
});

it("explains instead of dropping a command after the session was reset", async () => {
  calls.commands = [{ name: "review", description: "", argumentHint: "" }];
  try {
    const chatId = await ipc.chat.createChat({
      appId: harness.appId,
      initialChatMode: "local-agent",
    });
    await harness.streamChat("First", { chatId });
    await harness.streamChat("Second", { chatId });
    const [, secondAnswer] = await assistantMessages(chatId);
    // Like Undo: the last answer is gone, so the next turn needs a new session.
    await harness.db.delete(messages).where(eq(messages.id, secondAnswer.id));
    calls.run.mockClear();
    const result = await harness.streamChat("/review", { chatId });
    expect(calls.run).not.toHaveBeenCalled();
    expect(JSON.stringify(result.event("chat:response:error"))).toContain(
      "Send a regular message first, then run the command",
    );
  } finally {
    calls.commands = [];
  }
});

it("refuses a command when the turn would use Dyad's tools", async () => {
  calls.commands = [{ name: "review", description: "", argumentHint: "" }];
  writeSettings({ runtimeMode2: "docker" });
  try {
    const chatId = await ipc.chat.createChat({
      appId: harness.appId,
      initialChatMode: "local-agent",
    });
    calls.run.mockClear();
    const result = await harness.streamChat("/review", { chatId });
    expect(calls.run).not.toHaveBeenCalled();
    expect(JSON.stringify(result.event("chat:response:error"))).toContain(
      "this app runs in Docker or Dyad Cloud",
    );
  } finally {
    writeSettings({ runtimeMode2: "host" });
    calls.commands = [];
  }
});

it("keeps Dyad's tools when the app does not run on this computer", async () => {
  writeSettings({ runtimeMode2: "docker" });
  try {
    const chatId = await ipc.chat.createChat({
      appId: harness.appId,
      initialChatMode: "local-agent",
    });
    calls.run.mockImplementationOnce(async (turn: BackendTurn) => {
      expect(turn.native).toBeUndefined();
      await turn.onEvent({
        type: "system",
        subtype: "init",
        session_id: turn.sessionId,
        tools: turn.dyadTools,
        mcp_servers: [{ name: "dyad", status: "connected" }],
      });
      await turn.onEvent({
        type: "result",
        result: "Answer",
        modelUsage: {},
      });
    });
    const result = await harness.streamChat("Hello", { chatId });
    expect(calls.run).toHaveBeenCalledOnce();
    expect(JSON.stringify(result.event("chat:response:end"))).toContain(
      "Native Claude Code tools only run when the app runs on this computer",
    );
  } finally {
    writeSettings({ runtimeMode2: "host" });
  }
});

it("runs an outdated CLI's Agent turn with Dyad's tools and says why", async () => {
  calls.version = "2.1.300";
  const chatId = await ipc.chat.createChat({
    appId: harness.appId,
    initialChatMode: "local-agent",
  });
  calls.run.mockImplementationOnce(async (turn: BackendTurn) => {
    expect(turn.native).toBeUndefined();
    await turn.onEvent({
      type: "system",
      subtype: "init",
      session_id: turn.sessionId,
      tools: turn.dyadTools,
      mcp_servers: [{ name: "dyad", status: "connected" }],
    });
    await turn.onEvent({ type: "result", result: "Answer", modelUsage: {} });
  });
  const result = await harness.streamChat("Write a file", { chatId });
  expect(calls.run).toHaveBeenCalledOnce();
  expect(JSON.stringify(result.event("chat:response:end"))).toContain(
    "Native Claude Code tools need Claude Code 2.1.325 or later. This turn used Dyad's tools.",
  );
});

it("runs the turn with Dyad's tools when the user's Claude Code settings deny Bash", async () => {
  calls.denied = ["Bash"];
  const chatId = await ipc.chat.createChat({
    appId: harness.appId,
    initialChatMode: "local-agent",
  });
  calls.run.mockImplementationOnce(async (turn: BackendTurn) => {
    expect(turn.native).toBeUndefined();
    await turn.onEvent({
      type: "system",
      subtype: "init",
      session_id: turn.sessionId,
      tools: turn.dyadTools,
      mcp_servers: [{ name: "dyad", status: "connected" }],
    });
    await turn.onEvent({ type: "result", result: "Answer", modelUsage: {} });
  });
  const result = await harness.streamChat("Write a file", { chatId });
  expect(calls.run).toHaveBeenCalledOnce();
  expect(JSON.stringify(result.event("chat:response:end"))).toContain(
    "Your Claude Code settings deny a tool that native Claude Code tools need",
  );
});

it("runs a security review with Dyad's tools, not native ones", async () => {
  const chatId = await ipc.chat.createChat({
    appId: harness.appId,
    initialChatMode: "local-agent",
  });
  let native: unknown = "not run";
  calls.run.mockImplementationOnce(async (turn: BackendTurn) => {
    native = turn.native;
    await turn.onEvent({
      type: "system",
      subtype: "init",
      session_id: turn.sessionId,
      tools: turn.dyadTools,
      mcp_servers: [{ name: "dyad", status: "connected" }],
    });
    await turn.onEvent({ type: "result", result: "Reviewed", modelUsage: {} });
  });
  await harness.streamChat("/security-review", { chatId });
  expect(calls.run).toHaveBeenCalledOnce();
  expect(native).toBeUndefined();
});

it("applies Dyad's rules and saved approvals to Claude Code's own tools", async () => {
  const chatId = await ipc.chat.createChat({
    appId: harness.appId,
    initialChatMode: "local-agent",
  });
  const answers: Record<string, unknown>[] = [];
  calls.during.mockImplementationOnce(async (turn: BackendTurn) => {
    let id = 0;
    const pre = (tool_name: string, tool_input: Record<string, unknown>) =>
      turn.onControlRequest!(
        {
          subtype: "hook_callback",
          callback_id: "dyad-pre-tool",
          tool_use_id: `pre-${++id}`,
          input: { hook_event_name: "PreToolUse", tool_name, tool_input },
        },
        new AbortController().signal,
      );
    answers.push(await pre("Bash", { command: "npm install zod" }));
    answers.push(await pre("Read", { file_path: ".git/config" }));
    answers.push(await pre("Bash", { command: "ls" }));
    writeSettings({ agentToolConsents: { run_shell: "never" } });
    try {
      answers.push(await pre("Bash", { command: "ls" }));
    } finally {
      writeSettings({ agentToolConsents: {} });
    }
  });
  const result = await harness.streamChat("Write a file", { chatId });
  expect(result.event("chat:response:error")).toBeUndefined();
  const reasons = answers.map(
    (answer) =>
      (
        answer as {
          hookSpecificOutput?: {
            permissionDecision?: string;
            permissionDecisionReason?: string;
          };
        }
      ).hookSpecificOutput,
  );
  expect(reasons[0]).toMatchObject({
    permissionDecision: "deny",
    permissionDecisionReason: expect.stringContaining(
      "mcp__dyad__add_dependency",
    ),
  });
  expect(reasons[1]?.permissionDecision).toBe("deny");
  // A plain command runs under Claude Code's auto mode.
  expect(reasons[2]).toBeUndefined();
  expect(reasons[3]).toMatchObject({
    permissionDecision: "deny",
    permissionDecisionReason: expect.stringContaining("run_shell"),
  });
});

it("keeps Claude's text blocks apart around a tool that has no card", async () => {
  const chatId = await ipc.chat.createChat({
    appId: harness.appId,
    initialChatMode: "local-agent",
  });
  calls.during.mockImplementationOnce(async (turn: BackendTurn) => {
    const say = async (value: string) => {
      await turn.onEvent({
        type: "stream_event",
        parent_tool_use_id: null,
        event: { type: "content_block_start", content_block: { type: "text" } },
      });
      await turn.onEvent({
        type: "stream_event",
        parent_tool_use_id: null,
        event: {
          type: "content_block_delta",
          delta: { type: "text_delta", text: value },
        },
      });
    };
    await say("I'll search for a calculator tool first.");
    await turn.onEvent({
      type: "assistant",
      uuid: "assistant-search",
      parent_tool_use_id: null,
      message: {
        model: "claude-resolved",
        content: [
          { type: "tool_use", id: "s1", name: "ToolSearch", input: {} },
        ],
      },
    });
    await say("Found it.");
  });
  await harness.streamChat("Add two numbers", { chatId });
  const [assistant] = await assistantMessages(chatId);
  expect(assistant.content).toContain(
    "I'll search for a calculator tool first.\n\nFound it.",
  );
});

it("moves a native chat into its own worktree without losing the session or its rules", async () => {
  const chatId = await ipc.chat.createChat({
    appId: harness.appId,
    initialChatMode: "local-agent",
  });
  await harness.streamChat("First", { chatId });
  writeSettings({ enableWorktreeIsolation: true });
  let refusal: unknown;
  const busy: boolean[] = [];
  calls.during.mockImplementationOnce(async (turn: BackendTurn) => {
    const original = calls.run.mock.calls[0][0].cwd;
    refusal = await turn.onControlRequest!(
      {
        subtype: "hook_callback",
        callback_id: "dyad-pre-tool",
        tool_use_id: "toolu_original",
        input: {
          hook_event_name: "PreToolUse",
          tool_name: "Write",
          tool_input: { file_path: path.join(original, "src", "App.tsx") },
        },
      },
      new AbortController().signal,
    );
    // Bash takes run_shell's claims on the worktree while it runs.
    await turn.onControlRequest!(
      {
        subtype: "hook_callback",
        callback_id: "dyad-pre-tool",
        tool_use_id: "toolu_bash",
        input: {
          hook_event_name: "PreToolUse",
          tool_name: "Bash",
          tool_input: { command: "git status" },
        },
      },
      new AbortController().signal,
    );
    const { appOperationCoordinator } =
      await import("@/ipc/services/app_operation_coordinator");
    const providerBusy = () =>
      appOperationCoordinator.isBusy(harness.appId, ["provider"]);
    busy.push(providerBusy());
    // The CLI reports the command's result; the claims go with it.
    await turn.onEvent({
      type: "user",
      parent_tool_use_id: null,
      message: {
        content: [
          { type: "tool_result", tool_use_id: "toolu_bash", content: "" },
        ],
      },
    });
    await new Promise((resolve) => setTimeout(resolve, 0));
    busy.push(providerBusy());
  });
  await harness.streamChat("Second", { chatId });
  const [first, second]: BackendTurn[] = calls.run.mock.calls.map((c) => c[0]);
  expect(second.cwd).not.toBe(first.cwd);
  expect(second.cwd).toContain("chat-workspaces");
  expect(second.resume).toBe(true);
  expect(second.sessionId).toBe(first.sessionId);
  expect(refusal).toMatchObject({
    hookSpecificOutput: {
      permissionDecision: "deny",
      permissionDecisionReason: expect.stringContaining(
        "its own copy of the app",
      ),
    },
  });
  // Held while the command ran, released with its result.
  expect(busy).toEqual([true, false]);
});

it("records that pre-commit checked the final edits, although it stages them", async () => {
  writeSettings({ enableWorktreeIsolation: true });
  const hooks = path.join(harness.appDir, ".git", "hooks");
  const hook = path.join(hooks, "pre-commit");
  await mkdir(hooks, { recursive: true });
  await writeFile(hook, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  let output = "";
  let cwd = "";
  calls.during.mockImplementationOnce(async (turn: BackendTurn) => {
    cwd = turn.cwd;
    const { url, headers } = JSON.parse(
      await readFile(turn.mcpConfigPath, "utf8"),
    ).mcpServers.dyad;
    const client = new Client({ name: "test", version: "1" });
    await client.connect(
      new StreamableHTTPClientTransport(new URL(url), {
        fetch: undiciFetch as unknown as typeof fetch,
        requestInit: { headers },
      }),
    );
    try {
      output = JSON.stringify(
        await client.callTool({ name: "run_pre_commit", arguments: {} }),
      );
    } finally {
      await client.close();
    }
  });
  try {
    const chatId = await ipc.chat.createChat({
      appId: harness.appId,
      initialChatMode: "local-agent",
    });
    await harness.streamChat("Write a file and check it", { chatId });
    expect(output).toContain("Pre-commit passed");
    const { stdout } = await execGit(["log", "-1", "--format=%B"], cwd);
    expect(stdout).toContain("Checks: pre-commit checks passed");
  } finally {
    await rm(hook, { force: true });
  }
});

it("keeps the card of a command that was running when the user stopped the turn", async () => {
  const chatId = await ipc.chat.createChat({
    appId: harness.appId,
    initialChatMode: "local-agent",
  });
  let started!: () => void;
  const running = new Promise<void>((resolve) => (started = resolve));
  calls.run.mockImplementationOnce(async (turn: BackendTurn) => {
    await turn.onEvent({
      type: "system",
      subtype: "init",
      session_id: turn.sessionId,
      tools: ["Read", "Write", "Edit", "Bash", ...(turn.dyadTools ?? [])],
      mcp_servers: [{ name: "dyad", status: "connected" }],
    });
    await turn.onEvent({
      type: "assistant",
      uuid: "assistant-stop",
      parent_tool_use_id: null,
      message: {
        model: "claude-resolved",
        content: [
          {
            type: "tool_use",
            id: "toolu_sleep",
            name: "Bash",
            input: { command: "sleep 90 && echo late > late.txt" },
          },
        ],
      },
    });
    started();
    // Like the real CLI: a stopped turn returns once its process is gone.
    await new Promise<void>((resolve) =>
      turn.signal.addEventListener("abort", () => resolve(), { once: true }),
    );
  });
  const stream = h.ipcHandlers.get("chat:stream")!(createFakeIpcEvent([]), {
    prompt: "Run the slow command",
    chatId,
  });
  await running;
  await ipc.chat.cancelStream(chatId);
  await stream;
  const [answer] = await assistantMessages(chatId);
  expect(answer.content).toContain("dyad-claude-tool");
  expect(answer.content).toContain("sleep 90");
  expect(answer.content).toContain("aborted");
  expect(answer.content).toContain("[Response cancelled by user]");
});

it("uses Dyad's tools when a chat worktree's preview does not run on this computer", async () => {
  const chatId = await ipc.chat.createChat({
    appId: harness.appId,
    initialChatMode: "local-agent",
  });
  writeSettings({ enableWorktreeIsolation: true });
  await harness.streamChat("Start in a worktree", { chatId });
  const workspace = await harness.db.query.chatWorkspaces.findFirst({
    where: eq(chatWorkspaces.chatId, chatId),
  });
  expect(workspace).toBeDefined();
  const runtimeId = workspaceRuntimeId(workspace!.id);
  runningApps.set(runtimeId, { mode: "docker" } as never);
  try {
    let native: unknown = "unset";
    calls.run.mockImplementationOnce(async (turn: BackendTurn) => {
      native = turn.native;
      await turn.onEvent({
        type: "system",
        subtype: "init",
        session_id: turn.sessionId,
        tools: turn.dyadTools,
        mcp_servers: [{ name: "dyad", status: "connected" }],
      });
      await turn.onEvent({ type: "result", result: "Answer", modelUsage: {} });
    });
    await harness.streamChat("Next", { chatId });
    expect(native).toBeUndefined();
  } finally {
    runningApps.delete(runtimeId);
  }
});
