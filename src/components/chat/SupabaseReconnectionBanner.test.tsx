import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { createStore, Provider } from "jotai";
import type { PropsWithChildren } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { UserSettings } from "@/lib/schemas";
import { SupabaseReconnectionNotice } from "../SupabaseReconnectionNotice";
import { SupabaseReconnectionBanner } from "./SupabaseReconnectionBanner";

type TestApp = {
  id: number;
  supabaseProjectId?: string | null;
  supabaseOrganizationSlug?: string | null;
  supabaseSelfHosted?: object | null;
};

const mocks = vi.hoisted(() => ({
  settings: {} as Partial<UserSettings>,
  apps: {} as Record<number, TestApp>,
  signIn: vi.fn(),
}));

vi.mock("@/hooks/useSettings", () => ({
  useSettings: () => ({ settings: mocks.settings }),
}));

vi.mock("@/hooks/useLoadApp", () => ({
  useLoadApp: (appId: number | null) => ({
    app: appId === null ? undefined : mocks.apps[appId],
  }),
}));

vi.mock("../SupabaseSignInButton", () => ({
  SupabaseSignInButton: () => (
    <button onClick={mocks.signIn}>Reconnect Supabase</button>
  ),
}));

vi.mock("react-i18next", () => ({
  useTranslation: () => ({
    t: (key: string) =>
      ({
        close: "Close",
        "integrations.supabase.reconnect": "Reconnect Supabase",
        "integrations.supabase.reconnectDescription":
          "Sign in again so Dyad can access your Supabase projects.",
      })[key] ?? key,
  }),
}));

function sessionWrapper() {
  const store = createStore();
  return ({ children }: PropsWithChildren) => (
    <Provider store={store}>{children}</Provider>
  );
}

const credentials = {
  accessToken: { value: "old-token" },
  refreshToken: { value: "old-refresh" },
  expiresIn: 3600,
  tokenTimestamp: 0,
};

beforeEach(() => {
  vi.clearAllMocks();
  mocks.settings = {
    supabase: {
      organizations: {
        "org-1": { ...credentials, reconnectRequired: true },
        "org-2": credentials,
      },
    },
  };
  mocks.apps = {
    1: { id: 1, supabaseProjectId: "p1", supabaseOrganizationSlug: "org-1" },
    2: { id: 2, supabaseProjectId: "p2", supabaseOrganizationSlug: "org-1" },
    3: { id: 3, supabaseProjectId: "p3", supabaseOrganizationSlug: "org-2" },
    4: { id: 4, supabaseProjectId: null, supabaseOrganizationSlug: "org-1" },
    5: {
      id: 5,
      supabaseProjectId: "p5",
      supabaseOrganizationSlug: "org-1",
      supabaseSelfHosted: { id: "instance" },
    },
    6: { id: 6, supabaseProjectId: "p6", supabaseOrganizationSlug: null },
  };
});

afterEach(cleanup);

it("asks to reconnect when the app's organization needs a new sign-in", () => {
  render(<SupabaseReconnectionBanner appId={1} />, {
    wrapper: sessionWrapper(),
  });
  expect(screen.getByTestId("supabase-reconnection-notice")).toBeTruthy();
  expect(
    screen.getByRole("button", { name: "Reconnect Supabase" }),
  ).toBeTruthy();
});

it.each([
  ["an organization that still works", 3],
  ["an app without a linked project", 4],
  ["a self-hosted project", 5],
  ["a legacy link without an organization", 6],
])("stays hidden for %s", (_case, appId) => {
  mocks.settings = {
    supabase: {
      ...mocks.settings.supabase,
      reconnectRequired: true,
    },
  };
  render(<SupabaseReconnectionBanner appId={appId} />, {
    wrapper: sessionWrapper(),
  });
  expect(screen.queryByTestId("supabase-reconnection-notice")).toBeNull();
});

it("hides once a sign-in clears the organization's flag", () => {
  const view = render(<SupabaseReconnectionBanner appId={1} />, {
    wrapper: sessionWrapper(),
  });
  expect(screen.getByTestId("supabase-reconnection-notice")).toBeTruthy();

  mocks.settings = {
    supabase: { organizations: { "org-1": credentials } },
  };
  view.rerender(<SupabaseReconnectionBanner appId={1} />);
  expect(screen.queryByTestId("supabase-reconnection-notice")).toBeNull();
});

it("dismisses only the chat notice, leaving reconnection available elsewhere", () => {
  const originalSettings = structuredClone(mocks.settings);
  render(<SupabaseReconnectionBanner appId={1} />, {
    wrapper: sessionWrapper(),
    reactStrictMode: true,
  });

  fireEvent.click(screen.getByRole("button", { name: "Close" }));

  expect(screen.queryByTestId("supabase-reconnection-notice")).toBeNull();
  expect(mocks.settings).toEqual(originalSettings);
  expect(mocks.signIn).not.toHaveBeenCalled();

  // Settings uses the notice without a dismiss action.
  render(<SupabaseReconnectionNotice />);
  expect(
    screen.getByRole("button", { name: "Reconnect Supabase" }),
  ).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Close" })).toBeNull();
});

it("remembers dismissal across chat remounts without dismissing another app", () => {
  const wrapper = sessionWrapper();
  const first = render(<SupabaseReconnectionBanner appId={1} />, { wrapper });
  fireEvent.click(screen.getByRole("button", { name: "Close" }));
  first.unmount();

  const second = render(<SupabaseReconnectionBanner appId={1} />, {
    wrapper,
  });
  expect(screen.queryByTestId("supabase-reconnection-notice")).toBeNull();

  second.rerender(<SupabaseReconnectionBanner appId={2} />);
  expect(
    screen.getByRole("button", { name: "Reconnect Supabase" }),
  ).toBeTruthy();

  second.rerender(<SupabaseReconnectionBanner appId={1} />);
  expect(screen.queryByTestId("supabase-reconnection-notice")).toBeNull();
});

it("shows the reminder again in a new renderer session", () => {
  const first = render(<SupabaseReconnectionBanner appId={1} />, {
    wrapper: sessionWrapper(),
  });
  fireEvent.click(screen.getByRole("button", { name: "Close" }));
  first.unmount();

  render(<SupabaseReconnectionBanner appId={1} />, {
    wrapper: sessionWrapper(),
  });
  expect(
    screen.getByRole("button", { name: "Reconnect Supabase" }),
  ).toBeTruthy();
});
