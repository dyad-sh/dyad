import { hasDyadProKey, type UserSettings } from "@/lib/schemas";
import { getSharedSettingsDiagnostics } from "@/lib/settingsDiagnostics";
import {
  DEFAULT_MAX_TOOL_CALL_STEPS,
  MAX_CHAT_TURNS_IN_CONTEXT,
} from "@/constants/settings_constants";
import {
  DEFAULT_AUTO_FETCH_SUPABASE_EDGE_FUNCTION_LOGS,
  DEFAULT_ENABLE_SUGGESTED_PROMPTS,
  DEFAULT_ENABLE_TESTING_FOR_NEW_APPS,
  DEFAULT_MAX_CONCURRENT_TEST_RUNS,
} from "@/shared/settings_defaults";
import { localTemplatesData } from "@/shared/templates";
import { themesData } from "@/shared/themes";
import { POSTHOG_CHUNK_IDS_PROPERTY } from "@/shared/posthog_chunk_ids";
import {
  appSizeEventFields,
  type AppSizeTelemetry,
} from "@/shared/app_size_telemetry";
import {
  pagefileEventFields,
  type PagefileSettings,
} from "@/shared/pagefile_telemetry";

type TelemetryProperties = Record<string, unknown> | undefined;

const POSTHOG_ERROR_DEDUPE_STORAGE_KEY = "dyadPostHogErrorDedupe:v1";
const FREE_ERROR_DEDUPE_WINDOW_MS = 24 * 60 * 60 * 1000;
const PRO_ERROR_DEDUPE_WINDOW_MS = 10 * 60 * 1000;
const MAX_ERROR_DEDUPE_ENTRIES = 500;
const MAX_STORED_ENTRIES_TO_PARSE = MAX_ERROR_DEDUPE_ENTRIES * 2;
const ERROR_DEDUPE_STORAGE_SYNC_INTERVAL_MS = 5_000;
const ERROR_DEDUPE_BOUNDARY_WRITE_INTERVAL_MS = 250;
const MAX_SUPPRESSION_SOURCES_PER_FINGERPRINT = 20;
const POSTHOG_CRASH_EVENT_NAMES = new Set(["code_explorer:host_crash"]);
const ERROR_FINGERPRINT_CONTEXT_KEYS = [
  "ipc_channel",
  "phase",
  "executionThread",
  "reason",
  "failure_category",
  "provider",
  "source",
] as const;
// Failure events without "error" in their name, and the fields that tell one
// failure apart from another. Their names are too generic for the shared list.
const FAILURE_EVENT_FINGERPRINT_KEYS: Record<string, readonly string[]> = {
  "fs:operation-failed": [
    "flow",
    "code",
    "syscall",
    "location",
    "in_onedrive",
    "file_category",
    "tool",
  ],
};

function failureEventFingerprintKeys(
  eventName: string | undefined,
): readonly string[] | undefined {
  return eventName !== undefined &&
    Object.hasOwn(FAILURE_EVENT_FINGERPRINT_KEYS, eventName)
    ? FAILURE_EVENT_FINGERPRINT_KEYS[eventName]
    : undefined;
}

type TelemetryStorage = Pick<Storage, "getItem" | "setItem">;
type TelemetryStorageOwner = { readonly localStorage: TelemetryStorage };

type ErrorDedupeRecord = {
  lastSentAt: number;
  lastSeenAt: number;
  suppressionBySource: Record<string, { count: number; lastSeenAt: number }>;
};

type ErrorDedupeState = Record<string, ErrorDedupeRecord>;
type PendingSuppressionDelta = {
  count: number;
  epochLastSentAt: number;
  lastSeenAt: number;
};

export type InitialLoadTelemetryInput = {
  settings: UserSettings;
  codexSubscriptionEnabled: boolean | null;
  appVersion: string;
  platform: string | null;
  osVersion?: string | null;
  isFirstSession: boolean;
  previousSessionAppSize?: AppSizeTelemetry | null;
  pagefile?: PagefileSettings | null;
};

export function getSettingsPersonTelemetryProperties(settings: UserSettings) {
  return {
    isPro: hasDyadProKey(settings),
    enableAppBlueprint: settings.enableAppBlueprint ?? true,
    enableTestingForNewApps:
      settings.enableTestingForNewApps ?? DEFAULT_ENABLE_TESTING_FOR_NEW_APPS,
    ...getSharedSettingsDiagnostics(settings),
    // Features that stay off until a user turns them on.
    enableShellTool: settings.enableShellTool ?? false,
    enableOwnServerDeployment: settings.enableOwnServerDeployment ?? false,
    enableSupabaseSelfHosted: settings.enableSupabaseSelfHosted ?? false,
    enableGitlabPublishing: settings.enableGitlabPublishing ?? false,
    enableTestRunInPreview: settings.enableTestRunInPreview ?? false,
    enableParallelTestRuns: settings.enableParallelTestRuns ?? false,
    enableAppPreviewDomains: settings.enableAppPreviewDomains ?? false,
    autoApproveChanges: settings.autoApproveChanges ?? false,
    enableSupabaseWriteSqlMigration:
      settings.enableSupabaseWriteSqlMigration ?? false,
    enableCloudSandbox: settings.experiments?.enableCloudSandbox ?? false,
    enableSuggestedPrompts:
      settings.enableSuggestedPrompts ?? DEFAULT_ENABLE_SUGGESTED_PROMPTS,
    autoFetchSupabaseEdgeFunctionLogs:
      settings.autoFetchSupabaseEdgeFunctionLogs ??
      DEFAULT_AUTO_FETCH_SUPABASE_EDGE_FUNCTION_LOGS,
    blockUnsafeNpmPackages: settings.blockUnsafeNpmPackages ?? true,
    maxToolCallSteps: settings.maxToolCallSteps ?? DEFAULT_MAX_TOOL_CALL_STEPS,
    maxConcurrentTestRuns:
      settings.maxConcurrentTestRuns ?? DEFAULT_MAX_CONCURRENT_TEST_RUNS,
    maxChatTurnsInContext:
      settings.maxChatTurnsInContext || MAX_CHAT_TURNS_IN_CONTEXT,
    // Null when unset, because no single value describes the unset behavior.
    enableProWebSearch: settings.enableProWebSearch ?? null,
    proSmartContextOption: settings.proSmartContextOption ?? null,
    proLazyEditsMode: settings.proLazyEditsMode ?? null,
    selectedChatMode: settings.selectedChatMode ?? null,
    enableAutoUpdate: settings.enableAutoUpdate,
    selectedTemplateId: getTemplateTelemetryId(settings.selectedTemplateId),
    selectedThemeId: getThemeTelemetryId(settings.selectedThemeId),
    agentToolsAlwaysCount: countAgentToolConsents(settings, "always"),
    agentToolsNeverCount: countAgentToolConsents(settings, "never"),
  };
}

// Community template IDs are "org/repo" and custom themes are user-created, so
// only IDs that ship with Dyad are reported as themselves.
function getTemplateTelemetryId(templateId: string): string {
  return localTemplatesData.some((template) => template.id === templateId)
    ? templateId
    : "community";
}

function getThemeTelemetryId(themeId: string | undefined): string | null {
  if (!themeId) {
    return null;
  }
  return themesData.some((theme) => theme.id === themeId) ? themeId : "custom";
}

function countAgentToolConsents(
  settings: UserSettings,
  consent: "always" | "never",
): number {
  return Object.values(settings.agentToolConsents ?? {}).filter(
    (value) => value === consent,
  ).length;
}

export function getInitialLoadTelemetryProperties({
  settings,
  codexSubscriptionEnabled,
  appVersion,
  platform,
  osVersion,
  isFirstSession,
  previousSessionAppSize,
  pagefile,
}: InitialLoadTelemetryInput) {
  return {
    ...getSettingsPersonTelemetryProperties(settings),
    codexSubscriptionEnabled,
    claudeSubscriptionEnabled: settings.enableClaudeCodeSubscription ?? false,
    appVersion,
    platform,
    osVersion: osVersion ?? null,
    releaseChannel: settings.releaseChannel,
    isFirstSession,
    modelProvider: settings.selectedModel.provider,
    defaultChatMode: settings.defaultChatMode ?? null,
    runtimeMode2: settings.runtimeMode2 ?? "host",
    // Fires on every launch, so this is the denominator for
    // app:crash_detected's size fields. Both bypass non-Pro sampling already.
    ...appSizeEventFields(previousSessionAppSize),
    // Windows pagefile mode, every launch, so crash rates can be compared by
    // it. The crash event carries the same fields from its heartbeat.
    ...pagefileEventFields(pagefile),
  };
}

/** PostHog event shape used by renderer `before_send` sampling. */
export type PostHogTelemetryEvent = {
  event?: string;
  properties?: TelemetryProperties;
};

/**
 * Best-effort, cross-window deduplication for PostHog error telemetry.
 *
 * Only hashes and counters are persisted. Raw exception messages, stack frames,
 * and custom error properties are used transiently to build the fingerprint.
 */
export class PostHogErrorDeduper {
  private memoryState: ErrorDedupeState = {};
  private storageAvailable: boolean;
  private hasUnpersistedChanges = false;
  private pendingSuppressionDeltas: Record<string, PendingSuppressionDelta> =
    {};
  private pendingStorageWrite: ReturnType<typeof setTimeout> | undefined;
  private lastStorageReadAt = Number.NEGATIVE_INFINITY;
  private lastStorageWriteAt = Number.NEGATIVE_INFINITY;

  constructor(
    private readonly storage?: TelemetryStorage,
    private readonly sourceId = createErrorDedupeSourceId(),
  ) {
    this.storageAvailable = Boolean(storage);
  }

  process<T extends PostHogTelemetryEvent | null | undefined>(
    event: T,
    isPro: boolean,
    now = Date.now(),
  ): T | null {
    if (!event) {
      return null;
    }
    const fingerprint = getErrorTelemetryFingerprint(event);
    if (!fingerprint) {
      return event;
    }

    const fingerprintHash = hashTelemetryFingerprint(fingerprint);
    let state = this.readState(now);
    let existing = state[fingerprintHash];
    const dedupeWindow = isPro
      ? PRO_ERROR_DEDUPE_WINDOW_MS
      : FREE_ERROR_DEDUPE_WINDOW_MS;

    if (
      !existing ||
      now < existing.lastSentAt ||
      now - existing.lastSentAt >= dedupeWindow
    ) {
      state = this.readState(now, true);
      existing = state[fingerprintHash];
    }

    if (
      existing &&
      now >= existing.lastSentAt &&
      now - existing.lastSentAt < dedupeWindow
    ) {
      state[fingerprintHash] = {
        ...existing,
        lastSeenAt: now,
        suppressionBySource: boundSuppressionSources({
          ...existing.suppressionBySource,
          [this.sourceId]: {
            count: Math.min(
              Number.MAX_SAFE_INTEGER,
              (existing.suppressionBySource[this.sourceId]?.count ?? 0) + 1,
            ),
            lastSeenAt: now,
          },
        }),
      };
      this.memoryState = state;
      this.hasUnpersistedChanges = true;
      const pendingDelta = this.pendingSuppressionDeltas[fingerprintHash];
      this.pendingSuppressionDeltas[fingerprintHash] = {
        count:
          pendingDelta?.epochLastSentAt === existing.lastSentAt
            ? Math.min(Number.MAX_SAFE_INTEGER, pendingDelta.count + 1)
            : 1,
        epochLastSentAt: existing.lastSentAt,
        lastSeenAt: now,
      };
      const remainingDedupeWindow = dedupeWindow - (now - existing.lastSentAt);
      this.persistState(
        now,
        remainingDedupeWindow <= ERROR_DEDUPE_STORAGE_SYNC_INTERVAL_MS &&
          now - this.lastStorageWriteAt >=
            ERROR_DEDUPE_BOUNDARY_WRITE_INTERVAL_MS,
      );
      return null;
    }

    // This renderer is about to report the prior epoch's aggregate itself, so
    // its pending delta must not be carried into the new epoch as well.
    delete this.pendingSuppressionDeltas[fingerprintHash];
    state[fingerprintHash] = {
      lastSentAt: now,
      lastSeenAt: now,
      suppressionBySource: {},
    };
    this.memoryState = boundErrorDedupeState(state);
    this.hasUnpersistedChanges = true;
    this.persistState(now, true);

    const suppressedCount = existing
      ? totalSuppressedCount(existing.suppressionBySource)
      : 0;
    if (!suppressedCount) {
      return event;
    }

    return {
      ...event,
      properties: {
        ...event.properties,
        dyad_error_suppressed_count: suppressedCount,
        dyad_error_suppression_duration_ms: Math.max(
          0,
          now - existing.lastSentAt,
        ),
      },
    } as T;
  }

  /** Persist throttled counters before the renderer is discarded. */
  flush(now = Date.now()): void {
    this.clearPendingStorageWrite();
    if (this.hasUnpersistedChanges) {
      this.persistState(now, true);
    }
  }

  private readState(now: number, force = false): ErrorDedupeState {
    if (
      this.storage &&
      this.storageAvailable &&
      (force ||
        (this.lastStorageReadAt !== now &&
          now - this.lastStorageReadAt >=
            ERROR_DEDUPE_STORAGE_SYNC_INTERVAL_MS))
    ) {
      try {
        const raw = this.storage.getItem(POSTHOG_ERROR_DEDUPE_STORAGE_KEY);
        if (raw) {
          this.memoryState = mergeErrorDedupeStates(
            this.memoryState,
            parseErrorDedupeState(raw),
            now,
          );
        }
        this.lastStorageReadAt = now;
      } catch {
        // Continue deduplicating in memory when persistence is unavailable.
        this.storageAvailable = false;
      }
    }
    return this.memoryState;
  }

  private persistState(now: number, force: boolean): void {
    if (
      this.storage &&
      this.storageAvailable &&
      (force ||
        now - this.lastStorageWriteAt >= ERROR_DEDUPE_STORAGE_SYNC_INTERVAL_MS)
    ) {
      try {
        if (force) {
          const raw = this.storage.getItem(POSTHOG_ERROR_DEDUPE_STORAGE_KEY);
          if (raw) {
            this.memoryState = mergeErrorDedupeStates(
              this.memoryState,
              parseErrorDedupeState(raw),
              now,
            );
          }
          this.lastStorageReadAt = now;
          this.carryPendingSuppressionDeltasAcrossEpochs();
        }
        this.storage.setItem(
          POSTHOG_ERROR_DEDUPE_STORAGE_KEY,
          JSON.stringify(this.memoryState),
        );
        this.lastStorageWriteAt = now;
        this.lastStorageReadAt = now;
        this.hasUnpersistedChanges = false;
        this.pendingSuppressionDeltas = {};
        this.clearPendingStorageWrite();
      } catch {
        // Continue deduplicating in memory when persistence is unavailable.
        this.storageAvailable = false;
        this.clearPendingStorageWrite();
      }
    } else if (!force && this.hasUnpersistedChanges) {
      this.schedulePendingStorageWrite(now);
    }
  }

  private schedulePendingStorageWrite(now: number): void {
    if (this.pendingStorageWrite || !this.storageAvailable) {
      return;
    }
    const delay = Math.max(
      0,
      ERROR_DEDUPE_STORAGE_SYNC_INTERVAL_MS - (now - this.lastStorageWriteAt),
    );
    this.pendingStorageWrite = setTimeout(() => {
      this.pendingStorageWrite = undefined;
      this.flush();
    }, delay);
  }

  private carryPendingSuppressionDeltasAcrossEpochs(): void {
    for (const [fingerprintHash, pending] of Object.entries(
      this.pendingSuppressionDeltas,
    )) {
      const current = this.memoryState[fingerprintHash];
      if (!current || current.lastSentAt <= pending.epochLastSentAt) {
        continue;
      }
      const existingContribution = current.suppressionBySource[this.sourceId];
      this.memoryState[fingerprintHash] = {
        ...current,
        lastSeenAt: Math.max(current.lastSeenAt, pending.lastSeenAt),
        suppressionBySource: boundSuppressionSources({
          ...current.suppressionBySource,
          [this.sourceId]: {
            count: Math.min(
              Number.MAX_SAFE_INTEGER,
              (existingContribution?.count ?? 0) + pending.count,
            ),
            lastSeenAt: Math.max(current.lastSentAt, pending.lastSeenAt),
          },
        }),
      };
    }
  }

  private clearPendingStorageWrite(): void {
    if (this.pendingStorageWrite) {
      clearTimeout(this.pendingStorageWrite);
      this.pendingStorageWrite = undefined;
    }
  }
}

function boundErrorDedupeState(
  state: ErrorDedupeState,
  now = Number.POSITIVE_INFINITY,
): ErrorDedupeState {
  return Object.fromEntries(
    Object.entries(state)
      .filter(([, record]) => record.lastSentAt <= now)
      .sort(([, left], [, right]) => right.lastSeenAt - left.lastSeenAt)
      .slice(0, MAX_ERROR_DEDUPE_ENTRIES),
  );
}

function mergeErrorDedupeStates(
  memory: ErrorDedupeState,
  persisted: ErrorDedupeState,
  now = Number.POSITIVE_INFINITY,
): ErrorDedupeState {
  const merged = { ...boundErrorDedupeState(persisted, now) };
  for (const [fingerprintHash, memoryRecord] of Object.entries(
    boundErrorDedupeState(memory, now),
  )) {
    const persistedRecord = merged[fingerprintHash];
    if (!persistedRecord) {
      merged[fingerprintHash] = memoryRecord;
    } else if (memoryRecord.lastSentAt > persistedRecord.lastSentAt) {
      merged[fingerprintHash] = memoryRecord;
    } else if (memoryRecord.lastSentAt === persistedRecord.lastSentAt) {
      merged[fingerprintHash] = {
        lastSentAt: memoryRecord.lastSentAt,
        lastSeenAt: Math.max(
          memoryRecord.lastSeenAt,
          persistedRecord.lastSeenAt,
        ),
        suppressionBySource: mergeSuppressionSources(
          memoryRecord.suppressionBySource,
          persistedRecord.suppressionBySource,
        ),
      };
    }
  }
  return boundErrorDedupeState(merged, now);
}

function mergeSuppressionSources(
  left: ErrorDedupeRecord["suppressionBySource"],
  right: ErrorDedupeRecord["suppressionBySource"],
): ErrorDedupeRecord["suppressionBySource"] {
  const merged = { ...right };
  for (const [sourceId, contribution] of Object.entries(left)) {
    const existing = merged[sourceId];
    if (
      !existing ||
      contribution.count > existing.count ||
      (contribution.count === existing.count &&
        contribution.lastSeenAt > existing.lastSeenAt)
    ) {
      merged[sourceId] = contribution;
    }
  }
  return boundSuppressionSources(merged);
}

function boundSuppressionSources(
  sources: ErrorDedupeRecord["suppressionBySource"],
): ErrorDedupeRecord["suppressionBySource"] {
  return Object.fromEntries(
    Object.entries(sources)
      .sort(([, left], [, right]) => right.lastSeenAt - left.lastSeenAt)
      .slice(0, MAX_SUPPRESSION_SOURCES_PER_FINGERPRINT),
  );
}

function totalSuppressedCount(
  sources: ErrorDedupeRecord["suppressionBySource"],
): number {
  return Object.values(sources).reduce(
    (total, contribution) =>
      Math.min(Number.MAX_SAFE_INTEGER, total + contribution.count),
    0,
  );
}

function createErrorDedupeSourceId(): string {
  try {
    // Keep per-window contributions mergeable without storing full UUIDs for
    // every renderer that observed a fingerprint.
    return hashTelemetryFingerprint(globalThis.crypto.randomUUID());
  } catch {
    return hashTelemetryFingerprint(`${Date.now()}|${Math.random()}`);
  }
}

export function getPostHogTelemetryStorage(
  owner: TelemetryStorageOwner,
): TelemetryStorage | undefined {
  try {
    return owner.localStorage;
  } catch {
    return undefined;
  }
}

function parseErrorDedupeState(raw: string): ErrorDedupeState {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!isRecord(parsed)) {
      return {};
    }

    const validEntries: Array<[string, ErrorDedupeRecord]> = [];
    for (const [fingerprintHash, record] of Object.entries(parsed).slice(
      0,
      MAX_STORED_ENTRIES_TO_PARSE,
    )) {
      if (
        !/^[0-9a-f]{16}$/.test(fingerprintHash) ||
        !isRecord(record) ||
        typeof record.lastSentAt !== "number" ||
        !Number.isFinite(record.lastSentAt) ||
        (record.lastSeenAt !== undefined &&
          (typeof record.lastSeenAt !== "number" ||
            !Number.isFinite(record.lastSeenAt))) ||
        (record.suppressionBySource !== undefined &&
          !isRecord(record.suppressionBySource))
      ) {
        continue;
      }
      const suppressionBySource = parseSuppressionSources(
        record.suppressionBySource,
      );
      validEntries.push([
        fingerprintHash,
        {
          lastSentAt: record.lastSentAt,
          lastSeenAt:
            typeof record.lastSeenAt === "number"
              ? record.lastSeenAt
              : record.lastSentAt,
          suppressionBySource: boundSuppressionSources(suppressionBySource),
        },
      ]);
    }
    return Object.fromEntries(validEntries);
  } catch {
    return {};
  }
}

function parseSuppressionSources(
  value: unknown,
): ErrorDedupeRecord["suppressionBySource"] {
  if (!isRecord(value)) {
    return {};
  }
  const sources: ErrorDedupeRecord["suppressionBySource"] = {};
  for (const [sourceId, contribution] of Object.entries(value).slice(
    0,
    MAX_SUPPRESSION_SOURCES_PER_FINGERPRINT * 2,
  )) {
    if (
      !/^[\w-]{1,100}$/.test(sourceId) ||
      !isRecord(contribution) ||
      typeof contribution.count !== "number" ||
      !Number.isSafeInteger(contribution.count) ||
      contribution.count < 0 ||
      typeof contribution.lastSeenAt !== "number" ||
      !Number.isFinite(contribution.lastSeenAt)
    ) {
      continue;
    }
    sources[sourceId] = {
      count: contribution.count,
      lastSeenAt: contribution.lastSeenAt,
    };
  }
  return sources;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function isPostHogErrorTelemetryEvent(
  event: PostHogTelemetryEvent | null | undefined,
): boolean {
  const eventName = event?.event;
  const properties = event?.properties;

  return (
    eventName === "$exception" ||
    eventName?.toLowerCase().includes("error") === true ||
    failureEventFingerprintKeys(eventName) !== undefined ||
    Array.isArray(properties?.$exception_list) ||
    typeof properties?.$exception_type === "string" ||
    typeof properties?.exception_name === "string" ||
    Boolean(properties?.error)
  );
}

export function isPostHogCrashTelemetryEvent(
  event: PostHogTelemetryEvent | null | undefined,
): boolean {
  const eventName = event?.event;
  return (
    eventName?.endsWith(":crash_detected") === true ||
    (eventName !== undefined && POSTHOG_CRASH_EVENT_NAMES.has(eventName))
  );
}

function getErrorTelemetryFingerprint(
  event: PostHogTelemetryEvent,
): string | null {
  if (
    !isPostHogErrorTelemetryEvent(event) ||
    isPostHogCrashTelemetryEvent(event)
  ) {
    return null;
  }

  const properties = event.properties;
  const exceptionList = Array.isArray(properties?.$exception_list)
    ? properties.$exception_list
    : [];
  const exceptionIdentity = exceptionList
    .map((exception) => normalizeException(exception))
    .filter(Boolean)
    .join("|caused-by|");

  const legacyIdentity = [
    normalizeTelemetryValue(properties?.$exception_type),
    normalizeTelemetryValue(properties?.$exception_message),
    normalizeTelemetryValue(properties?.exception_name),
    normalizeTelemetryValue(properties?.exception_message),
    normalizeTelemetryValue(properties?.exception_stack_trace),
  ]
    .filter(Boolean)
    .join("|");

  const customErrorIdentity = normalizeTelemetryValue(properties?.error);
  const contextKeys = [
    ...ERROR_FINGERPRINT_CONTEXT_KEYS,
    ...(failureEventFingerprintKeys(event.event) ?? []),
  ];
  const stableContextIdentity = contextKeys
    .map((key) => {
      const value = normalizeTelemetryValue(properties?.[key]);
      return value ? `${key}:${value}` : "";
    })
    .filter(Boolean)
    .join("|");
  return [
    event.event ?? "<unnamed-error-event>",
    exceptionIdentity || legacyIdentity || customErrorIdentity,
    stableContextIdentity,
  ].join("|");
}

function normalizeException(exception: unknown): string {
  if (!isRecord(exception)) {
    return normalizeTelemetryValue(exception);
  }

  const stacktrace = isRecord(exception.stacktrace)
    ? exception.stacktrace
    : undefined;
  const frames = Array.isArray(stacktrace?.frames) ? stacktrace.frames : [];
  const stableFrames = frames
    .slice(-5)
    .map((frame) => {
      if (!isRecord(frame)) {
        return normalizeTelemetryValue(frame);
      }
      return [
        normalizeStackFilename(frame.filename),
        normalizeTelemetryValue(frame.function),
        normalizeTelemetryValue(frame.module),
        normalizeStackCoordinate(frame.lineno),
        normalizeStackCoordinate(frame.colno),
      ]
        .filter(Boolean)
        .join(":");
    })
    .filter(Boolean)
    .join("|");

  return [
    normalizeTelemetryValue(exception.type),
    normalizeTelemetryValue(exception.value),
    stableFrames,
  ]
    .filter(Boolean)
    .join("|");
}

function normalizeStackCoordinate(value: unknown): string {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0
    ? String(value)
    : "";
}

function normalizeStackFilename(value: unknown): string {
  if (typeof value !== "string") {
    return normalizeTelemetryValue(value);
  }

  const normalized = value.replaceAll("\\", "/").split(/[?#]/, 1)[0];
  const sourceMarker = normalized.lastIndexOf("/src/");
  if (sourceMarker >= 0) {
    return normalized.slice(sourceMarker + 1);
  }
  return normalized.split("/").slice(-3).join("/");
}

function normalizeTelemetryValue(
  value: unknown,
  depth = 0,
  seen = new WeakSet<object>(),
): string {
  if (value === undefined || value === null) {
    return "";
  }
  if (typeof value === "string") {
    return normalizeVolatileText(value);
  }
  if (typeof value === "number") {
    return Number.isFinite(value) && Math.abs(value) < 100_000
      ? String(value)
      : "<number>";
  }
  if (typeof value === "boolean" || typeof value === "bigint") {
    return String(value);
  }
  if (typeof value !== "object" || depth >= 3 || seen.has(value)) {
    return `<${typeof value}>`;
  }

  seen.add(value);
  if (Array.isArray(value)) {
    return value
      .slice(0, 20)
      .map((item) => normalizeTelemetryValue(item, depth + 1, seen))
      .join(",");
  }

  return Object.entries(value)
    .sort(([left], [right]) => left.localeCompare(right))
    .slice(0, 20)
    .map(
      ([key, item]) =>
        `${key}:${normalizeTelemetryValue(item, depth + 1, seen)}`,
    )
    .join(",");
}

function normalizeVolatileText(value: string): string {
  return value
    .replace(
      /\b\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z\b/gi,
      "<timestamp>",
    )
    .replace(
      /\b[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\b/gi,
      "<uuid>",
    )
    .replace(/\b[0-9a-f]{16,}\b/gi, "<hex>")
    .replace(
      /\b((?:app|chat|project|message|user|workspace|session)(?:[\s_-]*id|\s+(?:not\s+found|missing))?\s*[:=#-]?\s*)\d{1,5}\b/gi,
      "$1<id>",
    )
    .replace(/\b\d{6,}\b/g, "<number>")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 2_000);
}

function hashTelemetryFingerprint(value: string): string {
  return `${hash32(value, 0x811c9dc5)}${hash32(value, 0x9e3779b9)}`;
}

function hash32(value: string, seed: number): string {
  let hash = seed >>> 0;
  for (let index = 0; index < value.length; index += 1) {
    hash ^= value.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16).padStart(8, "0");
}

/**
 * Non-Pro telemetry sends only ~10% of events. These events are always sent.
 * Keep `sandbox.script.*` here so script instrumentation is never sampled out.
 */
/** Node/Electron undici network failure with no actionable stack context. */
export function isGenericFetchFailedError(
  name: string | undefined,
  message: string | undefined,
): boolean {
  return name === "TypeError" && message === "fetch failed";
}

export function shouldFilterPostHogExceptionEvent(
  event: PostHogTelemetryEvent | null | undefined,
): boolean {
  const properties = event?.properties;
  if (!properties) {
    return false;
  }

  if (
    isGenericFetchFailedError(
      typeof properties.exception_name === "string"
        ? properties.exception_name
        : undefined,
      typeof properties.exception_message === "string"
        ? properties.exception_message
        : undefined,
    )
  ) {
    return true;
  }

  return isGenericFetchFailedError(
    typeof properties.$exception_type === "string"
      ? properties.$exception_type
      : undefined,
    typeof properties.$exception_message === "string"
      ? properties.$exception_message
      : undefined,
  );
}

const NEON_EVENTS = new Set([
  "neon:leaked-backups-at-branch-limit",
  "neon:migration",
  "neon:project-created",
  "neon:backup-cleanup",
  "neon:branch-create-failed",
  "neon:branch-delete-failed",
  "neon:reconnect-required",
]);

export function shouldBypassNonProTelemetrySampling(
  event: PostHogTelemetryEvent | null | undefined,
): boolean {
  const eventName = event?.event;

  if (eventName?.startsWith("sandbox.script.")) {
    return true;
  }

  if (eventName?.startsWith("pnpm:build-")) {
    return true;
  }

  if (eventName === "app:initial-load") {
    return true;
  }

  if (eventName === "chat:concurrent-stream-started") {
    return true;
  }

  // Rare, and mostly from free-plan users: sampling would hide Neon failures,
  // such as branches that are left behind and authentication recovery episodes.
  if (NEON_EVENTS.has(eventName ?? "")) {
    return true;
  }

  // PostHog people.set emits a $set event. Sampling it would leave person
  // properties stale even though the corresponding settings update succeeded.
  if (eventName === "$set") {
    return true;
  }

  // Promo clicks are only ever fired by non-Pro users; sampling would drop
  // 90% of them and make conversion funnels unreadable.
  if (
    eventName === "promo_click" ||
    eventName === "setup-flow:ai-provider-setup:chatgpt:click"
  ) {
    return true;
  }

  // Setup funnel events must be admitted together so provider conversion can
  // be correlated by requestId instead of independently sampled.
  if (
    eventName === "integration-setup:start" ||
    eventName === "integration-setup:complete"
  ) {
    return true;
  }

  // One summary per run carries grouped run phases and individual case timings.
  if (eventName === "e2e_test_run_completed") {
    return true;
  }

  // Reporting a bug is rare enough that these add little volume, and sampling
  // them independently would break the outcome each prompt is paired with.
  // The form events are read as rates against each other -- how often the
  // required-field gate fires per form opened -- which independent sampling
  // would turn into noise. The screenshot events keep their prefix from the
  // capture prompt they started in, so the funnel reads as one series.
  if (
    eventName?.startsWith("screenshot-prompt:") ||
    eventName?.startsWith("issue-form:")
  ) {
    return true;
  }

  return isPostHogErrorTelemetryEvent(event);
}

export function createExceptionFromTelemetry(properties: TelemetryProperties) {
  const exception = new Error(
    typeof properties?.exception_message === "string"
      ? properties.exception_message
      : "Unknown IPC exception",
  );

  if (typeof properties?.exception_name === "string") {
    exception.name = properties.exception_name;
  }

  if (typeof properties?.exception_stack_trace === "string") {
    exception.stack = properties.exception_stack_trace;
  }

  return exception;
}

export function getExceptionTelemetryContext(properties: TelemetryProperties) {
  if (!properties) {
    return undefined;
  }

  const {
    exception_name: _exceptionName,
    exception_message: _exceptionMessage,
    exception_stack_trace: _exceptionStackTrace,
    // Merged into the renderer's chunk ID registry, not sent as event context.
    [POSTHOG_CHUNK_IDS_PROPERTY]: _chunkIds,
    ...context
  } = properties;

  return Object.keys(context).length > 0 ? context : undefined;
}
