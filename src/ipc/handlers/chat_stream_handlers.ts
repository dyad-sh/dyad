import { SubscriptionBillingError } from "@/shared/subscription_billing_error";
import { DEFAULT_ENABLE_SUGGESTED_PROMPTS } from "@/shared/settings_defaults";
import {
  CancellationReason,
  type CancellationCause,
} from "@/shared/cancellation_reason";
import { chatCancellationReason } from "../services/chat_cancellation_cause";
import { modelForChatBackend } from "@/shared/execution_backend";
import { resolveClaudeCodeHarness } from "@/shared/claude_code_harness";
import { constructClaudeCodeNativePrompt } from "@/prompts/local_agent_prompt";
import { runningApps } from "@/ipc/utils/process_manager";
import { isZipAttachmentName } from "@/shared/zip_attachments";
import { isDotenvFilePath } from "@/utils/dotenv_redaction";
import type { ExternalModelAdmission } from "../services/external_model_admission";
import { awaitTurnPreflight } from "../services/await_turn_preflight";
import type { AutoModelCandidates } from "../services/auto_model_candidates";
import { preflightSubscriptionTurn } from "../services/subscription_turn_preflight";
import {
  executionBackendForModel,
  BACKEND_SWITCH_MESSAGE,
} from "@/shared/execution_backend";
import {
  claudeStatus,
  isNativeHarnessVersionSupported,
  nativeToolsDeniedByClaudeSettings,
} from "@/ipc/services/claude_code/runtime";
import { canClaudeResumeFromAnotherDirectory } from "@/shared/claude_code_cli";
import { handleLocalAgentStream } from "@/pro/main/ipc/handlers/local_agent/local_agent_handler";
import { v4 as uuidv4 } from "uuid";
import { app, type IpcMainInvokeEvent, type WebContents } from "electron";
import { createTypedHandler } from "./base";
import {
  computeStreamingPatch,
  fastTextOutput,
} from "../utils/stream_text_utils";
import { chatContracts, ChatStreamParamsSchema } from "../types/chat";
import {
  ModelMessage,
  TextPart,
  ImagePart,
  FilePart,
  streamText,
  ToolSet,
  TextStreamPart,
  stepCountIs,
  hasToolCall,
} from "ai";

import { db } from "../../db";
import { apps, chats, messages } from "../../db/schema";
import { scheduleChatSearchIndexing } from "../../pro/main/ipc/handlers/local_agent/chat_search_indexer";
import { and, eq, isNull } from "drizzle-orm";
import { type SmartContextMode } from "../../lib/schemas";
import { hasSupabaseCredentialsForApp } from "../../supabase_admin/supabase_self_hosted_store";
import {
  constructSystemPrompt,
  readAiRules,
} from "../../prompts/system_prompt";
import {
  constructImplementerPrompt,
  resolveImplementerProvider,
} from "../../prompts/local_agent_prompt";
import { detectFrameworkType } from "../utils/framework_utils";
import { getThemePromptById } from "../utils/theme_utils";
import {
  getSupabaseAvailableSystemPrompt,
  SUPABASE_DISCONNECTED_SYSTEM_PROMPT,
  SUPABASE_NOT_AVAILABLE_SYSTEM_PROMPT,
} from "../../prompts/supabase_prompt";
import { registerTrustedIpcHandler } from "./trusted_handle";
import {
  buildNeonPromptForApp,
  getNeonEmailVerificationEnabled,
} from "../../neon_admin/neon_prompt_context";
import { NEON_DISCONNECTED_SYSTEM_PROMPT } from "../../prompts/neon_prompt";
import { getDyadAppPath } from "../../paths/paths";
import { buildDyadMediaUrl } from "../../lib/dyadMediaUrl";
import type { ChatStreamParams } from "@/ipc/types";
import type { ChatStreamInvocationRef } from "@/chat_stream/invocation";
import { resolveRootDatabasePromptState } from "@/shared/database_provider";
import type { SerializableChatTurnIntent } from "@/chat_stream/transport";
import type {
  ChatStreamChunkPayload,
  ChatStreamEndPayload,
  ChatStreamErrorPayload,
  ChatStreamStartPayload,
  ChatStreamTransportEndPayload,
} from "@/chat_stream/protocol";
import { DyadError, DyadErrorKind, isDyadError } from "@/errors/dyad_error";
import {
  CodebaseFile,
  extractCodebase,
  listCodebaseFileMetadata,
} from "../../utils/codebase";
import {
  dryRunSearchReplace,
  processFullResponseActions,
} from "../processors/response_processor";
import { getDyadExecuteSqlTags } from "../utils/dyad_tag_parser";
import { doesSqlDeleteData } from "@/lib/sqlSchemaMutation";
import {
  streamTestResponse,
  getTestResponse,
  noteAck,
} from "./testing_chat_handlers";
import { getModelClient, ModelClient } from "../utils/get_model_client";
import {
  normalizeModelSelection,
  resolveDefaultModelSelection,
} from "../utils/model_effort";
import log from "electron-log";
import { sendTelemetryEvent } from "../utils/telemetry";
import { reportFsFailure } from "../utils/fs_failure_telemetry";
import {
  getSupabaseContext,
  getSupabaseSelfHostedPromptOptions,
  getSupabaseClientCode,
} from "../../supabase_admin/supabase_context";
import { SUMMARIZE_CHAT_SYSTEM_PROMPT } from "../../prompts/summarize_chat_system_prompt";
import { SECURITY_REVIEW_SYSTEM_PROMPT } from "../../prompts/security_review_prompt";
import fs from "node:fs";
import * as path from "path";
import * as crypto from "crypto";
import { readFile, writeFile } from "fs/promises";
import { getMaxTokens, getTemperature } from "../utils/token_utils";
import { MAX_CHAT_TURNS_IN_CONTEXT } from "@/constants/settings_constants";
import { getProviderOptions, getAiHeaders } from "../utils/provider_options";
import { sanitizeMcpToolResult } from "../utils/mcp_result_sanitizer";
import {
  createMcpTranscriptBudget,
  previewMcpPayload,
  truncatedFromAttr,
} from "../utils/mcp_transcript_preview";

import {
  clearPendingLocalAgentInputsForChat,
  chatHasCompletedAppBlueprintQuestionnaire,
} from "../../pro/main/ipc/handlers/local_agent/local_agent_handler";
import { isPreCommitHookAvailable } from "../services/pre_commit_service";
import { userInputRegistry } from "../../user_input/main";
import { getAppBlueprintForChat } from "./app_blueprint_handlers";

import { safeSend, type SafeSender } from "../utils/safe_sender";
import {
  releaseChatProducerInterest,
  sendChatChunk,
} from "@/window_infrastructure/main/production_high_volume";
import { queryInvalidationBus } from "@/window_infrastructure/main/query_invalidation_bus";
import { cancelOrphanedBaseStream } from "../utils/stream_text_utils";
import { cleanFullResponse } from "../utils/cleanFullResponse";
import { escapeXmlAttr, escapeXmlContent } from "../../../shared/xmlEscape";
import { buildDyadAttachmentTag } from "../../../shared/dyadAttachment";
import { appendCancelledResponseNotice } from "@/shared/chatCancellation";
import {
  isModelRefusal,
  MODEL_REFUSAL_WARNING,
} from "@/ipc/utils/model_refusal";
import {
  extractMentionedAppsCodebasesFromPrompt,
  persistReferencedAppIds,
  readStoredReferencedAppIds,
  resolveStickyReferencedApps,
  type MentionedAppCodebaseEntry,
  type MentionedAppReference,
} from "../utils/mention_apps";
import {
  parseMediaMentions,
  stripResolvedMediaMentions,
} from "@/shared/parse_media_mentions";
import { prompts as promptsTable } from "../../db/schema";
import { inArray } from "drizzle-orm";
import { replacePromptReference } from "../utils/replacePromptReference";
import { replaceSlashSkillReference } from "../utils/replaceSlashSkillReference";
import { resolveMediaMentions } from "../utils/resolve_media_mentions";
import { parsePlanFile, validatePlanId } from "./planUtils";
import { ensureDyadGitignored } from "./gitignoreUtils";
import {
  appendAttachmentManifestEntryGroups,
  createUniqueAttachmentLogicalName,
  DYAD_INTERNAL_DIR_NAME,
  DYAD_MEDIA_DIR_NAME,
  DYAD_PLANS_SUBDIR,
  removeUnreferencedMediaPaths,
  reserveMediaPath,
  type AttachmentManifestEntryInput,
} from "../utils/media_path_utils";
import {
  isBasicAgentMode,
  isDyadProEnabled,
  isLocalAgentBackedMode,
  isTurboEditsV2Enabled,
} from "@/lib/schemas";
import { isFreeProModel } from "@/lib/freeProModel";
import { isImplementerSubagentEnabled } from "@/lib/autoSidekick";
import {
  assertChatModeCompatibleWithModel,
  normalizeStoredChatMode,
  resolveChatModeForTurn,
} from "./chat_mode_resolution";
import {
  acceptChatTurn,
  isChatTurnAlreadyAccepted,
} from "./chat_turn_acceptance";
import { withChatQueueLock } from "@/chat_stream/queue_lock";
import {
  chatWorkspaceService,
  type TurnWorkspace,
} from "@/ipc/services/chat_workspace_service";
import {
  commitFreeAgentQuotaSlot,
  releaseFreeAgentQuotaSlot,
  reserveFreeAgentQuotaSlot,
  unmarkMessageAsUsingFreeAgentQuota,
} from "./free_agent_quota_handlers";
import { AI_STREAMING_ERROR_MESSAGE_PREFIX } from "@/shared/texts";
import { getCurrentCommitHash } from "../utils/git_utils";
import {
  processChatMessagesWithVersionedFiles as getVersionedFiles,
  VersionedFiles,
} from "../utils/versioned_codebase_context";
import { getAiMessagesJsonIfWithinLimit } from "../utils/ai_messages_utils";
import { readSettings, setSentinelActiveChat } from "@/main/settings";
import { recordAppSizeForSession } from "@/main/last_session_store";
import {
  buildArchiveAttachmentInfo,
  buildLocalAgentAttachmentInfo,
  assertInlineAttachmentsFit,
  buildInlinePdfFileParts,
  getInlineImageMimeType,
  hasInlineMediaParts,
  INLINE_ATTACHMENTS_TOO_LARGE_MESSAGE,
  hasArchiveAttachment,
  hasScriptReadableAttachment,
  isTextFile,
  resolveAttachmentDeliveryConfig,
  type PendingStoredChatAttachment,
  type StoredChatAttachment,
} from "../utils/chat_attachment_utils";
import {
  buildArchiveManifestEntries,
  extractedDirNameForStoredFile,
  extractZipAttachment,
  isZipExtractionError,
  toZipExtractionErrorMessage,
  withFinalizedEntryNames,
  type ExtractedArchiveSummary,
} from "../utils/zip/zip_attachment";
import { DEFAULT_ZIP_EXTRACTION_LIMITS } from "../utils/zip/zip_extract";
import { fileExists } from "../utils/file_utils";
import { inspectBase64DataUrl } from "../../shared/chatAttachmentLimits";
import {
  rendererMessageColumns,
  toRendererMessages,
} from "../utils/renderer_chat_message";

type AsyncIterableStream<T> = AsyncIterable<T> & ReadableStream<T>;

function createEmptyTextStream(): AsyncIterableStream<TextStreamPart<ToolSet>> {
  return new ReadableStream<TextStreamPart<ToolSet>>({
    start(controller) {
      controller.close();
    },
  }) as AsyncIterableStream<TextStreamPart<ToolSet>>;
}

const logger = log.scope("chat_stream_handlers");

type ImplementerCapabilityApp = Pick<
  typeof apps.$inferSelect,
  | "supabaseProjectId"
  | "supabaseOrganizationSlug"
  | "neonProjectId"
  | "neonActiveBranchId"
  | "neonDevelopmentBranchId"
>;

export function resolveImplementerCapabilityState(
  app: ImplementerCapabilityApp,
  settings: ReturnType<typeof readSettings>,
) {
  const supabaseConnected = hasSupabaseCredentialsForApp(settings, app);
  const neonConnected = Boolean(settings.neon?.accessToken?.value);
  const neonBranchId = app.neonActiveBranchId ?? app.neonDevelopmentBranchId;
  const neonToolsAvailable = Boolean(
    neonConnected && app.neonProjectId && neonBranchId,
  );
  const provider = resolveImplementerProvider({
    hasSupabaseProject: Boolean(app.supabaseProjectId),
    hasNeonProject: Boolean(app.neonProjectId),
  });
  const providerAvailable =
    provider === "supabase"
      ? supabaseConnected
      : provider === "neon"
        ? neonToolsAvailable
        : false;
  const providerMetadataToolName =
    provider === "supabase"
      ? "get_supabase_project_info"
      : provider === "neon"
        ? "get_neon_project_info"
        : undefined;

  return {
    provider,
    supabaseConnected,
    neonToolsAvailable,
    neonBranchId,
    providerMetadataReadAvailable:
      providerAvailable &&
      providerMetadataToolName !== undefined &&
      settings.agentToolConsents?.[providerMetadataToolName] !== "never",
    databaseSchemaReadAvailable:
      providerAvailable &&
      settings.agentToolConsents?.["get_database_table_schema"] !== "never",
    readGuideAvailable: settings.agentToolConsents?.["read_guide"] !== "never",
  };
}

export interface ChatStreamExecutionObserver {
  intent: SerializableChatTurnIntent;
  sessionQueued: boolean;
  onAccepted?(acceptedMessageId: number): void;
  onEnd?(response: ChatStreamEndPayload): void;
  onError?(error: ChatStreamErrorPayload): void;
}

type InternalChatStreamHandler = (
  event: IpcMainInvokeEvent,
  request: ChatStreamParams,
  observer?: ChatStreamExecutionObserver,
) => Promise<number | "error" | undefined>;

let internalChatStreamHandler: InternalChatStreamHandler | undefined;

export function settleUnobservedChatStreamResult(
  request: ChatStreamParams,
  result: number | "error",
  observer: ChatStreamExecutionObserver,
  wasCancelled = false,
): void {
  if (wasCancelled) {
    observer.onEnd?.({
      chatId: request.chatId,
      invocationRef: request.invocationRef,
      streamId: request.streamId,
      updatedFiles: false,
      wasCancelled: true,
    });
    return;
  }
  if (result === "error") {
    observer.onError?.({
      chatId: request.chatId,
      invocationRef: request.invocationRef,
      streamId: request.streamId,
      error: "Chat stream ended without reporting a terminal error",
    });
    return;
  }
  observer.onEnd?.({
    chatId: request.chatId,
    invocationRef: request.invocationRef,
    streamId: request.streamId,
    updatedFiles: false,
  });
}

export function createObservedChatStreamSender(
  sender: WebContents,
  observeTerminal: (channel: string, payload: unknown) => void,
): WebContents {
  const targetIsUnavailable = (): boolean => {
    if (sender.isDestroyed()) return true;
    const senderWithCrashState = sender as WebContents & {
      isCrashed?: () => boolean;
    };
    return senderWithCrashState.isCrashed?.() ?? false;
  };
  // The proxy's target inherits from the sender instead of being it: Electron
  // makes `id` read-only, and a proxy may not report another value for a
  // read-only property that its target owns.
  return new Proxy(Object.create(sender) as WebContents, {
    get(_target, property) {
      if (property === "id" && targetIsUnavailable()) {
        // High-volume routing treats non-integer endpoints as non-producers.
        // This prevents a real webContents that closed after route selection
        // from being re-registered through this observation proxy.
        return Number.NaN;
      }
      // `safeSend` must reach the proxy's `send` trap even if the presentation
      // endpoint disappeared. Actor completion is independent of renderer
      // delivery; the trap below separately checks whether delivery is safe.
      if (property === "isDestroyed" || property === "isCrashed") {
        return () => false;
      }
      if (property === "send") {
        return (channel: string, payload: unknown) => {
          observeTerminal(channel, payload);
          if (targetIsUnavailable()) return;
          try {
            sender.send(channel, payload);
          } catch {
            // Presentation delivery is best effort. The observer above is the
            // main-owned lifecycle authority and has already been notified.
          }
        };
      }
      const value = Reflect.get(sender, property);
      return typeof value === "function" ? value.bind(sender) : value;
    },
  });
}

/**
 * Compatibility seam for the in-process Vitest harness. Production renderers
 * must dispatch through the remote chat actor and never receive this endpoint.
 */
export function registerLegacyChatStreamTestHandler(): void {
  if (!process.env.VITEST) {
    throw new Error("Legacy chat stream IPC is test-only");
  }
  registerTrustedIpcHandler("chat:stream", async (event, request) => {
    if (!internalChatStreamHandler) {
      throw new Error("Chat stream handlers have not been registered");
    }
    return internalChatStreamHandler(
      event,
      ChatStreamParamsSchema.parse(request),
    );
  });
}

export async function executeChatStreamFromActor(
  sender: WebContents,
  request: ChatStreamParams,
  observer: ChatStreamExecutionObserver,
): Promise<number | "error"> {
  if (!internalChatStreamHandler) {
    throw new Error("Chat stream handlers have not been registered");
  }
  if (
    request.invocationRef &&
    takePendingActorStreamCancellation(request.invocationRef)
  ) {
    return request.chatId;
  }
  let terminalObserved = false;
  let deferredTerminal: (() => void) | undefined;
  const isRepair = observer.intent.owner?.kind === "workspace-integration";
  const observeTerminal = (channel: string, payload: unknown) => {
    if (terminalObserved) return;
    if (channel === "chat:response:end") {
      terminalObserved = true;
      const response = payload as ChatStreamEndPayload;
      if (response.wasCancelled || isRepair) {
        // Wait for the cancellation notice to be durable and for a repair's
        // workspace settlement before reporting actor completion.
        deferredTerminal = () => observer.onEnd?.(response);
      } else {
        observer.onEnd?.(response);
      }
    } else if (channel === "chat:response:error") {
      terminalObserved = true;
      const reportError = () =>
        observer.onError?.(payload as ChatStreamErrorPayload);
      if (isRepair) deferredTerminal = reportError;
      else reportError();
    }
  };
  const observedSender = createObservedChatStreamSender(
    sender,
    observeTerminal,
  );
  try {
    const result =
      (await internalChatStreamHandler(
        { sender: observedSender } as IpcMainInvokeEvent,
        request,
        observer,
      )) ?? "error";
    if (deferredTerminal) {
      deferredTerminal();
    } else if (!terminalObserved) {
      const wasCancelled = request.invocationRef
        ? cancelledActorInvocations.delete(request.invocationRef.operationId)
        : false;
      settleUnobservedChatStreamResult(request, result, observer, wasCancelled);
    }
    return result;
  } finally {
    if (request.invocationRef) {
      cancelledActorInvocations.delete(request.invocationRef.operationId);
    }
  }
}

const cancelledActorInvocations = new Set<string>();
const pendingActorStreamCancellations = new Set<string>();

export function markPendingActorStreamCancellation(
  invocationRef: ChatStreamInvocationRef,
): void {
  pendingActorStreamCancellations.add(invocationRef.operationId);
}

export function takePendingActorStreamCancellation(
  invocationRef: ChatStreamInvocationRef,
): boolean {
  return pendingActorStreamCancellations.delete(invocationRef.operationId);
}

export function clearPendingActorStreamCancellation(
  invocationRef: ChatStreamInvocationRef,
): void {
  pendingActorStreamCancellations.delete(invocationRef.operationId);
}

// PROTOCOL-GROUNDED REGION: tracking/completion abstraction. Keep in sync with
// src/chat_stream/host_transition.ts and src/chat_stream/main_actor.test.ts.
interface TrackedStream {
  drainBeforeEnd?: boolean;
  abortController: AbortController;
  sender: SafeSender;
  invocationRef?: ChatStreamInvocationRef;
  /** @deprecated Correlation used only by pre-InvocationRef renderers. */
  streamId?: number;
}

// Track active streams for cancellation together with the renderer correlation
// identity. Legacy callers may omit InvocationRef and/or use numeric streamId.
const activeStreams = new Map<number, Set<TrackedStream>>();
const admittedStreams = new Map<number, Set<TrackedStream>>();
const admissionPendingStreams = new Set<AbortController>();

// How many chats are currently streaming a response. Used by the
// performance monitor to record activity alongside memory snapshots.
export function getActiveStreamCount(): number {
  return activeStreams.size;
}

// Resolves when a stream's handler has fully unwound (its `finally` block ran,
// so any in-flight tool/file writes have settled). `cancelStream` awaits this
// after aborting so callers like restore-to-message don't touch the working
// tree while a cancelled turn is still flushing partial file writes.
const streamCompletions = new Map<number, Set<Promise<void>>>();

export function addTrackedValue<T>(
  trackedValues: Map<number, Set<T>>,
  chatId: number,
  value: T,
): void {
  const values = trackedValues.get(chatId) ?? new Set<T>();
  values.add(value);
  trackedValues.set(chatId, values);
}

export function removeTrackedValue<T>(
  trackedValues: Map<number, Set<T>>,
  chatId: number,
  value: T,
): void {
  const values = trackedValues.get(chatId);
  if (!values) {
    return;
  }
  values.delete(value);
  if (values.size === 0) {
    trackedValues.delete(chatId);
  }
}

export function markStreamAdmitted<T>(
  admitted: Map<number, Set<T>>,
  chatId: number,
  stream: T,
): number | null {
  const isNewConcurrentChat = !admitted.has(chatId);
  addTrackedValue(admitted, chatId, stream);
  return isNewConcurrentChat && admitted.size > 1 ? admitted.size : null;
}

// A restore must drain existing streams and prevent new ones from entering the
// same app until its Git/database mutation has finished. Counts (rather than a
// Set) make nested/queued guards safe: releasing one guard cannot unblock an
// app while another guard still owns it.
const streamAdmissionBlockCounts = new Map<number, number>();
const chatStreamAdmissionBlockCounts = new Map<number, number>();
const streamAdmissionWaiters = new Map<number, Set<() => void>>();
const chatStreamAdmissionWaiters = new Map<number, Set<() => void>>();

function incrementAdmissionBlock(
  blockCounts: Map<number, number>,
  waiters: Map<number, Set<() => void>>,
  key: number,
): () => void {
  blockCounts.set(key, (blockCounts.get(key) ?? 0) + 1);

  let released = false;
  return () => {
    if (released) {
      return;
    }
    released = true;

    const remaining = (blockCounts.get(key) ?? 1) - 1;
    if (remaining <= 0) {
      blockCounts.delete(key);
      const keyWaiters = waiters.get(key);
      waiters.delete(key);
      keyWaiters?.forEach((resolve) => resolve());
    } else {
      blockCounts.set(key, remaining);
    }
  };
}

export function blockNewStreamsForApp(appId: number): () => void {
  return incrementAdmissionBlock(
    streamAdmissionBlockCounts,
    streamAdmissionWaiters,
    appId,
  );
}

export function blockNewStreamsForChat(chatId: number): () => void {
  return incrementAdmissionBlock(
    chatStreamAdmissionBlockCounts,
    chatStreamAdmissionWaiters,
    chatId,
  );
}

function resolveAllAdmissionWaiters(waiters: Map<number, Set<() => void>>) {
  for (const keyWaiters of waiters.values()) {
    keyWaiters.forEach((resolve) => resolve());
  }
  waiters.clear();
}

async function waitForAdmissionBlockToClear({
  blockCounts,
  waiters,
  key,
  signal,
}: {
  blockCounts: Map<number, number>;
  waiters: Map<number, Set<() => void>>;
  key: number;
  signal: AbortSignal;
}): Promise<boolean> {
  if ((blockCounts.get(key) ?? 0) === 0) {
    return true;
  }
  if (signal.aborted) {
    return false;
  }

  return new Promise<boolean>((resolve) => {
    let settled = false;
    const cleanup = () => {
      signal.removeEventListener("abort", onAbort);
      const keyWaiters = waiters.get(key);
      keyWaiters?.delete(onRelease);
      if (keyWaiters?.size === 0) {
        waiters.delete(key);
      }
    };
    const settle = (admitted: boolean) => {
      if (settled) {
        return;
      }
      settled = true;
      cleanup();
      resolve(admitted);
    };
    const onRelease = () => settle(!signal.aborted);
    const onAbort = () => settle(false);

    const keyWaiters = waiters.get(key) ?? new Set<() => void>();
    keyWaiters.add(onRelease);
    waiters.set(key, keyWaiters);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

// Track partial responses by invocation so concurrent streams for one chat do
// not overwrite the content persisted into each assistant placeholder.
const partialResponses = new Map<AbortController, string>();

export function setPartialResponseForStream(
  controller: AbortController,
  response: string,
): void {
  partialResponses.set(controller, response);
}

export function takePartialResponseForStream(
  controller: AbortController,
): string {
  const response = partialResponses.get(controller) ?? "";
  partialResponses.delete(controller);
  return response;
}

// PROTOCOL-GROUNDED REGION: cancellation selection, early terminals, and
// unwind waiting. Keep in sync with src/chat_stream/host_transition.ts.
async function cancelTrackedStreams(
  chatIds: number[],
  sender: SafeSender | undefined,
  cause?: CancellationCause,
): Promise<boolean> {
  const trackedStreams = chatIds
    .map((chatId) => ({
      chatId,
      streams: [...(activeStreams.get(chatId) ?? [])],
      completions: [...(streamCompletions.get(chatId) ?? [])],
    }))
    .filter(
      ({ streams, completions }) =>
        streams.length > 0 || completions.length > 0,
    );

  if (trackedStreams.length === 0) {
    return false;
  }

  // Resolve consent prompts before awaiting completion. A stream parked on a
  // consent prompt cannot unwind until that prompt is resolved.
  for (const { chatId, streams } of trackedStreams) {
    for (const { invocationRef } of streams) {
      if (invocationRef)
        cancelledActorInvocations.add(invocationRef.operationId);
    }
    // The reason reaches nested work started by the turn (e.g. a test run), so
    // it can report why it stopped. Without an explicit cause, a caller may
    // have scoped one for this chat; otherwise this is the user's Stop.
    const reason = cause
      ? new CancellationReason(cause)
      : chatCancellationReason(chatId);
    streams.forEach(({ abortController }) => abortController.abort(reason));
    clearPendingLocalAgentInputsForChat(chatId);
    logger.log(`Aborted ${streams.length} stream(s) for chat ${chatId}`);
  }

  // Notify the renderer that the stream ended as soon as it is aborted, before
  // awaiting the handler's completion. The renderer's chat stream machine
  // finalizes (clearing the `isStreaming` projection) off these events, so
  // delaying them until after the handler fully unwinds leaves a window where
  // a message the user submits (or a queue the user resumes) right after
  // pressing Stop is treated as still-streaming — it stays queued instead of
  // dispatching immediately. Callers that need writes to have settled
  // (restore/delete) still await the completions below; only the renderer
  // notification moves earlier, matching the pre-cancellation-refactor timing.
  // A new stream the renderer starts for a chat under an active restore barrier
  // simply waits at admission, so notifying early stays safe.
  await Promise.all(
    trackedStreams.map(async ({ chatId, streams, completions }) => {
      // Claude owns an external tool loop. Do not publish cancellation while
      // approved project operations are still draining. Other backends retain
      // their existing early-terminal contract.
      if (streams.some((stream) => stream.drainBeforeEnd))
        await Promise.allSettled(completions);
      const correlations =
        streams.length > 0
          ? streams.map(
              ({ invocationRef, streamId, sender: streamSender }) => ({
                invocationRef,
                streamId,
                sender: streamSender,
              }),
            )
          : [{ invocationRef: undefined, streamId: undefined, sender }];
      for (const {
        invocationRef,
        streamId,
        sender: streamSender,
      } of correlations) {
        const targetSender = streamSender ?? sender;
        if (targetSender) {
          safeSend(targetSender, "chat:response:end", {
            chatId,
            invocationRef,
            streamId,
            updatedFiles: false,
            wasCancelled: true,
          } satisfies ChatStreamEndPayload);
        }
      }
      const terminalSenders = new Set(
        streams.map(({ sender: streamSender }) => streamSender),
      );
      if (terminalSenders.size === 0 && sender) terminalSenders.add(sender);
      for (const terminalSender of terminalSenders) {
        safeSend(terminalSender, "chat:stream:end", {
          chatId,
        } satisfies ChatStreamTransportEndPayload);
      }
    }),
  );

  await Promise.all(
    trackedStreams.flatMap(({ completions }) =>
      completions.map((completion) => completion.catch(() => {})),
    ),
  );

  return true;
}

/**
 * Abort and drain every tracked stream, including streams still waiting for
 * admission. Process/test teardown cannot safely close shared databases,
 * servers, or temp roots while either class of handler is alive.
 */
export async function cancelAllActiveStreams(
  sender?: SafeSender,
): Promise<boolean> {
  return cancelTrackedStreams(
    [...new Set([...activeStreams.keys(), ...streamCompletions.keys()])],
    sender,
  );
}

/**
 * Abort an in-flight stream for a single chat and wait until its handler has
 * stopped writing. Deletion handlers call this before taking the app lock (and
 * before deleting rows) so an in-flight generation can't re-insert messages
 * into a chat that was just cleared or removed. Like
 * {@link cancelActiveStreamsForApp}, it must run outside the app lock: the
 * aborted handler can take the same lock for its own writes, so awaiting its
 * completion while holding the lock would deadlock.
 */
export async function cancelActiveStreamsForChat(
  chatId: number,
  sender: SafeSender | undefined,
  pendingInvocationRef?: ChatStreamInvocationRef,
  cause?: CancellationCause,
): Promise<boolean> {
  if (
    pendingInvocationRef &&
    (activeStreams.get(chatId)?.size ?? 0) === 0 &&
    (streamCompletions.get(chatId)?.size ?? 0) === 0
  ) {
    markPendingActorStreamCancellation(pendingInvocationRef);
    return true;
  }
  return cancelTrackedStreams([chatId], sender, cause);
}

/**
 * Abort every in-flight stream whose chat belongs to an app and wait until all
 * of their handlers have stopped writing. Version handlers call this before
 * taking the app lock so cancellation cannot deadlock behind a stream write.
 */
export async function cancelActiveStreamsForApp(
  appId: number,
  sender?: SafeSender,
  cause?: CancellationCause,
): Promise<boolean> {
  const inFlightChatIds = [
    ...new Set([...activeStreams.keys(), ...streamCompletions.keys()]),
  ].filter((chatId) =>
    [...(activeStreams.get(chatId) ?? [])].some(
      ({ abortController }) => !admissionPendingStreams.has(abortController),
    ),
  );
  if (inFlightChatIds.length === 0) {
    return false;
  }

  const appChats = await db.query.chats.findMany({
    columns: { id: true },
    where: and(eq(chats.appId, appId), inArray(chats.id, inFlightChatIds)),
  });

  return cancelTrackedStreams(
    appChats.map(({ id }) => id),
    sender,
    cause,
  );
}

/** Read-only active-stream probe used while an app-wide admission block is held. */
export async function hasActiveStreamsForApp(appId: number): Promise<boolean> {
  const inFlightChatIds = [
    ...new Set([...activeStreams.keys(), ...streamCompletions.keys()]),
  ].filter(
    (chatId) =>
      (activeStreams.get(chatId)?.size ?? 0) > 0 ||
      (streamCompletions.get(chatId)?.size ?? 0) > 0,
  );
  if (inFlightChatIds.length === 0) return false;
  const matchingChat = await db.query.chats.findFirst({
    columns: { id: true },
    where: and(eq(chats.appId, appId), inArray(chats.id, inFlightChatIds)),
  });
  return matchingChat !== undefined;
}

// Use escapeXmlAttr from shared/xmlEscape for XML escaping

// Safely parse an MCP tool key that combines server and tool names.
// We split on the LAST occurrence of "__" to avoid ambiguity if either
// side contains "__" as part of its sanitized name.
function parseMcpToolKey(toolKey: string): {
  serverName: string;
  toolName: string;
} {
  const separator = "__";
  const lastIndex = toolKey.lastIndexOf(separator);
  if (lastIndex === -1) {
    return { serverName: "", toolName: toolKey };
  }
  const serverName = toolKey.slice(0, lastIndex);
  const toolName = toolKey.slice(lastIndex + separator.length);
  return { serverName, toolName };
}

// Helper function to process stream chunks
export async function processStreamChunks({
  fullStream,
  fullResponse,
  abortController,
  chatId,
  processResponseChunkUpdate,
  includeReasoning = true,
}: {
  fullStream: AsyncIterableStream<TextStreamPart<ToolSet>>;
  fullResponse: string;
  abortController: AbortController;
  chatId: number;
  processResponseChunkUpdate: (params: {
    fullResponse: string;
  }) => Promise<string>;
  includeReasoning?: boolean;
}): Promise<{
  fullResponse: string;
  incrementalResponse: string;
  modelRefused: boolean;
}> {
  const responseBeforeStream = fullResponse;
  let incrementalResponse = "";
  let inThinkingBlock = false;
  let modelRefused = false;
  const mcpTranscriptBudget = createMcpTranscriptBudget();

  for await (const part of fullStream) {
    let chunk = "";
    if (
      inThinkingBlock &&
      !["reasoning-delta", "reasoning-end", "reasoning-start"].includes(
        part.type,
      )
    ) {
      chunk = "</think>";
      inThinkingBlock = false;
    }
    if (isModelRefusal(part)) {
      // Anthropic returns Fable classifier refusals as successful responses.
      // A refusal can arrive after partial output, which Anthropic documents as
      // incomplete, so replace this stream's output with a persisted warning.
      fullResponse = responseBeforeStream;
      incrementalResponse = "";
      chunk = MODEL_REFUSAL_WARNING;
      modelRefused = true;
    } else if (part.type === "text-delta") {
      chunk += part.text;
    } else if (part.type === "reasoning-delta" && includeReasoning) {
      if (!inThinkingBlock) {
        chunk = "<think>";
        inThinkingBlock = true;
      }

      chunk += escapeDyadTags(part.text);
    } else if (part.type === "tool-call") {
      const { serverName, toolName } = parseMcpToolKey(part.toolName);
      const preview = previewMcpPayload(
        JSON.stringify(part.input),
        mcpTranscriptBudget,
      );
      chunk = `<dyad-mcp-tool-call server="${escapeXmlAttr(serverName)}" tool="${escapeXmlAttr(toolName)}" call-id="${escapeXmlAttr(part.toolCallId)}"${truncatedFromAttr(preview)}>\n${escapeDyadTags(preview.text)}\n</dyad-mcp-tool-call>\n`;
    } else if (part.type === "tool-result") {
      const { serverName, toolName } = parseMcpToolKey(part.toolName);
      const preview = previewMcpPayload(
        String(part.output ?? ""),
        mcpTranscriptBudget,
      );
      chunk = `<dyad-mcp-tool-result server="${escapeXmlAttr(serverName)}" tool="${escapeXmlAttr(toolName)}" call-id="${escapeXmlAttr(part.toolCallId)}"${truncatedFromAttr(preview)}>\n${escapeXmlContent(preview.text)}\n</dyad-mcp-tool-result>\n`;
    } else if (part.type === "tool-error") {
      // Emit an errored result so the merged card terminates in an error
      // state instead of staying on "Running".
      const { serverName, toolName } = parseMcpToolKey(part.toolName);
      const message =
        part.error instanceof Error ? part.error.message : String(part.error);
      const preview = previewMcpPayload(
        sanitizeMcpToolResult(message).serialized,
        mcpTranscriptBudget,
      );
      chunk = `<dyad-mcp-tool-result server="${escapeXmlAttr(serverName)}" tool="${escapeXmlAttr(toolName)}" call-id="${escapeXmlAttr(part.toolCallId)}" is-error="true"${truncatedFromAttr(preview)}>\n${escapeXmlContent(preview.text)}\n</dyad-mcp-tool-result>\n`;
    }

    if (!chunk) {
      continue;
    }

    fullResponse += chunk;
    incrementalResponse += chunk;
    fullResponse = cleanFullResponse(fullResponse);
    fullResponse = await processResponseChunkUpdate({
      fullResponse,
    });

    // If the stream was aborted, exit early
    if (abortController.signal.aborted) {
      logger.log(`Stream for chat ${chatId} was aborted`);
      break;
    }

    if (modelRefused) {
      break;
    }
  }

  return { fullResponse, incrementalResponse, modelRefused };
}

export function registerChatStreamHandlers() {
  // Abort in-flight LLM streams on quit so the process can exit promptly and
  // the module-level stream-tracking maps don't outlive their renderer.
  // (Guarded: `app` is undefined when this module is imported in unit tests.)
  app?.on?.("before-quit", () => {
    userInputRegistry.dispose();
    for (const controllers of activeStreams.values()) {
      controllers.forEach(({ abortController }) =>
        abortController.abort(new CancellationReason("app-quit")),
      );
    }
    activeStreams.clear();
    partialResponses.clear();
    streamCompletions.clear();
    streamAdmissionBlockCounts.clear();
    chatStreamAdmissionBlockCounts.clear();
    admissionPendingStreams.clear();
    pendingActorStreamCancellations.clear();
    resolveAllAdmissionWaiters(streamAdmissionWaiters);
    resolveAllAdmissionWaiters(chatStreamAdmissionWaiters);
  });

  createTypedHandler(
    chatContracts.responseAck,
    async (_event, { chatId, lastSeq }) => {
      noteAck(chatId, lastSeq);
    },
  );

  const chatStreamHandler = async (
    event: IpcMainInvokeEvent,
    req: ChatStreamParams,
    observer?: ChatStreamExecutionObserver,
  ) => {
    let attachmentPaths: string[] = [];
    const abortController = new AbortController();
    let trackedStream: TrackedStream | undefined;
    // Set on every successful terminal path — including the agent-mode branches
    // that return early below. The `finally` block only arms a user-input
    // follow-up (`streamFinished`) when this is true, so leaving it false on a
    // turn that actually completed sweeps the armed request instead.
    let finishedNaturally = false;
    let replayedAcceptedFollowUp = false;
    let mutatedPersistedChat = false;
    let freeAgentQuotaReservationId: number | null = null;
    let reservedFreeAgentQuotaMessageId: number | null = null;
    // Where this turn reads and writes code. Settled in `finally` so the
    // workspace reservation is released and integration is requested.
    let turnWorkspace: TurnWorkspace | undefined;
    // Expose a promise that resolves once this handler fully unwinds (see the
    // `finally` block) so `cancelStream` can await in-flight tool/file writes.
    let resolveCompletion: () => void = () => {};
    const completion = new Promise<void>((resolve) => {
      resolveCompletion = resolve;
    });
    addTrackedValue(streamCompletions, req.chatId, completion);
    let telemetryAppPath: string | undefined;
    try {
      // This legacy stream handler predates createTypedHandler, so enforce the
      // contract explicitly before any attachment string is decoded.
      const parsedRequest = ChatStreamParamsSchema.safeParse(req);
      if (!parsedRequest.success) {
        throw new DyadError(
          parsedRequest.error.issues[0]?.message ?? "Invalid chat request.",
          DyadErrorKind.Validation,
        );
      }
      req = parsedRequest.data;

      let dyadRequestId: string | undefined;
      trackedStream = {
        abortController,
        sender: event.sender,
        invocationRef: req.invocationRef,
        streamId: req.streamId,
      };
      addTrackedValue(activeStreams, req.chatId, trackedStream);
      admissionPendingStreams.add(abortController);

      const loadChatForStream = () =>
        db.query.chats.findFirst({
          where: eq(chats.id, req.chatId),
          with: {
            messages: {
              // Only redo reads messages here; the turn loads its history later.
              columns: { id: true, role: true },
              orderBy: (messages, { asc }) => [
                asc(messages.createdAt),
                asc(messages.id),
              ],
            },
            app: true, // Include app information
          },
        });

      // Get the chat to check for existing messages
      let chat = await loadChatForStream();
      telemetryAppPath = chat?.app?.path
        ? getDyadAppPath(chat.app.path)
        : undefined;

      // Cancellation can arrive while the initial chat lookup is pending. Let
      // cancelTrackedStreams remain the sole sender of the cancelled end events
      // instead of also surfacing an admission/not-found error for this request.
      if (abortController.signal.aborted) {
        return req.chatId;
      }

      if (!chat) {
        throw new DyadError(
          `Chat not found: ${req.chatId}`,
          DyadErrorKind.NotFound,
        );
      }

      // PROTOCOL-GROUNDED REGION: admission barrier loop and atomic admission.
      // Keep in sync with src/chat_stream/host_transition.ts.
      while (true) {
        if ((chatStreamAdmissionBlockCounts.get(req.chatId) ?? 0) > 0) {
          const admitted = await waitForAdmissionBlockToClear({
            blockCounts: chatStreamAdmissionBlockCounts,
            waiters: chatStreamAdmissionWaiters,
            key: req.chatId,
            signal: abortController.signal,
          });
          if (!admitted) {
            return req.chatId;
          }
          chat = await loadChatForStream();
        }

        if (abortController.signal.aborted) {
          return req.chatId;
        }

        if (!chat) {
          throw new DyadError(
            `Chat not found: ${req.chatId}`,
            DyadErrorKind.NotFound,
          );
        }

        if ((streamAdmissionBlockCounts.get(chat.appId) ?? 0) > 0) {
          const admitted = await waitForAdmissionBlockToClear({
            blockCounts: streamAdmissionBlockCounts,
            waiters: streamAdmissionWaiters,
            key: chat.appId,
            signal: abortController.signal,
          });
          if (!admitted) {
            return req.chatId;
          }
          chat = await loadChatForStream();
          continue;
        }

        // Both admission blocks are clear. Remove the pending marker HERE, in
        // the same synchronous frame as the block checks above and before any
        // further `await`, so admission is atomic with barrier installation.
        // `cancelActiveStreamsForApp` deliberately skips controllers still in
        // `admissionPendingStreams`; a restore that installs its app barrier
        // (`blockNewStreamsForApp`) after this stream last checked the block but
        // before the marker is cleared would therefore neither cancel this
        // stream nor make it re-observe the new barrier, letting it start
        // mid-restore and dirty the freshly reverted tree after the revert
        // releases the app lock. Keeping the check-then-clear free of any
        // intervening `await` closes that window: the stream either observes the
        // barrier above and waits, or clears its marker before the barrier is
        // installed and is then a plain in-flight stream the restore cancels.
        // Do NOT introduce an `await` between the checks above and this line.
        admissionPendingStreams.delete(abortController);
        const concurrentChatCount = markStreamAdmitted(
          admittedStreams,
          req.chatId,
          trackedStream,
        );
        if (concurrentChatCount !== null) {
          sendTelemetryEvent("chat:concurrent-stream-started", {
            concurrentChatCount,
          });
        }
        break;
      }

      // Notify the renderer only after admission succeeds. Requests that arrive
      // during an in-progress restore wait above and then start normally,
      // keeping the submitted prompt owned by the stream instead of dropping it.
      safeSend(event.sender, "chat:stream:start", {
        chatId: req.chatId,
        invocationRef: req.invocationRef,
        streamId: req.streamId,
      } satisfies ChatStreamStartPayload);

      // Record the streaming chat in the crash sentinel so a later force-close
      // can offer to upload it. We intentionally don't clear this when the
      // stream ends: the chat of the most recent stream stays the most likely
      // crash culprit even afterwards (its output stays mounted, and the
      // apply/build/preview steps run after the stream), so it remains the best
      // guess until the next stream replaces it. The latest stream wins, and the
      // value is cleared on clean exit.
      setSentinelActiveChat(req.chatId);

      let baseSettings = readSettings();
      let selectedModel = chat.modelSelection
        ? await normalizeModelSelection(chat.modelSelection)
        : await resolveDefaultModelSelection({
            ...baseSettings,
            selectedModel: modelForChatBackend(chat, baseSettings),
          });
      let { settings: storedSettings, mode: selectedChatMode } =
        await resolveChatModeForTurn({
          storedChatMode: chat.chatMode,
          requestedChatMode: req.requestedChatMode,
          settings: { ...baseSettings, selectedModel },
        });
      assertChatModeCompatibleWithModel(storedSettings, selectedChatMode);
      if (
        executionBackendForModel(selectedModel) !==
        (chat.executionBackend ?? "dyad")
      )
        throw new DyadError(BACKEND_SWITCH_MESSAGE, DyadErrorKind.Precondition);
      let allowWorkspaceIsolation = true;
      if (chat.executionBackend === "claude-code") {
        if (trackedStream) trackedStream.drainBeforeEnd = true;
        if (!baseSettings.enableClaudeCodeSubscription)
          throw new DyadError(
            'Turn on "Enable Claude Code subscription" in Settings → Experiments before using this chat.',
            DyadErrorKind.Precondition,
          );
        if (req.redo)
          throw new DyadError(
            "Claude Code cannot replace an earlier turn without retaining hidden CLI context. Start a new chat to retry; your current chat stays unchanged.",
            DyadErrorKind.Precondition,
          );
        const status = await claudeStatus();
        if (!status.connected || !status.compatible)
          throw new DyadError(status.detail, DyadErrorKind.Precondition);
        allowWorkspaceIsolation = canClaudeResumeFromAnotherDirectory(
          status.version,
        );
      }

      // Reserve quota before redo or attachment persistence. The reservation
      // is converted to a durable message mark only after turn acceptance.
      let isBasicAgentModeRequest = isBasicAgentMode({
        ...storedSettings,
        selectedChatMode,
      });
      const isAcceptedReplay = isChatTurnAlreadyAccepted(db, {
        chatId: req.chatId,
        chatTurnIntentId: req.intentId,
        userInputRequestId: req.userInputRequestId,
      });
      if (isBasicAgentModeRequest && !isAcceptedReplay) {
        const quotaReservation = await reserveFreeAgentQuotaSlot();
        if (quotaReservation.kind === "quota-exceeded") {
          const { quotaStatus } = quotaReservation;
          safeSend(event.sender, "chat:response:error", {
            chatId: req.chatId,
            invocationRef: req.invocationRef,
            streamId: req.streamId,
            error: JSON.stringify({
              type: "FREE_AGENT_QUOTA_EXCEEDED",
              hoursUntilReset: quotaStatus.hoursUntilReset,
              resetTime: quotaStatus.resetTime,
            }),
          } satisfies ChatStreamErrorPayload);
          return req.chatId;
        }
        freeAgentQuotaReservationId = quotaReservation.reservationId;
      }

      // Capture redo targets now, but delete them only when the replacement
      // turn is durably accepted after all rejecting preflight checks.
      const redoMessageIds: number[] = [];
      if (req.redo) {
        // Get the most recent messages
        const chatMessages = [...chat.messages];

        // Find the most recent user message
        let lastUserMessageIndex = chatMessages.length - 1;
        while (
          lastUserMessageIndex >= 0 &&
          chatMessages[lastUserMessageIndex].role !== "user"
        ) {
          lastUserMessageIndex--;
        }

        if (lastUserMessageIndex >= 0) {
          redoMessageIds.push(chatMessages[lastUserMessageIndex].id);

          // If there's an assistant message after the user message, delete it too
          if (
            lastUserMessageIndex < chatMessages.length - 1 &&
            chatMessages[lastUserMessageIndex + 1].role === "assistant"
          ) {
            redoMessageIds.push(chatMessages[lastUserMessageIndex + 1].id);
          }
        }
      }

      // Process attachments if any
      let attachmentInfo = "";
      // Display-only attachment info uses <dyad-attachment> tags for inline rendering
      let displayAttachmentInfo = "";
      let storedAttachments: StoredChatAttachment[] = [];
      const pendingStoredAttachments: PendingStoredChatAttachment[] = [];
      const manifestEntries: AttachmentManifestEntryInput[] = [];
      // Parallel to pendingStoredAttachments: the unpacked contents of each
      // zip attachment, registered under the archive's final logical name
      // once that name is known.
      const pendingArchiveSummaries: (ExtractedArchiveSummary | undefined)[] =
        [];
      // One expansion budget for the whole turn, so several small archives
      // cannot each expand to the full per-archive limit.
      let remainingArchiveBytes =
        DEFAULT_ZIP_EXTRACTION_LIMITS.maxTotalUncompressedBytes;
      let remainingArchiveEntries = DEFAULT_ZIP_EXTRACTION_LIMITS.maxEntries;
      // Stored files and extraction directories this turn created. Stored
      // files are shared by content hash across chats, so if the turn is
      // rejected before the manifest records them, only paths that no other
      // turn has registered meanwhile are removed.
      const turnCreatedMediaPaths: string[] = [];
      // Every media path this turn touches is reserved until the manifest
      // records it, so a concurrent turn's rollback leaves it alone.
      const mediaReservations: Array<() => void> = [];
      const releaseMediaReservations = () => {
        for (const release of mediaReservations.splice(0)) {
          release();
        }
      };
      const discardTurnCreatedMedia = async () => {
        releaseMediaReservations();
        const candidates = turnCreatedMediaPaths.splice(0);
        await removeUnreferencedMediaPaths(appPath, candidates).catch(
          (error) => {
            logger.warn("Failed to discard media from a rejected turn:", error);
          },
        );
      };
      const usedLogicalNames = new Set<string>();
      const appPath = getDyadAppPath(chat.app.path);

      // Detach the serialized payloads from the long-lived stream request as
      // soon as they are persisted. Otherwise every base64 string remains
      // reachable for the entire LLM turn and duplicates later disk reads.
      let incomingAttachments = req.attachments;
      req.attachments = undefined;
      if (incomingAttachments && incomingAttachments.length > 0) {
        attachmentInfo = "\n\nAttachments:\n";

        // Create persistent .dyad/media directory for this app
        const mediaDir = path.join(appPath, DYAD_MEDIA_DIR_NAME);
        if (!fs.existsSync(mediaDir)) {
          fs.mkdirSync(mediaDir, { recursive: true });
        }
        await ensureDyadGitignored(appPath);

        try {
          for (const attachment of incomingAttachments) {
            if (
              chat.executionBackend === "claude-code" &&
              isDotenvFilePath(attachment.name)
            ) {
              throw new DyadError(
                "Claude Code cannot read dotenv attachments. Remove the attachment before sending.",
                DyadErrorKind.Validation,
              );
            }
            const inspection = inspectBase64DataUrl(attachment.data);
            if (!inspection.ok) {
              throw new DyadError(
                `"${attachment.name}" is not a valid base64 attachment.`,
                DyadErrorKind.Validation,
              );
            }
            const base64Data = attachment.data.slice(inspection.payloadStart);
            const fileBuffer = Buffer.from(base64Data, "base64");
            const hash = crypto
              .createHash("sha256")
              .update(fileBuffer)
              .digest("hex");
            const isZipArchive = isZipAttachmentName(attachment.name);
            // Archives always store as ".zip" so the same bytes map to one
            // stored file and one extraction directory whatever the upload's
            // extension casing.
            const fileExtension = isZipArchive
              ? ".zip"
              : path.extname(attachment.name);
            const filename = `${hash}${fileExtension}`;
            const logicalName = createUniqueAttachmentLogicalName(
              attachment.name,
              usedLogicalNames,
            );

            // Save to .dyad/media dir
            const persistentPath = path.join(mediaDir, filename);
            mediaReservations.push(reserveMediaPath(persistentPath));
            const storedFileExisted = await fileExists(persistentPath);
            await writeFile(persistentPath, fileBuffer);
            if (!storedFileExisted) {
              turnCreatedMediaPaths.push(persistentPath);
            }

            // Unpack zip archives next to the stored file so the agent can
            // reach each entry as attachments:<archive>/<path>. A corrupt or
            // oversized archive rejects the turn with a clear message.
            let archiveSummary: ExtractedArchiveSummary | undefined;
            if (isZipArchive) {
              const extractionDir = path.join(
                mediaDir,
                extractedDirNameForStoredFile(filename),
              );
              mediaReservations.push(reserveMediaPath(extractionDir));
              const extractionDirExisted = await fileExists(extractionDir);
              try {
                archiveSummary = await extractZipAttachment({
                  mediaDir,
                  storedFileName: filename,
                  archive: fileBuffer,
                  limits: {
                    maxTotalUncompressedBytes: remainingArchiveBytes,
                    maxEntries: remainingArchiveEntries,
                  },
                  signal: abortController.signal,
                });
              } catch (error) {
                if (isZipExtractionError(error)) {
                  throw new DyadError(
                    toZipExtractionErrorMessage(attachment.name, error, {
                      sharedBudgetBytes:
                        remainingArchiveBytes <
                        DEFAULT_ZIP_EXTRACTION_LIMITS.maxTotalUncompressedBytes
                          ? DEFAULT_ZIP_EXTRACTION_LIMITS.maxTotalUncompressedBytes
                          : undefined,
                      sharedBudgetEntries:
                        remainingArchiveEntries <
                        DEFAULT_ZIP_EXTRACTION_LIMITS.maxEntries
                          ? DEFAULT_ZIP_EXTRACTION_LIMITS.maxEntries
                          : undefined,
                    }),
                    DyadErrorKind.Validation,
                  );
                }
                throw error;
              }
              remainingArchiveBytes -= archiveSummary.totalBytes;
              remainingArchiveEntries -= archiveSummary.entryCount;
              if (!extractionDirExisted) {
                turnCreatedMediaPaths.push(extractionDir);
              }
              sendTelemetryEvent("attachment.archive_extracted", {
                appId: chat.app.id,
                chatId: req.chatId,
                fileCount: archiveSummary.files.length,
                totalBytes: archiveSummary.totalBytes,
                skipped: archiveSummary.skipped,
              });
            }
            pendingArchiveSummaries.push(archiveSummary);
            attachmentPaths.push(persistentPath);
            pendingStoredAttachments.push({
              filePath: persistentPath,
              attachmentType: attachment.attachmentType,
            });
            manifestEntries.push({
              requestedLogicalName: logicalName,
              originalName: attachment.name,
              storedFileName: filename,
              mimeType: attachment.type,
              sizeBytes: fileBuffer.byteLength,
              createdAt: new Date().toISOString(),
            });
            sendTelemetryEvent("attachment.stored", {
              appId: chat.app.id,
              chatId: req.chatId,
              attachmentType: attachment.attachmentType,
              mimeType: attachment.type,
              sizeBytes: fileBuffer.byteLength,
            });

            // Build dyad-media:// URL for display
            // Use a fixed hostname to avoid URL hostname normalization (lowercasing)
            // Encode path segments so special characters (spaces, #, ?, %) don't
            // break URL parsing. The protocol handler already decodeURIComponent's.
            const mediaUrl = `dyad-media://media/${encodeURIComponent(chat.app.path)}/.dyad/media/${encodeURIComponent(filename)}`;

            // Build display tag for inline rendering (escape attribute values)
            displayAttachmentInfo += buildDyadAttachmentTag({
              name: attachment.name,
              type: attachment.type,
              url: mediaUrl,
              path: persistentPath,
              attachmentType: attachment.attachmentType,
            });

            if (archiveSummary) {
              // Archives are described, with their entries, once the manifest
              // has assigned their final names.
            } else if (attachment.attachmentType === "upload-to-codebase") {
              // Provide the .dyad/media path so the AI can copy it into the codebase
              attachmentInfo += `\n\nFile to upload to codebase: "${attachment.name}" (path: ${persistentPath})\nUse the copy_file tool when tools are available, or emit a <dyad-copy> tag otherwise, to copy this file into the codebase at the appropriate location.\n`;
            } else {
              // For chat-context, provide file info for reference (no path to avoid auto-copying)
              attachmentInfo += `- ${attachment.name} (${attachment.type})\n`;
              // If it's a text-based file, try to include the content
              if (await isTextFile(persistentPath)) {
                try {
                  attachmentInfo += `<dyad-text-attachment filename="${escapeXmlAttr(attachment.name)}" type="${escapeXmlAttr(attachment.type)}" path="${escapeXmlAttr(persistentPath)}">
                </dyad-text-attachment>
                \n\n`;
                } catch (err) {
                  logger.error(`Error reading file content: ${err}`);
                }
              }
            }
          }
          // A Stop that lands after the extractor's last check (for example
          // while moving its directory into place) still discards this
          // turn's media.
          abortController.signal.throwIfAborted();
        } catch (error) {
          await discardTurnCreatedMedia();
          // Stop during attachment handling is a cancel, not a failure;
          // cancelTrackedStreams already sent the cancelled end events.
          if (abortController.signal.aborted) {
            return req.chatId;
          }
          throw error;
        }
      }
      incomingAttachments = undefined;

      // Build the full AI prompt. Attachment-specific instructions are added
      // to the user message, never the system prompt.
      let userPrompt = req.prompt;
      // Build the display prompt (with <dyad-attachment> tags for inline rendering)
      // This separates what the user sees from what the AI receives.
      let displayUserPrompt: string | undefined;
      if (displayAttachmentInfo) {
        displayUserPrompt = req.prompt + displayAttachmentInfo;
      }
      // Inline referenced prompt contents for mentions like @prompt:<id>
      try {
        const matches = Array.from(userPrompt.matchAll(/@prompt:(\d+)/g));
        if (matches.length > 0) {
          const ids = Array.from(new Set(matches.map((m) => Number(m[1]))));
          const referenced = await db
            .select()
            .from(promptsTable)
            .where(inArray(promptsTable.id, ids));
          if (referenced.length > 0) {
            const promptsMap: Record<number, string> = {};
            for (const p of referenced) {
              promptsMap[p.id] = p.content;
            }
            userPrompt = replacePromptReference(userPrompt, promptsMap);
          }
        }
      } catch (e) {
        logger.error("Failed to inline referenced prompts:", e);
      }

      // Expand /slug skill references (e.g. /webapp-testing) to prompt content
      try {
        const slashSkillPattern = /(?:^|\s)\/([a-zA-Z0-9-]+)(?=\s|$)/;
        if (slashSkillPattern.test(userPrompt)) {
          const allPrompts = db.select().from(promptsTable).all();
          const promptsBySlug: Record<string, string> = {};
          for (const p of allPrompts) {
            if (p.slug && !promptsBySlug[p.slug]) {
              promptsBySlug[p.slug] = p.content;
            }
          }
          userPrompt = replaceSlashSkillReference(userPrompt, promptsBySlug);
        }
      } catch (e) {
        logger.error("Failed to expand slash skill references:", e);
      }

      // Resolve @media: mentions to image attachments
      const mediaRefs = parseMediaMentions(userPrompt);
      if (mediaRefs.length > 0) {
        try {
          const resolvedMedia = await resolveMediaMentions(
            mediaRefs,
            chat.app.path,
            chat.app.name,
          );
          const resolvedMediaRefs = resolvedMedia.map((media) =>
            encodeURIComponent(media.fileName),
          );
          let mediaDisplayInfo = "";
          for (const media of resolvedMedia) {
            attachmentPaths.push(media.filePath);
            const logicalName = createUniqueAttachmentLogicalName(
              media.fileName,
              usedLogicalNames,
            );
            const stat = await fs.promises.stat(media.filePath);
            pendingStoredAttachments.push({
              filePath: media.filePath,
              attachmentType: "chat-context",
            });
            manifestEntries.push({
              requestedLogicalName: logicalName,
              originalName: media.fileName,
              storedFileName: media.fileName,
              mimeType: media.mimeType,
              sizeBytes: stat.size,
              createdAt: new Date().toISOString(),
            });
            const mediaUrl = buildDyadMediaUrl(chat.app.path, media.fileName);
            mediaDisplayInfo += buildDyadAttachmentTag({
              name: media.fileName,
              type: media.mimeType,
              url: mediaUrl,
              path: media.filePath,
              attachmentType: "chat-context",
            });
          }
          // Strip only resolved @media: tags from the prompt text.
          // This preserves adjacent user text when mentions are directly followed
          // by text without a whitespace separator.
          userPrompt = stripResolvedMediaMentions(
            userPrompt,
            resolvedMediaRefs,
          );
          // Build display prompt with attachment tags for inline rendering.
          if (mediaDisplayInfo) {
            const strippedPrompt = stripResolvedMediaMentions(
              displayUserPrompt ?? req.prompt,
              resolvedMediaRefs,
            );
            displayUserPrompt = strippedPrompt + mediaDisplayInfo;
          }
        } catch (e) {
          logger.error("Failed to resolve media mentions:", e);
        }
      }

      // Before registering the attachments, so a rejected turn leaves no
      // manifest entries behind.
      try {
        assertInlineAttachmentsFit(
          pendingStoredAttachments.map((attachment, index) => ({
            ...attachment,
            sizeBytes: manifestEntries[index].sizeBytes,
          })),
          userPrompt.length,
        );
      } catch (error) {
        await discardTurnCreatedMedia();
        throw error;
      }
      try {
        // Unpacked archive entries are registered under the archive's final
        // logical name (which may have gained a suffix) so
        // attachments:<archive>/<path> resolves through the manifest like any
        // other attachment. The prompt then lists the names the manifest
        // actually assigned.
        const { entries: finalizedManifestEntries, childEntries } =
          await appendAttachmentManifestEntryGroups(
            appPath,
            manifestEntries,
            (finalized) =>
              finalized.map((entry, index) => {
                const archive = pendingArchiveSummaries[index];
                return archive
                  ? buildArchiveManifestEntries(
                      entry.logicalName,
                      archive,
                      entry.createdAt,
                    )
                  : [];
              }),
          );
        storedAttachments = finalizedManifestEntries.map((entry, index) => {
          const archive = pendingArchiveSummaries[index];
          return {
            ...entry,
            filePath: pendingStoredAttachments[index].filePath,
            attachmentType: pendingStoredAttachments[index].attachmentType,
            archive:
              archive &&
              withFinalizedEntryNames(
                archive,
                entry.logicalName,
                childEntries[index],
              ),
          };
        });
      } catch (error) {
        await discardTurnCreatedMedia();
        throw error;
      }
      // Everything this turn stored is now in the manifest.
      releaseMediaReservations();

      // Expand /implement-plan= into full implementation prompt
      // Keep a human-readable title for display in the UI; the expanded
      // content is only injected into the AI message history.
      let implementPlanDisplayPrompt: string | undefined;
      const implementPlanMatch = userPrompt.match(/^\/implement-plan=(.+)$/);
      if (implementPlanMatch) {
        try {
          implementPlanDisplayPrompt = userPrompt;
          const planSlug = implementPlanMatch[1];
          validatePlanId(planSlug);
          const appPath = getDyadAppPath(chat.app.path);
          const planFilePath = path.join(
            appPath,
            DYAD_INTERNAL_DIR_NAME,
            DYAD_PLANS_SUBDIR,
            `${planSlug}.md`,
          );
          const raw = await fs.promises.readFile(planFilePath, "utf-8");
          const { meta, content } = parsePlanFile(raw);

          const acceptedSnapshot = /^chat-\d+-plan-[a-f0-9]{64}$/.test(
            planSlug,
          );
          const planPath = `.dyad/plans/${acceptedSnapshot ? `chat-${req.chatId}-plan` : planSlug}.md`;
          implementPlanDisplayPrompt = `Implement plan: ${meta.title || "Implementation Plan"}`;

          userPrompt = `Please implement the following plan:

## ${meta.title || "Implementation Plan"}

${content}

Start implementing this plan now. Follow the steps outlined and create/modify the necessary files.
Update the working plan at \`${planPath}\` to mark your progress. Do not modify any hash-versioned accepted plan snapshot.`;
        } catch (e) {
          implementPlanDisplayPrompt = undefined;
          logger.error("Failed to expand /implement-plan= prompt:", e);
        }
      }

      const componentsToProcess = req.selectedComponents || [];

      if (componentsToProcess.length > 0) {
        userPrompt += "\n\nSelected components:\n";

        for (const component of componentsToProcess) {
          let componentSnippet = "[component snippet not available]";
          try {
            // Read the snippet from the folder the chat's preview serves,
            // since the selected line number refers to those files: the
            // chat's worktree, or, before its first isolated turn creates
            // one, the app's folder it was previewing.
            const componentFileContent = await readFile(
              path.join(
                (await chatWorkspaceService.resolveChatAppPath(req.chatId)) ??
                  getDyadAppPath(chat.app.path),
                component.relativePath,
              ),
              "utf8",
            );
            const lines = componentFileContent.split(/\r?\n/);
            const selectedIndex = component.lineNumber - 1;

            // Let's get one line before and three after for context.
            const startIndex = Math.max(0, selectedIndex - 1);
            const endIndex = Math.min(lines.length, selectedIndex + 4);

            const snippetLines = lines.slice(startIndex, endIndex);
            const selectedLineInSnippetIndex = selectedIndex - startIndex;

            if (snippetLines[selectedLineInSnippetIndex]) {
              snippetLines[selectedLineInSnippetIndex] =
                `${snippetLines[selectedLineInSnippetIndex]} // <-- EDIT HERE`;
            }

            componentSnippet = snippetLines.join("\n");
          } catch (err) {
            logger.error(
              `Error reading selected component file content: ${err}`,
            );
          }

          userPrompt += `\n${componentsToProcess.length > 1 ? `${componentsToProcess.indexOf(component) + 1}. ` : ""}Component: ${component.name} (file: ${component.relativePath})

Snippet:
\`\`\`
${componentSnippet}
\`\`\`
`;
        }
      }

      const defaultAiUserPrompt =
        userPrompt + (attachmentInfo ? attachmentInfo : "");

      const autoModelCandidates: AutoModelCandidates = new Map();
      let externalModelAdmission: ExternalModelAdmission | undefined;
      const readAdmissionChat = () => {
        const latestChat = db
          .select({
            chatMode: chats.chatMode,
            modelSelection: chats.modelSelection,
          })
          .from(chats)
          .where(eq(chats.id, req.chatId))
          .get();
        if (!latestChat) {
          throw new DyadError(
            `Chat not found: ${req.chatId}`,
            DyadErrorKind.NotFound,
          );
        }

        return latestChat;
      };
      const readAdmissionSettings = () => {
        const current = readSettings();
        return {
          enableDyadPro: current.enableDyadPro,
          enableClaudeCodeSubscription: current.enableClaudeCodeSubscription,
          proModelUsage: current.proModelUsage,
          providerSettings: current.providerSettings,
          selectedModel: current.selectedModel,
          selectedChatMode: current.selectedChatMode,
          defaultChatMode: current.defaultChatMode,
          modelEffortPreferences: current.modelEffortPreferences,
        };
      };
      const retryAdmission = Symbol("retry-admission");
      const acceptTurn = async () => {
        // Preflight can wait on remote catalogs, auth and credits. Keep those
        // waits outside the queue lock so Stop and picker/queue edits can run.
        while (true) {
          abortController.signal.throwIfAborted();
          const snapshot = readAdmissionChat();
          const sourceSettings = readAdmissionSettings();
          const attemptSettings = { ...baseSettings, ...sourceSettings };
          const candidates: AutoModelCandidates = new Map();
          const prepared = await awaitTurnPreflight(
            (async () => {
              const model = snapshot.modelSelection
                ? await normalizeModelSelection(snapshot.modelSelection)
                : await resolveDefaultModelSelection({
                    ...attemptSettings,
                    selectedModel: modelForChatBackend(chat, attemptSettings),
                  });
              const { mode } = await resolveChatModeForTurn({
                storedChatMode: snapshot.chatMode,
                requestedChatMode:
                  req.requestedChatMode ??
                  normalizeStoredChatMode(snapshot.chatMode),
                settings: { ...attemptSettings, selectedModel: model },
              });
              return isAcceptedReplay
                ? { model, externalModelAdmission: undefined }
                : preflightSubscriptionTurn(
                    model,
                    { ...attemptSettings, selectedChatMode: mode },
                    abortController.signal,
                    candidates,
                  );
            })().then(
              (result) => ({ ok: true as const, ...result }),
              (error) => ({ ok: false as const, error }),
            ),
            abortController.signal,
          );
          const result = await withChatQueueLock(req.chatId, async () => {
            abortController.signal.throwIfAborted();
            const latestChat = readAdmissionChat();
            // Even a rejection belongs to the checked selection, not a model
            // the user chose while that check was pending.
            if (
              JSON.stringify(latestChat) !== JSON.stringify(snapshot) ||
              JSON.stringify(readAdmissionSettings()) !==
                JSON.stringify(sourceSettings)
            )
              return retryAdmission;
            if (!prepared.ok) throw prepared.error;
            baseSettings = attemptSettings;
            selectedModel = prepared.model;
            externalModelAdmission = prepared.externalModelAdmission;
            autoModelCandidates.clear();
            for (const [alias, candidate] of candidates)
              autoModelCandidates.set(alias, candidate);
            const latestResolution = await resolveChatModeForTurn({
              storedChatMode: latestChat.chatMode,
              requestedChatMode:
                req.requestedChatMode ??
                normalizeStoredChatMode(latestChat.chatMode),
              settings: { ...baseSettings, selectedModel },
            });
            ({ settings: storedSettings, mode: selectedChatMode } =
              latestResolution);
            assertChatModeCompatibleWithModel(storedSettings, selectedChatMode);
            isBasicAgentModeRequest = isBasicAgentMode({
              ...storedSettings,
              selectedChatMode,
            });

            if (
              isBasicAgentModeRequest &&
              freeAgentQuotaReservationId === null &&
              !isAcceptedReplay
            ) {
              const quotaReservation = await reserveFreeAgentQuotaSlot();
              if (quotaReservation.kind === "quota-exceeded") {
                const { quotaStatus } = quotaReservation;
                safeSend(event.sender, "chat:response:error", {
                  chatId: req.chatId,
                  invocationRef: req.invocationRef,
                  streamId: req.streamId,
                  error: JSON.stringify({
                    type: "FREE_AGENT_QUOTA_EXCEEDED",
                    hoursUntilReset: quotaStatus.hoursUntilReset,
                    resetTime: quotaStatus.resetTime,
                  }),
                } satisfies ChatStreamErrorPayload);
                return null;
              }
              freeAgentQuotaReservationId = quotaReservation.reservationId;
            } else if (
              !isBasicAgentModeRequest &&
              freeAgentQuotaReservationId !== null
            ) {
              await releaseFreeAgentQuotaSlot(freeAgentQuotaReservationId);
              freeAgentQuotaReservationId = null;
            }

            const persistAcceptedTurn = () => {
              abortController.signal.throwIfAborted();
              return acceptChatTurn(db, {
                chatId: req.chatId,
                storedChatMode: latestChat.chatMode,
                selectedChatMode,
                selectedModel,
                content:
                  implementPlanDisplayPrompt ??
                  displayUserPrompt ??
                  defaultAiUserPrompt,
                userInputRequestId: req.userInputRequestId,
                chatTurnIntentId: req.intentId,
                chatTurnIntent: observer?.intent,
                usingFreeAgentModeQuota: freeAgentQuotaReservationId !== null,
                redoMessageIds,
              });
            };
            if (freeAgentQuotaReservationId === null) {
              return persistAcceptedTurn();
            }

            const reservationId = freeAgentQuotaReservationId;
            const acceptedTurn = await commitFreeAgentQuotaSlot(
              reservationId,
              persistAcceptedTurn,
            );
            freeAgentQuotaReservationId = null;
            if (acceptedTurn.userMessageId !== null) {
              reservedFreeAgentQuotaMessageId = acceptedTurn.userMessageId;
            }
            return acceptedTurn;
          });
          if (result !== retryAdmission) return result;
        }
      };

      const acceptedTurn = await acceptTurn();
      if (acceptedTurn === null) {
        return req.chatId;
      }
      mutatedPersistedChat = true;

      // Accept the user message and latch an implicit chat's first mode in one
      // synchronous transaction. This keeps the idempotent message insert and
      // the mode latch atomic. The conditional update also arbitrates
      // concurrent first turns; a loser reloads and uses the winner below.
      mutatedPersistedChat = true;
      if (acceptedTurn.userMessageId !== null) {
        observer?.onAccepted?.(acceptedTurn.userMessageId);
      }

      if (acceptedTurn.userMessageId === null) {
        // A renderer replayed a continuation after main had already accepted
        // the same idempotency key. Confirm acceptance without
        // inserting another user message or starting another model turn. The
        // transaction above also repairs a still-null first-turn mode.
        replayedAcceptedFollowUp = true;
        sendChatChunk(event.sender, {
          chatId: req.chatId,
          invocationRef: req.invocationRef,
          streamId: req.streamId,
          acceptedUserInputRequestId: req.userInputRequestId,
        } satisfies ChatStreamChunkPayload);
        const terminalResponse = {
          chatId: req.chatId,
          invocationRef: req.invocationRef,
          streamId: req.streamId,
          updatedFiles: false,
        } satisfies ChatStreamEndPayload;
        safeSend(event.sender, "chat:response:end", terminalResponse);
        return req.chatId;
      }

      if (acceptedTurn.authoritativeModel) {
        const connection = selectedModel.connection;
        selectedModel = {
          ...(await normalizeModelSelection(acceptedTurn.authoritativeModel)),
          connection,
        };
        storedSettings = { ...storedSettings, selectedModel };
      }

      const authoritativeResolution = await resolveChatModeForTurn({
        storedChatMode: acceptedTurn.authoritativeChatMode,
        requestedChatMode:
          req.requestedChatMode ??
          normalizeStoredChatMode(acceptedTurn.authoritativeChatMode),
        settings: storedSettings,
      });
      ({ settings: storedSettings, mode: selectedChatMode } =
        authoritativeResolution);
      assertChatModeCompatibleWithModel(storedSettings, selectedChatMode);

      const userMessageId = acceptedTurn.userMessageId;
      if (req.userInputRequestId) {
        sendChatChunk(event.sender, {
          chatId: req.chatId,
          invocationRef: req.invocationRef,
          streamId: req.streamId,
          acceptedUserInputRequestId: req.userInputRequestId,
        } satisfies ChatStreamChunkPayload);
      }
      const settings = {
        ...storedSettings,
        selectedChatMode,
      };
      isBasicAgentModeRequest = isBasicAgentMode(settings);
      if (
        !isBasicAgentModeRequest &&
        reservedFreeAgentQuotaMessageId !== null
      ) {
        await unmarkMessageAsUsingFreeAgentQuota(
          reservedFreeAgentQuotaMessageId,
        );
        reservedFreeAgentQuotaMessageId = null;
      }
      const freeModelMode = isFreeProModel(settings.selectedModel);
      const hasImageAttachments = storedAttachments.some((attachment) =>
        attachment.mimeType.startsWith("image/"),
      );
      const hasUploadedAttachments = storedAttachments.some(
        (attachment) => attachment.attachmentType === "upload-to-codebase",
      );
      const attachmentDeliveryConfig = resolveAttachmentDeliveryConfig({
        mode: selectedChatMode,
        settings,
        hasImageAttachments,
        hasUploadedAttachments,
      });
      const localAgentAiUserPrompt =
        userPrompt +
        buildLocalAgentAttachmentInfo(
          storedAttachments,
          attachmentDeliveryConfig,
        );
      sendChatChunk(event.sender, {
        chatId: req.chatId,
        invocationRef: req.invocationRef,
        streamId: req.streamId,
        effectiveChatMode: selectedChatMode,
      } satisfies ChatStreamChunkPayload);
      // Only Dyad Pro requests have request ids.
      if (settings.enableDyadPro) {
        // Generate requestId early so it can be saved with the message
        dyadRequestId = uuidv4();
      }
      const willUseLocalAgentStream = isLocalAgentBackedMode(selectedChatMode);
      if (!willUseLocalAgentStream) {
        throw new DyadError(
          `Chat mode ${selectedChatMode} is not backed by the local agent stream`,
          DyadErrorKind.Internal,
        );
      }

      // Add a placeholder assistant message immediately
      const [placeholderAssistantMessage] = await db
        .insert(messages)
        .values({
          chatId: req.chatId,
          role: "assistant",
          content: "", // Start with empty content
          // Agentic tools apply their mutations as they run. Mark their
          // messages as already handled so legacy proposal actions cannot
          // replay tool XML after an error or cancellation.
          approvalState: willUseLocalAgentStream ? "approved" : null,
          requestId: dyadRequestId,
          model:
            chat.executionBackend === "claude-code"
              ? null
              : selectedModel.connection === "subscription"
                ? `ChatGPT subscription (${selectedModel.name})`
                : selectedModel.name,
          // Recorded below, once the turn's workspace is known.
          sourceCommitHash: null,
        })
        .returning();

      // Fetch updated chat data after possible deletions and additions
      const updatedChat = await db.query.chats.findFirst({
        where: eq(chats.id, req.chatId),
        with: {
          messages: {
            // Agent modes load their bounded model history separately.
            columns: rendererMessageColumns,
            orderBy: (messages, { asc }) => [
              asc(messages.createdAt),
              asc(messages.id),
            ],
          },
          app: true, // Include app information
        },
      });

      if (!updatedChat) {
        throw new DyadError(
          `Chat not found: ${req.chatId}`,
          DyadErrorKind.NotFound,
        );
      }

      // Send the messages right away so that the loading state is shown for the message.
      sendChatChunk(event.sender, {
        chatId: req.chatId,
        invocationRef: req.invocationRef,
        streamId: req.streamId,
        messages: toRendererMessages(updatedChat.messages),
      } satisfies ChatStreamChunkPayload);

      // Choose the directory this turn works in. Writable turns reserve it
      // atomically (the chat's isolated workspace, a new one when isolation
      // is on, or the original directory when it is off); Ask, Plan, and
      // read-only intents only read the chat's workspace if it has one.
      const turnIsWritable =
        selectedChatMode === "local-agent" ||
        (selectedChatMode === "build" &&
          !req.prompt.startsWith("/security-review") &&
          !req.prompt.startsWith("Summarize from chat-id="));
      const showWorkspaceWait = (message: string | null) => {
        const content = message
          ? `<dyad-status title="Waiting for a workspace" state="pending">\n${escapeXmlContent(message)}\n</dyad-status>`
          : "";
        void db
          .update(messages)
          .set({ content })
          .where(eq(messages.id, placeholderAssistantMessage.id))
          .catch((error: unknown) =>
            logger.warn("Failed to show workspace wait status", error),
          );
        sendChatChunk(event.sender, {
          chatId: req.chatId,
          invocationRef: req.invocationRef,
          streamId: req.streamId,
          messages: toRendererMessages(
            updatedChat.messages.map((message) =>
              message.id === placeholderAssistantMessage.id
                ? { ...message, content }
                : message,
            ),
          ),
        } satisfies ChatStreamChunkPayload);
      };
      try {
        turnWorkspace = await chatWorkspaceService.prepareTurnWorkspace({
          appId: updatedChat.app.id,
          chatId: req.chatId,
          originalAppPath: getDyadAppPath(updatedChat.app.path),
          writable: turnIsWritable,
          allowIsolation: allowWorkspaceIsolation,
          repairWorkspaceId:
            observer?.intent.owner?.kind === "workspace-integration"
              ? observer.intent.owner.workspaceId
              : undefined,
          signal: abortController.signal,
          onWaiting: showWorkspaceWait,
        });
      } catch (error) {
        if (abortController.signal.aborted) {
          await db
            .update(messages)
            .set({ content: appendCancelledResponseNotice("") })
            .where(eq(messages.id, placeholderAssistantMessage.id));
          return req.chatId;
        }
        throw error;
      }
      // The checkpoint the turn starts from, in the workspace it edits. A
      // synchronization merge done above is part of this baseline, so the
      // turn's own diff never includes other chats' work.
      await db
        .update(messages)
        .set({
          sourceCommitHash: await getCurrentCommitHash({
            path: turnWorkspace.appPath,
          }),
        })
        .where(eq(messages.id, placeholderAssistantMessage.id));
      const turnAppPath = turnWorkspace.appPath;

      let fullResponse = "";
      let maxTokensUsed: number | undefined;

      // Check if this is a test prompt
      const testResponse = getTestResponse(req.prompt);

      if (testResponse) {
        // For test prompts, use the dedicated function
        fullResponse = await streamTestResponse(
          event,
          req.chatId,
          req.invocationRef,
          req.streamId,
          testResponse,
          abortController,
          placeholderAssistantMessage.id,
        );
      } else {
        // Normal AI processing for non-test prompts
        const { modelClient, isEngineEnabled, isSmartContextEnabled } =
          await getModelClient(
            settings.selectedModel,
            settings,
            selectedModel,
            { chatId: req.chatId, autoModelCandidates, externalModelAdmission },
          );

        const isBuildMode = selectedChatMode === "build";
        const isLocalAgentMode = selectedChatMode === "local-agent";
        const isAskMode = selectedChatMode === "ask";
        const isPlanMode = selectedChatMode === "plan";
        const appPath = turnAppPath;
        // When we don't have smart context enabled, we
        // only include the selected components' files for codebase context.
        //
        // If we have selected components and smart context is enabled,
        // we handle this specially below.
        const chatContext =
          req.selectedComponents &&
          req.selectedComponents.length > 0 &&
          !isSmartContextEnabled
            ? {
                contextPaths: req.selectedComponents.map((component) => ({
                  globPath: component.relativePath,
                })),
                smartContextAutoIncludes: [],
              }
            : {
                contextPaths: [],
                smartContextAutoIncludes: [],
                excludePaths: [],
              };

        let codebaseInfo = "";
        let files: Awaited<ReturnType<typeof extractCodebase>>["files"] = [];
        if (willUseLocalAgentStream) {
          // Agent-backed modes inspect files on demand, but session diagnostics
          // still need the lightweight app-size measurement. Metadata listing
          // applies the same exclusions without reading file contents.
          const { sizeStats } = await listCodebaseFileMetadata({
            appPath,
            chatContext,
          });
          if (sizeStats) {
            recordAppSizeForSession({
              appId: updatedChat.app.id,
              ...sizeStats,
            });
          }
        } else {
          const extractedCodebase = await extractCodebase({
            appPath,
            chatContext,
            // Recorded as soon as the file list is known rather than after the
            // extract is built, so a turn that dies reading a large codebase
            // still reports the size it died on.
            onSizeStats: (sizeStats) =>
              recordAppSizeForSession({
                appId: updatedChat.app.id,
                ...sizeStats,
              }),
          });
          codebaseInfo = extractedCodebase.formattedOutput;
          files = extractedCodebase.files;
        }

        // For smart context and selected components, we will mark the selected components' files as focused.
        // This means that we don't do the regular smart context handling, but we'll allow fetching
        // additional files through <dyad-read> as needed.
        if (
          isSmartContextEnabled &&
          req.selectedComponents &&
          req.selectedComponents.length > 0
        ) {
          const selectedPaths = new Set(
            req.selectedComponents.map((component) => component.relativePath),
          );
          for (const file of files) {
            if (selectedPaths.has(file.path)) {
              file.focused = true;
            }
          }
        }

        // Tool-backed modes reach referenced apps via tool calls (`app_name`
        // on read-only tools), so we only need name/path pairs — skip the heavy
        // full referenced-app codebase extraction entirely.
        let mentionedAppsCodebases: MentionedAppCodebaseEntry[] = [];
        let referencedAppsForAgent: MentionedAppReference[] = [];
        if (willUseLocalAgentStream) {
          // References are sticky for the rest of the chat here: carrying a
          // name/path pair costs nothing until the model actually reads from
          // it, and re-typing `@app:Name` every turn to keep tool access is a
          // trap (the mention stays visible in history after access is gone).
          const stickyReferences = await resolveStickyReferencedApps({
            prompt: req.prompt,
            persistedAppIds: readStoredReferencedAppIds(
              updatedChat.referencedAppIds,
            ),
            excludeCurrentAppId: updatedChat.app.id,
          });
          referencedAppsForAgent = stickyReferences.references;
          if (stickyReferences.changed) {
            // This also invalidates the chat in every window, so the composer's
            // chip row picks the reference up now rather than when the turn ends.
            await persistReferencedAppIds(req.chatId, stickyReferences.appIds);
          }
        } else {
          mentionedAppsCodebases =
            await extractMentionedAppsCodebasesFromPrompt(
              req.prompt,
              updatedChat.app.id, // Exclude current app
            );
          referencedAppsForAgent = mentionedAppsCodebases.map(
            ({ appId, appName, appPath }) => ({ appId, appName, appPath }),
          );
        }
        const useReferencedAppManifest =
          willUseLocalAgentStream && referencedAppsForAgent.length > 0;
        // Modes that inline attachments instead of using the on-disk block
        // still need to know how to reach an archive's entries, with the
        // hints the final mode allows.
        const inlineArchiveInfo = storedAttachments
          .flatMap((attachment) =>
            attachment.archive
              ? [
                  buildArchiveAttachmentInfo(
                    { ...attachment, archive: attachment.archive },
                    attachmentDeliveryConfig,
                  ).join("\n"),
                ]
              : [],
          )
          .map((info) => `\n${info}\n`)
          .join("");
        const effectiveAiUserPrompt =
          attachmentDeliveryConfig.useOnDiskAttachmentBlock
            ? localAgentAiUserPrompt
            : defaultAiUserPrompt + inlineArchiveInfo;

        // Every currently selectable chat mode returns through the tool-backed
        // handlers below. This legacy full-context path is intentionally
        // dormant during the stored-response protocol migration; none of its
        // auto-approval or destructive-SQL checks are live safety boundaries.
        const isDeepContextEnabled =
          isEngineEnabled &&
          settings.enableProSmartFilesContextMode &&
          // Anything besides balanced will use deep context.
          settings.proSmartContextOption !== "balanced" &&
          referencedAppsForAgent.length === 0;
        logger.log(`isDeepContextEnabled: ${isDeepContextEnabled}`);

        // Combine current app codebase with mentioned apps' codebases.
        // In agent/ask/plan modes we skip the full codebase injection — the
        // model can read referenced apps on-demand via tool calls with `app_name`
        // instead of carrying their full contents in the system prompt.
        let otherAppsCodebaseInfo = "";
        if (mentionedAppsCodebases.length > 0 && !useReferencedAppManifest) {
          const mentionedAppsSection = mentionedAppsCodebases
            .map(
              ({ appName, codebaseInfo }) =>
                `\n\n=== Referenced App: ${appName} ===\n${codebaseInfo}`,
            )
            .join("");

          otherAppsCodebaseInfo = mentionedAppsSection;

          logger.log(
            `Added ${mentionedAppsCodebases.length} mentioned app codebases`,
          );
        }

        logger.log(`Extracted codebase information from ${appPath}`);
        logger.log(
          "codebaseInfo: length",
          codebaseInfo.length,
          "estimated tokens",
          codebaseInfo.length / 4,
        );

        // Prepare message history for the AI
        const messageHistory = updatedChat.messages.map((message) => ({
          role: message.role as "user" | "assistant" | "system",
          content: message.content,
          sourceCommitHash: message.sourceCommitHash,
          commitHash: message.commitHash,
        }));

        // The DB stores display-friendly versions (short /implement-plan= form
        // or clean <dyad-attachment> tags). Replace the last user message with the
        // full AI prompt so the model receives expanded plan content or attachment paths.
        if (implementPlanDisplayPrompt || displayUserPrompt) {
          for (let i = messageHistory.length - 1; i >= 0; i--) {
            if (messageHistory[i].role === "user") {
              messageHistory[i] = {
                ...messageHistory[i],
                content: effectiveAiUserPrompt,
              };
              break;
            }
          }
        }

        // For Dyad Pro + Deep Context, we set to 200 chat turns (+1)
        // this is to enable more cache hits. Practically, users should
        // rarely go over this limit because they will hit the model's
        // context window limit.
        //
        // Limit chat history based on maxChatTurnsInContext setting
        // We add 1 because the current prompt counts as a turn.
        const maxChatTurns = isDeepContextEnabled
          ? 201
          : (settings.maxChatTurnsInContext || MAX_CHAT_TURNS_IN_CONTEXT) + 1;

        // If we need to limit the context, we take only the most recent turns
        let limitedMessageHistory = messageHistory;
        if (messageHistory.length > maxChatTurns * 2) {
          // Each turn is a user + assistant pair
          // Calculate how many messages to keep (maxChatTurns * 2)
          let recentMessages = messageHistory
            .filter((msg) => msg.role !== "system")
            .slice(-maxChatTurns * 2);

          // Ensure the first message is a user message
          if (recentMessages.length > 0 && recentMessages[0].role !== "user") {
            // Find the first user message
            const firstUserIndex = recentMessages.findIndex(
              (msg) => msg.role === "user",
            );
            if (firstUserIndex > 0) {
              // Drop assistant messages before the first user message
              recentMessages = recentMessages.slice(firstUserIndex);
            } else if (firstUserIndex === -1) {
              logger.warn(
                "No user messages found in recent history, set recent messages to empty",
              );
              recentMessages = [];
            }
          }

          limitedMessageHistory = [...recentMessages];

          logger.log(
            `Limiting chat history from ${messageHistory.length} to ${limitedMessageHistory.length} messages (max ${maxChatTurns} turns)`,
          );
        }

        const aiRules = await readAiRules(turnAppPath);

        // Get theme prompt for the app (null themeId means "no theme")
        const themePrompt = await getThemePromptById(updatedChat.app.themeId);
        logger.log(
          `Theme for app ${updatedChat.app.id}: ${updatedChat.app.themeId ?? "none"}, prompt length: ${themePrompt.length} chars`,
        );

        const frameworkType = detectFrameworkType(appPath);
        // Match the Explorer persona's actual tool gate so the prompt never
        // points the model at spawn_agent(persona="explorer") when that
        // persona is disabled. Code-index readiness is independent now that
        // spawn_agent replaces the old explore_code tool.
        const codeExplorerAvailable =
          isDyadProEnabled(settings) &&
          settings.enableExplorerSubagent !== false &&
          settings.agentToolConsents?.["spawn_agent"] !== "never";
        // Mirrors explore_chat_history's toolset inclusion (Pro, and not
        // consent-"never") so the prompt never points the model at a tool
        // that isn't in the toolset. Consent is read from settings directly
        // because this module must not import the pro tool registry.
        const historyExplorerAvailable =
          isDyadProEnabled(settings) &&
          settings.agentToolConsents?.["explore_chat_history"] !== "never";
        const implementerAvailable =
          selectedChatMode === "local-agent" &&
          isDyadProEnabled(settings) &&
          isImplementerSubagentEnabled(settings);
        const restartAppToolAvailable =
          settings.agentToolConsents?.["restart_app"] !== "never";
        const preCommitHookAvailable =
          selectedChatMode === "local-agent" &&
          settings.agentToolConsents?.["run_pre_commit"] !== "never" &&
          (await isPreCommitHookAvailable(appPath));
        const reinstallAndRestartAppToolAvailable =
          settings.agentToolConsents?.["reinstall_and_restart_app"] !== "never";
        const runBuildToolAvailable =
          settings.agentToolConsents?.["run_build"] !== "never";
        const planningQuestionnaireAvailable =
          settings.agentToolConsents?.["planning_questionnaire"] !== "never";
        const appBlueprint = getAppBlueprintForChat(updatedChat.id);
        const hasAppBlueprint = Boolean(appBlueprint);
        const appBlueprintQuestionnaireCompleted =
          await chatHasCompletedAppBlueprintQuestionnaire(updatedChat.id);
        const initialSupabaseProviderToolsAvailable = Boolean(
          updatedChat.app.supabaseProjectId &&
          hasSupabaseCredentialsForApp(settings, updatedChat.app),
        );
        const initialNeonCredentialsAvailable = Boolean(
          updatedChat.app.neonProjectId && settings.neon?.accessToken?.value,
        );
        const initialNeonProviderToolsAvailable = Boolean(
          initialNeonCredentialsAvailable &&
          (updatedChat.app.neonActiveBranchId ??
            updatedChat.app.neonDevelopmentBranchId),
        );
        const implementerFallbackSystemPrompt = constructImplementerPrompt(
          aiRules,
          {
            provider: resolveImplementerProvider({
              hasSupabaseProject: Boolean(updatedChat.app.supabaseProjectId),
              hasNeonProject: Boolean(updatedChat.app.neonProjectId),
            }),
            frameworkType,
            testingEnabled: Boolean(updatedChat.app.testingEnabled),
            runTestsAvailable:
              settings.agentToolConsents?.["run_tests"] !== "never",
            // Refresh failure disables every provider tool for the child, so
            // the fallback prompt must not advertise live provider reads.
            supabaseConnected: false,
            neonToolsAvailable: false,
            neonEmailVerificationEnabled: undefined,
            providerMetadataReadAvailable: false,
            databaseSchemaReadAvailable: false,
            readGuideAvailable:
              settings.agentToolConsents?.["read_guide"] !== "never",
          },
        );
        const refreshImplementerContext = async () => {
          const refreshedApp =
            (await db.query.apps.findFirst({
              where: eq(apps.id, updatedChat.app.id),
            })) ?? updatedChat.app;
          const latestSettings = readSettings();
          const capabilityState = resolveImplementerCapabilityState(
            refreshedApp,
            latestSettings,
          );
          const {
            provider,
            supabaseConnected,
            neonToolsAvailable,
            neonBranchId,
            providerMetadataReadAvailable,
            databaseSchemaReadAvailable,
            readGuideAvailable,
          } = capabilityState;
          // The turn keeps its workspace even if the app row changes.
          const refreshedFrameworkType = detectFrameworkType(turnAppPath);
          const neonEmailVerificationEnabled =
            provider === "neon" &&
            neonToolsAvailable &&
            refreshedApp.neonProjectId
              ? await getNeonEmailVerificationEnabled(
                  refreshedApp.neonProjectId,
                  neonBranchId,
                )
              : provider === "neon"
                ? undefined
                : false;
          return {
            systemPrompt: constructImplementerPrompt(aiRules, {
              provider,
              frameworkType: refreshedFrameworkType,
              testingEnabled: Boolean(refreshedApp.testingEnabled),
              runTestsAvailable:
                latestSettings.agentToolConsents?.["run_tests"] !== "never",
              supabaseConnected,
              neonToolsAvailable,
              neonEmailVerificationEnabled,
              providerMetadataReadAvailable,
              databaseSchemaReadAvailable,
              readGuideAvailable,
            }),
            supabaseProjectId: refreshedApp.supabaseProjectId,
            supabaseOrganizationSlug: refreshedApp.supabaseOrganizationSlug,
            neonProjectId: refreshedApp.neonProjectId,
            neonActiveBranchId: neonBranchId,
            supabaseProviderToolsAvailable: Boolean(
              supabaseConnected && refreshedApp.supabaseProjectId,
            ),
            neonProviderToolsAvailable: neonToolsAvailable,
            frameworkType: refreshedFrameworkType,
            testingEnabled: Boolean(refreshedApp.testingEnabled),
          };
        };

        // One harness decision per turn: the prompt, tools and CLI arguments all
        // follow it. Native tools are an Agent-mode, host-runtime opt-in.
        // Security reviews and chat summaries are Dyad's own prompts, written
        // for Dyad's tools; they never need Bash or Claude Code's setup.
        const isDyadIntentTurn =
          req.prompt.startsWith("/security-review") ||
          req.prompt.startsWith("Summarize from chat-id=");
        const claudeCodeHarness = resolveClaudeCodeHarness({
          settings,
          provider: selectedModel.provider,
          agentMode: isLocalAgentMode && !isDyadIntentTurn,
          // A chat worktree previews under its own runtime id.
          runtimeMode:
            runningApps.get(turnWorkspace?.runtimeAppId ?? updatedChat.app.id)
              ?.mode ??
            settings.runtimeMode2 ??
            "host",
          // Checked only when this turn would otherwise go native. An older
          // CLI, or the user's own Claude Code settings denying a tool native
          // turns need, runs the turn with Dyad's tools and a warning instead
          // of failing.
          nativeUnavailable:
            selectedModel.provider !== "claude-code" ||
            !settings.enableClaudeCodeSubscription ||
            !settings.enableClaudeCodeNativeTools ||
            !isLocalAgentMode ||
            isDyadIntentTurn
              ? undefined
              : !isNativeHarnessVersionSupported((await claudeStatus()).version)
                ? "cli-version"
                : (await nativeToolsDeniedByClaudeSettings()).length
                  ? "claude-settings"
                  : undefined,
        });

        // Migration on read converts "agent" to "build", so no need to check for it here
        let systemPrompt =
          claudeCodeHarness.harness === "native"
            ? constructClaudeCodeNativePrompt(aiRules, themePrompt, {
                frameworkType,
                hasSupabaseProject: !!updatedChat.app?.supabaseProjectId,
                enableAppBlueprint:
                  settings.enableAppBlueprint &&
                  updatedChat.app.needsAppBlueprint,
                hasAppBlueprint,
                planningQuestionnaireAvailable,
                appBlueprintQuestionnaireCompleted,
                appBlueprint,
                testingEnabled: !!updatedChat.app?.testingEnabled,
                historyExplorerAvailable,
                preCommitHookAvailable,
                runBuildToolAvailable,
                restartAppToolAvailable,
                reinstallAndRestartAppToolAvailable,
                suggestedPromptsEnabled:
                  settings.enableSuggestedPrompts ??
                  DEFAULT_ENABLE_SUGGESTED_PROMPTS,
              })
            : constructSystemPrompt({
                aiRules,
                chatMode: selectedChatMode,
                enableTurboEditsV2: isTurboEditsV2Enabled(settings),
                themePrompt,
                basicAgentMode: isBasicAgentMode(settings),
                freeModelMode,
                frameworkType,
                hasSupabaseProject: !!updatedChat.app?.supabaseProjectId,
                enableAppBlueprint:
                  settings.enableAppBlueprint &&
                  updatedChat.app.needsAppBlueprint,
                hasAppBlueprint,
                planningQuestionnaireAvailable,
                appBlueprintQuestionnaireCompleted,
                appBlueprint,
                codeExplorerAvailable,
                historyExplorerAvailable,
                implementerAvailable,
                testingEnabled: !!updatedChat.app?.testingEnabled,
                preCommitHookAvailable,
                restartAppToolAvailable,
                reinstallAndRestartAppToolAvailable,
                runBuildToolAvailable,
                suggestedPromptsEnabled:
                  settings.enableSuggestedPrompts ??
                  DEFAULT_ENABLE_SUGGESTED_PROMPTS,
              });

        // Add information for any legacy caller that still injects full
        // referenced-app codebases.
        //
        // Tool-backed modes don't need anything in the system prompt —
        // handleLocalAgentStream injects a `<system-reminder>` into the
        // user's latest message so the system prompt stays static.
        if (otherAppsCodebaseInfo) {
          const mentionedAppsList = mentionedAppsCodebases
            .map(({ appName }) => appName)
            .join(", ");

          systemPrompt += `\n\n# Referenced Apps\nThe user has mentioned the following apps in their prompt: ${mentionedAppsList}. Their codebases have been included in the context for your reference. When referring to these apps, you can understand their structure and code to provide better assistance, however you should NOT edit the files in these referenced apps. The referenced apps are NOT part of the current app and are READ-ONLY.`;
        }

        const isSecurityReviewIntent =
          req.prompt.startsWith("/security-review");
        if (isSecurityReviewIntent) {
          systemPrompt = SECURITY_REVIEW_SYSTEM_PROMPT;
          try {
            const rulesPath = path.join(turnAppPath, "SECURITY_RULES.md");
            let securityRules = "";

            await fs.promises.access(rulesPath);
            securityRules = await fs.promises.readFile(rulesPath, "utf8");

            if (securityRules && securityRules.trim().length > 0) {
              systemPrompt +=
                "\n\n# Project-specific security rules:\n" + securityRules;
            }
          } catch (error) {
            // Best-effort: if reading rules fails, continue without them
            logger.info("Failed to read security rules", error);
          }
        }

        const rootDatabasePromptState = resolveRootDatabasePromptState({
          hasSupabaseProject: Boolean(updatedChat.app.supabaseProjectId),
          supabaseCredentialsAvailable: initialSupabaseProviderToolsAvailable,
          hasNeonProject: Boolean(updatedChat.app.neonProjectId),
          neonCredentialsAvailable: initialNeonCredentialsAvailable,
        });
        if (rootDatabasePromptState === "supabase") {
          const supabaseClientCode = await getSupabaseClientCode({
            projectId: updatedChat.app.supabaseProjectId!,
            organizationSlug: updatedChat.app.supabaseOrganizationSlug ?? null,
          });
          systemPrompt +=
            "\n\n" +
            getSupabaseAvailableSystemPrompt(
              supabaseClientCode,
              getSupabaseSelfHostedPromptOptions(
                updatedChat.app.supabaseProjectId!,
              ),
            ) +
            "\n\n" +
            // For local agent, we will explicitly fetch the database context when needed.
            (willUseLocalAgentStream
              ? ""
              : await getSupabaseContext({
                  supabaseProjectId: updatedChat.app.supabaseProjectId!,
                  organizationSlug:
                    updatedChat.app.supabaseOrganizationSlug ?? null,
                }));
        } else if (rootDatabasePromptState === "supabase-disconnected") {
          systemPrompt += "\n\n" + SUPABASE_DISCONNECTED_SYSTEM_PROMPT;
        } else if (rootDatabasePromptState === "neon") {
          // Neon is connected — inject Neon prompt instead of Supabase
          systemPrompt +=
            "\n\n" +
            (await buildNeonPromptForApp({
              // The code this turn reads and edits (its worktree, if any).
              appPath: turnAppPath,
              neonProjectId: updatedChat.app.neonProjectId!,
              neonActiveBranchId: updatedChat.app.neonActiveBranchId,
              neonDevelopmentBranchId: updatedChat.app.neonDevelopmentBranchId,
              selectedChatMode,
            })) +
            "\n\n";
        } else if (rootDatabasePromptState === "neon-disconnected") {
          systemPrompt += "\n\n" + NEON_DISCONNECTED_SYSTEM_PROMPT;
        } else if (
          // In local agent mode, we will suggest integrations as part of the add-integration tool
          !willUseLocalAgentStream &&
          // If in security review mode, we don't need to mention integrations are available.
          !isSecurityReviewIntent
        ) {
          systemPrompt += "\n\n" + SUPABASE_NOT_AVAILABLE_SYSTEM_PROMPT;
        }
        const isSummarizeIntent = req.prompt.startsWith(
          "Summarize from chat-id=",
        );
        if (isSummarizeIntent) {
          systemPrompt = SUMMARIZE_CHAT_SYSTEM_PROMPT;
        }

        if (attachmentDeliveryConfig.addSystemCopyInstructions) {
          systemPrompt += `

When files are attached to this conversation for upload to the codebase, copy them into the project using this exact format:

<dyad-copy from="/absolute/path/to/.dyad/media/source.ext" to="path/to/destination/filename.ext" description="Upload file to codebase"></dyad-copy>

Use the attached file path from the user's message as the \`from\` value. Choose an appropriate project-relative \`to\` path.

`;
        }

        if (attachmentDeliveryConfig.addSystemVisionInstructions) {
          systemPrompt += `

# Image Analysis Instructions
This conversation includes one or more image attachments. When the user uploads images:
1. If the user explicitly asks for analysis, description, or information about the image, please analyze the image content.
2. Describe what you see in the image if asked.
3. You can use images as references when the user has coding or design-related questions.
4. For diagrams or wireframes, try to understand the content and structure shown.
5. For screenshots of code or errors, try to identify the issue or explain the code.
`;
        }

        const codebasePrefix = isEngineEnabled
          ? // No codebase prefix if engine is set, we will take of it there.
            []
          : ([
              {
                role: "user",
                content: createCodebasePrompt(codebaseInfo),
              },
              {
                role: "assistant",
                content: "OK, got it. I'm ready to help",
              },
            ] as const);

        // If engine is enabled, we will send the other apps codebase info to the engine
        // and process it with smart context.
        const otherCodebasePrefix =
          otherAppsCodebaseInfo && !isEngineEnabled
            ? ([
                {
                  role: "user",
                  content: createOtherAppsCodebasePrompt(otherAppsCodebaseInfo),
                },
                {
                  role: "assistant",
                  content: "OK.",
                },
              ] as const)
            : [];

        const limitedHistoryChatMessages = limitedMessageHistory.map((msg) => ({
          role: msg.role as "user" | "assistant" | "system",
          // Why remove thinking tags?
          // Thinking tags are generally not critical for the context
          // and eats up extra tokens.
          content:
            selectedChatMode === "ask"
              ? removeDyadTags(removeNonEssentialTags(msg.content))
              : removeNonEssentialTags(msg.content),
          providerOptions: {
            "dyad-engine": {
              sourceCommitHash: msg.sourceCommitHash,
              commitHash: msg.commitHash,
            },
          },
        }));

        let chatMessages: ModelMessage[] = [
          ...codebasePrefix,
          ...otherCodebasePrefix,
          ...limitedHistoryChatMessages,
        ];

        // Check if the last message should include attachments
        if (chatMessages.length >= 2) {
          const lastUserIndex = chatMessages.length - 2;
          const lastUserMessage = chatMessages[lastUserIndex];
          if (lastUserMessage.role === "user") {
            if (attachmentPaths.length > 0) {
              // Replace the last message with one that includes attachments
              chatMessages[lastUserIndex] = await prepareMessageWithAttachments(
                lastUserMessage,
                attachmentPaths,
                {
                  includeImageAttachments:
                    attachmentDeliveryConfig.includeImageParts,
                  inlineTextAttachments:
                    attachmentDeliveryConfig.inlineTextAttachments,
                  pdfFileParts:
                    await buildInlinePdfFileParts(storedAttachments),
                  appPath: telemetryAppPath,
                },
              );
            }
            // Save aiMessagesJson for modes that use handleLocalAgentStream
            // (which reads from DB and needs structured image content)

            if (willUseLocalAgentStream) {
              // Insert into DB (with size guard)
              const userAiMessagesJson = getAiMessagesJsonIfWithinLimit([
                chatMessages[lastUserIndex],
              ]);
              if (userAiMessagesJson) {
                await db
                  .update(messages)
                  .set({ aiMessagesJson: userAiMessagesJson })
                  .where(eq(messages.id, userMessageId));
              } else if (hasInlineMediaParts(chatMessages[lastUserIndex])) {
                // Without the structured message the model would only see
                // the plain-text prompt, silently missing the attachments.
                throw new DyadError(
                  INLINE_ATTACHMENTS_TOO_LARGE_MESSAGE,
                  DyadErrorKind.Validation,
                );
              }
            }
          }
        } else {
          logger.warn(
            "Unexpected number of chat messages:",
            chatMessages.length,
          );
        }

        if (isSummarizeIntent) {
          const previousChat = await db.query.chats.findFirst({
            where: eq(chats.id, parseInt(req.prompt.split("=")[1])),
            with: {
              messages: {
                columns: { role: true, content: true },
                orderBy: (messages, { asc }) => [
                  asc(messages.createdAt),
                  asc(messages.id),
                ],
              },
            },
          });
          chatMessages = [
            {
              role: "user",
              content:
                "Summarize the following chat: " +
                formatMessagesForSummary(previousChat?.messages ?? []),
            } satisfies ModelMessage,
          ];
        }
        const simpleStreamText = async ({
          chatMessages,
          modelClient,
          tools,
          systemPromptOverride = systemPrompt,
          dyadDisableFiles = false,
          files,
        }: {
          chatMessages: ModelMessage[];
          modelClient: ModelClient;
          files: CodebaseFile[];
          tools?: ToolSet;
          systemPromptOverride?: string;
          dyadDisableFiles?: boolean;
        }) => {
          if (isEngineEnabled) {
            logger.log(
              "sending AI request to engine with request id:",
              dyadRequestId,
            );
          } else {
            logger.log("sending AI request");
          }
          let versionedFiles: VersionedFiles | undefined;
          if (isDeepContextEnabled) {
            versionedFiles = await getVersionedFiles({
              files,
              chatMessages,
              appPath,
            });
          }
          const smartContextMode: SmartContextMode = isDeepContextEnabled
            ? "deep"
            : "balanced";
          const providerOptions = getProviderOptions({
            dyadAppId: updatedChat.app.id,
            dyadRequestId,
            dyadDisableFiles,
            smartContextMode,
            files,
            versionedFiles,
            mentionedAppsCodebases,
            builtinProviderId: modelClient.builtinProviderId,
            reasoningEffortProviderId: modelClient.reasoningEffortProviderId,
            modelSelection: selectedModel,
          });

          const streamResult = streamText({
            headers: getAiHeaders({
              builtinProviderId: modelClient.builtinProviderId,
              dyadRequestId,
            }),
            maxOutputTokens: await getMaxTokens(settings.selectedModel),
            temperature: await getTemperature(settings.selectedModel),
            maxRetries: 2,
            model: modelClient.model,
            stopWhen: [stepCountIs(20), hasToolCall("edit-code")],
            // Avoids the SDK's O(n^2) per-chunk JSON.stringify of the full
            // accumulated text (see fastTextOutput). We read fullStream parts
            // directly and never consume partialOutput.
            output: fastTextOutput(),
            providerOptions,
            system: systemPromptOverride,
            tools,
            messages: chatMessages.filter((m) => m.content),
            onFinish: async (response) => {
              const totalTokens = response.usage?.totalTokens;

              if (typeof totalTokens === "number") {
                // We use the highest total tokens used (we are *not* accumulating)
                // since we're trying to figure it out if we're near the context limit.
                maxTokensUsed = Math.max(maxTokensUsed ?? 0, totalTokens);

                // Persist the aggregated token usage on the placeholder assistant message
                await db
                  .update(messages)
                  .set({ maxTokensUsed: maxTokensUsed })
                  .where(eq(messages.id, placeholderAssistantMessage.id))
                  .catch((error) => {
                    logger.error(
                      "Failed to save total tokens for assistant message",
                      error,
                    );
                  });

                logger.log(
                  `Total tokens used (aggregated for message ${placeholderAssistantMessage.id}): ${maxTokensUsed}`,
                );
              } else {
                logger.log("Total tokens used: unknown");
              }
            },
            onError: (error: any) => {
              let errorMessage = (error as any)?.error?.message;
              const responseBody = error?.error?.responseBody;
              if (errorMessage && responseBody) {
                errorMessage += "\n\nDetails: " + responseBody;
              }
              const message = errorMessage || JSON.stringify(error);
              const requestIdPrefix = isEngineEnabled
                ? `[Request ID: ${dyadRequestId}] `
                : "";
              logger.error(
                `AI stream text error for request: ${requestIdPrefix} errorMessage=${errorMessage} error=`,
                error,
              );
              event.sender.send("chat:response:error", {
                chatId: req.chatId,
                invocationRef: req.invocationRef,
                streamId: req.streamId,
                error:
                  error?.error instanceof SubscriptionBillingError
                    ? error.error.serialize()
                    : `${AI_STREAMING_ERROR_MESSAGE_PREFIX}${requestIdPrefix}${message}`,
              } satisfies ChatStreamErrorPayload);
            },
            abortSignal: abortController.signal,
          });
          // Read .fullStream now (not lazily) so the SDK's `teeStream()`
          // runs synchronously, then cancel the orphaned tee branch
          // before any chunks are pumped. See `cancelOrphanedBaseStream`
          // for the underlying SDK behavior and why this is required.
          const fullStream = streamResult.fullStream;
          cancelOrphanedBaseStream(streamResult);
          // Not every caller consumes `usage`; when the user cancels the
          // stream it rejects with AbortError, so mark it handled here to
          // keep the rejection from surfacing as unhandled. Callers that
          // await it still observe the rejection.
          const usage = streamResult.usage;
          Promise.resolve(usage).catch(() => {});
          return {
            fullStream,
            usage,
          };
        };

        let lastDbSaveAt = 0;
        // Tracks what was last sent to the renderer so we can emit only the
        // tail diff. `cleanFullResponse` may retroactively rewrite earlier
        // bytes inside an in-progress dyad-tag's attribute values, so we
        // compute the longest common prefix on each send rather than
        // assuming pure appends.
        let lastSentContent = "";

        const processResponseChunkUpdate = async ({
          fullResponse,
        }: {
          fullResponse: string;
        }) => {
          // Store the current partial response
          setPartialResponseForStream(abortController, fullResponse);
          // Save to DB (in case user is switching chats during the stream)
          const now = Date.now();
          if (now - lastDbSaveAt >= 150) {
            await db
              .update(messages)
              .set({ content: fullResponse })
              .where(eq(messages.id, placeholderAssistantMessage.id));

            lastDbSaveAt = now;
          }

          const patch = computeStreamingPatch(fullResponse, lastSentContent);
          lastSentContent = fullResponse;
          if (!patch) {
            return fullResponse;
          }
          sendChatChunk(event.sender, {
            chatId: req.chatId,
            invocationRef: req.invocationRef,
            streamId: req.streamId,
            streamingMessageId: placeholderAssistantMessage.id,
            streamingPatch: patch,
          } satisfies ChatStreamChunkPayload);
          return fullResponse;
        };

        // Handle ask mode: use local-agent in read-only mode
        // This gives users access to code reading tools while in ask mode
        // Ask mode does not consume free agent quota
        if (isAskMode) {
          // Reconstruct system prompt for local-agent read-only mode
          let readOnlySystemPrompt = constructSystemPrompt({
            aiRules,
            chatMode: "local-agent",
            enableTurboEditsV2: false,
            themePrompt,
            readOnly: true,
            freeModelMode,
            codeExplorerAvailable,
            historyExplorerAvailable,
          });
          if (rootDatabasePromptState === "supabase-disconnected") {
            readOnlySystemPrompt +=
              "\n\n" + SUPABASE_DISCONNECTED_SYSTEM_PROMPT;
          } else if (rootDatabasePromptState === "neon-disconnected") {
            readOnlySystemPrompt += "\n\n" + NEON_DISCONNECTED_SYSTEM_PROMPT;
          }

          // Return value indicates success/failure for quota tracking.
          // Ask mode doesn't consume quota, but we still capture it for
          // consistent error handling.
          const streamSuccess = await handleLocalAgentStream(
            event,
            req,
            abortController,
            {
              placeholderMessageId: placeholderAssistantMessage.id,
              workspace: turnWorkspace,
              // Note: this is using the read-only system prompt rather than the
              // regular system prompt which gets overrides for special intents
              // like summarize chat, security review, etc.
              //
              // This is OK because those intents should always happen in a new chat
              // and new chats will default to non-ask modes.
              systemPrompt: readOnlySystemPrompt,
              dyadRequestId: dyadRequestId ?? "[no-request-id]",
              readOnly: true,
              messageOverride: isSummarizeIntent ? chatMessages : undefined,
              settingsOverride: settings,
              modelSelectionOverride: selectedModel,
              autoModelCandidates,
              externalModelAdmission,
              freeModelMode,
              referencedApps: referencedAppsForAgent,
              currentTurnHasOnDiskAttachment:
                hasScriptReadableAttachment(storedAttachments),
              supabaseProviderToolsAvailable:
                initialSupabaseProviderToolsAvailable,
              neonProviderToolsAvailable: initialNeonProviderToolsAvailable,
            },
          );
          if (!streamSuccess) {
            logger.warn(
              "Ask mode local agent stream did not complete successfully",
            );
          }
          finishedNaturally = streamSuccess;
          return;
        }

        // Handle plan mode: use local-agent with plan tools only
        // Plan mode is for requirements gathering and creating implementation plans
        if (isPlanMode) {
          // Reconstruct system prompt for plan mode
          let planModeSystemPrompt = constructSystemPrompt({
            aiRules,
            chatMode: "plan",
            enableTurboEditsV2: false,
            themePrompt,
            freeModelMode,
          });
          if (rootDatabasePromptState === "supabase-disconnected") {
            planModeSystemPrompt +=
              "\n\n" + SUPABASE_DISCONNECTED_SYSTEM_PROMPT;
          } else if (rootDatabasePromptState === "neon-disconnected") {
            planModeSystemPrompt += "\n\n" + NEON_DISCONNECTED_SYSTEM_PROMPT;
          }

          finishedNaturally = await handleLocalAgentStream(
            event,
            req,
            abortController,
            {
              placeholderMessageId: placeholderAssistantMessage.id,
              workspace: turnWorkspace,
              systemPrompt: planModeSystemPrompt,
              dyadRequestId: dyadRequestId ?? "[no-request-id]",
              planModeOnly: true,
              messageOverride: isSummarizeIntent ? chatMessages : undefined,
              settingsOverride: settings,
              modelSelectionOverride: selectedModel,
              autoModelCandidates,
              externalModelAdmission,
              freeModelMode,
              referencedApps: referencedAppsForAgent,
              currentTurnHasOnDiskAttachment:
                hasArchiveAttachment(storedAttachments),
              supabaseProviderToolsAvailable:
                initialSupabaseProviderToolsAvailable,
              neonProviderToolsAvailable: initialNeonProviderToolsAvailable,
            },
          );
          return;
        }

        // Build uses the same multi-step tool-calling loop as Agent, but with
        // a fail-closed app-building tool profile: no sub-agents, Engine tools,
        // logs, verification commands, sandbox scripts, or MCP servers.
        if (isBuildMode) {
          const readOnlyBuildTurn = isSecurityReviewIntent || isSummarizeIntent;
          finishedNaturally = await handleLocalAgentStream(
            event,
            req,
            abortController,
            {
              placeholderMessageId: placeholderAssistantMessage.id,
              workspace: turnWorkspace,
              systemPrompt,
              dyadRequestId: dyadRequestId ?? "[no-request-id]",
              readOnly: readOnlyBuildTurn,
              toolProfile: "build",
              messageOverride: isSummarizeIntent ? chatMessages : undefined,
              settingsOverride: settings,
              modelSelectionOverride: selectedModel,
              autoModelCandidates,
              externalModelAdmission,
              freeModelMode,
              referencedApps: referencedAppsForAgent,
              currentTurnHasOnDiskAttachment:
                hasScriptReadableAttachment(storedAttachments),
              supabaseProviderToolsAvailable:
                initialSupabaseProviderToolsAvailable,
              neonProviderToolsAvailable: initialNeonProviderToolsAvailable,
            },
          );
          return;
        }

        // Handle local-agent mode (Agent v2).
        // Referenced apps (from `@app:Name` mentions) are accessed by the
        // agent via tool calls with an `app_name` parameter — see
        // resolveTargetAppPath in the local agent tools. handleLocalAgentStream
        // injects a `<system-reminder>` into the user's latest message telling
        // the agent which `app_name` values are valid.
        if (isLocalAgentMode) {
          const streamSuccess = await handleLocalAgentStream(
            event,
            req,
            abortController,
            {
              placeholderMessageId: placeholderAssistantMessage.id,
              workspace: turnWorkspace,
              systemPrompt,
              dyadRequestId: dyadRequestId ?? "[no-request-id]",
              messageOverride: isSummarizeIntent ? chatMessages : undefined,
              settingsOverride: settings,
              modelSelectionOverride: selectedModel,
              autoModelCandidates,
              externalModelAdmission,
              freeModelMode,
              preCommitHookAvailable,
              refreshImplementerContext,
              implementerFallbackSystemPrompt,
              claudeCodeHarness,
              supabaseProviderToolsAvailable:
                initialSupabaseProviderToolsAvailable,
              neonProviderToolsAvailable: initialNeonProviderToolsAvailable,
              referencedApps: referencedAppsForAgent,
              currentTurnHasOnDiskAttachment:
                hasScriptReadableAttachment(storedAttachments),
            },
          );
          if (streamSuccess) {
            reservedFreeAgentQuotaMessageId = null;
          }

          finishedNaturally = streamSuccess;
          return;
        }

        let modelRefused = false;

        // When calling streamText, the messages need to be properly formatted for mixed content
        const fullStream = modelRefused
          ? createEmptyTextStream()
          : (
              await simpleStreamText({
                chatMessages,
                modelClient,
                files: files,
              })
            ).fullStream;

        // Process the stream as before
        try {
          const result = await processStreamChunks({
            fullStream,
            fullResponse,
            abortController,
            chatId: req.chatId,
            processResponseChunkUpdate,
          });
          fullResponse = result.fullResponse;
          if (result.modelRefused) {
            modelRefused = true;
          }

          if (!modelRefused && isTurboEditsV2Enabled(settings)) {
            let issues = await dryRunSearchReplace({
              fullResponse,
              appPath: turnAppPath,
              repairRepositoryPath: turnWorkspace.repairRepositoryPath,
            });
            sendTelemetryEvent("search_replace:fix", {
              attemptNumber: 0,
              success: issues.length === 0,
              issueCount: issues.length,
              errors: issues.map((i) => ({
                filePath: i.filePath,
                error: i.error,
              })),
            });

            let searchReplaceFixAttempts = 0;
            const originalFullResponse = fullResponse;
            const previousAttempts: ModelMessage[] = [];
            while (
              issues.length > 0 &&
              searchReplaceFixAttempts < 2 &&
              !abortController.signal.aborted
            ) {
              logger.warn(
                `Detected search-replace issues (attempt #${searchReplaceFixAttempts + 1}): ${issues.map((i) => i.error).join(", ")}`,
              );
              const formattedSearchReplaceIssues = issues
                .map(({ filePath, error }) => {
                  return `File path: ${filePath}\nError: ${error}`;
                })
                .join("\n\n");

              fullResponse += `<dyad-output type="warning" message="Could not apply Turbo Edits properly for some of the files; re-generating code...">${formattedSearchReplaceIssues}</dyad-output>`;
              await processResponseChunkUpdate({
                fullResponse,
              });

              logger.info(
                `Attempting to fix search-replace issues, attempt #${searchReplaceFixAttempts + 1}`,
              );

              const fixSearchReplacePrompt =
                searchReplaceFixAttempts === 0
                  ? `There was an issue with the following \`dyad-search-replace\` tags. Make sure you use \`dyad-read\` to read the latest version of the file and then trying to do search & replace again.`
                  : `There was an issue with the following \`dyad-search-replace\` tags. Please fix the errors by generating the code changes using \`dyad-write\` tags instead.`;
              searchReplaceFixAttempts++;
              const userPrompt = {
                role: "user",
                content: `${fixSearchReplacePrompt}\n\n${formattedSearchReplaceIssues}`,
              } as const;

              const { fullStream: fixSearchReplaceStream } =
                await simpleStreamText({
                  // Build messages: reuse chat history and original full response, then ask to fix search-replace issues.
                  chatMessages: [
                    ...chatMessages,
                    { role: "assistant", content: originalFullResponse },
                    ...previousAttempts,
                    userPrompt,
                  ],
                  modelClient,
                  files: files,
                });
              previousAttempts.push(userPrompt);
              const result = await processStreamChunks({
                fullStream: fixSearchReplaceStream,
                fullResponse,
                abortController,
                chatId: req.chatId,
                processResponseChunkUpdate,
              });
              fullResponse = result.fullResponse;
              if (result.modelRefused) {
                modelRefused = true;
                break;
              }
              previousAttempts.push({
                role: "assistant",
                content: removeNonEssentialTags(result.incrementalResponse),
              });

              // Re-check for issues after the fix attempt
              issues = await dryRunSearchReplace({
                fullResponse: result.incrementalResponse,
                appPath: turnAppPath,
                repairRepositoryPath: turnWorkspace.repairRepositoryPath,
              });

              sendTelemetryEvent("search_replace:fix", {
                attemptNumber: searchReplaceFixAttempts,
                success: issues.length === 0,
                issueCount: issues.length,
                errors: issues.map((i) => ({
                  filePath: i.filePath,
                  error: i.error,
                })),
              });
            }
          }

          if (
            !modelRefused &&
            !abortController.signal.aborted &&
            hasUnclosedDyadWrite(fullResponse)
          ) {
            let continuationAttempts = 0;
            while (
              hasUnclosedDyadWrite(fullResponse) &&
              continuationAttempts < 2 &&
              !abortController.signal.aborted
            ) {
              logger.warn(
                `Received unclosed dyad-write tag, attempting to continue, attempt #${continuationAttempts + 1}`,
              );
              continuationAttempts++;

              const { fullStream: contStream } = await simpleStreamText({
                // Build messages: replay history, then ask the model to continue from the partial response.
                chatMessages: [
                  ...chatMessages,
                  {
                    role: "assistant",
                    content: fullResponse,
                  },
                  {
                    role: "user",
                    content:
                      "Your previous response did not finish completely. Continue exactly where you left off without any preamble.",
                  },
                ],
                modelClient,
                files: files,
              });
              const result = await processStreamChunks({
                fullStream: contStream,
                fullResponse,
                abortController,
                chatId: req.chatId,
                processResponseChunkUpdate,
                includeReasoning: false,
              });
              fullResponse = result.fullResponse;
              if (result.modelRefused) {
                modelRefused = true;
                break;
              }
            }
          }
        } catch (streamError) {
          // Check if this was an abort error
          if (abortController.signal.aborted) {
            const chatId = req.chatId;
            const partialResponse =
              takePartialResponseForStream(abortController);
            try {
              // Update the placeholder assistant message with the partial content and cancellation note
              await db
                .update(messages)
                .set({
                  content: appendCancelledResponseNotice(partialResponse),
                })
                .where(eq(messages.id, placeholderAssistantMessage.id));

              logger.log(
                `Updated cancelled response for placeholder message ${placeholderAssistantMessage.id} in chat ${chatId}`,
              );
            } catch (error) {
              logger.error(
                `Error saving partial response for chat ${chatId}:`,
                error,
              );
            }
            return req.chatId;
          }
          throw streamError;
        }
      }

      // If the stream was aborted but didn't throw (e.g. stream ended gracefully),
      // save the cancellation notice to the placeholder message.
      if (abortController.signal.aborted) {
        const partialResponse = takePartialResponseForStream(abortController);
        try {
          await db
            .update(messages)
            .set({
              content: appendCancelledResponseNotice(partialResponse),
            })
            .where(eq(messages.id, placeholderAssistantMessage.id));
          // Settled (cancelled): index this turn's messages for chat search
          scheduleChatSearchIndexing();
        } catch (error) {
          logger.error(
            `Error saving cancelled response for chat ${req.chatId}:`,
            error,
          );
        }
      }

      // PROTOCOL-GROUNDED REGION: handler terminal emission, outer catch,
      // guarded transport end, and completion resolution. Keep in sync with
      // src/chat_stream/host_transition.ts.
      // Only save the response and process it if we weren't aborted
      if (!abortController.signal.aborted && fullResponse) {
        // Scrape from: <dyad-chat-summary>Renaming profile file</dyad-chat-title>
        const chatTitle = fullResponse.match(
          /<dyad-chat-summary>(.*?)<\/dyad-chat-summary>/,
        );
        if (chatTitle) {
          await db
            .update(chats)
            .set({ title: chatTitle[1] })
            .where(and(eq(chats.id, req.chatId), isNull(chats.title)));
        }
        const chatSummary = chatTitle?.[1];

        // Update the placeholder assistant message with the full response
        await db
          .update(messages)
          .set({ content: fullResponse })
          .where(eq(messages.id, placeholderAssistantMessage.id));
        // Settled: index this turn's messages for chat search
        scheduleChatSearchIndexing();
        const latestSettings = readSettings();
        // A conflict repair applies its resolution even with auto-approve
        // off: its proposal could never be approved while the merge is in
        // progress (`refuseWhileMerging`), so the merge would stay paused.
        // Integration still validates the result before it lands.
        const isRepairTurn =
          observer?.intent.owner?.kind === "workspace-integration";
        const shouldAutoApply =
          (latestSettings.autoApproveChanges || isRepairTurn) &&
          selectedChatMode !== "ask";
        const hasDestructiveSql =
          shouldAutoApply &&
          getDyadExecuteSqlTags(fullResponse).some((query) =>
            doesSqlDeleteData(query.content),
          );
        if (shouldAutoApply && !hasDestructiveSql) {
          const status = await processFullResponseActions(
            fullResponse,
            req.chatId,
            {
              chatSummary,
              messageId: placeholderAssistantMessage.id,
              signal: abortController.signal,
              // The edits were written against this workspace's code.
              workspaceAppPath:
                turnWorkspace.kind === "isolated"
                  ? turnWorkspace.appPath
                  : undefined,
              workspaceCoordinationKey: turnWorkspace.coordinationKey,
              // A conflict above a nested app folder is still the repair's.
              repairRepositoryPath: turnWorkspace.repairRepositoryPath,
            }, // Use placeholder ID
          );

          const chat = await db.query.chats.findFirst({
            where: eq(chats.id, req.chatId),
            with: {
              messages: {
                columns: rendererMessageColumns,
                orderBy: (messages, { asc }) => [
                  asc(messages.createdAt),
                  asc(messages.id),
                ],
              },
            },
          });

          sendChatChunk(event.sender, {
            chatId: req.chatId,
            invocationRef: req.invocationRef,
            streamId: req.streamId,
            messages: toRendererMessages(chat!.messages),
          } satisfies ChatStreamChunkPayload);

          if (status.error) {
            safeSend(event.sender, "chat:response:error", {
              chatId: req.chatId,
              invocationRef: req.invocationRef,
              streamId: req.streamId,
              error: `Sorry, there was an error applying the AI's changes: ${status.error}`,
              warningMessages: status.warningMessages,
            } satisfies ChatStreamErrorPayload);
          }

          // Signal that the stream has completed
          const terminalResponse = {
            chatId: req.chatId,
            invocationRef: req.invocationRef,
            streamId: req.streamId,
            updatedFiles: status.updatedFiles ?? false,
            extraFiles: status.extraFiles,
            extraFilesError: status.extraFilesError,
            warningMessages: status.warningMessages,
            chatSummary,
          } satisfies ChatStreamEndPayload;
          safeSend(event.sender, "chat:response:end", terminalResponse);
        } else {
          const terminalResponse = {
            chatId: req.chatId,
            invocationRef: req.invocationRef,
            streamId: req.streamId,
            updatedFiles: false,
            chatSummary,
          } satisfies ChatStreamEndPayload;
          safeSend(event.sender, "chat:response:end", terminalResponse);
        }
      }

      // Return the chat ID for backwards compatibility
      finishedNaturally = true;
      return req.chatId;
    } catch (error) {
      logger.error("Error calling LLM:", error);
      reportFsFailure("chat_stream", error, { appPath: telemetryAppPath });
      const errorMessage = isDyadError(error) ? error.message : String(error);
      const rendererError =
        error instanceof SubscriptionBillingError
          ? error.serialize()
          : `Sorry, there was an error processing your request: ${errorMessage}`;
      safeSend(event.sender, "chat:response:error", {
        chatId: req.chatId,
        invocationRef: req.invocationRef,
        streamId: req.streamId,
        error: rendererError,
      } satisfies ChatStreamErrorPayload);

      return "error";
    } finally {
      if (freeAgentQuotaReservationId !== null) {
        try {
          await releaseFreeAgentQuotaSlot(freeAgentQuotaReservationId);
        } catch (error) {
          logger.error("Failed to release pending Basic Agent quota", error);
        }
      }
      if (reservedFreeAgentQuotaMessageId !== null) {
        try {
          await unmarkMessageAsUsingFreeAgentQuota(
            reservedFreeAgentQuotaMessageId,
          );
        } catch (error) {
          logger.error("Failed to refund reserved Basic Agent quota", error);
        }
      }
      if (turnWorkspace) {
        // Releases the workspace and, for a finished isolated turn, requests
        // integration (or completes a conflict resolution) before the chat
        // can start its next turn.
        turnWorkspace.outcome.completed = finishedNaturally;
        try {
          await turnWorkspace.settle();
        } catch (error) {
          logger.error("Failed to settle the turn workspace", error);
        }
      }
      if (mutatedPersistedChat) {
        queryInvalidationBus.publish(
          [{ family: "chats" }, { family: "chat", chatId: req.chatId }],
          {
            originEndpoint: event.sender,
            // Every terminal path refreshes the origin's list; detail must
            // still be invalidated on errors/cancellation.
            originHandledScopes: [{ family: "chats" }],
          },
        );
      }
      releaseChatProducerInterest(event.sender, req.chatId);
      // Clean up the abort controller
      if (trackedStream) {
        removeTrackedValue(activeStreams, req.chatId, trackedStream);
        removeTrackedValue(admittedStreams, req.chatId, trackedStream);
      }
      admissionPendingStreams.delete(abortController);
      partialResponses.delete(abortController);

      // Notify renderer that stream has ended. When the stream was cancelled,
      // `cancelTrackedStreams` is the sole sender of the end events (it emits
      // both `chat:response:end` with `wasCancelled` and `chat:stream:end`
      // as soon as it aborts this stream). Sending `chat:stream:end` here too
      // would deliver a duplicate end event to the renderer, so skip it on the
      // aborted path.
      if (!abortController.signal.aborted) {
        safeSend(event.sender, "chat:stream:end", {
          chatId: req.chatId,
        } satisfies ChatStreamTransportEndPayload);
      }
      if (!replayedAcceptedFollowUp) {
        if (finishedNaturally) {
          userInputRegistry.streamFinished(req.chatId);
        } else if (!activeStreams.has(req.chatId)) {
          // Errors and cancellation sweep pending user inputs; only successful
          // natural completion can arm a follow-up dispatch.
          // A memory-owned follow-up stays due on dispatch failure. Sweeping
          // it here would prevent renderer focus/remount from retrying it.
          userInputRegistry.sweepChat(req.chatId, req.userInputRequestId);
        }
      }

      // Signal any awaiting `cancelStream` call that all writes have settled,
      // then drop the (now-resolved) completion promise for this chat. Resolve
      // before deleting so a reader that consults the map after the abort still
      // observes a settled promise rather than a missing entry.
      resolveCompletion();
      removeTrackedValue(streamCompletions, req.chatId, completion);
    }
  };
  internalChatStreamHandler = chatStreamHandler;

  // Handler to cancel an ongoing stream
  createTypedHandler(chatContracts.cancelStream, async (event, chatId) => {
    const cancelled = await cancelTrackedStreams(
      [chatId],
      event.sender,
      "chat-stop",
    );
    if (!cancelled) {
      logger.warn(`No active stream found for chat ${chatId}`);
    }

    return true;
  });
}

export function formatMessagesForSummary(
  messages: { role: string; content: string | undefined }[],
) {
  if (messages.length <= 8) {
    // If we have 8 or fewer messages, include all of them
    return messages
      .map((m) => `<message role="${m.role}">${m.content}</message>`)
      .join("\n");
  }

  // Take first 2 messages and last 6 messages
  const firstMessages = messages.slice(0, 2);
  const lastMessages = messages.slice(-6);

  // Combine them with an indicator of skipped messages
  const combinedMessages = [
    ...firstMessages,
    {
      role: "system",
      content: `[... ${messages.length - 8} messages omitted ...]`,
    },
    ...lastMessages,
  ];

  return combinedMessages
    .map((m) => `<message role="${m.role}">${m.content}</message>`)
    .join("\n");
}

// Helper function to replace text attachment placeholders with full content
async function replaceTextAttachmentWithContent(
  text: string,
  filePath: string,
  fileName: string,
  appPath: string | undefined,
): Promise<string> {
  try {
    if (await isTextFile(filePath)) {
      // Read the full content
      const fullContent = await readFile(filePath, "utf-8");

      // Replace the placeholder tag with the full content.
      // The path attribute in the tag is XML-escaped (via escapeXmlAttr), so we
      // must also XML-escape the path before regex-escaping to ensure a match.
      const xmlEscapedPath = escapeXmlAttr(filePath);
      const escapedPath = xmlEscapedPath.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      const tagPattern = new RegExp(
        `<dyad-text-attachment filename="[^"]*" type="[^"]*" path="${escapedPath}">\\s*<\\/dyad-text-attachment>`,
        "g",
      );

      const replacedText = text.replace(
        tagPattern,
        `Full content of ${fileName}:\n\`\`\`\n${fullContent}\n\`\`\``,
      );

      logger.log(
        `Replaced text attachment content for: ${fileName} - length before: ${text.length} - length after: ${replacedText.length}`,
      );
      return replacedText;
    }
    return text;
  } catch (error) {
    logger.error(`Error processing text file: ${error}`);
    reportFsFailure("chat_stream", error, { appPath });
    return text;
  }
}

// Helper function to convert traditional message to one with proper image attachments
async function prepareMessageWithAttachments(
  message: ModelMessage,
  attachmentPaths: string[],
  {
    includeImageAttachments = true,
    inlineTextAttachments = true,
    pdfFileParts = [],
    appPath,
  }: {
    includeImageAttachments?: boolean;
    inlineTextAttachments?: boolean;
    pdfFileParts?: FilePart[];
    appPath?: string;
  } = {},
): Promise<ModelMessage> {
  let textContent = message.content;
  // Get the original text content
  if (typeof textContent !== "string") {
    logger.warn(
      "Message content is not a string - shouldn't happen but using message as-is",
    );
    return message;
  }

  if (inlineTextAttachments) {
    // Process text file attachments - replace placeholder tags with full content
    for (const filePath of attachmentPaths) {
      const fileName = path.basename(filePath);
      textContent = await replaceTextAttachmentWithContent(
        textContent,
        filePath,
        fileName,
        appPath,
      );
    }
  }

  // For user messages with attachments, create a content array
  const contentParts: (TextPart | ImagePart | FilePart)[] = [];

  // Add the text part first with possibly modified content
  contentParts.push({
    type: "text",
    text: textContent,
  });

  if (includeImageAttachments) {
    // Add image parts for any image attachments
    for (const filePath of attachmentPaths) {
      const mimeType = getInlineImageMimeType(filePath);
      if (mimeType) {
        try {
          // Read the file as a buffer and convert to base64 string
          // Using base64 strings instead of raw Buffers ensures proper JSON serialization
          // for storage in aiMessagesJson (raw Buffers serialize inefficiently and exceed size limits)
          const imageBuffer = await readFile(filePath);
          const base64Data = imageBuffer.toString("base64");

          // Add the image to the content parts with base64 data and mediaType
          contentParts.push({
            type: "image",
            image: base64Data,
            mediaType: mimeType,
          });

          logger.log(`Added image attachment: ${filePath}`);
        } catch (error) {
          logger.error(`Error reading image file: ${error}`);
          reportFsFailure("chat_stream", error, { appPath });
        }
      }
    }
  }

  contentParts.push(...pdfFileParts);

  // Return the message with the content array
  return {
    role: "user",
    content: contentParts,
  };
}

function removeNonEssentialTags(text: string): string {
  return removeProblemReportTags(removeThinkingTags(text));
}

function removeThinkingTags(text: string): string {
  const thinkRegex = /<think>([\s\S]*?)<\/think>/g;
  return text.replace(thinkRegex, "").trim();
}

export function removeProblemReportTags(text: string): string {
  const problemReportRegex =
    /<dyad-problem-report[^>]*>[\s\S]*?<\/dyad-problem-report>/g;
  return text.replace(problemReportRegex, "").trim();
}

export function removeDyadTags(text: string): string {
  const dyadRegex = /<dyad-[^>]*>[\s\S]*?<\/dyad-[^>]*>/g;
  return text.replace(dyadRegex, "").trim();
}

export function hasUnclosedDyadWrite(text: string): boolean {
  // Find the last opening dyad-write tag
  const openRegex = /<dyad-write[^>]*>/g;
  let lastOpenIndex = -1;
  let match;

  while ((match = openRegex.exec(text)) !== null) {
    lastOpenIndex = match.index;
  }

  // If no opening tag found, there's nothing unclosed
  if (lastOpenIndex === -1) {
    return false;
  }

  // Look for a closing tag after the last opening tag
  const textAfterLastOpen = text.substring(lastOpenIndex);
  const hasClosingTag = /<\/dyad-write>/.test(textAfterLastOpen);

  return !hasClosingTag;
}

function escapeDyadTags(text: string): string {
  // Escape dyad tags in reasoning content
  // We are replacing the opening tag with a look-alike character
  // to avoid issues where thinking content includes dyad tags
  // and are mishandled by:
  // 1. FE markdown parser
  // 2. Main process response processor
  return text.replace(/<dyad/g, "＜dyad").replace(/<\/dyad/g, "＜/dyad");
}

const CODEBASE_PROMPT_PREFIX = "This is my codebase.";
function createCodebasePrompt(codebaseInfo: string): string {
  return `${CODEBASE_PROMPT_PREFIX} ${codebaseInfo}`;
}

function createOtherAppsCodebasePrompt(otherAppsCodebaseInfo: string): string {
  return `
# Referenced Apps

These are the other apps that I've mentioned in my prompt. These other apps' codebases are READ-ONLY.

${otherAppsCodebaseInfo}
`;
}
