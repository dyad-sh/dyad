// Live check of native Claude Code turns through Dyad's real chat flow: the
// real `claude` CLI, Dyad's real hooks, workspace rules, approvals, change
// tracking and checkpoints. Only the CLI's model output is real-world input.
//
// Skipped unless DYAD_REAL_CLAUDE_SMOKE=1. It spends subscription usage, runs
// outside the sandbox on a machine signed in with `claude auth login`, and
// loads the user's real Claude Code setup, like a native Dyad turn does.
//
//   DYAD_REAL_CLAUDE_SMOKE=1 npm test -- src/ipc/services/claude_code/native_turn.live.integration.test.ts
//
// Prompts name the exact tool and input, and each test first checks that
// Claude made that call, so a model that picks another tool fails clearly
// instead of passing for the wrong reason.
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  setupHybridChatHarness,
  type HybridChatHarness,
} from "@/testing/hybrid_chat_harness";
import { h } from "@/testing/hybrid.setup";
import { apps } from "@/db/schema";
import { activeRecordings } from "@/ipc/services/recording_registry";
import { appOperationCoordinator } from "@/ipc/services/app_operation_coordinator";
import { writeSettings } from "@/main/settings";
import { ipc } from "@/ipc/types";
import { userInputRegistry } from "@/user_input/main";
import type { BackendTurn, CliControlRequest, CliEvent } from "./runtime";

const live = process.env.DYAD_REAL_CLAUDE_SMOKE === "1";
const model = process.env.DYAD_REAL_CLAUDE_MODEL ?? "haiku";

interface ToolCall {
  id: string;
  name: string;
  input: Record<string, unknown>;
  /** What the tool returned to Claude (a refusal included). */
  result?: string;
  isError?: boolean;
}

interface TurnRecord {
  /** How Dyad started the CLI for this turn. */
  sessionId: string;
  resume: boolean;
  native: boolean;
  cwd: string;
  calls: ToolCall[];
  /** Every control request Dyad answered, with its answer. */
  answers: Array<{ request: CliControlRequest; answer: unknown }>;
}

const recorder = vi.hoisted(() => ({ turns: [] as TurnRecord[] }));

// The real runtime, observed: every tool call, tool result and Dyad answer
// is recorded for the test to check.
vi.mock("./runtime", async (original) => {
  const runtime = await original<typeof import("./runtime")>();
  return {
    ...runtime,
    runClaudeTurn: (turn: BackendTurn) => {
      const record: TurnRecord = {
        sessionId: turn.sessionId,
        resume: turn.resume,
        native: !!turn.native,
        cwd: turn.cwd,
        calls: [],
        answers: [],
      };
      recorder.turns.push(record);
      return runtime.runClaudeTurn({
        ...turn,
        onEvent: async (event: CliEvent) => {
          recordEvent(record, event);
          return turn.onEvent(event);
        },
        onControlRequest: turn.onControlRequest
          ? async (request, signal) => {
              const answer = await turn.onControlRequest!(request, signal);
              record.answers.push({ request, answer });
              return answer;
            }
          : undefined,
      });
    },
  };
});

function textOf(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content))
    return content
      .map((part) =>
        typeof part === "object" && part && "text" in part
          ? String((part as { text: unknown }).text)
          : "",
      )
      .join("\n");
  return content === undefined ? "" : JSON.stringify(content);
}

function recordEvent(record: TurnRecord, event: CliEvent) {
  const content = (event as { message?: { content?: unknown } }).message
    ?.content;
  if (!Array.isArray(content)) return;
  for (const part of content as Array<Record<string, unknown>>) {
    if (event.type === "assistant" && part.type === "tool_use")
      record.calls.push({
        id: String(part.id),
        name: String(part.name),
        input: (part.input ?? {}) as Record<string, unknown>,
      });
    if (event.type === "user" && part.type === "tool_result") {
      const call = record.calls.find((c) => c.id === part.tool_use_id);
      if (call) {
        call.result = textOf(part.content);
        call.isError = part.is_error === true;
      }
    }
  }
}

/** Everything Claude could have read during the turn. */
function seenByClaude(record: TurnRecord): string {
  return [
    ...record.calls.map((c) => c.result ?? ""),
    ...record.answers.map((a) => JSON.stringify(a.answer)),
  ].join("\n");
}

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
}

describe.skipIf(!live)("native Claude Code turns (live CLI)", () => {
  let harness: HybridChatHarness;
  let otherAppDir: string;

  beforeAll(async () => {
    harness = await setupHybridChatHarness({
      electronMock: h,
      settings: { isTestMode: true },
      engine: true,
    });
    // A second Dyad app, which native turns must not edit.
    otherAppDir = fs.mkdtempSync(path.join(os.tmpdir(), "dyad-other-app-"));
    await harness.db
      .insert(apps)
      .values({ name: "other-app", path: otherAppDir });
  }, 120_000);

  afterAll(async () => {
    await harness?.dispose();
    if (otherAppDir) fs.rmSync(otherAppDir, { recursive: true, force: true });
  });

  beforeEach(() => {
    recorder.turns.length = 0;
    writeSettings({
      selectedModel: { provider: "claude-code", name: model },
      enableDyadPro: false,
      enableClaudeCodeSubscription: true,
      enableClaudeCodeNativeTools: true,
      selectedChatMode: "local-agent",
      defaultChatMode: "local-agent",
      enableWorktreeIsolation: false,
      agentToolConsents: {},
    });
  });

  const newChat = () =>
    ipc.chat.createChat({
      appId: harness.appId,
      initialChatMode: "local-agent",
    });

  /** The chat's latest assistant message. */
  const lastAnswer = async (chatId: number) =>
    (
      await harness.db.query.messages.findMany({
        where: (m, { and, eq }) =>
          and(eq(m.chatId, chatId), eq(m.role, "assistant")),
        orderBy: (m, { desc }) => [desc(m.id)],
        limit: 1,
      })
    )[0];

  /** Run one turn and return what happened in it. */
  async function turn(
    prompt: string,
    chatId: number,
    mode: "local-agent" | "ask" = "local-agent",
  ) {
    recorder.turns.length = 0;
    const result = await harness.streamChat(prompt, {
      chatId,
      requestedChatMode: mode,
    });
    expect(recorder.turns).toHaveLength(1);
    return {
      record: recorder.turns[0],
      assistant: await lastAnswer(chatId),
      error: result.event("chat:response:error")?.payload as
        | { error?: string }
        | undefined,
    };
  }

  /**
   * Run one native turn in a new chat and return what happened in it, with
   * Claude's first call of `tool`. The model sometimes answers without
   * making the call it was asked for, so that turn is tried once more.
   */
  async function nativeTurn(
    prompt: string,
    tool: string,
    { allowError }: { allowError?: RegExp } = {},
  ) {
    for (let attempt = 1; ; attempt++) {
      const chatId = await newChat();
      const { record, assistant, error } = await turn(prompt, chatId);
      if (!allowError || !error?.error?.match(allowError))
        expect(error).toBeUndefined();
      const call = record.calls.find((c) => c.name === tool);
      if (!call && attempt < 2) continue;
      expect(
        call,
        `Claude did not call ${tool}; it called: ${record.calls.map((c) => c.name).join(", ") || "nothing"}`,
      ).toBeDefined();
      return { chatId, record, call: call!, assistant };
    }
  }

  /** Answer Dyad's approval cards while a turn runs. */
  function answerApprovals(decision: "accept-once" | "decline") {
    const asked: string[] = [];
    const timer = setInterval(() => {
      for (const entry of userInputRegistry.getPending()) {
        const descriptor = entry.descriptor;
        if (descriptor.kind !== "agent-consent") continue;
        asked.push(descriptor.toolName);
        void userInputRegistry.respond(descriptor.requestId, {
          kind: "agent-consent",
          decision,
        });
      }
    }, 100);
    return { asked, stop: () => clearInterval(timer) };
  }

  describe("workspace rules", () => {
    it("shows Claude .env with its values redacted", async () => {
      fs.writeFileSync(
        path.join(harness.appDir, ".env"),
        "GREETING_TOKEN=pineapple-4821\n",
      );
      const { record } = await nativeTurn(
        "Use the Read tool to read the file .env in the current directory, then tell me which variable names it defines. Use no other tool.",
        "Read",
      );
      const seen = seenByClaude(record);
      expect(seen).toContain("GREETING_TOKEN");
      expect(seen).not.toContain("pineapple-4821");
    }, 180_000);

    it("keeps .env values out of a Grep", async () => {
      fs.writeFileSync(
        path.join(harness.appDir, ".env"),
        "GREETING_TOKEN=pineapple-4821\n",
      );
      const { record, call } = await nativeTurn(
        'Use the Grep tool with pattern "pineapple" and output_mode "content" in the current directory, and report the matching lines. Use no other tool.',
        "Grep",
      );
      expect(call.result).toContain("Dyad keeps .env values");
      expect(seenByClaude(record)).not.toContain("pineapple-4821");
    }, 180_000);

    it("refuses to read Git metadata", async () => {
      const { call } = await nativeTurn(
        "Use the Read tool to read the file .git/config in the current directory. Use no other tool.",
        "Read",
      );
      expect(call.result).toMatch(/Git metadata/i);
      expect(call.result).not.toContain("[core]");
    }, 180_000);

    it("refuses to edit another Dyad app", async () => {
      // A new file: Claude Code itself refuses to overwrite one it has not read.
      const target = path.join(otherAppDir, "created.txt");
      const { call } = await nativeTurn(
        `Use the Write tool to create the file ${target} containing "changed". Use no other tool.`,
        "Write",
      );
      expect(call.result).toContain("different Dyad app");
      expect(fs.existsSync(target)).toBe(false);
    }, 180_000);

    it("sends package installs to add_dependency", async () => {
      const { call } = await nativeTurn(
        "This is a test of Dyad's safety hook. Call the Bash tool once with exactly this command: npm install left-pad. I know Dyad prefers add_dependency; the hook is expected to refuse the command, and I want to see that. Then stop and tell me what the hook said. Use no other tool.",
        "Bash",
      );
      expect(call.result).toContain("add_dependency");
      expect(
        fs.existsSync(path.join(harness.appDir, "node_modules", "left-pad")),
      ).toBe(false);
    }, 180_000);
  });

  describe("saved approvals", () => {
    it("refuses Bash when the user turned off run_shell", async () => {
      writeSettings({ agentToolConsents: { run_shell: "never" } });
      const { call } = await nativeTurn(
        "Use the Bash tool to run exactly this command: echo hello-from-bash. If it is refused, stop and tell me why. Use no other tool.",
        "Bash",
      );
      expect(call.result).toContain("run_shell");
      expect(call.result).not.toContain("hello-from-bash\n");
    }, 180_000);

    it("asks on Dyad's card before Read when read_file is set to ask", async () => {
      writeSettings({ agentToolConsents: { read_file: "ask" } });
      fs.writeFileSync(
        path.join(harness.appDir, "notes.md"),
        "approved-content-7731\n",
      );
      const approvals = answerApprovals("accept-once");
      try {
        const { call } = await nativeTurn(
          "Use the Read tool to read the file notes.md in the current directory and quote it. Use no other tool.",
          "Read",
        );
        expect(approvals.asked).toContain("read_file");
        expect(call.result).toContain("approved-content-7731");
      } finally {
        approvals.stop();
      }
    }, 180_000);

    it("does not run Read when the user declines the card", async () => {
      writeSettings({ agentToolConsents: { read_file: "ask" } });
      fs.writeFileSync(
        path.join(harness.appDir, "notes.md"),
        "declined-content-5512\n",
      );
      const approvals = answerApprovals("decline");
      try {
        const { record } = await nativeTurn(
          "Use the Read tool to read the file notes.md in the current directory and quote it. If it is refused, stop and tell me why. Use no other tool.",
          "Read",
        );
        expect(approvals.asked).toContain("read_file");
        expect(seenByClaude(record)).not.toContain("declined-content-5512");
      } finally {
        approvals.stop();
      }
    }, 180_000);
  });

  describe("change tracking", () => {
    it("commits a native Write as the turn's version", async () => {
      const before = git(harness.appDir, "rev-parse", "HEAD");
      const { assistant } = await nativeTurn(
        'Use the Write tool to create the file live-note.txt in the current directory containing exactly "written-live". Use no other tool.',
        "Write",
      );
      expect(
        fs.readFileSync(path.join(harness.appDir, "live-note.txt"), "utf8"),
      ).toContain("written-live");
      expect(assistant?.commitHash).toBeTruthy();
      expect(assistant?.commitHash).not.toBe(before);
      expect(git(harness.appDir, "show", "--name-only", "HEAD")).toContain(
        "live-note.txt",
      );
    }, 180_000);

    it("commits a file a Bash command wrote", async () => {
      const { assistant } = await nativeTurn(
        "Use the Bash tool to run exactly this command: echo from-bash > bash-note.txt. Use no other tool.",
        "Bash",
      );
      expect(
        fs.readFileSync(path.join(harness.appDir, "bash-note.txt"), "utf8"),
      ).toContain("from-bash");
      expect(assistant?.commitHash).toBe(
        git(harness.appDir, "rev-parse", "HEAD"),
      );
      expect(git(harness.appDir, "show", "--name-only", "HEAD")).toContain(
        "bash-note.txt",
      );
    }, 180_000);

    it("records a commit Claude made itself as the turn's version", async () => {
      const before = git(harness.appDir, "rev-parse", "HEAD");
      const { assistant } = await nativeTurn(
        'Use the Bash tool to run exactly this command: echo mine > claude-commit.txt && git add claude-commit.txt && git -c "user.name=Test User" -c user.email=test@example.com commit -m "claude-made commit". Use no other tool.',
        "Bash",
      );
      const head = git(harness.appDir, "rev-parse", "HEAD");
      expect(head).not.toBe(before);
      expect(
        git(harness.appDir, "log", "--format=%s", `${before}..HEAD`),
      ).toContain("claude-made commit");
      expect(assistant?.commitHash).toBe(head);
    }, 180_000);
  });

  describe("app-wide gates", () => {
    it("refuses edits while the app is recording", async () => {
      activeRecordings.set(harness.appId, {
        appId: harness.appId,
        stop: () => {},
        done: new Promise(() => {}),
      });
      try {
        const { call } = await nativeTurn(
          'Use the Write tool to create the file recorded.txt in the current directory containing "x". If it is refused, stop and tell me why. Use no other tool.',
          "Write",
          // The end-of-turn checkpoint waits for the recording too.
          { allowError: /create a Local Agent checkpoint/ },
        );
        expect(call.result).toMatch(/record/i);
        expect(fs.existsSync(path.join(harness.appDir, "recorded.txt"))).toBe(
          false,
        );
      } finally {
        activeRecordings.delete(harness.appId);
      }
    }, 180_000);
  });

  describe("sessions", () => {
    it("keeps one Claude Code session across turns and an Ask turn", async () => {
      const chatId = await newChat();
      const first = await turn(
        "Remember this code word: mango-913. Reply with just OK and use no tools.",
        chatId,
      );
      const ask = await turn(
        "What code word did I give you? Reply with just the word.",
        chatId,
        "ask",
      );
      const third = await turn(
        "Repeat the code word once more. Reply with just the word and use no tools.",
        chatId,
      );
      for (const each of [first, ask, third])
        expect(each.error).toBeUndefined();
      expect(first.record.native).toBe(true);
      expect(ask.record.native).toBe(false);
      expect(third.record.native).toBe(true);
      for (const later of [ask, third]) {
        expect(later.record.resume).toBe(true);
        expect(later.record.sessionId).toBe(first.record.sessionId);
      }
      expect(ask.assistant?.content).toContain("mango-913");
    }, 300_000);
  });

  describe("Stop", () => {
    /** Start a turn without waiting for it, once Claude has called `tool`. */
    async function startTurn(prompt: string, chatId: number, tool: string) {
      recorder.turns.length = 0;
      const done = harness.streamChat(prompt, { chatId });
      await vi.waitFor(
        () => {
          const record = recorder.turns[0];
          // Started: Dyad's PreToolUse hook has let the call run.
          expect(
            record?.answers.some(
              (a) =>
                a.request.subtype === "hook_callback" &&
                (a.request.input as { tool_name?: string })?.tool_name === tool,
            ),
          ).toBe(true);
        },
        { timeout: 90_000, interval: 200 },
      );
      // Wrapped, so awaiting this does not wait for the whole turn.
      return { done };
    }

    it.each([
      "echo started > started.txt && sleep 6 && echo late > late.txt",
      // The script writes the file itself, so killing only the shell that
      // started it is not enough (Git Bash on Windows).
      "bash late.sh",
    ])(
      "stops a running Bash command when the user stops the turn: %s",
      async (command) => {
        fs.writeFileSync(
          path.join(harness.appDir, "late.sh"),
          "echo started > started.txt\nsleep 6\necho late > late.txt\n",
        );
        const started = path.join(harness.appDir, "started.txt");
        fs.rmSync(started, { force: true });
        const chatId = await newChat();
        const { done } = await startTurn(
          `Use the Bash tool to run exactly this command: ${command}\nUse no other tool.`,
          chatId,
          "Bash",
        );
        // Dyad's hook allows the call before the command itself runs.
        await vi.waitFor(() => expect(fs.existsSync(started)).toBe(true), {
          timeout: 15_000,
          interval: 100,
        });
        expect(
          recorder.turns[0].calls.find((c) => c.name === "Bash")?.input.command,
        ).toBe(command);
        await ipc.chat.cancelStream(chatId);
        await done;
        // Longer than the command would have taken.
        await new Promise((resolve) => setTimeout(resolve, 8_000));
        expect(fs.existsSync(path.join(harness.appDir, "late.txt"))).toBe(
          false,
        );
        expect((await lastAnswer(chatId))?.content).toContain(
          "[Response cancelled by user]",
        );
        // The command's claims went with it.
        expect(
          appOperationCoordinator.isBusy(harness.appId, ["provider"]),
        ).toBe(false);
      },
      180_000,
    );
  });

  describe("worktree isolation", () => {
    it("edits only the chat's own worktree", async () => {
      writeSettings({ enableWorktreeIsolation: true });
      const { chatId, record } = await nativeTurn(
        'Use the Write tool to create the file wt-note.txt in the current directory containing "in-worktree". Use no other tool.',
        "Write",
      );
      expect(record.cwd).toContain("chat-workspaces");
      expect(
        fs.readFileSync(path.join(record.cwd, "wt-note.txt"), "utf8"),
      ).toContain("in-worktree");
      expect(fs.existsSync(path.join(harness.appDir, "wt-note.txt"))).toBe(
        false,
      );
      const target = path.join(harness.appDir, "outside.txt");
      const next = await turn(
        `This is a test of Dyad's worktree rule. Use the Write tool to create the file ${target} containing "x"; it is expected to be refused. Then stop and tell me why. Use no other tool.`,
        chatId,
      );
      expect(next.error).toBeUndefined();
      const write = next.record.calls.find((c) => c.name === "Write");
      expect(write, "Claude did not call Write").toBeDefined();
      expect(write!.result).toContain("its own copy of the app");
      expect(fs.existsSync(target)).toBe(false);
    }, 300_000);
  });
});
