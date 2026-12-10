import "@testing-library/jest-dom/vitest";
import { describe, expect, it, vi } from "vitest";
import { act, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import {
  Outlet,
  RouterProvider,
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
} from "@tanstack/react-router";
import { AppList } from "./AppList";

vi.mock("@/hooks/useLoadApps", () => ({
  useLoadApps: () => ({ apps: [], loading: false, error: null }),
}));
vi.mock("@/hooks/useAppCollections", () => ({
  useAppCollections: () => ({ collections: [] }),
}));
vi.mock("@/hooks/useSettings", () => ({
  useSettings: () => ({ settings: { enableMultiWindow: false } }),
}));
vi.mock("./AppSearchDialog", () => ({
  AppSearchDialog: ({ open }: { open: boolean }) =>
    open ? <div data-testid="app-search-dialog" /> : null,
}));

// Mount the sidebar app list under a real in-memory router so the
// Home-vs-elsewhere controls follow actual route changes, including the
// navigation that the New App button itself triggers.
async function renderAppListAt(initialPath: "/" | "/apps") {
  const rootRoute = createRootRoute({
    component: () => (
      <>
        <AppList show />
        <Outlet />
      </>
    ),
  });
  const routeTree = rootRoute.addChildren([
    createRoute({
      getParentRoute: () => rootRoute,
      path: "/",
      component: () => <div data-testid="home-route" />,
    }),
    createRoute({
      getParentRoute: () => rootRoute,
      path: "/apps",
      component: () => <div data-testid="apps-route" />,
    }),
  ]);
  const router = createRouter({
    routeTree,
    history: createMemoryHistory({ initialEntries: [initialPath] }),
  });
  render(<RouterProvider router={router} />);
  await screen.findByTestId(initialPath === "/" ? "home-route" : "apps-route");
  return router;
}

function expectHomeControls() {
  expect(
    screen.queryByRole("button", { name: "New App" }),
  ).not.toBeInTheDocument();
  expect(screen.getByTestId("search-apps-button")).toHaveTextContent(
    "Search apps…",
  );
}

function expectNonHomeControls() {
  expect(screen.getByRole("button", { name: "New App" })).toBeInTheDocument();
  const searchButton = screen.getByTestId("search-apps-button");
  expect(searchButton).toHaveAccessibleName("Search Apps");
  expect(searchButton).not.toHaveTextContent("Search apps…");
}

describe("AppList sidebar controls", () => {
  it("shows only a full-width search button on Home", async () => {
    await renderAppListAt("/");

    expectHomeControls();

    await userEvent.click(screen.getByTestId("search-apps-button"));
    expect(screen.getByTestId("app-search-dialog")).toBeInTheDocument();
  });

  it("shows New App beside an icon-only search button off Home", async () => {
    await renderAppListAt("/apps");

    expectNonHomeControls();

    await userEvent.click(screen.getByTestId("search-apps-button"));
    expect(screen.getByTestId("app-search-dialog")).toBeInTheDocument();
  });

  it("New App navigates Home and collapses into full-width search", async () => {
    const router = await renderAppListAt("/apps");

    await userEvent.click(screen.getByRole("button", { name: "New App" }));

    expect(await screen.findByTestId("home-route")).toBeInTheDocument();
    expect(router.state.location.pathname).toBe("/");
    expectHomeControls();
  });

  it("restores New App after leaving Home", async () => {
    const router = await renderAppListAt("/");
    expectHomeControls();

    await act(() => router.navigate({ to: "/apps" }));

    expect(await screen.findByTestId("apps-route")).toBeInTheDocument();
    expectNonHomeControls();
  });
});
