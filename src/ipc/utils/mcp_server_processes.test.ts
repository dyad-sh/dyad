import { describe, it, expect, beforeEach } from "vitest";
import {
  getMcpServerProcessPids,
  registerMcpServerProcess,
  resetMcpServerProcessesForTesting,
} from "./mcp_server_processes";

describe("getMcpServerProcessPids", () => {
  beforeEach(() => {
    resetMcpServerProcessesForTesting();
  });

  it("lists running servers and forgets closed ones", () => {
    // This test's own process stands in for a running server.
    const transport: { pid: number | null } = { pid: null };
    registerMcpServerProcess(transport, "github");
    // Still starting.
    expect(getMcpServerProcessPids()).toEqual([]);

    transport.pid = process.pid;
    expect(getMcpServerProcessPids()).toEqual([
      { name: "github", pid: process.pid },
    ]);

    // Closing drops the process from the transport.
    transport.pid = null;
    expect(getMcpServerProcessPids()).toEqual([]);
    transport.pid = process.pid;
    expect(getMcpServerProcessPids()).toEqual([]);
  });

  it("forgets a server that never got a pid", () => {
    const transport: { pid: number | null } = { pid: null };
    registerMcpServerProcess(transport, "never-started", 0);
    getMcpServerProcessPids(59_000);
    // Past the grace period it is dropped, so a pid appearing later on
    // this transport is no longer reported.
    getMcpServerProcessPids(60_000);
    transport.pid = process.pid;
    expect(getMcpServerProcessPids(61_000)).toEqual([]);
  });

  it("forgets a server whose process has exited", () => {
    // Far above any real pid limit, so it cannot exist.
    registerMcpServerProcess({ pid: 2 ** 30 }, "broken");
    expect(getMcpServerProcessPids()).toEqual([]);
  });
});
