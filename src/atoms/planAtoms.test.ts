import { createStore } from "jotai";
import { describe, expect, it } from "vitest";
import { removeChatIdFromAllTrackingAtom } from "./chatAtoms";
import { savedPlanFileByChatIdAtom } from "./planAtoms";

describe("savedPlanFileByChatIdAtom", () => {
  it("drops the deleted chat's loaded file and keeps other chats' files", () => {
    const store = createStore();
    const deletedFile = {
      id: "chat-1-20260101",
      chatId: 1,
      title: "First plan",
      summary: null,
      content: "First steps",
    };
    const otherFile = {
      id: "chat-2-plan",
      chatId: 2,
      title: "Second plan",
      summary: null,
      content: "Second steps",
    };
    store.set(
      savedPlanFileByChatIdAtom,
      new Map([
        [1, deletedFile],
        [2, otherFile],
      ]),
    );

    store.set(removeChatIdFromAllTrackingAtom, 1);

    expect([...store.get(savedPlanFileByChatIdAtom)]).toEqual([[2, otherFile]]);
  });
});
