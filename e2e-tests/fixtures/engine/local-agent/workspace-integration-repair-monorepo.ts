import type { LocalAgentFixture } from "../../../../testing/fake-llm-server/localAgentTypes";

export const fixture: LocalAgentFixture = {
  turns: [
    { toolCalls: [{ name: "read_file", args: { path: "../../shared.txt" } }] },
    {
      toolCalls: [
        {
          name: "write_file",
          args: { path: "../../shared.txt", content: "chat and target\n" },
        },
      ],
    },
    { text: "Combined both changes to the shared file." },
  ],
};
