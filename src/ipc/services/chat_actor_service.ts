import { randomUUID } from "node:crypto";
import { WORKSPACE_REPAIR_INTENT_PREFIX } from "@/shared/workspace_repair_turn";
import { remoteMachineHost } from "@/ipc/services/distributed_machine_actor_host";
import { deleteChatJournals } from "./chat_journal_cleanup";
import { computeChatTurnPayloadHash } from "@/ipc/utils/chat_turn_intent_hash";
import { chatStreamDefinition } from "@/chat_stream/definition";
import {
  awaitWorkspaceRepairIntent,
  getIntentAcceptance,
} from "@/chat_stream/persistence";
import { canCancelChatStreamPhase } from "@/chat_stream/transition";
import {
  chatStreamKey,
  type ChatStreamWireEvent,
  type SerializableChatTurnIntent,
} from "@/chat_stream/transport";
import type { ChatStreamHostState } from "@/chat_stream/host_state";
import type { ChatStreamHostIgnoreReason } from "@/chat_stream/host_transition";
import {
  assertChatActorAdmissionOpen,
  beginChatActorDeletion,
  beginChatActorMutation,
} from "./chat_actor_deletion_fence";
import { beginAppChatMutation } from "./app_chat_creation_fence";
import { userInputRegistry } from "@/user_input/main";
import { db } from "@/db";
import { chats } from "@/db/schema";
import { eq } from "drizzle-orm";
import { DyadError, DyadErrorKind } from "@/errors/dyad_error";
import type { CancellationCause } from "@/shared/cancellation_reason";
import { beginChatCancellationCause } from "./chat_cancellation_cause";
import {
  PLAN_HANDOFF_MACHINE_ID,
  planHandoffKey,
} from "@/plan_handoff/transport";
import { entityDisposalBus } from "@/window_infrastructure/main/entity_disposal_bus";
import {
  blockSubagentAdmissionsForChat,
  settleSubagentsForChatDeletion,
} from "@/pro/main/ipc/handlers/local_agent/subagents/subagent_manager";

export async function settleChatActorsForDeletion(
  chatId: number,
  cancellationCause: CancellationCause = "chat-deleted",
): Promise<void> {
  await remoteMachineHost.entityDeleted(
    PLAN_HANDOFF_MACHINE_ID,
    planHandoffKey(chatId),
  );
  await waitForChatActorIdle(chatId, {
    cancelActive: true,
    cancellationCause,
  });
  await remoteMachineHost.entityDeleted(
    chatStreamDefinition.id,
    chatStreamKey(chatId),
  );
}

export async function deleteOwnedChatAfterSettlingActors(
  chatId: number,
): Promise<void> {
  const userInputSettlement = userInputRegistry.settleChat(chatId);
  const releaseAdmission = beginChatActorDeletion(chatId);
  const releaseSubagentAdmission = blockSubagentAdmissionsForChat(chatId);
  let releaseSubagents: (() => void) | undefined;
  try {
    await userInputSettlement;
    releaseSubagents = await settleSubagentsForChatDeletion(chatId);
    await settleChatActorsForDeletion(chatId);
    await deleteChatJournals(chatId);
    // The chat's isolated workspace goes with it, removed only once the
    // chat's row is deleted. Only a fully merged branch is deleted, so
    // unmerged commits stay reachable in the repository.
    const { chatWorkspaceService } = await import("./chat_workspace_service");
    const removeWorkspace = chatWorkspaceService.prepareChatDeletion(chatId);
    await db.delete(chats).where(eq(chats.id, chatId));
    entityDisposalBus.publish({ kind: "chat", id: chatId });
    await removeWorkspace();
  } finally {
    releaseSubagents?.();
    releaseSubagentAdmission();
    releaseAdmission();
  }
}

export async function waitForChatActorIdle(
  chatId: number,
  options: {
    cancelActive?: boolean;
    signal?: AbortSignal;
    /** Why the active turn is cancelled; defaults to the user's Stop. */
    cancellationCause?: CancellationCause;
  } = {},
): Promise<boolean> {
  options.signal?.throwIfAborted();
  const actor = remoteMachineHost.peek<
    ChatStreamHostState,
    ChatStreamWireEvent,
    ChatStreamHostIgnoreReason
  >(chatStreamDefinition.id, chatStreamKey(chatId));
  if (!actor) return false;
  const current = actor.getSnapshot();
  const didRequestCancellation = Boolean(
    options.cancelActive &&
    current.active &&
    (current.phase === "admitting" || current.phase === "streaming"),
  );
  // The actor's cancel-active command aborts the stream asynchronously and its
  // wire events carry no cause, so scope it until the actor settles.
  const releaseCause =
    didRequestCancellation && options.cancellationCause
      ? beginChatCancellationCause(chatId, options.cancellationCause)
      : undefined;
  try {
    if (didRequestCancellation && current.active) {
      actor.send({
        type: "CANCEL",
        invocationRef: current.active.invocationRef,
      });
    }
    await new Promise<void>((resolve, reject) => {
      let settled = false;
      let unsubscribe: () => void = () => undefined;
      const finish = () => {
        if (settled) return;
        settled = true;
        unsubscribe();
        options.signal?.removeEventListener("abort", abort);
        resolve();
      };
      const abort = () => {
        if (settled) return;
        settled = true;
        unsubscribe();
        options.signal?.removeEventListener("abort", abort);
        reject(options.signal?.reason);
      };
      const inspect = () => {
        const phase = actor.getSnapshot().phase;
        if (phase !== "idle" && phase !== "errored") return;
        finish();
      };
      unsubscribe = actor.subscribe(inspect);
      options.signal?.addEventListener("abort", abort, { once: true });
      if (options.signal?.aborted) {
        abort();
        return;
      }
      inspect();
    });
  } finally {
    releaseCause?.();
  }
  return didRequestCancellation;
}

export function observeChatSubmissionStopPolicy(chatId: number): number {
  assertChatActorAdmissionOpen(chatId);
  const chat = db
    .select({ id: chats.id })
    .from(chats)
    .where(eq(chats.id, chatId))
    .get();
  if (!chat) {
    throw new DyadError(`Chat ${chatId} not found`, DyadErrorKind.NotFound);
  }
  return remoteMachineHost
    .localRef(chatStreamDefinition, chatStreamKey(chatId))
    .getSnapshot().stopPolicyVersion;
}

export async function waitForAppChatActorsIdle(
  appId: number,
  options: Parameters<typeof waitForChatActorIdle>[1] = {},
): Promise<boolean> {
  options.signal?.throwIfAborted();
  const appChats = await db.query.chats.findMany({
    columns: { id: true },
    where: eq(chats.appId, appId),
  });
  const cancellationResults = await Promise.all(
    appChats.map(({ id }) => waitForChatActorIdle(id, options)),
  );
  return cancellationResults.some(Boolean);
}

/** Read-only active actor probe used while app/chat admission is fenced. */
export async function hasActiveAppChatActors(appId: number): Promise<boolean> {
  const appChats = await db.query.chats.findMany({
    columns: { id: true },
    where: eq(chats.appId, appId),
  });
  return appChats.some(({ id }) => {
    const actor = remoteMachineHost.peek<
      ChatStreamHostState,
      ChatStreamWireEvent,
      ChatStreamHostIgnoreReason
    >(chatStreamDefinition.id, chatStreamKey(id));
    const phase = actor?.getSnapshot().phase;
    return phase !== undefined && canCancelChatStreamPhase(phase);
  });
}

export async function beginAppChatActorMutation(
  appId: number,
): Promise<() => void> {
  const releaseChatCreation = beginAppChatMutation(appId);
  const releaseActorAdmissions: Array<() => void> = [];
  try {
    const appChats = await db.query.chats.findMany({
      columns: { id: true },
      where: eq(chats.appId, appId),
    });
    releaseActorAdmissions.push(
      ...appChats.map(({ id }) => beginChatActorMutation(id)),
    );
  } catch (error) {
    releaseChatCreation();
    throw error;
  }

  let released = false;
  return () => {
    if (released) return;
    released = true;
    for (const release of releaseActorAdmissions.reverse()) {
      release();
    }
    releaseChatCreation();
  };
}

export async function dispatchChatIntentAndWait(
  intent: SerializableChatTurnIntent,
  signal?: AbortSignal,
  waitFor: "acceptance" | "completion" = "acceptance",
): Promise<"accepted" | "rejected"> {
  signal?.throwIfAborted();
  // Main-owned follow-ups and plan turns bypass remote authorization, so they
  // must honor the same destructive-operation admission fence before reusing
  // a retained local actor.
  assertChatActorAdmissionOpen(intent.chatId);
  const actor = remoteMachineHost.localRef(
    chatStreamDefinition,
    chatStreamKey(intent.chatId),
  );
  return new Promise<"accepted" | "rejected">((resolve, reject) => {
    const finish = (result: "accepted" | "rejected") => {
      unsubscribe();
      signal?.removeEventListener("abort", abort);
      resolve(result);
    };
    const abort = () => {
      unsubscribe();
      reject(signal?.reason);
    };
    const inspect = () => {
      const snapshot = actor.getSnapshot();
      const acceptance =
        snapshot.lastAcceptance?.intentId === intent.intentId
          ? snapshot.lastAcceptance.acceptance
          : undefined;
      const completed = snapshot.lastCompletion?.intentId === intent.intentId;
      if (waitFor === "completion" && completed) {
        finish(
          snapshot.lastCompletion?.outcome === "completed"
            ? "accepted"
            : "rejected",
        );
        return;
      }
      const stored = getIntentAcceptance(intent.intentId);
      if (
        waitFor === "acceptance" &&
        (acceptance === "message-accepted" ||
          acceptance === "replayed" ||
          stored === "message-accepted")
      ) {
        finish("accepted");
      } else if (
        acceptance === "rejected" ||
        stored === "rejected" ||
        completed
      ) {
        finish("rejected");
      }
    };
    const unsubscribe = actor.subscribe(inspect);
    signal?.addEventListener("abort", abort, { once: true });
    try {
      inspect();
      actor.send({
        type: "SUBMIT",
        intent,
        observedStopPolicyVersion: actor.getSnapshot().stopPolicyVersion,
      });
    } catch (error) {
      unsubscribe();
      signal?.removeEventListener("abort", abort);
      reject(error);
    }
  });
}

export async function dispatchPlanImplementationTurn(input: {
  handoffId: string;
  targetChatId: number;
  appId: number;
  planSlug: string;
  originWindowSessionId?: string;
  signal: AbortSignal;
}): Promise<void> {
  const intentId = `${input.handoffId}:implementation`;
  const withoutHash = {
    schemaVersion: 1 as const,
    intentId,
    chatId: input.targetChatId,
    appId: input.appId,
    invocationRef: {
      kind: "chat-stream" as const,
      entityKey: input.targetChatId,
      operationId: `${input.handoffId}:stream`,
    },
    prompt: `/implement-plan=${input.planSlug}`,
    selectedComponents: [],
    requestedChatMode: "local-agent" as const,
    owner: {
      kind: "plan-handoff" as const,
      handoffId: input.handoffId,
    },
    originWindowSessionId: input.originWindowSessionId,
  };
  const intent: SerializableChatTurnIntent = {
    ...withoutHash,
    payloadHash: computeChatTurnPayloadHash(withoutHash),
  };
  const result = await dispatchChatIntentAndWait(intent, input.signal);
  if (result === "rejected") {
    throw new Error("Implementation turn was rejected");
  }
  if (getIntentAcceptance(intentId) !== "message-accepted") {
    throw new Error("Implementation turn acceptance was not committed");
  }
}

/**
 * Resumes a chat so its agent can resolve conflicts left by combining the
 * chat's isolated workspace with the target branch. Resolves once the turn is
 * finished or rejected, including cancellation before the workspace is acquired.
 */
export async function dispatchWorkspaceRepairTurn(input: {
  workspaceId: number;
  chatId: number;
  appId: number;
  prompt: string;
  requestedChatMode: "build" | "local-agent";
  signal?: AbortSignal;
}): Promise<void> {
  const operationId = randomUUID();
  const withoutHash = {
    schemaVersion: 1 as const,
    intentId: `${WORKSPACE_REPAIR_INTENT_PREFIX}${input.workspaceId}:${operationId}`,
    chatId: input.chatId,
    appId: input.appId,
    invocationRef: {
      kind: "chat-stream" as const,
      entityKey: input.chatId,
      operationId,
    },
    prompt: input.prompt,
    selectedComponents: [],
    requestedChatMode: input.requestedChatMode,
    owner: {
      kind: "workspace-integration" as const,
      workspaceId: input.workspaceId,
    },
  };
  // Only while Dyad waits for it: once the repair is released (the signal
  // aborts), a turn still queued behind a paused queue can be removed.
  const release = awaitWorkspaceRepairIntent(withoutHash.intentId);
  try {
    await dispatchChatIntentAndWait(
      {
        ...withoutHash,
        payloadHash: computeChatTurnPayloadHash(withoutHash),
      },
      input.signal,
      "completion",
    );
  } finally {
    release();
  }
}

export async function dispatchUserInputFollowUp(input: {
  requestId: string;
  chatId: number;
  prompt: string;
}): Promise<"accepted" | "rejected"> {
  const withoutHash = {
    schemaVersion: 1 as const,
    intentId: input.requestId,
    chatId: input.chatId,
    invocationRef: {
      kind: "chat-stream" as const,
      entityKey: input.chatId,
      operationId: `${input.requestId}:follow-up`,
    },
    prompt: input.prompt,
    selectedComponents: [],
    requestedChatMode: "local-agent" as const,
    userInputRequestId: input.requestId,
    owner: {
      kind: "user-input-follow-up" as const,
      requestId: input.requestId,
    },
  };
  return dispatchChatIntentAndWait({
    ...withoutHash,
    payloadHash: computeChatTurnPayloadHash(withoutHash),
  });
}
