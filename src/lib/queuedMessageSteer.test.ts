import { describe, expect, it } from "vitest";
import type { QueuedMessageItem } from "@/atoms/chatAtoms";
import { canSendQueuedMessageNow } from "./queuedMessageSteer";

const message = (overrides: Partial<QueuedMessageItem> = {}) =>
  ({
    id: "q1",
    prompt: "Also add a footer",
    ...overrides,
  }) as QueuedMessageItem;

describe("canSendQueuedMessageNow", () => {
  it("allows plain text meant for Agent mode", () => {
    expect(canSendQueuedMessageNow(message())).toBe(true);
    expect(
      canSendQueuedMessageNow(message({ requestedChatMode: "local-agent" })),
    ).toBe(true);
  });

  it("keeps a message queued in another mode for its own turn", () => {
    for (const mode of ["ask", "plan", "build"] as const)
      expect(
        canSendQueuedMessageNow(message({ requestedChatMode: mode })),
      ).toBe(false);
  });

  it("keeps messages that need Dyad's processing for their own turn", () => {
    for (const prompt of [
      "Compare with @app:Other",
      "/security-review",
      "Use @prompt:12",
      "Match @media:logo.png",
      "Please use /webapp-testing",
      "   ",
    ])
      expect(canSendQueuedMessageNow(message({ prompt }))).toBe(false);
    // A path is not a skill.
    expect(
      canSendQueuedMessageNow(message({ prompt: "Look in src/components" })),
    ).toBe(true);
    expect(
      canSendQueuedMessageNow(
        message({ attachments: [{}] as QueuedMessageItem["attachments"] }),
      ),
    ).toBe(false);
  });
});
