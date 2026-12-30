import { render, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  CustomMenuItem,
  LexicalChatInput,
  slashMenuItems,
} from "./LexicalChatInput";

const appMocks = vi.hoisted(() => ({
  apps: [] as { id: number; name: string }[],
}));

vi.mock("@/hooks/useLoadApps", () => ({
  useLoadApps: () => ({ apps: appMocks.apps }),
}));
vi.mock("@/hooks/usePrompts", () => ({
  usePrompts: () => ({ prompts: [] }),
}));
vi.mock("@/hooks/useAppMediaFiles", () => ({
  useAppMediaFiles: () => ({ mediaApps: [] }),
}));
vi.mock("@/hooks/useLoadApp", () => ({
  useLoadApp: () => ({ app: undefined }),
}));
vi.mock("jotai", async (importOriginal) => ({
  ...(await importOriginal<typeof import("jotai")>()),
  useAtomValue: () => null,
}));

describe("LexicalChatInput", () => {
  beforeEach(() => {
    document.body.innerHTML = "";
    appMocks.apps = [];
  });

  it("reactively updates editor editability when disabled changes", async () => {
    const props = {
      value: "",
      onChange: vi.fn(),
      onSubmit: vi.fn(),
      messageHistory: [],
      excludeCurrentApp: false,
      disableSendButton: false,
    };
    const { container, rerender } = render(
      <LexicalChatInput {...props} disabled={false} />,
    );

    const editor = container.querySelector('[contenteditable="true"]');
    expect(editor).not.toBeNull();

    rerender(<LexicalChatInput {...props} disabled />);

    await waitFor(() => {
      expect(
        container.querySelector('[contenteditable="false"]'),
      ).not.toBeNull();
    });
  });

  it("rehydrates an app name containing spaces as one mention node", async () => {
    appMocks.apps = [{ id: 1, name: "App With Spaces" }];
    const { container } = render(
      <LexicalChatInput
        value="Compare @app:App With Spaces."
        onChange={vi.fn()}
        onSubmit={vi.fn()}
        messageHistory={[]}
        excludeCurrentApp={false}
        disableSendButton={false}
      />,
    );

    await waitFor(() => {
      const mentions = container.querySelectorAll(
        '[data-beautiful-mention="@App With Spaces"]',
      );
      expect(mentions).toHaveLength(1);
      expect(
        container.querySelector('[contenteditable="true"]')?.textContent,
      ).toBe("Compare @App With Spaces.");
    });
  });

  it("rehydrates a saved no-space mention after the app is renamed", async () => {
    appMocks.apps = [{ id: 1, name: "NewName" }];
    const { container } = render(
      <LexicalChatInput
        value="Compare @app:OldName."
        onChange={vi.fn()}
        onSubmit={vi.fn()}
        messageHistory={[]}
        excludeCurrentApp={false}
        disableSendButton={false}
      />,
    );

    await waitFor(() => {
      expect(
        container.querySelectorAll('[data-beautiful-mention="@OldName"]'),
      ).toHaveLength(1);
      expect(
        container.querySelector('[contenteditable="true"]')?.textContent,
      ).toBe("Compare @OldName.");
    });
  });
});

describe("Claude Code slash commands", () => {
  it("offers Claude Code's commands after Dyad's skills, and a skill wins a clash", () => {
    const items = slashMenuItems(
      [{ value: "review", type: "skill", id: 1 }],
      [
        { name: "review", description: "Claude Code's review" },
        { name: "compact", description: "Compact the conversation" },
      ],
    );
    expect(items).toEqual([
      { value: "review", type: "skill", id: 1 },
      {
        value: "compact",
        type: "claude-command",
        description: "Compact the conversation",
      },
    ]);
    expect(slashMenuItems([{ value: "a" }])).toEqual([{ value: "a" }]);
  });

  it("leaves out Claude Code's security review, since Dyad runs its own", () => {
    expect(
      slashMenuItems(
        [],
        [{ name: "security-review", description: "Review security" }],
      ),
    ).toEqual([]);
  });

  it("leaves out /clear, since a Dyad chat keeps its history", () => {
    expect(
      slashMenuItems([], [{ name: "clear", description: "Start fresh" }]),
    ).toEqual([]);
  });

  it("labels a Claude Code command in the menu", () => {
    const { getByText } = render(
      <CustomMenuItem
        selected={false}
        item={
          {
            value: "compact",
            data: { type: "claude-command" },
          } as never
        }
        itemValue="compact"
        label="compact"
      />,
    );
    expect(getByText("Claude Code")).toBeTruthy();
    expect(getByText("compact")).toBeTruthy();
  });
});
