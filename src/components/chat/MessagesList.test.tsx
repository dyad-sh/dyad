import { Provider, createStore } from "jotai";
import { render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { selectedChatIdAtom } from "@/atoms/chatAtoms";
import { OptimisticChatMessages } from "@/chat_stream/optimistic_messages";
import { MessagesList } from "./MessagesList";

const state = vi.hoisted(() => ({
  manager: {} as { optimisticMessages: OptimisticChatMessages },
  isStreaming: true,
  canRestore: false,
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
    chat: { executionBackend: chatId === 2 ? "claude-code" : "dyad" },
  }),
}));
vi.mock("@/hooks/useChatWorkspace", () => ({
  useChatWorkspaceStatus: () => ({ data: state.workspaceStatus }),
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
vi.mock("./ModifiedFilesCard", () => ({ ModifiedFilesCard: () => null }));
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
