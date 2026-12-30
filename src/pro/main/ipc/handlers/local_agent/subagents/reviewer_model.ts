import { DyadError, DyadErrorKind } from "@/errors/dyad_error";
import { getBuiltinLanguageModelCatalog } from "@/ipc/shared/remote_language_model_catalog";
import { listClaudeModels } from "@/ipc/services/claude_code/runtime";
import {
  claudeCodeModelId,
  claudeCodeModelIdentity,
} from "@/lib/claudeCodeModels";
import type { ModelSelection } from "@/lib/schemas";
import { resolveChatModeForTurn } from "@/ipc/handlers/chat_mode_resolution";
import { preflightSubscriptionTurn } from "@/ipc/services/subscription_turn_preflight";
import type { AutoModelCandidates } from "@/ipc/services/auto_model_candidates";
import { getModelClient } from "@/ipc/utils/get_model_client";
import {
  normalizeModelSelection,
  resolveDefaultModelSelection,
} from "@/ipc/utils/model_effort";
import { readSettings } from "@/main/settings";
import { modelForChatBackend } from "@/shared/execution_backend";
import type { chats } from "@/db/schema";

export async function resolveReviewerSettings(
  chat: Pick<
    typeof chats.$inferSelect,
    "chatMode" | "modelSelection" | "executionBackend"
  >,
) {
  const settings = readSettings();
  const selection = chat.modelSelection
    ? await normalizeModelSelection(chat.modelSelection)
    : await resolveDefaultModelSelection({
        ...settings,
        selectedModel: modelForChatBackend(chat, settings),
      });
  const selectedModel =
    selection.provider === "claude-code"
      ? await resolveClaudeReviewer(selection)
      : selection;
  const { mode } = await resolveChatModeForTurn({
    storedChatMode: chat.chatMode,
    settings: { ...settings, selectedModel },
  });
  return {
    ...settings,
    proModelUsage:
      selection.provider === "claude-code"
        ? ("pro" as const)
        : settings.proModelUsage,
    selectedChatMode: mode,
    selectedModel,
  };
}

// The CLI requires a bound agent tool session. Standalone reviews use the
// equivalent public model through Pro without resuming the chat's CLI session.
async function resolveClaudeReviewer(selection: ModelSelection) {
  const suggestions = selection.name.startsWith("claude-")
    ? []
    : await listClaudeModels().catch((cause) => {
        throw new DyadError(
          "Reviewer could not resolve the Claude Code model. Check your Claude Code connection and try again.",
          DyadErrorKind.Precondition,
          { cause },
        );
      });
  const identity = claudeCodeModelIdentity(selection.name, suggestions);
  const { modelsByProvider } = await getBuiltinLanguageModelCatalog();
  for (const provider of ["anthropic", "openrouter"]) {
    const match = modelsByProvider[provider]?.find((model) => {
      const id = claudeCodeModelId(provider, model);
      return id && claudeCodeModelIdentity(id, suggestions) === identity;
    });
    if (match)
      return normalizeModelSelection({
        provider,
        name: match.apiName,
        effortLevel: selection.effortLevel,
      });
  }
  throw new DyadError(
    `Reviewer could not find a Dyad Pro equivalent for Claude Code model ${selection.name}.`,
    DyadErrorKind.Precondition,
  );
}

export type ReviewerSettings = Awaited<
  ReturnType<typeof resolveReviewerSettings>
>;

export async function prepareReviewerModel(
  chatId: number,
  requestSettings: ReviewerSettings,
  signal: AbortSignal,
) {
  const { selectedModel } = requestSettings;
  const autoModelCandidates: AutoModelCandidates = new Map();
  const { model, externalModelAdmission } = await preflightSubscriptionTurn(
    selectedModel,
    requestSettings,
    signal,
    autoModelCandidates,
  );
  const modelInfo = await getModelClient(
    model,
    { ...requestSettings, selectedModel: model },
    model,
    {
      chatId,
      autoModelCandidates,
      externalModelAdmission,
    },
  );
  return { selectedModel: model, modelInfo };
}
