/**
 * The local (stdio) MCP servers Dyad has started, so the process sampler
 * can measure them. Kept apart from the MCP manager so the sampler does
 * not pull in the MCP client stack.
 */

interface PidSource {
  readonly pid: number | null;
}

// A transport gets its pid the moment it launches the server, so one still
// without a pid after this long never started.
const START_GRACE_MS = 60_000;

const servers = new Map<
  PidSource,
  { name: string; sawPid: boolean; registeredAt: number }
>();

export function registerMcpServerProcess(
  transport: PidSource,
  name: string,
  now = Date.now(),
): void {
  servers.set(transport, { name, sawPid: false, registeredAt: now });
}

/** Running stdio MCP servers by display name and root pid. */
export function getMcpServerProcessPids(
  now = Date.now(),
): { name: string; pid: number }[] {
  const running: { name: string; pid: number }[] = [];
  for (const [transport, server] of servers) {
    const pid = transport.pid;
    if (pid === null) {
      // The transport drops its process on close. One that never had a pid
      // is still starting, until the grace period runs out.
      if (server.sawPid || now - server.registeredAt >= START_GRACE_MS) {
        servers.delete(transport);
      }
      continue;
    }
    server.sawPid = true;
    if (!isAlive(pid)) {
      // Exited on its own, e.g. a server that failed to start.
      servers.delete(transport);
      continue;
    }
    running.push({ name: server.name, pid });
  }
  return running;
}

function isAlive(pid: number): boolean {
  try {
    // Signal 0 checks that the process exists without touching it.
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // EPERM: it exists but belongs to someone else.
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

export function resetMcpServerProcessesForTesting(): void {
  servers.clear();
}
