import net from "node:net";

const INTERVAL_MS = 30_000;

// Never forward exception messages, response bodies or redirect targets.
export function readinessFailure(error: unknown): string {
  if (error instanceof Error) {
    if (error.name === "TimeoutError") return "timed out";
    const cause = error.cause ?? error;
    const code = (cause as NodeJS.ErrnoException).code;
    if (typeof code === "string" && /^(E|UND_ERR_)[A-Z0-9_]{1,40}$/.test(code))
      return code;
    if (error.name === "AbortError") {
      // net.connect wraps the signal's timeout reason in an AbortError.
      return cause instanceof Error && cause.name === "TimeoutError"
        ? "timed out"
        : "aborted";
    }
  }
  return "request failed";
}

async function timed(check: () => Promise<string>) {
  const start = Date.now();
  try {
    return `${await check()} (${Date.now() - start}ms)`;
  } catch (error) {
    return `${readinessFailure(error)} (${Date.now() - start}ms)`;
  }
}

function checkTcp(host: string, port: number, signal: AbortSignal) {
  return new Promise<string>((resolve, reject) => {
    const socket = net.connect({ host, port, signal });
    socket.once("error", reject);
    socket.once("connect", () => {
      socket.destroy();
      resolve("connected");
    });
  });
}

async function checkHttp(url: string, signal: AbortSignal, nonce?: string) {
  const response = await fetch(url, { signal, redirect: "manual" });
  const status = `HTTP ${response.status}`;
  if (nonce && response.ok) {
    // A catch-all route can return an entire app for a missing file.
    const reader = response.body?.getReader();
    if (reader) {
      let value = "";
      try {
        while (value.length <= nonce.length) {
          const chunk = await reader.read();
          if (chunk.done)
            return status + (value === nonce ? " (verified)" : " (unverified)");
          if (chunk.value.length > nonce.length) break;
          value += new TextDecoder().decode(chunk.value);
        }
      } finally {
        void reader.cancel().catch(() => {});
      }
    }
    return status + " (unverified)";
  }
  void response.body?.cancel().catch(() => {});
  return status;
}

export function startReadinessDiagnostics({
  port,
  pid,
  installComplete,
  nonce,
  nonceFile,
  report,
  signal,
}: {
  port: number;
  pid: number | undefined;
  installComplete: () => boolean;
  nonce: string | null;
  nonceFile: string;
  report: (level: "info" | "warn" | "error", message: string) => void;
  signal?: AbortSignal;
}) {
  const started = Date.now();
  const stop = new AbortController();
  const lifetime = signal
    ? AbortSignal.any([signal, stop.signal])
    : stop.signal;
  const results = new Map<
    string,
    { status: string; count: number; ms: number }
  >();
  let attempts = 0;
  let extended = "";
  const progress = () =>
    `${Date.now() - started}ms elapsed, ${attempts} root requests`;
  const summary = () =>
    [
      `port ${port}, PID ${pid ?? "unknown"}, ${progress()}, install ${installComplete() ? "complete" : "pending"}`,
      ...Array.from(
        results,
        ([host, r]) =>
          `${host} GET /: ${r.status} (redirect mode: follow, ${r.ms}ms, ${r.count} consecutive)`,
      ),
    ].join("\n");
  report(
    "info",
    `Waiting for isolated server on port ${port}, PID ${pid ?? "unknown"}`,
  );
  const timer = setInterval(async () => {
    if (lifetime.aborted) return;
    report("info", `Still waiting: ${summary()}`);
    // Observe independently of the readiness decision. Never request a port
    // during a custom install or follow a diagnostic redirect off loopback.
    if (!installComplete()) return;
    const deadline = AbortSignal.any([lifetime, AbortSignal.timeout(5000)]);
    const checks = ["127.0.0.1", "::1"].map(async (host) => {
      const address = host === "::1" ? "[::1]" : host;
      const origin = `http://${address}:${port}`;
      const [tcp, root, file] = await Promise.all([
        timed(() => checkTcp(host, port, deadline)),
        timed(() => checkHttp(`${origin}/`, deadline)),
        nonce
          ? timed(() => checkHttp(`${origin}/${nonceFile}`, deadline, nonce))
          : "unavailable",
      ]);
      return `${address} TCP: ${tcp}, initial GET /: ${root}, ownership file: ${file}`;
    });
    checks.push(
      timed(() => checkHttp(`http://localhost:${port}/`, deadline)).then(
        (result) => `localhost initial GET /: ${result}`,
      ),
    );
    const lines = await Promise.all(checks);
    if (lifetime.aborted) return;
    extended = `Additional checks at ${Date.now() - started}ms:\n${lines.join("\n")}`;
    report("warn", extended);
  }, INTERVAL_MS);
  return {
    record(host: string, status: string, ms: number) {
      if (lifetime.aborted) return;
      attempts++;
      const prior = results.get(host);
      const count = prior?.status === status ? prior.count + 1 : 1;
      results.set(host, { status, count, ms });
      if (count === 1)
        report(
          "info",
          `${host} GET /: ${status} (redirect mode: follow, ${ms}ms)`,
        );
    },
    ready(url: string) {
      report("info", `Isolated server ready on ${url} (${progress()})`);
    },
    timeout(processRunning: boolean) {
      const message = [
        `Readiness timeout (process ${processRunning ? "running" : "exited"}): ${summary()}`,
        extended,
      ]
        .filter(Boolean)
        .join("\n");
      report("error", message);
      return message;
    },
    dispose() {
      clearInterval(timer);
      stop.abort();
    },
  };
}
