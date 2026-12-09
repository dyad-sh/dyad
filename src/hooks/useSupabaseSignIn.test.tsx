import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { PropsWithChildren } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { useSupabaseSignIn } from "./useSupabaseSignIn";

const h = vi.hoisted(() => ({
  flowState: { status: "idle" } as Record<string, unknown>,
  settings: {} as Record<string, unknown>,
  start: vi.fn(),
  cancel: vi.fn(),
  acknowledge: vi.fn(),
  openExternalUrl: vi.fn(),
  fakeConnect: vi.fn(),
  success: vi.fn(),
  error: vi.fn(),
  warning: vi.fn(),
}));

vi.mock("@/hooks/useConnectionFlow", () => ({
  useConnectionFlow: () => ({
    flowState: h.flowState,
    isFlowActive: ["starting", "awaiting-return", "exchanging-token"].includes(
      h.flowState.status as string,
    ),
  }),
  startConnectionFlow: h.start,
  cancelConnectionFlow: h.cancel,
  acknowledgeConnectionFlow: h.acknowledge,
}));
vi.mock("@/hooks/useSettings", () => ({
  useSettings: () => ({ settings: h.settings }),
}));
vi.mock("@/ipc/types", () => ({
  ipc: {
    system: { openExternalUrl: h.openExternalUrl },
    supabase: { fakeConnectAndSetProject: h.fakeConnect },
  },
}));
vi.mock("react-i18next", () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));
vi.mock("sonner", () => ({
  toast: { success: h.success, error: h.error, warning: h.warning },
}));

// Outcomes are claimed once in module scope, so every test needs its own
// operation id.
let operationCount = 0;
function nextInvocationRef() {
  return {
    kind: "connection-flow",
    entityKey: "supabase",
    operationId: `supabase-sign-in-test-${++operationCount}`,
  };
}

let client: QueryClient;
function wrapper({ children }: PropsWithChildren) {
  return <QueryClientProvider client={client}>{children}</QueryClientProvider>;
}

type Props = Parameters<typeof useSupabaseSignIn>[0];
function renderSurface(initialProps: Props) {
  return renderHook((props: Props) => useSupabaseSignIn(props), {
    initialProps,
    wrapper,
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  client = new QueryClient();
  h.flowState = { status: "idle" };
  h.settings = {};
  h.acknowledge.mockResolvedValue(undefined);
  h.openExternalUrl.mockResolvedValue(undefined);
});

afterEach(() => {
  cleanup();
  client.clear();
});

it("handles a failed sign-in once when several surfaces are mounted", async () => {
  const invocationRef = nextInvocationRef();
  const connector = renderSurface({ appId: 1 });
  const banner = renderSurface({ appId: 1, reconnect: true });

  h.flowState = {
    status: "failed",
    provider: "supabase",
    revision: 2,
    reason: "timeout",
    invocationRef,
  };
  connector.rerender({ appId: 1 });
  banner.rerender({ appId: 1, reconnect: true });

  await waitFor(() => expect(h.acknowledge).toHaveBeenCalledOnce());
  expect(h.acknowledge).toHaveBeenCalledWith("supabase", invocationRef);
  expect(h.warning).toHaveBeenCalledOnce();
  expect(h.warning).toHaveBeenCalledWith(
    "integrations.supabase.signInTimedOut",
  );
});

it("lets the mounted initiator handle its own sign-in", async () => {
  const invocationRef = nextInvocationRef();
  h.start.mockResolvedValue({ started: true, invocationRef });
  const connectorConnected = vi.fn().mockResolvedValue(undefined);
  const bannerConnected = vi.fn().mockResolvedValue(undefined);
  const connector = renderSurface({
    appId: 1,
    onConnected: connectorConnected,
  });
  const banner = renderSurface({
    appId: 1,
    reconnect: true,
    onConnected: bannerConnected,
  });

  await act(() => banner.result.current.signIn());
  expect(h.openExternalUrl).toHaveBeenCalledOnce();

  h.flowState = {
    status: "connected",
    provider: "supabase",
    revision: 3,
    invocationRef,
  };
  // The non-initiating surface renders first and must leave the outcome alone.
  connector.rerender({ appId: 1, onConnected: connectorConnected });
  banner.rerender({ appId: 1, reconnect: true, onConnected: bannerConnected });

  await waitFor(() => expect(h.acknowledge).toHaveBeenCalledOnce());
  expect(bannerConnected).toHaveBeenCalledOnce();
  expect(connectorConnected).not.toHaveBeenCalled();
  expect(h.success).toHaveBeenCalledOnce();
  expect(h.success).toHaveBeenCalledWith(
    "integrations.supabase.reconnectedSuccess",
  );
});

it("hands an outcome to another mounted surface after the initiator unmounts", async () => {
  const invocationRef = nextInvocationRef();
  h.start.mockResolvedValue({ started: true, invocationRef });
  const connectorConnected = vi.fn().mockResolvedValue(undefined);
  const connector = renderSurface({
    appId: 1,
    onConnected: connectorConnected,
  });
  const banner = renderSurface({ appId: 1, reconnect: true });

  await act(() => banner.result.current.signIn());
  // The user dismisses the chat banner while the browser step is open.
  banner.unmount();

  h.flowState = {
    status: "connected",
    provider: "supabase",
    revision: 3,
    invocationRef,
  };
  connector.rerender({ appId: 1, onConnected: connectorConnected });

  await waitFor(() => expect(h.acknowledge).toHaveBeenCalledOnce());
  // The banner's sign-in keeps project links, so the connector's own
  // post-sign-in step does not run on its behalf.
  expect(connectorConnected).not.toHaveBeenCalled();
  // The banner started a reconnect, so the connector reports it as one.
  expect(h.success).toHaveBeenCalledWith(
    "integrations.supabase.reconnectedSuccess",
  );
});

it("runs the unmounted initiator's post-sign-in step from another surface", async () => {
  const invocationRef = nextInvocationRef();
  h.start.mockResolvedValue({ started: true, invocationRef });
  const connectorConnected = vi.fn().mockResolvedValue(undefined);
  const bannerConnected = vi.fn().mockResolvedValue(undefined);
  const connector = renderSurface({
    appId: 1,
    onConnected: connectorConnected,
  });
  const banner = renderSurface({
    appId: 1,
    reconnect: true,
    onConnected: bannerConnected,
  });

  await act(() => connector.result.current.signIn());
  // The user navigates away from the connector while the browser step is open.
  connector.unmount();

  h.flowState = {
    status: "connected",
    provider: "supabase",
    revision: 3,
    invocationRef,
  };
  banner.rerender({ appId: 1, reconnect: true, onConnected: bannerConnected });

  await waitFor(() => expect(h.acknowledge).toHaveBeenCalledOnce());
  // The connector's legacy-link recovery still runs, not the banner's step.
  expect(connectorConnected).toHaveBeenCalledOnce();
  expect(bannerConnected).not.toHaveBeenCalled();
  // The connector started a plain sign-in, not a reconnect.
  expect(h.success).not.toHaveBeenCalled();
});

it("reconnects from a surface without an app in test mode", async () => {
  const invocationRef = nextInvocationRef();
  h.start.mockResolvedValue({ started: true, invocationRef });
  h.settings = { isTestMode: true };
  const settingsSurface = renderSurface({ reconnect: true });

  await act(() => settingsSurface.result.current.signIn());

  expect(h.fakeConnect).toHaveBeenCalledWith({
    appId: undefined,
    fakeProjectId: "fake-project-id",
  });
  expect(h.openExternalUrl).not.toHaveBeenCalled();
});

it("cancels the flow when the browser cannot be opened", async () => {
  const invocationRef = nextInvocationRef();
  h.start.mockResolvedValue({ started: true, invocationRef });
  h.openExternalUrl.mockRejectedValue(new Error("no browser"));
  const surface = renderSurface({ appId: 1, reconnect: true });

  await act(() => surface.result.current.signIn());

  expect(h.cancel).toHaveBeenCalledWith("supabase", invocationRef);
  expect(h.error).toHaveBeenCalledOnce();
});
