import { cleanup, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { UserSettings } from "@/lib/schemas";
import { SupabaseIntegration } from "./SupabaseIntegration";

const mocks = vi.hoisted(() => ({
  settings: {} as Partial<UserSettings>,
  organizations: [] as Array<{ organizationSlug: string; name?: string }>,
}));

vi.mock("@/hooks/useSettings", () => ({
  useSettings: () => ({ settings: mocks.settings, updateSettings: vi.fn() }),
}));

vi.mock("@/hooks/useSupabase", () => ({
  useSupabase: () => ({
    organizations: mocks.organizations,
    refetchOrganizations: vi.fn(),
    deleteOrganization: vi.fn(),
  }),
}));

vi.mock("./SupabaseSignInButton", () => ({
  SupabaseSignInButton: ({ appId }: { appId?: number }) => (
    <button data-app-id={String(appId)}>Reconnect Supabase</button>
  ),
}));

vi.mock("@/lib/toast", () => ({ showSuccess: vi.fn(), showError: vi.fn() }));

vi.mock("react-i18next", () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));

const credentials = {
  accessToken: { value: "token" },
  refreshToken: { value: "refresh" },
  expiresIn: 3600,
  tokenTimestamp: 0,
};

beforeEach(() => {
  mocks.organizations = [
    { organizationSlug: "org-1", name: "Expired Org" },
    { organizationSlug: "org-2", name: "Working Org" },
  ];
});

afterEach(cleanup);

it("offers reconnection and marks the organization that needs it", () => {
  mocks.settings = {
    supabase: {
      organizations: {
        "org-1": { ...credentials, reconnectRequired: true },
        "org-2": credentials,
      },
    },
  };
  render(<SupabaseIntegration />);

  const notice = screen.getByTestId("supabase-reconnection-notice");
  // Settings has no app, so the sign-in is not tied to one.
  expect(
    within(notice)
      .getByRole("button", { name: "Reconnect Supabase" })
      .getAttribute("data-app-id"),
  ).toBe("undefined");

  const markers = screen.getAllByTestId(
    "supabase-organization-reconnect-required",
  );
  expect(markers).toHaveLength(1);
  expect(markers[0].parentElement?.textContent?.includes("Expired Org")).toBe(
    true,
  );
});

it("shows no reconnection prompt while every organization works", () => {
  mocks.settings = {
    supabase: {
      organizations: { "org-1": credentials, "org-2": credentials },
    },
  };
  render(<SupabaseIntegration />);

  expect(screen.queryByTestId("supabase-reconnection-notice")).toBeNull();
  expect(
    screen.queryByTestId("supabase-organization-reconnect-required"),
  ).toBeNull();
});
