import type { Api, Operation } from "@neondatabase/api-client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { DyadErrorKind } from "@/errors/dyad_error";
import { operationWait, waitForNeonOperations } from "./neon_operations";

const operation = (id: string, status: string, error?: string) =>
  ({ id, status, error, action: "start_compute" }) as Operation;

/** A client whose operations report the given statuses, one per read. */
function clientReporting(statuses: Record<string, string[]>) {
  const getProjectOperation = vi.fn(async (_projectId: string, id: string) => {
    const remaining = statuses[id];
    const status = remaining.length > 1 ? remaining.shift()! : remaining[0];
    return { data: { operation: operation(id, status) } };
  });
  return {
    neonClient: { getProjectOperation } as unknown as Api<unknown>,
    getProjectOperation,
  };
}

describe("waitForNeonOperations", () => {
  const original = { ...operationWait };

  beforeEach(() => {
    operationWait.pollIntervalMs = 1;
  });

  afterEach(() => {
    Object.assign(operationWait, original);
  });

  it("polls each unfinished operation until it finishes", async () => {
    const { neonClient, getProjectOperation } = clientReporting({
      restore: ["running", "finished"],
      compute: ["scheduling", "running", "skipped"],
    });

    await waitForNeonOperations({
      neonClient,
      projectId: "project",
      operations: [
        operation("restore", "running"),
        operation("done", "finished"),
        operation("compute", "scheduling"),
      ],
    });

    expect(getProjectOperation.mock.calls.map(([, id]) => id)).toEqual([
      "restore",
      "restore",
      "compute",
      "compute",
      "compute",
    ]);
  });

  it.each(["failed", "error", "cancelled"])(
    "rejects when an operation ends as %s",
    async (status) => {
      const { neonClient } = clientReporting({ restore: [status] });

      await expect(
        waitForNeonOperations({
          neonClient,
          projectId: "project",
          operations: [operation("restore", "running")],
        }),
      ).rejects.toMatchObject({
        kind: DyadErrorKind.External,
        message: `Neon operation start_compute ended with status "${status}"`,
      });
    },
  );

  it("gives up on an operation that never finishes", async () => {
    operationWait.timeoutMs = 20;
    const { neonClient } = clientReporting({ restore: ["running"] });

    await expect(
      waitForNeonOperations({
        neonClient,
        projectId: "project",
        operations: [operation("restore", "running")],
      }),
    ).rejects.toThrow(/did not finish updating the database/);
  });

  // Without the deadline, `retryOnLocked` alone backs off for about a minute.
  it("gives up at the deadline while retrying a locked lookup", async () => {
    operationWait.timeoutMs = 20;
    const getProjectOperation = vi.fn(async () => {
      throw Object.assign(new Error("locked"), { response: { status: 423 } });
    });

    await expect(
      waitForNeonOperations({
        neonClient: { getProjectOperation } as unknown as Api<unknown>,
        projectId: "project",
        operations: [operation("restore", "running")],
      }),
    ).rejects.toThrow(/did not finish updating the database/);
    expect(getProjectOperation).toHaveBeenCalledTimes(1);
  });

  it("gives up at the deadline on a lookup that never answers, and cancels it", async () => {
    operationWait.timeoutMs = 20;
    let signal: AbortSignal | undefined;
    const getProjectOperation = (
      _projectId: string,
      _id: string,
      params?: { signal?: AbortSignal },
    ) => {
      signal = params?.signal;
      return new Promise(() => {});
    };

    await expect(
      waitForNeonOperations({
        neonClient: { getProjectOperation } as unknown as Api<unknown>,
        projectId: "project",
        operations: [operation("restore", "running")],
      }),
    ).rejects.toThrow(/did not finish updating the database/);
    expect(signal?.aborted).toBe(true);
  });
});
