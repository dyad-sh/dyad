import type { LocalAgentFixture } from "../../../../testing/fake-llm-server/localAgentTypes";

export const fixture: LocalAgentFixture = {
  description: "Implementer edits a file, then ends without any text",
  turns: [
    {
      toolCalls: [
        {
          name: "write_file",
          args: {
            path: "src/recovery/empty-report.ts",
            content: "export const fromImplementer = true;\n",
            description: "Record the Implementer's edit",
          },
        },
      ],
    },
    { text: "" },
  ],
};
