import {
  onlineManager,
  QueryClient,
  QueryClientProvider,
} from "@tanstack/react-query";
import { act, renderHook, waitFor } from "@testing-library/react";
import { createStore, Provider } from "jotai";
import type { PropsWithChildren } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { selectedAppIdAtom } from "@/atoms/appAtoms";
import { selectedChatIdAtom } from "@/atoms/chatAtoms";
import { planStateAtom } from "@/atoms/planAtoms";
import type { Plan } from "@/ipc/types/plan";
import { planFileName } from "@/lib/planFileName";
import { queryKeys } from "@/lib/queryKeys";
import {
  EntityDisposalProvider,
  useEntityDisposal,
} from "@/state_machines/react";

const { getPlanForChatMock } = vi.hoisted(() => ({
  getPlanForChatMock: vi.fn(),
}));

vi.mock("@/ipc/types/plan", () => ({
  planClient: { getPlanForChat: getPlanForChatMock },
}));

import {
  removePlanQueriesForChat,
  usePlan,
  useRemovePlanQueriesOnChatDeleted,
} from "./usePlan";

const legacyPlan: Plan = {
  id: "chat-7-20260101",
  appId: 3,
  chatId: 7,
  title: "Add authentication",
  summary: "Email login",
  content: "Implementation steps",
  status: "accepted",
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:00.000Z",
};

const planKey = queryKeys.plans.forChat({ appId: 3, chatId: 7 });

function makeHarness() {
  const store = createStore();
  store.set(selectedAppIdAtom, 3);
  store.set(selectedChatIdAtom, 7);
  // Default gcTime (5 minutes), as in the app.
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
  return { store, client, Wrapper };
}

beforeEach(() => {
  getPlanForChatMock.mockReset();
});

afterEach(() => {
  vi.useRealTimers();
  onlineManager.setOnline(true);
});

describe("usePlan", () => {
  it("loads a saved legacy plan into memory and keeps it in the query cache", async () => {
    getPlanForChatMock.mockResolvedValue(legacyPlan);
    const { store, client, Wrapper } = makeHarness();

    const { result } = renderHook(() => usePlan(), { wrapper: Wrapper });

    await waitFor(() =>
      expect(store.get(planStateAtom).plansByChatId.get(7)).toEqual({
        title: "Add authentication",
        summary: "Email login",
        content: "Implementation steps",
      }),
    );
    expect(getPlanForChatMock).toHaveBeenCalledWith({ appId: 3, chatId: 7 });
    expect(result.current.savedPlan).toEqual(legacyPlan);
    expect(client.getQueryData(planKey)).toEqual(legacyPlan);
  });

  it("loads a saved legacy plan on a fresh mount while offline", async () => {
    onlineManager.setOnline(false);
    getPlanForChatMock.mockResolvedValue(legacyPlan);
    const { store, Wrapper } = makeHarness();

    const { result } = renderHook(() => usePlan(), { wrapper: Wrapper });

    await waitFor(() => expect(result.current.savedPlan).toEqual(legacyPlan));
    expect(getPlanForChatMock).toHaveBeenCalledWith({ appId: 3, chatId: 7 });
    expect(store.get(planStateAtom).plansByChatId.has(7)).toBe(true);
    expect(
      planFileName(
        7,
        result.current.savedPlan ?? null,
        store.get(planStateAtom).plansByChatId.get(7),
      ),
    ).toBe("chat-7-20260101.md");
  });

  it("keeps a legacy plan's file name after no component reads the plan for longer than the default gcTime", async () => {
    getPlanForChatMock.mockResolvedValue(legacyPlan);
    const { store, client, Wrapper } = makeHarness();
    const first = renderHook(() => usePlan(), { wrapper: Wrapper });
    await waitFor(() =>
      expect(store.get(planStateAtom).plansByChatId.has(7)).toBe(true),
    );

    // Fake timers before unmount, so React Query schedules its garbage
    // collection on the fake clock.
    vi.useFakeTimers();
    first.unmount();
    act(() => {
      vi.advanceTimersByTime(60 * 60 * 1000);
    });
    expect(client.getQueryData(planKey)).toEqual(legacyPlan);

    // The plan is in memory, so the query stays disabled and reads the cache.
    const second = renderHook(() => usePlan(), { wrapper: Wrapper });
    expect(getPlanForChatMock).toHaveBeenCalledTimes(1);
    expect(second.result.current.savedPlan).toEqual(legacyPlan);
    expect(
      planFileName(
        7,
        second.result.current.savedPlan ?? null,
        store.get(planStateAtom).plansByChatId.get(7),
      ),
    ).toBe("chat-7-20260101.md");
  });

  it("does not load a plan while the plan is in memory", () => {
    const { store, client, Wrapper } = makeHarness();
    store.set(planStateAtom, {
      plansByChatId: new Map([[7, { title: "Plan", content: "Steps" }]]),
      acceptedChatIds: new Set<number>(),
    });

    const { result } = renderHook(() => usePlan(), { wrapper: Wrapper });

    expect(getPlanForChatMock).not.toHaveBeenCalled();
    expect(result.current.savedPlan).toBeUndefined();
    expect(client.getQueryData(planKey)).toBeUndefined();
  });
});

describe("removePlanQueriesForChat", () => {
  it("removes the deleted chat's plan queries and keeps other queries", () => {
    const client = new QueryClient();
    const otherAppKey = queryKeys.plans.forChat({ appId: 4, chatId: 7 });
    const otherChatKey = queryKeys.plans.forChat({ appId: 3, chatId: 8 });
    const otherChatPlan = { ...legacyPlan, id: "chat-8-plan", chatId: 8 };
    client.setQueryData(planKey, legacyPlan);
    client.setQueryData(otherAppKey, { ...legacyPlan, appId: 4 });
    client.setQueryData(otherChatKey, otherChatPlan);
    client.setQueryData(["chats", 7], "unrelated");

    removePlanQueriesForChat(client, 7);

    expect(client.getQueryData(planKey)).toBeUndefined();
    expect(client.getQueryData(otherAppKey)).toBeUndefined();
    expect(client.getQueryData(otherChatKey)).toBe(otherChatPlan);
    expect(client.getQueryData(["chats", 7])).toBe("unrelated");
  });
});

describe("useRemovePlanQueriesOnChatDeleted", () => {
  it("removes a chat's plan queries when the chat entity is disposed", () => {
    const client = new QueryClient();
    const otherChatKey = queryKeys.plans.forChat({ appId: 3, chatId: 8 });
    const otherChatPlan = { ...legacyPlan, id: "chat-8-plan", chatId: 8 };
    client.setQueryData(planKey, legacyPlan);
    client.setQueryData(otherChatKey, otherChatPlan);
    function Wrapper({ children }: PropsWithChildren) {
      return (
        <QueryClientProvider client={client}>
          <EntityDisposalProvider>{children}</EntityDisposalProvider>
        </QueryClientProvider>
      );
    }

    const { result, unmount } = renderHook(
      () => {
        useRemovePlanQueriesOnChatDeleted();
        return useEntityDisposal();
      },
      { wrapper: Wrapper },
    );
    const registry = result.current;
    act(() => registry.disposeForChat(7));

    expect(client.getQueryData(planKey)).toBeUndefined();
    expect(client.getQueryData(otherChatKey)).toBe(otherChatPlan);

    // After unmount the disposer is unregistered.
    unmount();
    registry.disposeForChat(8);
    expect(client.getQueryData(otherChatKey)).toBe(otherChatPlan);
  });
});
