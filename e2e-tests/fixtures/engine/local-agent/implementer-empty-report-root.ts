import type { LocalAgentFixture } from "../../../../testing/fake-llm-server/localAgentTypes";

export const fixture: LocalAgentFixture = {
  description: "Root delegates to implementer-empty-report, then finishes the work",
  turns: [
    {
      text: "I'll delegate this change.",
      toolCalls: [
        {
          name: "spawn_agent",
          args: {
            persona: "implementer",
            task_name: "Recovery task",
            assignment: "tc=local-agent/implementer-empty-report",
            scope: ["src/recovery"],
          },
        },
      ],
    },
    {
      text: "I'll finish the remaining work myself.",
      toolCalls: [
        {
          name: "write_file",
          args: {
            path: "src/recovery/root-empty-report.ts",
            content: "export const fromRoot = true;\n",
            description: "Finish the work in the root agent",
          },
        },
      ],
    },
    { text: "The change is finished." },
  ],
};
