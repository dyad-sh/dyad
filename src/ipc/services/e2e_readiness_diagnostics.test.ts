// @vitest-environment node
import http from "node:http";
import { once } from "node:events";
import { afterEach, expect, it, vi } from "vitest";
import {
  readinessFailure,
  startReadinessDiagnostics,
} from "./e2e_readiness_diagnostics";

afterEach(() => vi.useRealTimers());

it("distinguishes TCP deadlines from cancellation", () => {
  const timeout = new DOMException("deadline", "TimeoutError");
  const aborted = new Error("aborted", { cause: timeout });
  aborted.name = "AbortError";
  expect(readinessFailure(aborted)).toBe("timed out");
  expect(readinessFailure(new DOMException("stop", "AbortError"))).toBe(
    "aborted",
  );
});

it("reports changes and counts repeated failures without logging error details", () => {
  vi.useFakeTimers();
  const report = vi.fn();
  const diagnostics = startReadinessDiagnostics({
    port: 1234,
    pid: 42,
    installComplete: () => false,
    nonce: null,
    nonceFile: "",
    report,
  });
  try {
    const failure = readinessFailure(
      new TypeError("private", {
        cause: { code: "ECONNREFUSED", message: "secret" },
      }),
    );
    diagnostics.record("127.0.0.1", failure, 1);
    diagnostics.record("127.0.0.1", failure, 2);
    diagnostics.record("[::1]", failure, 3);
    expect(report).toHaveBeenCalledTimes(3);
    vi.advanceTimersByTime(30000);
    expect(report).toHaveBeenLastCalledWith(
      "info",
      expect.stringContaining(
        "ECONNREFUSED (redirect mode: follow, 2ms, 2 consecutive)",
      ),
    );
    diagnostics.record(
      "127.0.0.1",
      readinessFailure(new DOMException("secret", "TimeoutError")),
      10000,
    );
    expect(report).toHaveBeenLastCalledWith(
      "info",
      expect.stringContaining("timed out"),
    );
    expect(JSON.stringify(report.mock.calls)).not.toMatch(/secret|private/);
  } finally {
    diagnostics.dispose();
  }
  expect(vi.getTimerCount()).toBe(0);
});

it("waits for installation and includes independent loopback checks in the timeout without following redirects", async () => {
  const requests: string[] = [];
  const server = http.createServer((req, res) => {
    requests.push(req.url!);
    if (req.url === "/") res.writeHead(302, { Location: "/secret" });
    res.end("private-nonce");
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("no port");
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
  let installed = false;
  const report = vi.fn();
  const diagnostics = startReadinessDiagnostics({
    port: address.port,
    pid: 42,
    installComplete: () => installed,
    nonce: "private-nonce",
    nonceFile: "private.txt",
    report,
  });
  try {
    vi.advanceTimersByTime(30000);
    expect(report).toHaveBeenLastCalledWith(
      "info",
      expect.stringContaining("install pending"),
    );
    installed = true;
    diagnostics.record(`127.0.0.1:${address.port}`, "timed out", 10_000);
    vi.advanceTimersByTime(30000);
    await vi.waitFor(
      () =>
        expect(report).toHaveBeenLastCalledWith(
          "warn",
          expect.stringContaining("HTTP 200 (verified)"),
        ),
      { timeout: 3000 },
    );
    const summary = diagnostics.timeout(true);
    expect(summary).toContain("process running");
    expect(summary).toContain("127.0.0.1 TCP: connected");
    expect(summary).toContain("GET /: timed out (redirect mode: follow");
    expect(summary).toMatch(
      /127\.0\.0\.1 TCP: connected .*initial GET \/: HTTP 302/,
    );
    expect(summary).toMatch(/\[::1\] TCP: .*initial GET \//);
    expect(summary).toContain("localhost initial GET /");
    expect(summary).toContain("HTTP 200 (verified)");
    expect(report).toHaveBeenLastCalledWith("error", summary);
    expect(requests.filter((path) => path === "/private.txt")).toHaveLength(1);
    expect(requests).not.toContain("/secret");
    expect(JSON.stringify(report.mock.calls)).not.toMatch(/private|secret/);
  } finally {
    diagnostics.dispose();
    server.close();
    server.closeAllConnections();
  }
});
