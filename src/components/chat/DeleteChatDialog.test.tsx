import { afterEach, expect, it, vi } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";
import { DeleteChatDialog } from "./DeleteChatDialog";

const workspace = vi.hoisted(() => ({
  lookup: vi.fn(),
  result: {} as {
    data?: {
      hasUnmergedWork: boolean;
      branch: string | null;
      targetBranch: string | null;
    };
    isError?: boolean;
  },
}));
vi.mock("@/hooks/useChatWorkspace", () => ({
  useChatWorkspaceStatus: (appId: number | null, chatId?: number) => {
    workspace.lookup(appId, chatId);
    return workspace.result;
  },
}));
vi.mock("react-i18next", () => ({
  useTranslation: () => ({
    t: (key: string, values?: Record<string, string>) =>
      values ? `${key} ${JSON.stringify(values)}` : key,
  }),
}));

afterEach(() => {
  cleanup();
  workspace.lookup.mockReset();
  workspace.result = {};
});

function renderDialog() {
  return render(
    <DeleteChatDialog
      isOpen
      onOpenChange={() => {}}
      onConfirmDelete={() => {}}
      chatTitle="Add email"
      chatId={7}
      appId={3}
    />,
  );
}

it("warns that deleting stops the merge when the chat's worktree has unmerged work", () => {
  workspace.result = {
    data: {
      hasUnmergedWork: true,
      branch: "dyad/chat-7",
      targetBranch: "main",
    },
  };
  renderDialog();
  expect(workspace.lookup).toHaveBeenCalledWith(3, 7);
  expect(
    screen.getByTestId("delete-chat-unmerged-warning").textContent,
  ).toContain('"branch":"dyad/chat-7"');
  expect(screen.queryByText("deleteChatNote")).toBeNull();
});

it("keeps the accepted-changes note for a chat with nothing unmerged", () => {
  workspace.result = {
    data: { hasUnmergedWork: false, branch: "main", targetBranch: null },
  };
  renderDialog();
  expect(screen.getByText("deleteChatNote")).toBeTruthy();
  expect(screen.queryByTestId("delete-chat-unmerged-warning")).toBeNull();
});

it("warns when the lookup fails and says nothing about the code while it loads", () => {
  const view = renderDialog();
  expect(screen.queryByText("deleteChatNote")).toBeNull();
  expect(screen.queryByTestId("delete-chat-unmerged-warning")).toBeNull();
  workspace.result = { isError: true };
  view.rerender(
    <DeleteChatDialog
      isOpen
      onOpenChange={() => {}}
      onConfirmDelete={() => {}}
      chatTitle="Add email"
      chatId={7}
      appId={3}
    />,
  );
  // It names no branch it does not know (never a guessed `main`).
  expect(screen.getByTestId("delete-chat-unmerged-warning").textContent).toBe(
    "deleteChatUnknownWorkNote",
  );
});
