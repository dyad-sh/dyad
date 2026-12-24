import net from "node:net";
import { EventEmitter } from "node:events";
import { afterEach, describe, expect, it, vi } from "vitest";
import { probePort } from "./probe_port";

async function freePort(): Promise<number> {
  const server = net.createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as net.AddressInfo;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return port;
}

describe("probePort", () => {
  afterEach(() => vi.restoreAllMocks());

  it("calls a closed port free, including when failing closed", async () => {
    const port = await freePort();
    // Fail-closed waits out Windows' slow refusal of a closed loopback port
    // instead of reading it as an unanswered listener.
    expect(await probePort(port, { failClosed: true })).toBe(port);
    expect(await probePort(port)).toBe(port);
  }, 15_000);

  it("calls a port with a listener taken", async () => {
    const server = net.createServer();
    await new Promise<void>((resolve) =>
      server.listen(0, "127.0.0.1", resolve),
    );
    const { port } = server.address() as net.AddressInfo;
    try {
      expect(await probePort(port, { failClosed: true })).toBeNull();
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("calls a port taken when only connecting sees its listener", async () => {
    const server = net.createServer();
    await new Promise<void>((resolve) =>
      server.listen(0, "127.0.0.1", resolve),
    );
    const { port } = server.address() as net.AddressInfo;
    // Node binds with SO_REUSEADDR, so on macOS and Windows a loopback bind
    // succeeds next to a wildcard listener (Vite's `host: "::"`), while
    // Linux refuses it. Every bind succeeds here, so the verdict on any
    // platform rests on the connection probe alone.
    vi.spyOn(net, "createServer").mockImplementation(() => {
      const probe = Object.assign(new EventEmitter(), {
        unref: () => probe,
        listen: (_port: number, _host: string, onListening: () => void) => {
          setImmediate(onListening);
          return probe;
        },
        address: () => ({ address: "127.0.0.1", family: "IPv4", port }),
        close: (onClosed?: (error?: Error) => void) => {
          onClosed?.();
          return probe;
        },
      });
      return probe as unknown as net.Server;
    });
    try {
      expect(await probePort(port)).toBeNull();
      expect(await probePort(port, { failClosed: true })).toBeNull();
    } finally {
      vi.restoreAllMocks();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("does not treat a socket permission error as proof of a stopped server", async () => {
    const port = await freePort();
    vi.spyOn(net, "connect").mockImplementation(() => {
      const socket = new net.Socket();
      setImmediate(() =>
        socket.emit("error", Object.assign(new Error(), { code: "EACCES" })),
      );
      return socket;
    });
    expect(await probePort(port, { failClosed: true })).toBeNull();
    expect(await probePort(port)).toBe(port);
  });

  it("calls an unanswered connection taken only when failing closed", async () => {
    const port = await freePort();
    // A listener whose accept queue is full never answers the connection.
    vi.spyOn(net, "connect").mockImplementation(() => {
      const socket = Object.assign(new EventEmitter(), {
        unref: () => socket,
        destroy: () => socket,
        setTimeout: (_ms: number, onTimeout: () => void) => {
          setImmediate(onTimeout);
          return socket;
        },
      });
      return socket as unknown as net.Socket;
    });
    expect(await probePort(port)).toBe(port);
    expect(await probePort(port, { failClosed: true })).toBeNull();
  });
});
