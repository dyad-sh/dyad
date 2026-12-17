import { describe, expect, it } from "vitest";
import { planClaudeSession } from "./session";

const ready = { claudeSessionId: "s1", claudeSessionState: "ready" };
const base = {
  sessionId: "s1",
  fingerprint: "strict-a",
  appFingerprint: "app",
  usageBaseline: {},
};
const plan = (
  overrides: Partial<Parameters<typeof planClaudeSession>[0]> = {},
) =>
  planClaudeSession({
    chat: ready,
    manifest: base,
    strictFingerprint: "strict-a",
    appFingerprint: "app",
    continuityRequested: false,
    assistantMessageIds: [1, 2],
    currentMessageId: 3,
    newSessionId: () => "new",
    ...overrides,
  });

describe("planClaudeSession", () => {
  it("keeps the original strict behavior without native tools", () => {
    expect(plan()).toEqual({
      resume: true,
      sessionId: "s1",
      continuity: false,
    });
    expect(plan({ strictFingerprint: "strict-b" })).toMatchObject({
      resume: false,
      sessionId: "new",
      reason: "changed",
    });
  });

  it("resumes across prompt and tool changes once native tools are on", () => {
    expect(
      plan({ strictFingerprint: "strict-b", continuityRequested: true }),
    ).toEqual({ resume: true, sessionId: "s1", continuity: true });
  });

  it("stays continuous after native tools are turned off again", () => {
    expect(
      plan({
        manifest: { ...base, continuity: true },
        strictFingerprint: "strict-b",
      }),
    ).toEqual({ resume: true, sessionId: "s1", continuity: true });
  });

  it("starts fresh for a different app or an interrupted session", () => {
    expect(
      plan({ continuityRequested: true, appFingerprint: "other" }),
    ).toMatchObject({ resume: false, reason: "changed" });
    expect(
      plan({
        continuityRequested: true,
        chat: { claudeSessionId: "s1", claudeSessionState: "interrupted" },
      }),
    ).toMatchObject({ resume: false, reason: "interrupted" });
  });

  it("continues the session in a second pass of the same turn", () => {
    // A todo follow-up runs the model again for the message it is already
    // answering; that message is not part of the earlier history.
    expect(
      plan({
        continuityRequested: true,
        manifest: { ...base, continuity: true, lastMessageId: 3 },
        assistantMessageIds: [1, 2],
        currentMessageId: 3,
      }),
    ).toEqual({ resume: true, sessionId: "s1", continuity: true });
  });

  it("resumes when the last answered message is still in the history", () => {
    expect(
      plan({
        continuityRequested: true,
        manifest: { ...base, continuity: true, lastMessageId: 2 },
      }),
    ).toEqual({ resume: true, sessionId: "s1", continuity: true });
  });

  it("starts fresh from Dyad's history when the answered message is gone", () => {
    expect(
      plan({
        continuityRequested: true,
        manifest: { ...base, continuity: true, lastMessageId: 9 },
      }),
    ).toMatchObject({
      resume: false,
      sessionId: "new",
      reason: "history-changed",
    });
  });
});
