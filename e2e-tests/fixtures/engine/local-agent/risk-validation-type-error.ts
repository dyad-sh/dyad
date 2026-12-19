import type { LocalAgentFixture } from "../../../../testing/fake-llm-server/localAgentTypes";

export const fixture: LocalAgentFixture = {
  description:
    "Risk-based validation: a TypeScript-only edit that adds a type error",
  turns: [
    {
      text: "Adding src/broken.ts.",
      toolCalls: [
        {
          name: "write_file",
          args: {
            path: "src/broken.ts",
            content: 'export const count: number = "not a number";\n',
            description: "Add count",
          },
        },
      ],
    },
    { text: "Added the count." },
  ],
};
