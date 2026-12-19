import {
  cleanup,
  fireEvent,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { expect, it } from "vitest";
import { messages } from "@/db/schema";
import { setupHybridChatHarness } from "@/testing/hybrid_chat_harness";
import { h } from "@/testing/hybrid.setup";
import { WORKSPACE_REPAIR_HISTORY_REASON } from "@/shared/workspace_repair_turn";

// Restore and fork controls stay disabled until the version-preview
// connection is ready, and clicking a disabled button does nothing.
async function enabledButton(name: string): Promise<HTMLElement> {
  return waitFor(() => {
    const button = screen.getByRole("button", { name });
    expect(button.hasAttribute("disabled")).toBe(false);
    return button;
  });
}

it("disables repair history actions while allowing a chat-only fork and ordinary restores", async () => {
  const harness = await setupHybridChatHarness({
    electronMock: h,
    settings: { isTestMode: true },
  });
  try {
    const chatId = harness.chatId;
    await harness.db.insert(messages).values([
      { chatId, role: "user", content: "Change the button" },
      { chatId, role: "assistant", content: "Changed the button." },
      {
        chatId,
        role: "user",
        chatTurnIntentId: "workspace-integration:1:repair",
        content: "Resolve the conflict",
      },
      { chatId, role: "assistant", content: "Resolved the conflict." },
    ]);
    harness.mount();
    const undo = await screen.findByRole("button", { name: "Undo" });
    expect(undo.hasAttribute("disabled")).toBe(true);
    expect(
      screen.getByRole("button", { name: "Retry" }).hasAttribute("disabled"),
    ).toBe(true);
    expect(screen.getByText(WORKSPACE_REPAIR_HISTORY_REASON)).toBeTruthy();
    fireEvent.click(await enabledButton("Fork chat"));
    const repairDialog = within(await screen.findByRole("alertdialog"));
    expect(
      repairDialog
        .getByTestId("confirm-restore-to-message-button")
        .hasAttribute("disabled"),
    ).toBe(true);
    expect(
      repairDialog.getByTestId("fork-chat-button").hasAttribute("disabled"),
    ).toBe(false);
    fireEvent.click(repairDialog.getByRole("button", { name: "Cancel" }));
    fireEvent.click(await enabledButton("Restore to this point"));
    const normalDialog = within(await screen.findByRole("alertdialog"));
    // Enabled once the main process says how the code would be restored.
    await waitFor(() =>
      expect(
        normalDialog
          .getByTestId("confirm-restore-to-message-button")
          .hasAttribute("disabled"),
      ).toBe(false),
    );
  } finally {
    cleanup();
    await harness.dispose();
  }
}, 60_000);
