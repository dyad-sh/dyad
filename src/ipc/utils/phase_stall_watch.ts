const FIRST_WARNING_MS = 30_000;
const MAX_WARNING_INTERVAL_MS = 10 * 60_000;

export interface PhaseStallWatch {
  /** Record the step the operation is in now. */
  setPhase(phase: string): void;
  currentPhase(): string;
  /** Stop watching and summarize how long each phase took. */
  stop(options?: { includeTotals?: boolean }): string;
}

/**
 * Warn when a multi-step operation stays in one step for a long time, naming
 * that step. An operation that never settles otherwise leaves nothing in the
 * log. Warnings back off (30s, 1m, 2m, ... capped at 10m) so one left stuck for
 * days does not flood the log. Only step names and durations are logged, so
 * callers must not put paths or user content in `label` or phase names.
 */
export function startPhaseStallWatch({
  label,
  initialPhase,
  warn,
  info,
  firstWarningMs = FIRST_WARNING_MS,
}: {
  label: string;
  initialPhase: string;
  warn: (message: string) => void;
  info?: (message: string) => void;
  firstWarningMs?: number;
}): PhaseStallWatch {
  const startedAt = Date.now();
  const durations: [string, number][] = [];
  let phase = initialPhase;
  let phaseStartedAt = startedAt;
  let delay = firstWarningMs;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const seconds = (since: number) => Math.round((Date.now() - since) / 1000);
  const endPhase = () => {
    durations.push([phase, Date.now() - phaseStartedAt]);
    info?.(
      `${label} finished phase "${phase}" after ${Date.now() - phaseStartedAt} ms`,
    );
  };

  const schedule = () => {
    timer = setTimeout(() => {
      warn(
        `${label} still running after ${seconds(startedAt)}s; in "${phase}" for ${seconds(phaseStartedAt)}s`,
      );
      delay = Math.min(delay * 2, MAX_WARNING_INTERVAL_MS);
      schedule();
    }, delay);
    timer.unref?.();
  };
  schedule();
  info?.(`${label} started phase "${phase}"`);

  return {
    setPhase(next) {
      if (timer === undefined) return;
      endPhase();
      phase = next;
      phaseStartedAt = Date.now();
      info?.(`${label} started phase "${phase}"`);
    },
    currentPhase: () => phase,
    stop({ includeTotals = false } = {}) {
      if (timer !== undefined) {
        clearTimeout(timer);
        timer = undefined;
        endPhase();
      }
      const phases = durations
        .map(([name, ms]) => `${name}: ${ms} ms`)
        .join("; ");
      if (!includeTotals) return phases;
      const total = durations.reduce((sum, [, ms]) => sum + ms, 0);
      const [slowest] = durations.reduce((a, b) => (a[1] >= b[1] ? a : b));
      return `total: ${total} ms; slowest: ${slowest}; ${phases}`;
    },
  };
}
