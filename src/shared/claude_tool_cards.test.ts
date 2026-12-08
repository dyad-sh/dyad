import { describe, expect, it } from "vitest";
import { claudeToolCardText } from "./claude_tool_cards";

const card = (value: Record<string, unknown>) =>
  JSON.stringify({ state: "finished", body: "", ...value });

describe("claudeToolCardText", () => {
  it("says which tool ran on which file or command, never its output", () => {
    expect(
      claudeToolCardText(
        card({
          kind: "edit",
          title: "Edit",
          path: "src/App.tsx",
          body: "SECRET file contents",
        }),
      ),
    ).toBe("[Edit: src/App.tsx]");
    expect(
      claudeToolCardText(
        card({
          kind: "shell",
          tool: "Bash",
          subject: "npm test\nsecond line",
          body: "output",
        }),
      ),
    ).toBe("[Bash: npm test]");
  });

  it("keeps a search's pattern and folder, and never cuts an emoji in half", () => {
    expect(
      claudeToolCardText(
        card({
          kind: "search",
          tool: "Grep",
          subject: "LoginForm",
          path: "src/",
        }),
      ),
    ).toBe("[Grep: LoginForm in src/]");
    const text = claudeToolCardText(
      card({ kind: "shell", tool: "Bash", subject: `${"a".repeat(199)}😀` }),
    )!;
    expect(text).toBe(`[Bash: ${"a".repeat(199)}…]`);
  });

  it("keeps the full text of a message sent into a running turn", () => {
    expect(
      claudeToolCardText(
        card({ kind: "status", tool: "steer", body: "Also add a footer" }),
      ),
    ).toBe("[sent while Claude was working] Also add a footer");
  });

  it("returns undefined for anything that is not a card", () => {
    expect(claudeToolCardText("not json")).toBeUndefined();
    expect(
      claudeToolCardText(JSON.stringify({ kind: "nope" })),
    ).toBeUndefined();
  });
});
