import React, {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { useAtom, useAtomValue, useSetAtom } from "jotai";
import { Button } from "@/components/ui/button";
import { AlertCircle, Check, FileText } from "lucide-react";
import { VanillaMarkdownParser } from "@/components/chat/DyadMarkdownParser";
import {
  clearPlanAnnotations,
  planAcceptInNewChatByChatIdAtom,
  planAnnotationsAtom,
} from "@/atoms/planAtoms";
import { previewModeAtom, selectedAppIdAtom } from "@/atoms/appAtoms";
import { selectedChatIdAtom } from "@/atoms/chatAtoms";
import { useStreamChat } from "@/hooks/useStreamChat";
import { usePlan } from "@/hooks/usePlan";
import { planFileName } from "@/lib/planFileName";
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import { useChatMode } from "@/hooks/useChatMode";
import { useLoadedPlanFile, usePlanDocument } from "@/hooks/usePlanDocument";
import { showError } from "@/lib/toast";
import { sha256Hex } from "@/lib/browser_hash";
import { serializePlanDocument } from "@/plan_handoff/transport";
import {
  usePlanHandoff,
  usePlanHandoffState,
} from "@/plan_handoff/usePlanHandoff";
import { SelectionCommentButton } from "./plan/SelectionCommentButton";
import { CommentsFloatingButton } from "./plan/CommentsFloatingButton";
import { CommentPopover } from "./plan/CommentPopover";
import {
  applyPlanAnnotationHighlights,
  clearPlanAnnotationHighlights,
} from "./plan/planAnnotationDom";

export const PlanPanel: React.FC = () => {
  const chatId = useAtomValue(selectedChatIdAtom);
  const appId = useAtomValue(selectedAppIdAtom);
  const planData = usePlanDocument(chatId);
  const loadedPlanFile = useLoadedPlanFile(chatId);
  const handoff = usePlanHandoffState(chatId);
  const document = planData ? serializePlanDocument(planData) : null;
  const [version, setVersion] = useState<{
    document: string;
    hash: string;
  } | null>(null);
  useEffect(() => {
    let active = true;
    if (document)
      void sha256Hex(document).then((hash) => {
        if (active) setVersion({ document, hash });
      });
    return () => {
      active = false;
    };
  }, [document]);
  const sameVersion =
    version?.document === document && version?.hash === handoff.planVersion;
  const handoffFailure =
    handoff.phase === "failed" && (!handoff.planVersion || sameVersion)
      ? (handoff.failure ?? "Plan implementation could not be started.")
      : null;
  const isAccepted =
    sameVersion &&
    handoff.phase !== "idle" &&
    handoff.phase !== "failed" &&
    handoff.phase !== "cancelled";
  const previewMode = useAtomValue(previewModeAtom);
  const setPreviewMode = useSetAtom(previewModeAtom);
  const { streamMessage, isStreaming } = useStreamChat();
  const { savedPlan } = usePlan();
  const { selectedMode } = useChatMode(chatId);
  const { acceptPlan } = usePlanHandoff();

  const annotations = useAtomValue(planAnnotationsAtom);
  const planContentRef = useRef<HTMLDivElement>(null);
  const scrollContainerRef = useRef<HTMLDivElement>(null);

  const currentPlan = planData?.content ?? null;
  const currentTitle = planData?.title ?? null;
  const currentSummary = planData?.summary ?? null;
  // A persisted plan only counts as accepted once its status says so. Drafts
  // are persisted too (so they survive a restart) but must still offer the
  // accept buttons. We also require the saved-plan content to match what's
  // currently displayed: after a chat receives a newer draft, the cached
  // savedPlan may still report "accepted" for older content, and we must not
  // keep hiding the accept buttons for the new draft.
  const isAcceptedPlan =
    savedPlan != null &&
    savedPlan.status === "accepted" &&
    savedPlan.content === currentPlan &&
    savedPlan.title === currentTitle &&
    (savedPlan.summary ?? null) === (currentSummary ?? null);

  // If there's no plan content, switch back to preview mode
  useEffect(() => {
    if (!currentPlan && previewMode === "plan") {
      setPreviewMode("preview");
    }
  }, [currentPlan, previewMode, setPreviewMode]);

  const setAnnotations = useSetAtom(planAnnotationsAtom);
  const [acceptInNewChatByChatId, setPlanAcceptInNewChat] = useAtom(
    planAcceptInNewChatByChatIdAtom,
  );
  const [isSubmitting, setIsSubmitting] = useState(false);
  // Remember which way the plan was accepted so the confirmation message can
  // say whether implementation continued here or started in a new chat. Derived
  // from the atom (not local state) so it survives unmount/remount, e.g. when
  // switching preview tabs.
  const acceptedInNewChat = chatId
    ? (acceptInNewChatByChatId.get(chatId) ?? null)
    : null;
  const [isSendingComments, setIsSendingComments] = useState(false);

  useEffect(() => {
    if (handoffFailure) {
      setIsSubmitting(false);
    }
  }, [handoffFailure]);

  const chatAnnotations = useMemo(
    () => (chatId ? (annotations.get(chatId) ?? []) : []),
    [chatId, annotations],
  );

  // Highlight annotated text in the plan content
  useEffect(() => {
    const container = planContentRef.current;
    if (!container) return;

    if (chatAnnotations.length === 0) {
      clearPlanAnnotationHighlights(container);
      return;
    }

    let frameId: number | null = null;
    let isApplyingHighlights = false;

    const observer = new MutationObserver(() => {
      if (isApplyingHighlights) {
        return;
      }
      scheduleHighlightRefresh();
    });

    const refreshHighlights = () => {
      observer.disconnect();
      isApplyingHighlights = true;

      try {
        clearPlanAnnotationHighlights(container);
        applyPlanAnnotationHighlights(container, chatAnnotations);
      } finally {
        isApplyingHighlights = false;
        observer.observe(container, {
          childList: true,
          subtree: true,
          characterData: true,
        });
      }
    };

    const scheduleHighlightRefresh = () => {
      if (frameId !== null) {
        cancelAnimationFrame(frameId);
      }

      frameId = requestAnimationFrame(() => {
        frameId = null;
        refreshHighlights();
      });
    };

    scheduleHighlightRefresh();
    observer.observe(container, {
      childList: true,
      subtree: true,
      characterData: true,
    });

    return () => {
      observer.disconnect();
      if (frameId !== null) {
        cancelAnimationFrame(frameId);
      }
      clearPlanAnnotationHighlights(container);
    };
  }, [chatAnnotations, currentPlan]);

  const handleSendComments = useCallback(() => {
    if (!chatId || isSendingComments) return;
    const currentAnnotations = annotations.get(chatId) ?? [];
    if (currentAnnotations.length === 0) return;

    const prompt = currentAnnotations
      .map(
        (a, i) => `**Comment ${i + 1}:**\n> ${a.selectedText}\n\n${a.comment}`,
      )
      .join("\n\n---\n\n");

    setIsSendingComments(true);
    streamMessage({
      chatId,
      prompt: `I have the following comments on the plan:\n\n${prompt}\n\nPlease update the plan based on these comments.`,
      onSettled: ({ success }) => {
        if (success) {
          setAnnotations((prev) => clearPlanAnnotations(prev, chatId));
        }
        setIsSendingComments(false);
      },
    });
  }, [chatId, isSendingComments, annotations, streamMessage, setAnnotations]);

  const handleAccept = (useNewChat: boolean) => {
    if (!chatId || !appId) return;
    if (!handoffFailure && selectedMode !== "plan") return;
    if (isSubmitting) return;
    setIsSubmitting(true);

    // The host handoff consumes this destination alongside the displayed
    // immutable plan version; no model-generated approval turn is needed.
    setPlanAcceptInNewChat((prev) => {
      const next = new Map(prev);
      next.set(chatId, useNewChat);
      return next;
    });

    void acceptPlan({ chatId, appId })
      .catch((error) => {
        showError(error);
      })
      .finally(() => {
        setIsSubmitting(false);
      });
  };

  // Don't render anything if there's no plan - effect will switch to preview mode
  if (!currentPlan) {
    return null;
  }

  return (
    <div className="h-full flex flex-col">
      <div className="flex-1 overflow-hidden">
        <div
          className="relative h-full overflow-y-auto p-4"
          ref={scrollContainerRef}
        >
          {chatId && (
            <CommentsFloatingButton
              chatId={chatId}
              annotations={chatAnnotations}
              onSendComments={handleSendComments}
              isSending={isSendingComments}
            />
          )}
          <div className="border rounded-lg bg-card">
            <div className="px-4 py-3 border-b">
              <div className="flex items-center gap-2">
                <FileText className="text-blue-500" size={20} />
                <h2 className="text-lg font-semibold">
                  {currentTitle || "Implementation Plan"}
                </h2>
                {chatId != null && (
                  <Tooltip>
                    <TooltipTrigger className="text-xs text-muted-foreground whitespace-nowrap">
                      Plan #{chatId}
                    </TooltipTrigger>
                    <TooltipContent>
                      {planFileName(
                        chatId,
                        savedPlan ?? null,
                        currentPlan,
                        loadedPlanFile,
                      )}
                    </TooltipContent>
                  </Tooltip>
                )}
              </div>
              {currentSummary && (
                <p className="text-sm text-muted-foreground mt-1">
                  {currentSummary}
                </p>
              )}
            </div>
            <div className="p-4">
              <div
                ref={planContentRef}
                data-testid="plan-content"
                className="prose dark:prose-invert prose-sm max-w-none"
              >
                <VanillaMarkdownParser content={currentPlan} />
              </div>
            </div>
          </div>
        </div>
      </div>
      {chatId && (
        <>
          <SelectionCommentButton
            key={chatId}
            containerRef={planContentRef}
            scrollRef={scrollContainerRef}
            chatId={chatId}
            chatAnnotations={chatAnnotations}
          />
          <CommentPopover
            containerRef={planContentRef}
            scrollRef={scrollContainerRef}
            chatId={chatId}
            annotations={chatAnnotations}
          />
        </>
      )}

      <div className="border-t p-4 space-y-4 bg-background">
        {handoffFailure ? (
          <div className="flex flex-col gap-2">
            <div className="flex items-start gap-2 text-red-700 dark:text-red-300">
              <AlertCircle size={16} className="mt-0.5 shrink-0" />
              <span className="text-sm font-medium">
                Failed to start implementation: {handoffFailure}
              </span>
            </div>
            <Button
              onClick={() => handleAccept(true)}
              disabled={isStreaming || isSubmitting}
              className="w-full"
              data-testid="accept-plan-new-chat"
            >
              <Check size={16} className="mr-2" />
              Retry in a new chat
            </Button>
            <Button
              onClick={() => handleAccept(false)}
              disabled={isStreaming || isSubmitting}
              variant="outline"
              className="w-full"
              data-testid="accept-plan-continue-here"
            >
              <Check size={16} className="mr-2" />
              Retry in this chat
            </Button>
          </div>
        ) : isAccepted || isAcceptedPlan ? (
          <div className="flex items-center gap-2 text-green-700 dark:text-green-300">
            <Check size={16} />
            <span className="text-sm font-medium">
              {acceptedInNewChat === null
                ? // After a restart the in-memory choice is lost, so we can't
                  // say whether implementation started here or in a new chat.
                  "Plan accepted"
                : acceptedInNewChat === false
                  ? "Plan accepted — implementation started in this chat"
                  : "Plan accepted — implementation started in a new chat"}
            </span>
          </div>
        ) : (
          <div className="flex flex-col gap-2">
            <Button
              onClick={() => handleAccept(true)}
              disabled={isStreaming || isSubmitting}
              className="w-full"
              data-testid="accept-plan-new-chat"
            >
              <Check size={16} className="mr-2" />
              Accept plan and start a new chat
            </Button>
            <Button
              onClick={() => handleAccept(false)}
              disabled={isStreaming || isSubmitting}
              variant="outline"
              className="w-full"
              data-testid="accept-plan-continue-here"
            >
              Accept plan and continue here
            </Button>
          </div>
        )}
      </div>
    </div>
  );
};
