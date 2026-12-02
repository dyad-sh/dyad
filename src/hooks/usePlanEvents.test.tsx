import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, renderHook } from "@testing-library/react";
import { createStore, Provider } from "jotai";
import type { PropsWithChildren } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { planStateAtom, savedPlanFileByChatIdAtom } from "@/atoms/planAtoms";
import type { Plan, PlanUpdatePayload } from "@/ipc/types/plan";
import { planFileName } from "@/lib/planFileName";
import { queryKeys } from "@/lib/queryKeys";

const { updateHandlers } = vi.hoisted(() => ({
  updateHandlers: [] as ((payload: PlanUpdatePayload) => void)[],
}));

vi.mock("@/ipc/types/plan", () => ({
  planEventClient: {
    onUpdate: (handler: (payload: PlanUpdatePayload) => void) => {
      updateHandlers.push(handler);
      return () => {};
    },
    onExit: () => () => {},
    onHandoffPresentation: () => () => {},
  },
}));

vi.mock("@tanstack/react-router", () => ({
  useNavigate: () => vi.fn(),
}));

import { usePlanEvents } from "./usePlanEvents";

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

function makeHarness() {
  const store = createStore();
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
  updateHandlers.length = 0;
});

describe("usePlanEvents", () => {
  it("replaces a loaded legacy file when write_plan resends the plan", () => {
    const { store, client, Wrapper } = makeHarness();
    const planKey = queryKeys.plans.forChat({ appId: 3, chatId: 7 });
    const otherKey = queryKeys.plans.forChat({ appId: 3, chatId: 8 });
    const otherPlan = { ...legacyPlan, id: "chat-8-20260101", chatId: 8 };
    client.setQueryData(planKey, legacyPlan);
    client.setQueryData(otherKey, otherPlan);
    store.set(
      savedPlanFileByChatIdAtom,
      new Map([
        [
          7,
          {
            id: legacyPlan.id,
            chatId: 7,
            title: legacyPlan.title,
            summary: legacyPlan.summary,
            content: legacyPlan.content,
          },
        ],
      ]),
    );
    renderHook(() => usePlanEvents(), { wrapper: Wrapper });

    act(() =>
      updateHandlers[0]!({
        chatId: 7,
        title: legacyPlan.title,
        summary: "Email login",
        plan: legacyPlan.content,
      }),
    );

    const savedPlan = client.getQueryData<Plan>(planKey);
    expect(savedPlan).toMatchObject({ id: "chat-7-plan", status: "draft" });
    expect(store.get(savedPlanFileByChatIdAtom).has(7)).toBe(false);
    expect(
      planFileName(
        7,
        savedPlan ?? null,
        store.get(planStateAtom).plansByChatId.get(7),
        store.get(savedPlanFileByChatIdAtom).get(7),
      ),
    ).toBe("chat-7-plan.md");
    expect(client.getQueryData(otherKey)).toBe(otherPlan);
  });
});
