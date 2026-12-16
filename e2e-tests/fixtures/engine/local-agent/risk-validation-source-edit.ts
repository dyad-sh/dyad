import type { LocalAgentFixture } from "../../../../testing/fake-llm-server/localAgentTypes";

export const fixture: LocalAgentFixture = {
  description: "Risk-based validation: a TypeScript-only edit under src/",
  turns: [
    {
      text: "Adding src/greeting.ts.",
      toolCalls: [
        {
          name: "write_file",
          args: {
            path: "src/greeting.ts",
            content: 'export const greeting = "hello";\n',
            description: "Add greeting",
          },
        },
      ],
    },
    { text: "Added the greeting." },
  ],
};
