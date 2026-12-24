import type { SessionDebugBundle } from "@/ipc/types";

/**
 * The session bundle with the parts the reporter unticked taken out, so
 * they never leave the machine. Removed rather than emptied, except
 * memoryDiagnostics.topProcesses, which the schema requires and which
 * instead says why it was not captured.
 */
export function applySessionBundleChoices(
  bundle: SessionDebugBundle,
  choices: { includeCrashDumps: boolean; includeOtherPrograms: boolean },
): SessionDebugBundle {
  const { crashDumps, otherPrograms, ...rest } = bundle;
  return {
    ...rest,
    ...(choices.includeCrashDumps && crashDumps && { crashDumps }),
    ...(choices.includeOtherPrograms && otherPrograms && { otherPrograms }),
    ...(!choices.includeOtherPrograms &&
      rest.memoryDiagnostics && {
        memoryDiagnostics: {
          ...rest.memoryDiagnostics,
          topProcesses: {
            captured: false,
            reason: "left out by the reporter",
          },
        },
      }),
  };
}
