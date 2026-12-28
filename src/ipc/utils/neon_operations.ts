import {
  OperationStatus,
  type Api,
  type Operation,
} from "@neondatabase/api-client";

import { DyadError, DyadErrorKind } from "@/errors/dyad_error";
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
  const deadline = Date.now() + operationWait.timeoutMs;
  for (let operation of operations) {
    while (!isFinished(operation)) {
      if (Date.now() >= deadline) {
        throw new DyadError(
          `Neon did not finish updating the database within ${operationWait.timeoutMs / 1000} seconds. Please try again.`,
          DyadErrorKind.External,
        );
      }
      await new Promise((resolve) =>
        setTimeout(resolve, operationWait.pollIntervalMs),
      );
      const { id } = operation;
      const { data } = await retryOnLocked(
        () => neonClient.getProjectOperation(projectId, id),
        `Get operation ${id}`,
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
