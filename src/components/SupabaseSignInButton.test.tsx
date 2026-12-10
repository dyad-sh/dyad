import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { SupabaseSignInButton } from "./SupabaseSignInButton";

const mocks = vi.hoisted(() => ({
  settings: {} as Record<string, unknown> | null,
  flowState: { status: "disconnected" } as Record<string, unknown>,
  isFlowActive: false,
  isFinishing: false,
  signIn: vi.fn(),
  cancel: vi.fn(),
  hookProps: [] as unknown[],
}));

vi.mock("@/hooks/useSettings", () => ({
  useSettings: () => ({ settings: mocks.settings }),
}));

vi.mock("@/hooks/useSupabaseSignIn", () => ({
  useSupabaseSignIn: (props: unknown) => {
    mocks.hookProps.push(props);
    return {
      flowState: mocks.flowState,
      isFlowActive: mocks.isFlowActive,
      isFinishing: mocks.isFinishing,
      signIn: mocks.signIn,
      cancel: mocks.cancel,
    };
  },
}));

vi.mock("react-i18next", () => ({
  useTranslation: () => ({
    t: (key: string) =>
      ({
        "integrations.supabase.reconnect": "Reconnect Supabase",
        "integrations.supabase.completingSignIn":
          "Complete sign-in in your browser…",
        "integrations.supabase.waitingForSignIn":
          "Waiting for Supabase sign-in…",
        "integrations.supabase.finishingSignIn": "Finishing sign-in…",
        "integrations.supabase.cancelSignIn": "Cancel sign-in",
      })[key] ?? key,
  }),
}));

const invocationRef = {
  kind: "connection-flow",
  entityKey: "supabase",
  operationId: "supabase-sign-in-button-test",
};

function signInButton() {
  return screen.getByTestId("supabase-reconnect-sign-in-button");
}

function cancelButton() {
  return screen.queryByTestId("cancel-supabase-reconnect-button");
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.settings = {};
  mocks.flowState = { status: "disconnected" };
  mocks.isFlowActive = false;
  mocks.isFinishing = false;
  mocks.hookProps = [];
});

afterEach(cleanup);

it("starts a reconnect sign-in for the app", () => {
  render(<SupabaseSignInButton appId={7} />);

  expect(mocks.hookProps.at(-1)).toEqual({ appId: 7, reconnect: true });
  expect(signInButton()).toBeEnabled();
  expect(signInButton()).toHaveTextContent("Reconnect Supabase");
  expect(cancelButton()).toBeNull();

  fireEvent.click(signInButton());
  expect(mocks.signIn).toHaveBeenCalledOnce();
});

it("stays disabled until settings load", () => {
  mocks.settings = null;
  render(<SupabaseSignInButton />);

  expect(signInButton()).toBeDisabled();
  expect(signInButton()).toHaveTextContent("Reconnect Supabase");
});

it.each([
  {
    status: "starting",
    isFlowActive: true,
    label: "Complete sign-in in your browser…",
  },
  {
    status: "awaiting-return",
    isFlowActive: true,
    label: "Waiting for Supabase sign-in…",
  },
  {
    status: "exchanging-token",
    isFlowActive: true,
    label: "Finishing sign-in…",
  },
])(
  "shows $label and offers cancel while the flow is $status",
  ({ status, isFlowActive, label }) => {
    mocks.flowState = { status, provider: "supabase", invocationRef };
    mocks.isFlowActive = isFlowActive;
    render(<SupabaseSignInButton appId={7} />);

    expect(signInButton()).toBeDisabled();
    expect(signInButton()).toHaveTextContent(label);

    fireEvent.click(cancelButton()!);
    expect(mocks.cancel).toHaveBeenCalledOnce();
  },
);

it("shows a finishing label without cancel once its sign-in connected", () => {
  mocks.flowState = {
    status: "connected",
    provider: "supabase",
    invocationRef,
  };
  mocks.isFinishing = true;
  render(<SupabaseSignInButton appId={7} />);

  expect(signInButton()).toBeDisabled();
  expect(signInButton()).toHaveTextContent("Finishing sign-in…");
  expect(signInButton()).not.toHaveTextContent(/browser/);
  expect(cancelButton()).toBeNull();
});
