import type { LocalAgentFixture } from "../../../../testing/fake-llm-server/localAgentTypes";

/** Tool-only steps, so the Implementer hits its 100-step limit with no text. */
export const fixture: LocalAgentFixture = {
  description: "Implementer uses every model step on tool calls",
  turns: Array.from({ length: 101 }, () => ({
    toolCalls: [{ name: "read_file", args: { path: "package.json" } }],
  })),
};
