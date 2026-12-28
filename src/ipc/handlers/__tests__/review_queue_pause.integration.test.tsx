import { cleanup } from "@testing-library/react";
import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  it,
  vi,
} from "vitest";

import * as persistence from "@/chat_stream/persistence";
import * as toast from "@/lib/toast";
import * as subagentManager from "@/pro/main/ipc/handlers/local_agent/subagents/subagent_manager";
import { h } from "@/testing/hybrid.setup";
import {
  setupHybridChatHarness,
  type HybridChatHarness,
} from "@/testing/hybrid_chat_harness";

describe("empty queue paused for automatic review (integration)", () => {
  let harness: HybridChatHarness;

  beforeAll(async () => {
    harness = await setupHybridChatHarness({
      electronMock: h,
      engine: true,
      chatMode: "local-agent",
      settings: {
        isTestMode: true,
        enableDyadPro: true,
        enableAutoReview: true,
        providerSettings: { auto: { apiKey: { value: "testdyadkey" } } },
      },
    });
  }, 60_000);

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  afterAll(async () => {
    await harness?.dispose();
  });

  it("leaves the pause to main until the review ends", async () => {
    let finishReview: () => void = () => undefined;
    const runReview = vi
      .spyOn(subagentManager, "runAutoReviewBarrier")
      .mockImplementation(
        () =>
          new Promise((resolve) => {
            finishReview = () => resolve({ outcome: "released" });
          }),
      );
    const showError = vi.spyOn(toast, "showError");
    const chatId = await harness.createChat();
    const queuePaused = () =>
      persistence.loadChatQueue(harness.db, chatId).queuePaused;
    harness.mount({ chatId });

    const { send } = await harness.typeInChat("tc=local-agent/basic-write", {
      chatId,
    });
    send();
    await harness.waitForStreamEnd(chatId, 30_000);
    await vi.waitFor(() => expect(runReview).toHaveBeenCalledOnce(), {
      timeout: 10_000,
    });

    // Long enough for the mounted chat input to have resumed the queue.
    await new Promise((resolve) => setTimeout(resolve, 500));
    await harness.bridge.settleInFlight();
    expect(queuePaused()).toBe(true);

    finishReview();
    await vi.waitFor(() => expect(queuePaused()).toBe(false), {
      timeout: 10_000,
    });
    await harness.bridge.settleInFlight();
    expect(showError).not.toHaveBeenCalled();
  }, 60_000);
});
