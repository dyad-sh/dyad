import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, renderHook } from "@testing-library/react";
import { createStore, Provider } from "jotai";
import type { PropsWithChildren } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { planStateAtom } from "@/atoms/planAtoms";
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

// Lets the handler's awaited cancel and cache write finish.
function flush(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

const resentPlan: PlanUpdatePayload = {
  chatId: 7,
  title: legacyPlan.title,
  summary: "Email login",
  plan: legacyPlan.content,
};

describe("usePlanEvents", () => {
  it("replaces a cached legacy plan file when write_plan resends the plan", async () => {
    const { store, client, Wrapper } = makeHarness();
    const planKey = queryKeys.plans.forChat({ appId: 3, chatId: 7 });
    const otherKey = queryKeys.plans.forChat({ appId: 3, chatId: 8 });
    const otherPlan = { ...legacyPlan, id: "chat-8-20260101", chatId: 8 };
    client.setQueryData(planKey, legacyPlan);
    client.setQueryData(otherKey, otherPlan);
    renderHook(() => usePlanEvents(), { wrapper: Wrapper });

    await act(async () => {
      updateHandlers[0]!(resentPlan);
      await flush();
    });

    const savedPlan = client.getQueryData<Plan>(planKey);
    expect(savedPlan).toMatchObject({ id: "chat-7-plan", status: "draft" });
    expect(
      planFileName(
        7,
        savedPlan ?? null,
        store.get(planStateAtom).plansByChatId.get(7),
      ),
    ).toBe("chat-7-plan.md");
    expect(client.getQueryData(otherKey)).toBe(otherPlan);
  });

  it.each([
    { name: "no cached plan", cached: undefined },
    { name: "a cached legacy plan", cached: legacyPlan },
  ])(
    "an in-flight plan read with $name does not overwrite the update",
    async ({ cached }) => {
      const { store, client, Wrapper } = makeHarness();
      const planKey = queryKeys.plans.forChat({ appId: 3, chatId: 7 });
      if (cached) client.setQueryData(planKey, cached);
      let finishRead: (plan: Plan) => void = () => {};
      // The read started before main saved the draft, so it returns the
      // old accepted plan with the same title, summary and content.
      const read = client
        .fetchQuery({
          queryKey: planKey,
          queryFn: () =>
            new Promise<Plan>((resolve) => {
              finishRead = resolve;
            }),
        })
        .catch(() => undefined);
      renderHook(() => usePlanEvents(), { wrapper: Wrapper });

      await act(async () => {
        updateHandlers[0]!(resentPlan);
        await flush();
        finishRead(legacyPlan);
        await read;
        await flush();
      });

      const savedPlan = client.getQueryData<Plan>(planKey);
      expect(savedPlan?.status).not.toBe("accepted");
      if (cached) {
        expect(savedPlan).toMatchObject({ id: "chat-7-plan", status: "draft" });
      } else {
        expect(savedPlan).toBeUndefined();
      }
      expect(client.getQueryState(planKey)?.fetchStatus).toBe("idle");
      expect(
        planFileName(
          7,
          savedPlan ?? null,
          store.get(planStateAtom).plansByChatId.get(7),
        ),
      ).toBe("chat-7-plan.md");
    },
  );
});
