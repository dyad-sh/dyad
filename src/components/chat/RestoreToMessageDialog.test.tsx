import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { useState } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { RestoreToMessageEligibility } from "@/ipc/types";
import { IsolatedRestoreImpact } from "./IsolatedRestoreImpact";
import { RestoreToMessageDialog } from "./RestoreToMessageDialog";

type Eligibility = {
  data: RestoreToMessageEligibility | undefined;
  isFetchedAfterMount: boolean;
  isError: boolean;
  error: Error | null;
  refetch: () => Promise<{ data: RestoreToMessageEligibility | undefined }>;
};

const mocks = vi.hoisted(() => ({
  eligibility: null as unknown as Eligibility,
}));

vi.mock("@/hooks/useRestoreToMessageEligibility", () => ({
  useRestoreToMessageEligibility: () => mocks.eligibility,
}));

const ISOLATED: Extract<RestoreToMessageEligibility, { kind: "isolated" }> = {
  kind: "isolated",
  key: {
    branch: "main",
    tip: "a".repeat(40),
    squash: "b".repeat(40),
    target: "c".repeat(40),
  },
  keptTurnCount: 0,
  keptPrompts: [],
  droppedTurnCount: 1,
  laterCommitCount: 0,
  laterOtherCommitCount: 0,
  rebuilt: false,
  database: null,
};

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

/** Mounts the dialog only while open, as `ChatMessage` does. */
function Harness({
  onRestore,
}: {
  onRestore: (restoreCodebase: boolean, key?: unknown) => void;
}) {
  const [open, setOpen] = useState(true);
  return open ? (
    <RestoreToMessageDialog
      open
      onOpenChange={setOpen}
      appId={1}
      chatId={2}
      messageId={3}
      isRepairTurn={false}
      canRestore
      isStreaming={false}
      restoreTargetBranch={null}
      onRestore={(restoreCodebase, key) => {
        setOpen(false);
        onRestore(restoreCodebase, key);
      }}
    />
  ) : null;
}

beforeEach(() => {
  mocks.eligibility = {
    data: ISOLATED,
    isFetchedAfterMount: true,
    isError: false,
    error: null,
    refetch: vi.fn(async () => ({ data: ISOLATED })),
  };
});

afterEach(() => {
  cleanup();
});

it("does not restore the code when the dialog is cancelled during the impact recheck", async () => {
  const recheck = deferred<{ data: RestoreToMessageEligibility }>();
  mocks.eligibility.refetch = () => recheck.promise;
  const onRestore = vi.fn();
  render(<Harness onRestore={onRestore} />);

  fireEvent.click(screen.getByTestId("confirm-restore-to-message-button"));
  // A second choice waits for the pending one; Cancel abandons it.
  expect(screen.getByTestId("fork-chat-button").hasAttribute("disabled")).toBe(
    true,
  );
  fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
  await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());

  await act(async () => {
    recheck.resolve({ data: ISOLATED });
    await recheck.promise;
  });
  expect(onRestore).not.toHaveBeenCalled();
});

it("restores with the confirmed impact when the recheck matches", async () => {
  const onRestore = vi.fn();
  render(<Harness onRestore={onRestore} />);

  fireEvent.click(screen.getByTestId("confirm-restore-to-message-button"));

  await waitFor(() =>
    expect(onRestore).toHaveBeenCalledWith(true, ISOLATED.key),
  );
});

it("keeps code restore disabled until a read made since opening, and after a failed refetch", () => {
  mocks.eligibility.isFetchedAfterMount = false;
  const { rerender } = render(<Harness onRestore={vi.fn()} />);
  const confirm = () => screen.getByTestId("confirm-restore-to-message-button");
  expect(confirm().hasAttribute("disabled")).toBe(true);

  mocks.eligibility = { ...mocks.eligibility, isFetchedAfterMount: true };
  rerender(<Harness onRestore={vi.fn()} />);
  expect(confirm().hasAttribute("disabled")).toBe(false);

  // A failed background refetch keeps the stale data; the dialog says the
  // check failed, and the button must agree.
  mocks.eligibility = {
    ...mocks.eligibility,
    isError: true,
    error: new Error("Git failed"),
  };
  rerender(<Harness onRestore={vi.fn()} />);
  expect(confirm().hasAttribute("disabled")).toBe(true);
  expect(
    screen.getByTestId("restore-code-unavailable-reason").textContent,
  ).toContain("Git failed");
});

it("says when some kept responses' prompts are not listed", () => {
  render(
    <IsolatedRestoreImpact
      target={{
        ...ISOLATED,
        keptTurnCount: 3,
        keptPrompts: ["Add a footer"],
      }}
    />,
  );
  expect(screen.getByTestId("restore-code-kept-turns").textContent).toBe(
    "Keeps the 3 earlier responses merged together with it: “Add a footer”, and 2 more.",
  );
});
