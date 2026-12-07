import { Provider, createStore } from "jotai";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { selectedAppIdAtom } from "@/atoms/appAtoms";
import { chatMessagesByIdAtom, selectedChatIdAtom } from "@/atoms/chatAtoms";
import { OptimisticChatMessages } from "@/chat_stream/optimistic_messages";
import { MessagesList } from "./MessagesList";

const ipcMocks = vi.hoisted(() => ({
  undoTurns: vi.fn(),
  getChat: vi.fn(),
}));
vi.mock("@/ipc/types", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/ipc/types")>();
  return {
    ...actual,
    ipc: {
      ...actual.ipc,
      workspace: { ...actual.ipc.workspace, undoTurns: ipcMocks.undoTurns },
      chat: { ...actual.ipc.chat, getChat: ipcMocks.getChat },
    },
  };
});

const state = vi.hoisted(() => ({
  manager: {} as {
    optimisticMessages: OptimisticChatMessages;
    getIsStreaming?: (chatId: number) => boolean;
  },
  isStreaming: true,
  canRestore: false,
  undoBlockReason: undefined as string | null | undefined,
  workspaceStatus: undefined as
    | { chatId: number; kind: "original" | "isolated" }
    | undefined,
}));
vi.mock("@/chat_stream/ChatStreamProvider", () => ({
  useChatStreamManager: () => state.manager,
}));
vi.mock("@/hooks/useStreamChat", () => ({
  useStreamChat: () => ({
    isStreaming: state.isStreaming,
    streamMessage: vi.fn(),
  }),
}));
vi.mock("@/hooks/useVersions", () => ({
  useVersions: () => ({ refreshVersions: vi.fn() }),
}));
vi.mock("@/hooks/useVersionPreview", () => ({
  useVersionPreview: () => ({
    state: { type: "idle" },
    projection: { capabilities: { canRestore: state.canRestore } },
    sendAndWaitForMutation: vi.fn(),
  }),
}));
vi.mock("@/hooks/useSettings", () => ({
  useSettings: () => ({ settings: { isTestMode: true } }),
}));
vi.mock("@/hooks/useChatMode", () => ({
  useChatMode: (chatId: number) => ({
    chat: { appId: 1, executionBackend: chatId === 2 ? "claude-code" : "dyad" },
  }),
}));
vi.mock("@/hooks/useChatWorkspace", () => ({
  useChatWorkspaceStatus: () => ({ data: state.workspaceStatus }),
  useWorkspaceUndoBlockReason: (
    _appId: number,
    _chatId: number,
    from: number | null,
  ) => ({
    data: from === 10 ? state.undoBlockReason : undefined,
  }),
}));
vi.mock("@/hooks/useLanguageModelProviders", () => ({
  useLanguageModelProviders: () => ({
    isAnyProviderSetup: () => true,
    isProviderSetup: () => true,
  }),
}));
vi.mock("@/user_input/hooks", () => ({
  useUserInputRequests: () => new Map(),
}));
vi.mock("./ChatMessage", () => ({
  default: ({
    message,
    executionBackend,
  }: {
    message: { content: string };
    executionBackend?: string;
  }) => <div data-backend={executionBackend}>{message.content}</div>,
}));
vi.mock("@/hooks/useVersionChanges", () => ({
  useVersionChanges: () => ({ changes: [] }),
}));
vi.mock("./ExtraCommitsRevertDialog", () => ({
  ExtraCommitsRevertDialog: () => null,
}));
vi.mock("../SetupBanner", () => ({
  SetupBanner: () => null,
  OpenRouterSetupBanner: () => null,
}));

afterEach(() => {
  state.isStreaming = true;
  state.canRestore = false;
  state.workspaceStatus = undefined;
  state.undoBlockReason = undefined;
});

it("uses the rendered chat during navigation before global selection catches up", () => {
  const store = createStore();
  store.set(selectedChatIdAtom, 1);
  const optimisticMessages = new OptimisticChatMessages();
  state.manager = { optimisticMessages };
  optimisticMessages.add("pending-a", { chatId: 1, prompt: "Pending in A" });
  const view = render(
    <Provider store={store}>
      <MessagesList chatId={1} messages={[]} />
    </Provider>,
  );
  expect(screen.getByText("Pending in A")).toBeTruthy();
  view.rerender(
    <Provider store={store}>
      <MessagesList
        chatId={2}
        messages={[{ id: 20, role: "user", content: "History in B" }]}
      />
    </Provider>,
  );
  expect(store.get(selectedChatIdAtom)).toBe(1);
  expect(screen.getByText("History in B").getAttribute("data-backend")).toBe(
    "claude-code",
  );
  expect(screen.queryByText("Pending in A")).toBeNull();
  view.rerender(
    <Provider store={store}>
      <MessagesList chatId={1} messages={[]} />
    </Provider>,
  );
  expect(screen.getByText("Pending in A")).toBeTruthy();
  view.unmount();
  optimisticMessages.dispose();
});

it("keeps Undo and Retry disabled until the chat's workspace is known", () => {
  const optimisticMessages = new OptimisticChatMessages();
  state.manager = { optimisticMessages };
  state.isStreaming = false;
  state.canRestore = true;
  const store = createStore();
  const chatMessages = [
    { id: 10, role: "user" as const, content: "Make it blue" },
    { id: 11, role: "assistant" as const, content: "Done" },
  ];
  const renderList = () => (
    <Provider store={store}>
      <MessagesList chatId={1} messages={chatMessages} />
    </Provider>
  );
  const isDisabled = (name: RegExp) =>
    (screen.getByRole("button", { name }) as HTMLButtonElement).disabled;

  // Not loaded, failed, or answered for another app: unknown, never the
  // app's own folder.
  const view = render(renderList());
  expect(isDisabled(/undo/i)).toBe(true);
  expect(isDisabled(/retry/i)).toBe(true);

  // Another chat's answer (the previous selection) is not this chat's.
  state.workspaceStatus = { chatId: 2, kind: "original" };
  view.rerender(renderList());
  expect(isDisabled(/undo/i)).toBe(true);

  state.workspaceStatus = { chatId: 1, kind: "original" };
  view.rerender(renderList());
  expect(isDisabled(/undo/i)).toBe(false);
  expect(isDisabled(/retry/i)).toBe(false);
  view.unmount();
  optimisticMessages.dispose();
});

it("disables the modified-files actions and explains when a merged turn is behind the target tip", () => {
  const store = createStore();
  store.set(selectedAppIdAtom, 1);
  const optimisticMessages = new OptimisticChatMessages();
  state.manager = { optimisticMessages };
  state.isStreaming = false;
  state.canRestore = true;
  state.workspaceStatus = { chatId: 1, kind: "isolated" };
  const renderList = () => (
    <Provider store={store}>
      <MessagesList
        chatId={1}
        messages={[
          { id: 10, role: "user", content: "Make it blue" },
          {
            id: 11,
            role: "assistant",
            content: "Done",
            commitHash: "worktree-commit",
          },
        ]}
      />
    </Provider>
  );
  const view = render(renderList());
  const undo = screen.getByTestId<HTMLButtonElement>("modified-files-undo");
  const retry = screen.getByTestId<HTMLButtonElement>("modified-files-retry");
  expect(undo.disabled).toBe(true);
  state.undoBlockReason = null;
  view.rerender(renderList());
  expect(undo.disabled).toBe(false);
  expect(retry.disabled).toBe(false);

  state.undoBlockReason =
    "Newer changes have landed on release since this response was merged.";
  view.rerender(renderList());
  expect(undo.disabled).toBe(true);
  expect(retry.disabled).toBe(true);
  expect(screen.getByText(state.undoBlockReason)).toBeTruthy();
  view.unmount();
  optimisticMessages.dispose();
});

it("shows the chat without the undone turn as soon as an isolated Undo finishes", async () => {
  const store = createStore();
  store.set(selectedAppIdAtom, 1);
  const optimisticMessages = new OptimisticChatMessages();
  state.manager = { optimisticMessages, getIsStreaming: () => false };
  state.isStreaming = false;
  state.canRestore = true;
  state.workspaceStatus = { chatId: 1, kind: "isolated" };
  state.undoBlockReason = null;
  const remaining = [
    { id: 8, role: "user" as const, content: "Make it red" },
    { id: 9, role: "assistant" as const, content: "Red" },
  ];
  ipcMocks.undoTurns.mockResolvedValueOnce({ undoCommit: "undo" });
  ipcMocks.getChat.mockResolvedValueOnce({ id: 1, messages: remaining });
  const view = render(
    <Provider store={store}>
      <MessagesList
        chatId={1}
        messages={[
          ...remaining,
          { id: 10, role: "user", content: "Make it blue" },
          {
            id: 11,
            role: "assistant",
            content: "Done",
            commitHash: "worktree-commit",
          },
        ]}
      />
    </Provider>,
  );
  fireEvent.click(screen.getByTestId("modified-files-undo"));
  await waitFor(() =>
    expect(store.get(chatMessagesByIdAtom).get(1)).toEqual(remaining),
  );
  expect(ipcMocks.undoTurns).toHaveBeenCalledWith({
    chatId: 1,
    fromUserMessageId: 10,
    requestIntegration: undefined,
  });
  view.unmount();
  optimisticMessages.dispose();
});
