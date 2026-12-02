import { z } from "zod";
import {
  defineContract,
  createClient,
  createEventClient,
  defineEvent,
} from "../contracts/core";
import { SafeGitRefSchema } from "../../shared/git_refs";

// =============================================================================
// Version Schemas
// =============================================================================

export const VersionSchema = z.object({
  oid: z.string(), // commit hash
  message: z.string(),
  timestamp: z.number(),
  dbTimestamp: z.string().nullable().optional(),
  isFavorite: z.boolean(),
  note: z.string().nullable(),
  /**
   * The chat worktree that added this version (its squash, or a checkpoint
   * from before squashing), from the commit's `Dyad-*` trailers. Null for
   * versions made in the app's own folder.
   */
  workspace: z
    .object({
      branch: z.string(),
      chatId: z.number().nullable(),
      chatTitle: z.string().nullable(),
    })
    .nullable()
    .optional(),
  /** Assistant messages whose turns this version contains. */
  turnMessageIds: z.array(z.number()).optional(),
});

export type Version = z.infer<typeof VersionSchema>;

export const BranchResultSchema = z.object({
  branch: z.string(),
});

export type BranchResult = z.infer<typeof BranchResultSchema>;

export const CurrentChatMessageIdSchema = z.object({
  chatId: z.number(),
  messageId: z.number(),
});

export const RevertVersionParamsSchema = z.object({
  appId: z.number(),
  previousVersionId: z.string(),
  expectedHeadOid: z.string().optional(),
  currentChatMessageId: CurrentChatMessageIdSchema.optional(),
  targetBranchName: z
    .string()
    .refine(
      (v) => !v.startsWith("-"),
      "targetBranchName must not start with '-'",
    )
    .optional(),
});

export type RevertVersionParams = z.infer<typeof RevertVersionParamsSchema>;

export const VersionCommandResultSchema = z.object({
  repositoryOutcome: z.enum(["target-applied", "unchanged"]),
  notification: z
    .object({
      kind: z.enum(["success", "warning"]),
      message: z.string(),
    })
    .nullable(),
  runtimeAction: z.enum(["none", "restart"]),
  affectedChatId: z.number().nullable(),
  createdChatId: z.number().nullable(),
});

export type VersionCommandResult = z.infer<typeof VersionCommandResultSchema>;
export type RevertVersionResponse = VersionCommandResult;

export const CheckoutVersionParamsSchema = z.discriminatedUnion("purpose", [
  z.object({
    purpose: z.literal("preview"),
    appId: z.number(),
    versionId: SafeGitRefSchema,
  }),
  z.object({
    purpose: z.literal("return"),
    appId: z.number(),
    branch: SafeGitRefSchema,
  }),
]);

export const VersionChangeTypeSchema = z.enum(["added", "modified", "deleted"]);

export const VersionChangedFileSchema = z.object({
  path: z.string(),
  type: VersionChangeTypeSchema,
  oldContent: z.string(), // "" when added (or old side absent/binary)
  newContent: z.string(), // "" when deleted (or new side absent/binary)
});

export type VersionChangedFile = z.infer<typeof VersionChangedFileSchema>;

export const GetVersionChangesParamsSchema = z.object({
  appId: z.number(),
  // Must be a hex commit SHA. This is appended as a positional argument to
  // native `git diff-tree`/`cat-file`; constraining it to hex characters
  // prevents a dash-prefixed value from being interpreted as a git option.
  versionId: z
    .string()
    .regex(/^[0-9a-fA-F]{4,64}$/, "versionId must be a hex commit SHA"),
});

export const CheckoutVersionResponseSchema = VersionCommandResultSchema;
export type CheckoutVersionResponse = VersionCommandResult;

const CommitHashSchema = z
  .string()
  .regex(/^[a-f0-9]{40,64}$/i, "versionId must be a full hex commit SHA");
export const MAX_VERSION_NOTE_LENGTH = 10_000;

export const SetVersionFavoriteParamsSchema = z.object({
  appId: z.number(),
  versionId: CommitHashSchema,
  isFavorite: z.boolean(),
});

export const SetVersionNoteParamsSchema = z.object({
  appId: z.number(),
  versionId: CommitHashSchema,
  note: z.string().max(MAX_VERSION_NOTE_LENGTH).nullable(),
});

export const VersionMetadataResultSchema = z.object({
  oid: z.string(),
  isFavorite: z.boolean(),
  note: z.string().nullable(),
});

/**
 * What a restore of an isolated chat's code was confirmed against: the
 * branch, its tip, the squash that landed the message's turn, and the
 * version (or rebuilt tree) restored to. The restore refuses when any of
 * these changed, so the user confirms the impact again. The version-preview
 * intent codec validates the same key with this schema.
 */
export const IsolatedRestoreTargetKeySchema = z
  .object({
    branch: SafeGitRefSchema,
    tip: z.string().regex(/^[a-f0-9]{40,64}$/i),
    squash: z.string().regex(/^[a-f0-9]{40,64}$/i),
    target: z.string().regex(/^[a-f0-9]{40,64}$/i),
  })
  .strict();
export type IsolatedRestoreTargetKeyDto = z.infer<
  typeof IsolatedRestoreTargetKeySchema
>;

/**
 * Whether "Restore code & fork chat" can restore the app's code to just
 * before a user message, and what it would change. `shared`: the message's
 * changes were made in the app's own folder, and the ordinary restore
 * applies. `isolated`: they reached the branch from a worktree, so the whole
 * app goes back to just before they landed.
 */
export const RestoreToMessageEligibilitySchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("shared") }).strict(),
  z.object({ kind: z.literal("unavailable"), reason: z.string() }).strict(),
  z
    .object({
      kind: z.literal("isolated"),
      key: IsolatedRestoreTargetKeySchema,
      /** Earlier responses merged with this one that the restore keeps. */
      keptTurnCount: z.number().int().nonnegative(),
      /**
       * The prompts of those responses (first line), oldest first, when
       * their messages still exist.
       */
      keptPrompts: z.array(z.string()),
      /** Responses merged with this one (it included) that roll back. */
      droppedTurnCount: z.number().int().nonnegative(),
      /** Commits on the branch after that merge, all rolled back. */
      laterCommitCount: z.number().int().nonnegative(),
      /** Of those, commits from other chats or made outside Dyad. */
      laterOtherCommitCount: z.number().int().nonnegative(),
      /**
       * The version is rebuilt from part of a merge, so it is checked
       * (install, type-check, build, tests) before the restore.
       */
      rebuilt: z.boolean(),
      /**
       * How the app's Neon database is restored: to the version's own
       * snapshot, not at all (none was recorded, or the version is rebuilt),
       * or null when the app has no Neon database.
       */
      database: z.enum(["restored", "code-only"]).nullable(),
    })
    .strict(),
]);
export type RestoreToMessageEligibility = z.infer<
  typeof RestoreToMessageEligibilitySchema
>;

export const RestoreToMessageParamsSchema = z.object({
  // Constrain to positive integers: these are autoIncrement primary keys, so
  // negative, zero, and float values are always invalid and should fail fast
  // with a descriptive error rather than silently matching no row.
  appId: z.number().int().positive(),
  chatId: z.number().int().positive(),
  messageId: z.number().int().positive(),
  // When true (the default), the codebase (and database, if applicable) is
  // reverted to the version before this message in addition to forking the
  // chat. When false, only the chat is forked and the codebase is left as-is.
  restoreCodebase: z.boolean().optional(),
  // When invoked while the Version pane is previewing a historical commit,
  // HEAD is detached. The renderer passes the branch it will return to so
  // fork-only chats can be anchored to the live branch instead of the preview.
  targetBranchName: z
    .string()
    .refine(
      (v) => !v.startsWith("-"),
      "targetBranchName must not start with '-'",
    )
    .optional(),
  // Required to restore an isolated chat's code: the impact the user
  // confirmed (see `IsolatedRestoreTargetKeySchema`).
  expectedIsolatedTarget: IsolatedRestoreTargetKeySchema.optional(),
  // The version-preview operation running this restore. It is recorded on
  // the forked chat so a restore resumed after a restart finds its fork.
  operationId: z.string().min(1).max(256).optional(),
});

export type RestoreToMessageParams = z.infer<
  typeof RestoreToMessageParamsSchema
>;

export const RestoreToMessageResponseSchema = VersionCommandResultSchema;

export type RestoreToMessageResponse = z.infer<
  typeof RestoreToMessageResponseSchema
>;

export const VersionPreviewPresentationResultSchema = z
  .object({
    operationId: z.string(),
    appId: z.number().int().positive(),
    notification: z
      .object({
        kind: z.enum(["success", "warning", "error"]),
        message: z.string(),
      })
      .nullable(),
    affectedChatId: z.number().int().positive().nullable(),
    createdChatId: z.number().int().positive().nullable(),
  })
  .strict();

// =============================================================================
// Version Contracts
// =============================================================================

export const versionContracts = {
  acquirePreviewWindowInterest: defineContract({
    channel: "version-preview:acquire-window-interest",
    input: z.object({ appId: z.number().int().positive() }).strict(),
    output: z.object({ acquired: z.boolean() }).strict(),
  }),

  restorePreviewWindowInterest: defineContract({
    channel: "version-preview:restore-window-interest",
    input: z.object({ appId: z.number().int().positive() }).strict(),
    output: z.object({ acquired: z.boolean() }).strict(),
  }),

  releasePreviewWindowInterest: defineContract({
    channel: "version-preview:release-window-interest",
    input: z
      .object({
        appId: z.number().int().positive(),
        operationId: z.string().min(1),
        exit: z.discriminatedUnion("type", [
          z.object({ type: z.literal("close") }).strict(),
          z
            .object({
              type: z.literal("switch-app"),
              nextAppId: z.number().int().positive().nullable(),
            })
            .strict(),
        ]),
      })
      .strict(),
    output: z.object({ cleanupStarted: z.boolean() }).strict(),
  }),

  listVersions: defineContract({
    channel: "list-versions",
    input: z.object({ appId: z.number(), ref: SafeGitRefSchema.optional() }),
    output: z.array(VersionSchema),
  }),

  getVersionChanges: defineContract({
    channel: "get-version-changes",
    input: GetVersionChangesParamsSchema,
    output: z.array(VersionChangedFileSchema),
  }),

  setVersionFavorite: defineContract({
    channel: "set-version-favorite",
    input: SetVersionFavoriteParamsSchema,
    output: VersionMetadataResultSchema,
    invalidates: (input) => [{ family: "versions", appId: input.appId }],
  }),

  setVersionNote: defineContract({
    channel: "set-version-note",
    input: SetVersionNoteParamsSchema,
    output: VersionMetadataResultSchema,
    invalidates: (input) => [{ family: "versions", appId: input.appId }],
  }),

  getCurrentBranch: defineContract({
    channel: "get-current-branch",
    input: z.object({ appId: z.number() }),
    output: BranchResultSchema,
  }),

  getRestoreToMessageEligibility: defineContract({
    channel: "version:get-restore-to-message-eligibility",
    input: z
      .object({
        appId: z.number().int().positive(),
        chatId: z.number().int().positive(),
        messageId: z.number().int().positive(),
        // The branch a detached Version History preview returns to.
        targetBranchName: SafeGitRefSchema.optional(),
      })
      .strict(),
    output: RestoreToMessageEligibilitySchema,
  }),
} as const;

// =============================================================================
// Version Client
// =============================================================================

export const versionClient = createClient(versionContracts);

export const versionEvents = {
  previewResult: defineEvent({
    channel: "version-preview:result",
    payload: VersionPreviewPresentationResultSchema,
  }),
} as const;

export const versionEventClient = createEventClient(versionEvents);
