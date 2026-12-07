import { describe, expect, it } from "vitest";

import {
  E2E_TEST_SERVER_PORT_RANGE,
  E2E_TEST_SERVER_PORT_START,
  getAppPort,
  getAppProxyPort,
  getProxyFallbackPortStart,
  isReservedDyadPort,
  PROXY_FALLBACK_PORT_START,
  PROXY_PORT_BASE,
  PROXY_PORT_RANGE,
  workspacePortSlotCount,
} from "../../shared/ports";
import { workspaceRuntimeId } from "../../shared/workspace_runtime_id";

describe("ports", () => {
  it("places the fallback band above the deterministic proxy range", () => {
    // Every app's proxy port lives in [BASE, BASE + RANGE); the fallback band
    // must start at or above the top so it never steals another app's slot.
    expect(PROXY_FALLBACK_PORT_START).toBe(PROXY_PORT_BASE + PROXY_PORT_RANGE);
    expect(getAppProxyPort(0)).toBe(PROXY_PORT_BASE);
    expect(getAppProxyPort(PROXY_PORT_RANGE - 1)).toBeLessThan(
      PROXY_FALLBACK_PORT_START,
    );
  });

  it("keeps proxy ports in a separate range for negative app IDs", () => {
    expect(getAppProxyPort(-5)).toBe(42105);
    expect(getAppProxyPort(-10_005)).toBe(42105);
  });

  it("keeps app and proxy ports in separate deterministic ranges", () => {
    expect(getAppPort(123)).toBe(32223);
    expect(getAppProxyPort(123)).toBe(42223);
  });

  it("isolates app, proxy, and fallback ports by E2E worker block", () => {
    const previous = process.env.DYAD_E2E_PORT_BLOCK_INDEX;
    try {
      process.env.DYAD_E2E_PORT_BLOCK_INDEX = "0";
      expect(getAppPort(1)).toBe(32101);
      expect(getAppProxyPort(1)).toBe(33101);
      expect(getProxyFallbackPortStart()).toBe(34100);

      process.env.DYAD_E2E_PORT_BLOCK_INDEX = "1";
      expect(getAppPort(1)).toBe(34151);
      expect(getAppProxyPort(1)).toBe(35151);
      expect(getProxyFallbackPortStart()).toBe(36150);
    } finally {
      if (previous == null) {
        delete process.env.DYAD_E2E_PORT_BLOCK_INDEX;
      } else {
        process.env.DYAD_E2E_PORT_BLOCK_INDEX = previous;
      }
    }
  });

  it("gives isolated workspace runtimes their own reserved bands", () => {
    const first = workspaceRuntimeId(1);
    const second = workspaceRuntimeId(2);
    expect(getAppPort(first)).toBe(30101);
    expect(getAppProxyPort(first)).toBe(31101);
    expect(getAppPort(second)).toBe(30102);
    expect(getAppPort(workspaceRuntimeId(999))).toBe(31099);
    expect(getAppProxyPort(workspaceRuntimeId(999))).toBe(32099);
    expect(getAppPort(workspaceRuntimeId(1_001))).toBe(30101);
    expect(workspacePortSlotCount()).toBe(1_000);
    // Workspace ids start at 1; 1,000 maps to the band's first slot.
    for (const id of [1, 999, 1_000]) {
      const runtimeId = workspaceRuntimeId(id);
      for (const port of [getAppPort(runtimeId), getAppProxyPort(runtimeId)]) {
        expect(isReservedDyadPort(port)).toBe(true);
        // Below every app band, so a workspace never takes or cleans up an
        // app's port.
        expect(port).toBeLessThan(getAppPort(0));
        // Below the OS ephemeral ranges (Linux 32768+, Windows/macOS 49152+),
        // where outbound sockets and Hyper-V reservations take local ports.
        expect(port).toBeLessThan(32_768);
      }
    }
    // A workspace never collides with the app whose id matches its own.
    expect(getAppPort(first)).not.toBe(getAppPort(1));
    expect(getAppProxyPort(first)).not.toBe(getAppProxyPort(1));
  });

  it("keeps the E2E test-server band out of the workspace bands", () => {
    expect(E2E_TEST_SERVER_PORT_RANGE).toBeGreaterThan(0);
    expect(E2E_TEST_SERVER_PORT_START).toBeGreaterThan(
      getAppProxyPort(workspaceRuntimeId(999)),
    );
  });

  it("gives each E2E shard its own workspace slots without sharing app slots", () => {
    const previous = process.env.DYAD_E2E_PORT_BLOCK_INDEX;
    try {
      process.env.DYAD_E2E_PORT_BLOCK_INDEX = "0";
      expect(workspacePortSlotCount()).toBe(50);
      expect(getAppPort(workspaceRuntimeId(3))).toBe(30103);
      expect(getAppProxyPort(workspaceRuntimeId(3))).toBe(31103);
      // Apps keep the block's full 1,000-slot ranges: ids 500 apart no
      // longer share ports.
      expect(getAppPort(3)).toBe(32103);
      expect(getAppPort(503)).toBe(32603);
      expect(getAppProxyPort(503)).not.toBe(getAppProxyPort(3));
      const shard0 = new Set(
        Array.from({ length: 50 }, (_, index) => [
          getAppPort(workspaceRuntimeId(index + 1)),
          getAppProxyPort(workspaceRuntimeId(index + 1)),
        ]).flat(),
      );

      process.env.DYAD_E2E_PORT_BLOCK_INDEX = "1";
      expect(getAppPort(workspaceRuntimeId(3))).toBe(30153);
      expect(getAppProxyPort(workspaceRuntimeId(3))).toBe(31153);
      for (let id = 1; id <= 50; id += 1) {
        expect(shard0.has(getAppPort(workspaceRuntimeId(id)))).toBe(false);
        expect(shard0.has(getAppProxyPort(workspaceRuntimeId(id)))).toBe(false);
      }

      process.env.DYAD_E2E_PORT_BLOCK_INDEX = "19";
      expect(getAppProxyPort(workspaceRuntimeId(49))).toBe(32099);
      // A block's app and proxy ranges never reach the workspace bands.
      process.env.DYAD_E2E_PORT_BLOCK_INDEX = "0";
      expect(getAppPort(0)).toBeGreaterThan(
        getAppProxyPort(workspaceRuntimeId(49)),
      );
    } finally {
      if (previous == null) {
        delete process.env.DYAD_E2E_PORT_BLOCK_INDEX;
      } else {
        process.env.DYAD_E2E_PORT_BLOCK_INDEX = previous;
      }
    }
  });
});
