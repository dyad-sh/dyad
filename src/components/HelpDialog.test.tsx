import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Provider, createStore, useSetAtom } from "jotai";
import { useEffect } from "react";
import { HelpDialog } from "./HelpDialog";
import { helpDialogAtom } from "@/atoms/helpDialogAtom";
import { selectedChatIdAtom } from "@/atoms/chatAtoms";
import {
  PROSE_BUDGET,
  SCREENSHOT_ALT,
  SCREENSHOT_PASTE_REMINDER,
} from "@/lib/issueBody";

const mocks = vi.hoisted(() => ({
  getSystemDebugInfo: vi.fn(),
  getSessionDebugBundle: vi.fn(),
  uploadToSignedUrl: vi.fn(),
  uploadScreenshot: vi.fn(),
  cancelUpload: vi.fn(),
  openExternalUrl: vi.fn(),
  takeScreenshot: vi.fn(),
  recopyScreenshot: vi.fn(),
  discardScreenshot: vi.fn(),
  showError: vi.fn(),
  showInfo: vi.fn(),
  // Overridable per test; the default pair keeps the model lines out of the
  // body, which most of these tests rely on.
  settings: null as unknown,
  chatById: null as ((id: number | null) => unknown) | null,
}));

vi.mock("@/ipc/types", () => ({
  ipc: {
    system: {
      getSystemDebugInfo: mocks.getSystemDebugInfo,
      openExternalUrl: mocks.openExternalUrl,
      uploadToSignedUrl: mocks.uploadToSignedUrl,
      uploadScreenshot: mocks.uploadScreenshot,
      cancelUpload: mocks.cancelUpload,
      takeScreenshot: mocks.takeScreenshot,
      recopyScreenshot: mocks.recopyScreenshot,
      discardScreenshot: mocks.discardScreenshot,
    },
    misc: { getSessionDebugBundle: mocks.getSessionDebugBundle },
  },
}));

// Stable across renders, matching the real client, so effects keyed on it do
// not re-run.
const posthogClient = vi.hoisted(() => ({ capture: vi.fn() }));

vi.mock("posthog-js/react", () => ({
  usePostHog: () => posthogClient,
}));

// Resolves against the real English bundle rather than echoing the key, so
// these tests assert on the copy a reporter sees and a mistyped key fails
// here instead of shipping.
vi.mock("react-i18next", async () => {
  const home = (await import("@/i18n/locales/en/home.json")).default;
  const common = (await import("@/i18n/locales/en/common.json")).default;
  const bundles: Record<string, unknown> = { home, common };
  // An unprefixed key is looked up in the hook's namespaces in order, then in
  // the app's defaultNS, as it would be at runtime.
  const translator =
    (hookNs: string[]) => (key: string, vars?: Record<string, string>) => {
      const [prefix, path] = key.includes(":") ? key.split(":") : [null, key];
      const lookup = (ns: string) =>
        path
          .split(".")
          .reduce<unknown>(
            (node, part) => (node as Record<string, unknown>)?.[part],
            bundles[ns],
          );
      const value = (prefix ? [prefix] : [...hookNs, "common"])
        .map(lookup)
        .find((found) => typeof found === "string");
      if (typeof value !== "string")
        throw new Error(`Missing i18n key: ${key}`);
      // i18next substitutes {{name}}; without it a placeholder would render
      // literally here and the test would pass on copy no reporter ever sees.
      return value.replace(/\{\{(\w+)\}\}/g, (match, name: string) =>
        vars && name in vars ? vars[name] : match,
      );
    };
  return {
    useTranslation: (ns?: string | string[]) => ({
      t: translator(Array.isArray(ns) ? ns : ns ? [ns] : []),
    }),
  };
});

vi.mock("@/hooks/useSettings", () => ({
  useSettings: () => ({ settings: mocks.settings }),
}));

vi.mock("@/hooks/useUserBudgetInfo", () => ({
  useUserBudgetInfo: () => ({ userBudget: { redactedUserId: "user-abc" } }),
}));

// Both are react-query backed and only feed the "Selected Model"/"Effort Level"
// diagnostic lines, which these tests do not assert on.
vi.mock("@/hooks/useChatMode", () => ({
  useChatMode: (id: number | null) => ({
    chat: mocks.chatById ? mocks.chatById(id) : null,
  }),
}));

vi.mock("@/hooks/useLanguageModelsByProviders", () => ({
  useLanguageModelsByProviders: () => ({ data: undefined }),
}));

vi.mock("@/lib/toast", () => ({
  showError: mocks.showError,
  showInfo: mocks.showInfo,
}));

vi.mock("./HelpBotDialog", () => ({ HelpBotDialog: () => null }));

vi.mock("framer-motion", () => ({
  motion: {
    div: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  },
  AnimatePresence: ({ children }: { children: React.ReactNode }) => (
    <>{children}</>
  ),
}));

vi.mock("./ui/dialog", () => ({
  Dialog: ({
    open,
    onOpenChange,
    children,
  }: {
    open: boolean;
    onOpenChange?: (open: boolean) => void;
    children: React.ReactNode;
  }) =>
    open ? (
      <div>
        {/* Stands in for Esc, the overlay, and the built-in close button. */}
        <button onClick={() => onOpenChange?.(false)}>
          mock-dialog-dismiss
        </button>
        {children}
      </div>
    ) : null,
  DialogContent: ({ children }: { children: React.ReactNode }) => (
    <div>{children}</div>
  ),
  DialogHeader: ({ children }: { children: React.ReactNode }) => (
    <div>{children}</div>
  ),
  DialogTitle: ({ children }: { children: React.ReactNode }) => (
    <h2>{children}</h2>
  ),
  DialogDescription: ({ children }: { children: React.ReactNode }) => (
    <p>{children}</p>
  ),
}));

const debugInfo = {
  nodeVersion: "20.0.0",
  pnpmVersion: "9.0.0",
  nodePath: "/usr/bin/node",
  telemetryId: "telemetry-id",
  telemetryConsent: "opted_in",
  telemetryUrl: "https://example.test",
  dyadVersion: "1.2.3",
  platform: "linux",
  architecture: "x64",
  logs: "logs",
  updaterLogs: null,
  selectedLanguageModel: "auto",
};

const bundle = {
  chat: { messages: [{ id: 1, role: "user", content: "hi" }] },
  codebase: "codebase",
  logs: "logs",
  updaterLogs: null,
  system: debugInfo,
  settings: {},
  app: {},
  providers: [],
  mcpServers: [],
};

const crashDump = {
  file: "crash-2026-07-15T20-39-37-038Z-3a7781f0.dmp",
  crashedAt: "2026-07-15T20:39:37.039Z",
  readable: true,
  ptype: "browser",
  crashReason: "SIGSEGV",
};

function OpenHelpDialog() {
  const setHelpDialog = useSetAtom(helpDialogAtom);
  const setSelectedChatId = useSetAtom(selectedChatIdAtom);
  useEffect(() => {
    setSelectedChatId(1);
    setHelpDialog({ open: true });
  }, [setHelpDialog, setSelectedChatId]);
  return (
    <>
      {/* Stands in for the sidebar's Help button. */}
      <button onClick={() => setHelpDialog({ open: true })}>reopen-help</button>
      {/* Stands in for ForceCloseDialog's crash-triggered report. */}
      <button onClick={() => setHelpDialog({ open: true, uploadChatId: 42 })}>
        force-close-report
      </button>
      {/* Stands in for having no chat open. */}
      <button onClick={() => setSelectedChatId(null)}>clear-chat</button>
      {/* Stands in for the reporter moving to a different chat. */}
      <button onClick={() => setSelectedChatId(2)}>other-chat</button>
      <HelpDialog />
    </>
  );
}

/**
 * A fresh store per test. Without it the crash-report atom set by one test is
 * still live when the next one mounts, and HelpDialog's effects run before the
 * harness can clear it.
 */
function renderHelp(options?: { reactStrictMode?: boolean }) {
  return render(
    <Provider store={createStore()}>
      <OpenHelpDialog />
    </Provider>,
    options,
  );
}

function urlOfOpenedIssue(): URL {
  return new URL(mocks.openExternalUrl.mock.calls.at(-1)?.[0] as string);
}

function bodyOfOpenedIssue(): string {
  return urlOfOpenedIssue().searchParams.get("body") ?? "";
}

/** Help -> Report a Bug -> a filled-in form. */
async function openForm(description = "the preview goes blank") {
  renderHelp();
  fireEvent.click(await screen.findByText("Report a Bug"));
  const field = await screen.findByLabelText(/What happened/);
  fireEvent.change(field, { target: { value: description } });
  return field as HTMLTextAreaElement;
}

const submit = () =>
  fireEvent.click(screen.getByRole("button", { name: /Create GitHub issue/ }));

const captureBar = () => screen.queryByTestId("screenshot-capture-bar");

/** Presses Capture on the bar the form leaves behind when it steps aside. */
const captureFromBar = async () => {
  fireEvent.click(
    await screen.findByRole("button", { name: /Capture screenshot/ }),
  );
};

/** Asks for a screenshot from the form and starts the capture from the bar. */
const askForScreenshot = async () => {
  fireEvent.click(screen.getByRole("button", { name: /Add a screenshot/ }));
  await captureFromBar();
};

/** Asks for a retake from the form and starts the capture from the bar. */
const askForRetake = async () => {
  fireEvent.click(screen.getByRole("button", { name: /Retake/ }));
  await captureFromBar();
};

/** A screenshot, asked for and captured, back on the form. */
const addScreenshot = async () => {
  await askForScreenshot();
  return screen.findByAltText("Screenshot of the Dyad window");
};

const fileIt = async () => {
  submit();
  await waitFor(() => expect(mocks.openExternalUrl).toHaveBeenCalled());
};

/** What the upload service answers for a screenshot. */
const SIGNED_SCREENSHOT = {
  uploadUrl: "https://upload.test/signed-screenshot",
  publicUrl: "https://storage.test/dyad-issue-screenshots/abc.png",
  requiredHeaders: {
    "Content-Type": "image/png",
    "x-goog-custom-time": "2026-09-23T22:33:26.077Z",
    "x-goog-content-length-range": "0,10485760",
  },
};

/**
 * Stands in for the upload service. Session URLs always come back; screenshot
 * URLs come back unless the service is "down", which is how a test gets the
 * clipboard fallback instead of an embedded image.
 */
function stubUploadService({
  screenshots = "up",
}: { screenshots?: "up" | "down" } = {}) {
  vi.stubGlobal(
    "fetch",
    vi.fn().mockImplementation(async (url: string) => {
      if (url.endsWith("/generate-screenshot-upload-url")) {
        return screenshots === "up"
          ? { ok: true, status: 200, json: async () => SIGNED_SCREENSHOT }
          : { ok: false, status: 503, json: async () => ({ error: "down" }) };
      }
      return {
        ok: true,
        status: 200,
        json: async () => ({
          uploadUrl: "https://upload.test/signed",
          filename: "abc.json",
        }),
      };
    }),
  );
}

/**
 * The tests below that restore the clipboard are the fallback path, which
 * only runs once the upload has failed. Each of them says so up front.
 */
const screenshotUploadDown = () => stubUploadService({ screenshots: "down" });

beforeEach(() => {
  // reset, not clear: clearAllMocks keeps implementations AND leaves any
  // unconsumed mock*Once queue in place, so a test that stops short of
  // draining its own queue would hand the leftovers to the next one.
  vi.resetAllMocks();
  mocks.settings = null;
  mocks.chatById = null;
  mocks.getSystemDebugInfo.mockResolvedValue(debugInfo);
  mocks.getSessionDebugBundle.mockResolvedValue(bundle);
  mocks.uploadToSignedUrl.mockResolvedValue({ uploaded: true });
  mocks.uploadScreenshot.mockResolvedValue({ uploaded: true });
  mocks.cancelUpload.mockResolvedValue({ cancelled: true });
  mocks.recopyScreenshot.mockResolvedValue({ copied: true });
  mocks.discardScreenshot.mockResolvedValue({ discarded: true });
  mocks.takeScreenshot.mockResolvedValue({
    dataUrl: "data:image/png;base64,AAAA",
    captureId: "capture-1",
  });
  stubUploadService();
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("HelpDialog report flow", () => {
  it("goes straight from Help to the form", async () => {
    renderHelp();
    fireEvent.click(await screen.findByText("Report a Bug"));

    expect(await screen.findByLabelText(/What happened/)).toBeTruthy();
    expect(posthogClient.capture).toHaveBeenCalledWith("issue-form:opened", {
      source: "report-bug",
    });
  });

  it("keeps the submit button out of the scrolling fields", async () => {
    await openForm();
    const fields = screen.getByTestId("issue-form-fields");

    expect(fields.contains(screen.getByLabelText(/What happened/))).toBe(true);
    expect(
      fields.contains(
        screen.getByRole("button", { name: /Create GitHub issue/ }),
      ),
    ).toBe(false);
  });

  it("files the report with the description in the body", async () => {
    await openForm("the preview goes blank after a branch switch");
    await fileIt();

    const body = bodyOfOpenedIssue();
    expect(body).toContain("the preview goes blank after a branch switch");
    expect(body).toContain("Screenshot status: declined");
    expect(urlOfOpenedIssue().searchParams.get("labels")).toContain("bug");
  });

  it("will not submit without a description of some substance", async () => {
    renderHelp();
    fireEvent.click(await screen.findByText("Report a Bug"));
    fireEvent.change(await screen.findByLabelText(/What happened/), {
      target: { value: "asdf" },
    });

    submit();

    expect(mocks.openExternalUrl).not.toHaveBeenCalled();
    expect(screen.getByRole("alert").textContent).toContain(
      "Please describe what happened",
    );
    expect(document.activeElement?.id).toBe("issue-description");
  });

  it("accepts a short but real description", async () => {
    await openForm("it crashed");
    await fileIt();
    expect(bodyOfOpenedIssue()).toContain("it crashed");
  });

  it("offers an explicit opt-out after a blocked submit and files without a description", async () => {
    renderHelp();
    fireEvent.click(await screen.findByText("Report a Bug"));
    await screen.findByLabelText(/What happened/);
    expect(
      screen.queryByRole("checkbox", { name: "Submit without a description" }),
    ).toBeNull();

    submit();
    expect(mocks.openExternalUrl).not.toHaveBeenCalled();
    expect(
      screen.getByText("Bug descriptions help us help you faster"),
    ).toBeTruthy();
    const skip = screen.getByRole("checkbox", {
      name: "Submit without a description",
    });
    fireEvent.click(skip);
    expect(screen.queryByRole("alert")).toBeNull();
    expect(
      screen.getByLabelText(/What happened/).hasAttribute("required"),
    ).toBe(false);

    await fileIt();
    expect(bodyOfOpenedIssue()).toContain("## What happened");
    expect(bodyOfOpenedIssue()).toContain("Screenshot status: declined");
  });

  it("restores the description requirement when the opt-out is unchecked", async () => {
    renderHelp();
    fireEvent.click(await screen.findByText("Report a Bug"));
    await screen.findByLabelText(/What happened/);
    submit();
    const skip = screen.getByRole("checkbox", {
      name: "Submit without a description",
    });
    fireEvent.click(skip);
    fireEvent.click(skip);
    submit();
    expect(screen.getByRole("alert")).toBeTruthy();
    expect(mocks.openExternalUrl).not.toHaveBeenCalled();
    expect(
      screen.getByLabelText(/What happened/).hasAttribute("required"),
    ).toBe(true);
  });

  it("treats whitespace as empty and clears the message once filled", async () => {
    renderHelp();
    fireEvent.click(await screen.findByText("Report a Bug"));
    const field = await screen.findByLabelText(/What happened/);
    fireEvent.change(field, { target: { value: "          " } });
    submit();
    expect(screen.getByRole("alert")).toBeTruthy();

    fireEvent.change(field, { target: { value: "it goes blank" } });

    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("stops typing at the cap and says where to finish", async () => {
    const field = await openForm("x".repeat(PROSE_BUDGET + 200));

    expect(field.value).toHaveLength(PROSE_BUDGET);
    expect(
      screen.getByText(/You can finish writing your description on GitHub/),
    ).toBeTruthy();
  });

  it("leaves the caret where it was when an edit is clipped", async () => {
    const field = await openForm("a".repeat(PROSE_BUDGET));

    // Type one character ten in: there is no room, so it cannot land.
    fireEvent.change(field, {
      target: {
        value: "a".repeat(10) + "X" + "a".repeat(PROSE_BUDGET - 10),
        selectionStart: 11,
        selectionEnd: 11,
      },
    });

    expect(field.value).toBe("a".repeat(PROSE_BUDGET));
    expect(field.selectionStart).toBe(10);
  });

  it("reports the gate once per form, not once per click", async () => {
    renderHelp();
    fireEvent.click(await screen.findByText("Report a Bug"));

    submit();
    submit();
    submit();

    const blocked = posthogClient.capture.mock.calls.filter(
      (call) => call[0] === "issue-form:blocked",
    );
    expect(blocked).toHaveLength(1);
    expect(blocked[0][1]).toEqual({ source: "report-bug" });
  });

  it("reports the gate once per form even across a capture", async () => {
    renderHelp();
    fireEvent.click(await screen.findByText("Report a Bug"));

    submit();
    await askForScreenshot();
    await screen.findByAltText("Screenshot of the Dyad window");
    submit();

    const blocked = posthogClient.capture.mock.calls.filter(
      (call) => call[0] === "issue-form:blocked",
    );
    expect(blocked).toHaveLength(1);
  });

  it("re-reads diagnostics for each report after a failed read", async () => {
    mocks.getSystemDebugInfo.mockRejectedValueOnce(new Error("no debug info"));

    renderHelp();
    fireEvent.click(await screen.findByText("Report a Bug"));
    expect(
      await screen.findByText(/Diagnostics could not be read/),
    ).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Back" }));
    fireEvent.click(await screen.findByText("Report a Bug"));

    // The next report gets its own read rather than inheriting the failure.
    await waitFor(() =>
      expect(screen.queryByText(/Diagnostics could not be read/)).toBeNull(),
    );
  });

  it("keeps the draft when the reporter closes the dialog mid-form", async () => {
    await openForm("half-written report");

    fireEvent.click(screen.getByText("mock-dialog-dismiss"));
    fireEvent.click(screen.getByText("reopen-help"));

    expect(await screen.findByDisplayValue("half-written report")).toBeTruthy();
  });

  it("re-reads diagnostics for a draft the reporter comes back to", async () => {
    await openForm("half-written report");
    await screen.findByText(/Dyad Version: 1\.2\.3/);

    // The reporter leaves the form up, goes back to the app and makes the bug
    // happen again. The logs worth having are the ones written since, so the
    // read has to wait for them to come back rather than run as they leave.
    fireEvent.click(screen.getByText("mock-dialog-dismiss"));
    expect(mocks.getSystemDebugInfo).toHaveBeenCalledTimes(1);
    mocks.getSystemDebugInfo.mockResolvedValue({
      ...debugInfo,
      dyadVersion: "4.5.6",
    });
    fireEvent.click(screen.getByText("reopen-help"));

    expect(await screen.findByText(/Dyad Version: 4\.5\.6/)).toBeTruthy();
    expect(mocks.getSystemDebugInfo).toHaveBeenCalledTimes(2);
    await fileIt();
    expect(bodyOfOpenedIssue()).toContain("4.5.6");
  });

  it("reads diagnostics for a report started while the form is already up", async () => {
    await openForm("half-written report");
    await screen.findByText(/Dyad Version: 1\.2\.3/);
    mocks.getSystemDebugInfo.mockResolvedValue({
      ...debugInfo,
      dyadVersion: "4.5.6",
    });

    // A crash report replaces the draft in place, so the screen never changes
    // and only the report itself can ask for the new read.
    fireEvent.click(screen.getByText("force-close-report"));
    fireEvent.change(await screen.findByLabelText(/What happened/), {
      target: { value: "it crashed while I was working" },
    });

    expect(await screen.findByText(/Dyad Version: 4\.5\.6/)).toBeTruthy();
    await fileIt();
    const body = bodyOfOpenedIssue();
    expect(body).toContain("4.5.6");
    expect(body).not.toContain("Not available when the report was filed.");
  });

  it("reports the model for the chat the report is about", async () => {
    mocks.settings = {
      selectedModel: { provider: "openai", name: "fallback-model" },
    };
    mocks.chatById = (id) => ({
      modelSelection: {
        provider: "openai",
        name: id === 1 ? "chat-a-model" : "chat-b-model",
        effortLevel: "high",
      },
    });

    // The draft is pinned to chat 1; the reporter then goes to look at another
    // chat before coming back to submit it.
    await openForm("started in the first chat");
    fireEvent.click(screen.getByText("mock-dialog-dismiss"));
    fireEvent.click(screen.getByText("other-chat"));
    fireEvent.click(screen.getByText("reopen-help"));
    await fileIt();

    // The uploaded session is chat 1's, so the model has to be too.
    const body = bodyOfOpenedIssue();
    expect(body).toContain("chat-a-model");
    expect(body).not.toContain("chat-b-model");
  });

  it("keeps the last diagnostics while a reopened draft re-reads", async () => {
    await openForm("half-written report");
    await screen.findByText(/Dyad Version: 1\.2\.3/);

    // The re-read is still in flight, so what the reporter last saw is what
    // goes: filing straight away must not report them as unavailable.
    mocks.getSystemDebugInfo.mockReturnValue(new Promise(() => {}));
    fireEvent.click(screen.getByText("mock-dialog-dismiss"));
    fireEvent.click(screen.getByText("reopen-help"));
    await screen.findByText(/Dyad Version: 1\.2\.3/);
    await fileIt();

    const body = bodyOfOpenedIssue();
    expect(body).toContain("1.2.3");
    expect(body).not.toContain("Not available when the report was filed.");
  });

  it("abandons the draft when the reporter backs out", async () => {
    await openForm("never mind");
    fireEvent.click(screen.getByRole("button", { name: "Back" }));

    expect(await screen.findByText("Need help with Dyad?")).toBeTruthy();
    fireEvent.click(screen.getByText("Report a Bug"));
    expect(
      ((await screen.findByLabelText(/What happened/)) as HTMLTextAreaElement)
        .value,
    ).toBe("");
  });
});

describe("HelpDialog disclosures", () => {
  it("sends system information and a session by default", async () => {
    await openForm();
    await fileIt();

    const body = bodyOfOpenedIssue();
    expect(body).toContain("- Dyad Version:");
    expect(body).toContain("Session ID: v2:abc");
    expect(mocks.uploadToSignedUrl).toHaveBeenCalled();
  });

  it("leaves system information out when it is unticked", async () => {
    await openForm();
    fireEvent.click(
      await screen.findByRole("checkbox", {
        name: "Basic system information and logs",
      }),
    );
    await fileIt();

    const body = bodyOfOpenedIssue();
    expect(body).toContain(
      "## System Information\nNot included by the reporter.",
    );
    expect(body).not.toContain("- Dyad Version:");
  });

  it("does not upload the session when it is unticked", async () => {
    await openForm();
    fireEvent.click(
      await screen.findByRole("checkbox", { name: "Chat session" }),
    );
    await fileIt();

    expect(mocks.uploadToSignedUrl).not.toHaveBeenCalled();
    expect(bodyOfOpenedIssue()).not.toContain("Session ID");
  });

  it("uploads crash dumps and lists them in the issue by default", async () => {
    mocks.getSessionDebugBundle.mockResolvedValue({
      ...bundle,
      crashDumps: { dumps: [crashDump] },
    });
    await openForm();
    await fileIt();

    expect(
      mocks.uploadToSignedUrl.mock.calls.at(-1)?.[0]?.data.crashDumps,
    ).toEqual({ dumps: [crashDump] });
    expect(bodyOfOpenedIssue()).toContain("Crash dumps: 1\n");
  });

  it("says nothing about crash dumps main could not read", async () => {
    // The bundle carries no crashDumps when collection failed.
    await openForm();
    await fileIt();

    expect(bodyOfOpenedIssue()).toContain("Session ID: v2:abc");
    expect(bodyOfOpenedIssue()).not.toContain("Crash dumps");
  });

  it("leaves crash dumps out when they are unticked", async () => {
    mocks.getSessionDebugBundle.mockResolvedValue({
      ...bundle,
      crashDumps: { dumps: [crashDump] },
    });
    await openForm();
    fireEvent.click(
      await screen.findByRole("checkbox", {
        name: "Native crash stack traces",
      }),
    );
    await fileIt();

    const sent = mocks.uploadToSignedUrl.mock.calls.at(-1)?.[0]?.data;
    expect(sent).not.toHaveProperty("crashDumps");
    expect(sent.codebase).toBe("codebase");
    expect(bodyOfOpenedIssue()).toContain("Session ID: v2:abc");
    expect(bodyOfOpenedIssue()).not.toContain("Crash dumps");
  });

  it("offers crash dumps only with the session", async () => {
    await openForm();
    const dumps = await screen.findByRole("checkbox", {
      name: "Native crash stack traces",
    });
    expect(dumps.hasAttribute("data-disabled")).toBe(false);

    fireEvent.click(screen.getByRole("checkbox", { name: "Chat session" }));
    expect(dumps.hasAttribute("data-disabled")).toBe(true);
    // Said on both rows that travel with the session.
    expect(screen.getAllByText("Sent with the chat session.")).toHaveLength(2);
  });

  const otherProgramsBundle = {
    ...bundle,
    otherPrograms: {
      sampledAt: 1,
      intervalSeconds: 300,
      topByCpu: [
        { name: "Slack", processCount: 1, cpuPercent: 40, memoryMB: 300 },
      ],
    },
    memoryDiagnostics: {
      topProcesses: {
        captured: true,
        reason: "memory pressure detected",
        processes: [{ pid: 90, rssKb: 1024, command: "Slack" }],
      },
    },
  };

  it("uploads other programs by default", async () => {
    mocks.getSessionDebugBundle.mockResolvedValue(otherProgramsBundle);
    await openForm();
    await fileIt();

    const sent = mocks.uploadToSignedUrl.mock.calls.at(-1)?.[0]?.data;
    expect(sent.otherPrograms).toEqual(otherProgramsBundle.otherPrograms);
    expect(sent.memoryDiagnostics.topProcesses.captured).toBe(true);
  });

  it("leaves every list of other programs out when unticked", async () => {
    mocks.getSessionDebugBundle.mockResolvedValue(otherProgramsBundle);
    await openForm();
    fireEvent.click(
      await screen.findByRole("checkbox", {
        name: "Other running programs",
      }),
    );
    await fileIt();

    const sent = mocks.uploadToSignedUrl.mock.calls.at(-1)?.[0]?.data;
    expect(sent).not.toHaveProperty("otherPrograms");
    expect(sent.memoryDiagnostics.topProcesses).toEqual({
      captured: false,
      reason: "left out by the reporter",
    });
    expect(sent.codebase).toBe("codebase");
  });

  it("says no other programs were busy when the list is empty", async () => {
    // Measured, but nothing reached 5% of a core, as on an idle machine.
    mocks.getSessionDebugBundle.mockResolvedValue({
      ...otherProgramsBundle,
      otherPrograms: { ...otherProgramsBundle.otherPrograms, topByCpu: [] },
      memoryDiagnostics: {
        topProcesses: { captured: false, reason: "no memory pressure" },
      },
    });
    await openForm();
    for (const summary of screen.getAllByText("Show what will be sent")) {
      fireEvent.click(summary);
    }

    expect(
      await screen.findByText("No other programs were busy enough to list."),
    ).toBeTruthy();
    expect(screen.queryByText("Busiest by CPU")).toBeNull();
  });

  it("says other programs could not be measured without CPU data", async () => {
    // Before two snapshots exist, or when the snapshot failed.
    mocks.getSessionDebugBundle.mockResolvedValue({
      ...otherProgramsBundle,
      otherPrograms: {
        ...otherProgramsBundle.otherPrograms,
        intervalSeconds: null,
        topByCpu: [],
      },
      memoryDiagnostics: {
        topProcesses: { captured: false, reason: "no memory pressure" },
      },
    });
    await openForm();
    for (const summary of screen.getAllByText("Show what will be sent")) {
      fireEvent.click(summary);
    }

    expect(
      await screen.findByText("Other programs couldn't be measured."),
    ).toBeTruthy();
    expect(
      screen.queryByText("No other programs were busy enough to list."),
    ).toBeNull();
  });

  it("offers no session when there is no chat open", async () => {
    renderHelp();
    fireEvent.click(screen.getByText("clear-chat"));
    fireEvent.click(await screen.findByText("Report a Bug"));

    expect(
      screen
        .getByRole("checkbox", { name: "Chat session" })
        .hasAttribute("data-disabled"),
    ).toBe(true);
    // The crash-dump and other-programs rows give the same reason rather
    // than pointing at a session box that cannot be ticked.
    expect(
      screen.getAllByText("Open a chat first to include a session."),
    ).toHaveLength(3);
    expect(screen.queryByText("Sent with the chat session.")).toBeNull();
  });

  it("loads the session only when the disclosure is expanded", async () => {
    await openForm();
    expect(mocks.getSessionDebugBundle).not.toHaveBeenCalled();

    const summaries = screen.getAllByText("Show what will be sent");
    fireEvent.click(summaries[summaries.length - 1]);

    await waitFor(() =>
      expect(mocks.getSessionDebugBundle).toHaveBeenCalledWith({
        chatId: 1,
        fromCrash: false,
      }),
    );
  });

  it("tells unreadable crash dumps apart from there being none", async () => {
    // The bundle carries no crashDumps when main could not read them.
    await openForm();
    const summaries = screen.getAllByText("Show what will be sent");
    fireEvent.click(summaries[summaries.length - 1]);

    expect(
      await screen.findByText("Crash dumps could not be read."),
    ).toBeTruthy();
    expect(screen.queryByText("No crash dumps on this machine.")).toBeNull();
  });

  it("titles a dump it could not read as unreadable", async () => {
    mocks.getSessionDebugBundle.mockResolvedValue({
      ...bundle,
      crashDumps: {
        dumps: [
          {
            file: "crash-locked.dmp",
            crashedAt: "2026-07-15T20:39:37.039Z",
            readable: false,
          },
        ],
      },
    });
    await openForm();
    const summaries = screen.getAllByText("Show what will be sent");
    fireEvent.click(summaries[summaries.length - 1]);

    expect(await screen.findByText(/· Unreadable dump$/)).toBeTruthy();
    expect(screen.queryByText(/· \? · \?$/)).toBeNull();
  });

  it("shows which dump a crash report names before it is sent", async () => {
    mocks.getSessionDebugBundle.mockResolvedValue({
      ...bundle,
      crashDumps: { dumps: [crashDump], triggeringDump: crashDump.file },
    });
    await openForm();
    const summaries = screen.getAllByText("Show what will be sent");
    fireEvent.click(summaries[summaries.length - 1]);

    expect(
      await screen.findByText(
        `This report names ${crashDump.file} as its crash.`,
      ),
    ).toBeTruthy();
    expect(screen.getByText(/· this report's crash$/)).toBeTruthy();
  });

  it("says when a crash report names no dump", async () => {
    mocks.getSessionDebugBundle.mockResolvedValue({
      ...bundle,
      crashDumps: { dumps: [crashDump], triggeringDump: null },
    });
    await openForm();
    const summaries = screen.getAllByText("Show what will be sent");
    fireEvent.click(summaries[summaries.length - 1]);

    expect(
      await screen.findByText("This report names no dump as its crash."),
    ).toBeTruthy();
    expect(screen.queryByText(/this report's crash$/)).toBeNull();
  });

  it("says when there are no crash dumps", async () => {
    mocks.getSessionDebugBundle.mockResolvedValue({
      ...bundle,
      crashDumps: { dumps: [] },
    });
    await openForm();
    const summaries = screen.getAllByText("Show what will be sent");
    fireEvent.click(summaries[summaries.length - 1]);

    expect(
      await screen.findByText("No crash dumps on this machine."),
    ).toBeTruthy();
  });

  it("does not let consent be withdrawn after it has been acted on", async () => {
    let release = (_: unknown) => {};
    mocks.uploadToSignedUrl.mockReturnValue(
      new Promise((resolve) => {
        release = resolve;
      }),
    );

    await openForm();
    submit();
    await screen.findByRole("button", { name: /Preparing your report/ });

    // The upload is already running, so the box must not look changeable.
    const box = screen.getByRole("checkbox", { name: "Chat session" });
    expect(box.hasAttribute("data-disabled")).toBe(true);

    release({ uploaded: true });
    await waitFor(() => expect(mocks.openExternalUrl).toHaveBeenCalled());
  });

  it("does not tear down a newer report when an earlier filing finishes", async () => {
    let release = (_: unknown) => {};
    mocks.uploadToSignedUrl.mockReturnValue(
      new Promise((resolve) => {
        release = resolve;
      }),
    );

    await openForm("the first problem");
    submit();
    await screen.findByRole("button", { name: /Preparing your report/ });

    // Backing out of a filing that is taking too long has to work, and has to
    // leave the reporter able to write a new report.
    fireEvent.click(screen.getByRole("button", { name: "Back" }));
    fireEvent.click(await screen.findByText("Report a Bug"));
    fireEvent.change(await screen.findByLabelText(/What happened/), {
      target: { value: "the second problem" },
    });

    await act(async () => {
      release({ uploaded: true });
    });

    // Back cancels: the abandoned report does not open a browser on top of
    // the one the reporter is now writing, and does not clear it either.
    expect(mocks.openExternalUrl).not.toHaveBeenCalled();
    expect(screen.getByDisplayValue("the second problem")).toBeTruthy();
    expect(
      screen.getByRole("button", { name: /Create GitHub issue/ }),
    ).toBeTruthy();
  });

  it("does not warn about a report the reporter backed out of", async () => {
    let fail = (_: unknown) => {};
    mocks.uploadToSignedUrl.mockReturnValue(
      new Promise((_resolve, reject) => {
        fail = reject;
      }),
    );

    await openForm("a slow one");
    submit();
    await screen.findByRole("button", { name: /Preparing your report/ });

    fireEvent.click(screen.getByRole("button", { name: "Back" }));
    await act(async () => {
      fail(new Error("offline"));
    });

    // Every one of these toasts says the report went without something. For a
    // report that never went at all, that is just noise about nothing.
    expect(mocks.showError).not.toHaveBeenCalled();
  });

  it("stops sending the session when the reporter backs out", async () => {
    mocks.uploadToSignedUrl.mockReturnValue(new Promise(() => {}));

    await openForm("a slow one");
    submit();
    await waitFor(() => expect(mocks.uploadToSignedUrl).toHaveBeenCalled());
    const { uploadId } = mocks.uploadToSignedUrl.mock.calls.at(-1)![0];
    expect(uploadId).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Back" }));

    // The session is the reporter's private data. Backing out has to stop it
    // going, not just stop the issue being opened afterwards.
    await waitFor(() =>
      expect(mocks.cancelUpload).toHaveBeenCalledWith({ uploadId }),
    );
  });

  it("does not send the session when the reporter backs out before the PUT", async () => {
    let releaseUrl = (_: unknown) => {};
    vi.stubGlobal(
      "fetch",
      vi.fn().mockReturnValue(
        new Promise((resolve) => {
          releaseUrl = () =>
            resolve({
              ok: true,
              json: async () => ({
                uploadUrl: "https://upload.test/signed",
                filename: "abc.json",
              }),
            });
        }),
      ),
    );

    await openForm("a slow one");
    submit();
    await waitFor(() => expect(global.fetch).toHaveBeenCalled());

    // Nothing private has left yet: the signed-URL request carries only the
    // content type, so backing out here must stop before the PUT.
    fireEvent.click(screen.getByRole("button", { name: "Back" }));
    await act(async () => {
      releaseUrl(undefined);
    });

    expect(mocks.uploadToSignedUrl).not.toHaveBeenCalled();
    expect(mocks.openExternalUrl).not.toHaveBeenCalled();
  });

  it("cancels the report when the dialog is dismissed mid-filing", async () => {
    mocks.uploadToSignedUrl.mockReturnValue(new Promise(() => {}));

    await openForm("a slow one");
    submit();
    await waitFor(() => expect(mocks.uploadToSignedUrl).toHaveBeenCalled());
    const { uploadId } = mocks.uploadToSignedUrl.mock.calls.at(-1)![0];

    // Escape and the close button are the same intent as Back here, and were
    // the exit that did not cancel anything.
    fireEvent.click(screen.getByText("mock-dialog-dismiss"));

    await waitFor(() =>
      expect(mocks.cancelUpload).toHaveBeenCalledWith({ uploadId }),
    );
    expect(mocks.openExternalUrl).not.toHaveBeenCalled();
  });

  it("keeps the screenshot of a draft that survives a dismissal", async () => {
    mocks.uploadToSignedUrl.mockReturnValue(new Promise(() => {}));

    await openForm("a slow one");
    await addScreenshot();
    submit();
    await waitFor(() => expect(mocks.uploadToSignedUrl).toHaveBeenCalled());

    fireEvent.click(screen.getByText("mock-dialog-dismiss"));

    // The form still shows the preview when they come back, so the image has
    // to still exist for them to paste.
    expect(mocks.discardScreenshot).not.toHaveBeenCalled();
  });

  it("does not upload the session again for a draft that survived a dismissal", async () => {
    screenshotUploadDown();
    let release = (_: unknown) => {};
    mocks.recopyScreenshot.mockReturnValueOnce(
      new Promise((resolve) => {
        release = resolve;
      }),
    );

    await openForm("a slow one");
    await addScreenshot();
    submit();
    // The session is already on the service by the time the clipboard is
    // being restored, so a dismissal here has to remember that.
    await waitFor(() => expect(mocks.recopyScreenshot).toHaveBeenCalled());
    fireEvent.click(screen.getByText("mock-dialog-dismiss"));
    await act(async () => {
      release({ copied: true });
    });

    fireEvent.click(screen.getByText("reopen-help"));
    await fileIt();

    // A second PUT would leave the reporter's chat and codebase on the service
    // twice, with the first copy referenced by nothing.
    expect(mocks.uploadToSignedUrl).toHaveBeenCalledTimes(1);
    expect(bodyOfOpenedIssue()).toContain("Session ID: v2:abc");
  });

  it("locks the crash-dump choice of a draft whose session is uploaded", async () => {
    mocks.getSessionDebugBundle.mockResolvedValue({
      ...bundle,
      crashDumps: { dumps: [crashDump] },
    });
    screenshotUploadDown();
    let release = (_: unknown) => {};
    mocks.recopyScreenshot.mockReturnValueOnce(
      new Promise((resolve) => {
        release = resolve;
      }),
    );

    await openForm("a slow one");
    await addScreenshot();
    submit();
    await waitFor(() => expect(mocks.recopyScreenshot).toHaveBeenCalled());
    fireEvent.click(screen.getByText("mock-dialog-dismiss"));
    await act(async () => {
      release({ copied: true });
    });

    fireEvent.click(screen.getByText("reopen-help"));
    // The dumps and other programs are already on the service, so
    // unticking could not take them back.
    const dumps = await screen.findByRole("checkbox", {
      name: "Native crash stack traces",
    });
    expect(dumps.hasAttribute("data-disabled")).toBe(true);
    expect(
      screen
        .getByRole("checkbox", {
          name: "Other running programs",
        })
        .hasAttribute("data-disabled"),
    ).toBe(true);
    expect(
      screen.getAllByText("The session was already uploaded with this choice."),
    ).toHaveLength(2);
    await fileIt();

    expect(mocks.uploadToSignedUrl).toHaveBeenCalledTimes(1);
    expect(bodyOfOpenedIssue()).toContain("Crash dumps: 1\n");
  });

  it("does not cite a session whose upload was cut short", async () => {
    mocks.uploadToSignedUrl.mockResolvedValue({ uploaded: false });

    await openForm();
    await fileIt();

    // The handler resolves for a cancelled PUT rather than throwing, so the
    // body must not point a maintainer at a session that never fully landed.
    expect(bodyOfOpenedIssue()).not.toContain("Session ID");
  });

  it("does not open GitHub for a report dismissed mid-filing", async () => {
    let release = (_: unknown) => {};
    mocks.uploadToSignedUrl.mockReturnValue(
      new Promise((resolve) => {
        release = resolve;
      }),
    );

    await openForm("a slow one");
    submit();
    await waitFor(() => expect(mocks.uploadToSignedUrl).toHaveBeenCalled());
    fireEvent.click(screen.getByText("mock-dialog-dismiss"));

    await act(async () => {
      release({ uploaded: true });
    });

    expect(mocks.openExternalUrl).not.toHaveBeenCalled();
  });

  it("uploads the session the disclosure was reading, not a second copy", async () => {
    let release = (_: unknown) => {};
    mocks.getSessionDebugBundle.mockReturnValue(
      new Promise((resolve) => {
        release = resolve;
      }),
    );

    await openForm();
    const summaries = screen.getAllByText("Show what will be sent");
    fireEvent.click(summaries[summaries.length - 1]);
    await waitFor(() =>
      expect(mocks.getSessionDebugBundle).toHaveBeenCalledTimes(1),
    );

    // Submitting before the read lands must join it, not start another: two
    // reads mean the reporter reviews one snapshot and sends a different one.
    submit();
    await act(async () => {
      release(bundle);
    });
    await waitFor(() => expect(mocks.openExternalUrl).toHaveBeenCalled());

    expect(mocks.getSessionDebugBundle).toHaveBeenCalledTimes(1);
  });

  it("tries the session again after a failed preview read", async () => {
    mocks.getSessionDebugBundle.mockRejectedValueOnce(new Error("locked"));

    await openForm();
    const summaries = screen.getAllByText("Show what will be sent");
    fireEvent.click(summaries[summaries.length - 1]);
    await waitFor(() =>
      expect(mocks.getSessionDebugBundle).toHaveBeenCalledTimes(1),
    );

    // Remembering the failure would cost the maintainer the session for good,
    // and show the reporter a second error for the same fault.
    await fileIt();
    expect(mocks.getSessionDebugBundle).toHaveBeenCalledTimes(2);
    expect(bodyOfOpenedIssue()).toContain("Session ID");
  });

  it("shows the session it is uploading when expanded after submit", async () => {
    let release = (_: unknown) => {};
    mocks.getSessionDebugBundle.mockReturnValue(
      new Promise((resolve) => {
        release = resolve;
      }),
    );

    await openForm();
    // The disclosure starts collapsed, so submitting first is the common path.
    submit();
    await waitFor(() =>
      expect(mocks.getSessionDebugBundle).toHaveBeenCalledTimes(1),
    );

    const summaries = screen.getAllByText("Show what will be sent");
    fireEvent.click(summaries[summaries.length - 1]);
    await act(async () => {
      release(bundle);
    });
    await waitFor(() => expect(mocks.openExternalUrl).toHaveBeenCalled());

    // Expanding after submit must join the upload's read, not start a rival
    // one that shows the reporter a different snapshot than the one sent.
    expect(mocks.getSessionDebugBundle).toHaveBeenCalledTimes(1);
  });

  it("lets the reporter try again when filing throws", async () => {
    mocks.openExternalUrl.mockRejectedValueOnce(new Error("no browser"));

    await openForm();
    submit();

    // An unexpected throw must not leave a disabled "Preparing your
    // report..." with an unhandled rejection behind it.
    await waitFor(() =>
      expect(
        (
          screen.getByRole("button", {
            name: /Create GitHub issue/,
          }) as HTMLButtonElement
        ).disabled,
      ).toBe(false),
    );
    expect(mocks.showError).toHaveBeenCalled();
  });

  it("does not upload the session twice when a retry follows a throw", async () => {
    mocks.openExternalUrl.mockRejectedValueOnce(new Error("no browser"));

    await openForm();
    submit();
    await waitFor(() =>
      expect(mocks.uploadToSignedUrl).toHaveBeenCalledTimes(1),
    );
    await waitFor(() =>
      expect(
        (
          screen.getByRole("button", {
            name: /Create GitHub issue/,
          }) as HTMLButtonElement
        ).disabled,
      ).toBe(false),
    );

    submit();
    await waitFor(() => expect(mocks.openExternalUrl).toHaveBeenCalled());

    // A second PUT would leave the reporter's chat and codebase on the service
    // twice, with no issue pointing at the first copy.
    expect(mocks.uploadToSignedUrl).toHaveBeenCalledTimes(1);
  });

  it("never files one report's session under another", async () => {
    let release = (_: unknown) => {};
    mocks.uploadToSignedUrl.mockReturnValueOnce(
      new Promise((resolve) => {
        release = resolve;
      }),
    );

    await openForm("the first problem");
    submit();
    await waitFor(() =>
      expect(mocks.uploadToSignedUrl).toHaveBeenCalledTimes(1),
    );

    // Back out of it, then start a fresh report for a different chat.
    fireEvent.click(screen.getByText("mock-dialog-dismiss"));
    fireEvent.click(screen.getByText("reopen-help"));
    fireEvent.click(screen.getByRole("button", { name: "Back" }));
    fireEvent.click(await screen.findByText("Report a Bug"));
    fireEvent.change(await screen.findByLabelText(/What happened/), {
      target: { value: "the second problem" },
    });

    // The abandoned upload lands now, having finished before the cancel
    // reached it, so its continuation must not hand this report that session.
    await act(async () => {
      release({ uploaded: true });
    });
    await fileIt();

    const body = bodyOfOpenedIssue();
    expect(body).toContain("the second problem");
    expect(mocks.uploadToSignedUrl).toHaveBeenCalledTimes(2);
  });

  it("stops offering a lost screenshot when filing throws", async () => {
    screenshotUploadDown();
    mocks.recopyScreenshot.mockResolvedValue({ copied: false });
    mocks.openExternalUrl.mockRejectedValueOnce(new Error("no browser"));

    await openForm();
    await addScreenshot();
    submit();

    // A filing that throws hands the reporter a live form back, so the
    // preview cannot be left standing for an image main no longer holds.
    await waitFor(() =>
      expect(
        (
          screen.getByRole("button", {
            name: /Create GitHub issue/,
          }) as HTMLButtonElement
        ).disabled,
      ).toBe(false),
    );
    expect(screen.queryByAltText("Screenshot of the Dyad window")).toBeNull();
  });

  it("asks main again on a retry rather than assuming the clipboard", async () => {
    screenshotUploadDown();
    mocks.openExternalUrl.mockRejectedValueOnce(new Error("no browser"));
    mocks.recopyScreenshot
      .mockResolvedValueOnce({ copied: true })
      .mockResolvedValueOnce({ copied: false });

    await openForm();
    await addScreenshot();
    submit();
    await waitFor(() =>
      expect(
        (
          screen.getByRole("button", {
            name: /Create GitHub issue/,
          }) as HTMLButtonElement
        ).disabled,
      ).toBe(false),
    );

    await fileIt();

    // Remembering the first restore would mean assuming the image is still on
    // the clipboard, which the reporter can change at any moment. Being wrong
    // that way tells a maintainer to expect an image that is not there.
    expect(mocks.recopyScreenshot).toHaveBeenCalledTimes(2);
    const body = bodyOfOpenedIssue();
    expect(body).toContain("Screenshot status: capture-failed");
    expect(body).not.toContain("Screenshot status: captured");
  });

  it("does not remember a restore made for a report that ended", async () => {
    screenshotUploadDown();
    let release = (_: unknown) => {};
    mocks.recopyScreenshot.mockReturnValueOnce(
      new Promise((resolve) => {
        release = resolve;
      }),
    );

    await openForm();
    await addScreenshot();
    submit();
    await waitFor(() =>
      expect(mocks.recopyScreenshot).toHaveBeenCalledTimes(1),
    );

    // Dismiss mid-restore: the draft survives, the report does not.
    fireEvent.click(screen.getByText("mock-dialog-dismiss"));
    await act(async () => {
      release({ copied: true });
    });

    // Main dropped the image on that restore, and the reporter has been away
    // since. Filing "captured" would tell a maintainer to expect a paste that
    // nothing can produce, so the draft must stop offering it at all.
    fireEvent.click(screen.getByText("reopen-help"));
    await fileIt();
    const body = bodyOfOpenedIssue();
    expect(body).toContain("Screenshot status: capture-failed");
    expect(body).not.toContain("Screenshot status: captured");
  });

  it("uploads its own session rather than the last report's", async () => {
    let nth = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn().mockImplementation(async () => ({
        ok: true,
        json: async () => ({
          uploadUrl: "https://upload.test/signed",
          filename: `session-${++nth}.json`,
        }),
      })),
    );

    await openForm("the first problem");
    await fileIt();
    expect(bodyOfOpenedIssue()).toContain("v2:session-1");

    fireEvent.click(screen.getByText("reopen-help"));
    fireEvent.click(await screen.findByText("Report a Bug"));
    fireEvent.change(await screen.findByLabelText(/What happened/), {
      target: { value: "the second problem" },
    });
    await fileIt();

    // Reusing the first report's id would point a maintainer at another
    // chat's uploaded session.
    expect(bodyOfOpenedIssue()).toContain("v2:session-2");
    expect(mocks.uploadToSignedUrl).toHaveBeenCalledTimes(2);
  });

  it("does not file a lost screenshot as one the reporter declined", async () => {
    screenshotUploadDown();
    mocks.recopyScreenshot.mockResolvedValue({ copied: false });
    mocks.openExternalUrl.mockRejectedValueOnce(new Error("no browser"));

    await openForm();
    await addScreenshot();
    submit();
    await waitFor(() =>
      expect(
        (
          screen.getByRole("button", {
            name: /Create GitHub issue/,
          }) as HTMLButtonElement
        ).disabled,
      ).toBe(false),
    );

    // They captured one and were told it was dropped. "declined" would tell a
    // maintainer they chose to send nothing, and the two are counted apart.
    await fileIt();
    const body = bodyOfOpenedIssue();
    expect(body).toContain("Screenshot status: capture-failed");
    expect(body).not.toContain("Screenshot status: declined");
  });

  it("does not warn about a filing the reporter walked away from", async () => {
    let fail = (_: unknown) => {};
    mocks.openExternalUrl.mockReturnValueOnce(
      new Promise((_resolve, reject) => {
        fail = reject;
      }),
    );

    await openForm("a slow one");
    submit();
    // Wait until the browser open is in flight: any earlier and the report
    // bails before the catch, and the test proves nothing.
    await waitFor(() => expect(mocks.openExternalUrl).toHaveBeenCalled());

    fireEvent.click(screen.getByText("mock-dialog-dismiss"));
    await act(async () => {
      fail(new Error("no browser"));
    });

    // They abandoned it. "Something went wrong while filing your report"
    // would be about a report they already decided to stop.
    expect(mocks.showError).not.toHaveBeenCalledWith(
      "Something went wrong while filing your report. Please try again.",
    );
  });

  it("says nothing about a failed restore once the dialog is gone", async () => {
    screenshotUploadDown();
    let release = (_: unknown) => {};
    mocks.recopyScreenshot.mockReturnValueOnce(
      new Promise((resolve) => {
        release = resolve;
      }),
    );

    const view = renderHelp();
    fireEvent.click(await screen.findByText("Report a Bug"));
    fireEvent.change(await screen.findByLabelText(/What happened/), {
      target: { value: "unmount me mid-restore" },
    });
    await addScreenshot();
    submit();
    await waitFor(() => expect(mocks.recopyScreenshot).toHaveBeenCalled());

    view.unmount();
    await act(async () => {
      release({ copied: false });
    });

    // The mirror of the successful-restore case: no form, nothing to say.
    expect(mocks.showError).not.toHaveBeenCalledWith(
      "Your screenshot could no longer be restored, so it was removed from this report.",
    );
  });

  it("says why a lost screenshot went, on the draft they come back to", async () => {
    screenshotUploadDown();
    let release = (_: unknown) => {};
    mocks.recopyScreenshot.mockReturnValueOnce(
      new Promise((resolve) => {
        release = resolve;
      }),
    );

    await openForm();
    await addScreenshot();
    submit();
    await waitFor(() => expect(mocks.recopyScreenshot).toHaveBeenCalled());
    fireEvent.click(screen.getByText("mock-dialog-dismiss"));
    await act(async () => {
      release({ copied: false });
    });

    // The failed-restore half of the pair, mirroring the successful one.
    expect(mocks.showError).toHaveBeenCalledWith(
      "Your screenshot could no longer be restored, so it was removed from this report.",
    );
  });

  it("asks again for a restore once the reporter has been away", async () => {
    screenshotUploadDown();
    mocks.openExternalUrl.mockRejectedValueOnce(new Error("no browser"));

    await openForm();
    await addScreenshot();
    submit();
    await waitFor(() =>
      expect(mocks.recopyScreenshot).toHaveBeenCalledTimes(1),
    );
    await waitFor(() =>
      expect(
        (
          screen.getByRole("button", {
            name: /Create GitHub issue/,
          }) as HTMLButtonElement
        ).disabled,
      ).toBe(false),
    );

    // Away and back: whatever they copied in between is on the clipboard now,
    // so assuming the image survived would promise a paste that is not there.
    fireEvent.click(screen.getByText("mock-dialog-dismiss"));
    fireEvent.click(screen.getByText("reopen-help"));
    await fileIt();

    expect(mocks.recopyScreenshot).toHaveBeenCalledTimes(2);
  });

  it("stops showing a screenshot main dropped on a restore", async () => {
    screenshotUploadDown();
    let release = (_: unknown) => {};
    mocks.recopyScreenshot.mockReturnValueOnce(
      new Promise((resolve) => {
        release = resolve;
      }),
    );

    await openForm();
    await addScreenshot();
    submit();
    await waitFor(() =>
      expect(mocks.recopyScreenshot).toHaveBeenCalledTimes(1),
    );

    // Dismiss mid-restore, then let it succeed: main drops the image at that
    // point, so the preview left standing promises a paste that is not there.
    fireEvent.click(screen.getByText("mock-dialog-dismiss"));
    await act(async () => {
      release({ copied: true });
    });
    fireEvent.click(screen.getByText("reopen-help"));

    await waitFor(() =>
      expect(screen.queryByAltText("Screenshot of the Dyad window")).toBeNull(),
    );
    // It must not simply vanish between one visit and the next.
    expect(mocks.showError).toHaveBeenCalledWith(
      "Your screenshot could no longer be restored, so it was removed from this report.",
    );
  });

  it("says nothing about a screenshot once the dialog is gone", async () => {
    screenshotUploadDown();
    let release = (_: unknown) => {};
    mocks.recopyScreenshot.mockReturnValueOnce(
      new Promise((resolve) => {
        release = resolve;
      }),
    );

    const view = renderHelp();
    fireEvent.click(await screen.findByText("Report a Bug"));
    fireEvent.change(await screen.findByLabelText(/What happened/), {
      target: { value: "unmount me mid-restore" },
    });
    await addScreenshot();
    submit();
    await waitFor(() => expect(mocks.recopyScreenshot).toHaveBeenCalled());

    view.unmount();
    await act(async () => {
      release({ copied: true });
    });

    // There is no "this report" any more -- the draft went with the dialog.
    expect(mocks.showError).not.toHaveBeenCalledWith(
      "Your screenshot could no longer be restored, so it was removed from this report.",
    );
  });

  it("stops showing a lost screenshot under StrictMode too", async () => {
    screenshotUploadDown();
    // StrictMode tears effects down and re-runs them, which is exactly what
    // silently inverted the mounted guard once already.
    mocks.recopyScreenshot.mockResolvedValue({ copied: false });
    mocks.openExternalUrl.mockRejectedValueOnce(new Error("no browser"));

    renderHelp({ reactStrictMode: true });
    fireEvent.click(await screen.findByText("Report a Bug"));
    fireEvent.change(await screen.findByLabelText(/What happened/), {
      target: { value: "strict mode still counts" },
    });
    await addScreenshot();
    submit();

    await waitFor(() =>
      expect(screen.queryByAltText("Screenshot of the Dyad window")).toBeNull(),
    );
  });

  it("stops showing a screenshot after a second filing loses it", async () => {
    screenshotUploadDown();
    // Both filings fail, so the form is still up to be inspected -- after a
    // successful one the dialog tears down and any assertion is vacuous.
    mocks.openExternalUrl
      .mockRejectedValueOnce(new Error("no browser"))
      .mockRejectedValueOnce(new Error("no browser"));
    mocks.recopyScreenshot
      .mockResolvedValueOnce({ copied: true })
      .mockResolvedValueOnce({ copied: false });

    await openForm();
    await addScreenshot();
    submit();
    await waitFor(() =>
      expect(
        (
          screen.getByRole("button", {
            name: /Create GitHub issue/,
          }) as HTMLButtonElement
        ).disabled,
      ).toBe(false),
    );

    // Away and back clears the "still on the clipboard" assumption, so the
    // retry asks again -- and this time main has nothing.
    fireEvent.click(screen.getByText("mock-dialog-dismiss"));
    fireEvent.click(screen.getByText("reopen-help"));
    submit();
    await waitFor(() =>
      expect(mocks.recopyScreenshot).toHaveBeenCalledTimes(2),
    );

    await waitFor(() =>
      expect(screen.queryByAltText("Screenshot of the Dyad window")).toBeNull(),
    );
  });

  it("leaves a way out when filing stalls", async () => {
    mocks.uploadToSignedUrl.mockReturnValue(new Promise(() => {}));

    await openForm("it hangs on submit");
    submit();
    await screen.findByRole("button", { name: /Preparing your report/ });

    // Neither fetch has a timeout, and a broken network is exactly the
    // situation a bug reporter is in.
    const back = screen.getByRole("button", {
      name: "Back",
    }) as HTMLButtonElement;
    expect(back.disabled).toBe(false);
    fireEvent.click(back);
    expect(await screen.findByText("Need help with Dyad?")).toBeTruthy();
  });

  it("locks everything the filed report was built from", async () => {
    mocks.uploadToSignedUrl.mockReturnValue(new Promise(() => {}));

    await openForm();
    await addScreenshot();
    submit();
    await screen.findByRole("button", { name: /Preparing your report/ });

    // Changing any of these would be accepted by the UI and ignored by the
    // report that is already on its way.
    expect(
      (screen.getByLabelText(/What happened/) as HTMLTextAreaElement).disabled,
    ).toBe(true);
    expect(
      screen
        .getByRole("checkbox", { name: "Chat session" })
        .hasAttribute("data-disabled"),
    ).toBe(true);
    expect(
      screen
        .getByRole("checkbox", { name: "Basic system information and logs" })
        .hasAttribute("data-disabled"),
    ).toBe(true);
    expect(
      (screen.getByRole("button", { name: /Remove/ }) as HTMLButtonElement)
        .disabled,
    ).toBe(true);
    expect(
      (screen.getByRole("button", { name: /Retake/ }) as HTMLButtonElement)
        .disabled,
    ).toBe(true);
  });

  it("says diagnostics were unavailable rather than declined", async () => {
    mocks.getSystemDebugInfo.mockRejectedValue(new Error("no debug info"));
    await openForm();
    await fileIt();

    // A maintainer has to be able to tell a failed read from a reporter who
    // chose not to share.
    const body = bodyOfOpenedIssue();
    expect(body).toContain("Not available when the report was filed.");
    expect(body).not.toContain("Not included by the reporter.");
  });

  it("announces that the report is being prepared", async () => {
    let release = (_: unknown) => {};
    mocks.uploadToSignedUrl.mockReturnValue(
      new Promise((resolve) => {
        release = resolve;
      }),
    );

    await openForm();
    submit();

    // Nothing else tells a screen reader the button press was heard.
    const live = await screen.findAllByRole("status");
    expect(
      live.some((node) => node.textContent?.includes("Preparing your report")),
    ).toBe(true);

    // Let the filing finish inside this test, or it lands in the next one.
    await act(async () => {
      release({ uploaded: true });
    });
    await waitFor(() => expect(mocks.openExternalUrl).toHaveBeenCalled());
  });

  it("sends the diagnostics the reporter reviewed, not a later read", async () => {
    // Only the first read matches what the disclosure showed.
    mocks.getSystemDebugInfo.mockImplementation(async () =>
      mocks.getSystemDebugInfo.mock.calls.length === 1
        ? debugInfo
        : { ...debugInfo, dyadVersion: "9.9.9" },
    );
    await openForm();
    await screen.findByText(/Dyad Version: 1\.2\.3/);
    await fileIt();

    const body = bodyOfOpenedIssue();
    expect(body).toContain("1.2.3");
    expect(body).not.toContain("9.9.9");
  });

  it("reports the gate against the report that was blocked", async () => {
    renderHelp();
    await screen.findByText("Need help with Dyad?");
    fireEvent.click(screen.getByText("force-close-report"));
    await screen.findByLabelText(/What happened/);
    submit();

    // Both halves of the blocked/opened ratio have to name the same source,
    // or the crash cohort reads as never hitting the gate.
    await waitFor(() =>
      expect(posthogClient.capture).toHaveBeenCalledWith("issue-form:blocked", {
        source: "force-close",
      }),
    );
  });

  it("sends no diagnostics the reporter never saw", async () => {
    let release = (_: unknown) => {};
    mocks.getSystemDebugInfo.mockReturnValue(
      new Promise((resolve) => {
        release = resolve;
      }),
    );

    await openForm();
    // Submitting while the disclosure still reads "Loading diagnostics...".
    submit();
    await act(async () => {
      release(debugInfo);
    });
    await waitFor(() => expect(mocks.openExternalUrl).toHaveBeenCalled());

    // The read landed after the form locked, so the reporter could no longer
    // look at it or untick it. Filing without it beats sending it unseen.
    const body = bodyOfOpenedIssue();
    expect(body).not.toContain("1.2.3");
    expect(body).toContain("Not available when the report was filed.");
    expect(body).not.toContain("Not included by the reporter.");
  });

  it("keeps the dialog up while the report is being filed", async () => {
    let release = (_: unknown) => {};
    mocks.uploadToSignedUrl.mockReturnValue(
      new Promise((resolve) => {
        release = resolve;
      }),
    );

    await openForm();
    submit();

    // Serialising a codebase and uploading it takes time; the reporter needs
    // to see that something is happening and must not start a second report.
    const button = (await screen.findByRole("button", {
      name: /Preparing your report/,
    })) as HTMLButtonElement;
    expect(button.disabled).toBe(true);
    expect(mocks.openExternalUrl).not.toHaveBeenCalled();

    release({ uploaded: true });
    await waitFor(() => expect(mocks.openExternalUrl).toHaveBeenCalled());
  });

  it("still files the report when the session upload fails", async () => {
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("offline")));

    await openForm("the preview goes blank");
    await fileIt();

    const body = bodyOfOpenedIssue();
    expect(body).toContain("the preview goes blank");
    expect(body).not.toContain("Session ID");
  });

  it("discards a session read that lands after its report is gone", async () => {
    let release = (_: unknown) => {};
    mocks.getSessionDebugBundle.mockImplementation(
      ({ chatId: id }: { chatId: number }) =>
        id === 42
          ? new Promise((resolve) => {
              release = () => resolve({ ...bundle, codebase: "codebase-42" });
            })
          : Promise.resolve({ ...bundle, codebase: `codebase-${id}` }),
    );

    renderHelp();
    await screen.findByText("Need help with Dyad?");
    fireEvent.click(screen.getByText("force-close-report"));
    await screen.findByLabelText(/What happened/);

    // Reading a session serialises the whole codebase, so it can be slow.
    const summaries = screen.getAllByText("Show what will be sent");
    fireEvent.click(summaries[summaries.length - 1]);
    await waitFor(() =>
      expect(mocks.getSessionDebugBundle).toHaveBeenCalledWith({
        chatId: 42,
        fromCrash: true,
      }),
    );

    fireEvent.click(screen.getByRole("button", { name: "Back" }));
    fireEvent.click(await screen.findByText("Report a Bug"));
    fireEvent.change(await screen.findByLabelText(/What happened/), {
      target: { value: "a different problem" },
    });

    // The abandoned read lands while the new report is on screen. Flushed so
    // the state write happens before the report is submitted, which is the
    // whole point of the test.
    await act(async () => {
      release(null);
    });

    submit();
    await waitFor(() => expect(mocks.uploadToSignedUrl).toHaveBeenCalled());
    expect(mocks.uploadToSignedUrl.mock.calls.at(-1)?.[0]?.data.codebase).toBe(
      "codebase-1",
    );
  });

  it("uploads the session for the report's own chat", async () => {
    mocks.getSessionDebugBundle.mockImplementation(
      ({ chatId: id }: { chatId: number }) =>
        Promise.resolve({ ...bundle, codebase: `codebase-${id}` }),
    );

    renderHelp();
    await screen.findByText("Need help with Dyad?");
    fireEvent.click(screen.getByText("force-close-report"));
    await screen.findByLabelText(/What happened/);

    // Look at what the crash report would send, then abandon it.
    const summaries = screen.getAllByText("Show what will be sent");
    fireEvent.click(summaries[summaries.length - 1]);
    await waitFor(() =>
      expect(mocks.getSessionDebugBundle).toHaveBeenCalledWith({
        chatId: 42,
        fromCrash: true,
      }),
    );

    fireEvent.click(screen.getByRole("button", { name: "Back" }));
    fireEvent.click(await screen.findByText("Report a Bug"));
    fireEvent.change(await screen.findByLabelText(/What happened/), {
      target: { value: "a different problem" },
    });
    submit();
    await waitFor(() => expect(mocks.uploadToSignedUrl).toHaveBeenCalled());

    const sent = mocks.uploadToSignedUrl.mock.calls.at(-1)?.[0]?.data;
    expect(sent.codebase).toBe("codebase-1");
  });

  it("uploads the crashed chat, not whichever chat is selected", async () => {
    renderHelp();
    await screen.findByText("Need help with Dyad?");
    fireEvent.click(screen.getByText("force-close-report"));
    await screen.findByLabelText(/What happened/);
    fireEvent.change(screen.getByLabelText(/What happened/), {
      target: { value: "it crashed on me" },
    });

    // The dialog closes and reopens for the capture.
    await askForScreenshot();
    await screen.findByAltText("Screenshot of the Dyad window");

    submit();
    await waitFor(() => expect(mocks.openExternalUrl).toHaveBeenCalled());

    expect(mocks.getSessionDebugBundle).toHaveBeenCalledWith({
      chatId: 42,
      fromCrash: true,
    });
    expect(mocks.getSessionDebugBundle).not.toHaveBeenCalledWith(
      expect.objectContaining({ chatId: 1 }),
    );
  });

  it("keeps the session offer after the dialog reopens with no chat selected", async () => {
    renderHelp();
    await screen.findByText("Need help with Dyad?");
    fireEvent.click(screen.getByText("clear-chat"));
    fireEvent.click(screen.getByText("force-close-report"));
    await screen.findByLabelText(/What happened/);
    expect(
      screen
        .getByRole("checkbox", { name: "Chat session" })
        .hasAttribute("data-checked"),
    ).toBe(true);

    await askForScreenshot();
    await screen.findByAltText("Screenshot of the Dyad window");

    // The reporter agreed to send the session; it must not quietly withdraw.
    const box = screen.getByRole("checkbox", { name: "Chat session" });
    expect(box.hasAttribute("data-disabled")).toBe(false);
    expect(box.hasAttribute("data-checked")).toBe(true);
  });

  it("counts a crash-opened form, and says it came from the crash", async () => {
    renderHelp();
    await screen.findByText("Need help with Dyad?");
    fireEvent.click(screen.getByText("force-close-report"));
    await screen.findByLabelText(/What happened/);

    // Counted like any other report, but tellable apart from one: whether the
    // crash flow works is a question the Help-menu numbers cannot answer.
    expect(posthogClient.capture).toHaveBeenCalledWith("issue-form:opened", {
      source: "force-close",
    });
  });

  it("carries the crash source on the report's screenshot events too", async () => {
    renderHelp();
    await screen.findByText("Need help with Dyad?");
    fireEvent.click(screen.getByText("force-close-report"));
    await screen.findByLabelText(/What happened/);
    await addScreenshot();

    expect(posthogClient.capture).toHaveBeenCalledWith(
      "screenshot-prompt:captured",
      { source: "force-close" },
    );
  });

  it("says a Help-menu report came from the Help menu", async () => {
    await openForm();
    await addScreenshot();

    expect(posthogClient.capture).toHaveBeenCalledWith("issue-form:opened", {
      source: "report-bug",
    });
    expect(posthogClient.capture).toHaveBeenCalledWith(
      "screenshot-prompt:captured",
      { source: "report-bug" },
    );
  });

  it("opens the form with the session ticked after a force-close", async () => {
    renderHelp();
    await screen.findByText("Need help with Dyad?");

    fireEvent.click(screen.getByText("force-close-report"));

    expect(await screen.findByLabelText(/What happened/)).toBeTruthy();
    expect(
      screen
        .getByRole("checkbox", { name: "Chat session" })
        .hasAttribute("data-checked"),
    ).toBe(true);
  });
});

describe("HelpDialog screenshot", () => {
  it("captures from the form and shows it before it is sent", async () => {
    await openForm();

    const preview = (await addScreenshot()) as HTMLImageElement;

    expect(preview.src).toContain("data:image/png");
    expect(posthogClient.capture).toHaveBeenCalledWith(
      "screenshot-prompt:captured",
      { source: "report-bug" },
    );
  });

  it("uploads the screenshot and embeds it, with nothing to paste", async () => {
    await openForm();
    await addScreenshot();
    await fileIt();

    const body = bodyOfOpenedIssue();
    expect(body).toContain("Screenshot status: uploaded");
    expect(body).toContain(
      `![${SCREENSHOT_ALT}](${SIGNED_SCREENSHOT.publicUrl})`,
    );
    expect(body).not.toContain(SCREENSHOT_PASTE_REMINDER);
    // The clipboard is the fallback, and there was nothing to fall back from.
    expect(mocks.recopyScreenshot).not.toHaveBeenCalled();
    expect(posthogClient.capture).toHaveBeenCalledWith(
      "screenshot-prompt:uploaded",
      { source: "report-bug" },
    );
    // Nothing left for the reporter to do, so no closing step either.
    await waitFor(() =>
      expect(screen.queryByLabelText(/What happened/)).toBeNull(),
    );
    expect(screen.queryByText("Did you paste your screenshot?")).toBeNull();
  });

  it("sends main the URL and headers the service signed", async () => {
    await openForm();
    await addScreenshot();
    await fileIt();

    // GCS checks every one of these against the signature, so they have to
    // reach the PUT exactly as minted. Main holds the image; the renderer
    // only ever names it.
    expect(mocks.uploadScreenshot).toHaveBeenCalledWith({
      captureId: "capture-1",
      url: SIGNED_SCREENSHOT.uploadUrl,
      headers: SIGNED_SCREENSHOT.requiredHeaders,
      uploadId: expect.any(String),
    });
    expect(global.fetch).toHaveBeenCalledWith(
      expect.stringMatching(/\/generate-screenshot-upload-url$/),
      expect.objectContaining({
        method: "POST",
        body: JSON.stringify({ contentType: "image/png" }),
      }),
    );
  });

  it("uploads before the browser opens, never after", async () => {
    await openForm();
    await addScreenshot();
    await fileIt();

    // The body embeds the URL, so the image has to be in the bucket by the
    // time anyone can open the issue.
    expect(mocks.uploadScreenshot.mock.invocationCallOrder[0]).toBeLessThan(
      mocks.openExternalUrl.mock.invocationCallOrder[0],
    );
  });

  /** Waits for a failed filing to hand the form back. */
  const formIsBack = () =>
    waitFor(() =>
      expect(
        (
          screen.getByRole("button", {
            name: /Create GitHub issue/,
          }) as HTMLButtonElement
        ).disabled,
      ).toBe(false),
    );

  /** What main answers once an upload has consumed the capture. */
  const captureIsGoneFromMain = () => {
    mocks.uploadScreenshot.mockResolvedValue({
      uploaded: false,
      reason: "missing",
    });
    mocks.recopyScreenshot.mockResolvedValue({ copied: false });
  };

  it("reuses the uploaded screenshot when filing is retried", async () => {
    mocks.openExternalUrl.mockRejectedValueOnce(new Error("no browser"));

    await openForm();
    await addScreenshot();
    submit();
    await formIsBack();

    captureIsGoneFromMain();
    submit();
    await waitFor(() => expect(mocks.openExternalUrl).toHaveBeenCalledTimes(2));

    // The image is already public. Uploading again is impossible, and filing
    // without it would leave that copy with no issue pointing at it.
    expect(mocks.uploadScreenshot).toHaveBeenCalledTimes(1);
    expect(mocks.recopyScreenshot).not.toHaveBeenCalled();
    const body = bodyOfOpenedIssue();
    expect(body).toContain("Screenshot status: uploaded");
    expect(body).toContain(
      `![${SCREENSHOT_ALT}](${SIGNED_SCREENSHOT.publicUrl})`,
    );
  });

  it("reuses the upload for a draft dismissed as the upload finished", async () => {
    let release = (_: unknown) => {};
    mocks.uploadScreenshot.mockReturnValueOnce(
      new Promise((resolve) => {
        release = resolve;
      }),
    );

    await openForm();
    await addScreenshot();
    submit();
    await waitFor(() =>
      expect(mocks.uploadScreenshot).toHaveBeenCalledTimes(1),
    );

    // The dismissal loses the race: the upload had already landed.
    fireEvent.click(screen.getByText("mock-dialog-dismiss"));
    await act(async () => {
      release({ uploaded: true });
    });
    expect(mocks.openExternalUrl).not.toHaveBeenCalled();
    // It did upload, so it is counted now: the resubmit below reuses the
    // URL and sends no event of its own.
    const uploadedEvents = () =>
      posthogClient.capture.mock.calls.filter(
        (call) => call[0] === "screenshot-prompt:uploaded",
      );
    expect(uploadedEvents()).toEqual([
      ["screenshot-prompt:uploaded", { source: "report-bug" }],
    ]);

    fireEvent.click(screen.getByText("reopen-help"));
    expect(
      await screen.findByAltText("Screenshot of the Dyad window"),
    ).toBeTruthy();
    captureIsGoneFromMain();
    await fileIt();

    expect(mocks.uploadScreenshot).toHaveBeenCalledTimes(1);
    expect(uploadedEvents()).toHaveLength(1);
    expect(bodyOfOpenedIssue()).toContain(
      `![${SCREENSHOT_ALT}](${SIGNED_SCREENSHOT.publicUrl})`,
    );
    expect(mocks.showError).not.toHaveBeenCalledWith(
      "Your screenshot could no longer be restored, so it was removed from this report.",
    );
  });

  it("uploads again when an uploaded screenshot is retaken", async () => {
    mocks.openExternalUrl.mockRejectedValueOnce(new Error("no browser"));
    mocks.takeScreenshot
      .mockResolvedValueOnce({
        dataUrl: "data:image/png;base64,AAAA",
        captureId: "capture-first",
      })
      .mockResolvedValueOnce({
        dataUrl: "data:image/png;base64,BBBB",
        captureId: "capture-second",
      });

    await openForm();
    await addScreenshot();
    submit();
    await formIsBack();

    await askForRetake();
    await waitFor(() =>
      expect(
        (
          screen.getByAltText(
            "Screenshot of the Dyad window",
          ) as HTMLImageElement
        ).src,
      ).toContain("BBBB"),
    );
    submit();
    await waitFor(() => expect(mocks.openExternalUrl).toHaveBeenCalledTimes(2));

    // The first upload was of an image the reporter has since replaced.
    expect(mocks.uploadScreenshot).toHaveBeenCalledTimes(2);
    expect(mocks.uploadScreenshot).toHaveBeenLastCalledWith(
      expect.objectContaining({ captureId: "capture-second" }),
    );
  });

  it("does not hand an uploaded screenshot to the next report", async () => {
    mocks.openExternalUrl.mockRejectedValueOnce(new Error("no browser"));

    await openForm("the first problem");
    await addScreenshot();
    submit();
    await formIsBack();

    fireEvent.click(screen.getByRole("button", { name: "Back" }));
    fireEvent.click(await screen.findByText("Report a Bug"));
    fireEvent.change(await screen.findByLabelText(/What happened/), {
      target: { value: "the second problem" },
    });
    // Same capture id as before, so only the report ending can tell them
    // apart.
    await addScreenshot();
    submit();
    await waitFor(() => expect(mocks.openExternalUrl).toHaveBeenCalledTimes(2));

    expect(mocks.uploadScreenshot).toHaveBeenCalledTimes(2);
    expect(bodyOfOpenedIssue()).toContain("the second problem");
  });

  it("falls back to the clipboard when the upload service is down", async () => {
    screenshotUploadDown();

    await openForm();
    await addScreenshot();
    await fileIt();

    // Same hand-off as before there was an upload, and the issue says why.
    expect(mocks.uploadScreenshot).not.toHaveBeenCalled();
    expect(mocks.recopyScreenshot).toHaveBeenCalledWith({
      captureId: "capture-1",
    });
    const body = bodyOfOpenedIssue();
    expect(body).toContain(
      "Screenshot status: captured (upload failed: Failed to get a screenshot upload URL: upload service answered 503; ",
    );
    expect(body).toContain(SCREENSHOT_PASTE_REMINDER);
    expect(body).not.toContain("Screenshot status: uploaded");
    expect(mocks.showError).toHaveBeenCalledWith(
      "Your screenshot could not be attached. Dyad will put it on your clipboard so you can paste it into the issue instead.",
    );
    expect(posthogClient.capture).toHaveBeenCalledWith(
      "screenshot-prompt:upload-failed",
      { source: "report-bug", failure: "mint-failed" },
    );
    expect(
      await screen.findByText("Did you paste your screenshot?"),
    ).toBeTruthy();
  });

  it("gives the upload service ten seconds to answer", async () => {
    const timeout = vi.spyOn(AbortSignal, "timeout");
    try {
      await openForm();
      await addScreenshot();
      await fileIt();

      // A service that accepts the connection and never answers must not
      // hold the report on "Preparing" until the reporter gives up.
      expect(timeout).toHaveBeenCalledWith(10_000);
      expect(global.fetch).toHaveBeenCalledWith(
        expect.stringMatching(/\/generate-screenshot-upload-url$/),
        expect.objectContaining({ signal: timeout.mock.results[0].value }),
      );
    } finally {
      timeout.mockRestore();
    }
  });

  it("falls back to the clipboard when the mint times out", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockImplementation(async (url: string) => {
        if (url.endsWith("/generate-screenshot-upload-url")) {
          throw new DOMException("The operation timed out.", "TimeoutError");
        }
        return {
          ok: true,
          status: 200,
          json: async () => ({
            uploadUrl: "https://upload.test/signed",
            filename: "abc.json",
          }),
        };
      }),
    );

    await openForm();
    await addScreenshot();
    await fileIt();

    // Same hand-off as any other mint failure: paste path, reason recorded.
    expect(mocks.uploadScreenshot).not.toHaveBeenCalled();
    expect(mocks.recopyScreenshot).toHaveBeenCalled();
    expect(bodyOfOpenedIssue()).toContain(
      "captured (upload failed: Failed to get a screenshot upload URL: The operation timed out.; ",
    );
    expect(posthogClient.capture).toHaveBeenCalledWith(
      "screenshot-prompt:upload-failed",
      { source: "report-bug", failure: "mint-failed" },
    );
  });

  it("falls back to the clipboard when the PUT fails", async () => {
    mocks.uploadScreenshot.mockRejectedValue(
      new Error("Upload failed with status 403: Forbidden"),
    );

    await openForm();
    await addScreenshot();
    await fileIt();

    expect(mocks.recopyScreenshot).toHaveBeenCalled();
    expect(bodyOfOpenedIssue()).toContain(
      "captured (upload failed: Upload failed with status 403: Forbidden; ",
    );
    expect(posthogClient.capture).toHaveBeenCalledWith(
      "screenshot-prompt:upload-failed",
      { source: "report-bug", failure: "put-failed" },
    );
  });

  it("falls back to the clipboard when storage rejects the upload", async () => {
    mocks.uploadScreenshot.mockResolvedValue({
      uploaded: false,
      reason: "rejected",
      detail: "Upload failed with status 403: Forbidden",
    });

    await openForm();
    await addScreenshot();
    await fileIt();

    expect(mocks.recopyScreenshot).toHaveBeenCalled();
    expect(bodyOfOpenedIssue()).toContain(
      "captured (upload failed: Upload failed with status 403: Forbidden; ",
    );
    expect(posthogClient.capture).toHaveBeenCalledWith(
      "screenshot-prompt:upload-failed",
      { source: "report-bug", failure: "put-failed" },
    );
  });

  it("falls back when main no longer holds the capture, and says so if that fails too", async () => {
    mocks.uploadScreenshot.mockResolvedValue({
      uploaded: false,
      reason: "missing",
    });
    mocks.recopyScreenshot.mockResolvedValue({ copied: false });

    await openForm();
    await addScreenshot();
    await fileIt();

    // Neither route could produce the image, so the issue must not promise
    // one -- and "declined" would be wrong too.
    const body = bodyOfOpenedIssue();
    expect(body).toContain("Screenshot status: capture-failed");
    expect(body).not.toContain("Screenshot status: captured");
    // One message, and not the one promising a clipboard that is empty.
    expect(mocks.showError).toHaveBeenCalledWith(
      "Your screenshot could not be restored. Filing the report without it.",
    );
    expect(mocks.showError).not.toHaveBeenCalledWith(
      "Your screenshot could not be attached. Dyad will put it on your clipboard so you can paste it into the issue instead.",
    );
    expect(posthogClient.capture).toHaveBeenCalledWith(
      "screenshot-prompt:upload-failed",
      { source: "report-bug", failure: "capture-missing" },
    );
  });

  it("treats upload headers that are not strings as a failed mint", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockImplementation(async (url: string) => ({
        ok: true,
        status: 200,
        json: async () =>
          url.endsWith("/generate-screenshot-upload-url")
            ? {
                ...SIGNED_SCREENSHOT,
                requiredHeaders: {
                  "Content-Type": "image/png",
                  "x-goog-content-length-range": 10485760,
                },
              }
            : { uploadUrl: "https://upload.test/signed", filename: "abc.json" },
      })),
    );

    await openForm();
    await addScreenshot();
    await fileIt();

    // Caught where the service's answer is checked, so it is counted as the
    // service's fault and nothing is handed to main.
    expect(mocks.uploadScreenshot).not.toHaveBeenCalled();
    expect(mocks.recopyScreenshot).toHaveBeenCalled();
    expect(posthogClient.capture).toHaveBeenCalledWith(
      "screenshot-prompt:upload-failed",
      { source: "report-bug", failure: "mint-failed" },
    );
  });

  it("refuses a public URL it could not safely embed", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockImplementation(async (url: string) => ({
        ok: true,
        status: 200,
        json: async () =>
          url.endsWith("/generate-screenshot-upload-url")
            ? {
                ...SIGNED_SCREENSHOT,
                publicUrl: "http://storage.test/not-https.png",
              }
            : { uploadUrl: "https://upload.test/signed", filename: "abc.json" },
      })),
    );

    await openForm();
    await addScreenshot();
    await fileIt();

    // The URL goes into a public issue as markdown; a bad one is not sent
    // anywhere, and the reporter pastes instead.
    expect(mocks.uploadScreenshot).not.toHaveBeenCalled();
    expect(mocks.recopyScreenshot).toHaveBeenCalled();
    expect(bodyOfOpenedIssue()).toContain("Screenshot status: captured");
  });

  it("stops the screenshot upload when the reporter backs out mid-PUT", async () => {
    let release = (_: unknown) => {};
    mocks.uploadScreenshot.mockReturnValue(
      new Promise((resolve) => {
        release = resolve;
      }),
    );

    await openForm();
    await addScreenshot();
    submit();
    await waitFor(() => expect(mocks.uploadScreenshot).toHaveBeenCalled());
    const { uploadId } = mocks.uploadScreenshot.mock.calls.at(-1)![0];

    // The image is a picture of their window, and they have changed their
    // mind about publishing it.
    fireEvent.click(screen.getByRole("button", { name: "Back" }));
    await waitFor(() =>
      expect(mocks.cancelUpload).toHaveBeenCalledWith({ uploadId }),
    );
    await act(async () => {
      release({ uploaded: false, reason: "cancelled" });
    });

    expect(mocks.openExternalUrl).not.toHaveBeenCalled();
  });

  it("records a captured screenshot in the issue when it had to be pasted", async () => {
    screenshotUploadDown();
    await openForm();
    await addScreenshot();
    submit();

    await waitFor(() => expect(mocks.openExternalUrl).toHaveBeenCalled());
    expect(bodyOfOpenedIssue()).toContain("Screenshot status: captured");
  });

  it("records a decline when the reporter files without one", async () => {
    await openForm();
    submit();

    await waitFor(() => expect(mocks.openExternalUrl).toHaveBeenCalled());
    expect(bodyOfOpenedIssue()).toContain("Screenshot status: declined");
  });

  it("goes back to declined when the screenshot is removed", async () => {
    await openForm();
    await addScreenshot();

    fireEvent.click(screen.getByRole("button", { name: /Remove/ }));
    expect(screen.queryByAltText("Screenshot of the Dyad window")).toBeNull();

    submit();
    await waitFor(() => expect(mocks.openExternalUrl).toHaveBeenCalled());
    expect(bodyOfOpenedIssue()).toContain("Screenshot status: declined");
  });

  it("keeps the draft while the dialog hides for the capture", async () => {
    await openForm("half-written report");
    await addScreenshot();

    // The dialog closes to stay out of the picture, then comes back with the
    // description still there.
    expect(screen.getByDisplayValue("half-written report")).toBeTruthy();
  });

  it("does not carry a screenshot into the next report", async () => {
    await openForm("first report");
    await addScreenshot();

    fireEvent.click(screen.getByRole("button", { name: "Back" }));
    fireEvent.click(await screen.findByText("Report a Bug"));

    expect(screen.queryByAltText("Screenshot of the Dyad window")).toBeNull();

    fireEvent.change(await screen.findByLabelText(/What happened/), {
      target: { value: "a different problem" },
    });
    submit();
    await waitFor(() => expect(mocks.openExternalUrl).toHaveBeenCalled());
    expect(bodyOfOpenedIssue()).toContain("Screenshot status: declined");
  });

  it("drops a capture that lands after the draft was replaced", async () => {
    let release = (_: unknown) => {};
    mocks.takeScreenshot.mockReturnValue(
      new Promise((resolve) => {
        release = resolve;
      }),
    );

    await openForm("first report");
    await askForScreenshot();
    await waitFor(() => expect(mocks.takeScreenshot).toHaveBeenCalled());

    // The reporter reopens Help mid-capture and starts over.
    fireEvent.click(screen.getByText("reopen-help"));
    fireEvent.click(screen.getByRole("button", { name: "Back" }));
    fireEvent.click(await screen.findByText("Report a Bug"));

    release({ dataUrl: "data:image/png;base64,AAAA", captureId: "capture-1" });

    await waitFor(() =>
      expect(screen.getByLabelText(/What happened/)).toBeTruthy(),
    );
    expect(screen.queryByAltText("Screenshot of the Dyad window")).toBeNull();
  });

  it("leaves the screenshot button usable after a discarded capture", async () => {
    let release = (_: unknown) => {};
    mocks.takeScreenshot.mockReturnValue(
      new Promise((resolve) => {
        release = resolve;
      }),
    );

    await openForm("first report");
    await askForScreenshot();
    await waitFor(() => expect(mocks.takeScreenshot).toHaveBeenCalled());

    fireEvent.click(screen.getByText("reopen-help"));
    fireEvent.click(screen.getByRole("button", { name: "Back" }));
    fireEvent.click(await screen.findByText("Report a Bug"));

    release({ dataUrl: "data:image/png;base64,AAAA", captureId: "capture-1" });

    await waitFor(() =>
      expect(screen.getByLabelText(/What happened/)).toBeTruthy(),
    );
    const button = screen.getByRole("button", {
      name: /Add a screenshot/,
    }) as HTMLButtonElement;
    expect(button.disabled).toBe(false);
  });

  it("puts the capture back on the clipboard as the report is filed", async () => {
    screenshotUploadDown();
    await openForm();
    await addScreenshot();
    submit();
    await waitFor(() => expect(mocks.openExternalUrl).toHaveBeenCalled());

    // Ordering is the point: with the upload gone, the clipboard has to be
    // right before the browser opens, not after the reporter has already
    // been sent there.
    expect(mocks.recopyScreenshot).toHaveBeenCalled();
    expect(mocks.recopyScreenshot.mock.invocationCallOrder[0]).toBeLessThan(
      mocks.openExternalUrl.mock.invocationCallOrder[0],
    );
  });

  it("files nothing for a report the reporter backed out of", async () => {
    let release = (_: unknown) => {};
    mocks.uploadToSignedUrl.mockReturnValue(
      new Promise((resolve) => {
        release = resolve;
      }),
    );

    await openForm("the first problem");
    await addScreenshot();
    submit();
    await screen.findByRole("button", { name: /Preparing your report/ });

    // Back is live during a slow filing, so the reporter can give up on it
    // and start writing something else.
    fireEvent.click(screen.getByRole("button", { name: "Back" }));
    fireEvent.click(await screen.findByText("Report a Bug"));
    fireEvent.change(await screen.findByLabelText(/What happened/), {
      target: { value: "the second problem" },
    });
    await addScreenshot();

    await act(async () => {
      release({ uploaded: true });
    });

    // All three are visible outside the dialog and would arrive with nothing
    // on screen to explain them, so none may happen for a report that was
    // backed out of -- least of all publishing a picture of the window.
    expect(mocks.uploadScreenshot).not.toHaveBeenCalled();
    expect(mocks.recopyScreenshot).not.toHaveBeenCalled();
    expect(mocks.openExternalUrl).not.toHaveBeenCalled();
  });

  it("does not open the browser when the reporter backs out mid-clipboard", async () => {
    screenshotUploadDown();
    let release = (_: unknown) => {};
    mocks.recopyScreenshot.mockReturnValue(
      new Promise((resolve) => {
        release = resolve;
      }),
    );

    await openForm();
    await addScreenshot();
    submit();
    await waitFor(() => expect(mocks.recopyScreenshot).toHaveBeenCalled());

    // Restoring the clipboard is an IPC round trip, so Back can land inside it.
    fireEvent.click(screen.getByRole("button", { name: "Back" }));
    await act(async () => {
      release({ copied: true });
    });

    expect(mocks.openExternalUrl).not.toHaveBeenCalled();
  });

  it("uploads the capture the reporter kept, not the one they replaced", async () => {
    mocks.takeScreenshot
      .mockResolvedValueOnce({
        dataUrl: "data:image/png;base64,AAAA",
        captureId: "capture-first",
      })
      .mockResolvedValueOnce({
        dataUrl: "data:image/png;base64,BBBB",
        captureId: "capture-second",
      });

    await openForm();
    await addScreenshot();
    await askForRetake();
    // The first capture's preview is still on screen, so waiting for the alt
    // text alone would race the retake.
    await waitFor(() =>
      expect(
        (
          screen.getByAltText(
            "Screenshot of the Dyad window",
          ) as HTMLImageElement
        ).src,
      ).toContain("BBBB"),
    );
    await fileIt();

    // What they saw on the form is what becomes public.
    expect(mocks.uploadScreenshot).toHaveBeenCalledWith(
      expect.objectContaining({ captureId: "capture-second" }),
    );
    expect(mocks.uploadScreenshot).not.toHaveBeenCalledWith(
      expect.objectContaining({ captureId: "capture-first" }),
    );
  });

  it("does not claim a screenshot the clipboard could not take back", async () => {
    screenshotUploadDown();
    mocks.recopyScreenshot.mockResolvedValue({ copied: false });
    await openForm();
    await addScreenshot();
    await fileIt();

    // There is nothing for the reporter to paste, so the issue must not tell
    // a maintainer to expect an image.
    const body = bodyOfOpenedIssue();
    expect(body).toContain("Screenshot status: capture-failed");
    expect(body).not.toContain("Screenshot status: captured");
  });

  it("lets the next report take a screenshot after one never lands", async () => {
    mocks.takeScreenshot.mockReturnValue(new Promise(() => {}));

    await openForm("first report");
    await askForScreenshot();
    await waitFor(() => expect(mocks.takeScreenshot).toHaveBeenCalled());

    // A crash starts a fresh report without passing through Back.
    fireEvent.click(screen.getByText("force-close-report"));

    // Nothing is coming back to clear the flag, so the new report has to.
    const button = (await screen.findByRole("button", {
      name: /Add a screenshot/,
    })) as HTMLButtonElement;
    expect(button.disabled).toBe(false);
  });

  it("keeps the button disabled when an older capture lands", async () => {
    let release = (_: unknown) => {};
    mocks.takeScreenshot
      .mockReturnValueOnce(
        new Promise((resolve) => {
          release = resolve;
        }),
      )
      .mockReturnValueOnce(new Promise(() => {}));

    await openForm("first report");
    await askForScreenshot();
    await waitFor(() => expect(mocks.takeScreenshot).toHaveBeenCalled());

    fireEvent.click(screen.getByText("reopen-help"));
    fireEvent.click(screen.getByRole("button", { name: "Back" }));
    fireEvent.click(await screen.findByText("Report a Bug"));
    await screen.findByRole("button", { name: /Add a screenshot/ });
    await askForScreenshot();
    await waitFor(() => expect(mocks.takeScreenshot).toHaveBeenCalledTimes(2));

    await act(async () => {
      release({ dataUrl: "data:image/png;base64,AAAA", captureId: "old" });
    });

    // The first report's capture must not report the second one as finished.
    fireEvent.click(screen.getByText("reopen-help"));
    expect(
      await screen.findByRole("button", { name: /Taking screenshot/ }),
    ).toBeTruthy();
  });

  it("drops an abandoned capture instead of leaving it in memory", async () => {
    await openForm();
    await addScreenshot();

    fireEvent.click(screen.getByRole("button", { name: "Back" }));

    // Nothing will ever paste it, and it is a full-resolution picture of the
    // window sitting in the main process.
    await waitFor(() =>
      expect(mocks.discardScreenshot).toHaveBeenCalledWith({
        captureId: "capture-1",
      }),
    );
  });

  it("drops a capture that lands after its report is gone", async () => {
    let release = (_: unknown) => {};
    mocks.takeScreenshot.mockReturnValue(
      new Promise((resolve) => {
        release = resolve;
      }),
    );

    await openForm();
    await askForScreenshot();
    await waitFor(() => expect(mocks.takeScreenshot).toHaveBeenCalled());

    fireEvent.click(screen.getByText("reopen-help"));
    fireEvent.click(screen.getByRole("button", { name: "Back" }));
    await act(async () => {
      release({ dataUrl: "data:image/png;base64,AAAA", captureId: "late" });
    });

    // Main stored it before the guard could run, so dropping it is the only
    // thing left that can.
    await waitFor(() =>
      expect(mocks.discardScreenshot).toHaveBeenCalledWith({
        captureId: "late",
      }),
    );
  });

  it("drops the capture a retake replaced", async () => {
    mocks.takeScreenshot
      .mockResolvedValueOnce({
        dataUrl: "data:image/png;base64,AAAA",
        captureId: "capture-first",
      })
      .mockResolvedValueOnce({
        dataUrl: "data:image/png;base64,BBBB",
        captureId: "capture-second",
      });

    await openForm();
    await addScreenshot();
    await askForRetake();
    await waitFor(() =>
      expect(
        (
          screen.getByAltText(
            "Screenshot of the Dyad window",
          ) as HTMLImageElement
        ).src,
      ).toContain("BBBB"),
    );

    // Retake is one click and entirely ordinary, so the replaced image must
    // not sit in the main process waiting to be evicted.
    await waitFor(() =>
      expect(mocks.discardScreenshot).toHaveBeenCalledWith({
        captureId: "capture-first",
      }),
    );
  });

  it("drops a capture when the dialog is unmounted", async () => {
    const view = renderHelp();
    fireEvent.click(await screen.findByText("Report a Bug"));
    fireEvent.change(await screen.findByLabelText(/What happened/), {
      target: { value: "unmount me" },
    });
    await addScreenshot();

    view.unmount();

    await waitFor(() =>
      expect(mocks.discardScreenshot).toHaveBeenCalledWith({
        captureId: "capture-1",
      }),
    );
  });

  it("says the image will be public, next to the image", async () => {
    await openForm();
    await addScreenshot();

    const hint = screen
      .getByAltText("Screenshot of the Dyad window")
      .parentElement!.querySelector("p.text-xs")!;

    // The preview is the reporter's only chance to notice a key or a path
    // before it lands in a public issue, so it has to say what is at stake.
    expect(hint.textContent).toBe(
      "This image will be attached to your GitHub issue, where anyone can see it. Check it for anything you would not want public.",
    );
    expect(hint.textContent).not.toContain("clipboard");
  });

  it("still shows why a capture failed", async () => {
    mocks.takeScreenshot.mockRejectedValue(
      new Error("No focused window to capture"),
    );

    await openForm();
    await askForScreenshot();

    // The generic line is translated and the OS reason is not, so they render
    // separately -- but the reason still has to reach the reporter.
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("Could not take a screenshot.");
    expect(alert.textContent).toContain("You can still send the report");
    expect(alert.textContent).toContain("No focused window to capture");
  });

  it("keeps the earlier screenshot when a retake fails", async () => {
    mocks.takeScreenshot
      .mockResolvedValueOnce({
        dataUrl: "data:image/png;base64,AAAA",
        captureId: "capture-first",
      })
      .mockRejectedValueOnce(new Error("No focused window to capture"));

    await openForm();
    await addScreenshot();
    await askForRetake();
    await waitFor(() => expect(mocks.takeScreenshot).toHaveBeenCalledTimes(2));

    // The first image is still in main, so losing it to a failed retake
    // would throw away something that works.
    expect(
      await screen.findByAltText("Screenshot of the Dyad window"),
    ).toBeTruthy();
    await fileIt();
    expect(bodyOfOpenedIssue()).toContain("Screenshot status: uploaded");
    expect(mocks.uploadScreenshot).toHaveBeenCalledWith(
      expect.objectContaining({ captureId: "capture-first" }),
    );
  });

  it("drops a capture the reporter removed", async () => {
    await openForm();
    await addScreenshot();

    fireEvent.click(screen.getByRole("button", { name: /Remove/ }));

    await waitFor(() =>
      expect(mocks.discardScreenshot).toHaveBeenCalledWith({
        captureId: "capture-1",
      }),
    );
  });

  it("does not discard a capture it just uploaded", async () => {
    await openForm();
    await addScreenshot();
    await fileIt();

    // Main dropped it once it was in the bucket; asking again is pointless
    // work.
    expect(mocks.discardScreenshot).not.toHaveBeenCalled();
  });

  it("stops showing a screenshot it can no longer restore", async () => {
    screenshotUploadDown();
    let release = (_: unknown) => {};
    mocks.recopyScreenshot.mockReturnValue(
      new Promise((resolve) => {
        release = resolve;
      }),
    );

    await openForm();
    await addScreenshot();
    submit();
    await waitFor(() => expect(mocks.recopyScreenshot).toHaveBeenCalled());
    // Dismissing inside the restore is the window that strands it.
    fireEvent.click(screen.getByText("mock-dialog-dismiss"));
    await act(async () => {
      release({ copied: false });
    });
    fireEvent.click(screen.getByText("reopen-help"));

    // The image is gone from main, so the form must not keep offering it.
    await waitFor(() =>
      expect(screen.queryByAltText("Screenshot of the Dyad window")).toBeNull(),
    );
  });

  it("re-reads diagnostics once a screenshot brings the form back", async () => {
    await openForm();
    await waitFor(() =>
      expect(mocks.getSystemDebugInfo).toHaveBeenCalledTimes(1),
    );

    await addScreenshot();

    // The form stepped aside so the reporter could go and reproduce the bug,
    // which is exactly when the diagnostics it showed may have gone stale.
    await waitFor(() =>
      expect(mocks.getSystemDebugInfo).toHaveBeenCalledTimes(2),
    );
  });

  it("leaves a newer report's screenshot alone when an older restore works", async () => {
    screenshotUploadDown();
    mocks.takeScreenshot
      .mockResolvedValueOnce({
        dataUrl: "data:image/png;base64,AAAA",
        captureId: "capture-first",
      })
      .mockResolvedValueOnce({
        dataUrl: "data:image/png;base64,BBBB",
        captureId: "capture-second",
      });
    let release = (_: unknown) => {};
    mocks.recopyScreenshot.mockReturnValueOnce(
      new Promise((resolve) => {
        release = resolve;
      }),
    );

    await openForm("the first problem");
    await addScreenshot();
    submit();
    await waitFor(() => expect(mocks.recopyScreenshot).toHaveBeenCalled());

    fireEvent.click(screen.getByText("mock-dialog-dismiss"));
    fireEvent.click(screen.getByText("reopen-help"));
    fireEvent.click(screen.getByRole("button", { name: "Back" }));
    fireEvent.click(await screen.findByText("Report a Bug"));
    fireEvent.change(await screen.findByLabelText(/What happened/), {
      target: { value: "the second problem" },
    });
    await addScreenshot();

    await act(async () => {
      release({ copied: true });
    });

    // The mirror of the failed-restore case: a succeeded restore also drops
    // the image in main, and must not take a newer report's with it.
    expect(screen.getByAltText("Screenshot of the Dyad window")).toBeTruthy();
    expect(mocks.showError).not.toHaveBeenCalledWith(
      "Your screenshot could no longer be restored, so it was removed from this report.",
    );
  });

  it("leaves a newer report's screenshot alone when an older restore fails", async () => {
    screenshotUploadDown();
    mocks.takeScreenshot
      .mockResolvedValueOnce({
        dataUrl: "data:image/png;base64,AAAA",
        captureId: "capture-first",
      })
      .mockResolvedValueOnce({
        dataUrl: "data:image/png;base64,BBBB",
        captureId: "capture-second",
      });
    let release = (_: unknown) => {};
    mocks.recopyScreenshot.mockReturnValue(
      new Promise((resolve) => {
        release = resolve;
      }),
    );

    await openForm("the first problem");
    await addScreenshot();
    submit();
    await waitFor(() => expect(mocks.recopyScreenshot).toHaveBeenCalled());

    fireEvent.click(screen.getByText("mock-dialog-dismiss"));
    fireEvent.click(screen.getByText("reopen-help"));
    fireEvent.click(screen.getByRole("button", { name: "Back" }));
    fireEvent.click(await screen.findByText("Report a Bug"));
    fireEvent.change(await screen.findByLabelText(/What happened/), {
      target: { value: "the second problem" },
    });
    await addScreenshot();

    await act(async () => {
      release({ copied: false });
    });

    // The failed restore belongs to a report that is gone; the screenshot on
    // screen belongs to the one being written now.
    expect(screen.getByAltText("Screenshot of the Dyad window")).toBeTruthy();
  });

  it("clears a capture flag stranded by a report that ended", async () => {
    mocks.takeScreenshot.mockReturnValue(new Promise(() => {}));
    mocks.uploadToSignedUrl.mockReturnValue(new Promise(() => {}));

    await openForm("a slow one");
    await askForScreenshot();
    await waitFor(() => expect(mocks.takeScreenshot).toHaveBeenCalled());

    fireEvent.click(screen.getByText("reopen-help"));
    submit();
    await waitFor(() => expect(mocks.uploadToSignedUrl).toHaveBeenCalled());
    fireEvent.click(screen.getByText("mock-dialog-dismiss"));
    fireEvent.click(screen.getByText("reopen-help"));

    // The capture never lands, so the report ending is the only thing left
    // that can clear the flag.
    const button = (await screen.findByRole("button", {
      name: /Add a screenshot/,
    })) as HTMLButtonElement;
    expect(button.disabled).toBe(false);
  });

  it("uploads nothing and touches no clipboard when there is no screenshot", async () => {
    await openForm();
    submit();
    await waitFor(() => expect(mocks.openExternalUrl).toHaveBeenCalled());

    expect(mocks.uploadScreenshot).not.toHaveBeenCalled();
    expect(mocks.recopyScreenshot).not.toHaveBeenCalled();
  });

  it("records a failed capture and still lets the report go", async () => {
    mocks.takeScreenshot.mockRejectedValue(
      new Error("No focused window to capture"),
    );
    await openForm();

    await askForScreenshot();

    expect(await screen.findByRole("alert")).toBeTruthy();
    expect(posthogClient.capture).toHaveBeenCalledWith(
      "screenshot-prompt:capture-failed",
      { source: "report-bug", failure: "no-focused-window" },
    );

    submit();
    await waitFor(() => expect(mocks.openExternalUrl).toHaveBeenCalled());
    expect(bodyOfOpenedIssue()).toContain("Screenshot status: capture-failed");
  });
});

describe("HelpDialog screenshot bar", () => {
  it("steps aside and leaves the bar in its place", async () => {
    await openForm("half-written report");

    fireEvent.click(screen.getByRole("button", { name: /Add a screenshot/ }));

    // The reporter is free to go wherever the bug is: the dialog is gone and
    // nothing has been captured yet.
    expect(captureBar()).toBeTruthy();
    expect(screen.queryByLabelText(/What happened/)).toBeNull();
    expect(mocks.takeScreenshot).not.toHaveBeenCalled();
    expect(posthogClient.capture).toHaveBeenCalledWith(
      "screenshot-prompt:bar-opened",
      { source: "report-bug" },
    );
  });

  it("captures from the bar and brings the form back with it", async () => {
    await openForm("half-written report");

    await addScreenshot();

    expect(captureBar()).toBeNull();
    expect(screen.getByDisplayValue("half-written report")).toBeTruthy();
  });

  it("keeps the bar out of the picture while it captures", async () => {
    let release = (_: unknown) => {};
    mocks.takeScreenshot.mockReturnValue(
      new Promise((resolve) => {
        release = resolve;
      }),
    );
    await openForm();

    await askForScreenshot();

    // Gone from the moment the button is pressed, before the delayed capture
    // runs: a bar left up for the capture would be in the screenshot.
    expect(captureBar()).toBeNull();
    expect(screen.queryByLabelText(/What happened/)).toBeNull();

    release({ dataUrl: "data:image/png;base64,AAAA", captureId: "capture-1" });
    expect(
      await screen.findByAltText("Screenshot of the Dyad window"),
    ).toBeTruthy();
  });

  it("goes back to the form without a screenshot from the bar", async () => {
    await openForm("half-written report");
    fireEvent.click(screen.getByRole("button", { name: /Add a screenshot/ }));

    fireEvent.click(screen.getByRole("button", { name: /Back to report/ }));

    expect(await screen.findByDisplayValue("half-written report")).toBeTruthy();
    expect(captureBar()).toBeNull();
    expect(screen.queryByAltText("Screenshot of the Dyad window")).toBeNull();
    expect(mocks.takeScreenshot).not.toHaveBeenCalled();
    expect(posthogClient.capture).toHaveBeenCalledWith(
      "screenshot-prompt:bar-cancelled",
      { source: "report-bug" },
    );

    submit();
    await waitFor(() => expect(mocks.openExternalUrl).toHaveBeenCalled());
    expect(bodyOfOpenedIssue()).toContain("Screenshot status: declined");
  });

  it("dismisses the bar when Help is opened from the sidebar", async () => {
    await openForm("half-written report");
    fireEvent.click(screen.getByRole("button", { name: /Add a screenshot/ }));

    fireEvent.click(screen.getByText("reopen-help"));

    // Back on the form they left, with the bar gone: it only had something to
    // wait for while the dialog was away.
    expect(await screen.findByDisplayValue("half-written report")).toBeTruthy();
    expect(captureBar()).toBeNull();
    expect(mocks.takeScreenshot).not.toHaveBeenCalled();
  });

  it("does not bring the bar back once the dialog has been reopened", async () => {
    await openForm("half-written report");
    fireEvent.click(screen.getByRole("button", { name: /Add a screenshot/ }));
    fireEvent.click(screen.getByText("reopen-help"));
    await screen.findByDisplayValue("half-written report");

    // The reporter closes the dialog by hand this time. That is an ordinary
    // dismissal that keeps the draft, not a request for a screenshot.
    fireEvent.click(screen.getByText("mock-dialog-dismiss"));

    expect(captureBar()).toBeNull();
    expect(screen.queryByLabelText(/What happened/)).toBeNull();
  });

  it("re-reads diagnostics when Help is reopened over the bar", async () => {
    await openForm();
    await waitFor(() =>
      expect(mocks.getSystemDebugInfo).toHaveBeenCalledTimes(1),
    );
    fireEvent.click(screen.getByRole("button", { name: /Add a screenshot/ }));

    fireEvent.click(screen.getByText("reopen-help"));

    // Same as any other time the reporter went away and came back.
    await waitFor(() =>
      expect(mocks.getSystemDebugInfo).toHaveBeenCalledTimes(2),
    );
  });

  it("lets a crash report replace a draft waiting for its screenshot", async () => {
    await openForm("half-written report");
    fireEvent.click(screen.getByRole("button", { name: /Add a screenshot/ }));

    fireEvent.click(screen.getByText("force-close-report"));

    const field = (await screen.findByLabelText(
      /What happened/,
    )) as HTMLTextAreaElement;
    expect(field.value).toBe("");
    expect(captureBar()).toBeNull();
  });

  it("takes a retake through the bar as well", async () => {
    await openForm();
    await addScreenshot();

    fireEvent.click(screen.getByRole("button", { name: /Retake/ }));

    expect(captureBar()).toBeTruthy();
    expect(screen.queryByLabelText(/What happened/)).toBeNull();

    await captureFromBar();
    expect(
      await screen.findByAltText("Screenshot of the Dyad window"),
    ).toBeTruthy();
    expect(mocks.takeScreenshot).toHaveBeenCalledTimes(2);
  });

  it("brings the form back with the reason when the capture fails", async () => {
    mocks.takeScreenshot.mockRejectedValueOnce(new Error("no window"));
    await openForm("half-written report");

    await askForScreenshot();

    expect(await screen.findByText(/Could not take a screenshot/)).toBeTruthy();
    expect(screen.getByText("no window")).toBeTruthy();
    expect(screen.getByDisplayValue("half-written report")).toBeTruthy();
    expect(captureBar()).toBeNull();
  });

  it("leaves no bar behind when the reporter backs out of the report", async () => {
    await openForm();
    fireEvent.click(screen.getByRole("button", { name: /Add a screenshot/ }));
    fireEvent.click(screen.getByText("reopen-help"));
    await screen.findByLabelText(/What happened/);

    fireEvent.click(screen.getByRole("button", { name: "Back" }));
    fireEvent.click(screen.getByText("mock-dialog-dismiss"));

    expect(captureBar()).toBeNull();
  });

  it("pushes the rest of the app up by its height for as long as it is up", async () => {
    const barHeight = () =>
      document.documentElement.style.getPropertyValue(
        "--layout-bottom-bar-height",
      );
    await openForm();
    expect(barHeight()).toBe("");

    fireEvent.click(screen.getByRole("button", { name: /Add a screenshot/ }));

    // jsdom lays nothing out, so the value is only ever 0px here. That it is
    // set at all is the point: the sidebar and the main panel read it.
    expect(barHeight()).toBe("0px");

    fireEvent.click(screen.getByRole("button", { name: /Back to report/ }));
    await screen.findByLabelText(/What happened/);

    expect(barHeight()).toBe("");
  });

  it("puts keyboard focus on Capture when the bar appears", async () => {
    await openForm();
    fireEvent.click(screen.getByRole("button", { name: /Add a screenshot/ }));

    // The dialog took focus with it, and the bar is last in tab order.
    expect(document.activeElement).toBe(
      screen.getByRole("button", { name: /Capture screenshot/ }),
    );
  });

  it("goes back to the report on Escape from the bar", async () => {
    await openForm("half-written report");
    fireEvent.click(screen.getByRole("button", { name: /Add a screenshot/ }));

    fireEvent.keyDown(
      screen.getByRole("button", { name: /Capture screenshot/ }),
      { key: "Escape" },
    );

    expect(await screen.findByDisplayValue("half-written report")).toBeTruthy();
    expect(captureBar()).toBeNull();
    expect(mocks.takeScreenshot).not.toHaveBeenCalled();
  });

  it("keeps its Escape from the rest of the page's Escape listeners", async () => {
    // Stands in for the fullscreen code view, which listens on the window.
    const pageListener = vi.fn();
    window.addEventListener("keydown", pageListener);
    try {
      await openForm();
      fireEvent.click(screen.getByRole("button", { name: /Add a screenshot/ }));

      fireEvent.keyDown(
        screen.getByRole("button", { name: /Capture screenshot/ }),
        { key: "Escape" },
      );

      await screen.findByLabelText(/What happened/);
      expect(pageListener).not.toHaveBeenCalled();
    } finally {
      window.removeEventListener("keydown", pageListener);
    }
  });

  it("describes the instructions to the focused Capture button", async () => {
    await openForm();
    fireEvent.click(screen.getByRole("button", { name: /Add a screenshot/ }));

    // Focus lands on the button, so that is where a screen reader has to
    // hear why the dialog went and what to do next.
    const capture = screen.getByRole("button", { name: /Capture screenshot/ });
    const described = document.getElementById(
      capture.getAttribute("aria-describedby") ?? "",
    );
    expect(described?.textContent).toContain("Go to where the bug is.");
    expect(described?.textContent).toContain("Your report is saved");
  });

  it("renders straight under the body", async () => {
    await openForm();
    fireEvent.click(screen.getByRole("button", { name: /Add a screenshot/ }));

    // No ancestor's transform can then pin the bar's fixed position to
    // anything but the window.
    expect(captureBar()?.parentElement).toBe(document.body);
  });
});

describe("HelpDialog closing step", () => {
  it("stays up after filing to ask whether the screenshot was pasted", async () => {
    screenshotUploadDown();
    await openForm();
    await addScreenshot();
    await fileIt();

    // Asked, not asserted: Dyad cannot see the issue, and the reporter may
    // read this before pasting, after forgetting, or after doing it right.
    expect(
      await screen.findByText("Did you paste your screenshot?"),
    ).toBeTruthy();
    const body = screen.getByText(/Press Cmd\/Ctrl \+ V in the GitHub issue/);
    expect(body.textContent).toContain("could not be attached automatically");
    expect(body.textContent).toContain("edit the issue and paste it there");
    expect(body.textContent).toContain("you are all set");
    // What is on the clipboard, so the reporter knows what they are pasting.
    expect(screen.getByAltText("Screenshot of the Dyad window")).toBeTruthy();
    expect(screen.queryByLabelText(/What happened/)).toBeNull();
  });

  it("puts the same reminder where the paste happens, in the issue", async () => {
    screenshotUploadDown();
    await openForm();
    await addScreenshot();
    await fileIt();

    expect(bodyOfOpenedIssue()).toContain(SCREENSHOT_PASTE_REMINDER);
  });

  it("closes on Done and starts the next visit from the top", async () => {
    screenshotUploadDown();
    await openForm("the preview goes blank");
    await addScreenshot();
    await fileIt();

    fireEvent.click(await screen.findByRole("button", { name: "Done" }));
    expect(screen.queryByText("Did you paste your screenshot?")).toBeNull();

    fireEvent.click(screen.getByText("reopen-help"));
    expect(await screen.findByText("Need help with Dyad?")).toBeTruthy();
    expect(screen.queryByDisplayValue("the preview goes blank")).toBeNull();
  });

  it("has nothing to say when the report had no screenshot", async () => {
    await openForm();
    await fileIt();

    await waitFor(() =>
      expect(screen.queryByLabelText(/What happened/)).toBeNull(),
    );
    expect(screen.queryByText("Did you paste your screenshot?")).toBeNull();
    expect(bodyOfOpenedIssue()).not.toContain(SCREENSHOT_PASTE_REMINDER);
  });

  it("skips it when the screenshot could not be put back on the clipboard", async () => {
    screenshotUploadDown();
    mocks.recopyScreenshot.mockResolvedValue({ copied: false });
    await openForm();
    await addScreenshot();
    await fileIt();

    // Nothing is on the clipboard to paste, so asking for it would mislead.
    await waitFor(() =>
      expect(screen.queryByLabelText(/What happened/)).toBeNull(),
    );
    expect(screen.queryByText("Did you paste your screenshot?")).toBeNull();
  });

  it("lets a crash report take over from the closing step", async () => {
    screenshotUploadDown();
    await openForm();
    await addScreenshot();
    await fileIt();
    await screen.findByText("Did you paste your screenshot?");

    fireEvent.click(screen.getByText("force-close-report"));

    const field = (await screen.findByLabelText(
      /What happened/,
    )) as HTMLTextAreaElement;
    expect(field.value).toBe("");
    expect(screen.queryByAltText("Screenshot of the Dyad window")).toBeNull();
  });
});

describe("retained clipboard failures", () => {
  it("keeps the preview and retries the same capture after clipboard denial", async () => {
    screenshotUploadDown();
    mocks.recopyScreenshot
      .mockResolvedValueOnce({ copied: false, retained: true })
      .mockResolvedValueOnce({ copied: true });
    await openForm();
    await addScreenshot();
    submit();
    await waitFor(() =>
      expect(mocks.showError).toHaveBeenCalledWith(
        "Your screenshot could not be copied. Try again, or remove it to file without an image.",
      ),
    );
    expect(mocks.openExternalUrl).not.toHaveBeenCalled();
    expect(screen.getByAltText("Screenshot of the Dyad window")).toBeTruthy();
    expect(
      (
        screen.getByRole("button", {
          name: /Create GitHub issue/,
        }) as HTMLButtonElement
      ).disabled,
    ).toBe(false);
    await fileIt();
    expect(mocks.recopyScreenshot.mock.calls[1]).toEqual(
      mocks.recopyScreenshot.mock.calls[0],
    );
    expect(bodyOfOpenedIssue()).toContain("Screenshot status: captured");
  });
  it("keeps an uncertain IPC failure reachable and discards it on removal", async () => {
    screenshotUploadDown();
    mocks.recopyScreenshot.mockRejectedValueOnce(new Error("IPC interrupted"));
    await openForm();
    await addScreenshot();
    submit();
    await waitFor(() =>
      expect(mocks.showError).toHaveBeenCalledWith(
        "Your screenshot could not be copied. Try again, or remove it to file without an image.",
      ),
    );
    fireEvent.click(screen.getByRole("button", { name: /Remove/ }));
    expect(mocks.discardScreenshot).toHaveBeenCalledWith(
      mocks.recopyScreenshot.mock.calls[0][0],
    );
    await fileIt();
    expect(mocks.recopyScreenshot).toHaveBeenCalledTimes(1);
    expect(bodyOfOpenedIssue()).toContain("Screenshot status: declined");
  });
});
