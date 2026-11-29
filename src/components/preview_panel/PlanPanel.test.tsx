import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  chatId: 7 as number | null,
  savedPlan: null as null | {
    id: string;
    chatId: number;
    status: string;
    title: string;
    summary: string | null;
    content: string;
  },
  loadedPlanFile: undefined as
    | undefined
    | {
        id: string;
        chatId: number;
        title: string;
        summary: string | null;
        content: string;
      },
  showError: vi.fn(),
  document: {
    title: "Plan",
    content: "Implementation steps",
    summary: undefined as string | undefined,
  },
  acceptPlan: vi.fn(),
  handoffState: {
    phase: "idle",
    failure: null,
  } as { phase: string; failure: string | null },
  streamMessage: vi.fn(),
  setAcceptInNewChat: vi.fn(),
}));

vi.mock("@/lib/toast", () => ({ showError: mocks.showError }));

vi.mock("@/atoms/planAtoms", () => ({
  clearPlanAnnotations: vi.fn(),
  planAcceptInNewChatByChatIdAtom: Symbol("accept-in-new-chat"),
  planAnnotationsAtom: Symbol("annotations"),
}));
vi.mock("@/atoms/appAtoms", () => ({
  previewModeAtom: Symbol("preview-mode"),
  selectedAppIdAtom: Symbol("app-id"),
}));
vi.mock("@/atoms/chatAtoms", () => ({
  selectedChatIdAtom: Symbol("chat-id"),
}));
vi.mock("jotai", () => ({
  useAtomValue: vi.fn((atom: symbol) => {
    switch (atom.description) {
      case "chat-id":
        return mocks.chatId;
      case "app-id":
        return 3;
      case "preview-mode":
        return "plan";
      case "annotations":
        return new Map();
      default:
        return undefined;
    }
  }),
  useSetAtom: vi.fn(() => vi.fn()),
  useAtom: vi.fn(() => [new Map(), mocks.setAcceptInNewChat]),
}));
vi.mock("@/hooks/useStreamChat", () => ({
  useStreamChat: () => ({
    streamMessage: mocks.streamMessage,
    isStreaming: false,
  }),
}));
vi.mock("@/hooks/usePlan", () => ({
  usePlan: () => ({ savedPlan: mocks.savedPlan }),
}));
vi.mock("@/hooks/useChatMode", () => ({
  useChatMode: () => ({ selectedMode: "plan" }),
}));
vi.mock("@/hooks/usePlanDocument", () => ({
  usePlanDocument: () => mocks.document,
  useLoadedPlanFile: () => mocks.loadedPlanFile,
}));
vi.mock("@/plan_handoff/usePlanHandoff", () => ({
  usePlanHandoff: () => ({ acceptPlan: mocks.acceptPlan }),
  usePlanHandoffState: () => mocks.handoffState,
}));
vi.mock("@/components/chat/DyadMarkdownParser", () => ({
  VanillaMarkdownParser: ({ content }: { content: string }) => (
    <div>{content}</div>
  ),
}));
vi.mock("./plan/SelectionCommentButton", () => ({
  SelectionCommentButton: () => null,
}));
vi.mock("./plan/CommentsFloatingButton", () => ({
  CommentsFloatingButton: () => null,
}));
vi.mock("./plan/CommentPopover", () => ({
  CommentPopover: () => null,
}));
vi.mock("./plan/planAnnotationDom", () => ({
  applyPlanAnnotationHighlights: vi.fn(),
  clearPlanAnnotationHighlights: vi.fn(),
}));

import { PlanPanel } from "./PlanPanel";

async function planFileTooltip(label: string): Promise<string | null> {
  const trigger = screen.getByRole("button", { name: label });
  act(() => trigger.focus());
  const tooltip = await screen.findByText(/\.md$/);
  const text = tooltip.textContent;
  act(() => trigger.blur());
  return text;
}

describe("PlanPanel", () => {
  beforeEach(() => {
    mocks.chatId = 7;
    mocks.savedPlan = null;
    mocks.loadedPlanFile = undefined;
    mocks.acceptPlan.mockReset();
    mocks.showError.mockReset();
    mocks.handoffState.phase = "idle";
    mocks.handoffState.failure = null;
    mocks.streamMessage.mockReset();
    mocks.setAcceptInNewChat.mockReset();
  });

  it("identifies the displayed plan by its file number when switching chats", async () => {
    const { rerender } = render(<PlanPanel />);
    expect(await planFileTooltip("Plan #7")).toBe("chat-7-plan.md");

    mocks.chatId = 12;
    rerender(<PlanPanel />);
    expect(await planFileTooltip("Plan #12")).toBe("chat-12-plan.md");
    expect(screen.queryByText("Plan #7")).toBeNull();
  });

  it("names a saved legacy plan by its own file, and a newer draft by the canonical file", async () => {
    mocks.savedPlan = {
      id: "chat-7-20260101",
      chatId: 7,
      status: "draft",
      title: "Plan",
      summary: null,
      content: "Implementation steps",
    };
    const { rerender } = render(<PlanPanel />);
    expect(await planFileTooltip("Plan #7")).toBe("chat-7-20260101.md");

    mocks.savedPlan = { ...mocks.savedPlan, content: "Older steps" };
    rerender(<PlanPanel />);
    expect(await planFileTooltip("Plan #7")).toBe("chat-7-plan.md");
  });

  it("names a legacy plan by its loaded file until a new plan changes its title", async () => {
    mocks.loadedPlanFile = {
      id: "chat-7-20260101",
      chatId: 7,
      title: "Plan",
      summary: null,
      content: "Implementation steps",
    };
    const { rerender } = render(<PlanPanel />);
    expect(await planFileTooltip("Plan #7")).toBe("chat-7-20260101.md");

    mocks.loadedPlanFile = { ...mocks.loadedPlanFile, title: "Older plan" };
    rerender(<PlanPanel />);
    expect(await planFileTooltip("Plan #7")).toBe("chat-7-plan.md");
  });

  it("accepts once without asking a model to approve the plan", async () => {
    let settle!: () => void;
    mocks.acceptPlan.mockImplementation(
      () =>
        new Promise<void>((resolve) => {
          settle = resolve;
        }),
    );
    render(<PlanPanel />);
    const button = screen.getByTestId(
      "accept-plan-new-chat",
    ) as HTMLButtonElement;
    fireEvent.click(button);
    fireEvent.click(button);
    expect(button.disabled).toBe(true);
    expect(mocks.acceptPlan).toHaveBeenCalledExactlyOnceWith({
      chatId: 7,
      appId: 3,
    });
    expect(mocks.streamMessage).not.toHaveBeenCalled();
    await act(async () => settle());
    expect(button.disabled).toBe(false);
  });

  it("re-enables acceptance when a handoff retry rejects", async () => {
    mocks.handoffState.phase = "failed";
    mocks.handoffState.failure = "Previous attempt failed";
    mocks.acceptPlan.mockRejectedValue(new Error("Dispatch failed"));
    const consoleError = vi
      .spyOn(console, "error")
      .mockImplementation(() => undefined);

    render(<PlanPanel />);
    const button = screen.getByTestId(
      "accept-plan-new-chat",
    ) as HTMLButtonElement;

    fireEvent.click(button);
    expect(button.disabled).toBe(true);
    await act(async () => {
      await Promise.resolve();
    });
    expect(button.disabled).toBe(false);
    expect(mocks.showError).toHaveBeenCalledWith(
      expect.objectContaining({ message: "Dispatch failed" }),
    );

    consoleError.mockRestore();
  });
});

it("offers acceptance for a revised draft despite a recovered started handoff", async () => {
  Object.assign(mocks.handoffState, {
    phase: "started",
    failure: null,
    planVersion: "older-version",
  });
  render(<PlanPanel />);
  await act(async () => {
    await Promise.resolve();
  });
  expect(screen.getByTestId("accept-plan-continue-here")).toBeTruthy();
  expect(screen.queryByText("Plan accepted")).toBeNull();
});

it("ties recovered acceptance to the displayed content, not just the chat", async () => {
  const { sha256Hex } = await import("@/lib/browser_hash");
  const { serializePlanDocument } = await import("@/plan_handoff/transport");
  Object.assign(mocks.handoffState, {
    phase: "started",
    failure: null,
    planVersion: await sha256Hex(serializePlanDocument(mocks.document)),
  });
  const view = render(<PlanPanel />);
  await waitFor(() =>
    expect(screen.queryByTestId("accept-plan-continue-here")).toBeNull(),
  );
  expect(screen.getByText("Plan accepted")).toBeTruthy();
  mocks.document = {
    ...mocks.document,
    content: "Revised implementation steps",
  };
  view.rerender(<PlanPanel />);
  expect(screen.getByTestId("accept-plan-continue-here")).toBeTruthy();
  expect(screen.queryByText("Plan accepted")).toBeNull();
});
