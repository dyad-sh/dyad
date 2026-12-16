import type { LocalAgentFixture } from "../../../../testing/fake-llm-server/localAgentTypes";

export const fixture: LocalAgentFixture = {
  description: "Risk-based validation: a non-TypeScript edit under src/",
  turns: [
    {
      text: "Adding src/greeting.css.",
      toolCalls: [
        {
          name: "write_file",
          args: {
            path: "src/greeting.css",
            content: ".greeting {\n  color: teal;\n}\n",
            description: "Add greeting styles",
          },
        },
      ],
    },
    { text: "Added the greeting styles." },
  ],
};
