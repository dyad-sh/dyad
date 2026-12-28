import {
  OperationStatus,
  type Api,
  type Operation,
} from "@neondatabase/api-client";

import { DyadError, DyadErrorKind } from "@/errors/dyad_error";
import { abortable, abortableDelay } from "./abortable";
import { retryOnLocked } from "./retryOnLocked";

/** How long to wait for Neon to finish operations. Tests shorten it. */
export const operationWait = { pollIntervalMs: 500, timeoutMs: 60_000 };

/**
 * Waits until the operations a Neon API request started have finished. Neon
 * answers a request such as a branch restore once it is accepted; until its
 * operations finish, the branch can still serve its old data or refuse
 * connections while its compute restarts.
 *
 * Throws when an operation fails or is cancelled, or when they take too long.
 */
export async function waitForNeonOperations({
  neonClient,
  projectId,
  operations,
}: {
  neonClient: Api<unknown>;
  projectId: string;
  operations: Operation[];
}): Promise<void> {
  const { timeoutMs } = operationWait;
  const deadline = new AbortController();
  const timer = setTimeout(
    () =>
      deadline.abort(
        new DyadError(
          `Neon did not finish updating the database within ${timeoutMs / 1000} seconds. Please try again.`,
          DyadErrorKind.External,
        ),
      ),
    timeoutMs,
  );
  try {
    // The signal cancels delays, retries, and requests. `abortable` also stops
    // waiting for work that ignores it, such as the client's token refresh.
    await abortable(
      pollUntilFinished({
        neonClient,
        projectId,
        operations,
        signal: deadline.signal,
      }),
      deadline.signal,
    );
  } finally {
    clearTimeout(timer);
  }
}

async function pollUntilFinished({
  neonClient,
  projectId,
  operations,
  signal,
}: {
  neonClient: Api<unknown>;
  projectId: string;
  operations: Operation[];
  signal: AbortSignal;
}): Promise<void> {
  for (let operation of operations) {
    while (!isFinished(operation)) {
      await abortableDelay(operationWait.pollIntervalMs, signal);
      const { id } = operation;
      const { data } = await retryOnLocked(
        () => neonClient.getProjectOperation(projectId, id, { signal }),
        `Get operation ${id}`,
        { signal },
      );
      operation = data.operation;
    }
  }
}

/** Whether the operation is done. Throws if it ended without succeeding. */
function isFinished({ action, status, error }: Operation): boolean {
  switch (status) {
    case OperationStatus.Finished:
    case OperationStatus.Skipped:
      return true;
    case OperationStatus.Failed:
    case OperationStatus.Error:
    case OperationStatus.Cancelled:
      throw new DyadError(
        `Neon operation ${action} ended with status "${status}"${error ? `: ${error}` : ""}`,
        DyadErrorKind.External,
      );
    default:
      return false;
  }
}
