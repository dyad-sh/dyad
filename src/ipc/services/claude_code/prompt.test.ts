import { describe, expect, it, vi } from "vitest";
import { DyadErrorKind } from "@/errors/dyad_error";
import {
  claudeConversation,
  nativePromptFooter,
  nativeSlashCommand,
  refuseFallbackSlashCommand,
} from "./prompt";

it.each([
  {
    type: "file" as const,
    mediaType: "image/png",
    data: "x".repeat(8 * 1024 * 1024 + 1),
  },
  { type: "file" as const, mediaType: "application/zip", data: "eA==" },
  { type: "text" as const, text: "x".repeat(256 * 1024 + 1) },
])("classifies user attachment/context refusals as validation", (part) => {
  expect(() =>
    claudeConversation([{ role: "user", content: [part] }], false),
  ).toThrow(expect.objectContaining({ kind: DyadErrorKind.Validation }));
});

it("classifies unresolved attachment URLs as validation without fetching", () => {
  expect(() =>
    claudeConversation(
      [
        {
          role: "user",
          content: [
            {
              type: "file",
              mediaType: "image/png",
              data: new URL("https://example.test/image.png"),
            },
          ],
        },
      ],
      false,
    ),
  ).toThrow(expect.objectContaining({ kind: DyadErrorKind.Validation }));
});

it("bounds the complete UTF-8 prompt including oversized questionnaire recovery", () => {
  const recovery = Array.from({ length: 50 }, (_, i) => ({
    id: i,
    outcome: "answered",
    answers: { label: "🌍".repeat(20000) },
  }));
  recovery.push({
    id: 50,
    outcome: "answered",
    answers: { label: "latest answer" },
  });
  const result = claudeConversation(
    [
      { role: "user", content: [{ type: "text", text: "🌍".repeat(70000) }] },
      {
        role: "assistant",
        content: [{ type: "text", text: "previous response" }],
      },
      { role: "user", content: [{ type: "text", text: "latest request" }] },
    ],
    false,
    recovery,
  );
  expect(Buffer.byteLength(result.text)).toBeLessThanOrEqual(256 * 1024);
  expect(result.text).toContain("latest answer");
  expect(result.text).toContain("latest request");
  expect(result.text).toContain("questionnaire outcomes omitted");
  expect(result.text).not.toContain("🌍".repeat(20000));
});

describe("nativeSlashCommand", () => {
  const commands = new Set(["compact", "review", "my-plugin:deploy"]);
  const names = async () => commands;
  const user = (text: string) => ({
    role: "user" as const,
    content: [{ type: "text" as const, text }],
  });
  const assistant = {
    role: "assistant" as const,
    content: [{ type: "text" as const, text: "Done" }],
  };

  it("sends a known command exactly as typed in a resumed session", async () => {
    expect(
      await nativeSlashCommand(
        [assistant, user("/review src/App.tsx")],
        true,
        names,
      ),
    ).toBe("/review src/App.tsx");
    expect(
      await nativeSlashCommand([user("/my-plugin:deploy")], true, names),
    ).toBe("/my-plugin:deploy");
  });

  it("drops Dyad's appended reminders from the command", async () => {
    expect(
      await nativeSlashCommand(
        [
          user(
            "/compact\n\n<system-reminder>Previous assistant message created commit: abc.</system-reminder>",
          ),
        ],
        true,
        names,
      ),
    ).toBe("/compact");
  });

  it("runs a command as the first message of a new chat", async () => {
    expect(await nativeSlashCommand([user("/review")], false, names)).toBe(
      "/review",
    );
  });

  it("refuses a command in a fresh session that has history", async () => {
    // In a restarted session the CLI would never see the command.
    await expect(
      nativeSlashCommand(
        [user("Build a todo app"), assistant, user("/review")],
        false,
        names,
      ),
    ).rejects.toThrow(/Send a regular message first, then run the command/);
    // Ordinary text in the same state is sent with the conversation.
    expect(
      await nativeSlashCommand(
        [user("Build a todo app"), assistant, user("Add a footer")],
        false,
        names,
      ),
    ).toBeUndefined();
  });

  it("refuses /clear, which would not clear Dyad's chat", async () => {
    // Also when the CLI's commands could not be listed.
    const none = async () => new Set<string>();
    for (const resume of [true, false])
      await expect(
        nativeSlashCommand([user("/clear")], resume, none),
      ).rejects.toMatchObject({
        kind: DyadErrorKind.Precondition,
        message: expect.stringContaining("Start a new chat"),
      });
  });

  it("treats unknown names and paths as ordinary text", async () => {
    for (const text of ["/etc/hosts is broken", "/unknown", "review /src"])
      expect(
        await nativeSlashCommand([user(text)], true, names),
      ).toBeUndefined();
  });

  it("lists commands only when the message starts with a slash", async () => {
    const native = vi.fn(async () => commands);
    expect(
      await nativeSlashCommand([user("Add a footer")], true, native),
    ).toBeUndefined();
    expect(native).not.toHaveBeenCalled();
    expect(await nativeSlashCommand([user("/review")], true, native)).toBe(
      "/review",
    );
    expect(native).toHaveBeenCalledOnce();

    const load = vi.fn(async () => commands);
    await refuseFallbackSlashCommand([user("Add a footer")], load, "fix it");
    expect(load).not.toHaveBeenCalled();
    await refuseFallbackSlashCommand([user("/unknown")], load, "fix it");
    await expect(
      refuseFallbackSlashCommand([user("/review")], load, "fix it"),
    ).rejects.toThrow(/fix it/);
    expect(load).toHaveBeenCalledTimes(2);
  });
});

describe("native prompt footer", () => {
  it("names the offered Dyad tools that spend Dyad credits", () => {
    const footer = nativePromptFooter([
      "restart_app",
      "web_fetch",
      "generate_image",
    ]);
    expect(footer).toContain(
      "mcp__dyad__web_fetch, mcp__dyad__generate_image run on Dyad's AI service and use the user's Dyad credits",
    );
    expect(footer).not.toContain("mcp__dyad__restart_app run");
    // Nothing to say when no such tool is offered.
    expect(nativePromptFooter(["restart_app"])).not.toContain("credits");
  });

  it("tells Claude on Windows that file tools need Windows paths", () => {
    expect(nativePromptFooter([], "win32")).toContain(
      "your file tools need Windows paths (C:\\...)",
    );
    expect(nativePromptFooter([], "linux")).not.toContain("Git Bash");
  });
});
