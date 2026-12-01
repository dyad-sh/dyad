import log from "electron-log";
import { getLmStudioBaseUrl } from "../utils/lm_studio_utils";
import { createTypedHandler } from "./base";
import { languageModelContracts } from "../types/language-model";
import type { LocalModel } from "../types/language-model";
import { DyadError, DyadErrorKind } from "@/errors/dyad_error";

const logger = log.scope("lmstudio_handler");

// LM Studio's /api/v0/models endpoint returns both generative models and
// embedding models. Only generative models can be used for chat, so the
// embedding types are excluded. Excluding non-chat types (rather than
// allow-listing "llm") keeps multimodal/vision models such as "vlm" usable
// and lets future chat-capable types surface without another code change.
const NON_CHAT_LM_STUDIO_MODEL_TYPES = new Set(["embeddings", "embedding"]);

export interface LMStudioModel {
  type: "llm" | "vlm" | "embeddings" | string;
  id: string;
  object: string;
  publisher: string;
  state: "loaded" | "not-loaded";
  max_context_length: number;
  loaded_context_length?: number;
  quantization: string;
  compatibility_type: string;
  arch: string;
  [key: string]: any;
}

function getPositiveContextLength(value: unknown): number | undefined {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    return undefined;
  }
  const floored = Math.floor(value);
  return floored > 0 ? floored : undefined;
}

function extractLMStudioContextWindow(
  model: LMStudioModel,
): number | undefined {
  // Prefer the active loaded_context_length when the model is loaded,
  // falling back to the model's max_context_length.
  return (
    getPositiveContextLength(model.loaded_context_length) ??
    getPositiveContextLength(model.max_context_length)
  );
}

export async function fetchLMStudioModels(options?: {
  signal?: AbortSignal;
}): Promise<{ models: LocalModel[] }> {
  const modelsResponse: Response = await fetch(
    `${getLmStudioBaseUrl()}/api/v0/models`,
    options?.signal ? { signal: options.signal } : undefined,
  );
  if (!modelsResponse.ok) {
    throw new DyadError(
      "Failed to fetch models from LM Studio",
      DyadErrorKind.External,
    );
  }
  const modelsJson = await modelsResponse.json();
  const downloadedModels = modelsJson.data as LMStudioModel[];
  const models: LocalModel[] = downloadedModels
    .filter((model) => !NON_CHAT_LM_STUDIO_MODEL_TYPES.has(model.type))
    .map((model) => {
      const contextWindow = extractLMStudioContextWindow(model);
      return {
        modelName: model.id,
        displayName: model.id,
        provider: "lmstudio",
        ...(contextWindow !== undefined ? { contextWindow } : {}),
      };
    });

  logger.info(`Successfully fetched ${models.length} models from LM Studio`);
  return { models };
}

export function registerLMStudioHandlers() {
  createTypedHandler(languageModelContracts.listLMStudioModels, async () => {
    return fetchLMStudioModels();
  });
}
