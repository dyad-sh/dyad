import { SubscriptionLimitBanner } from "@/components/SubscriptionConnectionStatus";
import {
  WorkspaceIntegrationStatus,
  WorkspaceStatusIndicator,
} from "./WorkspaceStatusIndicator";
import {
  StopCircleIcon,
  X,
  ChevronDown,
  ChevronUp,
  AlertTriangle,
  AlertOctagon,
  FileText,
  Check,
  Loader2,
  Package,
  FileX,
  SendToBack,
  Database,
  ChevronsUpDown,
  ChevronsDownUp,
  SendHorizontalIcon,
  Lock,
  Mic,
  MicOff,
} from "lucide-react";
import type React from "react";
import { useCallback, useEffect, useRef, useState, useMemo } from "react";
import { useTranslation } from "react-i18next";
import { getNpmPackagePageUrl } from "./npmPackageUrl";

import { useSettings } from "@/hooks/useSettings";
import { resolveClaudeCodeHarness } from "@/shared/claude_code_harness";
import { useChatMessages } from "@/hooks/useChatMessages";
import { ipc } from "@/ipc/types";
import {
  chatInputValuesByIdAtom,
  chatMessagesByIdAtom,
  selectedChatIdAtom,
  agentTodosByChatIdAtom,
} from "@/atoms/chatAtoms";
import { chatAnnotationsAtom } from "@/atoms/chatAnnotationAtoms";
import { atom, useAtom, useSetAtom, useAtomValue, useStore } from "jotai";
import { useStreamChat } from "@/hooks/useStreamChat";
import { selectedAppIdAtom } from "@/atoms/appAtoms";
import { Button } from "@/components/ui/button";
import { useProposal } from "@/hooks/useProposal";
import {
  ActionProposal,
  Proposal,
  SuggestedAction,
  FileChange,
  SqlQuery,
} from "@/lib/schemas";

import { isPreviewOpenAtom } from "@/atoms/viewAtoms";
import { useRunApp } from "@/hooks/useRunApp";
import { usePostHog } from "posthog-js/react";
import { CodeHighlight } from "./CodeHighlight";
import { TokenBar } from "./TokenBar";

import { useVersions } from "@/hooks/useVersions";
import { useAttachments } from "@/hooks/useAttachments";
import { useAppMediaFiles } from "@/hooks/useAppMediaFiles";
import { useLoadApps } from "@/hooks/useLoadApps";
import { buildOptimisticChatDisplay } from "@/lib/optimisticChatDisplay";
import { AttachmentsList } from "./AttachmentsList";
import { DragDropOverlay } from "./DragDropOverlay";
import { FileAttachmentTypeDialog } from "./FileAttachmentTypeDialog";
import { showExtraFilesToast, showWarning } from "@/lib/toast";
import { useSummarizeInNewChat } from "./SummarizeInNewChatButton";
import { ChatInputControls } from "../ChatInputControls";
import { ChatErrorBox } from "./ChatErrorBox";
import { AgentConsentBanner } from "./AgentConsentBanner";
import { CancellationBanner } from "./CancellationBanner";
import { useCancellationRequestLatch } from "./useCancellationRequestLatch";
import { TodoList } from "./TodoList";
import { QuestionnaireInput } from "./QuestionnaireInput";
import { QueuedMessagesList } from "./QueuedMessagesList";
import { TestAssertionsInput } from "./TestAssertionsInput";
import {
  selectedComponentsPreviewAtom,
  previewIframeRefAtom,
  visualEditingSelectedComponentAtom,
  currentComponentCoordinatesAtom,
  pendingVisualChangesAtom,
} from "@/atoms/previewAtoms";
import { SelectedComponentsDisplay } from "./SelectedComponentDisplay";
import { LexicalChatInput } from "./LexicalChatInput";
import { AuxiliaryActionsMenu } from "./AuxiliaryActionsMenu";
import {
  doesSqlDeleteData,
  doesSqlMutateSchema,
} from "@/lib/sqlSchemaMutation";
import { ChatImageGenerationStrip } from "./ChatImageGenerationStrip";
import { SuggestedPromptsStrip } from "./SuggestedPromptsStrip";
import { selectSuggestedPrompts } from "@/lib/suggestedPrompts";
import { DEFAULT_ENABLE_SUGGESTED_PROMPTS } from "@/shared/settings_defaults";
import { dismissedImageGenerationJobIdsAtom } from "@/atoms/imageGenerationAtoms";
import { useChatImageGenerationJobs } from "@/image_generation/hooks";
import { ImageGeneratorDialog } from "@/components/ImageGeneratorDialog";
import { useChatModeToggle } from "@/hooks/useChatModeToggle";
import { VisualEditingChangesDialog } from "@/components/preview_panel/VisualEditingChangesDialog";
import { useUserBudgetInfo } from "@/hooks/useUserBudgetInfo";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { queryKeys } from "@/lib/queryKeys";
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import {
  ContextLimitBanner,
  shouldShowContextLimitBanner,
} from "./ContextLimitBanner";
import { PromoMessage, usePromoMessage } from "./PromoMessage";
import { useCountTokens } from "@/hooks/useCountTokens";
import { useChats } from "@/hooks/useChats";
import { useRouter } from "@tanstack/react-router";
import { showError as showErrorToast } from "@/lib/toast";
import { cn } from "@/lib/utils";
import { useVoiceToText } from "@/hooks/useVoiceToText";
import { isDyadProEnabled, isLocalAgentBackedMode } from "@/lib/schemas";
import { isFreeProModel } from "@/lib/freeProModel";
import { ReferencedAppsBar } from "./ReferencedAppsBar";
import { useChatMode } from "@/hooks/useChatMode";
import { useOpenPreviewIfSetupRequired } from "@/hooks/useOpenPreviewIfSetupRequired";
import { getUserInputReadModel } from "@/user_input/read_model";
import { usePendingToolConsents } from "@/user_input/hooks";
import type { PendingToolConsent } from "@/user_input/selectors";
import { useSendPreviewIframeEvent } from "@/preview_iframe/usePreviewIframe";
import {
  CHAT_PROMPT_LENGTH_LIMIT_MESSAGE,
  MAX_CHAT_PROMPT_CHARS,
} from "@/shared/chatAttachmentLimits";
import { ChatAnnotationsTray } from "./ChatAnnotationsTray";
import {
  composeChatPrompt,
  hasChatComposerPayload,
} from "@/lib/serializeChatAnnotations";

const showTokenBarAtom = atom(false);

export function ChatInput({ chatId }: { chatId?: number }) {
  const { t } = useTranslation("chat");
  const posthog = usePostHog();
  const inputValuesById = useAtomValue(chatInputValuesByIdAtom);
  const setInputValuesById = useSetAtom(chatInputValuesByIdAtom);
  const inputValue = chatId ? (inputValuesById.get(chatId) ?? "") : "";
  const setInputValue = useCallback(
    (newValue: string | ((prev: string) => string)) => {
      if (!chatId) return;

      setInputValuesById((currentMap) => {
        const prev = currentMap.get(chatId) ?? "";
        const next = typeof newValue === "function" ? newValue(prev) : newValue;
        const newMap = new Map(currentMap);
        newMap.set(chatId, next);
        return newMap;
      });
    },
    [chatId, setInputValuesById],
  );
  const [allChatAnnotations, setAllChatAnnotations] =
    useAtom(chatAnnotationsAtom);
  const chatAnnotations = useMemo(
    () => (chatId ? (allChatAnnotations.get(chatId) ?? []) : []),
    [allChatAnnotations, chatId],
  );
  const { settings } = useSettings();
  const {
    chat: activeChat,
    selectedMode: chatMode,
    selectedMode,
    storedChatMode,
    selectedModel,
    isLoading: isChatModeLoading,
    setChatMode,
  } = useChatMode(chatId);
  const appId = useAtomValue(selectedAppIdAtom);
  const { mediaApps } = useAppMediaFiles();
  const { apps } = useLoadApps();
  const { refreshVersions } = useVersions(appId);
  const openPreviewIfSetupRequired = useOpenPreviewIfSetupRequired();
  const {
    streamMessage,
    cancelStream,
    isStreaming,
    isCancellationSettling,
    error,
    setError,
    queuedMessages,
    queueMessage,
    updateQueuedMessage,
    removeQueuedMessage,
    reorderQueuedMessages,
    sendQueuedMessageNow,
    isPaused,
    pauseQueue,
    clearPauseOnly,
    resumeQueue,
  } = useStreamChat();
  const { isCancellationRequested, requestCancellation } =
    useCancellationRequestLatch({
      chatId,
      isStreaming,
      isCancellationSettling,
    });
  const [showError, setShowError] = useState(true);
  const [isApproving, setIsApproving] = useState(false); // State for approving
  const [isRejecting, setIsRejecting] = useState(false); // State for rejecting
  const [editingQueuedMessageId, setEditingQueuedMessageId] = useState<
    string | null
  >(null);
  const isAwaitingTurnAcceptanceRef = useRef(false);
  const messages = useChatMessages(chatId);
  const setMessagesById = useSetAtom(chatMessagesByIdAtom);
  const setIsPreviewOpen = useSetAtom(isPreviewOpenAtom);
  const [showTokenBar, setShowTokenBar] = useAtom(showTokenBarAtom);
  const queryClient = useQueryClient();
  const toggleShowTokenBar = useCallback(() => {
    setShowTokenBar((prev) => !prev);
    queryClient.invalidateQueries({ queryKey: queryKeys.tokenCount.all });
  }, [setShowTokenBar, queryClient]);
  const [selectedComponents, setSelectedComponents] = useAtom(
    selectedComponentsPreviewAtom,
  );
  const previewIframeRef = useAtomValue(previewIframeRefAtom);
  const setVisualEditingSelectedComponent = useSetAtom(
    visualEditingSelectedComponentAtom,
  );
  const setCurrentComponentCoordinates = useSetAtom(
    currentComponentCoordinatesAtom,
  );
  const setPendingVisualChanges = useSetAtom(pendingVisualChangesAtom);
  const sendPreviewIframeEvent = useSendPreviewIframeEvent(appId);
  const store = useStore();
  const userInputReadModel = getUserInputReadModel({ store });
  const consentsForThisChat = usePendingToolConsents(chatId);
  const pendingToolConsent = consentsForThisChat[0] ?? null;

  // The read-model adapter owns optimistic hiding, rollback, and stale-request
  // reconciliation so the request snapshot retains exactly one owner.
  const decideConsent = async (
    consent: PendingToolConsent,
    decision: "accept-once" | "accept-always" | "decline",
  ) => {
    await userInputReadModel.respond(consent.requestId, {
      kind: consent.kind === "mcp" ? "mcp-consent" : "agent-consent",
      decision,
    });
  };

  // Get todos for this chat
  const agentTodosByChatId = useAtomValue(agentTodosByChatIdAtom);
  const chatTodos = chatId ? (agentTodosByChatId.get(chatId) ?? []) : [];
  const { refreshAppIframe } = useRunApp();
  const { navigate } = useRouter();
  const setSelectedChatId = useSetAtom(selectedChatIdAtom);
  const { invalidateChats } = useChats(appId);
  const [imageGeneratorOpen, setImageGeneratorOpen] = useState(false);
  const handleOpenImageGenerator = useCallback(() => {
    setImageGeneratorOpen(true);
  }, []);

  // Image generation jobs for auto-adding to chat on send
  const chatImageJobs = useChatImageGenerationJobs();
  const [dismissedImageJobIds, setDismissedImageJobIds] = useAtom(
    dismissedImageGenerationJobIdsAtom,
  );
  const visibleSuccessfulImageJobs = useMemo(() => {
    const appJobs = appId
      ? chatImageJobs.filter((job) => job.targetAppId === appId)
      : chatImageJobs;
    return appJobs.filter(
      (job) =>
        !dismissedImageJobIds.has(job.id) &&
        job.status === "success" &&
        job.result,
    );
  }, [chatImageJobs, dismissedImageJobIds, appId]);
  const hasSuccessfulImageJobs = visibleSuccessfulImageJobs.length > 0;
  const hasPendingImageJobs = chatImageJobs.some(
    (job) =>
      (!appId || job.targetAppId === appId) &&
      !dismissedImageJobIds.has(job.id) &&
      // A cancelling job can still finish and be attached to the next message.
      (job.status === "pending" || job.status === "cancelling"),
  );

  // Use the attachments hook
  const {
    attachments,
    isDraggingOver,
    pendingFiles,
    handleFileSelect,
    removeAttachment,
    handleDragOver,
    handleDragLeave,
    handleDrop,
    clearAttachments,
    clearSubmittedAttachments,
    restoreSubmittedAttachments,
    replaceAttachments,
    handlePaste,
    confirmPendingFiles,
    cancelPendingFiles,
  } = useAttachments(chatId);

  // Use the hook to fetch the proposal
  const {
    proposalResult,
    isLoading: isProposalLoading,
    error: proposalError,
    refreshProposal,
  } = useProposal(chatId, { isStreaming });
  const { proposal, messageId } = proposalResult ?? {};
  useChatModeToggle();

  const lastMessage = messages.at(-1);
  const disableSendButton =
    lastMessage?.role === "assistant" &&
    !lastMessage.approvalState &&
    !!proposal &&
    proposal.type === "code-proposal" &&
    messageId === lastMessage.id;
  const hasComposerPayload = hasChatComposerPayload({
    inputValue,
    attachmentCount: attachments.length,
    hasSuccessfulImageJobs,
    annotationCount: chatAnnotations.length,
  });

  // Extract user message history for terminal-style navigation
  const userMessageHistory = useMemo(() => {
    return messages
      .filter((msg) => msg.role === "user")
      .map((msg) => msg.content)
      .reverse(); // Most recent first
  }, [messages]);

  const { userBudget } = useUserBudgetInfo();
  const isProEnabled = settings ? isDyadProEnabled(settings) : false;
  // Whether this chat's next Agent turn runs Claude Code's own tools.
  const nativeHarnessSelected =
    !!settings &&
    resolveClaudeCodeHarness({
      settings,
      provider: selectedModel.provider,
      agentMode: chatMode === "local-agent",
      runtimeMode: settings.runtimeMode2 ?? "host",
    }).harness === "native";
  // A running native Claude Code turn can take queued text messages early
  // ("Send now"). Only the main process knows whether this turn really runs
  // native tools (the app's own runtime mode can differ from the setting),
  // so it is asked; a message that still cannot be delivered is resubmitted.
  const steerable = useQuery({
    queryKey: queryKeys.system.claudeCodeSteerable(chatId),
    queryFn: () => ipc.chat.claudeCodeCanSteer({ chatId: chatId! }),
    enabled: isStreaming && nativeHarnessSelected && chatId !== undefined,
    refetchInterval: 2_000,
    // A local IPC call: it works offline.
    networkMode: "always",
  });
  const canSteerRunningTurn =
    isStreaming && nativeHarnessSelected && steerable.data?.steerable === true;
  // Native turns run Claude Code's slash commands, so offer them after "/".
  const claudeCommands = useQuery({
    queryKey: queryKeys.system.claudeCodeCommands,
    queryFn: () => ipc.chat.claudeCodeCommands(),
    enabled: nativeHarnessSelected,
    staleTime: 60_000,
    networkMode: "always",
  });

  const handleTranscription = useCallback(
    (text: string) => {
      setInputValue((prev: string) => (prev.trim() ? prev + " " + text : text));
    },
    [setInputValue],
  );

  const { isRecording, isTranscribing, isVoiceBusy, toggleRecording } =
    useVoiceToText({
      enabled: isProEnabled,
      onTranscription: handleTranscription,
      onError: (message) => showErrorToast(message),
    });

  // Token counting for context limit banner
  const { result: tokenCountResult } = useCountTokens(
    !isStreaming ? (chatId ?? null) : null,
    "",
  );

  const showBanner =
    !isStreaming &&
    tokenCountResult &&
    shouldShowContextLimitBanner({
      totalTokens: tokenCountResult.actualMaxTokens,
      contextWindow: tokenCountResult.contextWindow,
    });

  // Promo cap row on the composer; never stack two caps — the context limit
  // warning wins the slot.
  const promo = usePromoMessage(chatId);
  const showPromo = promo.visible && !showBanner;

  useEffect(() => {
    if (error) {
      setShowError(true);
    }
  }, [error]);

  const fetchChatMessages = useCallback(async () => {
    if (!chatId) {
      return;
    }
    const chat = await ipc.chat.getChat(chatId);
    setMessagesById((prev) => {
      const next = new Map(prev);
      next.set(chatId, chat.messages);
      return next;
    });
  }, [chatId, setMessagesById]);

  // Shared cleanup run after a submit consumes the composer's contents: clears
  // the input, any selected/visual-editing components, and the preview overlay.
  // Attachments are cleared separately because their timing varies by path
  // (they must be handed to stream/queue first, then cleared).
  const clearComposerAfterSubmit = useCallback(() => {
    setInputValue("");
    setSelectedComponents([]);
    sendPreviewIframeEvent({ type: "PICKER_DEACTIVATED" });
    setVisualEditingSelectedComponent(null);
    // Clear overlays in the preview iframe
    if (previewIframeRef?.contentWindow) {
      previewIframeRef.contentWindow.postMessage(
        { type: "clear-dyad-component-overlays" },
        "*",
      );
    }
  }, [
    setInputValue,
    setSelectedComponents,
    sendPreviewIframeEvent,
    setVisualEditingSelectedComponent,
    previewIframeRef,
  ]);

  // Shared cleanup for exiting queued message editing state
  const resetEditingState = useCallback(() => {
    setEditingQueuedMessageId(null);
    clearComposerAfterSubmit();
    clearAttachments();
  }, [setEditingQueuedMessageId, clearComposerAfterSubmit, clearAttachments]);

  // Clear editing state if the edited queued message is auto-dequeued
  useEffect(() => {
    if (!editingQueuedMessageId) return;
    const stillInQueue = queuedMessages.some(
      (m) => m.id === editingQueuedMessageId,
    );
    if (!stillInQueue) {
      resetEditingState();
    }
  }, [editingQueuedMessageId, queuedMessages, resetEditingState]);

  // Track editing state in a ref for unmount cleanup
  const editingQueuedMessageIdRef = useRef(editingQueuedMessageId);
  editingQueuedMessageIdRef.current = editingQueuedMessageId;

  // Clear editing extras on unmount to avoid leaking state across navigations
  useEffect(() => {
    return () => {
      if (editingQueuedMessageIdRef.current) {
        clearAttachments();
        setSelectedComponents([]);
        setVisualEditingSelectedComponent(null);
      }
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Auto-clear pause state when queue becomes empty (Users expect that deleting
  // all queued messages returns them to normal send mode). Keep the
  // authoritative Stop policy until cancellation settles so a late submission
  // admitted by the stream machine cannot land in an unpaused queue.

  useEffect(() => {
    if (
      chatId &&
      isPaused &&
      queuedMessages.length === 0 &&
      !isCancellationRequested
    ) {
      clearPauseOnly();
    }
  }, [
    chatId,
    isPaused,
    queuedMessages.length,
    isCancellationRequested,
    clearPauseOnly,
  ]);

  // Queue management handlers
  const handleEditQueuedMessage = useCallback(
    (id: string) => {
      const msg = queuedMessages.find((m) => m.id === id);
      if (!msg) return;
      // Auto-save current edits if switching between queued messages
      if (editingQueuedMessageId && editingQueuedMessageId !== id) {
        const componentsToSave =
          selectedComponents && selectedComponents.length > 0
            ? selectedComponents
            : [];
        updateQueuedMessage(editingQueuedMessageId, {
          prompt: inputValue,
          attachments,
          selectedComponents: componentsToSave,
        });
      }
      // Load the message content into the input
      setInputValue(msg.prompt);
      // Restore attachments and selected components from the queued message
      replaceAttachments(msg.attachments ?? []);
      setSelectedComponents(msg.selectedComponents ?? []);
      sendPreviewIframeEvent({ type: "SELECTION_RESTORE_QUEUED" });
      // Reset visual editing target to avoid stale toolbar state
      setVisualEditingSelectedComponent(null);
      // Set editing mode
      setEditingQueuedMessageId(id);
    },
    [
      queuedMessages,
      editingQueuedMessageId,
      inputValue,
      attachments,
      selectedComponents,
      setInputValue,
      replaceAttachments,
      setSelectedComponents,
      setVisualEditingSelectedComponent,
      sendPreviewIframeEvent,
      updateQueuedMessage,
    ],
  );

  const handleMoveUp = useCallback(
    (id: string) => {
      const index = queuedMessages.findIndex((m) => m.id === id);
      if (index > 0) {
        reorderQueuedMessages(index, index - 1);
      }
    },
    [queuedMessages, reorderQueuedMessages],
  );

  const handleMoveDown = useCallback(
    (id: string) => {
      const index = queuedMessages.findIndex((m) => m.id === id);
      if (index >= 0 && index < queuedMessages.length - 1) {
        reorderQueuedMessages(index, index + 1);
      }
    },
    [queuedMessages, reorderQueuedMessages],
  );

  const handleDeleteQueuedMessage = useCallback(
    (id: string) => {
      // Clear editing state if deleting the message being edited
      if (editingQueuedMessageId === id) {
        resetEditingState();
      }
      return removeQueuedMessage(id);
    },
    [editingQueuedMessageId, removeQueuedMessage, resetEditingState],
  );

  const handleSubmit = async () => {
    if (
      !hasComposerPayload ||
      !chatId ||
      pendingFiles ||
      isAwaitingTurnAcceptanceRef.current
    ) {
      return;
    }

    const submittedAnnotations = chatAnnotations;
    const submittedAnnotationIds = new Set(
      submittedAnnotations.map((annotation) => annotation.id),
    );
    const hideSubmittedAnnotations = () => {
      if (submittedAnnotationIds.size === 0) return;
      setAllChatAnnotations((previous) => {
        const next = new Map(previous);
        const remaining = (next.get(chatId) ?? []).filter(
          (annotation) => !submittedAnnotationIds.has(annotation.id),
        );
        if (remaining.length === 0) next.delete(chatId);
        else next.set(chatId, remaining);
        return next;
      });
    };
    let restoredSubmittedAnnotations = false;
    const restoreSubmittedAnnotations = () => {
      if (submittedAnnotations.length === 0 || restoredSubmittedAnnotations) {
        return;
      }
      restoredSubmittedAnnotations = true;
      setAllChatAnnotations((previous) => {
        const current = previous.get(chatId) ?? [];
        const currentIds = new Set(current.map((annotation) => annotation.id));
        const missing = submittedAnnotations.filter(
          (annotation) => !currentIds.has(annotation.id),
        );
        if (missing.length === 0) return previous;
        const next = new Map(previous);
        next.set(
          chatId,
          [...missing, ...current].sort(
            (left, right) => left.createdAt - right.createdAt,
          ),
        );
        return next;
      });
    };

    if (isRecording) {
      await toggleRecording();
    }

    // Build prompt with auto-added image mentions
    const imageMentions = visibleSuccessfulImageJobs
      .map((job) => `@media:${encodeURIComponent(job.result!.fileName)}`)
      .join(" ");
    const promptWithImages = inputValue.trim()
      ? imageMentions
        ? `${inputValue} ${imageMentions}`
        : inputValue
      : imageMentions;
    const currentInput = composeChatPrompt(
      promptWithImages,
      submittedAnnotations,
    );

    if (currentInput.length > MAX_CHAT_PROMPT_CHARS) {
      showErrorToast(CHAT_PROMPT_LENGTH_LIMIT_MESSAGE);
      return;
    }

    const submittedInputValue = inputValue;
    const submittedImageJobIds = visibleSuccessfulImageJobs.map(
      (job) => job.id,
    );
    const dismissSubmittedImageJobs = () => {
      if (submittedImageJobIds.length === 0) return;
      setDismissedImageJobIds((previous) => {
        const next = new Set(previous);
        for (const jobId of submittedImageJobIds) next.add(jobId);
        return next;
      });
    };

    // Use all selected components for multi-component editing
    const componentsToSend =
      selectedComponents && selectedComponents.length > 0
        ? selectedComponents
        : [];

    // Handle editing a queued message
    if (editingQueuedMessageId) {
      updateQueuedMessage(editingQueuedMessageId, {
        prompt: currentInput,
        attachments,
        selectedComponents: componentsToSend,
      });
      hideSubmittedAnnotations();
      dismissSubmittedImageJobs();
      resetEditingState();
      return;
    }

    // Queue while actively streaming. When Stop parked the queue but the actor
    // is idle, the main actor appends this prompt and resumes FIFO. Explicit
    // Pause and step-limit pauses instead let this new turn run immediately.
    if (isStreaming) {
      const queued = queueMessage({
        prompt: currentInput,
        attachments,
        selectedComponents: componentsToSend,
      });
      if (queued) {
        // Only clear input, attachments, and components on successful queue
        hideSubmittedAnnotations();
        clearComposerAfterSubmit();
        clearAttachments();
        dismissSubmittedImageJobs();
      }
      // If queue failed, leave input/attachments intact for the user
      return;
    }

    // Clear text immediately, even when admission waits on network preflight.
    // Keep the submitted draft in this request's closure so rejection can
    // restore it without discarding anything typed while admission was pending.
    void openPreviewIfSetupRequired(appId);
    setInputValue("");
    clearSubmittedAttachments(attachments);
    dismissSubmittedImageJobs();
    let didRestoreSubmittedInput = false;
    const restoreSubmittedInput = () => {
      if (didRestoreSubmittedInput) return;
      didRestoreSubmittedInput = true;
      restoreSubmittedAttachments(attachments);
      setDismissedImageJobIds((previous) => {
        const next = new Set(previous);
        for (const jobId of submittedImageJobIds) next.delete(jobId);
        return next;
      });
      setInputValue((current) =>
        current && submittedInputValue
          ? `${submittedInputValue}\n\n${current}`
          : submittedInputValue || current,
      );
    };
    let didClearAcceptedPayload = false;
    const clearAcceptedPayload = () => {
      if (didClearAcceptedPayload) return;
      didClearAcceptedPayload = true;
      const currentComponents = store.get(selectedComponentsPreviewAtom);
      if (
        currentComponents.length === componentsToSend.length &&
        currentComponents.every(
          (component, index) => component === componentsToSend[index],
        )
      ) {
        setSelectedComponents([]);
        sendPreviewIframeEvent({ type: "PICKER_DEACTIVATED" });
        setVisualEditingSelectedComponent(null);
        if (previewIframeRef?.contentWindow) {
          previewIframeRef.contentWindow.postMessage(
            { type: "clear-dyad-component-overlays" },
            "*",
          );
        }
      }
    };
    isAwaitingTurnAcceptanceRef.current = true;
    hideSubmittedAnnotations();
    let wasAccepted = false;
    await streamMessage({
      prompt: currentInput,
      chatId,
      attachments,
      redo: false,
      showOptimisticMessage: true,
      optimisticDisplayContent: buildOptimisticChatDisplay(
        currentInput,
        apps.find((app) => app.id === appId)?.path,
        [
          ...(mediaApps.find((app) => app.appId === appId)?.files ?? []),
          ...visibleSuccessfulImageJobs.map((job) => ({
            fileName: job.result!.fileName,
            mimeType: "image/png",
          })),
        ],
      ),
      selectedComponents: componentsToSend,
      requestedChatMode: isChatModeLoading ? null : storedChatMode,
      onAccepted: () => {
        wasAccepted = true;
        isAwaitingTurnAcceptanceRef.current = false;
        clearAcceptedPayload();
      },
      onAcceptanceRejected: () => {
        isAwaitingTurnAcceptanceRef.current = false;
        restoreSubmittedInput();
        restoreSubmittedAnnotations();
      },
      onSettled: ({ success, queued }) => {
        isAwaitingTurnAcceptanceRef.current = false;
        if (queued) clearAcceptedPayload();
        if (!success && !queued && !wasAccepted) {
          restoreSubmittedInput();
          restoreSubmittedAnnotations();
        }
      },
    });
    posthog.capture("chat:submit", { chatMode });
  };

  const handleCancel = () => {
    // A ref-backed optimistic latch closes the same-render double-click window
    // before the stream actor's cancelling projection reaches React.
    if (!requestCancellation()) return;
    // Stopping is non-destructive: queued prompts are parked, never deleted.
    // `isPaused` is a transient latch (resuming, an emptied queue, or a
    // step-limit continue all clear it), so it can be false while the user
    // still has prompts they care about queued — deleting them here silently
    // lost work, including the queue restored (paused) after a restart.
    //
    // The cancel intent also tells the authoritative actor to park the queue.
    // Keeping those actions in one actor transition prevents queue revision
    // races while still parking follow-ups admitted during cancellation.
    // Always reset editing state when cancelling, regardless of pause state
    if (editingQueuedMessageId) {
      resetEditingState();
    }
    if (chatId) {
      // The stream machine reconciles the cancel with the real terminal
      // event (including cancels fired before main registered the stream).
      cancelStream();
    }
  };

  const dismissError = () => {
    setShowError(false);
  };

  // Follow-up prompts the model attached to its last reply. Hidden while a
  // pending consent or unapproved proposal still owns the composer's attention,
  // and entirely when the user has turned the setting off.
  const suggestedPromptsEnabled =
    settings?.enableSuggestedPrompts ?? DEFAULT_ENABLE_SUGGESTED_PROMPTS;
  const suggestedPrompts = useMemo(
    () =>
      suggestedPromptsEnabled
        ? selectSuggestedPrompts({
            messages,
            isStreaming,
            hasError: !!error,
            composerHasContent:
              hasComposerPayload ||
              selectedComponents.length > 0 ||
              !!pendingFiles ||
              hasPendingImageJobs ||
              isVoiceBusy,
          })
        : null,
    [
      suggestedPromptsEnabled,
      messages,
      isStreaming,
      error,
      hasComposerPayload,
      selectedComponents,
      pendingFiles,
      hasPendingImageJobs,
      isVoiceBusy,
    ],
  );
  const handleSelectSuggestedPrompt = useCallback(
    (prompt: string) => {
      if (!chatId || isStreaming || isAwaitingTurnAcceptanceRef.current) {
        return;
      }
      // Same latch as handleSubmit, so a second click before the optimistic
      // user message renders cannot queue a duplicate turn.
      isAwaitingTurnAcceptanceRef.current = true;
      const releaseLatch = () => {
        isAwaitingTurnAcceptanceRef.current = false;
      };
      void openPreviewIfSetupRequired(appId);
      void streamMessage({
        prompt,
        chatId,
        redo: false,
        showOptimisticMessage: true,
        requestedChatMode: isChatModeLoading ? null : storedChatMode,
        onAccepted: releaseLatch,
        onAcceptanceRejected: releaseLatch,
        onSettled: releaseLatch,
      });
      posthog.capture("chat:submit", { chatMode, source: "suggested_prompt" });
    },
    [
      chatId,
      isStreaming,
      appId,
      openPreviewIfSetupRequired,
      streamMessage,
      isChatModeLoading,
      storedChatMode,
      posthog,
      chatMode,
    ],
  );

  const handleNewChat = async () => {
    if (appId) {
      try {
        const newChatId = await ipc.chat.createChat({ appId });
        setSelectedChatId(newChatId);
        navigate({
          to: "/chat",
          search: { id: newChatId },
        });
        await invalidateChats();
      } catch (err) {
        showErrorToast(
          `Failed to create new chat: ${(err as Error).toString()}`,
        );
      }
    } else {
      navigate({ to: "/" });
    }
  };

  const handleApprove = async () => {
    if (!chatId || !messageId || isApproving || isRejecting || isStreaming)
      return;
    console.log(
      `Approving proposal for chatId: ${chatId}, messageId: ${messageId}`,
    );
    setIsApproving(true);
    posthog.capture("chat:approve");
    try {
      const result = await ipc.proposal.approveProposal({
        chatId,
        messageId,
      });
      if (result.extraFiles) {
        showExtraFilesToast({
          files: result.extraFiles,
          error: result.extraFilesError,
          posthog,
        });
      }
      for (const warningMessage of result.warningMessages ?? []) {
        showWarning(warningMessage);
      }
      if (!result.success) {
        setError(result.error ?? "An error occurred while approving");
      }
    } catch (err) {
      console.error("Error approving proposal:", err);
      setError((err as Error)?.message || "An error occurred while approving");
    } finally {
      setIsApproving(false);
      if (settings?.autoExpandPreviewPanel) {
        setIsPreviewOpen(true);
      }
      refreshVersions();

      // Keep same as handleReject
      refreshProposal();
      fetchChatMessages();
    }
  };

  const handleReject = async () => {
    if (!chatId || !messageId || isApproving || isRejecting || isStreaming)
      return;
    console.log(
      `Rejecting proposal for chatId: ${chatId}, messageId: ${messageId}`,
    );
    setIsRejecting(true);
    posthog.capture("chat:reject");
    try {
      await ipc.proposal.rejectProposal({
        chatId,
        messageId,
      });
    } catch (err) {
      console.error("Error rejecting proposal:", err);
      setError((err as Error)?.message || "An error occurred while rejecting");
    } finally {
      setIsRejecting(false);
      // Keep same as handleApprove
      refreshProposal();
      fetchChatMessages();
    }
  };

  if (!settings) {
    return null; // Or loading state
  }

  return (
    <>
      {error && showError && (
        <ChatErrorBox
          onDismiss={dismissError}
          error={error}
          isDyadProEnabled={isProEnabled}
          onStartNewChat={handleNewChat}
          onSwitchToBuildMode={
            isFreeProModel(selectedModel)
              ? undefined
              : () => {
                  void setChatMode("build")
                    .then(dismissError)
                    .catch(() => {});
                }
          }
        />
      )}
      {/* Display loading or error state for proposal */}
      {isProposalLoading && (
        <div className="p-4 text-sm text-muted-foreground">
          {t("loadingProposal")}
        </div>
      )}
      {proposalError && (
        <div className="p-4 text-sm text-red-600">
          {t("errorLoadingProposal", { message: proposalError.message })}
        </div>
      )}
      <div className="p-2 pt-0" data-testid="chat-input-container">
        {/* Promo cap row fused to the top of the composer */}
        {showPromo && <PromoMessage seed={promo.seed} />}
        {/* Show context limit banner above chat input for visibility */}
        {showBanner && tokenCountResult && (
          <ContextLimitBanner
            totalTokens={tokenCountResult.actualMaxTokens}
            contextWindow={tokenCountResult.contextWindow}
          />
        )}
        {/* Cancelling a turn can take a minute when the agent is mid-tool (a
            test run has to be killed and its isolation torn down). Pinned here
            rather than inline in the transcript, which scrolls away. */}
        {isCancellationRequested && (
          <CancellationBanner appId={activeChat?.appId} />
        )}
        <div
          className={cn(
            "relative flex flex-col border border-border rounded-2xl bg-(--background-lighter) transition-colors duration-200",
            "focus-within:border-primary/30 focus-within:ring-1 focus-within:ring-primary/20",
            isDraggingOver && "ring-2 ring-blue-500 border-blue-500",
            (showBanner || showPromo || isCancellationRequested) &&
              "rounded-t-none border-t-0",
          )}
          onDragOver={handleDragOver}
          onDragLeave={handleDragLeave}
          onDrop={handleDrop}
        >
          {/* Merge progress for an isolated workspace. It sits above the
              input so the textbox and toolbar don't jump as it comes and
              goes: the composer is anchored to the bottom and grows upward. */}
          <WorkspaceIntegrationStatus appId={appId} chatId={chatId} />

          {/* Show active questionnaire if exists */}
          <QuestionnaireInput />

          {chatId && <ChatAnnotationsTray chatId={chatId} />}

          {/* Show the recorded-test plan waiting on a review, if any */}
          <TestAssertionsInput />

          {/* Show todo list if there are todos for this chat */}
          {chatTodos.length > 0 && <TodoList todos={chatTodos} />}
          {/* Show consent banner if there's a pending consent request */}
          {pendingToolConsent && (
            <AgentConsentBanner
              consent={pendingToolConsent}
              queueTotal={consentsForThisChat.length}
              onDecision={(decision) =>
                decideConsent(pendingToolConsent, decision)
              }
              onClose={() => decideConsent(pendingToolConsent, "decline")}
            />
          )}
          <SubscriptionLimitBanner />
          {/* Show queued messages list */}
          {queuedMessages.length > 0 && (
            <QueuedMessagesList
              messages={queuedMessages}
              onEdit={handleEditQueuedMessage}
              onDelete={handleDeleteQueuedMessage}
              onMoveUp={handleMoveUp}
              onMoveDown={handleMoveDown}
              isStreaming={isStreaming}
              hasError={!!error}
              isPaused={isPaused}
              onPauseQueue={pauseQueue}
              onResumeQueue={resumeQueue}
              onSendNow={canSteerRunningTurn ? sendQueuedMessageNow : undefined}
            />
          )}
          {/* Show editing indicator when editing a queued message */}
          {editingQueuedMessageId && (
            <div className="border-b border-border p-2 bg-yellow-500/10 flex items-center justify-between">
              <span className="text-sm text-yellow-700 dark:text-yellow-400">
                Editing queued message
              </span>
              <button
                type="button"
                onClick={() => resetEditingState()}
                className="text-xs text-muted-foreground hover:text-foreground cursor-pointer"
              >
                Cancel
              </button>
            </div>
          )}
          {/* Only render ChatInputActions if proposal is loaded and no pending consent */}
          {!pendingToolConsent &&
            proposal &&
            proposalResult?.chatId === chatId && (
              <ChatInputActions
                proposal={proposal}
                onApprove={handleApprove}
                onReject={handleReject}
                isApprovable={
                  !isProposalLoading &&
                  !!proposal &&
                  !!messageId &&
                  !isApproving &&
                  !isRejecting &&
                  !isStreaming
                }
                isApproving={isApproving}
                isRejecting={isRejecting}
              />
            )}

          {userBudget ? (
            <VisualEditingChangesDialog
              iframeRef={
                previewIframeRef
                  ? { current: previewIframeRef }
                  : { current: null }
              }
              onReset={() => {
                // Exit component selection mode and visual editing
                setSelectedComponents([]);
                sendPreviewIframeEvent({ type: "PICKER_DEACTIVATED" });
                setVisualEditingSelectedComponent(null);
                setCurrentComponentCoordinates(null);
                setPendingVisualChanges(new Map());
                refreshAppIframe();
              }}
            />
          ) : (
            selectedComponents.length > 0 && (
              <div className="border-b border-border p-3 bg-muted/30">
                <Tooltip>
                  <TooltipTrigger
                    render={
                      <button
                        onClick={() => {
                          ipc.system.openExternalUrl("https://dyad.sh/pro");
                        }}
                        className="flex items-center gap-2 text-sm text-muted-foreground hover:text-primary transition-colors cursor-pointer"
                      />
                    }
                  >
                    <Lock size={16} />
                    <span className="font-medium">{t("visualEditor")}</span>
                  </TooltipTrigger>
                  <TooltipContent>
                    {t("visualEditorDescription")}
                  </TooltipContent>
                </Tooltip>
              </div>
            )
          )}

          <SelectedComponentsDisplay />

          {/* Apps referenced with @app: that stay readable for this chat */}
          <ReferencedAppsBar
            chatId={chatId}
            isEnabled={isLocalAgentBackedMode(selectedMode)}
            isStreaming={isStreaming}
          />

          {/* Use the AttachmentsList component */}
          <AttachmentsList
            attachments={attachments}
            onRemove={removeAttachment}
          />

          {/* Chat image generation strip */}
          <ChatImageGenerationStrip
            onGenerateImage={handleOpenImageGenerator}
          />

          {/* Model-suggested follow-up prompts from the last reply */}
          {chatId &&
            suggestedPrompts &&
            !pendingToolConsent &&
            !disableSendButton && (
              <SuggestedPromptsStrip
                chatId={chatId}
                messageId={suggestedPrompts.messageId}
                prompts={suggestedPrompts.prompts}
                onSelect={handleSelectSuggestedPrompt}
              />
            )}

          {/* Use the DragDropOverlay component */}
          <DragDropOverlay isDraggingOver={isDraggingOver} />

          {/* Dialog for choosing attachment type */}
          <FileAttachmentTypeDialog
            pendingFiles={pendingFiles}
            onConfirm={confirmPendingFiles}
            onCancel={cancelPendingFiles}
          />

          <div className="flex items-end gap-1">
            <LexicalChatInput
              value={inputValue}
              onChange={setInputValue}
              onSubmit={handleSubmit}
              onPaste={handlePaste}
              placeholder={t("askDyadToBuild")}
              excludeCurrentApp={true}
              disableSendButton={disableSendButton}
              messageHistory={userMessageHistory}
              slashCommands={
                nativeHarnessSelected ? claudeCommands.data : undefined
              }
            />

            {/* Voice-to-text button */}
            {isProEnabled ? (
              <Tooltip>
                <TooltipTrigger
                  render={
                    <button
                      onClick={toggleRecording}
                      disabled={isTranscribing}
                      aria-label={
                        isRecording
                          ? t("stopRecording", "Stop recording")
                          : isTranscribing
                            ? t("transcribing", "Transcribing...")
                            : t("voiceToText", "Voice to text")
                      }
                      className={cn(
                        "px-2 py-2 mb-0.5 text-muted-foreground rounded-lg transition-colors duration-150 cursor-pointer disabled:cursor-default disabled:opacity-30",
                        isRecording &&
                          "text-red-500 hover:text-red-600 animate-pulse",
                        !isRecording && !isTranscribing && "hover:text-primary",
                      )}
                    />
                  }
                >
                  {isTranscribing ? (
                    <Loader2 size={20} className="animate-spin" />
                  ) : isRecording ? (
                    <MicOff size={20} />
                  ) : (
                    <Mic size={20} />
                  )}
                </TooltipTrigger>
                <TooltipContent>
                  {isRecording
                    ? t("stopRecording", "Stop recording")
                    : isTranscribing
                      ? t("transcribing", "Transcribing...")
                      : t("voiceToText", "Voice to text")}
                </TooltipContent>
              </Tooltip>
            ) : (
              <Tooltip>
                <TooltipTrigger
                  render={
                    <button
                      onClick={() =>
                        ipc.system.openExternalUrl("https://dyad.sh/pro")
                      }
                      aria-label={t("voiceToTextPro", "Voice to text (Pro)")}
                      className="px-2 py-2 mb-0.5 text-muted-foreground hover:text-primary rounded-lg transition-colors duration-150 cursor-pointer relative"
                    />
                  }
                >
                  <Mic size={20} />
                  <Lock size={10} className="absolute -top-0.5 -right-0.5" />
                </TooltipTrigger>
                <TooltipContent>
                  {t("voiceToTextRequiresPro", "Voice to text (requires Pro)")}
                </TooltipContent>
              </Tooltip>
            )}

            {isStreaming ? (
              // Cancelling is not instant — an in-flight tool has to unwind
              // first. Confirm the click here (the banner above carries the
              // reason) and refuse a second one, which would only re-abort an
              // already-aborted controller.
              <Tooltip>
                <TooltipTrigger
                  render={
                    <button
                      onClick={handleCancel}
                      disabled={isCancellationRequested}
                      aria-label={
                        isCancellationRequested
                          ? t("stoppingGeneration", "Stopping…")
                          : t("cancelGeneration")
                      }
                      className={cn(
                        "px-2 py-2 mb-0.5 mr-1 rounded-lg transition-colors duration-150",
                        isCancellationRequested
                          ? "text-amber-600 dark:text-amber-500 cursor-default"
                          : "text-muted-foreground hover:text-destructive cursor-pointer",
                      )}
                    />
                  }
                >
                  {isCancellationRequested ? (
                    <Loader2 size={20} className="animate-spin" />
                  ) : (
                    <StopCircleIcon size={20} />
                  )}
                </TooltipTrigger>
                <TooltipContent>
                  {isCancellationRequested
                    ? t("stoppingGeneration", "Stopping…")
                    : t("cancelGeneration")}
                </TooltipContent>
              </Tooltip>
            ) : (
              <Tooltip>
                <TooltipTrigger
                  render={
                    <button
                      onClick={handleSubmit}
                      disabled={!hasComposerPayload || disableSendButton}
                      aria-label={t("sendMessage")}
                      className="px-2 py-2 mb-0.5 mr-1 text-muted-foreground hover:text-primary rounded-lg transition-colors duration-150 disabled:opacity-30 disabled:hover:text-muted-foreground cursor-pointer disabled:cursor-default"
                    />
                  }
                >
                  <SendHorizontalIcon size={20} />
                </TooltipTrigger>
                <TooltipContent>{t("sendMessage")}</TooltipContent>
              </Tooltip>
            )}
          </div>
          <div className="px-2 flex items-center justify-between gap-2 pb-0.5 pt-0.5">
            <div className="flex min-w-0 flex-1 items-center">
              <ChatInputControls />
            </div>

            <div className="flex min-w-0 max-w-[40%] shrink-0 items-center gap-2">
              <WorkspaceStatusIndicator appId={appId} chatId={chatId} />
              <div className="shrink-0">
                <AuxiliaryActionsMenu
                  onFileSelect={handleFileSelect}
                  showTokenBar={showTokenBar}
                  toggleShowTokenBar={toggleShowTokenBar}
                  appId={appId ?? undefined}
                  onGenerateImage={handleOpenImageGenerator}
                />
              </div>
            </div>
          </div>
          {/* TokenBar is only displayed when showTokenBar is true */}
          {showTokenBar && <TokenBar chatId={chatId} />}
        </div>
      </div>

      {/* Image Generator Dialog */}
      <ImageGeneratorDialog
        open={imageGeneratorOpen}
        onOpenChange={setImageGeneratorOpen}
        defaultAppId={appId ?? undefined}
        source="chat"
      />
    </>
  );
}

function SuggestionButton({
  children,
  onClick,
  tooltipText,
}: {
  onClick: () => void;
  children: React.ReactNode;
  tooltipText: string | string[];
}) {
  const { isStreaming } = useStreamChat();
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <Button
            disabled={isStreaming}
            variant="outline"
            size="sm"
            onClick={onClick}
          />
        }
      >
        {children}
      </TooltipTrigger>
      <TooltipContent>
        {Array.isArray(tooltipText)
          ? tooltipText.map((line) => <div key={line}>{line}</div>)
          : tooltipText}
      </TooltipContent>
    </Tooltip>
  );
}

function SummarizeInNewChatButton() {
  const { t } = useTranslation("chat");
  const { handleSummarize } = useSummarizeInNewChat();
  return (
    <SuggestionButton
      onClick={handleSummarize}
      tooltipText={t("summarizeNewChatTip")}
    >
      {t("summarizeToNewChat")}
    </SuggestionButton>
  );
}

function RefactorFileButton({ path }: { path: string }) {
  const { t } = useTranslation("chat");
  const chatId = useAtomValue(selectedChatIdAtom);
  const { streamMessage } = useStreamChat();
  const onClick = () => {
    if (!chatId) {
      console.error("No chat id found");
      return;
    }
    streamMessage({
      prompt: t("refactorFile", { path }),
      chatId,
      redo: false,
    });
  };
  return (
    <SuggestionButton
      onClick={onClick}
      tooltipText={[t("refactorDescription"), path]}
    >
      <span className="max-w-[180px] overflow-hidden whitespace-nowrap text-ellipsis">
        {t("refactorFile", { path: path.split("/").slice(-2).join("/") })}
      </span>
    </SuggestionButton>
  );
}

function WriteCodeProperlyButton() {
  const { t } = useTranslation("chat");
  const chatId = useAtomValue(selectedChatIdAtom);
  const { streamMessage } = useStreamChat();
  const onClick = () => {
    if (!chatId) {
      console.error("No chat id found");
      return;
    }
    streamMessage({
      prompt: `Write the code in the previous message in the correct format using \`<dyad-write>\` tags!`,
      chatId,
      redo: false,
    });
  };
  return (
    <SuggestionButton
      onClick={onClick}
      tooltipText={t("writeCodeProperlyDescription")}
    >
      {t("writeCodeProperly")}
    </SuggestionButton>
  );
}

function RebuildButton() {
  const { t } = useTranslation("chat");
  const { restartApp } = useRunApp();
  const posthog = usePostHog();
  const selectedAppId = useAtomValue(selectedAppIdAtom);

  const onClick = useCallback(async () => {
    if (!selectedAppId) return;

    posthog.capture("action:rebuild");
    await restartApp({ removeNodeModules: true });
  }, [selectedAppId, posthog, restartApp]);

  return (
    <SuggestionButton
      onClick={onClick}
      tooltipText={t("rebuildAppDescription")}
    >
      {t("rebuildApp")}
    </SuggestionButton>
  );
}

function RestartButton() {
  const { t } = useTranslation("chat");
  const { restartApp } = useRunApp();
  const posthog = usePostHog();
  const selectedAppId = useAtomValue(selectedAppIdAtom);

  const onClick = useCallback(async () => {
    if (!selectedAppId) return;

    posthog.capture("action:restart");
    await restartApp();
  }, [selectedAppId, posthog, restartApp]);

  return (
    <SuggestionButton
      onClick={onClick}
      tooltipText={t("restartAppDescription")}
    >
      {t("restartApp")}
    </SuggestionButton>
  );
}

function RefreshButton() {
  const { t } = useTranslation("chat");
  const { refreshAppIframe } = useRunApp();
  const posthog = usePostHog();

  const onClick = useCallback(() => {
    posthog.capture("action:refresh");
    refreshAppIframe();
  }, [posthog, refreshAppIframe]);

  return (
    <SuggestionButton
      onClick={onClick}
      tooltipText={t("refreshAppDescription")}
    >
      {t("refreshApp")}
    </SuggestionButton>
  );
}

function KeepGoingButton() {
  const { t } = useTranslation("chat");
  const { streamMessage } = useStreamChat();
  const chatId = useAtomValue(selectedChatIdAtom);
  const onClick = () => {
    if (!chatId) {
      console.error("No chat id found");
      return;
    }
    streamMessage({
      prompt: "Keep going",
      chatId,
    });
  };
  return (
    <SuggestionButton onClick={onClick} tooltipText={t("keepGoing")}>
      {t("keepGoing")}
    </SuggestionButton>
  );
}

function AddTypeScriptButton() {
  const { t } = useTranslation("chat");
  const { streamMessage } = useStreamChat();
  const chatId = useAtomValue(selectedChatIdAtom);
  const onClick = () => {
    if (!chatId) {
      console.error("No chat id found");
      return;
    }
    streamMessage({
      prompt:
        "Add TypeScript to this project: install `typescript` as a dev dependency and create a lenient tsconfig (`allowJs: true`, `strict: false`) so existing JavaScript keeps working.",
      chatId,
    });
  };
  return (
    <SuggestionButton onClick={onClick} tooltipText={t("addTypeScript")}>
      {t("addTypeScript")}
    </SuggestionButton>
  );
}

export function mapActionToButton(action: SuggestedAction) {
  switch (action.id) {
    case "summarize-in-new-chat":
      return <SummarizeInNewChatButton />;
    case "refactor-file":
      return <RefactorFileButton path={action.path} />;
    case "write-code-properly":
      return <WriteCodeProperlyButton />;
    case "rebuild":
      return <RebuildButton />;
    case "restart":
      return <RestartButton />;
    case "refresh":
      return <RefreshButton />;
    case "keep-going":
      return <KeepGoingButton />;
    case "add-typescript":
      return <AddTypeScriptButton />;
    default:
      console.error(`Unsupported action: ${action.id}`);
      return (
        <Button variant="outline" size="sm" disabled key={action.id}>
          Unsupported: {action.id}
        </Button>
      );
  }
}

function ActionProposalActions({ proposal }: { proposal: ActionProposal }) {
  return (
    <div className="border-b border-border p-2 pb-0 flex items-center justify-between">
      <div className="flex items-center space-x-2 overflow-x-auto pb-2">
        {proposal.actions.map((action) => mapActionToButton(action))}
      </div>
    </div>
  );
}

interface ChatInputActionsProps {
  proposal: Proposal;
  onApprove: () => void;
  onReject: () => void;
  isApprovable: boolean; // Can be used to enable/disable buttons
  isApproving: boolean; // State for approving
  isRejecting: boolean; // State for rejecting
}

// Update ChatInputActions to accept props
function ChatInputActions({
  proposal,
  onApprove,
  onReject,
  isApprovable,
  isApproving,
  isRejecting,
}: ChatInputActionsProps) {
  const { t } = useTranslation("chat");
  const [isDetailsVisible, setIsDetailsVisible] = useState(false);

  if (proposal.type === "tip-proposal") {
    return <div>{t("tipProposal")}</div>;
  }
  if (proposal.type === "action-proposal") {
    return <ActionProposalActions proposal={proposal}></ActionProposalActions>;
  }

  // Split files into server functions and other files - only for CodeProposal
  const serverFunctions =
    proposal.filesChanged?.filter((f: FileChange) => f.isServerFunction) ?? [];
  const otherFilesChanged =
    proposal.filesChanged?.filter((f: FileChange) => !f.isServerFunction) ?? [];

  function formatTitle({
    title,
    isDetailsVisible,
  }: {
    title: string;
    isDetailsVisible: boolean;
  }) {
    if (isDetailsVisible) {
      return title;
    }
    return title.slice(0, 60) + "...";
  }

  return (
    <div className="border-b border-border">
      <div className="p-2">
        {/* Row 1: Title, Expand Icon, and Security Chip */}
        <div className="flex items-center gap-2 mb-1">
          <button
            className="flex flex-col text-left text-sm hover:bg-muted p-1 rounded justify-start w-full"
            onClick={() => setIsDetailsVisible(!isDetailsVisible)}
          >
            <div className="flex items-center">
              {isDetailsVisible ? (
                <ChevronUp size={16} className="mr-1 flex-shrink-0" />
              ) : (
                <ChevronDown size={16} className="mr-1 flex-shrink-0" />
              )}
              <span className="font-medium">
                {formatTitle({ title: proposal.title, isDetailsVisible })}
              </span>
            </div>
            <div className="text-xs text-muted-foreground ml-6">
              <ProposalSummary
                sqlQueries={proposal.sqlQueries}
                serverFunctions={serverFunctions}
                packagesAdded={proposal.packagesAdded}
                filesChanged={otherFilesChanged}
              />
            </div>
          </button>
          {proposal.securityRisks.length > 0 && (
            <span className="bg-red-100 text-red-700 text-xs font-medium px-2 py-0.5 rounded-full flex-shrink-0">
              {t("securityRisksFound")}
            </span>
          )}
        </div>

        {/* Row 2: Buttons and Toggle */}
        <div className="flex items-center justify-start space-x-2">
          <Button
            className="px-8"
            size="sm"
            variant="outline"
            onClick={onApprove}
            disabled={!isApprovable || isApproving || isRejecting}
            data-testid="approve-proposal-button"
          >
            {isApproving ? (
              <Loader2 size={16} className="mr-1 animate-spin" />
            ) : (
              <Check size={16} className="mr-1" />
            )}
            {t("approve")}
          </Button>
          <Button
            className="px-8"
            size="sm"
            variant="outline"
            onClick={onReject}
            disabled={!isApprovable || isApproving || isRejecting}
            data-testid="reject-proposal-button"
          >
            {isRejecting ? (
              <Loader2 size={16} className="mr-1 animate-spin" />
            ) : (
              <X size={16} className="mr-1" />
            )}
            {t("reject")}
          </Button>
        </div>
      </div>

      <div className="overflow-y-auto max-h-[calc(100vh-300px)]">
        {isDetailsVisible && (
          <div className="p-3 border-t border-border bg-muted/50 text-sm">
            {!!proposal.securityRisks.length && (
              <div className="mb-3">
                <h4 className="font-semibold mb-1">{t("securityRisks")}</h4>
                <ul className="space-y-1">
                  {proposal.securityRisks.map((risk, index) => (
                    <li key={index} className="flex items-start space-x-2">
                      {risk.type === "warning" ? (
                        <AlertTriangle
                          size={16}
                          className="text-yellow-500 mt-0.5 flex-shrink-0"
                        />
                      ) : (
                        <AlertOctagon
                          size={16}
                          className="text-red-500 mt-0.5 flex-shrink-0"
                        />
                      )}
                      <div>
                        <span className="font-medium">{risk.title}:</span>{" "}
                        <span>{risk.description}</span>
                      </div>
                    </li>
                  ))}
                </ul>
              </div>
            )}

            {proposal.sqlQueries?.length > 0 && (
              <div className="mb-3">
                <h4 className="font-semibold mb-1">{t("sqlQueries")}</h4>
                <ul className="space-y-2">
                  {proposal.sqlQueries.map((query, index) => (
                    <SqlQueryItem key={index} query={query} />
                  ))}
                </ul>
              </div>
            )}

            {proposal.packagesAdded?.length > 0 && (
              <div className="mb-3">
                <h4 className="font-semibold mb-1">{t("packagesAdded")}</h4>
                <ul className="space-y-1">
                  {proposal.packagesAdded.map((pkg, index) => (
                    <li
                      key={index}
                      className="flex items-center space-x-2"
                      onClick={() => {
                        ipc.system.openExternalUrl(getNpmPackagePageUrl(pkg));
                      }}
                    >
                      <Package
                        size={16}
                        className="text-muted-foreground flex-shrink-0"
                      />
                      <span className="cursor-pointer text-blue-500 hover:text-blue-700 dark:text-blue-400 dark:hover:text-blue-300">
                        {pkg}
                      </span>
                    </li>
                  ))}
                </ul>
              </div>
            )}

            {serverFunctions.length > 0 && (
              <div className="mb-3">
                <h4 className="font-semibold mb-1">
                  {t("serverFunctionsChanged")}
                </h4>
                <ul className="space-y-1">
                  {serverFunctions.map((file: FileChange, index: number) => (
                    <li key={index} className="flex items-center space-x-2">
                      {getIconForFileChange(file)}
                      <span
                        title={file.path}
                        className="truncate cursor-default"
                      >
                        {file.name}
                      </span>
                      <span className="text-muted-foreground text-xs truncate">
                        - {file.summary}
                      </span>
                    </li>
                  ))}
                </ul>
              </div>
            )}

            {otherFilesChanged.length > 0 && (
              <div>
                <h4 className="font-semibold mb-1">{t("filesChanged")}</h4>
                <ul className="space-y-1">
                  {otherFilesChanged.map((file: FileChange, index: number) => (
                    <li key={index} className="flex items-center space-x-2">
                      {getIconForFileChange(file)}
                      <span
                        title={file.path}
                        className="truncate cursor-default"
                      >
                        {file.name}
                      </span>
                      <span className="text-muted-foreground text-xs truncate">
                        - {file.summary}
                      </span>
                    </li>
                  ))}
                </ul>
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  );
}

function getIconForFileChange(file: FileChange) {
  switch (file.type) {
    case "write":
      return (
        <FileText size={16} className="text-muted-foreground flex-shrink-0" />
      );
    case "rename":
      return (
        <SendToBack size={16} className="text-muted-foreground flex-shrink-0" />
      );
    case "delete":
      return (
        <FileX size={16} className="text-muted-foreground flex-shrink-0" />
      );
  }
}

// Proposal summary component to show counts of changes
function ProposalSummary({
  sqlQueries = [],
  serverFunctions = [],
  packagesAdded = [],
  filesChanged = [],
}: {
  sqlQueries?: Array<SqlQuery>;
  serverFunctions?: FileChange[];
  packagesAdded?: string[];
  filesChanged?: FileChange[];
}) {
  const { t } = useTranslation("chat");

  // If no changes, show a simple message
  if (
    !sqlQueries.length &&
    !serverFunctions.length &&
    !packagesAdded.length &&
    !filesChanged.length
  ) {
    return <span>{t("noChanges")}</span>;
  }

  // Build parts array with only the segments that have content
  const parts: string[] = [];

  if (sqlQueries.length) {
    parts.push(
      `${sqlQueries.length} SQL ${sqlQueries.length === 1 ? "query" : "queries"}`,
    );
  }

  if (serverFunctions.length) {
    parts.push(
      `${serverFunctions.length} Server ${serverFunctions.length === 1 ? "Function" : "Functions"}`,
    );
  }

  if (packagesAdded.length) {
    parts.push(
      `${packagesAdded.length} ${packagesAdded.length === 1 ? "package" : "packages"}`,
    );
  }

  if (filesChanged.length) {
    parts.push(
      `${filesChanged.length} ${filesChanged.length === 1 ? "file" : "files"}`,
    );
  }

  // Join all parts with separator
  return <span>{parts.join(" | ")}</span>;
}

// SQL Query item with expandable functionality
function SqlQueryItem({ query }: { query: SqlQuery }) {
  const { t } = useTranslation("chat");
  const [isExpanded, setIsExpanded] = useState(false);

  const queryContent = query.content;
  const queryDescription = query.description;
  const sqlMutatesSchema = useMemo(
    () => doesSqlMutateSchema(queryContent),
    [queryContent],
  );
  const sqlDeletesData = useMemo(
    () => doesSqlDeleteData(queryContent),
    [queryContent],
  );

  return (
    <li
      className="bg-(--background-lightest) hover:bg-(--background-lighter) rounded-lg px-3 py-2 border border-border cursor-pointer"
      onClick={() => setIsExpanded(!isExpanded)}
    >
      <div className="flex items-center justify-between">
        <div className="flex items-center gap-2">
          <Database size={16} className="text-muted-foreground flex-shrink-0" />
          <span className="text-sm font-medium">
            {queryDescription || t("sqlQuery")}
          </span>
          {sqlMutatesSchema && (
            <span className="inline-flex items-center gap-1 text-xs font-medium text-amber-700 dark:text-amber-400">
              <AlertTriangle className="h-3.5 w-3.5 flex-shrink-0" />
              {t("changesDatabaseSchema")}
            </span>
          )}
          {sqlDeletesData && (
            <span className="inline-flex items-center gap-1 text-xs font-medium text-red-700 dark:text-red-400">
              <AlertTriangle className="h-3.5 w-3.5 flex-shrink-0" />
              {t("destructiveDataChange")}
            </span>
          )}
        </div>
        <div>
          {isExpanded ? (
            <ChevronsDownUp size={18} className="text-muted-foreground" />
          ) : (
            <ChevronsUpDown size={18} className="text-muted-foreground" />
          )}
        </div>
      </div>
      {isExpanded && (
        <div className="mt-2 text-xs max-h-[200px] overflow-auto">
          <CodeHighlight className="language-sql ">
            {queryContent}
          </CodeHighlight>
        </div>
      )}
    </li>
  );
}
