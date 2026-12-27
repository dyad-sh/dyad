// @vitest-environment node
//
// A node chat-flow integration test despite the plain `.test.ts` suffix, like
// local_agent_concurrent_writers.test.ts; see rules/hybrid-testing.md.
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => {
  process.env.NODE_ENV = "development";
  return { ipcHandlers: new Map() };
});

vi.mock("electron", async () => {
  const { createElectronMock } = await import("@/testing/electron_mock");
  return createElectronMock(h);
});

import { agentMessages, agentThreads, chats, messages } from "@/db/schema";
import {
  setupChatFlowHarness,
  type ChatFlowHarness,
} from "@/testing/chat_flow_harness";
import { and, desc, eq } from "drizzle-orm";

describe("root turns after an Implementer stops early (integration)", () => {
  let harness: ChatFlowHarness;

  beforeAll(async () => {
    harness = await setupChatFlowHarness({
      electronMock: h,
      engine: true,
      chatMode: "local-agent",
      autoApprove: true,
      settings: {
        isTestMode: true,
        enableDyadPro: true,
        enableImplementerSubagent: true,
        enableCodeExplorer: false,
        providerSettings: { auto: { apiKey: { value: "testdyadkey" } } },
      },
    });
  }, 60_000);

  afterAll(async () => {
    await harness?.dispose();
  });

  async function runRoot(fixture: string) {
    const [chat] = await harness.db
      .insert(chats)
      .values({ appId: harness.appId, chatMode: "local-agent" })
      .returning({ id: chats.id });
    const outcome = await harness.streamChat(`tc=local-agent/${fixture}`, {
      chatId: chat.id,
    });
    const thread = await harness.db.query.agentThreads.findFirst({
      where: eq(agentThreads.chatId, chat.id),
    });
    const report = await harness.db.query.agentMessages.findFirst({
      where: and(
        eq(agentMessages.threadId, thread!.id),
        eq(agentMessages.role, "assistant"),
      ),
    });
    const assistant = await harness.db.query.messages.findFirst({
      where: and(eq(messages.chatId, chat.id), eq(messages.role, "assistant")),
      orderBy: [desc(messages.id)],
    });
    return {
      error: outcome.event("chat:response:error"),
      thread: thread!,
      report: report?.content,
      assistant: assistant!,
    };
  }

  it("finishes and commits with a warning when the Implementer's model fails", async () => {
    const { error, thread, assistant } = await runRoot(
      "implementer-model-error-root",
    );

    expect(thread.status).toBe("failed");
    expect(error).toBeUndefined();
    expect(assistant.commitHash).toBeTruthy();
    expect(assistant.content).toContain('title="Implementer failed"');
    expect(assistant.content).toContain(
      "Recovery task (failed): Simulated model failure.",
    );
    expect(harness.appFileExists("src/recovery/model-error.ts")).toBe(true);
    expect(harness.appFileExists("src/recovery/root-model-error.ts")).toBe(
      true,
    );
  }, 60_000);

  it("asks for a report when the Implementer ends without text", async () => {
    const { error, thread, report, assistant } = await runRoot(
      "implementer-empty-report-root",
    );

    expect(thread.status).toBe("completed");
    expect(report).toBeTruthy();
    expect(error).toBeUndefined();
    expect(assistant.commitHash).toBeTruthy();
    expect(assistant.content).not.toContain('title="Implementer');
  }, 60_000);

  it("reports a partial result when the last allowed step is a tool call", async () => {
    const { error, thread, assistant } = await runRoot(
      "implementer-step-limit-root",
    );

    expect(thread.status).toBe("partial");
    expect(thread.toolCallCount).toBe(100);
    expect(error).toBeUndefined();
    expect(assistant.commitHash).toBeTruthy();
    expect(assistant.content).toContain('title="Implementer step limit"');
  }, 90_000);
});
