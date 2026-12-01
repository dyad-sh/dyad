import log from "electron-log";
import { LargeLanguageModel } from "@/lib/schemas";
import { LanguageModel } from "@/ipc/types";
import { getLanguageModels } from "../shared/language_model_helpers";
import { getAutoSidekickRuntimeModel } from "@/lib/autoSidekick";
import { fetchLMStudioModels } from "../handlers/local_model_lmstudio_handler";

const logger = log.scope("find_language_model");

export async function findLanguageModel(
  model: LargeLanguageModel,
): Promise<LanguageModel | undefined> {
  const runtimeModel = getAutoSidekickRuntimeModel(model);
  const models = await getLanguageModels({
    providerId: runtimeModel.provider,
  });

  if (model.customModelId) {
    const customModel = models.find(
      (m) => m.type === "custom" && m.id === model.customModelId,
    );
    if (customModel) {
      return customModel;
    }
  }

  const matchedModel = models.find((m) => m.apiName === runtimeModel.name);
  if (matchedModel) {
    return matchedModel;
  }

  if (runtimeModel.provider === "lmstudio") {
    try {
      const { models: lmStudioModels } = await fetchLMStudioModels();
      const lmStudioModel = lmStudioModels.find(
        (m) => m.modelName === runtimeModel.name,
      );
      if (lmStudioModel) {
        return {
          apiName: lmStudioModel.modelName,
          displayName: lmStudioModel.displayName,
          contextWindow: lmStudioModel.contextWindow,
          type: "local",
        };
      }
    } catch (error) {
      logger.debug(
        `Failed to fetch LM Studio model metadata for "${runtimeModel.name}":`,
        error,
      );
    }
  }

  return undefined;
}
