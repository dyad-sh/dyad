import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { createStore, Provider } from "jotai";
import { beforeEach, describe, expect, it, vi } from "vitest";
import en from "@/i18n/locales/en/chat.json";
import type { ChatWorkspaceStatus } from "@/ipc/types";
import {
  NpmWorktreeDiskBanner,
  PNPM_INSTALL_URL,
} from "./NpmWorktreeDiskBanner";

const state = vi.hoisted(() => ({
  statuses: new Map<string, ChatWorkspaceStatus>(),
  openExternalUrl: vi.fn(),
  showError: vi.fn(),
}));

vi.mock("react-i18next", () => ({
  useTranslation: () => ({
    t: (key: string) =>
      en.workspace[key.replace("workspace.", "") as keyof typeof en.workspace],
  }),
}));

vi.mock("@/hooks/useChatWorkspace", () => ({
  useChatWorkspaceStatus: (
    appId: number | null,
    chatId: number | undefined,
  ) => ({
    data: state.statuses.get(`${appId}:${chatId}`),
  }),
}));

vi.mock("@/ipc/types", () => ({
  ipc: { system: { openExternalUrl: state.openExternalUrl } },
}));

vi.mock("@/lib/toast", () => ({ showError: state.showError }));

function isolated({
  appId = 1,
  chatId = 7,
  packageManager,
}: {
  appId?: number;
  chatId?: number;
  packageManager: ChatWorkspaceStatus["packageManager"];
}): ChatWorkspaceStatus {
  return {
    chatId,
    appId,
    kind: "isolated",
    branch: `dyad/chat-${chatId}`,
    targetBranch: "main",
    workspaceId: chatId,
    runtimeAppId: 1_000_000_000 + chatId,
    writableTurnRunning: false,
    hasUnmergedWork: false,
    packageManager,
    integration: null,
  };
}

function setStatus(status: ChatWorkspaceStatus) {
  state.statuses.set(`${status.appId}:${status.chatId}`, status);
}

function renderBanner(
  store = createStore(),
  { appId = 1, chatId = 7 }: { appId?: number; chatId?: number } = {},
) {
  return render(
    <Provider store={store}>
      <NpmWorktreeDiskBanner appId={appId} chatId={chatId} />
    </Provider>,
  );
}

describe("NpmWorktreeDiskBanner", () => {
  beforeEach(() => {
    state.statuses.clear();
    state.openExternalUrl.mockReset().mockResolvedValue(undefined);
    state.showError.mockReset();
  });

  it("advises pnpm for a worktree that installs with npm", () => {
    setStatus(isolated({ packageManager: "npm" }));
    renderBanner();
    expect(
      screen.getByTestId("npm-worktree-disk-banner").textContent,
    ).toContain(en.workspace.npmDiskBannerMessage);
    fireEvent.click(
      screen.getByRole("button", { name: en.workspace.npmDiskBannerAction }),
    );
    expect(state.openExternalUrl).toHaveBeenCalledWith(PNPM_INSTALL_URL);
  });

  it("stays hidden for pnpm worktrees", () => {
    setStatus(isolated({ packageManager: "pnpm" }));
    renderBanner();
    expect(screen.queryByTestId("npm-worktree-disk-banner")).toBeNull();
  });

  it("stays dismissed for the app's other chats, but not for other apps", () => {
    setStatus(isolated({ chatId: 7, packageManager: "npm" }));
    setStatus(isolated({ chatId: 8, packageManager: "npm" }));
    setStatus(isolated({ appId: 2, chatId: 9, packageManager: "npm" }));
    const store = createStore();

    const first = renderBanner(store, { chatId: 7 });
    fireEvent.click(
      screen.getByRole("button", { name: en.workspace.npmDiskBannerDismiss }),
    );
    expect(screen.queryByTestId("npm-worktree-disk-banner")).toBeNull();
    first.unmount();

    const sibling = renderBanner(store, { chatId: 8 });
    expect(screen.queryByTestId("npm-worktree-disk-banner")).toBeNull();
    sibling.unmount();

    renderBanner(store, { appId: 2, chatId: 9 });
    expect(screen.getByTestId("npm-worktree-disk-banner")).toBeTruthy();
  });

  it("reports a failed pnpm link without an unhandled rejection", async () => {
    state.openExternalUrl.mockRejectedValue(
      new Error("Could not open browser"),
    );
    setStatus(isolated({ packageManager: "npm" }));
    renderBanner();
    fireEvent.click(
      screen.getByRole("button", { name: en.workspace.npmDiskBannerAction }),
    );
    await waitFor(() =>
      expect(state.showError).toHaveBeenCalledWith(
        en.workspace.npmDiskBannerLinkFailed,
      ),
    );
  });
});
