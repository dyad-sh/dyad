import { act, renderHook, waitFor } from "@testing-library/react";
import {
  onlineManager,
  QueryClient,
  QueryClientProvider,
} from "@tanstack/react-query";
import { useState, type PropsWithChildren } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ChatWorkspaceStatus } from "@/ipc/types";
import { queryKeys } from "@/lib/queryKeys";

const { getChatWorkspaceStatus, getAppWorkspaceOverview, getUndoBlockReason } =
  vi.hoisted(() => ({
    getChatWorkspaceStatus: vi.fn(),
    getAppWorkspaceOverview: vi.fn(),
    getUndoBlockReason: vi.fn(),
  }));

vi.mock("@/ipc/types", () => ({
  ipc: {
    workspace: {
      getChatWorkspaceStatus,
      getAppWorkspaceOverview,
      getUndoBlockReason,
    },
  },
}));

import {
  useAppWorkspaceOverview,
  useChatWorkspaceStatus,
  useWorkspaceUndoBlockReason,
} from "./useChatWorkspace";

const STATUS = {
  chatId: 7,
  appId: 1,
  kind: "isolated",
  branch: "dyad/chat-7",
  targetBranch: "main",
  workspaceId: 3,
  runtimeAppId: 1_000_000_003,
  writableTurnRunning: false,
  hasUnmergedWork: false,
  packageManager: null,
  integration: null,
} satisfies ChatWorkspaceStatus;

function wrapper({ children }: PropsWithChildren) {
  const [client] = useState(() => new QueryClient());
  return <QueryClientProvider client={client}>{children}</QueryClientProvider>;
}

function renderStatus(appId: number) {
  return renderHook(() => useChatWorkspaceStatus(appId, 7), { wrapper });
}

describe("useChatWorkspaceStatus", () => {
  beforeEach(() => {
    onlineManager.setOnline(true);
    getChatWorkspaceStatus.mockReset();
    getChatWorkspaceStatus.mockResolvedValue(STATUS);
  });

  afterEach(() => {
    onlineManager.setOnline(true);
  });

  it("returns the chat's workspace for its own app", async () => {
    const { result } = renderStatus(1);
    await waitFor(() => expect(result.current.data).toEqual(STATUS));
  });

  it("hides a workspace that belongs to another app", async () => {
    // During navigation the selected chat can still be the previous app's.
    const { result } = renderStatus(2);
    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(result.current.data).toBeUndefined();
    expect(result.current.isLoading).toBe(false);
  });
});

describe("workspace lookups while offline", () => {
  afterEach(() => {
    onlineManager.setOnline(true);
  });

  it("refreshes the selected turn's Undo eligibility when another commit lands", async () => {
    onlineManager.setOnline(false);
    const client = new QueryClient();
    getUndoBlockReason.mockResolvedValueOnce(null);
    const { result, unmount } = renderHook(
      () => useWorkspaceUndoBlockReason(1, 7, 20),
      {
        wrapper: ({ children }) => (
          <QueryClientProvider client={client}>{children}</QueryClientProvider>
        ),
      },
    );
    await waitFor(() => expect(result.current.data).toBeNull());
    expect(getUndoBlockReason).toHaveBeenCalledWith({
      chatId: 7,
      fromUserMessageId: 20,
    });
    const reason =
      "Newer changes have landed on main since this response was merged.";
    getUndoBlockReason.mockResolvedValue(reason);
    await act(() =>
      client.invalidateQueries({
        queryKey: queryKeys.versions.list({ appId: 1 }),
      }),
    );
    await waitFor(() => expect(result.current.data).toBe(reason));
    unmount();
    client.clear();
  });

  // Both are local IPC: a paused query would leave the preview on the app's
  // folder instead of the chat's worktree.
  it("answers a fresh mount while the network is offline", async () => {
    onlineManager.setOnline(false);
    getChatWorkspaceStatus.mockResolvedValue(STATUS);
    getAppWorkspaceOverview.mockResolvedValue({ appId: 1 });

    const status = renderStatus(1);
    const overview = renderHook(() => useAppWorkspaceOverview(1), {
      wrapper,
    });

    await waitFor(() => expect(status.result.current.data).toEqual(STATUS));
    await waitFor(() =>
      expect(overview.result.current.data).toEqual({ appId: 1 }),
    );
  });
});
