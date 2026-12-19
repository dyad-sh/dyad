import { fireEvent, render, screen } from "@testing-library/react";
import { beforeEach, expect, it, vi } from "vitest";
import { WorktreeIsolationSettings } from "./WorktreeIsolationSettings";

const mocks = vi.hoisted(() => ({
  // `null` while the settings query has no data, as `useSettings` returns.
  settings: null as { enableWorktreeIsolation?: boolean } | null,
  settingsLoading: true,
  update: vi.fn(),
  refresh: vi.fn(),
}));

vi.mock("@/hooks/useSettings", () => ({
  useSettings: () => ({
    settings: mocks.settings,
    settingsLoading: mocks.settingsLoading,
    updateSettings: mocks.update,
    refreshSettings: mocks.refresh,
  }),
}));

function expectDisabled(toggle: HTMLElement) {
  expect(
    toggle.getAttribute("aria-disabled") === "true" ||
      toggle.hasAttribute("disabled"),
  ).toBe(true);
}

beforeEach(() => {
  mocks.settings = null;
  mocks.settingsLoading = true;
  mocks.update.mockReset();
  mocks.update.mockResolvedValue(undefined);
  mocks.refresh.mockReset();
  mocks.refresh.mockResolvedValue(null);
});

it("cannot be toggled before settings load", () => {
  render(<WorktreeIsolationSettings />);
  const toggle = screen.getByRole("switch", { name: "Worktree isolation" });
  // Clicking now would send the opposite of the stored value.
  expectDisabled(toggle);
  fireEvent.click(toggle);
  expect(mocks.update).not.toHaveBeenCalled();
  // Still loading: no failure to report yet.
  expect(screen.queryByRole("button", { name: "Retry" })).toBeNull();
});

it("explains a failed settings read and retries it", () => {
  mocks.settingsLoading = false;
  render(<WorktreeIsolationSettings />);
  expectDisabled(screen.getByRole("switch", { name: "Worktree isolation" }));
  expect(screen.getByRole("status").textContent).toContain(
    "couldn't load your settings",
  );
  fireEvent.click(screen.getByRole("button", { name: "Retry" }));
  expect(mocks.refresh).toHaveBeenCalledTimes(1);
  expect(mocks.update).not.toHaveBeenCalled();
});

it("announces a failed read in a status region mounted before it", () => {
  const { rerender } = render(<WorktreeIsolationSettings />);
  // Present but silent while loading, so screen readers track its changes.
  const status = screen.getByRole("status");
  expect(status.textContent).toBe("");

  mocks.settingsLoading = false;
  rerender(<WorktreeIsolationSettings />);
  expect(screen.getByRole("status")).toBe(status);
  expect(status.textContent).toContain("couldn't load your settings");
});

it("turns isolation on and explains how worktrees are kept", () => {
  mocks.settings = {};
  mocks.settingsLoading = false;
  const { rerender } = render(<WorktreeIsolationSettings />);
  expect(screen.queryByRole("button", { name: "Retry" })).toBeNull();
  fireEvent.click(screen.getByRole("switch", { name: "Worktree isolation" }));
  expect(mocks.update).toHaveBeenCalledWith({ enableWorktreeIsolation: true });
  expect(screen.queryByText(/Worktrees are kept/)).toBeNull();

  mocks.settings = { enableWorktreeIsolation: true };
  rerender(<WorktreeIsolationSettings />);
  expect(
    screen.getByText(/Worktrees are kept after their work is merged/),
  ).toBeTruthy();
  // There is no longer a per-app limit or idle cleanup to configure.
  expect(screen.queryByText(/per app/)).toBeNull();
  expect(screen.queryByText(/Clean up idle/)).toBeNull();
});
