import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderHook, waitFor } from "@testing-library/react";
import { createStore, Provider } from "jotai";
import type { PropsWithChildren } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { selectedAppIdAtom } from "@/atoms/appAtoms";
import { selectedChatIdAtom } from "@/atoms/chatAtoms";
import { planStateAtom, savedPlanFileByChatIdAtom } from "@/atoms/planAtoms";

const { getPlanForChatMock } = vi.hoisted(() => ({
  getPlanForChatMock: vi.fn(),
}));

vi.mock("@/ipc/types/plan", () => ({
  planClient: { getPlanForChat: getPlanForChatMock },
}));

import { usePlan } from "./usePlan";

function makeHarness() {
  const store = createStore();
  store.set(selectedAppIdAtom, 3);
  store.set(selectedChatIdAtom, 7);
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  function Wrapper({ children }: PropsWithChildren) {
    return (
      <QueryClientProvider client={client}>
        <Provider store={store}>{children}</Provider>
      </QueryClientProvider>
    );
  }
  return { store, Wrapper };
}

beforeEach(() => {
  getPlanForChatMock.mockReset();
});

describe("usePlan", () => {
  it("records the legacy file that it loads the plan from", async () => {
    getPlanForChatMock.mockResolvedValue({
      id: "chat-7-20260101",
      appId: 3,
      chatId: 7,
      title: "Add authentication",
      summary: "Email login",
      content: "Implementation steps",
      status: "accepted",
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
    });
    const { store, Wrapper } = makeHarness();

    renderHook(() => usePlan(), { wrapper: Wrapper });

    await waitFor(() =>
      expect(store.get(savedPlanFileByChatIdAtom).get(7)).toEqual({
        id: "chat-7-20260101",
        chatId: 7,
        title: "Add authentication",
        summary: "Email login",
        content: "Implementation steps",
      }),
    );
    expect(getPlanForChatMock).toHaveBeenCalledWith({ appId: 3, chatId: 7 });
    expect(store.get(planStateAtom).plansByChatId.get(7)).toEqual({
      title: "Add authentication",
      summary: "Email login",
      content: "Implementation steps",
    });
  });

  it("does not load or record a file while the plan is in memory", () => {
    const { store, Wrapper } = makeHarness();
    store.set(planStateAtom, {
      plansByChatId: new Map([[7, { title: "Plan", content: "Steps" }]]),
      acceptedChatIds: new Set<number>(),
    });

    renderHook(() => usePlan(), { wrapper: Wrapper });

    expect(getPlanForChatMock).not.toHaveBeenCalled();
    expect(store.get(savedPlanFileByChatIdAtom).has(7)).toBe(false);
  });
});
