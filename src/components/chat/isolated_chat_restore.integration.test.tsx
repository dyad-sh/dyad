import fs from "node:fs/promises";
import path from "node:path";
import {
  cleanup,
  fireEvent,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { expect, it } from "vitest";
import { chatWorkspaces, messages } from "@/db/schema";
import { setupHybridChatHarness } from "@/testing/hybrid_chat_harness";
import { h } from "@/testing/hybrid.setup";
import { ISOLATED_WORKSPACE_RESTORE_REASON } from "@/shared/workspace_restore";

it("disables restoring code for a chat in a worktree, shows why, and still allows a chat-only fork", async () => {
  const harness = await setupHybridChatHarness({
    electronMock: h,
    settings: { isTestMode: true },
  });
  try {
    const chatId = harness.chatId;
    // An active workspace whose folder exists is what the main process treats
    // as a chat working in an isolated workspace.
    const worktreePath = path.join(
      harness.userDataDir,
      "chat-workspaces",
      `app-${harness.appId}`,
      `chat-${chatId}`,
    );
    await fs.mkdir(worktreePath, { recursive: true });
    await harness.db.insert(chatWorkspaces).values({
      appId: harness.appId,
      chatId,
      path: worktreePath,
      branch: `dyad/chat-${chatId}`,
      targetBranch: "main",
      status: "active",
      lastIntegratedCommit: "0".repeat(40),
    });
    await harness.db.insert(messages).values([
      { chatId, role: "user", content: "Change the button" },
      { chatId, role: "assistant", content: "Changed the button." },
    ]);
    harness.mount();

    fireEvent.click(
      await screen.findByRole("button", { name: "Restore to this point" }),
    );
    const dialog = within(await screen.findByRole("alertdialog"));
    // Every restore action starts disabled until the version-preview
    // connection is ready. Once the chat-only fork is enabled, the remaining
    // disabled action is disabled because of the worktree.
    await waitFor(() =>
      expect(
        dialog.getByTestId("fork-chat-button").hasAttribute("disabled"),
      ).toBe(false),
    );
    const reason = await dialog.findByTestId("restore-code-unavailable-reason");
    expect(reason.textContent).toBe(ISOLATED_WORKSPACE_RESTORE_REASON);
    expect(
      dialog
        .getByTestId("confirm-restore-to-message-button")
        .hasAttribute("disabled"),
    ).toBe(true);
  } finally {
    cleanup();
    await harness.dispose();
  }
}, 60_000);
