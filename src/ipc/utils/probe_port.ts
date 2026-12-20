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

/**
 * Whether something accepts connections on one loopback address.
 *
 * Any failure means nothing is listening, and so does the timeout: Windows takes
 * about two seconds to refuse a loopback connection to a closed port, while a
 * listener there — as everywhere — accepts at once.
 */
function acceptsConnections(port: number, host: string): Promise<boolean> {
  return new Promise<boolean>((resolve) => {
    const socket = net.connect({ port, host });
    socket.unref();
    const settle = (listening: boolean) => {
      socket.destroy();
      resolve(listening);
    };
    socket.setTimeout(CONNECT_PROBE_TIMEOUT_MS, () => settle(false));
    socket.once("connect", () => settle(true));
    socket.once("error", () => settle(false));
  });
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
 */
export async function probePort(port: number): Promise<number | null> {
  const bound = await bindProbe(port, "127.0.0.1", false);
  if (bound === null) return null;
  if ((await bindProbe(bound, "::1", true)) === null) return null;
  const listening = await Promise.all(
    ["127.0.0.1", "::1"].map((host) => acceptsConnections(bound, host)),
  );
  return listening.some(Boolean) ? null : bound;
}
