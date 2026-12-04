/**
 * Type-Safe IPC Layer
 *
 * This module provides a unified, type-safe interface for all IPC operations.
 * Contracts define the single source of truth for channel names, input schemas,
 * and output schemas. Clients are auto-generated from contracts.
 *
 * @example
 * // Invoke-response pattern
 * const settings = await ipc.settings.getUserSettings();
 * const { app, chatId } = await ipc.app.createApp({ name: "my-app" });
 *
 * // Streaming pattern
 * ipc.chatStream.start(
 *   { chatId: 123, prompt: "Hello" },
 *   { onChunk, onEnd, onError }
 * );
 *
 * // Event subscription pattern
 * const unsubscribe = ipc.events.agent.onTodosUpdate((payload) => {
 *   updateTodoList(payload.todos);
 * });
 */

// =============================================================================
// Contract Exports
// =============================================================================

export { settingsContracts } from "./settings";
export { appContracts } from "./app";
export { chatContracts, chatStreamContract } from "./chat";
export { agentContracts, agentEvents } from "./agent";
export { githubContracts, gitContracts, gitEvents } from "./github";
export {
  connectionFlowContracts,
  connectionFlowEvents,
} from "./connection_flow";
export { mcpContracts } from "./mcp";
export { vercelContracts } from "./vercel";
export { cloudflareContracts } from "./cloudflare";
export { coolifyContracts, coolifyEvents, coolifyEventClient } from "./coolify";
export {
  coolifySetupContracts,
  coolifySetupEvents,
  coolifySetupEventClient,
} from "./coolify_setup";
export type {
  SetupTarget,
  SetupPreflight,
  SetupResult,
  SetupSnapshot,
  SetupStep,
  RevealedCredentials,
} from "./coolify_setup";
export type {
  CoolifyConnection,
  CoolifyDeploySnapshot,
  CoolifyStatus,
  CoolifyDiscovery,
  CoolifyServerInfo,
  CoolifyProjectInfo,
} from "./coolify";
export { supabaseContracts, supabaseEvents } from "./supabase";
export { neonContracts } from "./neon";
export { migrationContracts } from "./migration";
export { systemContracts, systemEvents, systemSendContracts } from "./system";
export {
  versionContracts,
  versionEvents,
  versionEventClient,
  MAX_VERSION_NOTE_LENGTH,
} from "./version";
export { languageModelContracts } from "./language-model";
export { promptContracts } from "./prompts";
export { templateContracts } from "./templates";
export { proposalContracts } from "./proposals";
export { importContracts } from "./import";
export { helpContracts, helpStreamContract } from "./help";
export { capacitorContracts } from "./capacitor";
export { contextContracts } from "./context";
export { upgradeContracts } from "./upgrade";
export { visualEditingContracts } from "./visual-editing";
export { securityContracts } from "./security";
export { miscContracts, miscEvents } from "./misc";
export { freeAgentQuotaContracts } from "./free_agent_quota";
export { freeModelQuotaContracts } from "./free_model_quota";
export { audioContracts } from "./audio";
export { mediaContracts } from "./media";
export {
  imageGenerationContracts,
  imageGenerationEvents,
} from "./image_generation";
export { appBlueprintContracts, appBlueprintEvents } from "./app_blueprint";
export { appCollectionContracts } from "./app_collections";
export { terminalContracts } from "./terminal";
export { testsContracts, testsEvents } from "./tests";
export { userInputContracts, userInputEvents } from "./user_input";
export { firstPromptSendContracts } from "./first_prompt";
export {
  previewViewContracts,
  previewViewEvents,
  previewViewSendContracts,
  PreviewViewBoundsSchema,
} from "./preview_view";
export type {
  PreviewViewBounds,
  PreviewViewNavigationState,
} from "./preview_view";
export {
  windowInfrastructureContracts,
  windowInfrastructureEvents,
} from "./window_infrastructure";
export {
  distributedMachineContracts,
  distributedMachineEvents,
} from "./distributed_machines";

// =============================================================================
// Client Exports
// =============================================================================

export { settingsClient } from "./settings";
export { appClient } from "./app";
export { chatClient, chatStreamClient } from "./chat";
export { agentClient, agentEventClient } from "./agent";
export { githubClient, gitClient, gitEventClient } from "./github";
export { gitlabClient } from "./gitlab";
export {
  connectionFlowClient,
  connectionFlowEventClient,
} from "./connection_flow";
export { mcpClient } from "./mcp";
export { vercelClient } from "./vercel";
export { cloudflareClient } from "./cloudflare";
export { supabaseClient, supabaseEventClient } from "./supabase";
export { neonClient } from "./neon";
export { migrationClient } from "./migration";
export { systemClient, systemEventClient } from "./system";
export { versionClient } from "./version";
export { languageModelClient } from "./language-model";
export { promptClient } from "./prompts";
export { templateClient } from "./templates";
export { proposalClient } from "./proposals";
export { importClient } from "./import";
export { helpClient, helpStreamClient } from "./help";
export { capacitorClient } from "./capacitor";
export { contextClient } from "./context";
export { upgradeClient } from "./upgrade";
export { visualEditingClient } from "./visual-editing";
export { securityClient } from "./security";
export { miscClient, miscEventClient } from "./misc";
export { freeAgentQuotaClient } from "./free_agent_quota";
export { freeModelQuotaClient } from "./free_model_quota";
export { audioClient } from "./audio";
export { mediaClient } from "./media";
export {
  imageGenerationClient,
  imageGenerationEventClient,
} from "./image_generation";
export { appBlueprintClient, appBlueprintEventClient } from "./app_blueprint";
export { appCollectionClient } from "./app_collections";
export { terminalClient } from "./terminal";
export { testsClient, testsEventClient } from "./tests";
export { userInputClient, userInputEventClient } from "./user_input";
export { firstPromptClient } from "./first_prompt";
export {
  previewViewClient,
  previewViewEventClient,
  previewViewSendClient,
} from "./preview_view";
export {
  windowInfrastructureClient,
  windowInfrastructureEventClient,
} from "./window_infrastructure";
export {
  distributedMachineClient,
  distributedMachineEventClient,
} from "./distributed_machines";
export {
  recordingClient,
  recordingContracts,
  recordingEventClient,
  recordingEvents,
} from "./recording";
export { workspaceClient, workspaceContracts } from "./workspace";
export type {
  AppWorkspaceOverview,
  ChatWorkspaceStatus,
  WorkspaceIntegrationPhase,
  WorkspaceValidationCheckDto,
} from "./workspace";

// =============================================================================
// Type Exports
// =============================================================================

// Settings types
export type {
  GetUserSettingsInput,
  GetUserSettingsOutput,
  ProviderApiKeyValidationProvider,
  SetUserSettingsInput,
  SetUserSettingsOutput,
  ValidateProviderApiKeyInput,
  ValidateProviderApiKeyOutput,
} from "./settings";

// App types
export type {
  App,
  DeploymentProvidersInUse,
  CreateAppParams,
  CreateAppResult,
  CopyAppParams,
  EditAppFileReturnType,
  RespondToAppInputParams,
  AppFileSearchResult,
  ChangeAppLocationParams,
  ChangeAppLocationResult,
  ListAppsResponse,
  RenameBranchParams,
  UpdateAppCommandsParams,
} from "./app";

// Chat types
export type {
  Message,
  Chat,
  ComponentSelection,
  FileAttachment,
  ChatAttachment,
  ChatStreamParams,
  ChatResponseChunk,
  ChatResponseEnd,
  UpdateChatParams,
  TokenCountParams,
  TokenCountResult,
  StreamingPatch,
} from "./chat";

export type {
  TerminalOpenParams,
  TerminalOpenResult,
  TerminalDataPayload,
  TerminalExitPayload,
} from "./terminal";

// Agent types
export type {
  AgentTool,
  AgentTodo,
  SubagentPersona,
  SubagentStatus,
  SubagentThreadSummary,
  SubagentMessage,
  SubagentActivity,
  AgentTodosUpdatePayload,
  AgentProblemsUpdatePayload,
  SetAgentToolConsentParams,
  Problem,
  ProblemReport,
} from "./agent";
export { isSubagentAcceptingMessages, isSubagentActive } from "./agent";

// GitHub types
export type {
  GitBranchAppIdParams,
  GitBranchParams,
  CreateGitBranchParams,
  RenameGitBranchParams,
  ListRemoteGitBranchesParams,
  CommitChangesParams,
  UncommittedFile,
  UncommittedFileStatus,
  GetUncommittedFileDiffParams,
  UncommittedFileDiff,
  CloneRepoParams,
  GithubRepository,
} from "./github";

// MCP types
export type {
  McpServer,
  McpAppConfig,
  McpConnectionConfig,
  McpTransport,
  CreateMcpServer,
  McpServerUpdate,
  McpAppConfigUpdate,
  McpTool,
  McpListToolsResult,
  McpToolConsent,
  McpConsentValue,
  SetMcpToolConsentParams,
} from "./mcp";

// Vercel types
export type {
  VercelProject,
  VercelDeployment,
  SaveVercelAccessTokenParams,
  ConnectToExistingVercelProjectParams,
  IsVercelProjectAvailableParams,
  IsVercelProjectAvailableResponse,
  CreateVercelProjectParams,
  GetVercelDeploymentsParams,
  DisconnectVercelProjectParams,
} from "./vercel";

// Cloudflare types
export type {
  CloudflareAccount,
  CloudflareWorkerSummary,
  CloudflareTargetSummary,
  CloudflareConnection,
  CloudflareAppStatus,
  CloudflareDeploymentStatus,
  CloudflareRecentBuild,
  ConnectCloudflareWorkerParams,
  ConnectCloudflareWorkerResult,
} from "./cloudflare";

// Supabase types
export type {
  SupabaseOrganizationInfo,
  SupabaseProject,
  SupabaseBranch,
  DeleteSupabaseOrganizationParams,
  SetSupabaseAppProjectParams,
  ConsoleEntry,
  SupabaseRedeployProgress,
  CreateSupabaseProjectParams,
  SupabaseRegionId,
  SupabaseSelfHostedInstance,
  AddSupabaseSelfHostedInstanceParams,
} from "./supabase";
export {
  SUPABASE_REGIONS,
  DEFAULT_SUPABASE_REGION,
  SUPABASE_PROJECT_NAME_MAX_LENGTH,
  SUPABASE_PROJECT_CREATED_BUT_UNLINKED,
} from "./supabase";

// Neon types
export type {
  NeonProject,
  NeonProjectListItem,
  NeonBranch,
  CreateNeonProjectParams,
  GetNeonProjectParams,
  GetNeonProjectResponse,
  ListNeonProjectsResponse,
  NeonAuthEmailAndPasswordConfig,
  NeonDevelopmentBranchStatus,
} from "./neon";

// Migration types
export type {
  MigrationMigrateParams,
  MigrationMigrateResponse,
} from "./migration";

// System types
export type {
  SystemResourceUsage,
  NodeSystemInfo,
  ManagedNodeInstallProgress,
  SystemDebugInfo,
  SelectNodeFolderResult,
  DoesReleaseNoteExistParams,
  UserBudgetInfo,
  SubscriptionStatus,
  TelemetryEventPayload,
} from "./system";

// Version types
export type {
  Version,
  BranchResult,
  RevertVersionParams,
  RevertVersionResponse,
  VersionChangedFile,
  CheckoutVersionResponse,
  RestoreToMessageParams,
  RestoreToMessageResponse,
  RestoreToMessageEligibility,
  IsolatedRestoreTargetKeyDto,
  VersionCommandResult,
} from "./version";

// Language model types
export type {
  LanguageModelProvider,
  LanguageModel,
  LocalModel,
  CreateCustomLanguageModelProviderParams,
  CreateCustomLanguageModelParams,
  UpdateCustomLanguageModelParams,
} from "./language-model";

// Prompt types
export type {
  PromptDto,
  CreatePromptParamsDto,
  UpdatePromptParamsDto,
} from "./prompts";

// Template types
export type {
  Template,
  Theme,
  SetAppThemeParams,
  GetAppThemeParams,
  CustomTheme,
  CreateCustomThemeParams,
  UpdateCustomThemeParams,
  DeleteCustomThemeParams,
  ThemeGenerationMode,
  ThemeGenerationModel,
  ThemeGenerationModelOption,
  ThemeInputSource,
  CrawlStatus,
  GenerateThemePromptParams,
  GenerateThemePromptResult,
  GenerateThemeFromUrlParams,
  SaveThemeImageParams,
  SaveThemeImageResult,
  CleanupThemeImagesParams,
} from "./templates";

// Proposal types
export type { ProposalResult, ApproveProposalResult } from "./proposals";

// Import types
export type { ImportAppParams, ImportAppResult } from "./import";

// Help types
export type { HelpChatStartParams } from "./help";

// Context types
export type { ContextPathResults, AppChatContext } from "./context";

// Upgrade types
export type { AppUpgrade } from "./upgrade";

// Visual editing types
export type {
  VisualEditingChange,
  ApplyVisualEditingChangesParams,
  AnalyseComponentParams,
} from "./visual-editing";

// Security types
export type { SecurityReviewResult } from "./security";

// Misc types
export type {
  SessionDebugBundle,
  DeepLinkData,
  AppOutput,
  EnvVar,
} from "./misc";

// Free agent quota types
export type { FreeAgentQuotaStatus } from "./free_agent_quota";
export type { FreeModelQuotaStatus } from "./free_model_quota";

// Pro types
export type { TranscribeAudioParams, TranscribeAudioResult } from "./audio";

// Media types
export type {
  MediaFile,
  RenameMediaFileParams,
  DeleteMediaFileParams,
  MoveMediaFileParams,
} from "./media";

// Image generation types
export type {
  ImageThemeMode,
  ImageGenerationResultView,
  ImageGenerationOperationOutcome,
} from "./image_generation";

// Tests types
export type {
  TestSpec,
  TestCase,
  TestRunStatus,
  TestResult,
  TestCaseResult,
  RunAppTestsResult,
  TestIsolation,
  TestOutputPayload,
} from "./tests";
export type {
  UserInputDescriptorPayload,
  UserInputResponsePayload,
  PendingUserInputPayload,
} from "./user_input";

// Recording types
export type {
  RecordingAuth,
  StartRecordingResult,
  RecordingSetupProgressPayload,
  RecordingEndedPayload,
  RecordingDraftConsumedPayload,
} from "./recording";

// App blueprint types
export type {
  AppBlueprintVisual,
  AppBlueprintData,
  AppBlueprintUpdatePayload,
  AppBlueprintVisualsUpdatePayload,
  AppBlueprintApprovePayload,
  AppBlueprintFieldEditPayload,
  AppBlueprintApprovedPayload,
} from "./app_blueprint";

// =============================================================================
// Schema Exports (for validation in handlers/components)
// =============================================================================

export {
  AppSchema,
  CreateAppParamsSchema,
  CreateAppResultSchema,
  AppFileSearchResultSchema,
} from "./app";

export {
  MessageSchema,
  ChatSchema,
  ChatAttachmentSchema,
  ChatStreamParamsSchema,
  ChatResponseEndSchema,
} from "./chat";

export {
  AgentTodoSchema,
  AgentTodosUpdateSchema,
  AgentToolSchema,
} from "./agent";

export { SubscriptionStatusSchema, UserBudgetInfoSchema } from "./system";

// =============================================================================
// Aggregated IPC Client
// =============================================================================

import { settingsClient } from "./settings";
import { appClient } from "./app";
import { chatClient, chatStreamClient } from "./chat";
import { agentClient, agentEventClient } from "./agent";
import { githubClient, gitClient, gitEventClient } from "./github";
import {
  connectionFlowClient,
  connectionFlowEventClient,
} from "./connection_flow";
import { mcpClient } from "./mcp";
import { vercelClient } from "./vercel";
import { gitlabClient } from "./gitlab";
import { cloudflareClient } from "./cloudflare";
import { coolifyClient, coolifyEventClient } from "./coolify";
import { coolifySetupClient, coolifySetupEventClient } from "./coolify_setup";
import { supabaseClient, supabaseEventClient } from "./supabase";
import { neonClient } from "./neon";
import { migrationClient } from "./migration";
import { systemClient, systemEventClient } from "./system";
import { versionClient } from "./version";
import { languageModelClient } from "./language-model";
import { promptClient } from "./prompts";
import { templateClient } from "./templates";
import { proposalClient } from "./proposals";
import { importClient } from "./import";
import { helpClient, helpStreamClient } from "./help";
import { capacitorClient } from "./capacitor";
import { contextClient } from "./context";
import { upgradeClient } from "./upgrade";
import { visualEditingClient } from "./visual-editing";
import { securityClient } from "./security";
import { miscClient, miscEventClient } from "./misc";
import { freeAgentQuotaClient } from "./free_agent_quota";
import { freeModelQuotaClient } from "./free_model_quota";
import { audioClient } from "./audio";
import { mediaClient } from "./media";
import {
  imageGenerationClient,
  imageGenerationEventClient,
} from "./image_generation";
import { appBlueprintClient, appBlueprintEventClient } from "./app_blueprint";
import { appCollectionClient } from "./app_collections";
import { terminalClient } from "./terminal";
import { testsClient, testsEventClient } from "./tests";
import { recordingClient, recordingEventClient } from "./recording";
import { workspaceClient } from "./workspace";
import { userInputClient, userInputEventClient } from "./user_input";
import { firstPromptClient } from "./first_prompt";
import {
  previewViewClient,
  previewViewEventClient,
  previewViewSendClient,
} from "./preview_view";
import {
  windowInfrastructureClient,
  windowInfrastructureEventClient,
} from "./window_infrastructure";
import {
  distributedMachineClient,
  distributedMachineEventClient,
} from "./distributed_machines";

/**
 * Unified IPC client with all domains organized by namespace.
 *
 * @example
 * // Settings
 * const settings = await ipc.settings.getUserSettings();
 *
 * // App management
 * const app = await ipc.app.getApp(appId);
 *
 * // Chat operations
 * const chat = await ipc.chat.getChat(chatId);
 *
 * // Streaming
 * ipc.chatStream.start(params, callbacks);
 *
 * // Event subscriptions
 * ipc.events.agent.onTodosUpdate(handler);
 */
export const ipc = {
  // Core domains
  settings: settingsClient,
  app: appClient,
  chat: chatClient,
  agent: agentClient,

  // Streaming clients
  chatStream: chatStreamClient,
  helpStream: helpStreamClient,

  // Integrations
  github: githubClient,
  git: gitClient,
  connectionFlow: connectionFlowClient,
  mcp: mcpClient,
  vercel: vercelClient,
  gitlab: gitlabClient,
  cloudflare: cloudflareClient,
  coolify: coolifyClient,
  coolifySetup: coolifySetupClient,
  supabase: supabaseClient,
  neon: neonClient,
  migration: migrationClient,

  // Features
  system: systemClient,
  version: versionClient,
  languageModel: languageModelClient,
  prompt: promptClient,
  template: templateClient,
  proposal: proposalClient,
  import: importClient,
  help: helpClient,
  capacitor: capacitorClient,
  context: contextClient,
  upgrade: upgradeClient,
  visualEditing: visualEditingClient,
  security: securityClient,
  misc: miscClient,
  freeAgentQuota: freeAgentQuotaClient,
  freeModelQuota: freeModelQuotaClient,
  audio: audioClient,
  media: mediaClient,
  appBlueprint: appBlueprintClient,
  appCollection: appCollectionClient,
  terminal: terminalClient,
  tests: testsClient,
  recording: recordingClient,
  workspace: workspaceClient,
  userInput: userInputClient,
  firstPrompt: firstPromptClient,
  windowInfrastructure: windowInfrastructureClient,
  distributedMachine: distributedMachineClient,
  imageGeneration: imageGenerationClient,
  previewView: {
    ...previewViewClient,
    setBounds: previewViewSendClient.setBounds,
    setOverlayActive: previewViewSendClient.setOverlayActive,
  },

  // Event clients for main->renderer pub/sub
  events: {
    agent: agentEventClient,
    git: gitEventClient,
    connectionFlow: connectionFlowEventClient,
    supabase: supabaseEventClient,
    system: systemEventClient,
    misc: miscEventClient,
    appBlueprint: appBlueprintEventClient,
    tests: testsEventClient,
    userInput: userInputEventClient,
    coolify: coolifyEventClient,
    coolifySetup: coolifySetupEventClient,
    imageGeneration: imageGenerationEventClient,
    windowInfrastructure: windowInfrastructureEventClient,
    distributedMachine: distributedMachineEventClient,
    recording: recordingEventClient,
    previewView: previewViewEventClient,
  },
} as const;
