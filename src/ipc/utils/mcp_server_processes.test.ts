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

  it("forgets a server whose process has exited", () => {
    // Far above any real pid limit, so it cannot exist.
    registerMcpServerProcess({ pid: 2 ** 30 }, "broken");
    expect(getMcpServerProcessPids()).toEqual([]);
  });
});
