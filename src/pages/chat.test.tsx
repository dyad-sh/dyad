import { fireEvent, render, screen } from "@testing-library/react";
import { createStore, Provider } from "jotai";
import { expect, it, vi } from "vitest";
import { isPreviewOpenAtom } from "@/atoms/viewAtoms";
import ChatPage from "./chat";

// Vitest resolves the server build, which skips panel registration.
vi.mock("react-resizable-panels", async () => {
  const { createRequire } = await import("node:module");
  const require = createRequire(import.meta.url);
  return require(
    require
      .resolve("react-resizable-panels/package.json")
      .replace("package.json", "dist/react-resizable-panels.browser.cjs.js"),
  );
});

vi.mock("@tanstack/react-router", () => ({
  useSearch: () => ({ id: 1, appId: 1 }),
  useNavigate: () => vi.fn(),
}));
vi.mock("@/hooks/useChats", () => ({ useChats: () => ({ chats: [] }) }));
vi.mock("@/ipc/types", () => ({ ipc: {} }));
vi.mock("@/atoms/appAtoms", async () => ({
  selectedAppIdAtom: (await import("jotai")).atom(1),
}));
vi.mock("@/atoms/chatAtoms", async () => ({
  selectedChatIdAtom: (await import("jotai")).atom(1),
}));
vi.mock("../components/ChatPanel", () => ({ ChatPanel: () => null }));
vi.mock("../components/preview_panel/PreviewPanel", () => ({
  PreviewPanel: () => null,
}));

it.each([true, false])(
  "tracks preview visibility through the divider when initially open=%s",
  (open) => {
    const store = createStore();
    store.set(isPreviewOpenAtom, open);
    render(
      <Provider store={store}>
        <ChatPage />
      </Provider>,
    );
    const divider = screen.getByRole("separator");
    expect(store.get(isPreviewOpenAtom)).toBe(open);
    // The keyboard and drag gestures share the panel's resize callbacks.
    fireEvent.keyDown(divider, { key: open ? "End" : "Home" });
    expect(store.get(isPreviewOpenAtom)).toBe(!open);
    fireEvent.keyDown(divider, { key: open ? "Home" : "End" });
    expect(store.get(isPreviewOpenAtom)).toBe(open);
  },
);
