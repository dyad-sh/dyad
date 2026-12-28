import { getAutoSidekickRuntimeModel } from "./autoSidekick";
import { z } from "zod";
import { PagefileModeSchema } from "../shared/pagefile_telemetry";
import {
  isGoogleProviderSetup,
  isNonGoogleProviderSetup,
} from "./providerUtils";

export const SecretSchema = z.object({
  value: z.string(),
  encryptionType: z.enum(["electron-safe-storage", "plaintext"]).optional(),
});
export type Secret = z.infer<typeof SecretSchema>;

/**
 * Zod schema for chat summary objects returned by the get-chats IPC
 */
export const ChatSummarySchema = z.object({
  id: z.number(),
  appId: z.number(),
  title: z.string().nullable(),
  createdAt: z.date(),
  chatMode: z.enum(["build", "ask", "local-agent", "plan"]).nullable(),
  isFavorite: z.boolean(),
});

/**
 * Type derived from the ChatSummarySchema
 */
export type ChatSummary = z.infer<typeof ChatSummarySchema>;

/**
 * Zod schema for an array of chat summaries
 */
export const ChatSummariesSchema = z.array(ChatSummarySchema);

/**
 * Zod schema for chat search result objects returned by the search-chats IPC
 */
export const ChatSearchResultSchema = z.object({
  id: z.number(),
  appId: z.number(),
  title: z.string().nullable(),
  createdAt: z.date(),
  matchedMessageContent: z.string().nullable(),
});

/**
 * Type derived from the ChatSearchResultSchema
 */
export type ChatSearchResult = z.infer<typeof ChatSearchResultSchema>;

export const ChatSearchResultsSchema = z.array(ChatSearchResultSchema);

// Zod schema for app search result objects returned by the search-app IPC
export const AppSearchResultSchema = z.object({
  id: z.number(),
  name: z.string(),
  createdAt: z.date(),
  matchedChatTitle: z.string().nullable(),
  matchedChatMessage: z.string().nullable(),
});

// Type derived from AppSearchResultSchema
export type AppSearchResult = z.infer<typeof AppSearchResultSchema>;

export const AppSearchResultsSchema = z.array(AppSearchResultSchema);

const providers = [
  "openai",
  "anthropic",
  "google",
  "vertex",
  "auto",
  "openrouter",
  "ollama",
  "lmstudio",
  "azure",
  "xai",
  "bedrock",
  "minimax",
] as const;

export const cloudProviders = providers.filter(
  (provider) => provider !== "ollama" && provider !== "lmstudio",
);

/**
 * Zod schema for large language model configuration
 */
export const LargeLanguageModelSchema = z.object({
  name: z.string(),
  provider: z.string(),
  customModelId: z.number().optional(),
  // Absent preserves legacy routing; explicit choices are authoritative per turn.
  connection: z.enum(["subscription", "pro", "api-key"]).optional(),
});

/**
 * Type derived from the LargeLanguageModelSchema
 */
export type LargeLanguageModel = z.infer<typeof LargeLanguageModelSchema>;

export const EffortLevelSchema = z.string().trim().min(1);

export const ModelSelectionSchema = LargeLanguageModelSchema.extend({
  effortLevel: EffortLevelSchema,
});

export type ModelSelection = z.infer<typeof ModelSelectionSchema>;

/**
 * Zod schema for provider settings
 * Regular providers use only apiKey. Vertex has additional optional fields.
 */
export const RegularProviderSettingSchema = z.object({
  apiKey: SecretSchema.optional(),
});

export const AzureProviderSettingSchema = z.object({
  apiKey: SecretSchema.optional(),
  resourceName: z.string().optional(),
});

export const VertexProviderSettingSchema = z.object({
  // We make this undefined so that it makes existing callsites easier.
  apiKey: z.undefined(),
  projectId: z.string().optional(),
  location: z.string().optional(),
  serviceAccountKey: SecretSchema.optional(),
});

export const ProviderSettingSchema = z.union([
  // Must use more specific type first!
  // Zod uses the first type that matches.
  //
  // We use passthrough as a hack because Azure and Vertex
  // will match together since their required fields overlap.
  //
  // In addition, there may be future provider settings that
  // we may want to preserve (e.g. user downgrades to older version)
  // so doing passthrough keeps these extra fields.
  AzureProviderSettingSchema.passthrough(),
  VertexProviderSettingSchema.passthrough(),
  RegularProviderSettingSchema.passthrough(),
]);

/**
 * Type derived from the ProviderSettingSchema
 */
export type ProviderSetting = z.infer<typeof ProviderSettingSchema>;
export type RegularProviderSetting = z.infer<
  typeof RegularProviderSettingSchema
>;
export type AzureProviderSetting = z.infer<typeof AzureProviderSettingSchema>;
export type VertexProviderSetting = z.infer<typeof VertexProviderSettingSchema>;

export const RuntimeModeSchema = z.enum(["web-sandbox", "local-node", "unset"]);
export type RuntimeMode = z.infer<typeof RuntimeModeSchema>;

export const RuntimeMode2Schema = z.enum(["host", "docker", "cloud"]);
export type RuntimeMode2 = z.infer<typeof RuntimeMode2Schema>;

/**
 * Chat modes that can be stored in settings (includes deprecated values for backwards compat)
 */
export const StoredChatModeSchema = z.enum([
  "build",
  "ask",
  "agent", // DEPRECATED: converted to "build" on read
  "local-agent",
  "plan",
]);
export type StoredChatMode = z.infer<typeof StoredChatModeSchema>;

/**
 * Active chat modes (excludes deprecated values)
 */
export const ChatModeSchema = z.enum(["build", "ask", "local-agent", "plan"]);
export type ChatMode = z.infer<typeof ChatModeSchema>;

/**
 * Modes that stream through the native tool-calling path rather than injecting
 * full codebases into the prompt. Every current ChatMode is tool-backed. The
 * shared predicate intentionally leaves compatibility branches easy to remove
 * once stored legacy responses and actions no longer need migration support.
 * Keep this in sync with the chat-stream and token-count handlers.
 */
export function isLocalAgentBackedMode(mode: ChatMode | undefined): boolean {
  return (
    mode === "build" ||
    mode === "local-agent" ||
    mode === "ask" ||
    mode === "plan"
  );
}

export const GitHubSecretsSchema = z.object({
  accessToken: SecretSchema.nullable(),
});
export type GitHubSecrets = z.infer<typeof GitHubSecretsSchema>;

export const GithubUserSchema = z.object({
  email: z.string(),
});
export type GithubUser = z.infer<typeof GithubUserSchema>;

export const GitLabUserSchema = z.object({
  username: z.string(),
  name: z.string().optional(),
  email: z.string().nullable().optional(),
});
export type GitLabUser = z.infer<typeof GitLabUserSchema>;

/**
 * The GitLab instance Dyad publishes to, and the token it uses there.
 *
 * One object, like Coolify: the address and the token only mean anything
 * together, and gitlab.com is just the address this defaults to. Which
 * project an app is linked to lives on the app row, keyed by this host, so
 * a connection pointed at a different instance later can be told apart from
 * the one the app was linked on.
 */
export const GitLabSchema = z.object({
  instanceUrl: z.string().optional(),
  accessToken: SecretSchema.optional(),
  user: GitLabUserSchema.optional(),
  /**
   * ISO date the personal access token stops working, or null when the
   * instance did not say. Shown so the user is not surprised by a 401 later.
   */
  tokenExpiresAt: z.string().nullable().optional(),
});
export type GitLab = z.infer<typeof GitLabSchema>;

/**
 * Every field of a GitLab connection, named and empty. Same reason as
 * forgottenCoolify below: writeSettings treats an absent key as "could not
 * decrypt, keep the ciphertext", so only a present-and-undefined key clears.
 */
export function forgottenGitLab(): {
  [K in keyof Required<GitLab>]: undefined;
} {
  return {
    instanceUrl: undefined,
    accessToken: undefined,
    user: undefined,
    tokenExpiresAt: undefined,
  };
}

/**
 * Supabase organization credentials.
 * Each organization has its own OAuth tokens.
 */
export const SupabaseOrganizationCredentialsSchema = z.object({
  accessToken: SecretSchema,
  refreshToken: SecretSchema,
  expiresIn: z.number(),
  tokenTimestamp: z.number(),
  // Set after the refresh grant is rejected; cleared by OAuth sign-in.
  reconnectRequired: z.boolean().optional(),
});
export type SupabaseOrganizationCredentials = z.infer<
  typeof SupabaseOrganizationCredentialsSchema
>;

/**
 * The admin account on a server Dyad set up itself.
 *
 * Its own shape rather than fields on the instance below, because it is a
 * fact about a machine Dyad built rather than about the Coolify Dyad talks
 * to. Usually the same server; not always.
 */
export const CoolifyAdminSchema = z.object({
  email: z.string(),
  /**
   * Optional only because it can become unreadable, never because it was not
   * written: a keychain that cannot open it leaves the account behind without
   * it. Required here instead would make the account itself vanish, and the
   * ciphertext on disk has nowhere to be put back into once it has.
   */
  password: SecretSchema.optional(),
  /**
   * The address of the server this account opens.
   *
   * There are two addresses stored, and they are usually the same one. This
   * is the machine Dyad installed Coolify on. `instanceUrl` on the object
   * below is the Coolify Dyad is currently talking to.
   *
   * They come apart in one case. Coolify has no API for making API tokens, so
   * Dyad mints one through a workaround, and that workaround can fail. The
   * install still succeeded, so the finished screen hands over this account
   * and says to make a token by hand — and the next screen offers the token
   * form with this address already filled in. Someone who instead points that
   * form at a different Coolify they already had ends up with this account
   * for one server and a token for another.
   *
   * Keeping the address next to the account is what lets the panel put each
   * secret under the server it actually opens. One address over both would
   * have to pick, and picking wrong shows this password under the other
   * server's name, which reads as a way into it and is not one.
   */
  instanceUrl: z.string(),
});

/**
 * A Coolify instance Dyad can deploy to.
 *
 * One object rather than two loose fields: the address and the token are only
 * useful together, and neither says anything on its own. Which app deploys
 * where lives in the coolify_app_connections table, not here — this is the
 * instance, and it is instance-wide.
 */
export const CoolifySchema = z.object({
  instanceUrl: z.string().optional(),
  accessToken: SecretSchema.optional(),
  /**
   * The admin account on a server Dyad set up itself.
   *
   * Kept because Dyad invented this password on the user's behalf, for their
   * own machine — showing it once and forgetting it leaves them locked out of
   * a server they own. Encrypted like the token, and like the token it
   * reaches the renderer whenever settings are read, not only when the panel
   * asks to show it.
   *
   * One object rather than three fields, because they are only ever
   * meaningful together: an account without the address it opens is a
   * password for nothing, and they are written and forgotten at once.
   */
  admin: CoolifyAdminSchema.optional(),
});
export type Coolify = z.infer<typeof CoolifySchema>;

/**
 * Every field of a Coolify, named and empty.
 *
 * writeSettings reads an absent key as a field some consumer read could not
 * decrypt and hands the stored ciphertext back, so forgetting an instance by
 * writing an empty object returns the token instead of clearing it. Only a
 * key that is present and undefined reads as a deliberate clear.
 *
 * Typed so that a field added to CoolifySchema later fails to compile until
 * it is named here too, which is what an empty object was reaching for.
 *
 * Built fresh each call rather than shared. writeSettings merges one level
 * deep and then edits what it merged by path, so a single object handed to it
 * is the object it edits — and one kept at module scope would carry another
 * write's edits into every sign-out after it.
 */
export function forgottenCoolify(): {
  [K in keyof Required<Coolify>]: undefined;
} {
  return {
    instanceUrl: undefined,
    accessToken: undefined,
    admin: undefined,
  };
}

export const SupabaseSchema = z.object({
  // Map keyed by organizationSlug -> organization credentials
  organizations: z
    .record(z.string(), SupabaseOrganizationCredentialsSchema)
    .optional(),

  // Legacy fields - kept for backwards compat
  accessToken: SecretSchema.optional(),
  refreshToken: SecretSchema.optional(),
  expiresIn: z.number().optional(),
  tokenTimestamp: z.number().optional(),
  // Legacy-account equivalent of the per-organization recovery flag.
  reconnectRequired: z.boolean().optional(),
});
export type Supabase = z.infer<typeof SupabaseSchema>;

export const NeonSchema = z.object({
  accessToken: SecretSchema.optional(),
  refreshToken: SecretSchema.optional(),
  expiresIn: z.number().optional(),
  tokenTimestamp: z.number().optional(),
  // Set only after a definitive credential rejection; cleared by OAuth sign-in.
  reconnectRequired: z.boolean().optional(),
});
export type Neon = z.infer<typeof NeonSchema>;

// IMPORTANT: Do NOT add any new experiments here. Instead, add them to BaseUserSettingsFields.
// It's hard to turn experiments on by default when you put them in
// ExperimentsSchema.
export const ExperimentsSchema = z.object({
  enableCloudSandbox: z.boolean().optional(),
  //////////////////////////////////////////////////////////////////////////////
  // Deprecated experiments
  //////////////////////////////////////////////////////////////////////////////
  enableLocalAgent: z.boolean().describe("DEPRECATED").optional(),
  enableSupabaseIntegration: z.boolean().describe("DEPRECATED").optional(),
  enableFileEditing: z.boolean().describe("DEPRECATED").optional(),
  // do NOT read off these property, instead use BaseUserSettingsFields#enableSandboxScriptExecution
  enableSandboxScriptExecution: z.boolean("DEPRECATED").optional(),
});
export type Experiments = z.infer<typeof ExperimentsSchema>;

export const DyadProBudgetSchema = z.object({
  budgetResetAt: z.string(),
  maxBudget: z.number(),
});
export type DyadProBudget = z.infer<typeof DyadProBudgetSchema>;

export const GlobPathSchema = z.object({
  globPath: z.string(),
});

export type GlobPath = z.infer<typeof GlobPathSchema>;

export const AppChatContextSchema = z.object({
  contextPaths: z.array(GlobPathSchema),
  smartContextAutoIncludes: z.array(GlobPathSchema),
  excludePaths: z.array(GlobPathSchema).optional(),
});
export type AppChatContext = z.infer<typeof AppChatContextSchema>;

export type ContextPathResult = GlobPath & {
  files: number;
  tokens: number;
};

export type ContextPathResults = {
  contextPaths: ContextPathResult[];
  smartContextAutoIncludes: ContextPathResult[];
  excludePaths: ContextPathResult[];
};

export const ReleaseChannelSchema = z.enum(["stable", "beta"]);
export type ReleaseChannel = z.infer<typeof ReleaseChannelSchema>;

export const ZoomLevelSchema = z.enum(["90", "100", "110", "125", "150"]);
export type ZoomLevel = z.infer<typeof ZoomLevelSchema>;
export const ZOOM_LEVELS: readonly ZoomLevel[] = ZoomLevelSchema.options;
export const DEFAULT_ZOOM_LEVEL: ZoomLevel = "100";

export const LanguageSchema = z.enum([
  "en",
  "zh-CN",
  "ja",
  "ko",
  "es",
  "fr",
  "de",
  "pt-BR",
  "tr",
]);
export type Language = z.infer<typeof LanguageSchema>;

export const DeviceModeSchema = z.enum(["desktop", "tablet", "mobile"]);
export type DeviceMode = z.infer<typeof DeviceModeSchema>;

export const SmartContextModeSchema = z.enum([
  "balanced",
  "conservative",
  "deep",
]);
export type SmartContextMode = z.infer<typeof SmartContextModeSchema>;

export const AgentToolConsentSchema = z.enum(["ask", "always", "never"]);
export type AgentToolConsent = z.infer<typeof AgentToolConsentSchema>;

// The kinds of TypeScript utility process the scheduler can run.
export const TypeScriptUtilityProcessKindSchema = z.enum([
  "code-explorer",
  "supabase-dependency-analysis",
  "tsc",
]);
export type TypeScriptUtilityProcessKind = z.infer<
  typeof TypeScriptUtilityProcessKindSchema
>;

// What the main process was doing when a performance snapshot was taken.
export const PerformanceActivitySchema = z.object({
  activeStreams: z.number(),
  runningApps: z.number(),
  extractCodebase: z.boolean(),
  tsUtilityProcess: TypeScriptUtilityProcessKindSchema.nullable(),
});

// Performance snapshot written by the performance monitor every 30s. Also
// used to parse the snapshot embedded in renderer crash records.
export const LastKnownPerformanceSchema = z.object({
  timestamp: z.number(),
  memoryUsageMB: z.number(),
  cpuUsagePercent: z.number().optional(),
  systemMemoryUsageMB: z.number().optional(),
  systemMemoryTotalMB: z.number().optional(),
  systemCpuPercent: z.number().optional(),
  // Capacity of the volume holding the user data directory. diskUsedMB counts
  // every allocated block; diskAvailableMB excludes space the platform holds
  // back (root reserve, quota), so the two need not sum to diskTotalMB.
  diskTotalMB: z.number().optional(),
  diskUsedMB: z.number().optional(),
  diskAvailableMB: z.number().optional(),
  // Main process V8 heap, from v8.getHeapStatistics().
  heapUsedMB: z.number().optional(),
  heapLimitMB: z.number().optional(),
  // Working set per Electron process type (browser, tab, gpu, utility).
  processWorkingSetsMB: z.record(z.string(), z.number()).optional(),
  // What was running at this snapshot.
  activity: PerformanceActivitySchema.optional(),
  // Session highs. peakRssMB is exact (kernel tracked); the rest are
  // maxima over 30s samples and can miss short spikes.
  peakHeapUsedMB: z.number().optional(),
  peakHeapPct: z.number().optional(),
  peakRssMB: z.number().optional(),
  peakProcessWorkingSetsMB: z.record(z.string(), z.number()).optional(),
  // What was running when a main process peak (heap, RSS) was last set,
  // and when. The per-type working set peaks above are not stamped; they
  // can come from different moments than this pair.
  peakActivity: PerformanceActivitySchema.optional(),
  peakTimestamp: z.number().optional(),
  // Windows commit charge, machine-wide: the most memory Windows can promise
  // (RAM plus the pagefile) and how much of that no program has claimed yet.
  commitLimitMB: z.number().optional(),
  commitAvailableMB: z.number().optional(),
  // Pagefile configuration in effect for this session (Windows), read once
  // at launch. Says whether the commit limit above can still grow.
  pagefileMode: PagefileModeSchema.optional(),
  pagefileMaxMB: z.number().optional(),
  // Private commit per Electron process type (Windows only), the share of
  // the machine-wide commit charge that is Dyad's.
  processCommitMB: z.record(z.string(), z.number()).optional(),
  // The "tab" working set split by what the renderer process hosts: Dyad's
  // own UI, or an app preview (iframe or preview view). Commit is Windows
  // only.
  uiRendererWorkingSetMB: z.number().optional(),
  previewRendererWorkingSetMB: z.number().optional(),
  uiRendererCommitMB: z.number().optional(),
  previewRendererCommitMB: z.number().optional(),
  // Main process memory outside the V8 heap but owned by JS objects
  // (Buffers, ArrayBuffers), from process.memoryUsage().
  mainExternalMB: z.number().optional(),
  mainArrayBuffersMB: z.number().optional(),
  // The Dyad UI renderer's V8 heap, pushed by its preload every 30s.
  rendererHeapUsedMB: z.number().optional(),
  rendererHeapLimitMB: z.number().optional(),
  // Dev servers Dyad launched, measured as whole process trees. Private
  // commit on Windows, RSS elsewhere. Sampled every few minutes, so
  // devServerSampledAt can trail the snapshot timestamp.
  devServerCount: z.number().optional(),
  devServerTotalMB: z.number().optional(),
  devServerMaxMB: z.number().optional(),
  devServerMaxProcessCount: z.number().optional(),
  devServerSampledAt: z.number().optional(),
  // CPU outside Electron's own processes, in percent of one core averaged
  // over intervalSeconds (the time between two process snapshots). Totals
  // only; names of other programs never go here.
  processCensus: z
    .object({
      sampledAt: z.number(),
      intervalSeconds: z.number().optional(),
      devServerCpuPercent: z.number().optional(),
      mcpServerCpuPercent: z.number().optional(),
      // Dyad's other child processes: git, shells, installs.
      helperCpuPercent: z.number().optional(),
      // Processes from dev servers or MCP servers Dyad already stopped.
      leftoverCount: z.number(),
      leftoverCpuPercent: z.number().optional(),
      otherProgramsCpuPercent: z.number().optional(),
    })
    .optional(),
  // Logical CPUs on the machine. Per-process CPU below is in percent of one
  // core, so dividing by this gives the share of the whole machine.
  logicalCpuCount: z.number().optional(),
  // CPU per Electron process type (browser, tab, gpu, utility), in percent
  // of one core averaged since the previous heartbeat. Unlike
  // cpuUsagePercent, this covers every Electron process, not just main.
  processCpuPercent: z.record(z.string(), z.number()).optional(),
  // The "tab" CPU above, split into Dyad's own UI and app previews.
  uiRendererCpuPercent: z.number().optional(),
  previewRendererCpuPercent: z.number().optional(),
  // Session CPU highs, each with when it was reached. Keyed by process
  // type, plus ui_renderer and preview_renderer for the split of "tab".
  peakProcessCpu: z
    .record(
      z.string(),
      z.object({ percent: z.number(), timestamp: z.number() }),
    )
    .optional(),
});

/**
 * Base fields shared between StoredUserSettings and UserSettings
 */
const BaseUserSettingsFields = {
  showSystemResourceUsage: z.boolean().optional(),
  ////////////////////////////////
  // E2E TESTING ONLY.
  ////////////////////////////////
  isTestMode: z.boolean().optional(),

  ////////////////////////////////
  // DEPRECATED.
  ////////////////////////////////
  enableProSaverMode: z.boolean().optional(),
  dyadProBudget: DyadProBudgetSchema.optional(),
  runtimeMode: RuntimeModeSchema.optional(),

  ////////////////////////////////
  // ACTIVE FIELDS.
  ////////////////////////////////
  selectedModel: LargeLanguageModelSchema,
  providerSettings: z.record(z.string(), ProviderSettingSchema),
  agentToolConsents: z.record(z.string(), AgentToolConsentSchema).optional(),
  githubUser: GithubUserSchema.optional(),
  githubAccessToken: SecretSchema.optional(),
  gitlab: GitLabSchema.optional(),
  vercelAccessToken: SecretSchema.optional(),
  // One API token does two jobs: Dyad uses it to set up Workers and deploy
  // rules, and Cloudflare's build service deploys with it after each push.
  cloudflareAccessToken: SecretSchema.optional(),
  coolify: CoolifySchema.optional(),
  supabase: SupabaseSchema.optional(),
  neon: NeonSchema.optional(),
  autoApproveChanges: z.boolean().optional(),
  telemetryConsent: z.enum(["opted_in", "opted_out", "unset"]).optional(),
  telemetryUserId: z.string().optional(),
  hasRunBefore: z.boolean().optional(),
  // Global across chats. Unset prefers a connected subscription.
  proModelUsage: z.enum(["subscription", "pro", "api-key"]).optional(),
  // Applies only to requests routed through the ChatGPT subscription adapter.
  chatgptFastMode: z.boolean().optional(),
  enableDyadPro: z.boolean().optional(),
  experiments: ExperimentsSchema.optional(),
  lastShownReleaseNotesVersion: z.string().optional(),
  maxChatTurnsInContext: z.number().optional(),
  maxToolCallSteps: z.number().optional(),
  modelEffortPreferences: z.record(z.string(), EffortLevelSchema).optional(),
  recentModels: z.array(LargeLanguageModelSchema).optional(),
  enableProLazyEditsMode: z.boolean().optional(),
  proLazyEditsMode: z.enum(["off", "v1", "v2"]).optional(),
  enableProSmartFilesContextMode: z.boolean().optional(),
  enableProWebSearch: z.boolean().optional(),
  proSmartContextOption: SmartContextModeSchema.optional(),
  selectedTemplateId: z.string(),
  selectedThemeId: z.string().optional(),
  enableSupabaseWriteSqlMigration: z.boolean().optional(),
  autoApproveNonSchemaSql: z.boolean().optional(),
  enableShellTool: z.boolean().optional(),
  autoApproveSafeMcpTools: z.boolean().optional(),
  skipPruneEdgeFunctions: z.boolean().optional(),
  // Background polling of Supabase Edge Function logs while a linked app's
  // preview is open. Off by default; the agent's read_logs tool still fetches
  // logs on demand either way.
  autoFetchSupabaseEdgeFunctionLogs: z.boolean().optional(),
  acceptedCommunityCode: z.boolean().optional(),
  zoomLevel: ZoomLevelSchema.optional(),
  language: LanguageSchema.optional(),
  previewDeviceMode: DeviceModeSchema.optional(),

  enableAppBlueprint: z.boolean().optional(),
  // When enabled, newly created apps opt into the AI E2E testing feature by
  // default (their `testing_enabled` column is seeded to true at creation).
  enableTestingForNewApps: z.boolean().optional(),
  // Test run modes chosen in the Tests panel. Persisted so both the panel's
  // Run button and the agent's run_tests tool share the same headed/serial/
  // slow-motion preference. Default (unset) is headless + serial + full speed.
  testHeaded: z.boolean().optional(),
  testParallel: z.boolean().optional(),
  testSlowMo: z.boolean().optional(),
  // Escape hatch for the sandboxed E2E runtime, which snapshots the app's
  // source per run and then installs its dependencies from scratch —
  // `node_modules` is deliberately never copied or linked, so every run pays a
  // clean `npm ci` / `pnpm install --frozen-lockfile` (budgeted at 15 minutes)
  // that a warm project would not. That install, not the snapshot, is what
  // makes a run noticeably slower. Off by default — the sandbox is the
  // intended path — and turning it on runs the tests against the normal
  // preview with the missing isolation disclosed. Neon-only apps are refused rather
  // than run against the real database either way.
  disableSandboxedE2eTests: z.boolean().optional(),
  enableParallelTestRuns: z.boolean().optional(),
  maxConcurrentTestRuns: z.number().int().min(1).max(128).optional(),
  autoExpandPreviewPanel: z.boolean().optional(),
  // Follow-up prompt chips above the chat input after Build and Agent turns.
  enableSuggestedPrompts: z.boolean().optional(),
  enableChatEventNotifications: z.boolean().optional(),
  blockUnsafeNpmPackages: z.boolean().optional(),
  enablePnpmMinimumReleaseAgeWarning: z.boolean().optional(),
  hidePnpmMinimumReleaseAgeWarning: z.boolean().optional(),
  enableSandboxScriptExecution: z.boolean().optional(),
  enableMcpToolSearch: z.boolean().optional(),
  // Catalog slugs the user asked the agent never to suggest again.
  neverSuggestPluginSlugs: z.array(z.string()).optional(),
  enableCodeExplorer: z.boolean().optional(),
  runTypeScriptForWholeProject: z.boolean().optional(),
  enableMultiWindow: z.boolean().optional(),
  enableNeonBranchProtection: z.boolean().optional(),
  enableClaudeCodeSubscription: z.boolean().optional(),
  enableAppPreviewDomains: z.boolean().optional(),
  enablePreviewCookieIsolation: z.boolean().optional(),
  enableExplorerSubagent: z.boolean().optional(),
  enableAutoReview: z.boolean().optional(),
  enableReviewButton: z.boolean().optional(),
  enableImplementerSubagent: z.boolean().optional(),
  enableAdvancedSubagents: z.boolean().optional(),
  autoFixReviewIssues: z.boolean().optional(),
  // Deploying to a server the user runs themselves, through Coolify. Off
  // unless explicitly turned on: the integration is early, undocumented and
  // still changing, and with it off the Publish panel has no tab for it.
  enableOwnServerDeployment: z.boolean().optional(),
  // Connecting apps to self-hosted Supabase instances. Off unless explicitly
  // turned on while the integration is experimental.
  enableSupabaseSelfHosted: z.boolean().optional(),
  // Publishing to GitLab (gitlab.com or a self-hosted instance). Off unless
  // explicitly turned on; it gates new GitLab connections only, so an app
  // already linked to GitLab keeps its GitLab card when this is off again.
  enableGitlabPublishing: z.boolean().optional(),
  enableTestRunInPreview: z.boolean().optional(),
  // Gives every writable chat its own Git worktree, including an app's first
  // chat, then merges the finished work back automatically.
  // Off by default while the feature is new.
  enableWorktreeIsolation: z.boolean().optional(),
  enableAutoUpdate: z.boolean(),
  releaseChannel: ReleaseChannelSchema,
  runtimeMode2: RuntimeMode2Schema.optional(),
  customNodePath: z.string().optional().nullable(),
  nodeRuntimePreference: z.enum(["system", "managed"]).optional(),
  disablePreviewNodeAutoInstall: z.boolean().optional(),
  customAppsFolder: z.string().optional().nullable(),
  isRunning: z.boolean().optional(),
  lastKnownPerformance: LastKnownPerformanceSchema.optional(),
  enableContextCompaction: z.boolean().optional(),
  skipNotificationBanner: z.boolean().optional(),
  previewIdleTimeoutPolicy: z.enum(["default", "never"]).optional(),
};

/**
 * Zod schema for stored user settings (includes deprecated values for backwards compat).
 * This is what gets written to/read from the JSON file.
 */
export const StoredUserSettingsSchema = z
  .object({
    ...BaseUserSettingsFields,
    // An out-of-range stored value (hand-edited or from another version) is
    // dropped instead of failing the whole settings parse. IPC input stays
    // strict, so an invalid update is still rejected.
    maxConcurrentTestRuns:
      BaseUserSettingsFields.maxConcurrentTestRuns.catch(undefined),
    // Deprecated: effort is now selected per model.
    thinkingBudget: z.enum(["low", "medium", "high"]).optional(),
    // Use StoredChatModeSchema to allow deprecated "agent" value
    selectedChatMode: StoredChatModeSchema.optional(),
    defaultChatMode: StoredChatModeSchema.optional(),
    // Deprecated: renamed to enableChatEventNotifications
    enableChatCompletionNotifications: z.boolean().optional(),
    // Deprecated: Dyad always uses the bundled Dugite Git backend.
    enableNativeGit: z.boolean().optional(),
    // Deprecated: Problems checks are manual-only.
    enableAutoFixProblems: z.boolean().optional(),
  })
  // Allow unknown properties to pass through (e.g. future settings
  // that should be preserved if user downgrades to an older version)
  .passthrough();

/**
 * Type derived from the StoredUserSettingsSchema
 */
export type StoredUserSettings = z.infer<typeof StoredUserSettingsSchema>;

/**
 * Zod schema for active user settings (excludes deprecated values).
 * This is what the application uses at runtime.
 */
export const UserSettingsSchema = z
  .object({
    ...BaseUserSettingsFields,
    // Use ChatModeSchema which excludes deprecated "agent" value
    selectedChatMode: ChatModeSchema.optional(),
    defaultChatMode: ChatModeSchema.optional(),
  })
  // Allow unknown properties to pass through (e.g. future settings
  // that should be preserved if user downgrades to an older version)
  .passthrough();

/**
 * Type derived from the UserSettingsSchema
 */
export type UserSettings = z.infer<typeof UserSettingsSchema>;

/**
 * Migrates a stored chat mode to an active chat mode.
 * Converts deprecated "agent" mode to "build".
 */
export function migrateStoredChatMode(
  mode: StoredChatMode | undefined,
): ChatMode | undefined {
  if (mode === "agent") {
    return "build";
  }
  return mode;
}

/**
 * Migrates stored settings to active settings.
 * Applies necessary transformations for deprecated values.
 */
export function migrateStoredSettings(
  stored: StoredUserSettings,
): UserSettings {
  const activeSettings = { ...stored };
  // Default is stored as unset. A saved 200 was the previous High preset.
  if (stored.maxToolCallSteps === 200) {
    activeSettings.maxToolCallSteps = 500;
  }
  delete activeSettings.enableNativeGit;
  delete activeSettings.enableAutoFixProblems;
  delete activeSettings.thinkingBudget;
  if (stored.agentToolConsents) {
    const agentToolConsents = { ...stored.agentToolConsents };
    if (
      agentToolConsents.reinstall_and_restart_app === undefined &&
      agentToolConsents.rebuild_app !== undefined
    ) {
      agentToolConsents.reinstall_and_restart_app =
        agentToolConsents.rebuild_app;
    }
    delete agentToolConsents.rebuild_app;
    activeSettings.agentToolConsents = agentToolConsents;
  }

  return {
    ...activeSettings,
    selectedModel: getAutoSidekickRuntimeModel(stored.selectedModel),
    enableImplementerSubagent: false,
    selectedChatMode: migrateStoredChatMode(stored.selectedChatMode),
    defaultChatMode: migrateStoredChatMode(stored.defaultChatMode),
    enableChatEventNotifications:
      stored.enableChatEventNotifications ??
      stored.enableChatCompletionNotifications,
    enableAppBlueprint: stored.enableAppBlueprint ?? true,
  };
}

export function isDyadProEnabled(settings: UserSettings): boolean {
  return settings.enableDyadPro === true && hasDyadProKey(settings);
}

export function hasDyadProKey(settings: UserSettings): boolean {
  return !!settings.providerSettings?.auto?.apiKey?.value;
}

type PnpmMinimumReleaseAgeWarningSettings = Pick<
  UserSettings,
  "enablePnpmMinimumReleaseAgeWarning" | "hidePnpmMinimumReleaseAgeWarning"
>;

export function shouldShowPnpmMinimumReleaseAgeWarning(
  settings?: PnpmMinimumReleaseAgeWarningSettings | null,
): boolean {
  return Boolean(
    settings?.enablePnpmMinimumReleaseAgeWarning &&
    !settings.hidePnpmMinimumReleaseAgeWarning,
  );
}

/**
 * Gets the effective default chat mode based on settings and Pro status.
 * - Explicit non-Agent defaults are always honored
 * - Pro users default to Agent
 * - Non-Pro users default to Basic Agent; quota is enforced when sending
 * - Google-only users fall back to Build because free Gemini keys commonly
 *   have limits that are too restrictive for Agent mode
 */
export function getEffectiveDefaultChatMode(
  settings: UserSettings,
  envVars: Record<string, string | undefined>,
): ChatMode {
  const isPro = isDyadProEnabled(settings);
  const hasGoogleProviderSetup = isGoogleProviderSetup(settings, envVars);
  const hasNonGoogleProviderSetup = isNonGoogleProviderSetup(settings, envVars);

  if (settings.defaultChatMode && settings.defaultChatMode !== "local-agent") {
    return settings.defaultChatMode;
  }

  if (isPro) return "local-agent";
  if (settings.defaultChatMode === "local-agent") return "local-agent";
  if (hasGoogleProviderSetup && !hasNonGoogleProviderSetup) return "build";
  return "local-agent";
}

/**
 * Determines if the current session is using Basic Agent mode (free tier with quota).
 * Basic Agent mode is when:
 * - User is NOT a Pro subscriber
 * - User is using local-agent chat mode
 */
export function isBasicAgentMode(settings: UserSettings): boolean {
  return (
    settings.selectedModel.provider !== "claude-code" &&
    !isDyadProEnabled(settings) &&
    settings.selectedChatMode === "local-agent"
  );
}

export function isSupabaseConnected(settings: UserSettings | null): boolean {
  if (!settings) {
    return false;
  }
  return Boolean(
    settings.supabase?.accessToken ||
    (settings.supabase?.organizations &&
      Object.keys(settings.supabase.organizations).length > 0),
  );
}

export function hasSupabaseCredentialsForOrganization(
  settings: Pick<UserSettings, "supabase"> | null,
  organizationSlug?: string | null,
): boolean {
  if (!settings) return false;
  return organizationSlug
    ? Boolean(
        settings.supabase?.organizations?.[organizationSlug]?.accessToken
          ?.value &&
        !settings.supabase.organizations[organizationSlug]?.reconnectRequired,
      )
    : Boolean(
        settings.supabase?.accessToken?.value &&
        !settings.supabase.reconnectRequired,
      );
}

export function isTurboEditsV2Enabled(settings: UserSettings): boolean {
  return Boolean(
    isDyadProEnabled(settings) &&
    settings.enableProLazyEditsMode === true &&
    settings.proLazyEditsMode === "v2",
  );
}

// Define interfaces for the props
export interface SecurityRisk {
  type: "warning" | "danger";
  title: string;
  description: string;
}

export interface FileChange {
  name: string;
  path: string;
  summary: string;
  type: "write" | "rename" | "delete";
  isServerFunction: boolean;
}

export interface CodeProposal {
  type: "code-proposal";
  title: string;
  securityRisks: SecurityRisk[];
  filesChanged: FileChange[];
  packagesAdded: string[];
  sqlQueries: SqlQuery[];
}

export type SuggestedAction =
  | RestartAppAction
  | SummarizeInNewChatAction
  | RefactorFileAction
  | WriteCodeProperlyAction
  | RebuildAction
  | RestartAction
  | RefreshAction
  | KeepGoingAction
  | AddTypeScriptAction;

export interface RestartAppAction {
  id: "restart-app";
}

export interface SummarizeInNewChatAction {
  id: "summarize-in-new-chat";
}

export interface WriteCodeProperlyAction {
  id: "write-code-properly";
}

export interface RefactorFileAction {
  id: "refactor-file";
  path: string;
}

export interface RebuildAction {
  id: "rebuild";
}

export interface RestartAction {
  id: "restart";
}

export interface RefreshAction {
  id: "refresh";
}

export interface AddTypeScriptAction {
  id: "add-typescript";
}

export interface KeepGoingAction {
  id: "keep-going";
}

export interface ActionProposal {
  type: "action-proposal";
  actions: SuggestedAction[];
}

export interface TipProposal {
  type: "tip-proposal";
  title: string;
  description: string;
}

export type Proposal = CodeProposal | ActionProposal | TipProposal;

export interface ProposalResult {
  proposal: Proposal;
  chatId: number;
  messageId: number;
}

export interface SqlQuery {
  content: string;
  description?: string;
}
