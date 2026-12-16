import type { LocalAgentFixture } from "../../../../testing/fake-llm-server/localAgentTypes";

export const fixture: LocalAgentFixture = {
  description:
    "Risk-based validation: a second TypeScript-only edit after a merge",
  turns: [
    {
      text: "Updating src/greeting.ts.",
      toolCalls: [
        {
          name: "write_file",
          args: {
            path: "src/greeting.ts",
            content: 'export const greeting = "hello again";\n',
            description: "Update greeting",
          },
        },
      ],
    },
    { text: "Updated the greeting." },
  ],
};
