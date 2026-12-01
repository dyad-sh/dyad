/**
 * The local (stdio) MCP servers Dyad has started, so the process sampler
 * can measure them. Kept apart from the MCP manager so the sampler does
 * not pull in the MCP client stack.
 */

interface PidSource {
  readonly pid: number | null;
}

const servers = new Map<PidSource, { name: string; sawPid: boolean }>();

export function registerMcpServerProcess(
  transport: PidSource,
  name: string,
): void {
  servers.set(transport, { name, sawPid: false });
}

/** Running stdio MCP servers by display name and root pid. */
export function getMcpServerProcessPids(): { name: string; pid: number }[] {
  const running: { name: string; pid: number }[] = [];
  for (const [transport, server] of servers) {
    const pid = transport.pid;
    if (pid === null) {
      // The transport drops its process on close; one that never had a
      // pid yet is still starting.
      if (server.sawPid) servers.delete(transport);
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
