import { INFERENCE_SOURCES } from "@/shared/inference_source";
import { INTEGRATION_PHASES } from "@/workspace_integration/state";
import { sql } from "drizzle-orm";
import {
  index,
  integer,
  sqliteTable,
  text,
  unique,
  uniqueIndex,
} from "drizzle-orm/sqlite-core";
import { relations } from "drizzle-orm";
import type { ModelMessage } from "ai";
import type { ModelSelection, StoredChatMode } from "@/lib/schemas";
import type { SerializableChatTurnIntent } from "@/chat_stream/transport";
import {
  CHAT_TURN_TERMINAL_OUTCOMES,
  type ChatTurnTerminalOutcome,
} from "@/shared/chat_turn_outcome";

export const AI_MESSAGES_SDK_VERSION = "ai@v6" as const;

export type AiMessagesJsonV6 = {
  messages: ModelMessage[];
  sdkVersion: typeof AI_MESSAGES_SDK_VERSION;
};

export const prompts = sqliteTable(
  "prompts",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    title: text("title").notNull(),
    description: text("description"),
    content: text("content").notNull(),
    slug: text("slug"),
    createdAt: integer("created_at", { mode: "timestamp" })
      .notNull()
      .default(sql`(unixepoch())`),
    updatedAt: integer("updated_at", { mode: "timestamp" })
      .notNull()
      .default(sql`(unixepoch())`),
  },
  (table) => [unique("prompts_slug_unique").on(table.slug)],
);

export const appCollections = sqliteTable(
  "app_collections",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    name: text("name").notNull(),
    createdAt: integer("created_at", { mode: "timestamp" })
      .notNull()
      .default(sql`(unixepoch())`),
    updatedAt: integer("updated_at", { mode: "timestamp" })
      .notNull()
      .default(sql`(unixepoch())`),
  },
  (table) => [unique("app_collections_name_unique").on(table.name)],
);

export const apps = sqliteTable("apps", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  name: text("name").notNull(),
  path: text("path").notNull(),
  createdAt: integer("created_at", { mode: "timestamp" })
    .notNull()
    .default(sql`(unixepoch())`),
  updatedAt: integer("updated_at", { mode: "timestamp" })
    .notNull()
    .default(sql`(unixepoch())`),
  githubOrg: text("github_org"),
  githubRepo: text("github_repo"),
  githubBranch: text("github_branch"),
  // The GitLab project an app is linked to. An app links to GitHub or GitLab,
  // never both. Which one an app belongs to is decided in
  // src/shared/linked_remote.ts, and src/ipc/utils/app_git_remote.ts builds
  // the URLs and credentials on top of it — resolve through those rather than
  // reading these columns directly, so the UI and the push cannot disagree
  // about the provider. The instance URL is recorded because Dyad holds one GitLab
  // connection at a time and it can later point at a different instance than
  // this project is on — pushing there would silently go to the wrong GitLab.
  gitlabInstanceUrl: text("gitlab_instance_url"),
  gitlabProjectId: integer("gitlab_project_id"),
  gitlabProjectPath: text("gitlab_project_path"),
  gitlabBranch: text("gitlab_branch"),
  supabaseProjectId: text("supabase_project_id"),
  // If supabaseProjectId is a branch, then the parent project id set.
  // This is because there's no way to retrieve ALL the branches for ALL projects
  // in a single API call
  // This is only used for display purposes but is NOT used for any actual
  // supabase management logic.
  supabaseParentProjectId: text("supabase_parent_project_id"),
  // Supabase organization slug for credential lookup
  supabaseOrganizationSlug: text("supabase_organization_slug"),
  // In-flight ephemeral test-user id for isolated e2e runs against Supabase.
  // Supabase's free tier has no DB branching, so instead of a throwaway branch
  // we create a dedicated throwaway auth user (via the Auth Admin API, stamped
  // app_metadata.dyad_test=true) and run the tests authenticated as it. Set
  // while a test session holds that user, cleared on teardown. Persisted so a
  // crash mid-session can be reconciled (orphan user deleted) on the next
  // launch. See ipc/utils/supabase_test_user.ts.
  supabaseTestUserId: text("supabase_test_user_id"),
  neonProjectId: text("neon_project_id"),
  neonDevelopmentBranchId: text("neon_development_branch_id"),
  neonPreviewBranchId: text("neon_preview_branch_id"),
  neonActiveBranchId: text("neon_active_branch_id"),
  // In-flight ephemeral test branch for isolated e2e test runs. Set while a
  // test session holds a throwaway copy-on-write branch, cleared on teardown.
  // Persisted so a crash mid-session can be reconciled (orphan branch deleted)
  // on the next launch. See ipc/utils/neon_test_branch.ts.
  neonTestBranchId: text("neon_test_branch_id"),
  neonProductionAuthCookieSecret: text("neon_production_auth_cookie_secret"),
  neonDevelopmentAuthCookieSecret: text("neon_development_auth_cookie_secret"),
  // Which Neon branch the unified database section is set to deploy/sync
  // against ("production" | "development"). Null is interpreted differently by
  // each consumer: the backend sync (getSelectedDeployBranchType) treats null
  // as production, while the DatabaseSection UI treats null as "not yet chosen"
  // and shows the branch picker until the user selects one.
  // Read by the main process when syncing env vars + trusted domains to Vercel.
  selectedDatabaseBranchType: text("selected_database_branch_type").$type<
    "production" | "development"
  >(),
  vercelProjectId: text("vercel_project_id"),
  vercelProjectName: text("vercel_project_name"),
  vercelTeamId: text("vercel_team_id"),
  vercelDeploymentUrl: text("vercel_deployment_url"),
  installCommand: text("install_command"),
  startCommand: text("start_command"),
  chatContext: text("chat_context", { mode: "json" }),
  isFavorite: integer("is_favorite", { mode: "boolean" })
    .notNull()
    .default(sql`0`),
  // Theme ID for design system theming (null means "no theme")
  themeId: text("theme_id"),
  needsAppBlueprint: integer("needs_app_blueprint", { mode: "boolean" })
    .notNull()
    .default(sql`0`),
  // Per-app opt-in for the experimental AI E2E testing feature. Off by default:
  // running tests can mutate the app's real data, so the Tests panel gates all
  // run/generate controls behind this flag until the user explicitly enables it
  // (after acknowledging the data-backup warning). See TestsPanel.tsx.
  testingEnabled: integer("testing_enabled", { mode: "boolean" })
    .notNull()
    .default(sql`0`),
  collectionId: integer("collection_id").references(() => appCollections.id, {
    onDelete: "set null",
  }),
});

// Independent recovery records: concurrent cases must never overwrite another
// run's user. Deliberately no cascading FK: a failed remote deletion must remain
// recoverable even after the local app is deleted. No credentials are stored.
export const testUserCleanup = sqliteTable("test_user_cleanup", {
  userId: text("user_id").primaryKey(),
  appId: integer("app_id").notNull(),
  ownerId: text("owner_id").notNull(),
  projectId: text("project_id").notNull(),
  // Empty for a self-hosted Supabase instance, which has no organization.
  organizationSlug: text("organization_slug").notNull(),
});

// Self-hosted Supabase instances. An app links to one by storing the instance
// id in apps.supabaseProjectId; an id found here marks the app as self-hosted.
// The anon key is public (apps ship it in their client code), so it is stored
// as is. The service key and SSH key are encrypted with secret_storage's
// encryptToString.
export const supabaseSelfHostedInstances = sqliteTable(
  "supabase_self_hosted_instances",
  {
    id: text("id").primaryKey(),
    name: text("name").notNull(),
    url: text("url").notNull(),
    studioUrl: text("studio_url"),
    anonKey: text("anon_key").notNull(),
    serviceKeyEncrypted: text("service_key_encrypted").notNull(),
    // SSH access for deploying edge functions. All null when the instance
    // was added without it; then functions are saved but not deployed.
    sshHost: text("ssh_host"),
    sshPort: integer("ssh_port"),
    sshUsername: text("ssh_username"),
    sshPrivateKeyEncrypted: text("ssh_private_key_encrypted"),
    // Pinned on first connect; a different key later is refused.
    sshHostKeyFingerprint: text("ssh_host_key_fingerprint"),
    // The edge runtime container that serves this instance's /functions/v1.
    functionsContainer: text("functions_container"),
    createdAt: integer("created_at", { mode: "timestamp" })
      .notNull()
      .default(sql`(unixepoch())`),
  },
);

// One record per sandboxed run, independent of the recorder's app-row marker.
// Retain provider identity after app deletion/reassociation so failed cleanup
// remains recoverable. Never store connection strings or auth credentials here.
export const testBranchCleanup = sqliteTable("test_branch_cleanup", {
  branchId: text("branch_id").primaryKey(),
  appId: integer("app_id").notNull(),
  ownerId: text("owner_id").notNull().unique(),
  projectId: text("project_id").notNull(),
});

export const chats = sqliteTable(
  "chats",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    appId: integer("app_id")
      .notNull()
      .references(() => apps.id, { onDelete: "cascade" }),
    title: text("title"),
    executionBackend: text("execution_backend")
      .$type<"dyad" | "claude-code">()
      .notNull()
      .default("dyad"),
    claudeSessionId: text("claude_session_id"),
    claudeSessionState: text("claude_session_state").$type<
      "ready" | "running" | "interrupted"
    >(),
    initialCommitHash: text("initial_commit_hash"),
    createdAt: integer("created_at", { mode: "timestamp" })
      .notNull()
      .default(sql`(unixepoch())`),
    // Context compaction fields
    compactedAt: integer("compacted_at", { mode: "timestamp" }),
    compactionBackupPath: text("compaction_backup_path"),
    pendingCompaction: integer("pending_compaction", { mode: "boolean" }),
    chatMode: text("chat_mode").$type<StoredChatMode | null>(),
    modelSelection: text("model_selection", {
      mode: "json",
    }).$type<ModelSelection | null>(),
    // App ids referenced via `@app:Name` that stay available for the rest of the
    // chat (agent-backed modes only). Stored on the chat rather than derived from
    // message history so references survive compaction, which rewrites history.
    // Ids, not paths: apps can be renamed or moved, so paths are resolved per turn.
    referencedAppIds: text("referenced_app_ids", { mode: "json" }).$type<
      number[] | null
    >(),
    isFavorite: integer("is_favorite", { mode: "boolean" })
      .notNull()
      .default(sql`0`),
    /**
     * The restore-to-message operation that created this chat as a fork. A
     * restore that is retried after a restart finds its fork by this id
     * instead of creating a second one.
     */
    restoreOperationId: text("restore_operation_id"),
  },
  (table) => [
    uniqueIndex("chats_restore_operation_id_unique").on(
      table.restoreOperationId,
    ),
  ],
);

export const messages = sqliteTable(
  "messages",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    chatId: integer("chat_id")
      .notNull()
      .references(() => chats.id, { onDelete: "cascade" }),
    role: text("role", { enum: ["user", "assistant"] }).notNull(),
    content: text("content").notNull(),
    approvalState: text("approval_state", {
      enum: ["approved", "rejected"],
    }),
    // The commit hash of the codebase at the time the message was created
    sourceCommitHash: text("source_commit_hash"),
    // The commit hash of the codebase at the time the message was sent
    commitHash: text("commit_hash"),
    requestId: text("request_id"),
    userInputRequestId: text("user_input_request_id"),
    // Stable idempotency identity for main-owned chat turn admission. Unlike
    // userInputRequestId, ordinary queued turns also carry this identity.
    chatTurnIntentId: text("chat_turn_intent_id"),
    // Max tokens used for this message (only for assistant messages)
    maxTokensUsed: integer("max_tokens_used"),
    // Model name used for this message (only for assistant messages)
    model: text("model"),
    inferenceSource: text("inference_source", { enum: INFERENCE_SOURCES }),
    // AI SDK messages (v5 envelope) for preserving tool calls/results in agent mode
    aiMessagesJson: text("ai_messages_json", {
      mode: "json",
    }).$type<AiMessagesJsonV6 | null>(),
    // Track if this message used the free agent quota (for non-Pro users)
    usingFreeAgentModeQuota: integer("using_free_agent_mode_quota", {
      mode: "boolean",
    }),
    // Indicates this message is a compaction summary
    isCompactionSummary: integer("is_compaction_summary", { mode: "boolean" }),
    createdAt: integer("created_at", { mode: "timestamp" })
      .notNull()
      .default(sql`(unixepoch())`),
  },
  (table) => [
    uniqueIndex("messages_chat_user_input_request_unique").on(
      table.chatId,
      table.userInputRequestId,
    ),
    uniqueIndex("messages_chat_turn_intent_unique").on(
      table.chatId,
      table.chatTurnIntentId,
    ),
  ],
);

export const chatTurnIntents = sqliteTable(
  "chat_turn_intents",
  {
    intentId: text("intent_id").primaryKey(),
    chatId: integer("chat_id")
      .notNull()
      .references(() => chats.id, { onDelete: "cascade" }),
    payloadHash: text("payload_hash").notNull(),
    intent: text("intent", {
      mode: "json",
    }).$type<SerializableChatTurnIntent | null>(),
    acceptance: text("acceptance", {
      enum: ["queued", "message-accepted", "rejected"],
    })
      .notNull()
      .default("queued"),
    recovery: text("recovery", {
      enum: ["not-started", "started", "terminal"],
    })
      .notNull()
      .default("not-started"),
    terminalOutcome: text("terminal_outcome", {
      enum: CHAT_TURN_TERMINAL_OUTCOMES,
    }).$type<ChatTurnTerminalOutcome | null>(),
    acceptedMessageId: integer("accepted_message_id"),
    createdAt: integer("created_at", { mode: "timestamp" })
      .notNull()
      .default(sql`(unixepoch())`),
    updatedAt: integer("updated_at", { mode: "timestamp" })
      .notNull()
      .default(sql`(unixepoch())`),
  },
  (table) => [index("chat_turn_intents_chat_idx").on(table.chatId)],
);

export const chatQueueStates = sqliteTable("chat_queue_states", {
  chatId: integer("chat_id")
    .primaryKey()
    .references(() => chats.id, { onDelete: "cascade" }),
  revision: integer("revision").notNull().default(0),
  paused: integer("paused", { mode: "boolean" }).notNull().default(false),
  pauseReason: text("pause_reason", {
    enum: ["stop", "manual", "step-limit"],
  }),
  updatedAt: integer("updated_at", { mode: "timestamp" })
    .notNull()
    .default(sql`(unixepoch())`),
});

export const chatQueueEntries = sqliteTable("chat_queue_entries", {
  intentId: text("intent_id")
    .primaryKey()
    .references(() => chatTurnIntents.intentId, { onDelete: "cascade" }),
  position: integer("position").notNull(),
  status: text("status", { enum: ["queued", "claimed"] })
    .notNull()
    .default("queued"),
});

export const agentThreads = sqliteTable(
  "agent_threads",
  {
    // Stable UUID for the sub-agent thread.
    id: text("id").primaryKey(),
    // Chat that owns and displays this thread.
    chatId: integer("chat_id")
      .notNull()
      .references(() => chats.id, { onDelete: "cascade" }),
    // Specialized role assigned to the sub-agent.
    persona: text("persona", {
      enum: ["explorer", "reviewer", "implementer"],
    }).notNull(),
    // Short user-visible name for the task.
    taskName: text("task_name").notNull(),
    // Full assignment originally given to the sub-agent.
    assignment: text("assignment").notNull(),
    // Current lifecycle state of the thread.
    status: text("status", {
      enum: [
        "queued",
        "running",
        "stopping",
        "waiting_for_writer",
        "auto_fix_countdown",
        "fixing_findings",
        "completed",
        "partial",
        "review_outdated",
        "cancelled",
        "entitlement_revoked",
        "interrupted_by_restart",
        "failed",
      ],
    })
      .notNull()
      .default("queued"),
    // Provider used to run the sub-agent model.
    provider: text("provider").notNull(),
    // Provider model identifier used by the sub-agent.
    model: text("model").notNull(),
    // Provider-specific reasoning effort value.
    reasoningEffort: text("reasoning_effort").notNull(),
    // Durable invocation context such as scope and source message.
    contextJson: text("context_json", { mode: "json" }).$type<Record<
      string,
      unknown
    > | null>(),
    // Structured terminal result produced by the sub-agent.
    resultJson: text("result_json", { mode: "json" }).$type<Record<
      string,
      unknown
    > | null>(),
    // Base commit used to construct a review target.
    reviewBaseCommit: text("review_base_commit"),
    // Target commit used to construct a review target.
    reviewTargetCommit: text("review_target_commit"),
    // Hash identifying the exact diff reviewed.
    reviewDiffHash: text("review_diff_hash"),
    // User or system path that created this thread.
    invocationSource: text("invocation_source", {
      enum: ["model", "review_button", "auto_review", "followup"],
    }).notNull(),
    // Action that initiated review remediation.
    remediationSource: text("remediation_source", {
      enum: ["fix_button", "auto_fix", "queued_message_override"],
    }),
    // Scheduled time at which automatic fixes begin.
    autoFixAt: integer("auto_fix_at", { mode: "timestamp" }),
    // User-visible terminal error, when the thread fails.
    error: text("error"),
    // Cumulative model input tokens used by the thread.
    inputTokens: integer("input_tokens").notNull().default(0),
    // Cumulative model output tokens used by the thread.
    outputTokens: integer("output_tokens").notNull().default(0),
    // Cumulative number of child tool calls.
    toolCallCount: integer("tool_call_count").notNull().default(0),
    // Time at which the thread was created.
    createdAt: integer("created_at", { mode: "timestamp" })
      .notNull()
      .default(sql`(unixepoch())`),
    // Time at which execution first started.
    startedAt: integer("started_at", { mode: "timestamp" }),
    // Time at which execution reached a terminal state.
    completedAt: integer("completed_at", { mode: "timestamp" }),
    // Time of the latest durable thread update.
    updatedAt: integer("updated_at", { mode: "timestamp" })
      .notNull()
      .default(sql`(unixepoch())`),
  },
  (table) => [index("agent_threads_chat_id_idx").on(table.chatId)],
);

export const agentMessages = sqliteTable(
  "agent_messages",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    threadId: text("thread_id")
      .notNull()
      .references(() => agentThreads.id, { onDelete: "cascade" }),
    sequence: integer("sequence").notNull(),
    messageId: text("message_id").notNull(),
    role: text("role", {
      enum: ["root", "assistant", "system"],
    }).notNull(),
    content: text("content").notNull(),
    consumed: integer("consumed", { mode: "boolean" })
      .notNull()
      .default(sql`0`),
    createdAt: integer("created_at", { mode: "timestamp" })
      .notNull()
      .default(sql`(unixepoch())`),
  },
  (table) => [
    unique("agent_messages_thread_sequence_unique").on(
      table.threadId,
      table.sequence,
    ),
    unique("agent_messages_thread_message_unique").on(
      table.threadId,
      table.messageId,
    ),
  ],
);

export const agentActivities = sqliteTable(
  "agent_activities",
  {
    // Local row identifier for the activity snapshot.
    id: integer("id").primaryKey({ autoIncrement: true }),
    // Sub-agent thread that owns this activity.
    threadId: text("thread_id")
      .notNull()
      .references(() => agentThreads.id, { onDelete: "cascade" }),
    // Stable first-seen order within the thread.
    sequence: integer("sequence").notNull(),
    // AI SDK call identifier used to update this activity.
    toolCallId: text("tool_call_id").notNull(),
    // Registered name of the invoked tool.
    toolName: text("tool_name").notNull(),
    // Current execution state of the tool invocation.
    status: text("status", {
      enum: ["pending", "completed", "error", "aborted"],
    }).notNull(),
    // Existing Dyad XML used to render the activity.
    presentationXml: text("presentation_xml").notNull(),
    // Validated tool arguments retained for grounded report reconstruction.
    inputJson: text("input_json", { mode: "json" }).$type<Record<
      string,
      unknown
    > | null>(),
    // Bounded model-visible tool result retained for grounded reports.
    outputText: text("output_text"),
    // User-visible tool error when execution fails.
    error: text("error"),
    // Time at which the tool invocation first appeared.
    startedAt: integer("started_at", { mode: "timestamp" })
      .notNull()
      .default(sql`(unixepoch())`),
    // Time at which the invocation reached a terminal state.
    completedAt: integer("completed_at", { mode: "timestamp" }),
  },
  (table) => [
    unique("agent_activities_thread_tool_call_unique").on(
      table.threadId,
      table.toolCallId,
    ),
    unique("agent_activities_thread_sequence_unique").on(
      table.threadId,
      table.sequence,
    ),
  ],
);

export const versions = sqliteTable(
  "versions",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    appId: integer("app_id")
      .notNull()
      .references(() => apps.id, { onDelete: "cascade" }),
    commitHash: text("commit_hash").notNull(),
    neonDbTimestamp: text("neon_db_timestamp"),
    isFavorite: integer("is_favorite", { mode: "boolean" })
      .notNull()
      .default(sql`0`),
    note: text("note"),
    createdAt: integer("created_at", { mode: "timestamp" })
      .notNull()
      .default(sql`(unixepoch())`),
    updatedAt: integer("updated_at", { mode: "timestamp" })
      .notNull()
      .default(sql`(unixepoch())`),
  },
  (table) => [
    // Unique constraint to prevent duplicate versions
    unique("versions_app_commit_unique").on(table.appId, table.commitHash),
  ],
);

/**
 * Integration progress for an isolated chat workspace. "queued" is shown as
 * "Waiting to merge"; "paused" and "failed" carry an explanation in `detail`.
 */
export const WORKSPACE_INTEGRATION_STATUSES = INTEGRATION_PHASES;
export type WorkspaceIntegrationStatus =
  (typeof WORKSPACE_INTEGRATION_STATUSES)[number];

/** One validation check run against a workspace's combined result. */
export interface WorkspaceValidationCheck {
  name: "install" | "type-check" | "build" | "test";
  outcome: "passed" | "failed" | "missing" | "skipped";
  /** Command that ran, or why nothing ran. */
  summary: string;
  /** Bounded tail of the command output when it failed. */
  output?: string;
}

/**
 * A chat's isolated Git workspace: a linked worktree on its own branch, cut
 * from the app's branch at the time the workspace was assigned.
 *
 * Chats that use the app's original directory have no row. A row and
 * branch outlive idle cleanup. A dormant workspace has no checkout until
 * the chat needs it again.
 */
export const chatWorkspaces = sqliteTable(
  "chat_workspaces",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    appId: integer("app_id")
      .notNull()
      .references(() => apps.id, { onDelete: "cascade" }),
    chatId: integer("chat_id")
      .notNull()
      .references(() => chats.id, { onDelete: "cascade" }),
    /** Absolute path of the linked worktree's root. */
    path: text("path").notNull(),
    /**
     * The app's location relative to its repository root ("" for the root),
     * so an app imported from a subdirectory maps to the same subdirectory of
     * its worktree.
     */
    appSubpath: text("app_subpath").notNull().default(""),
    /** Branch checked out in the worktree. */
    branch: text("branch").notNull(),
    /**
     * The app branch this workspace integrates into, captured when the
     * workspace was assigned. Switching the original directory to another
     * branch pauses integration instead of retargeting it.
     */
    targetBranch: text("target_branch").notNull(),
    status: text("status", {
      enum: ["creating", "active", "dormant", "removing", "unavailable"],
    })
      .notNull()
      .default("creating"),
    integrationStatus: text("integration_status", {
      enum: WORKSPACE_INTEGRATION_STATUSES,
    })
      .notNull()
      .default("idle"),
    /** User-facing explanation for paused/failed integration. */
    integrationDetail: text("integration_detail"),
    /** Target commit captured for the merge currently in progress. */
    integrationTargetCommit: text("integration_target_commit"),
    /** Validation results for the most recent combined result. */
    validationJson: text("validation_json", { mode: "json" }).$type<
      WorkspaceValidationCheck[] | null
    >(),
    /** Automatic conflict/validation repair turns started for this attempt. */
    repairAttempts: integer("repair_attempts").notNull().default(0),
    /**
     * Workspace commit whose content is already represented in the target.
     * Initialized to the creation commit, then updated after integration or
     * synchronization. The workspace is fully integrated while HEAD is still
     * this commit.
     */
    lastIntegratedCommit: text("last_integrated_commit").notNull(),
    /** Dyad committed app setup while this checkout was absent. */
    setupSyncPending: integer("setup_sync_pending", { mode: "boolean" })
      .notNull()
      .default(false),
    /**
     * Last user activity, independent of integration and other maintenance.
     * Set when the workspace is created and backfilled at startup for rows
     * that predate this column. A NULL row is never treated as idle.
     */
    lastActiveAt: integer("last_active_at", { mode: "timestamp_ms" }),
    /** Preview ports survive process replacement and application restarts.
     * A pending custom launch or a wrapper with open pipes fences reclamation. */
    previewHistory: text("preview_history", { mode: "json" }).$type<{
      ports: number[];
      pending: number;
      /** Legacy custom commands or more ports than we can safely probe. */
      incomplete?: boolean;
    }>(),
    createdAt: integer("created_at", { mode: "timestamp" })
      .notNull()
      .default(sql`(unixepoch())`),
    updatedAt: integer("updated_at", { mode: "timestamp" })
      .notNull()
      .default(sql`(unixepoch())`),
  },
  (table) => [
    uniqueIndex("chat_workspaces_chat_unique").on(table.chatId),
    index("chat_workspaces_app_idx").on(table.appId),
  ],
);

export const security_fix_chats = sqliteTable(
  "security_fix_chats",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    appId: integer("app_id")
      .notNull()
      .references(() => apps.id, { onDelete: "cascade" }),
    reviewChatId: integer("review_chat_id")
      .notNull()
      .references(() => chats.id, { onDelete: "cascade" }),
    // Hash of the normalized finding(s) the fix chat was created for
    findingKey: text("finding_key").notNull(),
    fixChatId: integer("fix_chat_id")
      .notNull()
      .references(() => chats.id, { onDelete: "cascade" }),
    createdAt: integer("created_at", { mode: "timestamp" })
      .notNull()
      .default(sql`(unixepoch())`),
  },
  (table) => [
    unique("security_fix_chats_unique").on(
      table.appId,
      table.reviewChatId,
      table.findingKey,
    ),
    index("security_fix_chats_review_chat_id_idx").on(table.reviewChatId),
    index("security_fix_chats_fix_chat_id_idx").on(table.fixChatId),
  ],
);

/**
 * Where an app deploys to on a Coolify instance.
 *
 * A table rather than columns on `apps` because these are set together and
 * mean nothing apart: a server without a project names nowhere, and an
 * application id without either belongs to no instance. The row existing is
 * what "connected" means, so disconnecting deletes it rather than nulling
 * every field and hoping each writer nulls the same ones.
 *
 * One row is one deployment. The target columns are NOT NULL because the
 * database will not hold a half-configured connection; the rest fill in as a
 * deploy progresses. The API token is instance-wide and lives in settings.
 */
export const coolifyAppConnections = sqliteTable(
  "coolify_app_connections",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    appId: integer("app_id")
      .notNull()
      .references(() => apps.id, { onDelete: "cascade" }),

    /**
     * Where the deployment goes. Coolify addresses a resource by all three:
     * the machine, the grouping, and the lane within it — an app can have a
     * production and a staging copy in one project on one server.
     *
     * The Coolify instance is deliberately not here. Its only handle is the
     * URL, which changes without the instance changing (http to https once a
     * certificate lands, an IP becoming a domain), so keying on it would make
     * every app look moved. These are UUIDs, so they do not collide across
     * instances anyway.
     */
    serverUuid: text("server_uuid").notNull(),
    projectUuid: text("project_uuid").notNull(),
    environmentName: text("environment_name").notNull().default("production"),

    applicationUuid: text("application_uuid"),
    /**
     * What the user asked for, not where the app ended up — that is app_url.
     * Null means no custom domain, so the address is whatever the deploy is
     * entitled to generate. Never write a generated address back here, or the
     * user's "no preference" becomes a stored preference they cannot undo.
     */
    domain: text("domain"),
    appUrl: text("app_url"),
    lastDeployedAt: integer("last_deployed_at", { mode: "timestamp" }),
  },
  (table) => [
    // One row per target rather than per app. Only one is written today, kept
    // that way by the writer rather than by this index, because widening a
    // unique index later is not something this schema's migrations do.
    unique("coolify_app_connections_target_unique").on(
      table.appId,
      table.serverUuid,
      table.projectUuid,
      table.environmentName,
    ),
  ],
);

/**
 * Which Cloudflare Worker a folder of an app deploys to.
 *
 * One row per target, where a target is a folder with a Wrangler config or a
 * Nitro app: an app can deploy several Workers, each with its own rule on
 * Cloudflare. The row existing is what "connected" means, so every column but
 * `workerUrl` is NOT NULL and disconnecting deletes the row. The API token is
 * account-wide and lives in settings.
 */
export const cloudflareAppConnections = sqliteTable(
  "cloudflare_app_connections",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    appId: integer("app_id")
      .notNull()
      .references(() => apps.id, { onDelete: "cascade" }),
    /** Path from the repository root, "" for the root itself. */
    rootDirectory: text("root_directory").notNull(),
    accountId: text("account_id").notNull(),
    workerName: text("worker_name").notNull(),
    /** Cloudflare's immutable id for the Worker; its builds API keys on this. */
    workerTag: text("worker_tag").notNull(),
    /** The rule that deploys this target on each push. */
    triggerUuid: text("trigger_uuid").notNull(),
    /** The workers.dev address, or null when the Worker has that route off. */
    workerUrl: text("worker_url"),
    createdAt: integer("created_at", { mode: "timestamp" })
      .notNull()
      .default(sql`(unixepoch())`),
  },
  (table) => [
    unique("cloudflare_app_connections_target_unique").on(
      table.appId,
      table.rootDirectory,
    ),
    // A Worker holds one script, so two folders deploying to it would
    // overwrite each other on every push. Held here as well as in the handler
    // because the app lock is per app, and two apps can connect at once.
    unique("cloudflare_app_connections_worker_unique").on(
      table.accountId,
      table.workerTag,
    ),
  ],
);

// Define relations
export const appsRelations = relations(apps, ({ many, one }) => ({
  chats: many(chats),
  versions: many(versions),
  securityFixChats: many(security_fix_chats),
  collection: one(appCollections, {
    fields: [apps.collectionId],
    references: [appCollections.id],
  }),
}));

export const appCollectionsRelations = relations(
  appCollections,
  ({ many }) => ({
    apps: many(apps),
  }),
);

export const chatsRelations = relations(chats, ({ many, one }) => ({
  messages: many(messages),
  securityFixReviewMappings: many(security_fix_chats, {
    relationName: "securityFixReviewChat",
  }),
  securityFixChatMappings: many(security_fix_chats, {
    relationName: "securityFixChat",
  }),
  agentThreads: many(agentThreads),
  app: one(apps, {
    fields: [chats.appId],
    references: [apps.id],
  }),
}));

export const agentThreadsRelations = relations(
  agentThreads,
  ({ many, one }) => ({
    chat: one(chats, {
      fields: [agentThreads.chatId],
      references: [chats.id],
    }),
    messages: many(agentMessages),
    activities: many(agentActivities),
  }),
);

export const agentMessagesRelations = relations(agentMessages, ({ one }) => ({
  thread: one(agentThreads, {
    fields: [agentMessages.threadId],
    references: [agentThreads.id],
  }),
}));

export const agentActivitiesRelations = relations(
  agentActivities,
  ({ one }) => ({
    thread: one(agentThreads, {
      fields: [agentActivities.threadId],
      references: [agentThreads.id],
    }),
  }),
);

export const messagesRelations = relations(messages, ({ one }) => ({
  chat: one(chats, {
    fields: [messages.chatId],
    references: [chats.id],
  }),
}));

export const securityFixChatsRelations = relations(
  security_fix_chats,
  ({ one }) => ({
    app: one(apps, {
      fields: [security_fix_chats.appId],
      references: [apps.id],
    }),
    reviewChat: one(chats, {
      fields: [security_fix_chats.reviewChatId],
      references: [chats.id],
      relationName: "securityFixReviewChat",
    }),
    fixChat: one(chats, {
      fields: [security_fix_chats.fixChatId],
      references: [chats.id],
      relationName: "securityFixChat",
    }),
  }),
);

export const language_model_providers = sqliteTable(
  "language_model_providers",
  {
    id: text("id").primaryKey(),
    name: text("name").notNull(),
    api_base_url: text("api_base_url").notNull(),
    env_var_name: text("env_var_name"),
    createdAt: integer("created_at", { mode: "timestamp" })
      .notNull()
      .default(sql`(unixepoch())`),
    updatedAt: integer("updated_at", { mode: "timestamp" })
      .notNull()
      .default(sql`(unixepoch())`),
  },
);

export const language_models = sqliteTable("language_models", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  displayName: text("display_name").notNull(),
  apiName: text("api_name").notNull(),
  builtinProviderId: text("builtin_provider_id"),
  customProviderId: text("custom_provider_id").references(
    () => language_model_providers.id,
    {
      onDelete: "cascade",
    },
  ),
  description: text("description"),
  max_output_tokens: integer("max_output_tokens"),
  context_window: integer("context_window"),
  createdAt: integer("created_at", { mode: "timestamp" })
    .notNull()
    .default(sql`(unixepoch())`),
  updatedAt: integer("updated_at", { mode: "timestamp" })
    .notNull()
    .default(sql`(unixepoch())`),
});

// Define relations for new tables
export const languageModelProvidersRelations = relations(
  language_model_providers,
  ({ many }) => ({
    languageModels: many(language_models),
  }),
);

export const languageModelsRelations = relations(
  language_models,
  ({ one }) => ({
    provider: one(language_model_providers, {
      fields: [language_models.customProviderId],
      references: [language_model_providers.id],
    }),
  }),
);

export const versionsRelations = relations(versions, ({ one }) => ({
  app: one(apps, {
    fields: [versions.appId],
    references: [apps.id],
  }),
}));

// --- MCP (Model Context Protocol) tables ---
export const mcpServers = sqliteTable(
  "mcp_servers",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    name: text("name").notNull(),
    transport: text("transport").notNull(),
    command: text("command"),
    // Store typed JSON for args and environment variables
    args: text("args", { mode: "json" }).$type<string[] | null>(),
    // Legacy plaintext env vars and headers. These remain for unedited
    // rows so older builds can still use their existing configuration;
    // new writes and secret edits clear them in favor of the encrypted
    // columns below, which are what this build reads.
    envJson: text("env_json", { mode: "json" }).$type<Record<
      string,
      string
    > | null>(),
    headersJson: text("headers_json", { mode: "json" }).$type<Record<
      string,
      string
    > | null>(),
    // Env vars and headers encrypted via Electron `safeStorage`, or
    // base64 plaintext where no keyring is available (see
    // encryptSecretMap). Both hold a JSON object of strings.
    envEncrypted: text("env_encrypted"),
    headersEncrypted: text("headers_encrypted"),
    url: text("url"),
    enabled: integer("enabled", { mode: "boolean" })
      .notNull()
      .default(sql`0`),
    // Whether this server requires OAuth. When true, the MCP manager wires
    // an `OAuthClientProvider` into the streamable HTTP transport so the
    // Vercel `@ai-sdk/mcp` `auth()` flow can drive PKCE + refresh.
    oauthEnabled: integer("oauth_enabled", { mode: "boolean" })
      .notNull()
      .default(sql`0`),
    // OAuth state (tokens, expiry, client info). Encrypted via Electron
    // `safeStorage`, or base64 plaintext where no keyring is available
    // (see encryptToString). Read/written only by DyadOAuthClientProvider.
    oauthState: text("oauth_state"),
    // Optional pre-registered OAuth client_id for servers that don't
    // support dynamic client registration (RFC 7591). User-supplied via
    // the add-server UI; left blank for servers that support DCR.
    oauthClientId: text("oauth_client_id"),
    // Optional pre-registered OAuth client_secret for confidential
    // clients. Encrypted via `safeStorage` (base64 plaintext fallback
    // where no keyring exists). Never sent to the renderer.
    oauthClientSecret: text("oauth_client_secret"),
    // Space-separated OAuth scopes requested at the authorize endpoint.
    // Server-defined values; check provider docs. Blank means omit the
    // `scope` parameter entirely so the server applies its own default
    // (rather than us guessing a value that fits a minority of providers).
    oauthScope: text("oauth_scope"),
    // Per-server callback port. Manual (non-DCR) flows pre-register a
    // redirect URI that includes the port, so it must stay stable for
    // those rows. Null falls back to DEFAULT_OAUTH_CALLBACK_PORT.
    oauthCallbackPort: integer("oauth_callback_port"),
    // Slug of the curated catalog entry this server was added from.
    // Null for manually configured servers.
    catalogSlug: text("catalog_slug"),
    // App-scoped plugins experiment. Which apps the default configuration
    // (this row) serves: "all", "selected" (the apps in
    // mcp_server_default_apps), or "none". `enabled` stays the switch older
    // builds read, so it is only true for an "all" plugin that is on; the
    // switch for a plugin whose default is limited lives in `scopedEnabled`.
    // See src/ipc/utils/mcp_plugin_availability.ts.
    defaultScope: text("default_scope").notNull().default("all"),
    scopedEnabled: integer("scoped_enabled", { mode: "boolean" })
      .notNull()
      .default(sql`0`),
    createdAt: integer("created_at", { mode: "timestamp" })
      .notNull()
      .default(sql`(unixepoch())`),
    updatedAt: integer("updated_at", { mode: "timestamp" })
      .notNull()
      .default(sql`(unixepoch())`),
  },
  (table) => [
    // Provenance/dedupe key for catalog adds. SQLite allows multiple
    // NULLs, so manually-configured servers are unaffected.
    uniqueIndex("uniq_mcp_catalog_slug").on(table.catalogSlug),
  ],
);

// The apps a plugin's default configuration serves when its
// `defaultScope` is "selected".
export const mcpServerDefaultApps = sqliteTable(
  "mcp_server_default_apps",
  {
    serverId: integer("server_id")
      .notNull()
      .references(() => mcpServers.id, { onDelete: "cascade" }),
    appId: integer("app_id")
      .notNull()
      .references(() => apps.id, { onDelete: "cascade" }),
  },
  (table) => [
    uniqueIndex("uniq_mcp_server_default_app").on(table.serverId, table.appId),
    index("mcp_server_default_apps_app_idx").on(table.appId),
  ],
);

// App-specific configurations of a plugin (app-scoped plugins experiment).
// Kept out of mcp_servers so builds without the feature never see them:
// they only know the default configuration. The config columns mirror
// mcp_servers; secrets are always stored encrypted.
export const mcpAppConfigs = sqliteTable(
  "mcp_app_configs",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    serverId: integer("server_id")
      .notNull()
      .references(() => mcpServers.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    transport: text("transport").notNull(),
    command: text("command"),
    args: text("args", { mode: "json" }).$type<string[] | null>(),
    envEncrypted: text("env_encrypted"),
    headersEncrypted: text("headers_encrypted"),
    url: text("url"),
    oauthEnabled: integer("oauth_enabled", { mode: "boolean" })
      .notNull()
      .default(sql`0`),
    oauthState: text("oauth_state"),
    oauthClientId: text("oauth_client_id"),
    oauthClientSecret: text("oauth_client_secret"),
    oauthScope: text("oauth_scope"),
    oauthCallbackPort: integer("oauth_callback_port"),
    createdAt: integer("created_at", { mode: "timestamp" })
      .notNull()
      .default(sql`(unixepoch())`),
    updatedAt: integer("updated_at", { mode: "timestamp" })
      .notNull()
      .default(sql`(unixepoch())`),
  },
  (table) => [index("mcp_app_configs_server_idx").on(table.serverId)],
);

// Which apps use which app-specific configuration. `serverId` repeats the
// configuration's plugin so the unique index can guarantee an app uses at
// most one configuration of each plugin.
export const mcpAppConfigApps = sqliteTable(
  "mcp_app_config_apps",
  {
    appConfigId: integer("app_config_id")
      .notNull()
      .references(() => mcpAppConfigs.id, { onDelete: "cascade" }),
    serverId: integer("server_id")
      .notNull()
      .references(() => mcpServers.id, { onDelete: "cascade" }),
    appId: integer("app_id")
      .notNull()
      .references(() => apps.id, { onDelete: "cascade" }),
  },
  (table) => [
    uniqueIndex("uniq_mcp_app_config_plugin_app").on(
      table.serverId,
      table.appId,
    ),
    index("mcp_app_config_apps_config_idx").on(table.appConfigId),
    index("mcp_app_config_apps_app_idx").on(table.appId),
  ],
);

// Tool approvals for app-specific configurations. Each configuration can
// reach a different server or account, so approvals are not shared with
// the default configuration's (mcp_tool_consents).
export const mcpAppConfigToolConsents = sqliteTable(
  "mcp_app_config_tool_consents",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    appConfigId: integer("app_config_id")
      .notNull()
      .references(() => mcpAppConfigs.id, { onDelete: "cascade" }),
    toolName: text("tool_name").notNull(),
    consent: text("consent").notNull().default("ask"), // ask | always | denied
    updatedAt: integer("updated_at", { mode: "timestamp" })
      .notNull()
      .default(sql`(unixepoch())`),
  },
  (table) => [
    unique("uniq_mcp_app_config_consent").on(table.appConfigId, table.toolName),
  ],
);

export const mcpToolConsents = sqliteTable(
  "mcp_tool_consents",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    serverId: integer("server_id")
      .notNull()
      .references(() => mcpServers.id, { onDelete: "cascade" }),
    toolName: text("tool_name").notNull(),
    consent: text("consent").notNull().default("ask"), // ask | always | denied
    updatedAt: integer("updated_at", { mode: "timestamp" })
      .notNull()
      .default(sql`(unixepoch())`),
  },
  (table) => [unique("uniq_mcp_consent").on(table.serverId, table.toolName)],
);

// --- Chat search (FTS5) support tables ---
// Dirty queues for the chat_search_fts index (created in a custom migration —
// drizzle cannot model FTS5 virtual tables). Rows are enqueued by SQLite
// triggers when source rows change and drained by ChatSearchIndexer, which
// builds the searchable text projection in TypeScript. No foreign keys:
// triggers own the row lifecycle, including cleanup on delete.
export const chatSearchDirtyMessages = sqliteTable(
  "chat_search_dirty_messages",
  {
    messageId: integer("message_id").primaryKey(),
  },
);

export const chatSearchDirtyChats = sqliteTable("chat_search_dirty_chats", {
  chatId: integer("chat_id").primaryKey(),
});

// Key/value metadata for the chat-search index (e.g. projection version so a
// policy change can trigger a background rebuild).
export const chatSearchMeta = sqliteTable("chat_search_meta", {
  key: text("key").primaryKey(),
  value: text("value").notNull(),
});

// --- Custom Themes table ---
export const customThemes = sqliteTable("custom_themes", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  name: text("name").notNull(),
  description: text("description"),
  prompt: text("prompt").notNull(),
  createdAt: integer("created_at", { mode: "timestamp" })
    .notNull()
    .default(sql`(unixepoch())`),
  updatedAt: integer("updated_at", { mode: "timestamp" })
    .notNull()
    .default(sql`(unixepoch())`),
});
