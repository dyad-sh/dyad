import log from "electron-log";
import type { WorkspaceValidationCheck } from "@/db/schema";
import { startPhaseStallWatch } from "@/ipc/utils/phase_stall_watch";
import type { IsolatedPackageManager } from "./isolated_package_install";

const logger = log.scope("workspace_validation");

type ValidationPhase =
  | "resource wait"
  | "snapshot"
  | "install"
  | "type-check"
  | "baseline snapshot"
  | "baseline install"
  | "baseline type-check"
  | "baseline cleanup"
  | "build"
  | "test"
  | "cleanup";

/** One watch spans the queue's cache lookup through disposable checkout removal.
 * Only log fixed labels and outcomes. Check summaries and output can contain
 * source, paths and environment values. */
export function startWorkspaceValidationTiming(workspaceId: number) {
  const label = `Workspace ${workspaceId} validation`;
  const watch = startPhaseStallWatch({
    label,
    initialPhase: "cache lookup",
    info: (message) => logger.info(message),
    warn: (message) => logger.warn(message),
  });
  const timeouts: string[] = [];
  let cache = "unknown";
  let checks = "";
  let manager: IsolatedPackageManager | undefined;
  return {
    setPhase(phase: ValidationPhase, packageManager?: IsolatedPackageManager) {
      if (phase === "resource wait") cache = "miss";
      if (phase === "install") manager = packageManager;
      watch.setPhase(phase);
    },
    timedOut() {
      timeouts.push(watch.currentPhase());
    },
    recordChecks(results: WorkspaceValidationCheck[], cached = false) {
      if (cached) cache = "hit";
      checks = results
        .map(({ name, outcome }) => `${name}=${outcome}`)
        .join(" ");
    },
    stop(outcome: "passed" | "failed" | "cancelled" | "error") {
      const durations = watch.stop({ includeTotals: true });
      logger.info(
        [
          label,
          `outcome=${outcome}`,
          `platform=${process.platform}`,
          `cache=${cache}`,
          manager && `packageManager=${manager}`,
          checks,
          timeouts.length > 0 && `timedOut=${timeouts.join(",")}`,
          `(${durations})`,
        ]
          .filter(Boolean)
          .join(" "),
      );
    },
  };
}

export type WorkspaceValidationTiming = ReturnType<
  typeof startWorkspaceValidationTiming
>;
