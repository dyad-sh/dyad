import "@testing-library/jest-dom/vitest";
import { expect, it, vi } from "vitest";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  DropdownMenu,
  DropdownMenuTrigger,
  DropdownMenuContent,
} from "./ui/dropdown-menu";
import { ClaudeCodeSubscriptionMenu } from "./ClaudeCodeSubscriptionMenu";

vi.mock("./ClaudeCodeUsage", () => ({
  ClaudeCodeUsage: ({ open }: { open: boolean }) =>
    open ? <p>Claude usage details</p> : null,
}));

const trigger = () =>
  screen.getByRole("menuitem", {
    name: "Claude Code. Experimental. Open submenu.",
  });

async function open(
  connected = true,
  fail = false,
  enabled = true,
  subscription = true,
  apiSignIn?: boolean,
) {
  const enablement = fail
    ? vi.fn().mockRejectedValue(new Error("Could not enable subscription"))
    : vi.fn().mockResolvedValue(undefined);
  const refresh = vi.fn();
  const nativeToolsChange = vi.fn().mockResolvedValue(undefined);
  const user = userEvent.setup();
  render(
    <QueryClientProvider client={new QueryClient()}>
      <DropdownMenu>
        <DropdownMenuTrigger>Models</DropdownMenuTrigger>
        <DropdownMenuContent>
          <ClaudeCodeSubscriptionMenu
            enabled={enabled}
            onEnabledChange={enablement}
            connected={connected}
            subscription={subscription}
            apiSignIn={apiSignIn}
            detail="CLI connection details"
            onRefresh={refresh}
            nativeTools={false}
            onNativeToolsChange={nativeToolsChange}
          />
        </DropdownMenuContent>
      </DropdownMenu>
    </QueryClientProvider>,
  );
  await user.click(screen.getByRole("button", { name: "Models" }));
  expect(screen.queryByText("CLI connection details")).not.toBeInTheDocument();
  expect(trigger().querySelector("svg")).not.toBeNull();
  expect(trigger()).toHaveTextContent("Experimental");
  await user.click(trigger());
  await screen.findByRole("menuitemcheckbox", {
    name: "Use Claude Code",
  });
  // The native tools toggle has its own badge while the subscription is on.
  expect(screen.getAllByText("Experimental")).toHaveLength(enabled ? 2 : 1);
  return { user, refresh, enablement, nativeToolsChange };
}

it.each([true, false])(
  "toggles subscription enablement from %s without closing",
  async (enabled) => {
    const { user, enablement } = await open(true, false, enabled);
    const toggle = screen.getByRole("menuitemcheckbox", {
      name: "Use Claude Code",
    });
    expect(toggle).toHaveAttribute("aria-checked", String(enabled));
    if (!enabled) {
      expect(
        screen.queryByText("CLI connection details"),
      ).not.toBeInTheDocument();
      expect(
        screen.queryByText("Claude usage details"),
      ).not.toBeInTheDocument();
      expect(screen.queryByText("Refresh connection")).not.toBeInTheDocument();
    }
    await user.click(toggle);
    await waitFor(() => expect(enablement).toHaveBeenCalledWith(!enabled));
    expect(trigger()).toHaveTextContent("Experimental");
  },
);

it("shows a failed enablement update", async () => {
  const { user } = await open(true, true, false);
  await user.click(
    screen.getByRole("menuitemcheckbox", {
      name: "Use Claude Code",
    }),
  );
  expect(await screen.findByRole("alert")).toHaveTextContent(
    "Could not enable subscription",
  );
});

it("opens the branded submenu, displays usage, and refreshes without closing", async () => {
  const { user, refresh } = await open();
  expect(screen.getByText("Claude usage details")).toBeInTheDocument();
  await user.click(screen.getByRole("button", { name: "Refresh connection" }));
  expect(refresh).toHaveBeenCalledOnce();
  expect(
    screen.getByText("Connected · Claude subscription"),
  ).toBeInTheDocument();
  expect(screen.queryByRole("note")).not.toBeInTheDocument();
  expect(screen.queryByText("CLI connection details")).not.toBeInTheDocument();
});

it("warns that a sign-in without a subscription is billed per token", async () => {
  const { user } = await open(true, false, true, false);
  expect(screen.getByText("Connected · API billing")).toBeInTheDocument();
  expect(screen.getByRole("note")).toHaveTextContent(
    /not a Claude subscription.*billed per token.*add up quickly/,
  );
  expect(screen.queryByText("Claude usage details")).not.toBeInTheDocument();
  await user.hover(screen.getByRole("button", { name: "Billing details" }));
  expect(
    await screen.findByText(/Billed per token to your API account/),
  ).toBeInTheDocument();
  expect(
    screen.queryByText(/Claude subscription limits apply/),
  ).not.toBeInTheDocument();
});

it("describes API billing in the tooltip when the CLI is too old to connect", async () => {
  const { user } = await open(false, false, true, false, true);
  await user.hover(screen.getByRole("button", { name: "Billing details" }));
  expect(
    await screen.findByText(/Billed per token to your API account/),
  ).toBeInTheDocument();
});

it("does not promise a subscription before Claude Code is connected", async () => {
  const { user } = await open(false);
  await user.hover(screen.getByRole("button", { name: "Billing details" }));
  expect(
    await screen.findByText(/Billed to the account Claude Code is signed in/),
  ).toBeInTheDocument();
});

it("keeps disconnect instructions and allows disabling subscription usage", async () => {
  const { user, enablement } = await open(false);
  expect(screen.getByText("CLI connection details")).toBeInTheDocument();
  expect(screen.queryByText("Claude usage details")).not.toBeInTheDocument();
  await user.click(
    screen.getByRole("menuitemcheckbox", { name: "Use Claude Code" }),
  );
  await waitFor(() => expect(enablement).toHaveBeenCalledWith(false));
});

it("keeps billing explanations out of the menu body", async () => {
  await open();
  expect(
    screen.queryByText(/Claude subscription limits apply/),
  ).not.toBeInTheDocument();
  expect(
    screen.getByRole("button", { name: "Billing details" }),
  ).toBeInTheDocument();
  expect(screen.queryByText("Use API / Pro models")).not.toBeInTheDocument();
});

it("offers the native tools toggle only while the subscription is enabled", async () => {
  const { user, nativeToolsChange } = await open(true, false, true);
  const toggle = screen.getByRole("menuitemcheckbox", {
    name: "Use native Claude Code tools. Experimental.",
  });
  expect(toggle).toHaveTextContent("Experimental");
  await user.click(toggle);
  await waitFor(() => expect(nativeToolsChange).toHaveBeenCalledWith(true));
  expect(
    screen.getByText(/Includes Bash, which runs on your machine/),
  ).toBeInTheDocument();
});

it("hides the native tools toggle while the subscription is disabled", async () => {
  await open(true, false, false);
  expect(
    screen.queryByRole("menuitemcheckbox", {
      name: "Use native Claude Code tools. Experimental.",
    }),
  ).not.toBeInTheDocument();
});
