import React from "react";
import {
  useChatWorkspaceStatus,
  useWorkspaceUndoBlockReason,
} from "@/hooks/useChatWorkspace";
import type { Message, Version } from "@/ipc/types";
import {
  forwardRef,
  useState,
  useCallback,
  useEffect,
  useMemo,
  useRef,
} from "react";
import { Virtuoso } from "react-virtuoso";
import ChatMessage from "./ChatMessage";
import {
  CHAT_SCROLL_RESTORE_EVENT,
  type ChatScrollRestorePosition,
} from "./scroll/restore";
import { OpenRouterSetupBanner, SetupBanner } from "../SetupBanner";

import { useStreamChat } from "@/hooks/useStreamChat";
import { useDisplayedChatMessages } from "@/hooks/useChatStream";
import { useUserInputRequests } from "@/user_input/hooks";
import { useAtomValue, useSetAtom } from "jotai";
import { CheckCircle2, Loader2, RefreshCw, Undo } from "lucide-react";
import { Button } from "@/components/ui/button";
import { useVersions } from "@/hooks/useVersions";
import { selectedAppIdAtom } from "@/atoms/appAtoms";
import { chatMessagesByIdAtom } from "@/atoms/chatAtoms";
import { useChatStreamManager } from "@/chat_stream/ChatStreamProvider";
import { showError, showWarning } from "@/lib/toast";
import { ipc } from "@/ipc/types";
import { useLanguageModelProviders } from "@/hooks/useLanguageModelProviders";
import { useSettings } from "@/hooks/useSettings";
import { useChatMode } from "@/hooks/useChatMode";
import { ModifiedFilesCard } from "./ModifiedFilesCard";
import { isCancelledResponseContent } from "@/shared/chatCancellation";
import {
  getTurnPrompt,
  isWorkspaceRepairPrompt,
  WORKSPACE_REPAIR_HISTORY_REASON,
} from "@/shared/workspace_repair_turn";
import { useVersionPreview } from "@/hooks/useVersionPreview";
import type { PreviewEvent } from "@/version_preview/state";
import { ExtraCommitsRevertDialog } from "./ExtraCommitsRevertDialog";
import { getExtraRevertedCommits } from "./revertImpact";
import {
  findVersionIndexForMessage,
  versionHoldsOtherTurns,
} from "./version_lookup";

interface MessagesListProps {
  chatId: number | null;
  messages: Message[];
  contentRef?: React.RefCallback<HTMLDivElement>;
  onContentHeightChange?: () => void;
}

// Memoize ChatMessage at module level to prevent recreation on every render
const MemoizedChatMessage = React.memo(ChatMessage);

// Context type for Virtuoso
interface FooterContext {
  executionBackend?: "dyad" | "claude-code";
  messages: Message[];
  isStreaming: boolean;
  isUndoLoading: boolean;
  isRetryLoading: boolean;
  isAnyVersionMutationPending: boolean;
  setIsUndoLoading: (loading: boolean) => void;
  setIsRetryLoading: (loading: boolean) => void;
  refreshVersions: ReturnType<typeof useVersions>["refreshVersions"];
  restoreTargetBranch: string | null;
  sendPreviewMutation: (event: PreviewEvent) => Promise<void>;
  streamMessage: ReturnType<typeof useStreamChat>["streamMessage"];
  selectedChatId: number | null;
  appId: number | null;
  // The app the displayed chat belongs to, from the chat record itself. `appId`
  // is the globally selected app, which can briefly lag or lead the chat.
  chatAppId: number | null;
  renderSetupBanner: () => React.ReactNode;
  /**
   * The chat works in an isolated workspace: Undo and Retry revert only its
   * own commits there instead of restoring the app's branch.
   */
  isIsolatedWorkspace: boolean;
}

type RevertConfirmation = {
  appId: number;
  chatId: number;
  messageId: number | undefined;
  targetVersionId: string;
  expectedHeadOid: string;
  extraCommits: Version[];
};

type RetryDetails = { prompt: string; chatId: number; redo: boolean };

type PendingRevert =
  | (RevertConfirmation & {
      kind: "undo";
      currentChatMessageId?: { chatId: number; messageId: number };
    })
  | (RevertConfirmation & {
      kind: "retry";
      retry: RetryDetails;
      currentChatMessageId: { chatId: number; messageId: number };
      uncommittedFileCount: number;
    });

// Footer component for Virtuoso - receives context via props
function FooterComponent({ context }: { context?: FooterContext }) {
  const userInputRequests = useUserInputRequests();
  const chatStreamManager = useChatStreamManager();
  const setMessagesById = useSetAtom(chatMessagesByIdAtom);
  const [pendingRevert, setPendingRevert] = useState<PendingRevert | null>(
    null,
  );
  const actionInFlightRef = useRef(false);
  const contextAppId = context?.appId ?? null;
  const contextChatId = context?.selectedChatId ?? null;
  const contextMessageId = context?.messages.at(-1)?.id;
  const lastUserMessage = context && getTurnPrompt(context.messages);
  const isRepairTurn = isWorkspaceRepairPrompt(lastUserMessage);
  const undoFromUserMessageId =
    context?.isIsolatedWorkspace && !context.isStreaming && !isRepairTurn
      ? (lastUserMessage?.id ?? null)
      : null;
  const workspaceUndo = useWorkspaceUndoBlockReason(
    contextAppId,
    contextChatId,
    undoFromUserMessageId,
  );
  const contextIdentityRef = useRef({
    appId: contextAppId,
    chatId: contextChatId,
    messageId: contextMessageId,
  });
  contextIdentityRef.current = {
    appId: contextAppId,
    chatId: contextChatId,
    messageId: contextMessageId,
  };

  useEffect(() => {
    setPendingRevert((pending) => {
      if (
        !pending ||
        (pending.appId === contextAppId &&
          pending.chatId === contextChatId &&
          pending.messageId === contextMessageId)
      ) {
        return pending;
      }
      return null;
    });
  }, [contextAppId, contextChatId, contextMessageId]);

  if (!context) return null;

  const {
    messages,
    isStreaming,
    isUndoLoading,
    isRetryLoading,
    isAnyVersionMutationPending,
    setIsUndoLoading,
    setIsRetryLoading,
    refreshVersions,
    restoreTargetBranch,
    sendPreviewMutation,
    streamMessage,
    selectedChatId,
    appId,
    chatAppId,
    renderSetupBanner,
    executionBackend,
    isIsolatedWorkspace,
  } = context;

  let questionnaireSettledAt: number | undefined;
  if (selectedChatId != null) {
    for (const request of userInputRequests.values()) {
      if (
        request.status === "settled" &&
        request.questionnaireSubmitted &&
        request.descriptor?.kind === "questionnaire" &&
        request.descriptor.chatId === selectedChatId &&
        (questionnaireSettledAt === undefined ||
          request.settledAt > questionnaireSettledAt)
      ) {
        questionnaireSettledAt = request.settledAt;
      }
    }
  }

  const lastMessage = messages.length
    ? messages[messages.length - 1]
    : undefined;
  const isLastMessageAssistant = lastMessage?.role === "assistant";
  const historyBlockReason = isRepairTurn
    ? WORKSPACE_REPAIR_HISTORY_REASON
    : workspaceUndo.isError
      ? "Dyad couldn't check the target branch's merge history."
      : workspaceUndo.data;
  const actionsDisabled =
    !!historyBlockReason ||
    (undoFromUserMessageId !== null && workspaceUndo.data === undefined) ||
    isUndoLoading ||
    isRetryLoading ||
    isAnyVersionMutationPending;
  const isCurrentContext = (
    expectedAppId: number,
    expectedChatId: number,
    expectedMessageId: number | undefined,
  ) => {
    const current = contextIdentityRef.current;
    return (
      current.appId === expectedAppId &&
      current.chatId === expectedChatId &&
      current.messageId === expectedMessageId
    );
  };

  const beginAction = (
    kind: "undo" | "retry",
    { allowPending = false }: { allowPending?: boolean } = {},
  ) => {
    if (
      actionsDisabled ||
      actionInFlightRef.current ||
      (!allowPending && pendingRevert !== null)
    ) {
      return false;
    }
    actionInFlightRef.current = true;
    if (kind === "undo") setIsUndoLoading(true);
    else setIsRetryLoading(true);
    return true;
  };

  const endAction = (kind: "undo" | "retry") => {
    actionInFlightRef.current = false;
    if (kind === "undo") setIsUndoLoading(false);
    else setIsRetryLoading(false);
  };

  const executeUndo = async ({
    appId: actionAppId,
    targetVersionId,
    expectedHeadOid,
    currentChatMessageId,
  }: {
    appId: number;
    targetVersionId: string;
    expectedHeadOid?: string;
    currentChatMessageId?: { chatId: number; messageId: number };
  }) => {
    console.debug("Reverting to previous version", targetVersionId);
    await sendPreviewMutation({
      type: "RESTORE",
      appId: actionAppId,
      versionId: targetVersionId,
      expectedHeadOid,
      currentChatMessageId,
    });
  };

  const executeRetry = async ({
    appId: actionAppId,
    targetVersionId,
    expectedHeadOid,
    currentChatMessageId,
    retry,
  }: {
    appId: number;
    targetVersionId?: string;
    expectedHeadOid?: string;
    currentChatMessageId?: { chatId: number; messageId: number };
    retry: RetryDetails;
  }) => {
    if (targetVersionId) {
      await sendPreviewMutation({
        type: "RESTORE",
        appId: actionAppId,
        versionId: targetVersionId,
        expectedHeadOid,
        currentChatMessageId,
      });
    }

    console.debug("Streaming message with redo", retry.redo);
    streamMessage({
      prompt: retry.prompt,
      chatId: retry.chatId,
      redo: retry.redo,
    });
  };

  // An isolated chat undoes inside its own workspace: only its commits are
  // reverted, so work merged from other chats is never rolled back and no
  // workspace commit is ever restored into the app's main folder.
  const undoInWorkspace = async ({
    chatId,
    fromUserMessageId,
    requestIntegration,
  }: {
    chatId: number;
    fromUserMessageId: number;
    requestIntegration?: boolean;
  }) => {
    await ipc.workspace.undoTurns({
      chatId,
      fromUserMessageId,
      requestIntegration,
    });
  };

  // The undo deleted the turn's messages in the database, but the chat's
  // messages live in an atom that only loads when the chat opens (the
  // app-folder Undo refreshes it through the version preview's result).
  const reloadChatMessages = async (chatId: number) => {
    // A stream owns the messages while it runs (see ChatPanel).
    if (chatStreamManager.getIsStreaming(chatId)) return;
    const chat = await ipc.chat.getChat(chatId);
    if (chatStreamManager.getIsStreaming(chatId)) return;
    setMessagesById((previous) => {
      const next = new Map(previous);
      next.set(chatId, chat.messages);
      return next;
    });
  };

  // Reverts the whole last generation: targets the version just before the last
  // assistant message's commit (falling back to its source commit) and drops the
  // messages produced by that turn. Shared by the modified-files card and the
  // standalone Undo button below.
  const handleUndo = async () => {
    if (!selectedChatId || !appId) {
      console.error("No chat selected or app ID not available");
      return;
    }
    if (!beginAction("undo")) return;

    if (isIsolatedWorkspace) {
      try {
        const userMessage = messages[messages.length - 2];
        if (!userMessage || userMessage.role !== "user") {
          showWarning("There is no earlier message to undo to.");
          return;
        }
        await undoInWorkspace({
          chatId: selectedChatId,
          fromUserMessageId: userMessage.id,
        });
        await reloadChatMessages(selectedChatId).catch(() => {
          showWarning(
            "The response was undone, but the chat could not be refreshed. Reopen the chat to see the change.",
          );
        });
      } catch (error) {
        console.error("Error during undo operation:", error);
        showError(
          error instanceof Error ? error.message : "Failed to undo changes",
        );
      } finally {
        endAction("undo");
      }
      return;
    }

    try {
      const freshVersions = restoreTargetBranch
        ? await ipc.version.listVersions({ appId, ref: restoreTargetBranch })
        : ((await refreshVersions()).data ?? []);
      const currentMessage = messages[messages.length - 1];
      if (!isCurrentContext(appId, selectedChatId, currentMessage?.id)) return;
      // The user message that triggered this assistant response
      const userMessage = messages[messages.length - 2];
      const currentCommitIndex = currentMessage
        ? findVersionIndexForMessage(freshVersions, currentMessage)
        : -1;
      if (
        currentMessage &&
        currentCommitIndex >= 0 &&
        versionHoldsOtherTurns(
          freshVersions[currentCommitIndex],
          currentMessage.id,
        )
      ) {
        // The response landed together with this chat's earlier responses
        // as one squash; restoring to before it would undo those as well.
        showWarning(
          "This response was merged together with earlier responses from this chat, so it can't be undone on its own. Restore a version from the Version history instead.",
        );
        return;
      }
      const currentVersionOid =
        currentCommitIndex >= 0
          ? freshVersions[currentCommitIndex].oid
          : undefined;
      const previousVersionId =
        currentCommitIndex >= 0
          ? freshVersions[currentCommitIndex + 1]?.oid
          : undefined;
      // Only restore to a version on the app's branch: a chat that worked in
      // a worktree started from a worktree commit, which is not one.
      const sourceCommitHash = currentMessage?.sourceCommitHash;
      const revertTargetVersionId =
        previousVersionId ??
        (sourceCommitHash &&
        freshVersions.some((version) => version.oid === sourceCommitHash)
          ? sourceCommitHash
          : undefined);

      if (revertTargetVersionId) {
        const currentChatMessageId = userMessage
          ? { chatId: selectedChatId, messageId: userMessage.id }
          : undefined;
        const extraCommits = getExtraRevertedCommits({
          versions: freshVersions,
          targetOid: revertTargetVersionId,
          ownCommitHashes: currentVersionOid ? [currentVersionOid] : [],
        });
        const expectedHeadOid = freshVersions[0]?.oid;

        if (extraCommits?.length && expectedHeadOid) {
          setPendingRevert({
            kind: "undo",
            appId,
            chatId: selectedChatId,
            messageId: currentMessage?.id,
            targetVersionId: revertTargetVersionId,
            expectedHeadOid,
            extraCommits,
            currentChatMessageId,
          });
          return;
        }

        await executeUndo({
          appId,
          targetVersionId: revertTargetVersionId,
          expectedHeadOid,
          currentChatMessageId,
        });
      } else {
        showWarning(
          "This response's changes aren't in the app's version history, so there's nothing to undo here. Undo code changes manually if you need to.",
        );
      }
    } catch (error) {
      console.error("Error during undo operation:", error);
      showError("Failed to undo changes");
    } finally {
      endAction("undo");
    }
  };

  // Re-runs the last user prompt. Restore to the version immediately before the
  // last assistant response so Retry replaces that attempt without discarding
  // work that already existed when it started. If newer commits exist, let the
  // user choose whether to keep them or restore through them.
  const handleRetry = async () => {
    if (executionBackend === "claude-code") {
      showError(
        "Start a new chat to retry Claude Code. Retrying here would retain hidden context from the replaced turn.",
      );
      return;
    }
    if (!selectedChatId || !appId) {
      console.error("No chat selected or app ID not available");
      return;
    }
    if (!beginAction("retry")) return;

    if (isIsolatedWorkspace) {
      try {
        if (!lastUserMessage) {
          console.error("No user message found");
          return;
        }
        // The replacement turn integrates the revert with its own work, so
        // the target never briefly loses the change and Retry never waits
        // behind a merge of the revert alone.
        await undoInWorkspace({
          chatId: selectedChatId,
          fromUserMessageId: lastUserMessage.id,
          requestIntegration: false,
        });
        streamMessage({
          prompt: lastUserMessage.content,
          chatId: selectedChatId,
          redo: false,
        });
      } catch (error) {
        console.error("Error during retry operation:", error);
        showError(
          error instanceof Error ? error.message : "Failed to retry message",
        );
      } finally {
        endAction("retry");
      }
      return;
    }

    try {
      const freshVersions = restoreTargetBranch
        ? await ipc.version.listVersions({ appId, ref: restoreTargetBranch })
        : ((await refreshVersions()).data ?? []);
      if (!lastUserMessage) {
        console.error("No user message found");
        return;
      }

      // Only restore when the assistant commit and its parent are both present
      // in the freshly loaded history. Otherwise retry from the current code;
      // restoring without that snapshot would bypass impact and HEAD guards.
      const lastMessage = messages[messages.length - 1];
      const currentCommitIndex = lastMessage
        ? findVersionIndexForMessage(freshVersions, lastMessage)
        : -1;
      // A squash holding earlier turns too can't be restored past without
      // undoing them, so Retry then starts from the current code.
      const previousVersionId =
        currentCommitIndex >= 0 &&
        !versionHoldsOtherTurns(
          freshVersions[currentCommitIndex],
          lastMessage.id,
        )
          ? freshVersions[currentCommitIndex + 1]?.oid
          : undefined;
      const revertTargetVersionId = previousVersionId;

      if (!isCurrentContext(appId, selectedChatId, lastMessage?.id)) return;

      const retry = {
        prompt: lastUserMessage.content,
        chatId: selectedChatId,
        redo: !revertTargetVersionId,
      };
      const currentChatMessageId = {
        chatId: selectedChatId,
        messageId: lastUserMessage.id,
      };

      if (revertTargetVersionId) {
        const uncommittedFiles = await ipc.git.getUncommittedFiles({ appId });
        const extraCommits =
          getExtraRevertedCommits({
            versions: freshVersions,
            targetOid: revertTargetVersionId,
            ownCommitHashes:
              currentCommitIndex >= 0
                ? [freshVersions[currentCommitIndex].oid]
                : [],
          }) ?? [];
        const expectedHeadOid = freshVersions[0]?.oid;
        if (
          (extraCommits?.length || uncommittedFiles.length) &&
          expectedHeadOid
        ) {
          setPendingRevert({
            kind: "retry",
            appId,
            chatId: selectedChatId,
            messageId: lastMessage?.id,
            targetVersionId: revertTargetVersionId,
            expectedHeadOid,
            extraCommits,
            retry,
            currentChatMessageId,
            uncommittedFileCount: uncommittedFiles.length,
          });
          return;
        }
      }

      await executeRetry({
        appId,
        targetVersionId: revertTargetVersionId,
        expectedHeadOid: freshVersions[0]?.oid,
        currentChatMessageId: revertTargetVersionId
          ? currentChatMessageId
          : undefined,
        retry,
      });
    } catch (error) {
      console.error("Error during retry operation:", error);
      showError("Failed to retry message");
    } finally {
      endAction("retry");
    }
  };

  const retryUnavailableReason =
    executionBackend === "claude-code"
      ? "Start a new chat to retry Claude Code; the existing CLI context cannot be replaced."
      : undefined;

  // When the last assistant turn produced a commit, show the modified-files card
  // (which owns its own Undo/Retry buttons). Otherwise fall back to the standalone
  // buttons so text-only replies keep those affordances.
  const lastTurnHasCommit = isLastMessageAssistant && !!lastMessage?.commitHash;
  // Switching to a chat in another app updates the selected app and the routed
  // chat at different moments, so for a render `appId` can belong to a
  // different app than these messages. The card looks the commit up in
  // `appId`'s repository, where another app's commit fails with
  // `fatal: bad object`. Render it only once the chat record confirms it
  // belongs to `appId`. Hide the fallback buttons while the two are known to
  // disagree, since their handlers would also mix the two apps.
  const chatBelongsToSelectedApp = appId != null && chatAppId === appId;
  const chatInOtherApp =
    appId != null && chatAppId != null && chatAppId !== appId;
  // Repair turns swap the card for the standalone buttons, which stay disabled
  // so the merge repair can't be undone or retried from here.
  const showModifiedFilesCard =
    !isRepairTurn && lastTurnHasCommit && chatBelongsToSelectedApp;
  const showFallbackButtons =
    !chatInOtherApp && (isRepairTurn || !lastTurnHasCommit || appId == null);
  const currentPendingRevert =
    pendingRevert &&
    isCurrentContext(
      pendingRevert.appId,
      pendingRevert.chatId,
      pendingRevert.messageId,
    )
      ? pendingRevert
      : null;

  return (
    <>
      {!isStreaming && showModifiedFilesCard && (
        <ModifiedFilesCard
          appId={appId!}
          commitHash={lastMessage!.commitHash!}
          onUndo={handleUndo}
          isUndoLoading={isUndoLoading}
          onRetry={handleRetry}
          retryUnavailableReason={retryUnavailableReason}
          isRetryLoading={isRetryLoading}
          actionsDisabled={actionsDisabled}
        />
      )}
      {!isStreaming && showFallbackButtons && (
        <div className="flex max-w-3xl mx-auto gap-2">
          {isLastMessageAssistant && (
            <Button
              variant="outline"
              size="sm"
              disabled={actionsDisabled}
              onClick={handleUndo}
            >
              {isUndoLoading ? (
                <Loader2 size={16} className="mr-1 animate-spin" />
              ) : (
                <Undo size={16} />
              )}
              Undo
            </Button>
          )}
          {!!messages.length && (
            <Button
              variant="outline"
              size="sm"
              disabled={actionsDisabled || !!retryUnavailableReason}
              title={retryUnavailableReason}
              onClick={handleRetry}
            >
              {isRetryLoading ? (
                <Loader2 size={16} className="mr-1 animate-spin" />
              ) : (
                <RefreshCw size={16} />
              )}
              Retry
            </Button>
          )}
        </div>
      )}
      {!isStreaming && !chatInOtherApp && historyBlockReason && (
        <p className="mx-auto mt-1 max-w-3xl text-sm text-muted-foreground">
          {historyBlockReason}
        </p>
      )}

      {currentPendingRevert && (
        <ExtraCommitsRevertDialog
          open
          kind={currentPendingRevert.kind}
          extraCommits={currentPendingRevert.extraCommits}
          uncommittedFileCount={
            currentPendingRevert.kind === "retry"
              ? currentPendingRevert.uncommittedFileCount
              : 0
          }
          actionsDisabled={isAnyVersionMutationPending}
          onOpenChange={(open) => {
            if (!open) setPendingRevert(null);
          }}
          onRetryFromCurrentCode={
            currentPendingRevert.kind === "retry"
              ? () => {
                  const action = currentPendingRevert;
                  if (
                    action.appId !== appId ||
                    action.chatId !== selectedChatId ||
                    action.messageId !== lastMessage?.id ||
                    !beginAction("retry", { allowPending: true })
                  ) {
                    return;
                  }
                  setPendingRevert(null);
                  void executeRetry({
                    appId: action.appId,
                    retry: { ...action.retry, redo: true },
                  })
                    .catch((error) => {
                      console.error("Error during retry operation:", error);
                      showError("Failed to retry message");
                    })
                    .finally(() => endAction("retry"));
                }
              : undefined
          }
          onConfirm={() => {
            const action = currentPendingRevert;
            if (
              action.appId !== appId ||
              action.chatId !== selectedChatId ||
              action.messageId !== lastMessage?.id ||
              !beginAction(action.kind, { allowPending: true })
            ) {
              return;
            }
            setPendingRevert(null);
            const operation =
              action.kind === "undo"
                ? executeUndo(action)
                : executeRetry(action);
            void operation
              .catch((error) => {
                console.error(`Error during ${action.kind} operation:`, error);
                showError(
                  action.kind === "undo"
                    ? "Failed to undo changes"
                    : "Failed to retry message",
                );
              })
              .finally(() => endAction(action.kind));
          }}
        />
      )}

      {questionnaireSettledAt !== undefined && (
        <div
          key={questionnaireSettledAt}
          className="questionnaire-submitted-confirmation flex justify-start px-4"
        >
          <div className="max-w-3xl w-full mx-auto">
            <div className="flex items-center gap-1.5 text-sm text-muted-foreground py-2">
              <CheckCircle2 className="h-4 w-4 text-green-500" />
              Answers submitted
            </div>
          </div>
        </div>
      )}
      {renderSetupBanner()}
    </>
  );
}

export const MessagesList = forwardRef<HTMLDivElement, MessagesListProps>(
  function MessagesList(
    {
      chatId: selectedChatId,
      messages: persistedMessages,
      contentRef,
      onContentHeightChange,
    },
    ref,
  ) {
    const initialScroller = useRef<HTMLElement | null>(null);
    const [initialPositionReady, setInitialPositionReady] = useState(false);
    const revealRestoredPosition = useCallback((event: Event) => {
      if (!(event as CustomEvent<ChatScrollRestorePosition>).detail.following)
        setInitialPositionReady(true);
    }, []);
    const revealScrolledPosition = useCallback(() => {
      if ((initialScroller.current?.scrollTop ?? 0) > 0)
        setInitialPositionReady(true);
    }, []);
    const setScrollerRef = useCallback(
      (element: HTMLElement | Window | null) => {
        if (element instanceof Window) return;
        initialScroller.current?.removeEventListener(
          "scroll",
          revealScrolledPosition,
        );
        initialScroller.current?.removeEventListener(
          CHAT_SCROLL_RESTORE_EVENT,
          revealRestoredPosition,
        );
        initialScroller.current = element;
        element?.addEventListener("scroll", revealScrolledPosition, {
          passive: true,
        });
        element?.addEventListener(
          CHAT_SCROLL_RESTORE_EVENT,
          revealRestoredPosition,
        );
        if (typeof ref === "function") ref(element as HTMLDivElement | null);
        else if (ref) ref.current = element as HTMLDivElement | null;
      },
      [ref, revealScrolledPosition, revealRestoredPosition],
    );
    const appId = useAtomValue(selectedAppIdAtom);
    const { refreshVersions } = useVersions(appId);
    const {
      state: previewState,
      projection: previewProjection,
      sendAndWaitForMutation: sendPreviewMutation,
    } = useVersionPreview(appId);
    const { data: workspaceStatus } = useChatWorkspaceStatus(
      appId,
      selectedChatId ?? undefined,
    );
    // Undo and Retry take a different path for a chat in a worktree, so they
    // wait until this chat's workspace is known: missing data (the lookup is
    // in flight, failed, or answered for another app during navigation) is
    // never read as "the app's folder". (The main process also refuses an
    // app-branch restore for such a chat.)
    const isWorkspaceStatusKnown =
      selectedChatId === null || workspaceStatus?.chatId === selectedChatId;
    const isIsolatedWorkspace =
      workspaceStatus?.chatId === selectedChatId &&
      workspaceStatus.kind === "isolated";
    const isAnyVersionMutationPending =
      !previewProjection.capabilities.canRestore || !isWorkspaceStatusKnown;
    const restoreTargetBranch =
      previewState.type === "previewing" &&
      previewState.session.checkedOutVersionId !== null
        ? previewState.session.originBranch
        : null;
    const { streamMessage, isStreaming } = useStreamChat();
    const { isAnyProviderSetup, isProviderSetup } = useLanguageModelProviders();
    const { settings } = useSettings();
    const [isUndoLoading, setIsUndoLoading] = useState(false);
    const [isRetryLoading, setIsRetryLoading] = useState(false);
    const messages = useDisplayedChatMessages(
      selectedChatId,
      persistedMessages,
    );
    const { chat: selectedChat } = useChatMode(selectedChatId);

    // Virtualization only renders visible DOM elements, which creates issues for E2E tests:
    // 1. Off-screen logs don't exist in the DOM and can't be queried by test selectors
    // 2. Tests would need complex scrolling logic to bring elements into view before interaction
    // 3. Race conditions and timing issues occur when waiting for virtualized elements to render after scrolling
    const isTestMode = settings?.isTestMode;

    // Wrap state setters in useCallback to stabilize references
    const handleSetIsUndoLoading = useCallback((loading: boolean) => {
      setIsUndoLoading(loading);
    }, []);

    const handleSetIsRetryLoading = useCallback((loading: boolean) => {
      setIsRetryLoading(loading);
    }, []);

    // Stabilize renderSetupBanner with proper dependencies
    const renderSetupBanner = useCallback(() => {
      const selectedModel =
        selectedChat?.modelSelection ?? settings?.selectedModel;
      if (
        selectedModel?.name === "free" &&
        selectedModel?.provider === "auto" &&
        !isProviderSetup("openrouter")
      ) {
        return <OpenRouterSetupBanner className="w-full" />;
      }
      if (!isAnyProviderSetup()) {
        return <SetupBanner />;
      }
      return null;
    }, [
      settings?.selectedModel?.name,
      settings?.selectedModel?.provider,
      selectedChat?.modelSelection,
      isProviderSetup,
      isAnyProviderSetup,
    ]);

    // Precompute which indices are cancelled prompts so the callback
    // can depend on this set instead of the full messages array reference.
    const cancelledPromptIndices = useMemo(() => {
      const indices = new Set<number>();
      for (let i = 0; i < messages.length - 1; i++) {
        if (
          messages[i].role === "user" &&
          isCancelledResponseContent(messages[i + 1].content)
        ) {
          indices.add(i);
        }
      }
      return indices;
    }, [messages]);

    // Memoized item renderer for virtualized list
    const itemContent = useCallback(
      (index: number, message: Message) => {
        const isLastMessage = index === messages.length - 1;
        const messageKey = message.id;

        return (
          <div className="px-4" key={messageKey}>
            <MemoizedChatMessage
              message={message}
              executionBackend={selectedChat?.executionBackend}
              isLastMessage={isLastMessage}
              isCancelledPrompt={cancelledPromptIndices.has(index)}
            />
          </div>
        );
      },
      [messages.length, cancelledPromptIndices, selectedChat?.executionBackend],
    );

    // Create context object for Footer component with stable references
    const footerContext = useMemo<FooterContext>(
      () => ({
        executionBackend: selectedChat?.executionBackend,
        messages: persistedMessages,
        isStreaming,
        isUndoLoading,
        isRetryLoading,
        isAnyVersionMutationPending,
        setIsUndoLoading: handleSetIsUndoLoading,
        setIsRetryLoading: handleSetIsRetryLoading,
        refreshVersions,
        restoreTargetBranch,
        sendPreviewMutation,
        streamMessage,
        selectedChatId,
        appId,
        chatAppId: selectedChat?.appId ?? null,
        renderSetupBanner,
        isIsolatedWorkspace,
      }),
      [
        persistedMessages,
        selectedChat?.executionBackend,
        isStreaming,
        isUndoLoading,
        isRetryLoading,
        isAnyVersionMutationPending,
        handleSetIsUndoLoading,
        handleSetIsRetryLoading,
        refreshVersions,
        restoreTargetBranch,
        sendPreviewMutation,
        streamMessage,
        selectedChatId,
        appId,
        selectedChat?.appId,
        renderSetupBanner,
        isIsolatedWorkspace,
      ],
    );

    // Render empty state or setup banner
    if (messages.length === 0) {
      const setupBanner = renderSetupBanner();
      if (setupBanner) {
        return (
          <div
            className="absolute inset-0 overflow-y-auto p-4 pb-0 pr-0"
            ref={ref}
            data-testid="messages-list"
          >
            {setupBanner}
          </div>
        );
      }
      return (
        <div
          className="absolute inset-0 overflow-y-auto p-4 pb-0 pr-0"
          ref={ref}
          data-testid="messages-list"
        >
          <div className="flex flex-col items-center justify-center h-full max-w-2xl mx-auto">
            <div className="flex flex-1 items-center justify-center text-gray-500">
              No messages yet
            </div>
          </div>
        </div>
      );
    }

    // In test mode, render all messages without virtualization
    // so E2E tests can query all messages in the DOM
    if (
      isTestMode &&
      sessionStorage.getItem("dyad:e2e:virtualized-chat") !== "true"
    ) {
      return (
        <div
          className="absolute inset-0 p-4 pb-0 pr-0 overflow-y-auto"
          ref={ref}
          data-testid="messages-list"
        >
          <div ref={contentRef}>
            {messages.map((message, index) => {
              const isLastMessage = index === messages.length - 1;
              return (
                <div className="px-4" key={message.id}>
                  <ChatMessage
                    message={message}
                    executionBackend={selectedChat?.executionBackend}
                    isLastMessage={isLastMessage}
                    isCancelledPrompt={cancelledPromptIndices.has(index)}
                  />
                </div>
              );
            })}
            <FooterComponent context={footerContext} />
          </div>
        </div>
      );
    }

    return (
      <div
        className="absolute inset-0 overflow-hidden p-4 pb-0 mb-2 pr-0"
        data-testid="messages-list"
      >
        <Virtuoso
          // Keep the measurement-only top window hidden until the controller
          // positions the chat (or all messages fit). Never hide it again after
          // initial positioning, including explicit top-of-history restoration.
          style={{
            visibility:
              initialPositionReady || messages.length === 0
                ? "visible"
                : "hidden",
          }}
          rangeChanged={({ endIndex }) => {
            if (endIndex === messages.length - 1) setInitialPositionReady(true);
            else revealScrolledPosition();
          }}
          scrollerRef={setScrollerRef}
          totalListHeightChanged={onContentHeightChange}
          data={messages}
          increaseViewportBy={{ top: 1000, bottom: 500 }}
          itemContent={itemContent}
          components={{ Footer: FooterComponent }}
          context={footerContext}
          followOutput={false}
        />
      </div>
    );
  },
);
