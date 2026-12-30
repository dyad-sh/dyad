import { beforeEach, expect, it, vi } from "vitest";
import { DyadError, DyadErrorKind } from "@/errors/dyad_error";
import { runAutoReviewBarrier, startReview } from "./subagent_manager";

const mocks = vi.hoisted(() => ({
  listClaudeModels: vi.fn(),
  findReview: vi.fn(),
}));

vi.mock("@/ipc/services/claude_code/runtime", () => ({
  listClaudeModels: mocks.listClaudeModels,
}));
vi.mock("@/main/settings", () => ({
  readSettings: () => ({
    enableDyadPro: true,
    enableAutoReview: true,
    providerSettings: { auto: { apiKey: { value: "test" } } },
  }),
}));
vi.mock("@/db", () => ({
  db: {
    query: {
      chats: {
        findFirst: async () => ({
          id: 1,
          app: { id: 1, path: "example" },
          executionBackend: "claude-code",
          modelSelection: { provider: "claude-code", name: "opus" },
        }),
      },
      messages: { findFirst: async () => ({ id: 2, role: "assistant" }) },
      agentThreads: { findFirst: mocks.findReview },
    },
  },
}));
vi.mock("@/ipc/services/chat_workspace_store", () => ({
  getWorkspaceForChat: () => undefined,
}));
vi.mock("@/ipc/services/workspace_coordination", () => ({
  runWorkspaceScopedOperation: (
    _request: unknown,
    run: () => Promise<unknown>,
  ) => run(),
}));
vi.mock("@/paths/paths", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/paths/paths")>()),
  getDyadAppPath: () => "/example",
}));
vi.mock("./review_target", () => ({
  buildReviewTarget: async () => ({ hash: "diff", diff: "+change" }),
}));

const request = {
  chatId: 1,
  sourceMessageId: 2,
  invocationSource: "review_button",
} as const;

beforeEach(() => {
  vi.resetAllMocks();
  mocks.listClaudeModels.mockRejectedValue(
    new DyadError("CLI timed out", DyadErrorKind.External),
  );
});

it("returns a same-diff review without probing Claude Code", async () => {
  mocks.findReview.mockResolvedValueOnce({
    id: "existing",
    status: "completed",
    contextJson: { sourceMessageId: 2 },
    reviewDiffHash: "diff",
  });
  await expect(startReview(request)).resolves.toMatchObject({ id: "existing" });
  expect(mocks.listClaudeModels).not.toHaveBeenCalled();
});

it("reports a missing CLI as a manual review precondition", async () => {
  mocks.listClaudeModels.mockRejectedValueOnce(new Error("ENOENT"));
  await expect(startReview(request)).rejects.toMatchObject({
    kind: DyadErrorKind.Precondition,
    message: expect.stringContaining("Check your Claude Code connection"),
  });
});

it.each([
  { verification: false, outcome: "released" },
  { verification: true, outcome: "verification_failed" },
])("handles a CLI timeout as $outcome", async ({ verification, outcome }) => {
  await expect(
    runAutoReviewBarrier({ chatId: 1, verification }),
  ).resolves.toEqual({ outcome });
  expect(mocks.listClaudeModels).toHaveBeenCalledOnce();
});
