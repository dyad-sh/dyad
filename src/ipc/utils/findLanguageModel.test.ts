import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  clearLMStudioModelsCacheForTests,
  findLanguageModel,
} from "@/ipc/utils/findLanguageModel";
import { getLanguageModels } from "@/ipc/shared/language_model_helpers";
import { fetchLMStudioModels } from "@/ipc/handlers/local_model_lmstudio_handler";

vi.mock("@/ipc/shared/language_model_helpers", () => ({
  getLanguageModels: vi.fn(),
}));

vi.mock("@/ipc/handlers/local_model_lmstudio_handler", () => ({
  fetchLMStudioModels: vi.fn(),
}));

const mockGetLanguageModels = vi.mocked(getLanguageModels);
const mockFetchLMStudioModels = vi.mocked(fetchLMStudioModels);

describe("findLanguageModel", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    clearLMStudioModelsCacheForTests();
  });

  it("returns LM Studio model contextWindow when not configured in DB and caches briefly", async () => {
    mockGetLanguageModels.mockResolvedValue([]);
    mockFetchLMStudioModels.mockResolvedValueOnce({
      models: [
        {
          provider: "lmstudio",
          modelName: "qwen/qwen3-coder-30b",
          displayName: "qwen/qwen3-coder-30b",
          contextWindow: 200_000,
        },
      ],
    });

    const result = await findLanguageModel({
      provider: "lmstudio",
      name: "qwen/qwen3-coder-30b",
    });

    expect(result).toEqual({
      apiName: "qwen/qwen3-coder-30b",
      displayName: "qwen/qwen3-coder-30b",
      contextWindow: 200_000,
      type: "local",
    });
    expect(mockFetchLMStudioModels).toHaveBeenCalledWith({
      signal: expect.any(AbortSignal),
    });

    // Second lookup within the cache TTL should reuse cached LM Studio metadata.
    const cachedResult = await findLanguageModel({
      provider: "lmstudio",
      name: "qwen/qwen3-coder-30b",
    });
    expect(cachedResult?.contextWindow).toBe(200_000);
    expect(mockFetchLMStudioModels).toHaveBeenCalledTimes(1);
  });

  it("prefers custom DB model configuration over LM Studio metadata", async () => {
    mockGetLanguageModels.mockResolvedValueOnce([
      {
        id: 7,
        apiName: "qwen/qwen3-coder-30b",
        displayName: "Custom Qwen",
        contextWindow: 65_536,
        type: "custom",
      },
    ]);

    const result = await findLanguageModel({
      provider: "lmstudio",
      name: "qwen/qwen3-coder-30b",
      customModelId: 7,
    });

    expect(result?.contextWindow).toBe(65_536);
    expect(mockFetchLMStudioModels).not.toHaveBeenCalled();
  });

  it("returns undefined gracefully when LM Studio is unreachable", async () => {
    mockGetLanguageModels.mockResolvedValueOnce([]);
    mockFetchLMStudioModels.mockRejectedValueOnce(new Error("ECONNREFUSED"));

    const result = await findLanguageModel({
      provider: "lmstudio",
      name: "qwen/qwen3-coder-30b",
    });

    expect(result).toBeUndefined();
  });
});
