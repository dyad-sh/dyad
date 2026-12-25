import { beforeEach, expect, it, vi } from "vitest";
import {
  prepareReviewerModel,
  resolveReviewerSettings,
} from "./reviewer_model";
import { getModelPreferenceKey } from "@/lib/modelEffort";

const mocks = vi.hoisted(() => ({
  settings: vi.fn(),
  client: vi.fn(),
  preflight: vi.fn(),
}));
vi.mock("@/main/settings", () => ({ readSettings: mocks.settings }));
vi.mock("@/ipc/utils/read_env", () => ({ getEnvVar: () => undefined }));
vi.mock("@/ipc/utils/findLanguageModel", () => ({
  findLanguageModel: async () => undefined,
}));
vi.mock("@/ipc/utils/get_model_client", () => ({
  getModelClient: mocks.client,
}));
vi.mock("@/ipc/services/subscription_turn_preflight", () => ({
  preflightSubscriptionTurn: mocks.preflight,
}));

const chat = {
  id: 42,
  chatMode: "local-agent" as const,
  executionBackend: "dyad" as const,
};
const defaultModel = { provider: "auto", name: "auto" };

beforeEach(() => {
  vi.resetAllMocks();
  mocks.settings.mockReturnValue({
    enableDyadPro: true,
    providerSettings: { auto: { apiKey: { value: "test" } } },
    selectedChatMode: "build",
    selectedModel: defaultModel,
    modelEffortPreferences: { [getModelPreferenceKey(defaultModel)]: "high" },
    proModelUsage: "pro",
  });
});

it("uses the stored chat selection even when absent from the built-in catalog", async () => {
  const modelSelection = {
    provider: "anthropic",
    name: "chat-model",
    effortLevel: "low",
  };
  const settings = await resolveReviewerSettings({ ...chat, modelSelection });
  expect(settings).toMatchObject({
    selectedModel: modelSelection,
    selectedChatMode: "local-agent",
  });
  const signal = new AbortController().signal;
  const model = { ...modelSelection, connection: "pro" };
  mocks.preflight.mockResolvedValue({ model });
  mocks.settings.mockImplementation(() => {
    throw new Error("must retain the queued selection");
  });
  const prepared = await prepareReviewerModel(chat.id, settings, signal);
  expect(mocks.preflight).toHaveBeenCalledWith(
    modelSelection,
    settings,
    signal,
    expect.any(Map),
  );
  expect(mocks.client).toHaveBeenCalledWith(
    model,
    expect.objectContaining({ selectedModel: model }),
    model,
    expect.objectContaining({ chatId: chat.id }),
  );
  expect(prepared.selectedModel).toEqual(model);
});

it("inherits Auto and the default effort for a legacy chat without a saved selection", async () => {
  const settings = await resolveReviewerSettings({
    ...chat,
    modelSelection: null,
  });
  expect(settings.selectedModel).toEqual({
    ...defaultModel,
    effortLevel: "high",
  });
});

vi.mock("@/ipc/services/claude_code/runtime", () => ({
  listClaudeModels: async () => [
    { value: "opus", resolvedModel: "claude-opus-5" },
  ],
}));
vi.mock("@/ipc/shared/remote_language_model_catalog", () => ({
  getBuiltinLanguageModelCatalog: async () => ({
    modelsByProvider: {
      openrouter: [{ apiName: "anthropic/claude-opus-5", type: "cloud" }],
    },
  }),
}));

it("matches a Claude Code alias to the same standalone model for review", async () => {
  const settings = await resolveReviewerSettings({
    ...chat,
    executionBackend: "claude-code",
    modelSelection: {
      provider: "claude-code",
      name: "opus",
      effortLevel: "high",
    },
  });
  expect(settings.selectedModel).toEqual({
    provider: "openrouter",
    name: "anthropic/claude-opus-5",
    effortLevel: "high",
  });
  expect(settings.proModelUsage).toBe("pro");
});

it("does not silently substitute another Claude version", async () => {
  await expect(
    resolveReviewerSettings({
      ...chat,
      executionBackend: "claude-code",
      modelSelection: {
        provider: "claude-code",
        name: "claude-other",
        effortLevel: "medium",
      },
    }),
  ).rejects.toThrow("could not find a Dyad Pro equivalent");
});
