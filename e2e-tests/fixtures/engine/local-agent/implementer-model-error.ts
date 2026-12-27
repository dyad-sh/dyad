import type { LocalAgentFixture } from "../../../../testing/fake-llm-server/localAgentTypes";

export const fixture: LocalAgentFixture = {
  description: "Implementer edits a file, then its model request fails",
  turns: [
    {
      toolCalls: [
        {
          name: "write_file",
          args: {
            path: "src/recovery/model-error.ts",
            content: "export const fromImplementer = true;\n",
            description: "Record the Implementer's edit",
          },
        },
      ],
    },
    { errorStatus: 400 },
  ],
};
