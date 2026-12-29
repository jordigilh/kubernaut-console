// Public API entry point
export { KubernautChat } from "./components/KubernautChat";
export type { KubernautChatProps } from "./components/KubernautChat";

// Providers
export {
  AuthContext,
  useAuth,
  AuthenticationRequiredError,
  AuthenticationSupersededError,
  AuthenticationUnavailableError,
  isAuthenticationRejectionMessage,
  isAuthenticationRejectionStatus,
} from "./providers/auth";
export type { KubernautAuthProvider, KubernautUser, AuthContextValue, AuthLifecycle } from "./providers/auth";
export { ConfigContext, useConfig } from "./providers/config";
export type { KubernautConfig, FetchFn } from "./providers/config";
export { BackendContractUnavailableError, CONSOLE_CONTRACT_PATH, isValidBackendIncarnation, readBackendIncarnation } from "./lib/backend-contract";

// Components (for advanced composition)
// #294 (ADR-011): the public `ChatContainer` standalone entry point was
// removed with the deprecated standalone chat path; the conversation surface
// is the shared owner/presenter pair mounted by KubernautChat.
// #238 + #358 (fresh-eyes round 5): the conversation-surface seam (context,
// phases, gate contract, boundary). The presenter-swap predicates and the
// bridge went with the retired single-chat page (ADR-014).
export {
  ChatSurface,
  ChatSurfaceContext,
  ChatOwnerBoundary,
  bindingQualifiesRoute,
  useChatSurface,
} from "./components/chat-surface";
export type {
  ChatConversationIdentity,
  ChatSurfacePhase,
  ChatSurfaceValue,
  QualifiedConversationBinding,
  WorkspaceConversationHost,
} from "./components/chat-surface";
// #373 cutover (ADR-014 Rev 1): the host seam lands in the barrel — the
// provider/seat/types the #382 wiring module deliberately withheld "until
// #373 lands the provider/seat/types together". The retired
// InvestigationDockProvider/useInvestigationDock exports and the legacy
// presenter-swap predicates (matchesLiveConversation & co.) went with the
// dock composition.
export {
  InvestigationChatHostProvider,
  ChatSurfacePanelSeat,
  useInvestigationChatHost,
} from "./components/InvestigationChatHost";
export type { InvestigationChatHostProps, InvestigationChatHostValue, SessionDescriptor } from "./components/InvestigationChatHost";
// #403 (variant C1): the global banner identity + sign-out chip — the
// single sign-out affordance for every console screen.
export { GlobalIdentityChip } from "./components/GlobalIdentityChip";
export { chatContainerPresenter } from "./components/chat-surface-chat-container-wiring";
export type { ChatSurfacePresenterComponents } from "./components/chat-surface-presenter-seam";
// #373 cutover: the investigation route bridge — the upward seam between
// the routed console (ConsoleApp) and the chat-surface host mount point.
export {
  InvestigationRouteBridgeProvider,
  useInvestigationRouteBridge,
  useInvestigationRouteBridgeState,
} from "./components/chat-surface-route-bridge";
export type { InvestigationRouteBridge } from "./components/chat-surface-route-bridge";
export { ErrorBoundary } from "./components/ErrorBoundary";
export { AgentBubble } from "./components/AgentBubble";
export { UserBubble } from "./components/UserBubble";
export { WorkflowCards } from "./components/WorkflowCards";
export { ApprovalCard } from "./components/ApprovalCard";
export type { ApprovalAcceptance } from "./components/ApprovalCard";
export { ApprovalConsole } from "./components/ApprovalConsole";
export { ApprovalDecisionConfirmation } from "./components/ApprovalDecisionConfirmation";
export { ApprovalReadStatePanel } from "./components/ApprovalReadState";
export { ConsoleShell, ReadStatePanel } from "./console/foundation";
export { createConsoleApiClient, consoleApiGet } from "./console/rest-client/client";
export type { ConsoleApiClient, ConsoleApiClientOptions, ConsoleApiResult, ConsoleGetPath } from "./console/rest-client/client";
export { FixtureApprovalWorkspace } from "./console/fixture-approval";
export type { ConsoleShellProps, ConsoleReadState, ReadProvenance, ReadStatus } from "./console/foundation";
export { navigationFor, screenIds } from "./console/registry";
export type { NavigationId, NavigationItem, ScreenId, Topology } from "./console/registry";
export { parseConsoleRoute, formatConsoleRoute, sectionForScreen, sectionScreens } from "./console/routes";
export type { ConsoleRoute, ConsoleScreenId } from "./console/routes";
export { useConsoleRoute } from "./console/use-console-route";
export type { ConsoleLocation, UseConsoleRouteResult } from "./console/use-console-route";
export { plainClick } from "./console/plain-click";
export { NotLiveReadyScreen, ConsoleRouteNotFound } from "./console/console-screens";
export type { ChatSlot } from "./console/console-screens";
export { ClustersPage } from "./console/clusters-page";
export type { ClustersPageProps } from "./console/clusters-page";
export { readFleetClusters, createClustersRead, CLUSTERS_LIST_PATH, emptyClustersReadData } from "./console/clusters-read";
export type { ClustersReadOutcome, ClustersReadFactoryOptions, FleetClustersRequest } from "./console/clusters-read";
export { screenHeadings, screenReadinessReasons } from "./console/screen-content";
export { FixtureInvestigations } from "./console/fixture-investigations";
export type { FixtureInvestigationsProps } from "./console/fixture-investigations";
// #171: production Investigations screens + live recorded-investigation reads.
export { InvestigationsPage } from "./console/investigations-page";
export type { InvestigationsPageProps, InvestigationsReadService } from "./console/investigations-page";
export { createInvestigationsRead, createInvestigationsReadService, INVESTIGATIONS_UPSTREAM_ISSUE, INVESTIGATIONS_CASES_PATH, validCaseReference } from "./console/investigations-read";
export { fenceInvestigationsReadService } from "./lib/investigations-auth-fence";
export type { FencedInvestigationsReadService } from "./lib/investigations-auth-fence";
export { notifyAuthLifecycleChanged, subscribeAuthLifecycleNotifications } from "./lib/auth-notifications";
export type { InvestigationsReadFactoryOptions, InvestigationListRead, InvestigationCaseRead, InvestigationCaseRow, InvestigationCaseRecord, InvestigationTargetScope, InvestigationAlertScope, InvestigationAlertSummary, InvestigationWorkspaceRead } from "./console/investigations-read";
export { FixtureWorkflows } from "./console/fixture-workflows";
export type { FixtureWorkflowsProps, FixtureWorkflowScreen } from "./console/fixture-workflows";
// #319: production Executions screens + live executions family reads
// (the post-#315 adapter unfreeze's first candidate).
export { ExecutionsPage, ExecutionHistoryDetailPage, VerificationPage } from "./console/executions-page";
export type { ExecutionsPageProps, ExecutionHistoryDetailPageProps, VerificationPageProps } from "./console/executions-page";
export { createExecutionHistoryRead, createExecutionHistoryReadService, EXECUTION_HISTORY_LIST_PATH } from "./console/execution-history-read";
export type { ExecutionHistoryReadFactoryOptions, ExecutionHistoryReadService, HistoryListRequest, HistoryDetailScope, ExecutionHistoryListRead, ExecutionHistoryDetailRead, ExecutionHistoryRow, ExecutionHistoryWindow, ExecutionHistoryVerification, ExecutionHistoryWorkflowRef, ExecutionHistoryTarget, ExecutionHistoryPhaseStep, ExecutionHistoryFailure, ExecutionHistoryRowError, ExecutionHistoryLifecycle, ExecutionHistoryApplication, ExecutionHistoryAssessment, ExecutionHistoryComponentScore, ExecutionHistoryHash, ExecutionHistorySignal } from "./console/execution-history-read";
export { createExecutionsRead, createExecutionsReadService, EXECUTIONS_LIST_PATH, validExecutionReference } from "./console/executions-read";
export type { ExecutionsReadFactoryOptions, ExecutionsReadService, ExecutionListRead, ExecutionRead, ExecutionRow, ExecutionRecord, ExecutionWorkflowRef, ExecutionTarget, ExecutionFailure, ExecutionVerificationRead, ExecutionVerificationRecord, ExecutionVerificationLifecycle, ExecutionApplication, ExecutionAssessment, ExecutionComponentScore, ExecutionHashComponent, ExecutionEffectiveness, VerificationTargetRef } from "./console/executions-read";
// #113: production-route Workflows catalog presentation reading the
// kubernaut#2751 REST contract.
export { WorkflowsPage } from "./console/workflows-page";
export type { WorkflowsPageProps } from "./console/workflows-page";
export { createHttpWorkflowsReadAdapter, createWorkflowsRead, WORKFLOW_STATUS_VALUES } from "./console/workflows-read";
export type { WorkflowsReadAdapter, WorkflowsReadFactoryOptions, WorkflowRecord, WorkflowListResult, WorkflowDetailResult, WorkflowActionType, WorkflowStatus, WorkflowReadProvenance } from "./console/workflows-read";
export { FixtureScope } from "./console/fixture-scope";
export type { FixtureScopeProps, FixtureScopeScreen } from "./console/fixture-scope";
// #172: production-route Managed Resources presentation reading the
// kubernaut#2584 inventory contract.
export { ResourcesPage } from "./console/resources-page";
export type { ResourcesPageProps } from "./console/resources-page";
export { readManagedResources, createManagedResourcesRead, wireResource, MANAGED_RESOURCES_PATH } from "./console/resources-read";
export type { ManagedResourceRecord, ManagedScopeRecord, ResourcesRequest, ResourcesReadOutcome, ResourcesReadData, ResourcesListData, ResourcesReadFactoryOptions } from "./console/resources-read";
// #173: production-route scope-policy and policies-hub presentation reading
// the kubernaut#2584 policy-scope contract.
export { PolicyScopePage } from "./console/policies-scope-page";
export type { PolicyScopePageProps } from "./console/policies-scope-page";
export { PoliciesHubScreen } from "./console/policies-hub";
export type { PoliciesHubProps } from "./console/policies-hub";
export { readPolicyScope, createPolicyScopeRead, POLICY_SCOPE_PATH } from "./console/policy-scope-read";
export type { PolicyScopeItemRecord, PolicyMetadataRecord, HistoricalEvaluationRecord, PolicyScopeRequest, PolicyScopeReadOutcome, PolicyScopeListData, PolicyScopeReadFactoryOptions } from "./console/policy-scope-read";
// #173: production-route two-engine policy context reading the
// kubernaut#2772/DD-AF-021 contract, and the read-only administration and
// settings ownership screens.
export { PolicyContextScreen } from "./console/policy-context-page";
export type { PolicyContextPageProps } from "./console/policy-context-page";
export { readPolicyContext, createPolicyContextRead, POLICY_CONTEXT_PATH } from "./console/policy-context-read";
export type { PolicyContextData, PolicyContextReadOutcome, PolicyContextReadFactoryOptions, PolicyContextEvaluationRecord, PolicyContextThresholdRecord, PolicyEngineContextRecord, PolicyEngineHealthRecord } from "./console/policy-context-read";
export { AdministrationScreen } from "./console/administration-page";
export type { AdministrationPageProps } from "./console/administration-page";
export { SettingsConsoleScreen, SettingsAccessScreen } from "./console/settings-screens";
export type { SettingsConsoleScreenProps, SettingsAccessScreenProps, AccessContextRecord, AccessContextReadOutcome } from "./console/settings-screens";
// #171 remaining scope: the operational Overview screen — the composition
// design over the existing qualified per-surface reads.
export { OverviewScreen } from "./console/overview-page";
export type { OverviewPageProps } from "./console/overview-page";
export { FixtureGovernance } from "./console/fixture-governance";
export type { FixtureGovernanceProps, FixtureGovernanceScreen, FixtureGovernanceCapability } from "./console/fixture-governance";
export { AuditTrailScreen, AuditEventScreen } from "./console/audit-screen";
export type { AuditEventRecord, AuditLifecycleRecord, AuditListRead, AuditEventRead } from "./console/audit-screen";
export { AuditTrailLiveScreen, AuditEventLiveScreen } from "./console/audit-live";
export { createAuditLifecycleAdapter } from "./console/audit-adapter";
export type { AuditLifecycleAdapter, AuditLifecycleAdapterOptions, AuditLifecyclePageRead } from "./console/audit-adapter";
export { consoleScreenRenderers } from "./console/screen-renderers";
export type { ConsoleScreenRenderer, ConsoleScreenContext } from "./console/screen-renderers";
export { auditPhaseOrder, groupAuditEventsByPhase } from "./console/audit-phases";
export type { AuditPhase, AuditPhaseGroup } from "./console/audit-phases";
export { RCACard } from "./components/RCACard";
export { VerificationTimer } from "./components/VerificationTimer";
export { InvestigationContext } from "./components/InvestigationContext";
export { ThinkingPanel } from "./components/ThinkingPanel";
export { WelcomeState } from "./components/WelcomeState";

// Hooks
// #294 (ADR-011): the public no-argument `useChat` hook (legacy tab-global
// sessionStorage persistence) was removed with the deprecated standalone
// chat path; the conversation runs on the owner seam inside KubernautChat.
export { useUser } from "./hooks/useUser";
export { ApprovalsPage } from "./pages/ApprovalsPage";
export { ApprovalReviewPage } from "./pages/ApprovalReviewPage";
export { ApprovalConfidencePanel } from "./components/ApprovalConfidencePanel";
export {
  FIXTURE_REVIEWER,
  createApprovalFixtureAdapter,
  formatApprovalTimestamp,
  formatConfidenceLevel,
  formatConfidenceScore,
  formatNotSupplied,
  formatTarget,
  formatUnknown,
} from "./lib/approval-review";
export { createApprovalLiveAdapter, normalizeDisplayName } from "./lib/approval-live";
export { ApprovalsSessionManager, createSingleFlightAuthProvider } from "./lib/approvals-session";

// Types
export type {
  ChatMessage,
  RCAData,
  WorkflowOption,
  ApprovalRequest,
  ApprovalResolution,
  AlignmentFinding,
  AlignmentVerdict,
  VerificationStep,
  VerificationStepName,
  VerificationStepStatus,
  TargetDivergence,
  ThinkingEntry,
  ConnectionStatus,
} from "./hooks/useChat";
export { McpClient, isStaleMcpResult } from "./lib/mcp-client";
export type { McpClientOptions, McpLifecycle } from "./lib/mcp-client";
export type {
  ApprovalActor,
  ApprovalConfidenceBreakdown,
  ApprovalDataState,
  ApprovalDecision,
  ApprovalDecisionInput,
  ApprovalDecisionReceipt,
  ApprovalDecisionResult,
  ApprovalDecisionSnapshot,
  ApprovalDecisionState,
  ApprovalEvidenceItem,
  ApprovalFixtureAdapterOptions,
  ApprovalLifecycleStatus,
  ApprovalListItem,
  ApprovalParentEvidence,
  ApprovalParentEvidenceProjection,
  ApprovalReadState,
  ApprovalRelatedEvidence,
  ApprovalReview,
  ApprovalReviewAdapter,
  ApprovalSource,
  ApprovalTarget,
  ApprovalWorkflowReference,
} from "./lib/approval-review";
export type {
  ApprovalLiveAdapterOptions,
  ApprovalLiveCall,
} from "./lib/approval-live";
export type {
  ApprovalsFenceCause,
  ApprovalsSessionOptions,
  ApprovalsSessionSnapshot,
  ApprovalsSessionUser,
} from "./lib/approvals-session";
export type { ScopedMcpClientOptions } from "./lib/scoped-mcp-client";
