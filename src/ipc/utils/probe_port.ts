import net from "node:net";

/** How long a port probe waits for a loopback connection to be accepted. */
const CONNECT_PROBE_TIMEOUT_MS = 1_000;

/**
 * Errors that mean the machine has no IPv6 loopback at all rather than that
 * something already holds the port. Treated as free: refusing every port on an
 * IPv4-only host would leave the allocator with nothing to hand out.
 */
const STACK_UNAVAILABLE_CODES = new Set([
  "EADDRNOTAVAIL",
  "EAFNOSUPPORT",
  "EINVAL",
  "ENOTSUP",
  "EPROTONOSUPPORT",
]);

/** Bind one loopback address. Resolves to the bound port, or null if taken. */
function bindProbe(
  port: number,
  host: string,
  treatStackUnavailableAsFree: boolean,
): Promise<number | null> {
  return new Promise<number | null>((resolve, reject) => {
    const server = net.createServer();
    server.unref();
    server.once("error", (error: NodeJS.ErrnoException) => {
      if (error.code === "EADDRINUSE" || error.code === "EACCES") {
        resolve(null);
        return;
      }
      if (
        treatStackUnavailableAsFree &&
        STACK_UNAVAILABLE_CODES.has(error.code ?? "")
      ) {
        resolve(port);
        return;
      }
      reject(error);
    });
    server.listen(port, host, () => {
      const address = server.address();
      if (!address || typeof address === "string") {
        server.close(() => resolve(null));
        return;
      }
      const bound = address.port;
      server.close((error) => (error ? reject(error) : resolve(bound)));
    });
  });
}

/** How long a cleanup probe waits: past the ~2s Windows takes to refuse. */
const STRICT_CONNECT_PROBE_TIMEOUT_MS = 5_000;

type ConnectResult = "accepted" | "refused" | "unanswered";

/** Whether something accepts connections on one loopback address. */
function connectProbe(
  port: number,
  host: string,
  timeoutMs: number,
): Promise<ConnectResult> {
  return new Promise<ConnectResult>((resolve) => {
    const socket = net.connect({ port, host });
    socket.unref();
    const settle = (result: ConnectResult) => {
      socket.destroy();
      resolve(result);
    };
    socket.setTimeout(timeoutMs, () => settle("unanswered"));
    socket.once("connect", () => settle("accepted"));
    socket.once("error", (error: NodeJS.ErrnoException) => {
      const refused =
        error.code === "ECONNREFUSED" ||
        (host === "::1" && STACK_UNAVAILABLE_CODES.has(error.code ?? ""));
      settle(refused ? "refused" : "unanswered");
    });
  });
}

/** Only a completed TCP connection provides positive evidence of a server.
 * A bind failure can also indicate a reserved port or a permissions error. */
export async function isLoopbackListening(port: number): Promise<boolean> {
  const results = await Promise.all(
    ["127.0.0.1", "::1"].map((host) =>
      connectProbe(port, host, CONNECT_PROBE_TIMEOUT_MS),
    ),
  );
  return results.includes("accepted");
}

/**
 * Probe one port on both loopback stacks. Resolves to the bound port, or null
 * if it's unavailable.
 *
 * Both stacks, because `localhost` resolves to `::1` first on plenty of hosts:
 * a v4-only probe calls a port free that an `::1` listener already holds, the
 * dev server then can't take it, and the run burns a retry on a port that was
 * never usable. Checking both here is also what lets readiness trust that
 * nothing was serving on this port when the child was spawned.
 *
 * Binding alone is not enough: Node listens with `SO_REUSEADDR`, so on macOS
 * (and Windows) a bind to `127.0.0.1` or `::1` succeeds next to a wildcard
 * listener — which is what Vite's `host: "::"` is. Connecting is what sees
 * every listener shape, so a port that binds is still taken if anything answers.
 *
 * By default an unanswered connection means nothing is listening: Windows takes
 * about two seconds to refuse a loopback connection to a closed port, while a
 * listener there — as everywhere — accepts at once. Pass `failClosed` when a
 * free answer permits something destructive: the probe then waits out the
 * Windows refusal and counts a connection that still gets no answer (a
 * saturated accept queue, for example) as taken.
 */
export async function probePort(
  port: number,
  { failClosed = false }: { failClosed?: boolean } = {},
): Promise<number | null> {
  const bound = await bindProbe(port, "127.0.0.1", false);
  if (bound === null) return null;
  if ((await bindProbe(bound, "::1", true)) === null) return null;
  const results = await Promise.all(
    ["127.0.0.1", "::1"].map((host) =>
      connectProbe(
        bound,
        host,
        failClosed ? STRICT_CONNECT_PROBE_TIMEOUT_MS : CONNECT_PROBE_TIMEOUT_MS,
      ),
    ),
  );
  const taken = results.some(
    (result) =>
      result === "accepted" || (failClosed && result === "unanswered"),
  );
  return taken ? null : bound;
}
