import { Component, createContext, useContext, useEffect, useLayoutEffect, useRef, useState, useCallback, useMemo, type FormEvent, type KeyboardEvent, type MouseEvent, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { A2A_DISPATCH_FAILED_MESSAGE, FRESH_CONTEXT_ERROR, FOLLOWUP_DISPATCH_FAILED_MESSAGE, isSettledMergingOutcome, useChatWithSession, type ApprovalRequest, type ApprovalResolution, type ChatMessage, type FollowupSendOutcome } from "../hooks/useChat";
import { useRRStatus } from "../hooks/useRRStatus";
import { callMcpTool, isBodyQuotingMcpError, isFollowupBlockingRejection, isPermissionDeniedError, isStaleMcpResult, McpClient, type McpClientOptions } from "../lib/mcp-client";
import { isReviewBindingDenial } from "../lib/approval-live";
import { liveRarApprovalRef } from "../lib/approval-ref";
import { asNullableString } from "../lib/wire-string";
import { parseApprovalToolResult, toApprovalRequest, hasLiveDtoName } from "../lib/approval-request-dto";
import { isWorkflowResolved, markWorkflowResolved } from "../lib/session-state";
import { DEFAULT_SHOW_RAW_THINKING } from "../lib/preferences";
import { createPageChatSession, type PageChatSession } from "../lib/page-chat-session";
import {
  addChatHistoryFence,
  createChatHistoryStore,
  deriveChatHistoryKeys,
  deriveChatHistoryScopeKeys,
  discoverMostRecentDrawer,
  sweepExpiredChatHistory,
  sweepScopedChatHistory,
  sweepStalePartitions,
  writeSessionFenceThenSweep,
  type ChatHistoryKeys,
  type ChatHistoryScope,
  type RestoredChatHistory,
} from "../lib/chat-history-store";
import { isInvestigationEngaged } from "../lib/query-intent";
import { useChatSurfaceMode } from "./chat-surface-mode";
import { createAbandonmentCancelSender, ABANDONMENT_CANCEL_PREWARM_INTERVAL_MS, type AbandonmentCancelSender } from "../lib/abandonment-cancel";
import { findApprovalMessageIndex, matchesRarName } from "../lib/approval-dedup";
import { maxChatPhase } from "../lib/phase-rank";
import { generateConversationId } from "../lib/investigation-pane-registry";
import { buildDeferredContext } from "../lib/context-builder";
import { notifyAuthLifecycleChanged } from "../lib/auth-notifications";
import { shouldAnchorToNewRca, userScrolledUpAfterSubmit } from "../lib/chat-scroll";
import { AuthContext } from "../providers/auth";
import { ConfigContext } from "../providers/config";
import type { ChatConversationIdentity } from "./chat-surface";
import { UserBubble } from "./UserBubble";
import { AgentBubble } from "./AgentBubble";
import { ApprovalCard } from "./ApprovalCard";
import { InvestigationContext } from "./InvestigationContext";
import { PhaseIndicator } from "./PhaseIndicator";
import { WelcomeState } from "./WelcomeState";

// Investigating (not a CRD phase; the backend never emits it) stays mapped
// because the status lane forwards ANY non-empty string phase
// (UT-CONSOLE-STATUS-021 forward compat): a forwarded "Investigating" must
// map explicitly — without the key it resolves to undefined and the banner
// falls back to the chat-phase composition instead of the investigation
// banner. Other unknown names fall through by the same composition.
// IT-CONSOLE-BANNER-015
// pins this key. Chat-stream metadata.phase does NOT pass through this map
// (useChat.ts has its own phaseMap with a ?? "investigation" fallback).
const PHASE_MAP: Record<string, ChatMessage["phase"]> = {
  Pending: "investigation", Processing: "investigation", Analyzing: "investigation", Investigating: "investigation",
  AwaitingApproval: "decision", Executing: "remediation", Verifying: "verifying",
  Blocked: "failed", Cancelling: "remediation", Completed: "complete", Failed: "failed", TimedOut: "timed_out", Skipped: "complete", Cancelled: "complete",
};

// The read-landing owner-branch uid stamp, shared verbatim by the status
// path and refreshApprovalBinding so the two landing sites cannot diverge.
// Split rule: abstain when the DTO carries no uid (a uid-less read learned
// nothing — the SSE-minted uid survives); overwrite a prior-round uid with
// the server's current one (a re-arm ALWAYS changes the uid — a uid-ful
// read is the newer truth); a uid CHANGE clears the owner marker's
// prior-round resolution (the new round's request artifact is then an
// idempotent same-uid write — nothing else would clear it), keeping only
// the same-uid ADOPTION case (a uid-carrying resolution that proved its
// own round against a uid-LESS marker). Returns null for no-change (the
// callers keep prev, allocation-free).
// SPELLING INVARIANT: the owner lookup is EXACT-REF by design — both
// landing sites' owner branches are (the status path's
// findApprovalMessageIndex name path is exact-ref too; its rrId path
// converges onto a possibly-different RAR's message, which is the CR#6
// rewrite branch, never the owner branch). Live writers always stamp the
// server's canonical spelling (the DTO/SSE name), so a bare/qualified
// pair only arises for restored/legacy markers — which are uid-less by
// design and degrade to the name-only fallback everywhere; neither site
// treats them as this RAR's owner.
function reKeyOwnerMarker(msgs: ChatMessage[], rarName: string, dtoUid: string | undefined): ChatMessage[] | null {
  if (dtoUid === undefined) return null;
  const ownerIdx = msgs.findLastIndex((m) => m.approvalRef?.ref === rarName);
  if (ownerIdx === -1) return null;
  const owner = msgs[ownerIdx];
  if (owner.rarUid === dtoUid) return null;
  const keepResolution = owner.rarUid === undefined && owner.approvalResolution?.rarUid === dtoUid;
  const updated = [...msgs];
  updated[ownerIdx] = { ...owner, rarUid: dtoUid, ...(keepResolution ? {} : { approvalResolution: undefined }) };
  return updated;
}

// The notice-guard baseline shared by both dispatch branches: a LANDED
// refresh's own ref write is absorbed (bound or unbound — nothing
// superseded it); plain false (transport failure or superseded
// ownership) and "denied" wrote nothing, so the not-landed capture stands
// and a superseding read's write suppresses the notice.
function refreshBaselineUid(refreshed: "denied" | "unbound" | boolean, notLanded: string | undefined, current: string | undefined): string | undefined {
  return refreshed === false || refreshed === "denied" ? notLanded : current;
}

// The approval-decision dispatch's tri-state result —
// shared verbatim by dispatchApprovalDecision and submitApprovalDecision
// (the wrapper), so the widened shape is declared once.
// Layer split on `false`: at the DISPATCH level it means "provably did not
// record" (binding-refresh failure, pre-execution refusal); at the HANDLER
// level (what ApprovalCard consumes) it ALSO covers a stale-round success
// (recorded server-side, but the latch must release so the re-armed
// round stays decidable).
// The round guard keys on the DTO's rarUid — dispatchedUid is the
// TOKEN-read's uid (comparison (a), read-landed rounds); markerUid is the
// dispatch-time identity-owner marker's uid (comparison (b), server-push
// mints — the stamp-guard residual's closure).
type ApprovalDecisionResult = false | {
  res: Awaited<ReturnType<typeof callMcpTool>>;
  sameInvestigation: boolean;
  dispatchedUid: string | undefined;
  markerId: string | undefined;
  markerUid: string | undefined;
} | undefined;

/** #167 + ADR-014: what a pane owner needs from the resolved history preparation. */
export interface ChatOwnerHistory {
  /** Absent in the degraded case (derivation/sweep failure): the owner is
   * page-memory-only but sign-out cleanup still runs (mode "all" needs no
   * keys). */
  store?: ReturnType<typeof createChatHistoryStore>;
  restored: RestoredChatHistory | null;
  keys?: ChatHistoryKeys;
  /**
   * ADR-014 §2: the conversation id the prepared drawer was keyed for.
   * Always present when keys are (discovered or fresh); the session seeds
   * from it so saves address the same drawer.
   */
  conversationId?: string;
  /**
   * #358: the dock FAB's composer prompt seeds a NEW pane's draft. Used
   * only when there is no restored draft (a restored conversation always
   * wins); never sets the restored-read-only flag.
   */
  seedDraft?: string;
  /**
   * #358 (ADR-014 §2): the verified scope, so "New conversation" can derive
   * the successor conversation's drawer keys (retargetKeys). Absent for
   * page-memory owners.
   */
  scope?: ChatHistoryScope;
  /** One-time notice: persistence degraded to page-memory (denial/quota). */
  degraded: boolean;
  /** Sign-out sweep (identity loss in this tab; BroadcastChannel never delivers to self). */
  sweepOnSignOut(): void;
}

const RESTORED_READ_ONLY_ERROR = "This conversation was restored from this browser and is read-only. Send a message to reconnect first.";

// Wire `decision` values that map onto the card's resolution view; other
// decided values keep the marker-pairing behavior.
function toResolutionDecision(decision: string): ApprovalResolution["decision"] | undefined {
  return decision === "Approved" || decision === "Rejected" || decision === "Expired" || decision === "Cancelled" ? decision : undefined;
}

// #295 (autonomous approval-pickup race, e2e-live run 48421450723): the
// autonomous kubernaut_remediate chat turn ends ~300ms after the RR's
// AwaitingApproval transition — the confirmation reply that carries the rr_id
// is the earliest moment the browser can open its /a2a/status subscription,
// so pickup correctness must not depend on sub-second ordering. If that
// subscription misses the transition, dies, or never connects, it fails
// SILENTLY (useRRStatus's handleError only records state once a phase was
// delivered) and the RR sat at AwaitingApproval for the full 420s with zero
// kubernaut_get_approval_request calls. The backend replays the RR's current
// phase + approval_request_name on EVERY subscribe, so a bounded periodic
// resync converts any missed/died/never-connected subscription into a
// self-healing one. 30s matches the backend's own approval-notification
// re-delivery cadence; the watchdog only runs while a live rr_id exists, no
// approval/decision has rendered for it yet, and only until the first
// healthy observation or the per-RR deadline below.
export const APPROVAL_RESYNC_INTERVAL_MS = 30_000;
/** Per-RR bound for the resync watchdog: stops even if nothing ever lands. */
export const APPROVAL_PICKUP_WATCHDOG_MS = 600_000;

// Grounded round-10: ONE literal for the blocked-session message — the
// presenter's persistent banner and the keyboard-path setError share it so
// the two adjacent alerts can never drift apart.
const followupBlockedMessage = (reason: string): string => `The follow-up session is unavailable (${reason}).`;

function useChatOwner(session: PageChatSession, history?: ChatOwnerHistory) {
  const draftRef = useRef(history?.restored?.draft ?? history?.seedDraft ?? "");
  const getDraft = useCallback(() => draftRef.current, []);
  // CodeRabbit #360 round 3 (fresh-eyes gap 1A): a FAILED drawer rotation
  // (digest failure) turns persistence off — the owner surfaces it through
  // the same historyDegraded banner as a storage denial, never silently.
  const [rekeyDegraded, setRekeyDegraded] = useState(false);
  const onRekeyDegraded = useCallback(() => setRekeyDegraded(true), []);
  const [peerKept, setPeerKept] = useState(false);
  const onPeerKept = useCallback(() => setPeerKept(true), []);
  const onPeerKeptReset = useCallback(() => setPeerKept(false), []);
  const integration = useMemo(
    () => (history?.store ? { store: history.store, restored: history.restored, getDraft, scope: history.scope, onDegraded: onRekeyDegraded, onPeerKept, onPeerKeptReset } : undefined),
    [history, getDraft, onRekeyDegraded, onPeerKept, onPeerKeptReset],
  );
  const { messages, setMessages, isStreaming, error, setError, connectionStatus, sendMessage, cancelStream, clearHistory, investigationStartTime, currentPhase, setCurrentPhase, resetContext, addPendingContext, canSendMessage, getConversationGeneration, isConversationCurrent, getConversationId, getStreamEpoch, isLiveRrId, liveRrIdVersion, restoredRrIds, restoredInterrupted, resyncOutcome, historyIncomplete, historyIncompleteRef, cappedGapFloorRef, historyIncompleteSeedRef, cappedGapFloorSeedRef, markHistoryIncomplete } = useChatWithSession(session, integration);
  const lastRca = messages.findLast(m => m.role === "agent" && m.rca)?.rca;
  const rrId = messages.findLast(m => m.role === "agent" && m.rrId)?.rrId ?? lastRca?.rrId;
  const investigationEngaged = isInvestigationEngaged(messages);
  // D10: only rrIds observed on the live stream may drive status, approval
  // fetch and the session-reset effect; restored rrIds are presentation-only.
  const effectiveRrId = investigationEngaged && isLiveRrId(rrId) ? rrId : undefined;
  // CodeRabbit #360 round 6 (r4939583120): post-round-5, a terminal reset no
  // longer advances the conversation generation, so an investigation-scoped
  // response that was pending across the rotation can arrive AFTER a newer
  // investigation started. Fence every rr-scoped async response to the rrId
  // it was dispatched for: the retiring conversation (still mounted until
  // the next send) accepts its own late responses; a newer investigation
  // never sees them — a late Cancel for A must not abort B's stream. (The
  // approval DECISION paths stay RAR-scoped by design: the operator's
  // decision belongs to its RAR and must record server-side regardless.)
  const effectiveRrIdRef = useRef(effectiveRrId);
  // Round 15 M3 (review 6374708954): a LAYOUT effect — the ref must hold the
  // COMMITTED rr before any pending continuation (a status-driven approval
  // fetch for the previous RR resolving in the one-render gap) runs its
  // guard; a passive effect left the ref one commit behind. Same-RR
  // watchdog retries still pass.
  useLayoutEffect(() => { effectiveRrIdRef.current = effectiveRrId; });
  // Fresh-read precedence: same idiom — the async read-landing
  // continuations below must observe the COMMITTED transcript when they
  // freeze the marker resolution a read supersedes (sideCardResolution).
  const messagesRef = useRef(messages);
  useLayoutEffect(() => { messagesRef.current = messages; });
  const isSameInvestigation = useCallback(
    (dispatchedRrId: string | undefined) => effectiveRrIdRef.current === dispatchedRrId,
    [],
  );
  const { statusPhase, statusConnection, statusMetadata, isTerminal, sawExecutionPhase, neverConnectedNotFound, resync } = useRRStatus(effectiveRrId);
  const lastAgentPhase = messages.findLast(m => m.role === "agent" && m.phase)?.phase;
  const chatPhase = currentPhase ?? lastAgentPhase;
  // Own-property lookup: the status client forwards ANY non-empty string
  // phase (forward-compat), so a near-miss key ("toString") would resolve
  // to an inherited truthy value without the guard.
  const statusMapped = statusPhase && Object.hasOwn(PHASE_MAP, statusPhase) ? PHASE_MAP[statusPhase] : undefined;
  const rawBannerPhase = maxChatPhase(statusMapped, chatPhase) ?? chatPhase;
  const workflowResolved = isWorkflowResolved(rrId, session.storage);
  const bannerPhase = !investigationEngaged
    ? undefined
    : ((!statusPhase && !workflowResolved && rawBannerPhase === "decision") ? "investigation" : rawBannerPhase);
  // Found 2026-08-07 (live cluster): when workflow discovery concludes
  // no_matching_workflows, RemediationOrchestrator has nothing left to
  // execute and marks the RR terminal (status.overallPhase=Completed)
  // immediately -- there is no "AwaitingApproval"/executing phase to wait
  // through, unlike a real workflow selection. bannerPhase (driven by the
  // real RR status stream via isTerminal/useRRStatus) therefore jumps
  // straight from "decision" to "complete" before the operator has had any
  // chance to click "No action needed"/"Escalate to team" -- gating those
  // two buttons on backend terminality (isPastDecisionPhase(bannerPhase) ||
  // isTerminal) made them permanently disabled/dead on arrival for this
  // outcome. That backend-terminality gate is only meaningful when a real
  // workflow was actually offered (there the RR legitimately stays
  // non-terminal until the operator acts), so it must not apply to the
  // no-options escape-hatch decision -- only the operator's own recorded
  // resolution (workflowResolved, set by markWorkflowResolved once one of
  // these calls actually succeeds) should gate it.
  //
  // Found 2026-12-09 (fleet lane 48086973580, live RCA on the
  // approval-gate dismiss / consent-gate kubernaut#1912 paths): a terminal
  // RR is not proof a workflow was acted on even when the decision message
  // DID present options. When discovery fails or concludes unmatched for
  // an interactive session, the RR goes terminal (Completed /
  // ManualReviewRequired) with nothing executed -- yet the decision
  // message still presents its (pre-discovery) workflow options. The old
  // unconditional (isPastDecisionPhase || isTerminal) then disabled the
  // escape hatches and rendered the misleading "Executed" chip on a
  // decision where nothing was executed. Backend terminality alone is
  // ambiguous; only an actually-observed post-decision phase
  // (AwaitingApproval/Executing/Verifying -- someone selected a workflow,
  // tracked by useRRStatus as sawExecutionPhase), a lost RR (not_found),
  // or the operator's own recorded resolution proves action past the
  // decision.
  const lastDecisionMessage = messages.findLast((m) => m.role === "agent" && m.phase === "decision");
  const hasWorkflowOptions = (lastDecisionMessage?.workflowOptions?.length ?? 0) > 0;
  // CodeRabbit (PR #286): a terminal-valued bannerPhase is NOT action proof
  // either — the chat stream can report phase "Completed" (e.g. via
  // status-update metadata) before the status subscription confirms
  // terminality, and WorkflowCards latches `executed` from actionTaken on
  // mount, so one such render permanently kills the decision controls. The
  // banner is deliberately absent from this gate: only the observed status
  // stream progression, a lost RR, or the operator's own recorded
  // resolution count.
  const backendActedPastDecision = sawExecutionPhase
    // RR lost / never observed (useRRStatus's onNotFound path marks
    // isTerminal and, once a phase was delivered, statusConnection
    // "not_found"): treat it as acted — clicking into a vanished RR
    // (or executing a stale option against one) can only produce a
    // server-side error.
    || (isTerminal && (statusPhase === undefined || statusConnection === "not_found"));
  const workflowActionTaken = workflowResolved || (hasWorkflowOptions && backendActedPastDecision);
  // CodeRabbit #360 round 9 (r4948673722): the in-flight workflow selection,
  // OWNED here (owners stay mounted across minimize→restore; the presenter
  // does not). Scoped to the rrId; drives WorkflowCards' actionTaken so a
  // remounted card initializes Execute DISABLED while a selection runs.
  const [pendingWorkflowSelection, setPendingWorkflowSelection] = useState<string | null>(null);
  // #295: the rr-watchdog's interactive-shape gate. The autonomous
  // kubernaut_remediate path produces no decision message at all —
  // selection happens without a pause — while every interactive mode
  // parks on a real decision. Scope that shape to the CURRENT RR so a
  // hybrid conversation (one interactive remediation done, then an
  // autonomous "Fix ...") still arms the watchdog for the new RR; fail
  // closed (disarm) when an options-bearing decision message exists but
  // carries no rr_id to scope it by (legacy shapes).
  // #295 (CodeRabbit full review): disarm only on decisions that carry
  // CONTENT — workflow options or an RCA. A workflow-selection decision has
  // options; an escape-hatch/no-matching-workflows decision carries the
  // investigation RCA/summary — both mean a human is reading a real
  // decision and the watchdog has nothing left to pick up. A bare phase
  // ECHO (a chat status-update with phase AwaitingApproval merely maps the
  // agent message to phase "decision" via useChat's rr_update handling)
  // has neither — and using it to disarm would silence the watchdog
  // precisely when the approval still needs picking up. The autonomous
  // kubernaut_remediate path produces no decision message at all, so it
  // stays fully armed either way.
  const currentRrDecisionHasContent =
    lastDecisionMessage?.rrId === effectiveRrId &&
    (lastDecisionMessage?.rca !== undefined ||
      (lastDecisionMessage?.workflowOptions?.length ?? 0) > 0);
  const interactiveShapeBlocksWatchdog = currentRrDecisionHasContent
    || (hasWorkflowOptions && lastDecisionMessage !== undefined && lastDecisionMessage.rrId === undefined);
  // Contract: statusMetadata is untrusted wire payload — truthy
  // non-strings and empty strings abstain before any render.
  const alertName = messages.findLast(m => m.role === "agent" && m.alertName)?.alertName
    ?? lastRca?.signalName
    ?? asNullableString(statusMetadata?.alert_name)
    ?? asNullableString(statusMetadata?.signal_name)
    ?? undefined;
  const namespace = messages.findLast(m => m.role === "agent" && m.namespace)?.namespace
    ?? lastRca?.namespace
    ?? asNullableString(statusMetadata?.namespace)
    ?? asNullableString(statusMetadata?.target_namespace)
    ?? undefined;
  const resource = messages.findLast(m => m.role === "agent" && m.resource)?.resource
    ?? lastRca?.target
    ?? asNullableString(statusMetadata?.target)
    ?? asNullableString(statusMetadata?.resource)
    ?? undefined;
  const cluster = messages.findLast(m => m.role === "agent" && m.clusterId)?.clusterId
    ?? lastRca?.clusterId
    ?? asNullableString(statusMetadata?.cluster_id)
    ?? undefined;
  const recoverySignal = messages.findLast(m => m.role === "agent" && m.recoverySignal)?.recoverySignal ?? null;
  const authCtx = useContext(AuthContext);
  const configCtx = useContext(ConfigContext);
  const user = authCtx?.user ?? { name: "", email: "", initials: "??" };
  const authProvider = authCtx?.provider;
  const lifecycle = authCtx?.lifecycle;
  const [mcpClient, setMcpClient] = useState<McpClient | null>(null);
  useLayoutEffect(() => {
    // Construct and dispose the same instance in the same effect. React
    // StrictMode replays effects in development; a client created during
    // render would be disposed by the replay cleanup and then reused.
    const client = new McpClient({
      baseUrl: configCtx?.backendUrl,
      fetchFn: configCtx?.fetchFn,
      getToken: authProvider ? () => authProvider.getToken() : undefined,
      lifecycle,
      requireBackendIncarnation: configCtx?.requireBackendIncarnation,
      onBackendIncarnation: (incarnation) => lifecycle?.observeBackendIncarnation?.(incarnation),
      onAuthenticationRequired: lifecycle
        ? () => lifecycle.invalidate("authentication-required")
        : undefined,
    });
    // The client must be published after the effect creates it so StrictMode
    // replay never exposes the instance that cleanup has disposed.
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setMcpClient(client);
    return () => client.dispose();
  }, [configCtx?.backendUrl, configCtx?.fetchFn, configCtx?.requireBackendIncarnation, authProvider, lifecycle]);
  const mcpOptions: McpClientOptions = useMemo(() => ({ client: mcpClient ?? undefined }), [mcpClient]);
  // #397 (kubernaut#2884): follow-up mode — armed on the STABLE triple
  // (live-observed rrId ∧ terminal ∧ not-found-excluded). The pre-connect
  // not_found latch (#295: a visibility race is not a genuine terminal —
  // statusConnection stays non-not_found there) is excluded too: follow-up
  // requires a LIVE-OBSERVED terminal, never a latch (D10 discipline).
  // ADR-014 §7 becomes "one McpClient per (pane, session-class)": the
  // follow-up client is a SEPARATE lazily-created instance carrying the
  // follow-up class at initialize; the investigation client above is never
  // disposed at the terminal transition. Composer engagement NEVER enters
  // the arming condition (it gates sending only); statusConnection enters
  // as a boolean projection so a reconnecting/error blip cannot run
  // cleanup → dispose() → DELETE /mcp on a possibly adopted cross-tab
  // session (UT-CONSOLE-397-042).
  //
  // CodeRabbit PR #407 (Major): the terminal binding is LATCHED — arming
  // once observed, it must not derive its lifetime from classification of
  // the LATEST question. isInvestigationEngaged keys on the last user
  // message: a read-only follow-up question ("show alerts...") on an
  // autonomous transcript (no RCA/options/approval) would otherwise clear
  // effectiveRrId and disarm the live session mid-conversation. The latch
  // clears only on an explicit conversation change (confirmClear) or owner
  // teardown; the server re-verifies every query (not_terminal) regardless.
  const [terminalRrId, setTerminalRrId] = useState<string | undefined>();
  useEffect(() => {
    if (effectiveRrId === undefined || !isTerminal || statusConnection === "not_found" || neverConnectedNotFound) return;
    if (terminalRrId !== effectiveRrId) {
      // eslint-disable-next-line react-hooks/set-state-in-effect
      setTerminalRrId(effectiveRrId);
    }
  }, [effectiveRrId, isTerminal, statusConnection, neverConnectedNotFound, terminalRrId]);
  const followupArmed = terminalRrId !== undefined;
  const [followupClient, setFollowupClient] = useState<McpClient | null>(null);
  // Typed session-class rejections (followup_unavailable / not_terminal /
  // missing_rr_id) block the composer with the honest reason — availability
  // is never assumed (mcp.followup.enabled opts out upstream).
  const [followupBlocked, setFollowupBlocked] = useState<string | undefined>();
  useLayoutEffect(() => {
    if (!followupArmed) {
      // eslint-disable-next-line react-hooks/set-state-in-effect
      setFollowupClient(null);
      return;
    }
    const rrId = terminalRrId;
    const client = new McpClient({
      baseUrl: configCtx?.backendUrl,
      fetchFn: configCtx?.fetchFn,
      getToken: authProvider ? () => authProvider.getToken() : undefined,
      lifecycle,
      requireBackendIncarnation: configCtx?.requireBackendIncarnation,
      onBackendIncarnation: (incarnation) => lifecycle?.observeBackendIncarnation?.(incarnation),
      onAuthenticationRequired: lifecycle
        ? () => lifecycle.invalidate("authentication-required")
        : undefined,
      initializeMeta: { kubernaut_session_type: "followup", kubernaut_followup_context: { rr_id: rrId } },
    });
    // Published after creation so StrictMode replay never exposes a disposed
    // instance; the same fences as the investigation client apply.
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setFollowupClient(client);
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setFollowupBlocked(undefined);
    return () => client.dispose();
    // Deps: boolean projections deliberately (a raw statusConnection dep
    // would dispose the session on every reconnect blip); the latch itself
    // is terminalRrId — arming is the boolean triple in the state effect
    // above, so a not_found verdict or the #295 pre-connect latch never
    // re-runs this effect (OCR round-2 43e4889).
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [configCtx?.backendUrl, configCtx?.fetchFn, configCtx?.requireBackendIncarnation, authProvider, lifecycle, terminalRrId]);
  // #167: the draft is owner-layer state seeded from a validated restore.
  // The ref is the pagehide-flush source of truth (never a stale closure).
  const [input, setInputState] = useState(() => history?.restored?.draft ?? history?.seedDraft ?? "");
  const [restoredReadOnly, setRestoredReadOnly] = useState(() => Boolean(history?.restored));
  const draftTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  // #340 M-6: rr_ids that had an abandonment cancellation requested, seeded
  // from a restored snapshot and threaded through saves so the record
  // survives subsequent persistence of the same conversation.
  const abandonmentCancelledRef = useRef<string[] | null>(null);
  // ensureSeeded (OCR review): EVERY read/write site of the marker ref seeds
  // from the validated restore first — persistSnapshot, the pagehide
  // dispatch, and the pane-close abandonment all call this before touching
  // the ref. Without it, a handler's `?? []` first-write would make the ref
  // non-null BEFORE the restored markers are loaded, permanently dropping
  // them from every later save. Called only from event/unload contexts —
  // never during render (React concurrent-rendering discipline).
  const historyRef = useRef(history);
  useEffect(() => { historyRef.current = history; });
  const ensureAbandonmentSeeded = useCallback(() => {
    if (abandonmentCancelledRef.current === null && historyRef.current?.restored) {
      abandonmentCancelledRef.current = [...historyRef.current.restored.abandonmentCancelledRrIds];
    }
  }, []);
  const persistSnapshot = useCallback(() => {
    if (!history?.store) return;
    // Minimization guard (CodeRabbit round 4): an untouched empty tab must
    // never flush an empty snapshot over another tab's saved history —
    // same rule as the message-change save effect.
    if (messages.length === 0 && draftRef.current === "") return;
    ensureAbandonmentSeeded();
    const conversationId = getConversationId();
    if (conversationId) {
      const saved = history.store.save({
      conversationId,
      messages,
      phase: currentPhase,
      draft: draftRef.current,
      // #340 M-6 (CodeRabbit): the ref is the marker's authority — an
      // explicit array sets/clears (clearConversation resets to []), and
      // null (no restore, no abandonment yet) means undefined: preserve
      // whatever the same conversation stored.
      abandonmentCancelledRrIds: abandonmentCancelledRef.current ?? undefined,
      // The gap inputs are DIRTY-TRACKED against their mount seeds: an
      // unchanged value is OMITTED (the store's carry preserves a PEER
      // tab's persisted marker/checkpoint for the same drawer — a
      // pagehide flush passing explicit false/null would clear it); a
      // deliberate set or clear (this mount changed the ref from its
      // seed) passes explicitly. The store-atomic trim persist is
      // unaffected (it overrides inside save()).
      historyIncomplete: historyIncompleteRef.current !== historyIncompleteSeedRef.current ? historyIncompleteRef.current : undefined,
      cappedGapFloor: cappedGapFloorRef.current !== cappedGapFloorSeedRef.current ? cappedGapFloorRef.current : undefined,
    });
    // The store's trim signal: the marker already landed in that save
    // (store-atomic); sync the ref AND state so a hidden-then-revealed
    // tab renders the note. Success-gated — a refused save persisted
    // nothing, so no loss happened.
    if (saved && history.store.wasLastSaveTrimmedKeyged?.()) markHistoryIncomplete();
    }
  }, [history, getConversationId, messages, currentPhase, ensureAbandonmentSeeded, historyIncompleteRef, cappedGapFloorRef, markHistoryIncomplete]);
  // The debounce timer must fire the LATEST persistSnapshot, not the one
  // captured when the edit happened (a stream settling inside the debounce
  // window must not be overwritten by the older transcript).
  const persistSnapshotRef = useRef(persistSnapshot);
  useEffect(() => { persistSnapshotRef.current = persistSnapshot; }, [persistSnapshot]);
  const setInput = useCallback((value: string | ((prev: string) => string)) => {
    setInputState((prev) => {
      const next = typeof value === "function" ? value(prev) : value;
      draftRef.current = next;
      return next;
    });
    if (history?.store) {
      clearTimeout(draftTimerRef.current);
      draftTimerRef.current = setTimeout(() => persistSnapshotRef.current(), 250);
    }
  }, [history]);
  useEffect(() => () => clearTimeout(draftTimerRef.current), []);
  // pagehide/visibility flush: a typed draft must survive tab close.
  useEffect(() => {
    if (!history?.store) return;
    const flush = () => persistSnapshot();
    const onVisibility = () => { if (document.visibilityState === "hidden") flush(); };
    window.addEventListener("pagehide", flush);
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      window.removeEventListener("pagehide", flush);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [history, persistSnapshot]);
  const scrollRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const userScrolledUpRef = useRef(false);
  const savedScrollTopRef = useRef(0);
  const programmaticScrollRef = useRef(false);
  const lastRcaMessageId = messages.findLast(m => m.role === "agent" && m.rca)?.id;
  const rcaAnchorRef = useRef<HTMLDivElement>(null);

  const [clearConfirmOpen, setClearConfirmOpen] = useState(false);
  const [cancellingInvestigation, setCancellingInvestigation] = useState(false);
  // R18-3 (CodeRabbit 4956070397): the RR the in-flight Cancel was
  // dispatched for. The close gate's pending-Cancel check is scoped to
  // this target RR — Cancel pending for A must not suppress abandonment
  // for live B; suppression is preserved only when the RR being closed is
  // the one with Cancel pending. (State, not a ref: the gate below reads it
  // during render; the pagehide handler reads the gate through
  // abandonmentGateRef, which an effect keeps current.)
  const [cancellingInvestigationRr, setCancellingInvestigationRr] = useState<string | null>(null);
  /**
   * Round 15 M2 (review 6374708954): per-Cancel request token. Dispatch
   * increments it; a clear invalidates it. A settling request releases the
   * pending flag ONLY while it still owns the token — A's late response
   * must not re-enable Cancel for B's in-flight request — but a stale
   * request that still owns the flag (no newer dispatch, no clear) always
   * can.
   */
  const cancelRequestTokenRef = useRef(0);
  const [investigationCancelled, setInvestigationCancelled] = useState(false);
  const [workflowResetToken, setWorkflowResetToken] = useState(0);
  // configCtx.enableRawThinking undefined => enabled (backward-compatible
  // default for every host that doesn't set it -- see KubernautConfig's doc
  // comment). Only an explicit `false` turns the feature off.
  const rawThinkingEnabled = configCtx?.enableRawThinking !== false;
  const showRawThinkingToggle = import.meta.env.VITE_SHOW_RAW_THINKING_TOGGLE === "true";
  // #294 (ADR-011): every owner runs on a page session (#170), so the
  // preference is per-owner page state — the module-seam getShowRawThinking
  // path only ever served the retired legacy owner.
  const [showRawThinkingPref, setShowRawThinkingState] = useState(DEFAULT_SHOW_RAW_THINKING);
  const showRawThinking = rawThinkingEnabled && showRawThinkingPref;
  const handleToggleRawThinking = () => {
    setShowRawThinkingState((prev) => !prev);
  };

  const handleScroll = () => {
    if (programmaticScrollRef.current) return;
    const el = scrollRef.current;
    if (!el) return;
    const threshold = 80;
    const nearBottom = el.scrollHeight - el.scrollTop - el.clientHeight < threshold;
    userScrolledUpRef.current = !nearBottom;
    savedScrollTopRef.current = el.scrollTop;
  };

  const [approvalDenied, setApprovalDenied] = useState(false);
  // True while the rendered side card predates the current AwaitingApproval
  // round (the re-arm left the phase and no fresh read has landed): a
  // prior-round card must not disarm the pickup watchdog — a transiently
  // failing fresh read must keep the resync retrying. The fresh read
  // clears it.
  const [sideCardStale, setSideCardStale] = useState(false);
  // CR #9 + owner ruling: the RAR whose card a denied re-read cleared —
  // drives the neutral access-changed notice (role="status"). Null = no
  // notice; set ONLY on the transition (a card existed and its re-read was
  // denied). The never-authorized shape never sets it (scope decision 4).
  const [approvalAccessRevoked, setApprovalAccessRevoked] = useState<string | null>(null);
  // The permission-gated side card state — the approval ACTION surface
  // (RAR-08/NAV-04). Fed solely by the authoritative
  // `kubernaut_get_approval_request` read below: the read's success IS the
  // candidate's verification and the user's permission evidence (a denied
  // read renders NO approval UI of any kind); its `review_token` is the
  // decision binding. The transcript carries only the inert marker
  // (AgentBubble) — never this card.
  const [sideCardApproval, setSideCardApproval] = useState<ApprovalRequest | null>(null);
  // R18-4 (CodeRabbit 4956070405): owner-held in-flight approval decisions,
  // keyed by RAR. ApprovalCard's local `submitted` latch resets on a
  // minimize→restore presenter remount; without an owner-side guard a second
  // (possibly OPPOSITE) kubernaut_approve could be dispatched for the same
  // RAR. Both Approve and Decline are disabled while the owner reports the
  // card's decision pending; entries clear on settle (success, error, and
  // every fence return) and on a successful clearHistory. The ref is the
  // call-time guard; the state mirror drives the disable re-render.
  // Round 18 (#377 review): a per-RAR SUBMISSION TOKEN, not a bare name —
  // a clear mid-flight empties the map, a new submission for the same RAR
  // takes a NEW token, and the old submission's `finally` can only release
  // the entry while it still OWNS it (pre-fix, the old finally deleted the
  // newer guard by name).
  const pendingApprovalDecisionRef = useRef<Map<string, number>>(new Map());
  const approvalDecisionTokenRef = useRef(0);
  const [pendingApprovalDecisionRars, setPendingApprovalDecisionRars] = useState<ReadonlySet<string>>(new Set());
  // R18-2 (CodeRabbit 4956070392): per-fetch ownership of the approval-fetch
  // latch. A retired fetch (the RR fence rejects its response, or a stale
  // backend incarnation / transient error retires it) must release ONLY the
  // latch entry IT set — never a newer fetch's — so a later status replay
  // re-fetches instead of returning at a stale latch.
  const approvalFetchedRef = useRef<{ rarName: string; token: number } | null>(null);
  const approvalFetchTokenRef = useRef(0);
  // CR #8 (latest-read ownership): a monotonic sequence shared by the
  // status-path read and refreshApprovalBinding. Each read captures its
  // seq at START; the latest-started read owns the card/token/marker
  // writes. Accepted residual: a newer read that starts after but errors
  // suppresses an older read's success — the state stays at whatever
  // preceded both (no stale overwrite; honest absence).
  const approvalReadSeqRef = useRef(0);
  // #295 (CodeRabbit full review): the error message the last failed
  // kubernaut_get_approval_request set, so a recovered retry clears exactly
  // that message (see the fetch effect's success path).
  const lastRarFetchErrorRef = useRef<string | null>(null);
  // kubernaut#2760 (DD-AF-018): the review_token returned by
  // kubernaut_get_approval_request when the card was rendered. Every
  // kubernaut_approve decision must name the reviewed instance and
  // content, so keep the token next to the fetch that read it.
  const approvalReviewTokensRef = useRef<Record<string, string>>({});
  // Fresh-read precedence: the same-name marker resolution the card's read
  // observed at landing, frozen at that moment — the ordering fact
  // sideCardResolution compares against. A read REPORTING the request
  // PENDING supersedes only the resolution that already existed when the
  // read landed; a resolution stamped after it (this session's decision,
  // or a live approval_request_resolved event) is newer and still decides
  // the card.
  const [sideCardReadObservedResolution, setSideCardReadObservedResolution] = useState<{ name: string; resolution: ApprovalResolution | undefined } | null>(null);
  // R4: the presenter keys the card on the card content's own
  // identity (name:reviewToken:rarUid — the remount key at the render
  // site); a fresh ROUND (uid change) remounts the card, so the latch,
  // the reason, and the countdown reset by construction; a same-round
  // re-read updates content in place.
  // The latest-read uid per RAR — the current-truth source for the stamp
  // and notice guards. EXACT-STRING keyed by the read's canonical name
  // (never matchesRarName: a bare/qualified spelling pair would fork one
  // RAR into two uid histories). Lifecycle: clearConversation ONLY; it
  // SURVIVES the RR switch like the sequence map it replaced (a retained
  // card's decision across an RR switch must still pass the guard).
  const approvalRoundUidRef = useRef<Record<string, string | undefined>>({});
  const approvalTokenRoundUidRef = useRef<Record<string, string | undefined>>({});
  const freezeReadObservedResolution = useCallback((rarName: string) => {
    setSideCardReadObservedResolution({
      name: rarName,
      resolution: messagesRef.current.findLast((m) => m.approvalRef?.ref === rarName)?.approvalResolution,
    });
  }, []);
  const clearConversation = useCallback(() => {
    // Cancel any pending debounced draft save before clearing: its callback
    // would otherwise write the old transcript under the new conversation id.
    clearTimeout(draftTimerRef.current);
    const result = clearHistory();
    if (result !== false) {
      // The unsent draft intentionally survives a successful reset — pinned
      // by IT-CONSOLE-170-004 (the retry flow depends on it).
      approvalFetchedRef.current = null;
      lastRarFetchErrorRef.current = null;
      approvalReviewTokensRef.current = {};
      // The new conversation owes no approval round identity. The
      // conversation-generation fence in dispatchApprovalDecision is
      // LOAD-BEARING for the uids this map reuses after the
      // reset: a stale cross-conversation response is discarded there
      // before any handler can stamp.
      approvalRoundUidRef.current = {};
      approvalTokenRoundUidRef.current = {};
      // The new conversation owes no side card.
      setSideCardApproval(null);
      // R18-4: the new conversation owes no in-flight decision.
      pendingApprovalDecisionRef.current = new Map();
      setPendingApprovalDecisionRars(new Set());
      setApprovalDenied(false);
      setApprovalAccessRevoked(null);
      // Round 15 M2: invalidate the in-flight Cancel's token so its late
      // settlement cannot release a newer request's pending flag.
      cancelRequestTokenRef.current += 1;
      setCancellingInvestigation(false);
      setCancellingInvestigationRr(null);
      setInvestigationCancelled(false);
      // #340 M-6: the new conversation gets a fresh conversation id — the
      // previous conversation's abandonment-cancelled rr_ids must not bleed
      // into its snapshot (the transcript they belonged to is gone).
      abandonmentCancelledRef.current = [];
    }
    return result;
  }, [clearHistory, persistSnapshot]);

  useEffect(() => {
    if (statusPhase !== "AwaitingApproval") {
      // Leaving AwaitingApproval: unlatch the fetch, mark the rendered
      // (prior-round) card stale. R4: the boundary-capture machinery
      // is retired — the DTO read IS the boundary fact (its uid stamps the
      // marker at every landing).
      if (approvalFetchedRef.current !== null) approvalFetchedRef.current = null;
      setSideCardStale(true);
      return;
    }
    // During clearHistory(), useRRStatus may still expose the previous phase
    // for one render before its rrId cleanup effect runs. Never fetch or
    // inject approval data without an RR belonging to the current transcript.
    if (!effectiveRrId) {
      return;
    }

    // Normalize: a truthy non-string OR empty-string approval_request_name
    // abstains, never stamping an invalid value into the marker/fetch
    // path; the empty-string boundary has its own cell.
    const rarName = asNullableString(statusMetadata?.approval_request_name);
    if (rarName === null || approvalFetchedRef.current?.rarName === rarName) return;
    // R18-2: this fetch owns its latch entry until it settles.
    const fetchToken = ++approvalFetchTokenRef.current;
    approvalFetchedRef.current = { rarName, token: fetchToken };
    // CR #8 (latest-read ownership): capture the shared read sequence —
    // the LATEST-STARTED read across this path and refreshApprovalBinding
    // owns the card/token/marker writes; an older in-flight read landing
    // later must not overwrite a newer read's state.
    const myReadSeq = ++approvalReadSeqRef.current;
    // The mid-flight supersession snapshot: the identity-owner marker's
    // uid at read START. The read-sequence fence orders reads against
    // reads only — an SSE re-arm can land on the marker DURING this
    // read's flight; the landing guard compares against this snapshot so
    // a stale read never overwrites a newer SSE-minted identity (the
    // marker's uid changed mid-flight to one this read does not vouch
    // for → the landing abstains entirely, keeping the latch released so
    // a later replay re-fetches). The start lookup bridges spellings
    // (matchesRarName) — the status metadata's qualified name vs the
    // marker's canonical ref — landing on the SAME owner marker the
    // landing guard reads.
    const markerUidAtReadStart = messagesRef.current.findLast((m) => m.approvalRef?.ref !== undefined && matchesRarName(m.approvalRef.ref, rarName))?.rarUid;
    // A retired fetch releases only ITS OWN entry: a newer fetch (e.g. after
    // clearConversation unlatched and a replay re-fetched) has a different
    // token and must keep its latch.
    const releaseOwnLatch = () => {
      if (approvalFetchedRef.current?.token === fetchToken) approvalFetchedRef.current = null;
    };
    const conversationGeneration = getConversationGeneration();
    // (No stream-epoch fence here: this fetch is STATUS-driven — a #295
    // watchdog replay legitimately retries it across streams; the rrId
    // fence above is the right scope for the RAR-keyed marker + side card.)
    callMcpTool("kubernaut_get_approval_request", { rar_id: rarName }, mcpOptions).then((res) => {
      // #295: a stale result means the backend incarnation changed mid-read —
      // the RR/RAR survive the restart and this conversation is still live,
      // so unlock the latch: the next replayed AwaitingApproval (watchdog
      // resync or a later transition) retries the fetch.
      if (isStaleMcpResult(res)) {
        releaseOwnLatch();
        return;
      }
      // CR #8: a superseded read (a newer read started after this one)
      // writes nothing — its error is stale and its content is older. Its
      // OWN latch entry must go too (token-conditional, so a newer fetch's
      // latch survives): a superseding cross-RAR refresh must not leave
      // this RAR latched with no card — the R18-2 silent-miss.
      if (myReadSeq !== approvalReadSeqRef.current) {
        releaseOwnLatch();
        return;
      }
      // R18-2 (4956070392): the RR fence retired THIS fetch — its latch
      // entry must go too, or a later status replay for the same RAR
      // returns at the latch and never re-fetches the card.
      if (!(lifecycle?.isCurrent() ?? true) || !isConversationCurrent(conversationGeneration) || !isSameInvestigation(effectiveRrId)) {
        releaseOwnLatch();
        return;
      }
      if (res.error) {
        // #57: a permission gap and a backend bad-request/validation error both
        // arrive as the same generic isError shape — branch on AF's stable
        // "permission denied" prefix so a backend bug doesn't get mistaken for
        // (and reported as) an access-control problem.
        if (isPermissionDeniedError(res.error)) {
          // Deterministic in-session (RBAC): latch the denial — a denied
          // read renders NO approval UI (marker only); approvalDenied also
          // disarms the approval watchdog.
          setApprovalDenied(true);
          // CR #9 + owner ruling: a card rendered by a PRIOR authorized
          // read of THIS RAR must go — a de-authorized user sees no
          // decision controls for an approval the server just refused
          // (RAR-08/NAV-04). Name-matched across spellings (the shared
          // matcher); an unrelated card stays; the cache entry dies with
          // the card so no stale binding lingers. The neutral notice
          // reports the state change (AC-12, CC6.1, ASVS V5.1 — no
          // approval data, session state only; EU AI Act Art. 14 — the
          // operator stays aware of the change).
          // Stale-closure note: safe by construction — while this fetch
          // owns the read sequence no other read can write the card, and
          // clearConversation (the only non-read nuller) is fenced by the
          // generation check above.
          if (sideCardApproval !== null && matchesRarName(rarName, sideCardApproval.name)) {
            delete approvalReviewTokensRef.current[sideCardApproval.name];
            // The uid association dies with the token (a later denial must
            // not key on an association whose binding no longer exists).
            delete approvalTokenRoundUidRef.current[sideCardApproval.name];
            setSideCardApproval(null);
            setApprovalAccessRevoked(sideCardApproval.name);
          }
        } else {
          // #295: a transient backend/validation error must not latch the
          // fetch — clear so the next replayed AwaitingApproval retries it.
          releaseOwnLatch();
          // CodeRabbit full review: remember the message so a RECOVERED
          // fetch can clear exactly this error (a functional update keeps
          // any newer operation's error intact).
          lastRarFetchErrorRef.current = res.error.message;
          setError(res.error.message);
        }
        return;
      }
      const parsed = parseApprovalToolResult(res.result);
      const approvalData = toApprovalRequest(parsed, rarName);
      // The mid-flight supersession guard: an SSE re-arm landing on the
      // marker DURING this read's flight changed the identity-owner uid to
      // one this read does not vouch for (its serialized payload predates
      // the re-arm). An undefined START uid (a first-pickup read that began
      // before any marker existed) counts as UNKNOWN, not as "no change" —
      // a marker minted mid-flight to a uid the read does not vouch for
      // supersedes it. Acceptance holds when the DTO reports the CURRENT
      // owner uid (the read vouches for what is already there) or when the
      // owner uid did not change since the start snapshot. The landing
      // abstains ENTIRELY — no freeze, no ref write, no marker stamp, no
      // card write — and releases the fetch latch so a later replay
      // re-fetches under the new round.
      const ownerUidNow = messagesRef.current.findLast((m) => m.approvalRef?.ref === approvalData.name)?.rarUid;
      const midFlightSuperseded = ownerUidNow !== undefined
        && ownerUidNow !== approvalData.rarUid
        && (markerUidAtReadStart === undefined || ownerUidNow !== markerUidAtReadStart);
      if (midFlightSuperseded) {
        releaseOwnLatch();
        return;
      }
      // Fresh-read precedence: freeze the same-name marker
      // resolution THIS read observed at landing — sideCardResolution
      // compares against it to know the read postdates the resolution.
      freezeReadObservedResolution(approvalData.name);
      // CodeRabbit full review: a recovered fetch clears exactly the error
      // its own previous failed attempt set — a functional update preserves
      // any newer operation's different error.
      const recoveredError = lastRarFetchErrorRef.current;
      if (recoveredError !== null) {
        lastRarFetchErrorRef.current = null;
        setError((prev) => (prev === recoveredError ? null : prev));
      }
      // R3/R4: this read carries the server's CURRENT round identity
      // (the DTO's rarUid — live RAR state). It is the current-truth source
      // for the stamp/notice guards, and it stamps the identity-owner
      // marker under the split rule: owner branch only when the DTO carries
      // a uid (a uid-less read learned nothing — the SSE-minted uid
      // survives); mint/rewrite set-or-clear (a new marker identity never
      // inherits another RAR's uid). The identity owner is the NEWEST
      // name-matched marker everywhere — never the rrId-preferred index (a
      // same-RR multi-RAR lineage can put another RAR's marker there).
      // Full ordering contract: DD R3, docs/tests/495. The ref write
      // ABSTAINS on a uid-less read for the same reason the marker stamp
      // does: erasing a previously-learned identity would fail comparison
      // (a) against a defined token-read uid forever (a legitimate
      // response never stamps) — the last-known identity stands until a
      // uid-ful read supersedes it.
      if (approvalData.rarUid !== undefined) approvalRoundUidRef.current[approvalData.name] = approvalData.rarUid;
      setMessages((prev) => {
        // Converge onto the same message the SSE artifact stream would
        // update in place — never append a second marker
        // (findApprovalMessageIndex, the either-order race).
        const idx = findApprovalMessageIndex(prev, effectiveRrId, approvalData.name);
        if (idx !== -1) {
          if (prev[idx].approvalRef?.ref === approvalData.name) {
            // Owner branch: the shared read-landing stamp (reKeyOwnerMarker
            // — abstain on a uid-less DTO, overwrite a prior-round uid and
            // clear its resolution, keep only the same-uid adoption).
            return reKeyOwnerMarker(prev, approvalData.name, approvalData.rarUid) ?? prev;
          }
          const updated = [...prev];
          // CR #6: a DIFFERENT RAR's marker — the prior RAR's resolution is
          // not this RAR's history. Dropping it mirrors the side card's
          // name-guard; the ref-unchanged early return above preserves it.
          // Set-or-clear: the prior RAR's rarUid dies with it — a stale uid
          // under the new marker would misfire useChat's uid-mismatch
          // abstention against this RAR's FRESH round.
          updated[idx] = { ...updated[idx], rrId: updated[idx].rrId ?? effectiveRrId, approvalRef: liveRarApprovalRef(approvalData.name), approvalResolution: undefined, rarUid: approvalData.rarUid };
          return updated;
        }
        // role is always "agent": the A2A stream is the sole contract for
        // rendering anything in the chat, and only AF (on the agent's behalf)
        // drives an RR into AwaitingApproval and tells the console an
        // approval was requested here -- there is currently no separate path
        // for a "user-initiated" approval (e.g. a `kubectl apply` against an
        // RAR directly) to reach this component other than by going through
        // the same RemediationOrchestrator -> AF -> A2A stream pipeline
        // (the upstream modeling question is tracked separately).
        return [...prev, {
          id: `approval-${rarName}`,
          role: "agent" as const,
          text: "",
          timestamp: Date.now(),
          rrId: effectiveRrId,
          approvalRef: liveRarApprovalRef(approvalData.name),
          rarUid: approvalData.rarUid,
        }];
      });
      // The verified read feeds the permission-gated side card (the
      // action surface). The token is cached TOGETHER with the card content
      // it describes (4982606523) so a later decision forwards exactly the
      // binding the reviewer saw.
      if (approvalData.reviewToken) {
        approvalReviewTokensRef.current[approvalData.name] = approvalData.reviewToken;
        // The token binds the content the reviewer saw at THIS read — and
        // the SAME read's DTO uid. ABSTAINS on a uid-less read, same rule
        // as the latest-read ref: binding a new token to an ERASED
        // identity would fail comparison (a) forever — the last-known
        // identity stands until a uid-ful read supersedes it.
        if (approvalData.rarUid !== undefined) approvalTokenRoundUidRef.current[approvalData.name] = approvalData.rarUid;
      } else {
        // A token-less replacement read invalidates the cached binding — a
        // later decision must take the missing-binding refresh path, never
        // send a stale token bound to different card content (every
        // decision uses the server-issued token for the displayed content).
        delete approvalReviewTokensRef.current[approvalData.name];
        delete approvalTokenRoundUidRef.current[approvalData.name];
      }
      setSideCardApproval(approvalData);
      // CR #9: an authorized read restores access — the notice goes, and
      // the denial latch must not outlive the recovery (a stale
      // approvalDenied would keep the watchdog disarmed for a later
      // same-RR RAR — the per-RR reset's own comment states the invariant).
      setApprovalAccessRevoked(null);
      setApprovalDenied(false);
      // The fresh read's card is current: it may disarm the watchdog.
      setSideCardStale(false);
      setCurrentPhase("decision");
      userScrolledUpRef.current = false;
    });
  }, [statusPhase, statusMetadata, setMessages, setCurrentPhase, setError, mcpOptions, effectiveRrId, lifecycle, getConversationGeneration, isConversationCurrent, isSameInvestigation, freezeReadObservedResolution]);

  useEffect(() => {
    if (statusPhase && Object.hasOwn(PHASE_MAP, statusPhase)) {
      const mapped = PHASE_MAP[statusPhase];
      if (statusPhase === "AwaitingApproval") {
        setCurrentPhase("decision");
      } else {
        setCurrentPhase((prev) => maxChatPhase(prev, mapped) ?? mapped);
      }
    }
  }, [statusPhase, setCurrentPhase]);

  const sessionResetRef = useRef<Set<string>>(new Set(restoredRrIds));
  // When a restored rrId is re-referenced on the live stream, re-enable its
  // one-shot terminal reset (D10 round-5 amendment) — exactly once per id,
  // so returning to a completed live RR does not re-arm its consumed reset.
  const resetReArmedRef = useRef<Set<string>>(new Set());
  useEffect(() => {
    if (isLiveRrId(rrId) && !resetReArmedRef.current.has(rrId)) {
      resetReArmedRef.current.add(rrId);
      sessionResetRef.current.delete(rrId);
    }
  }, [rrId, isLiveRrId, liveRrIdVersion]);
  // CodeRabbit round-3 follow-up: in the commit where effectiveRrId switches
  // to a new RR, this effect's closure can still capture the PREVIOUS RR's
  // terminal state (useRRStatus's isTerminal reset lands only after the
  // flush). Skip the transition commit; a genuine terminal for the new RR
  // re-fires once its own status lands.
  const prevEffectiveRrIdRef = useRef<string | undefined>(effectiveRrId);
  useEffect(() => {
    const rrIdChanged = prevEffectiveRrIdRef.current !== effectiveRrId;
    prevEffectiveRrIdRef.current = effectiveRrId;
    if (rrIdChanged) return;
    // #295: a pre-connect rr_not_found (neverConnectedNotFound) is a
    // visibility race, not a genuine terminal — it must never consume the
    // one-shot reset, queue an "unknown"-phase deferred context, or rotate
    // the conversation context; the rr-watchdog retries it, and every retry
    // that re-latches would otherwise repeat the whole reset body (context
    // churn + stacked deferred-context blocks in the next sent message).
    // A genuine terminal never has the latch set (a phase was delivered
    // first), so its reset is unaffected.
    if (isTerminal && !neverConnectedNotFound && effectiveRrId && !sessionResetRef.current.has(effectiveRrId)) {
      sessionResetRef.current.add(effectiveRrId);
      const meta = statusMetadata ?? {};
      // Contract: the deferred context never carries a coerced value.
      const metaKind = asNullableString(meta.kind);
      const metaTarget = asNullableString(meta.target);
      addPendingContext(buildDeferredContext(effectiveRrId, statusPhase ?? "unknown", {
        target: metaKind && metaTarget ? `${metaKind}/${metaTarget}` : (metaTarget ?? undefined),
        resource: asNullableString(meta.resource) ?? undefined,
        alert_name: (asNullableString(meta.alert_name) ?? asNullableString(meta.signal_name)) ?? undefined,
      }));
      resetContext();
    }
  }, [isTerminal, effectiveRrId, statusPhase, statusMetadata, addPendingContext, resetContext, neverConnectedNotFound]);

  // #295 rr-watchdog (see APPROVAL_RESYNC_INTERVAL_MS's comment): while an
  // autonomous-path rr_id is live, the chat stream has closed, and nothing
  // (no approval card, no denied card, no workflow-selection decision for
  // this RR) has yet come of it, periodically resync the status
  // subscription. Each resync replays the backend's current RR phase + (at
  // AwaitingApproval) approval_request_name, so the existing fetch effect
  // above renders the card — the whole point is to remove the sub-second
  // pickup-ordering dependence of the confirmation-reply → /a2a/status →
  // AwaitingApproval-fallback chain.
  // Arms through a pre-connect not_found latch too ((!isTerminal ||
  // neverConnectedNotFound) — an RR-visibility race must not permanently
  // kill the autonomous path) and stays armed while exactly AwaitingApproval
  // is observed with no card yet (covers a transiently-failed RAR fetch
  // after its #295 latch-clear). Everything else disarms it: a rendered
  // card, a permission-denied card, an interactive or escape-hatch decision
  // message for this RR, an execution/verifying phase, or a genuine
  // terminal RR. The terminal-reset effect above is gated OFF the
  // never-connected latch (it is not a genuine terminal, so it never
  // consumes the one-shot reset, queues a deferred context, or rotates the
  // conversation id); the tick's sessionResetRef.delete below is legacy
  // belt-and-suspenders for that same entry.
  const watchdogStartedAtRef = useRef<{ rrId?: string; startedAt: number }>({ startedAt: 0 });
  const prevWatchdogRrIdRef = useRef<string | undefined>(effectiveRrId);
  // #295: read-only mirror for the tick's diagnostic log — keeps
  // statusConnection OUT of the interval effect deps (a reconnect flip
  // around each resync must not tear down and restart the countdown).
  const statusConnectionRef = useRef(statusConnection);
  useEffect(() => {
    statusConnectionRef.current = statusConnection;
  }, [statusConnection]);
  useEffect(() => {
    // #295: per-RR reset — approvalDenied from a previous RR's fetch must
    // not disarm this RR's watchdog, and the deadline window restarts.
    if (prevWatchdogRrIdRef.current !== effectiveRrId) {
      prevWatchdogRrIdRef.current = effectiveRrId;
      setApprovalDenied(false);
      // R4: approvalRoundUidRef needs NO per-RR reset — it replaces
      // the sequence map (which survived the RR switch) and uid equality
      // carries no epoch to fake; the value itself supersedes. The
      // retired markerUidAtRead/PhaseExit resets existed only to scope the
      // epoch comparison.
      // approvalTokenRoundUidRef stays: it is RAR-scoped and lives with the
      // cached token, which a retained card carries across the RR switch —
      // clearing it here would orphan the association a later denial keys
      // on. It dies with the token (stripCardBindingToken) or the
      // conversation (clearConversation).
      // CR #9: the per-RR reset clears a stale access-changed notice with
      // the rest of the approval owner state.
      setApprovalAccessRevoked(null);
      if (watchdogStartedAtRef.current.rrId !== effectiveRrId) {
        watchdogStartedAtRef.current = { rrId: effectiveRrId, startedAt: Date.now() };
      }
    }
  }, [effectiveRrId]);
  // The authoritative approval surface for THIS RAR: the side card the
  // verified read rendered — RAR-scoped against the CURRENT status
  // metadata (name-matched across spellings by the shared matcher, so a
  // retained prior-RAR card never disarms a new RR's watchdog — the
  // pickup contract) — or a definitive permission denial. Marker presence
  // alone NEVER disarms: the transcript marker is inert history; a
  // transient read failure must keep the resync retrying pickup.
  // Accepted residual: an SSE marker whose status replays never
  // carry approval_request_name keeps the watchdog armed for the bounded
  // 600s window (~20 resyncs) — noisy, not silent.
  const currentRarName = asNullableString(statusMetadata?.approval_request_name);
  const approvalSurfaceEstablished =
    (sideCardApproval !== null && !sideCardStale && currentRarName !== null && matchesRarName(sideCardApproval.name, currentRarName)) ||
    approvalDenied;
  const watchdogArmed =
    Boolean(effectiveRrId)
    && !isStreaming
    && !interactiveShapeBlocksWatchdog
    && !approvalSurfaceEstablished
    && (!isTerminal || neverConnectedNotFound)
    && (!sawExecutionPhase || statusPhase === "AwaitingApproval");
  useEffect(() => {
    if (!watchdogArmed) return;
    const rrId = effectiveRrId!;
    console.info("[rr-watchdog] armed", { rrId, statusPhase, statusConnection: statusConnectionRef.current, neverConnectedNotFound });
    const interval = setInterval(() => {
      const elapsed = Date.now() - watchdogStartedAtRef.current.startedAt;
      if (watchdogStartedAtRef.current.rrId !== rrId || elapsed > APPROVAL_PICKUP_WATCHDOG_MS) {
        console.info("[rr-watchdog] stopping", { rrId, elapsedMs: elapsed });
        clearInterval(interval);
        return;
      }
      if (neverConnectedNotFound) {
        // Belt-and-suspenders for the one-shot reset entry: the reset
        // effect is itself gated off the never-connected latch, so it
        // cannot add the entry; this covers any restored-rrId seed corner
        // that pre-populated sessionResetRef with the current rrId.
        sessionResetRef.current.delete(rrId);
      }
      console.info("[rr-watchdog] resync tick", { rrId, statusPhase, statusConnection: statusConnectionRef.current, neverConnectedNotFound, elapsedMs: elapsed });
      resync();
    }, APPROVAL_RESYNC_INTERVAL_MS);
    return () => clearInterval(interval);
    // Deliberately lean deps: message identity never enters DIRECTLY — only
    // through the derived booleans (approvalSurfaceEstablished /
    // interactiveShapeBlocksWatchdog) whose flips legitimately re-arm — and
    // statusConnection is read through a ref (a reconnect flip around each
    // resync must not reset the 30s countdown).
  }, [watchdogArmed, effectiveRrId, isStreaming, sawExecutionPhase, statusPhase, isTerminal, neverConnectedNotFound, approvalSurfaceEstablished, interactiveShapeBlocksWatchdog, resync]);

  // OCR round-2 25be9c7: both conversation-clear success branches reset the
  // latched follow-up state; one helper keeps them from drifting.
  const clearFollowupState = useCallback(() => {
    setTerminalRrId(undefined);
    setFollowupBlocked(undefined);
  }, []);

  // #397: typed session-class rejections disable the follow-up composer with
  // the honest reason (the owner surfaces followupBlocked; the presenter
  // disables the send affordance). Refusals and per-question errors do NOT
  // block — the composer stays enabled for the next question. Owner
  // decision (2026-12-21, corpus-grounded): the blocking set is the
  // session-class trio only — per-action denials follow the corpus AC-6
  // pattern (IT-CONSOLE-CANCEL-002: denied action renders its error, the
  // affordance stays), and unauthenticated loss fences the whole lifecycle
  // making composer state moot. Prefix-matched for prose-embedded tolerance.
  const handleFollowupOutcome = useCallback((outcome: FollowupSendOutcome) => {
    if (outcome.kind === "error") {
      // OCR round-4: the matcher is the shared isFollowupBlockingRejection
      // helper (one shape, boundary = non-identifier delimiter).
      const blocked = isFollowupBlockingRejection(outcome.message);
      if (blocked) setFollowupBlocked(outcome.message);
    }
  }, []);

  // Grounded round-11 (O3): the shared dispatch tail. Clears the composer,
  // anchors the scroll, restores the draft when the send did NOT dispatch
  // (pre-dispatch bail: rate limit, stale lifecycle, the SI-10 byte
  // refusal). A REJECTION reaching the catch is an unexpected
  // throw the hook did not settle itself (every wire failure settles in the
  // hook) — nothing specific was surfaced, so the generic message is the
  // first and only error, and the draft is NOT restored over the
  // already-published user bubble. (A future PRE-publication throw would
  // also drop the draft — accepted residual: every current throw site is
  // post-publication.) logLabel/userMessage are parameterized so
  // the follow-up and A2A branches keep their distinct surfaces without
  // duplicating the contract.
  const dispatchWithDraftRestore = (text: string, dispatch: () => Promise<boolean>, logLabel: string, userMessage: string): void => {
    setInvestigationCancelled(false);
    // An explicit send ends the restored read-only state — the live stream
    // (not cached content) re-establishes status and actions (D7 /
    // wiring finding 3: a LIVE-observed armed pane is live again; kept
    // in the shared tail so a future arming path cannot leave the flag
    // latched on a dispatched send — the pre-dispatch preparing bail above
    // intentionally does NOT unfence: nothing was sent).
    if (restoredReadOnly) {
      setRestoredReadOnly(false);
      setCurrentPhase(undefined);
    }
    setInput("");
    if (inputRef.current) inputRef.current.style.height = "auto";
    userScrolledUpRef.current = userScrolledUpAfterSubmit(userScrolledUpRef.current, text);
    void dispatch()
      .then((dispatched) => { if (!dispatched) setInput(text); })
      .catch((err: unknown) => {
        console.error(logLabel, err);
        setError(userMessage);
      });
    requestAnimationFrame(() => {
      const el = scrollRef.current;
      if (el) el.scrollTo({ top: el.scrollHeight, behavior: "smooth" });
    });
  };

  const submitInput = (text: string) => {
    if (!canSendMessage()) {
      setError(FRESH_CONTEXT_ERROR);
      return;
    }
    // #397 (ADR-014 Rev 1 rule 11): a terminal pane's composer drives
    // kubernaut_followup_query over the follow-up client — NEVER the A2A
    // path (AC-4: no KA forwarding). The armed-but-unpublished window (the
    // client publishes via setState after the effect) renders the honest
    // preparing state instead of falling through to A2A or dropping the
    // message silently.
    if (followupArmed) {
      // the blocked reason renders exactly ONCE — the
      // composer-level alert (role=alert, rendered under the identical
      // followupArmed && followupBlocked condition, WCAG 4.1.3-bound to the
      // composer it gates). The submit attempt is a deliberate no-op: a
      // second setError mint would duplicate the alert.
      if (followupBlocked) return;
      if (!followupClient) {
        setError("Preparing the follow-up session — ask again in a moment.");
        return;
      }
      // Grounded round-11 (O3): ONE dispatch tail — the follow-up and A2A
      // branches share dispatchWithDraftRestore (clear, scroll, draft
      // restore on pre-dispatch bail, diagnosable error logging) so the
      // contract cannot drift between siblings.
      dispatchWithDraftRestore(
        text,
        () => sendMessage(text, { followup: { client: followupClient, rrId: terminalRrId!, onOutcome: handleFollowupOutcome } }),
        "follow-up dispatch failed",
        FOLLOWUP_DISPATCH_FAILED_MESSAGE,
      );
      return;
    }
    // Grounded round-11 (O3): the A2A sibling routes through the SAME
    // dispatchWithDraftRestore — one contract, two branch-specific
    // messages.
    dispatchWithDraftRestore(
      text,
      () => sendMessage(text),
      "message dispatch failed",
      A2A_DISPATCH_FAILED_MESSAGE,
    );
  };

  const handleSubmit = (e: FormEvent) => {
    e.preventDefault();
    const text = input.trim();
    if (!text) return;
    submitInput(text);
  };

  const handleKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      const text = input.trim();
      if (!text) return;
      submitInput(text);
    }
  };

  // #397 (post-implementation review, wiring finding 1): suggestion chips
  // route through submitInput so an armed terminal pane can NEVER send A2A
  // from a suggestion (ADR-014 rule 11) and the blocked-composer gate
  // applies. The old direct sendMessage bypassed both.
  const handleSuggest = (text: string) => {
    submitInput(text);
  };

  // WelcomeState's "Investigate ..."/"Fix ..." mode hints are templates, not
  // complete commands -- filling+focusing (not sending) lets the user just
  // type the target rather than firing off an incomplete request.
  const handleFillTemplate = useCallback((text: string) => {
    setInput(text);
    requestAnimationFrame(() => {
      const el = inputRef.current;
      if (!el) return;
      el.focus();
      el.setSelectionRange(text.length, text.length);
    });
  }, [setInput]);

  const canCancelInvestigation = Boolean(
    effectiveRrId &&
    !restoredReadOnly &&
    investigationEngaged &&
    !isTerminal &&
    !workflowActionTaken &&
    !investigationCancelled,
  );

  const handleCancelInvestigation = useCallback(async () => {
    if (restoredReadOnly) { setError(RESTORED_READ_ONLY_ERROR); return; }
    if (!effectiveRrId || cancellingInvestigation || investigationCancelled) return;

    const conversationGeneration = getConversationGeneration();
    // Round 6 (r4939633150): fence to the STREAM as well — a newer
    // investigation's stream starts before its rr is live-observed, so the
    // rrId fence alone cannot cover that window.
    const dispatchedStreamEpoch = getStreamEpoch();
    // Round 15 M2: this request owns the pending flag until a newer request
    // or an explicit clear invalidates the token.
    cancelRequestTokenRef.current += 1;
    const cancelToken = cancelRequestTokenRef.current;
    setCancellingInvestigation(true);
    // R18-3: remember WHICH RR this Cancel targets so the close gate can
    // scope its suppression to that RR alone.
    setCancellingInvestigationRr(effectiveRrId);
    const releaseIfOwned = () => {
      if (cancelRequestTokenRef.current === cancelToken) {
        setCancellingInvestigation(false);
        setCancellingInvestigationRr(null);
      }
    };
    const res = await callMcpTool("kubernaut_cancel", { rr_id: effectiveRrId }, mcpOptions);
    if (
      isStaleMcpResult(res) ||
      !(lifecycle?.isCurrent() ?? true) ||
      !isConversationCurrent(conversationGeneration) ||
      // CodeRabbit #360 round 6 (r4939583120): fence the response to the
      // investigation it was dispatched for — a newer investigation's
      // stream must never be aborted by RR A's late Cancel. (Round 8: the
      // rrId clause below only holds until B's rr is live-observed; the
      // STREAM clause is what blocks the earlier window — after ANY new
      // send, A's response is stale even while the rrId still matches.)
      !isSameInvestigation(effectiveRrId) ||
      // Round 6 (r4939633150): the stream fence — the rrId above still
      // identifies A until B's rr event lands; the epoch blocks the abort
      // the moment ANY new send replaced the stream the Cancel was
      // dispatched against.
      getStreamEpoch() !== dispatchedStreamEpoch
    ) {
      // Round 5 (r4938944059): the operation was retired — an explicit
      // clear advanced the generation, the MCP session went stale, or a
      // newer investigation took over. Release the pending latch ONLY if
      // this request still owns it (round 15 M2: an invalidation from a
      // clear, or a newer dispatch, means it does not), and do NOT apply
      // the stale response to the newer conversation (pre-fix this early
      // return stranded cancellingInvestigation and disabled Cancel for
      // every subsequent investigation in the pane).
      releaseIfOwned();
      return;
    }
    if (res.error) {
      setError(res.error.message);
      releaseIfOwned();
      return;
    }

    cancelStream();
    setInvestigationCancelled(true);
    setCurrentPhase("complete");
    releaseIfOwned();
  }, [effectiveRrId, cancellingInvestigation, investigationCancelled, mcpOptions, setError, cancelStream, setCurrentPhase, lifecycle, getConversationGeneration, getStreamEpoch, isConversationCurrent, isSameInvestigation, restoredReadOnly]);

  // #340 (kubernaut#2370 / PR #2785): the browser-safe abandonment
  // cancellation — the third and last cancellation path (O02, M-5). It fires
  // ONLY from the browser lifecycle handler (pagehide; beforeunload is
  // deliberately not a trigger), only
  // while an active interactive investigation exists, through the same gate
  // state as the explicit Cancel action. Stop (stream abort, above) and
  // Cancel (MCP kubernaut_cancel, above) keep their own paths and evidence.
  // Referential-stability contract (OCR review): this memo keys on the
  // authProvider OBJECT. The production host passes a referentially stable
  // provider (App.tsx's sharedAuthProvider is module-level; KubernautChat
  // preserves it field-wise through rebuilt context values), so the memo —
  // and with it the prewarmed token and the sentRrIds idempotency set —
  // survives re-renders. A genuinely NEW provider (auth method swap) is the
  // one legitimate rebuild: the armed-prewarm effect below depends on the
  // sender, so it re-registers and re-prewarms immediately. An UNSTABLE
  // provider (new object every render) would churn both — hosts must not
  // do that.
  const abandonmentSender: AbandonmentCancelSender = useMemo(
    () => createAbandonmentCancelSender({
      baseUrl: configCtx?.backendUrl,
      fetchImpl: configCtx?.fetchFn,
      getToken: authProvider ? () => authProvider.getToken() : undefined,
    }),
    [configCtx?.backendUrl, configCtx?.fetchFn, authProvider],
  );
  const abandonmentArmed = Boolean(
    effectiveRrId &&
    investigationEngaged &&
    !restoredReadOnly &&
    !isTerminal &&
    !workflowActionTaken &&
    !investigationCancelled &&
    // R18-3 (4956070397): scope the pending-Cancel suppression to its target
    // RR — Cancel pending for A must not disarm abandonment for a live B
    // that took over the pane; suppression is preserved exactly when the RR
    // being closed IS the one with Cancel pending.
    !(cancellingInvestigation && cancellingInvestigationRr === effectiveRrId),
  );
  // The unload handler must read the LATEST gate, never a stale closure —
  // same discipline as the pagehide draft flush above. It carries the store
  // (not the keys) so the M-6 record goes through the store's own
  // tombstone/closed/size write discipline, never a raw storage bypass.
  const abandonmentGateRef = useRef<{ rrId?: string; armed: boolean; store?: ChatOwnerHistory["store"] }>({ armed: false });
  useEffect(() => {
    abandonmentGateRef.current = { rrId: effectiveRrId, armed: abandonmentArmed, store: history?.store };
  }, [effectiveRrId, abandonmentArmed, history]);
  const abandonmentLifecycleRef = useRef(lifecycle);
  useEffect(() => { abandonmentLifecycleRef.current = lifecycle; }, [lifecycle]);
  useEffect(() => {
    const onAbandonmentUnload = () => {
      const gate = abandonmentGateRef.current;
      // Fires on abandonment of an ACTIVE interactive investigation only:
      // no rr_id, a restored-read-only transcript, a terminal session, a
      // resolved workflow, or an in-flight/completed explicit Cancel all
      // disarm it. Already-terminal is a client no-op on top of the server's
      // idempotent no-op.
      if (!gate.armed || !gate.rrId) return;
      // Sign-out fence (M-7/AC-12): once the lifecycle is superseded
      // (sign-out started, sid rotated), a stale identity never sends.
      if (!(abandonmentLifecycleRef.current?.isCurrent() ?? true)) return;
      const dispatched = abandonmentSender.send(gate.rrId);
      if (dispatched) {
        // M-6: a cancellation was requested. Record it in the scoped
        // snapshot so the restored transcript presents that fact honestly
        // and the session_replay handback is never attempted for it. Both
        // writes below are order-independent with the draft-flush save (whose
        // listener re-registers per message change and may run before or
        // after this one): the ref feeds the flush's save input, and the
        // store method re-reads the just-flushed snapshot when the flush
        // ran first.
        ensureAbandonmentSeeded();
        const recorded = abandonmentCancelledRef.current ?? [];
        if (!recorded.includes(gate.rrId)) abandonmentCancelledRef.current = [...recorded, gate.rrId];
        gate.store?.recordAbandonmentCancelled(gate.rrId);
      }
    };
    // pagehide ONLY, deliberately (CodeRabbit round 2): it is the one
    // browser-lifecycle event that means actual abandonment — it fires after
    // the leave is a done deal, never while a cancelable beforeunload
    // confirmation dialog is up. Nothing in the app may ever register a
    // beforeunload dialog: a user who clicks "Stay on page" must not have
    // had their investigation terminalized server-side, and this dispatch
    // cannot be undone. pagehide is supported by every evergreen browser and
    // covers tab close, link navigation and reload.
    window.addEventListener("pagehide", onAbandonmentUnload);
    return () => {
      window.removeEventListener("pagehide", onAbandonmentUnload);
    };
  }, [abandonmentSender]);
  // #358 (ADR-014 §3): pane-close abandonment — the same gate, fence and
  // M-6 record as the pagehide path, invoked by the dock when the operator
  // closes a pane with a live investigation. Closing a pane is NOT Stop and
  // NOT Cancel (O02/M-5); it is the operator abandoning the conversation,
  // so the keepalive POST fires through the identical discipline.
  const abandonActiveInvestigation = useCallback(() => {
    const gate = abandonmentGateRef.current;
    if (!gate.armed || !gate.rrId) return;
    if (!(abandonmentLifecycleRef.current?.isCurrent() ?? true)) return;
    const dispatched = abandonmentSender.send(gate.rrId);
    if (dispatched) {
      ensureAbandonmentSeeded();
      const recorded = abandonmentCancelledRef.current ?? [];
      if (!recorded.includes(gate.rrId)) abandonmentCancelledRef.current = [...recorded, gate.rrId];
      gate.store?.recordAbandonmentCancelled(gate.rrId);
    }
  }, [abandonmentSender, ensureAbandonmentSeeded]);
  // Prewarm the bearer token while the page is alive: the unload handler
  // cannot await getToken, and the oauth2-proxy cookie path (empty token)
  // carries the request when no browser token exists. Re-prewarm on
  // visibilitychange→hidden AND on a lightweight interval while armed (OCR
  // review): a multi-hour FOREGROUND armed investigation never fires
  // visibilitychange, and an expiring-token host would otherwise attach a
  // stale Authorization header at unload and lose the cancellation to a 401
  // where the cookie path alone would have delivered it. The interval does
  // NOT claim freshness for a tab hidden for hours (browsers throttle
  // background timers) — that path relies on the hide-time re-prewarm, and
  // a refresh failure drops the token so send() falls back to the cookie
  // path. refreshToken is re-entrancy safe (last-started refresh owns the
  // write), so the interval and visibilitychange can overlap.
  useEffect(() => {
    if (!abandonmentArmed) return;
    void abandonmentSender.refreshToken();
    const onHidden = () => {
      if (document.visibilityState === "hidden") void abandonmentSender.refreshToken();
    };
    document.addEventListener("visibilitychange", onHidden);
    const prewarmTimer = window.setInterval(
      () => void abandonmentSender.refreshToken(),
      ABANDONMENT_CANCEL_PREWARM_INTERVAL_MS,
    );
    return () => {
      document.removeEventListener("visibilitychange", onHidden);
      window.clearInterval(prewarmTimer);
    };
  }, [abandonmentArmed, abandonmentSender]);
  // M-6: a restored transcript whose investigation had a cancellation
  // requested on abandonment renders that fact honestly; the restore path
  // itself already attempts nothing (presentation-only rrIds).
  // The marker ref needs no post-mount latch: persistSnapshot lazy-seeds it
  // at read time (see the #340 M-6 comment there), and clearConversation's
  // [] reset keeps once-per-owner semantics across a degradation flip.
  const restoredAbandonmentCancelled = useMemo(() => {
    if (!history?.restored) return false;
    const cancelled = history.restored.abandonmentCancelledRrIds;
    if (cancelled.length === 0) return false;
    for (const rrId of history.restored.restoredRrIds) {
      if (cancelled.includes(rrId)) return true;
    }
    return false;
  }, [history]);
  // The handlers below no longer call a local emitAuditEvent(). That helper
  // only ever wrote to console.log (gated behind
  // import.meta.env.VITE_AUDIT_LOGS, itself unset in any real deployment) --
  // it was never wired to a real audit sink, so it produced no actual
  // security/compliance trail. That trail is produced upstream by AF, which
  // observes every kubernaut_* tool call it services and forwards them to KA
  // for durable event logging -- the console re-deriving/duplicating it
  // client-side was both redundant and misleading (a no-op masquerading as
  // an audit log). Removing the dead client-side logging is part of pushing
  // all auditing responsibility to AF/KA where it can actually be persisted.
  const handleExecuteWorkflow = useCallback(
    async (workflowId: string, decisionRrId?: string) => {
      if (restoredReadOnly) { setError(RESTORED_READ_ONLY_ERROR); return; }
      // R18-1 (CodeRabbit 4956070387): the card's TURN-BOUND RR identity —
      // the rrId useChat bound from the card's own turn (its stream's rr
      // events land on the active message), never re-resolved from the live
      // effective RR at click time. An rrId-less card is a card whose turn
      // observed NO remediation request: refuse it rather than borrowing a
      // later turn's RR; a rotated card fails closed instead of pairing A's
      // workflow_id with rr_id: B.
      const dispatchedRrId = decisionRrId;
      if (!dispatchedRrId) {
        setError("This decision card is not bound to a remediation request. Start a new investigation to act on it.");
        setWorkflowResetToken((token) => token + 1);
        return;
      }
      if (dispatchedRrId !== effectiveRrId) {
        // The card belongs to a previous remediation request whose RR is no
        // longer current: fail closed instead of pairing its workflow_id
        // with a newer investigation. A card whose OWN RR is still current
        // stays retryable when its selection settles.
        setError("This decision belongs to a previous remediation request that is no longer active. Start a new investigation to act on it.");
        setWorkflowResetToken((token) => token + 1);
        return;
      }
      if (workflowActionTaken) {
        setError("Workflow action already taken for this remediation.");
        setWorkflowResetToken((token) => token + 1);
        return;
      }
      // CodeRabbit #360 round 9 (r4948673722): the in-flight selection guard
      // lives in the OWNER — WorkflowCards' local latch resets on a
      // minimize→restore presenter remount, which must not re-enable
      // Execute mid-flight. Scoped to the RR (a hung request for one RR
      // never blocks another); cleared in the finally ONLY when it still
      // matches the dispatch rrId.
      if (pendingWorkflowSelection === dispatchedRrId) return;
      const conversationGeneration = getConversationGeneration();
      // Round 6 (r4939633150): the stream-epoch fence (see handleCancelInvestigation).
      const dispatchedStreamEpoch = getStreamEpoch();
      setPendingWorkflowSelection(dispatchedRrId);
      try {
      // Select directly from the presented decision when one exists. The
      // model's kubernaut_discover_workflows turn can be skipped entirely
      // when the session enters presentation recovery (the checkpoint tool
      // filter strips every tool except kubernaut_present_decision), leaving
      // driver.DiscoveryResult unset and the select failing with
      // discovery_required — but re-discovering on EVERY execute is not
      // protocol-safe: a re-read of the stored RCA can return a
      // human-review result that overwrites the session's successful
      // recommendation (kubernaut#2779 — the decision presented by
      // kubernaut_present_decision is destroyed by the redundant discover).
      // So: try the select first and only fall back to a discovery refresh
      // when the backend reports the session has no usable discovery
      // (discovery_required) or the workflow_id is stale (invalid_workflow).
      const discoveryRequired = (message: string) =>
        /discovery_required|discover_workflows must be called|invalid_workflow|not found in discovery results/.test(message);
      let res = await callMcpTool("kubernaut_select_workflow", {
        rr_id: dispatchedRrId,
        workflow_id: workflowId,
      }, mcpOptions);
      // Round 6 (r4939583120): the rrId fence — a late response for this
      // investigation must not mutate a newer one (see isSameInvestigation).
      if (isStaleMcpResult(res) || !(lifecycle?.isCurrent() ?? true) || !isConversationCurrent(conversationGeneration) || !isSameInvestigation(dispatchedRrId) || getStreamEpoch() !== dispatchedStreamEpoch) return;
      // #416 c5a561 sweep (round-3): the marker test never runs on a
      // body-quoting -1 — its message embeds untrusted wire text, and a
      // poisoned marker must not convert an unknown-outcome select into a
      // discovery refresh plus a re-dispatch (mirrors the bindingDenial -1
      // discipline below; the exported predicate is the shared name for it).
      if (res.error && !isBodyQuotingMcpError(res.error) && discoveryRequired(res.error.message)) {
        // The session had no usable discovery result (presentation
        // recovery): refresh discovery once and retry the select.
        const discovery = await callMcpTool("kubernaut_discover_workflows", { rr_id: dispatchedRrId }, mcpOptions);
        if (isStaleMcpResult(discovery) || !(lifecycle?.isCurrent() ?? true) || !isConversationCurrent(conversationGeneration) || !isSameInvestigation(dispatchedRrId) || getStreamEpoch() !== dispatchedStreamEpoch) return;
        if (discovery.error) {
          setError(discovery.error.message);
          setWorkflowResetToken((token) => token + 1);
          return;
        }
        res = await callMcpTool("kubernaut_select_workflow", {
          rr_id: dispatchedRrId,
          workflow_id: workflowId,
        }, mcpOptions);
        if (isStaleMcpResult(res) || !(lifecycle?.isCurrent() ?? true) || !isConversationCurrent(conversationGeneration) || !isSameInvestigation(dispatchedRrId) || getStreamEpoch() !== dispatchedStreamEpoch) return;
      }
      if (res.error) {
        setError(res.error.message);
        // A failed selection must not leave the decision card permanently
        // latched (WorkflowCards disables its buttons on the confirm click):
        // bump the reset token so the operator can retry — e.g. when a fast
        // Execute hits select_workflow's discovery_required gate while
        // KubernautAgent's async discovery is still completing.
        setWorkflowResetToken((token) => token + 1);
        return;
      }
      // CodeRabbit 4962342038: record the resolution against the RR the
      // request was DISPATCHED for (=== effectiveRrId here, guaranteed by the
      // guard above) so the recorded id always matches the request and its
      // response fence.
      markWorkflowResolved(dispatchedRrId, session.storage);
      setCurrentPhase((prev) => maxChatPhase(prev, "remediation") ?? "remediation");
      const resBody = res.result as { phase?: string } | undefined;
      if (resBody?.phase && Object.hasOwn(PHASE_MAP, resBody.phase)) {
        const mapped = PHASE_MAP[resBody.phase];
        setCurrentPhase((prev) => maxChatPhase(prev, mapped) ?? mapped);
      }
      } finally {
        // Round 9 (r4948673722): every exit — success, error paths, the
        // three fence returns, and the discovery-retry branch — clears the
        // pending selection ONLY when it still matches this dispatch (a
        // newer RR's pending state must survive a stale completion's
        // finally).
        setPendingWorkflowSelection((current) => (current === dispatchedRrId ? null : current));
      }
    },
    [effectiveRrId, pendingWorkflowSelection, workflowActionTaken, setCurrentPhase, setError, mcpOptions, lifecycle, session, getConversationGeneration, getStreamEpoch, isConversationCurrent, isSameInvestigation, restoredReadOnly],
  );

  // kubernaut#2760: re-read the approval request so a fresh review_token is
  // captured and the rendered card shows the CURRENT content — a decision must
  // bind to what the reviewer actually sees, so the whole card is replaced,
  // never just the token. Used when a decision cannot be bound (no token in
  // hand) or was definitively denied for a stale binding: in both cases
  // nothing was recorded and the only way forward is a fresh read.
  // Returns true only when the re-read succeeded and supplied a binding;
  // "denied" when the re-read was permission-denied (the matching card is
  // cleared and the access-changed notice set); "unbound" when the re-read
  // LANDED but carried no binding (a token-less read — its ref writes
  // happened, so the caller's baselines absorb them); plain false when the
  // re-read never landed (transport failure or superseded ownership — no
  // writes happened).
  const refreshApprovalBinding = useCallback(
    async (rarName: string, conversationGeneration: number, fence?: () => boolean): Promise<"denied" | "unbound" | boolean> => {
      // CR #8: this refresh joins the shared latest-read sequence.
      const myReadSeq = ++approvalReadSeqRef.current;
      // The mid-flight supersession snapshot (same contract as the status
      // path): an SSE re-arm during this refresh's flight must survive the
      // landing.
      const markerUidAtReadStart = messagesRef.current.findLast((m) => m.approvalRef?.ref !== undefined && matchesRarName(m.approvalRef.ref, rarName))?.rarUid;
      let res: Awaited<ReturnType<typeof callMcpTool>>;
      try {
        res = await callMcpTool("kubernaut_get_approval_request", { rar_id: rarName }, mcpOptions);
      } catch {
        // Transport failure: no binding was obtained.
        return false;
      }
      // Round 15 M1 (review 6374708954): the caller's CAPTURED fence
      // (lifecycle, conversation, RR, stream epoch) gates the card and
      // token-cache mutations BELOW — a newer investigation starting while
      // the refresh was pending must not receive this refresh's writes.
      if (isStaleMcpResult(res) || !(lifecycle?.isCurrent() ?? true) || !isConversationCurrent(conversationGeneration)) return false;
      if (fence && !fence()) return false;
      // CR #8: a superseded refresh (a newer read started after this one)
      // writes nothing.
      if (myReadSeq !== approvalReadSeqRef.current) return false;
      // CR #9 parity: the refresh is a READ — a permission-denied result
      // clears the matching card and reports the change exactly like the
      // status path. The DENIAL LATCH is scoped to the CURRENT status RAR:
      // the refresh may serve a RETAINED prior-RAR card while the current
      // RAR's pickup is pending — a cross-RAR denial must not disarm the
      // current RAR's watchdog (the silent-miss class). Any other error
      // stays a generic no-binding result.
      if (res.error) {
        if (isPermissionDeniedError(res.error)) {
          const currentName = asNullableString(statusMetadata?.approval_request_name);
          if (currentName !== null && matchesRarName(rarName, currentName)) {
            setApprovalDenied(true);
          }
          if (sideCardApproval !== null && matchesRarName(rarName, sideCardApproval.name)) {
            delete approvalReviewTokensRef.current[sideCardApproval.name];
            // The uid association dies with the token (a later denial must
            // not key on an association whose binding no longer exists).
            delete approvalTokenRoundUidRef.current[sideCardApproval.name];
            setSideCardApproval(null);
            setApprovalAccessRevoked(sideCardApproval.name);
          }
          return "denied" as const;
        }
        return false;
      }
      const parsed = parseApprovalToolResult(res.result);
      // The no-data guard: an empty/unparseable payload maps to {} (the
      // standing fails-closed contract) and toApprovalRequest would
      // fabricate a DEFAULT-STUB card from it (name fallback, standing
      // deadline) — a fabricated card must never replace the operator's
      // card, clear the access/denial notices, or reach the marker stamp
      // as if it were live state. Keyed on the DTO's identity field via
      // the shared hasLiveDtoName (the mapper's own resolution levels —
      // near-misses like {foo: 1} or {spec: {}} are caught too). The
      // refresh returns plain false (nothing landed; the caller's
      // baseline and the could-not-be-read banner are the accurate
      // outcome). The status path's stub RENDER is the pre-existing
      // fails-closed contract (pinned by its own cell), out of this
      // change's scope.
      if (!hasLiveDtoName(parsed)) return false;
      const approvalData = toApprovalRequest(parsed, rarName);
      // The mid-flight supersession guard (same contract as the status
      // path, including the undefined-start first-pickup case): an SSE
      // re-arm landing on the marker during this refresh's flight changed
      // the owner uid to one this read does not vouch for — the landing
      // abstains entirely (plain false; nothing landed).
      const ownerUidNow = messagesRef.current.findLast((m) => m.approvalRef?.ref === approvalData.name)?.rarUid;
      const midFlightSuperseded = ownerUidNow !== undefined
        && ownerUidNow !== approvalData.rarUid
        && (markerUidAtReadStart === undefined || ownerUidNow !== markerUidAtReadStart);
      if (midFlightSuperseded) return false;
      // R3: the refresh is a read landing too — it learned the round
      // identity and supersedes a pre-existing resolution REGARDLESS of
      // the binding (a token-less refresh still learned both), so the
      // freeze, the ref-write, and the marker stamp all precede the token
      // check — the SAME ordering as the status path (freeze first), so
      // the two landing sites cannot diverge as either grows.
      freezeReadObservedResolution(approvalData.name);
      // The refresh's ref write ABSTAINS on a uid-less read, same rule as
      // the marker stamp and the status path (a uid-less read learned
      // nothing; erasing the last-known identity would fail comparison (a)
      // forever).
      if (approvalData.rarUid !== undefined) approvalRoundUidRef.current[approvalData.name] = approvalData.rarUid;
      setMessages((prev) =>
        // Owner branch via the shared read-landing stamp (reKeyOwnerMarker).
        // The refresh NEVER re-homes: it updates only markers already owned
        // this RAR (exact-ref findLastIndex) — the different-RAR slot
        // convergence is the status path's findApprovalMessageIndex
        // contract, which the refresh's caller (a dispatch for a RAR whose
        // marker the status path converged) presupposes.
        reKeyOwnerMarker(prev, approvalData.name, approvalData.rarUid) ?? prev);
      // The read-landing sibling set, shared by BOTH landed outcomes: an
      // authorized read — bound or not — replaces the card content (the
      // status path's token-less landing contract), clears the
      // access-revoked notice and the denial latch (CR #9: an authorized
      // read restores access; the latch must not outlive the recovery),
      // and marks the card current. The latch clear carries the SET's own
      // scoping guard: this refresh may serve a RETAINED prior-RAR card
      // while the current RAR's pickup is pending — a cross-RAR read must
      // not re-arm the current RAR's watchdog (the silent-miss class).
      setSideCardApproval((prev) =>
        prev === null || matchesRarName(prev.name, approvalData.name) || matchesRarName(prev.name, rarName) ? approvalData : prev,
      );
      setApprovalAccessRevoked(null);
      const currentName = asNullableString(statusMetadata?.approval_request_name);
      if (currentName !== null && matchesRarName(rarName, currentName)) setApprovalDenied(false);
      setSideCardStale(false);
      if (!approvalData.reviewToken) {
        // A read that observed no binding must not leave a stale token (or
        // its uid association) cached under the read's canonical name — a
        // name the caller's emptiness check may not have covered. The
        // LANDED spelling distinguishes this from a transport failure or a
        // superseded read (both plain false): the caller's notice baselines
        // must absorb THIS dispatch's own ref write (the read landed;
        // nothing superseded it) while still suppressing against a genuine
        // superseding read. (The card itself needs no strip here: the
        // missing-token caller reached this branch ONLY because the
        // dispatch-time cardToken restore found no card token, and the
        // binding-denial caller strips on every refreshed !== true — the
        // "unbound" spelling included.)
        delete approvalReviewTokensRef.current[approvalData.name];
        delete approvalTokenRoundUidRef.current[approvalData.name];
        return "unbound" as const;
      }
      // Key the cache on the read's canonical name: the decision handler
      // receives the card's name, which is the name this read returned.
      approvalReviewTokensRef.current[approvalData.name] = approvalData.reviewToken;
      // The token binds the content THIS refresh read — and the SAME
      // read's DTO uid. ABSTAINS on a uid-less read, same rule as the
      // latest-read ref and the status path (an erased identity would
      // fail comparison (a) forever).
      if (approvalData.rarUid !== undefined) approvalTokenRoundUidRef.current[approvalData.name] = approvalData.rarUid;
      return true;
    },
    [setSideCardApproval, setApprovalAccessRevoked, setApprovalDenied, setSideCardStale, setMessages, mcpOptions, lifecycle, isConversationCurrent, freezeReadObservedResolution, sideCardApproval, statusMetadata],
  );

  // CodeRabbit 4981715923 (PR #385): a stale reviewed-content binding must
  // be invalidated on the CARD as well as in the cache — a failed binding
  // re-read otherwise left the card carrying the token the backend just
  // rejected, and the next click copied it back into the cache
  // (unconditionally) and re-sent it. Stripping the token (NOT removing the
  // card — the resolution and re-read maps match by the marker's ref)
  // routes the retry through the missing-token branch for a fresh read.
  // RAR-name-scoped: it cannot touch a DIFFERENT RAR's messages, but if a
  // newer investigation's status path injected a FRESH token for the SAME
  // RAR between the denial and this strip, the strip deletes it too —
  // benign (the retry re-reads and rebinds), accepted residual.
  // 4982606523: the strip also drops the CACHE entry under the requested
  // name (the card's canonical name coincides with it on every reachable
  // path — the strip is called with the name the click bound from the
  // card) — so a cache write racing the strip can never be selected by a
  // retry.
  const stripCardBindingToken = useCallback((rarName: string) => {
    // The strip drops the token from the SIDE CARD and the CACHE
    // (under the requested name, which is the card's canonical name on
    // every reachable path) — stripping (NOT removing the
    // card; the resolution and re-read maps match by the marker's ref)
    // routes the retry through the missing-token branch for a fresh read.
    // RAR-name-scoped: it cannot touch a DIFFERENT RAR's side card.
    setSideCardApproval((prev) => {
      if (!prev || prev.name !== rarName) return prev;
      const { reviewToken: _stale, ...rest } = prev;
      return rest;
    });
    delete approvalReviewTokensRef.current[rarName];
    // The token's uid association dies with the token — a later denial must
    // not key on an association whose binding no longer exists.
    delete approvalTokenRoundUidRef.current[rarName];
  }, []);

  // A binding denial proves the DISPATCHED uid (the token-read's observed
  // identity) stale; only that uid is cleared — a re-mint is the current
  // round's and survives. Targets the newest name-matched marker
  // (DD R5); keeps the marker and any stamped resolution.
  const invalidateStaleMarkerUid = useCallback((rarName: string, provenStaleUid: string | undefined) => {
    setMessages((prev) => {
      const idx = prev.findLastIndex((m) => m.approvalRef?.ref === rarName);
      if (idx === -1) return prev;
      if (prev[idx].rarUid === undefined || prev[idx].rarUid !== provenStaleUid) return prev;
      const updated = [...prev];
      updated[idx] = { ...prev[idx], rarUid: undefined };
      return updated;
    });
  }, []);

  // CodeRabbit 4981715933 (PR #385): the RAR whose recovery notice
  // ("No decision was sent/recorded…") is currently displayed — a success
  // for THAT RAR (same investigation) clears its own notice; an unrelated
  // or newer error survives (see the prefix-gated functional clear in
  // handleApprove/handleDecline).
  const approvalNoticeRarRef = useRef<string | null>(null);

  // kubernaut#2760: a decision must carry the review_token of the read the
  // reviewer saw. Without one there is nothing honest to send, so no
  // kubernaut_approve call is dispatched; a definitive reviewed-content denial
  // is never retried with the same (stale) token either — both paths re-read.
  // (R18-4, 4956070405): this is the bare DISPATCH — the pending-by-RAR
  // guard and settle-clearing live in the submitApprovalDecision wrapper
  // below, so every exit path (fence returns included) releases its entry.
  // (CodeRabbit 4962342051): the decision DISPATCH is RAR-scoped and
  // records server-side regardless of rotation. A CONFIRMED SUCCESS
  // returns to the caller (with the investigation-drift flag and the
  // dispatch-round identity) so the handlers can round-guard their LOCAL
  // mutations — the stamp targets the matching RETAINED RAR marker only
  // while no fresh same-RAR read has started a newer round (see
  // stampRoundGuardedResolution). Only the LOCAL FEEDBACK stays
  // investigation-fenced: error banners, the binding-denial re-read
  // notices, and handleDecline's phase flip. Both callers still skip
  // their mutations on every non-success exit; refusal paths additionally
  // return false (see the tri-state note inside) to release the card's
  // `submitted` latch.
  const dispatchApprovalDecision = useCallback(
    async (rarName: string, decision: "Approved" | "Rejected", reason: string): Promise<ApprovalDecisionResult> => {
      // At THIS dispatch level `false` comes only from paths that provably
      // did NOT record a decision (read-only restore, missing/stale
      // reviewed-content binding, a DEFINITIVE server-side rejection), so
      // the caller may release the card's `submitted` latch. The card's
      // ACCEPTANCE signal is the HANDLERS' round-guarded return (see the
      // ApprovalDecisionResult layer-split note); this dispatch `false` is
      // one of its two sources. Transport/parse failures with an
      // unknown outcome (the
      // MCP client's synthesized code -1), hard fences, and the in-flight
      // guard keep returning `undefined`: the approve may have recorded
      // server-side, and a re-enabled button must not re-fire it.
      if (restoredReadOnly) { setError(RESTORED_READ_ONLY_ERROR); return false; }
      const conversationGeneration = getConversationGeneration();
      // Recovered CodeRabbit finding (round 8): the decision DISPATCH is
      // RAR-scoped and records server-side regardless of rotation — but the
      // LOCAL response handling mutates the live conversation (setError
      // banners, handleDecline's phase flip). Fence those to the
      // investigation the decision was made in: once a newer investigation
      // took over (rrId or stream epoch changed), suppress the local
      // feedback (both callers skip their mutations) — the decision itself
      // was already recorded. 4981715911: the fence suppresses only the
      // BANNER — the acceptance signal below still classifies, so a
      // refusal that provably recorded nothing releases the card's latch
      // even under drift.
      const dispatchedRrId = effectiveRrId;
      const dispatchedStreamEpoch = getStreamEpoch();
      const stillSameInvestigation = () =>
        isSameInvestigation(dispatchedRrId) && getStreamEpoch() === dispatchedStreamEpoch;
      // The token of the read the reviewer saw: cached when the status-path
      // fetch or a binding refresh rendered the side card. Never derived
      // here. The side card (not a transcript message) carries the
      // read content; the cache remains the RAR-keyed source of truth.
      // EXACT-STRING by design (the exact-string-keying invariant on
      // reKeyOwnerMarker and the round refs): the dispatch name IS the
      // card's name (the click bound it), so the tolerant matcher would
      // only blur the card-vs-cache divergence the restore exists to
      // close.
      const card = sideCardApproval?.name === rarName ? sideCardApproval : undefined;
      const cardToken = card?.reviewToken;
      if (cardToken) {
        approvalReviewTokensRef.current[rarName] = cardToken;
        // The token binds the content the CARD carries — and the card
        // content carries that SAME read's DTO uid, so the uid association
        // is restored with it (a token-less read may have deleted the
        // association while the card kept its token; restoring only the
        // token would leave dispatchedUid undefined against a defined
        // latest-read uid — comparison (a) would then fail every round and
        // a legitimate current-round response would never stamp).
        // ABSTAINS on a uid-less card, same rule as every other uid write
        // (an erased identity must not replace the last-known one).
        if (card.rarUid !== undefined) approvalTokenRoundUidRef.current[rarName] = card.rarUid;
      }
      const reviewToken = approvalReviewTokensRef.current[rarName];
      if (!reviewToken?.trim()) {
        // R5: the not-landed baseline is the dispatch-time
        // approvalRoundUidRef value (the exact analog of the retired
        // dispatch-time round number — NOT the token-read uid).
        const preRefreshUid = approvalRoundUidRef.current[rarName];
        const refreshed = await refreshApprovalBinding(rarName, conversationGeneration, stillSameInvestigation);
        // Drift fence BEFORE any dispatch: nothing was sent, so the card
        // stays decidable (return false). Note the refresh READ still
        // re-keyed the transcript's marker (its uid/resolution stamp is a
        // read-landing fact, not a dispatch fact) — false remains the
        // right tristate: the BINDING was not obtained, and a `true` here
        // would promise a re-read card the operator can decide on — the
        // unbound landing replaced the card CONTENT but gave it no
        // binding; the notice directs the retry that obtains one.
        if (!stillSameInvestigation()) return false;
        // Round-guarded notice SET (docs/tests/487/IMPLEMENTATION_PLAN.md
        // R2, re-keyed): see refreshBaselineUid — the shared rule keeps the
        // two notice branches symmetric (keep this stretch await-free).
        const baselineUid = refreshBaselineUid(refreshed, preRefreshUid, approvalRoundUidRef.current[rarName]);
        if (approvalRoundUidRef.current[rarName] !== baselineUid) return false;
        approvalNoticeRarRef.current = rarName;
        if (refreshed === "denied") {
          // Synthesis finding 2: the access-changed notice + cleared card
          // already state the cause — the banner must not instruct the
          // operator to re-read a request the server just refused.
          setError("No decision was sent: your access to this approval request was denied. The decision controls have been removed.");
        } else if (refreshed === true) {
          setError("No decision was sent: the reviewed-content binding for this approval request was not in hand. The request was re-read; review the current card and decide again.");
        } else if (refreshed === "unbound") {
          setError("No decision was sent: the reviewed-content binding for this approval request was re-read but carried no binding. Review the current card and decide again.");
        } else {
          setError("No decision was sent: the reviewed-content binding for this approval request could not be read. Re-read the request before deciding.");
        }
        // Nothing was sent — the card must stay decidable.
        return false;
      }
      // R5: capture the round identity and the NEWEST marker for this
      // RAR at dispatch time. The success handlers guard their stamping on
      // the CONJUNCTION: (a) dispatchedUid — the token-read's uid, compared
      // against the latest-read ref (a fresh same-RAR READ landing inside
      // the response's latency window starts a new round); (b) the
      // dispatch-time marker uid, compared against the current marker uid
      // (a fresh-round marker minted by the SERVER-PUSH path with no read
      // landing — the stamp-guard residual's closure).
      const dispatchedUid = approvalTokenRoundUidRef.current[rarName];
      const dispatchTimeUid = approvalRoundUidRef.current[rarName];
      // ONE capture of the identity-owner marker (the newest name-matched
      // message — the same lookup the stamp and invalidation use): the id
      // for the stamp guard, the uid for comparison (b) and the
      // denial-proven-stale guard. A re-mint landing during the
      // response/refresh flight is the CURRENT round's identity and
      // survives the denial invalidation.
      const dispatchedMarker = messagesRef.current.findLast((m) => m.approvalRef?.ref === rarName);
      const dispatchedMarkerId = dispatchedMarker?.id;
      const dispatchedMarkerUid = dispatchedMarker?.rarUid;
      // The denial-proven-stale uid is the TOKEN-read's observed identity
      // (a re-mint between the read and this dispatch is a fresh identity
      // that must survive). Fallback: the marker's current uid when the
      // token's read never observed one.
      const provenStaleUid = approvalTokenRoundUidRef.current[rarName] ?? dispatchedMarker?.rarUid;
      const res = await callMcpTool("kubernaut_approve", {
        rar_name: rarName,
        decision,
        reason,
        // Verbatim server token captured when the card was rendered; never
        // derived or re-fingerprinted in the browser.
        review_token: reviewToken,
      }, mcpOptions);
      // Hard fences (auth lifecycle, transcript generation, stale MCP
      // result) still discard the outcome entirely.
      if (isStaleMcpResult(res) || !(lifecycle?.isCurrent() ?? true) || !isConversationCurrent(conversationGeneration)) return;
      const sameInvestigation = stillSameInvestigation();
      if (res.error) {
        // CodeRabbit 4981715911 (PR #385): the whitelist and the
        // binding-denial check classify BEFORE the local-feedback fence —
        // the fence suppresses the BANNER for an older investigation, not
        // the acceptance signal: a refusal that provably recorded nothing
        // releases the card's latch even under drift (approvals are
        // RAR-scoped and legitimate from a retained card).
        const code = res.error.code;
        const provablyPreExecution = (code >= 400 && code < 500)
          || code === -32002
          || code === -32600
          || code === -32601
          || code === -32602
          || code === -32700
          || (code === -32000 && isPermissionDeniedError(res.error));
        // Binding-denial matching (r4982044419 follow-up review): the
        // substring markers are only trustworthy on codes a SERVER can
        // carry (-32000 isError wraps, passthrough body.error codes). The
        // client-SYNTHESIZED -1 family embeds raw backend body text
        // (parse failures and malformed envelopes) — a poisoned body
        // containing "reviewed content is stale" must not convert an
        // unknown outcome into a definitive refusal, so -1 never matches.
        const bindingDenial = code !== -1 && isReviewBindingDenial(res.error.message);
        if (!sameInvestigation) {
          if (bindingDenial) {
            // Proven denial under drift: release AND drop the binding on
            // both sides (4981715923 — the retry must re-read, never
            // re-send the token the backend just rejected). The denial
            // proves the round moved HERE TOO — retire the dispatched uid
            // so the drifted transcript's fresh round does not abstain
            // against it (the same-investigation branch's reasoning). The
            // strip deletes both cache entries.
            invalidateStaleMarkerUid(rarName, provenStaleUid);
            stripCardBindingToken(rarName);
          }
          return (provablyPreExecution || bindingDenial) ? false : undefined;
        }
        if (bindingDenial) {
          // Definitive denial (kubernaut#2760): nothing was recorded. Drop the
          // stale binding and re-read so the next decision binds to the
          // current reviewed content, instead of dead-ending on the raw error.
          delete approvalReviewTokensRef.current[rarName];
          delete approvalTokenRoundUidRef.current[rarName];
          // Retire the proven-stale uid BEFORE the refresh wait (a mid-await
          // current-round resolution must not abstain); the proven-uid
          // re-guard keeps re-mints alive.
          invalidateStaleMarkerUid(rarName, provenStaleUid);
          const refreshed = await refreshApprovalBinding(rarName, conversationGeneration, stillSameInvestigation);
          // 4981715923: strip the CARD token before the fence — a failed
          // re-read leaves the card holding the rejected token; the strip
          // is RAR-scoped so it is safe under drift. (On a successful
          // re-read the card content was already replaced.)
          if (refreshed !== true) stripCardBindingToken(rarName);
          // Round 15 M1 (review 6374708954): the post-refresh fence — a
          // newer investigation that started during the re-read must not
          // receive A's "No decision was recorded" banner. 4981715911: the
          // denial is already proven — nothing was recorded — so the
          // acceptance signal is false even under drift (the banner stays
          // suppressed; the re-read either replaced the card or stripped
          // its stale token).
          if (!stillSameInvestigation()) return false;
          // Round-guarded notice SET (docs/tests/487/IMPLEMENTATION_PLAN.md
          // R2, re-keyed): see refreshBaselineUid — the shared rule keeps
          // the two notice branches symmetric; the not-landed capture is
          // the DISPATCH-TIME value (a branch-entry capture would absorb a
          // write landing during the approve's own flight). Keep this
          // stretch await-free.
          const baselineUid = refreshBaselineUid(refreshed, dispatchTimeUid, approvalRoundUidRef.current[rarName]);
          if (approvalRoundUidRef.current[rarName] !== baselineUid) return false;
          approvalNoticeRarRef.current = rarName;
          if (refreshed === "denied") {
            // Synthesis finding 2 parity: the access-changed notice + the
            // strip state the cause; the banner must not instruct a re-read
            // the server just refused.
            setError("No decision was recorded: your access to this approval request was denied. The decision controls have been removed.");
          } else if (refreshed === true) {
            setError("No decision was recorded: the reviewed content changed since this request was read. It has been re-read; review the current card and decide again.");
          } else if (refreshed === "unbound") {
            setError("No decision was recorded: the reviewed content changed since this request was read, and the re-read carried no reviewed-content binding. Review the current card and decide again.");
          } else {
            setError("No decision was recorded: the reviewed content changed since this request was read, and the request could not be re-read. Re-read it before deciding again.");
          }
          // Definitive denial: nothing was recorded — stay decidable.
          return false;
        }
        setError(res.error.message);
        // Unknown-outcome failures keep undefined and the latch — a
        // re-enabled button must not re-fire a possibly-recorded approve.
        // Release (false) is RESERVED for codes the wire contract proves
        // PRE-EXECUTION, so the discriminator is a whitelist:
        //  • 4xx HTTP statuses (incl. 401/403 auth rejections): the HTTP
        //    layer refused before any tool ran — NOTE: with an
        //    AuthLifecycle wired (production), 401/403 and -32002 first
        //    fail the lifecycle hard fence above and KEEP the latch
        //    (auth teardown forces a remount that resets it anyway); the
        //    whitelist entries here fire only when no lifecycle is wired;
        //  • -32002 (authentication rejection) and the JSON-RPC protocol
        //    errors -32600/-32601/-32602/-32700: rejected before
        //    execution;
        //  • -32000 with a permission-denied message: checkRBAC runs
        //    pre-execution (kubernaut-console#57).
        // Everything else keeps the latch — including the families where
        // recording status is unknowable client-side:
        //  • -1, synthesized by the MCP client for fetch rejection,
        //    body-read failure, unparseable responses, and (4981715904)
        //    MALFORMED post-dispatch envelopes — the backend must never
        //    use -1 for a definitive application rejection;
        //  • 5xx: an ingress/proxy 502/503/504 can arrive AFTER the
        //    backend processed and recorded the approve;
        //  • -32603 and the JSON-RPC server-error band -32099..-32001
        //    (the -32000 isError wrap included): generated server-side
        //    after the request reached the bridge;
        //  • any unrecognized or missing code — release is opt-in on
        //    proof, not the default.
        return provablyPreExecution ? false : undefined;
      }
      // Confirmed success: the RAR-scoped result survives investigation
      // drift; sameInvestigation tells the callers whether the LOCAL phase
      // flip may still apply.  The round-identity captures (dispatchedUid,
      // dispatched-marker id and uid) ride along so the handlers can guard
      // the stamp on the dispatch round (R5's conjunction).
      return { res, sameInvestigation, dispatchedUid, markerId: dispatchedMarkerId, markerUid: dispatchedMarkerUid };
    },
    [setError, getConversationGeneration, getStreamEpoch, refreshApprovalBinding, stripCardBindingToken, invalidateStaleMarkerUid, mcpOptions, lifecycle, isConversationCurrent, isSameInvestigation, restoredReadOnly, sideCardApproval, effectiveRrId],
  );

  // R18-4 (CodeRabbit 4956070405): the owner-side in-flight guard for
  // approval decisions, held by RAR. ApprovalCard's local `submitted`
  // latch resets on a minimize→restore presenter remount — the OWNER stays
  // mounted, so IT owns the pending set. A second dispatch for the same
  // RAR (duplicate click, or the opposite decision after a remount) is
  // rejected here; the entry clears on EVERY settle path (success, error,
  // and the fences inside dispatchApprovalDecision) via the finally, and
  // a successful clearHistory resets the set. The pendingApprovalDecision
  // prop disables both Approve and Decline while an entry exists.
  const submitApprovalDecision = useCallback(
    async (rarName: string, decision: "Approved" | "Rejected", reason: string): Promise<ApprovalDecisionResult> => {
      if (restoredReadOnly) { setError(RESTORED_READ_ONLY_ERROR); return false; }
      // In-flight guard stays `undefined` (not false): a decision for this
      // RAR is genuinely in flight — the card's latch must not release and
      // re-fire a second dispatch.
      if (pendingApprovalDecisionRef.current.has(rarName)) return;
      const submissionToken = ++approvalDecisionTokenRef.current;
      pendingApprovalDecisionRef.current.set(rarName, submissionToken);
      setPendingApprovalDecisionRars(new Set(pendingApprovalDecisionRef.current.keys()));
      try {
        return await dispatchApprovalDecision(rarName, decision, reason);
      } finally {
        // Round 18: release ONLY while this submission still owns the RAR —
        // a newer submission (after a clear) keeps its guard.
        if (pendingApprovalDecisionRef.current.get(rarName) === submissionToken) {
          pendingApprovalDecisionRef.current.delete(rarName);
          setPendingApprovalDecisionRars(new Set(pendingApprovalDecisionRef.current.keys()));
        }
      }
    },
    [dispatchApprovalDecision, setError, restoredReadOnly],
  );

  // CodeRabbit 4981715933 (PR #385): a success for the RAR whose recovery
  // notice ("No decision was sent/recorded…") is displayed clears its own
  // notice — the prefix-gated functional update preserves unrelated and
  // newer errors, and the sameInvestigation + RAR gates keep an older
  // approval from clearing a newer investigation's error; the CALLERS
  // additionally round-guard the clear (same-name rounds share
  // the RAR-keyed notice ref — a stale round's success must not clear the
  // fresh round's notice). Known residuals (deliberate): a notice set
  // pre-drift whose RAR succeeds post-drift is NOT cleared ("older approval
  // cannot touch the newer investigation's error"), and a round-N notice
  // whose own retry succeeds STALE survives (the fresher round wins).
  const isApprovalRecoveryNotice = (message: string | null): boolean =>
    message !== null && (message.startsWith("No decision was sent") || message.startsWith("No decision was recorded"));
  const clearRecoveredApprovalNotice = useCallback((rarName: string, sameInvestigation: boolean) => {
    if (!sameInvestigation || approvalNoticeRarRef.current !== rarName) return;
    approvalNoticeRarRef.current = null;
    setError((prev) => (isApprovalRecoveryNotice(prev) ? null : prev));
  }, [setError]);

  // Round-guarded resolution stamping, shared by both success
  // handlers. Round UNCHANGED since dispatch: stamp every matching marker
  // (the 4962342051 RAR-scoped retained-marker contract). Round CHANGED:
  // stamp ONLY the dispatch-time marker, and only when it is no longer the
  // newest matching marker (a later-turn re-arm minted a fresh-round marker —
  // the prior round's marker keeps its own resolution). When the captured marker
  // IS still the newest (same-turn re-arm converged onto the shared
  // marker), skip entirely — a fresh round's response never resolves the
  // newer round's marker. R5: "round current" is a CONJUNCTION, each
  // comparison catching a round-advance channel the other cannot see —
  // (a) the latest-read uid (approvalRoundUidRef) equals the dispatch's
  // TOKEN-read uid (a fresh READ landed inside the latency window);
  // (b) the identity-owner marker's CURRENT uid equals the dispatch-time
  // marker uid (a fresh-round marker minted by the SERVER-PUSH path with
  // no read landing — closes the stamp-guard residual this comment
  // used to carry). Uid-less on both sides of either comparison degrades
  // to equality (the name-only fallback).
  const stampRoundGuardedResolution = useCallback((rarName: string, dispatchedUid: string | undefined, markerUid: string | undefined, markerId: string | undefined, resolution: ApprovalResolution): boolean => {
    // The round-current conjunction, derived from TWO sources BY DESIGN
    // (the call-time messages snapshot feeds the synchronous return; the
    // updater re-derives from its OWN prev — a read landing in the deferred
    // window must still govern the stamp). Both derivations share the SAME
    // predicate so the two can drift only in their message source, never
    // in their logic.
    const roundCurrent = (msgs: ChatMessage[]) => {
      if (approvalRoundUidRef.current[rarName] !== dispatchedUid) return false;
      // (b): the server-push channel. Keyed on the DISPATCHED marker (by
      // id) while it still belongs to this RAR — its own uid, or the
      // newest same-ref marker's uid when a later marker appeared (a
      // mint's new uid fails; a read-mint is already channel (a)). The
      // residual closes ONLY under that condition: when the dispatched
      // marker no longer owns this RAR — RE-HOMED by the different-RAR
      // rewrite, DELETED, or markerId itself undefined — (b) carries no
      // signal for THIS RAR and passes (the name-only degradation): the
      // re-homed pass is DECIDED (R5, docs/tests/495 — the retained-marker
      // stamping contract restored, and the re-homed message itself never
      // receives this RAR's resolution, the ref checks below exclude it);
      // the rewrite-plus-mint-plus-stale-response interleave is (b)'s
      // named blind spot (the pre-slice behavior for it). NOTE: the
      // degradation is TWO-SIDED only — undefined === undefined passes; a
      // ONE-SIDED undefined (a defined ref against an undefined
      // dispatchedUid, or vice versa) is a mismatch, by design (the
      // abstains keep both sides undefined together on consistently
      // uid-less reads; a one-sided gap is the mixed-emission defensive
      // class, where failing closed — no stamp — is the safe direction).
      const dispatched = markerId === undefined ? undefined : msgs.find((m) => m.id === markerId);
      if (dispatched?.approvalRef?.ref !== rarName) return true;
      // Past the early return, the dispatched marker exists and owns this
      // RAR, so the same-ref findLastIndex cannot miss — the newest
      // same-ref marker is either the dispatched one (compare its uid) or
      // a later mint (compare the mint's uid; a read-mint is channel (a)).
      const ownerIdx = msgs.findLastIndex((m) => m.approvalRef?.ref === rarName);
      return (msgs[ownerIdx].id !== markerId ? msgs[ownerIdx].rarUid : dispatched.rarUid) === markerUid;
    };
    const roundCurrentAtCall = roundCurrent(messagesRef.current);
    setMessages((prev) => {
      if (roundCurrent(prev)) {
        // Stamp every same-name marker EXCEPT ones already carrying another
        // round's resolution: the CURRENT round's decision must not rewrite
        // prior-round history on distinct markers (an approve-then-decline
        // displayed as two declines). The dispatched marker is always
        // re-stamped (same-turn re-decisions stamp the shared marker the
        // prior round resolved); unresolved retained markers still receive
        // the decision (the retained-marker contract). If markerId were
        // ever undefined, only unresolved markers stamp — fail-safe, never
        // the prior-round rewrite.
        return prev.map((msg) =>
          msg.approvalRef?.ref === rarName && (msg.id === markerId || msg.approvalResolution === undefined)
            ? { ...msg, approvalResolution: resolution }
            : msg,
        );
      }
      // markerId is always defined at dispatch (a dispatch requires a
      // rendered card, whose read wrote the marker); the guard keeps the
      // no-op intentional and allocation-free. The id-keyed stamp also
      // re-checks the ref: a different RAR's read can REWRITE the captured
      // message's approvalRef (the CR#6 different-RAR marker rewrite), and
      // this RAR's resolution must never land on that message.
      // The dispatched marker re-stamps WITHOUT the approvalResolution
      // guard deliberately — the same exemption the unchanged-round branch
      // grants ("same-turn re-decisions stamp the shared marker"): any
      // resolution the dispatched marker already carries predates the click
      // (the name-keyed decisionPending guard blocks a concurrent same-RAR
      // dispatch), so this dispatch IS that marker's newest decision; only
      // the OTHER same-ref markers are protected from the stale round's
      // rewrite.
      if (markerId === undefined) return prev;
      const newestIdx = prev.findLastIndex((m) => m.approvalRef?.ref === rarName);
      if (newestIdx === -1 || prev[newestIdx].id === markerId) return prev;
      return prev.map((msg) =>
        msg.id === markerId && msg.approvalRef?.ref === rarName
          ? { ...msg, approvalResolution: resolution }
          : msg,
      );
    });
    return roundCurrentAtCall;
  }, [setMessages]);

  const handleApprove = useCallback(
    async (rarName: string, reason: string): Promise<boolean | undefined> => {
      const out = await submitApprovalDecision(rarName, "Approved", reason);
      // Tri-state mapping: `false` = refusal OR a stale-round success
      // (either way the card's latch must release so the fresh
      // round stays decidable); `undefined` = in-flight guard /
      // stale-fence discard where the approve may have recorded
      // server-side (KEEP the latch).
      if (out === false) return false;
      if (!out) return undefined;
      // CodeRabbit 4962342051: RAR-scoped — a confirmed success records on
      // the matching RETAINED marker even after a newer investigation took
      // over (the map matches by the marker's ref; nothing lands on B),
      // round-guarded as above.
      const roundCurrent = stampRoundGuardedResolution(rarName, out.dispatchedUid, out.markerUid, out.markerId, { name: rarName, decision: "Approved" as const, decidedBy: user.name || user.email });
      // The notice clear is round-guarded too — the
      // recovery notice is RAR-keyed and shared across same-name rounds, so
      // a stale round's success must not clear a notice the NEW round's
      // failed dispatch set. Counter-direction (accepted, symmetric to the
      // drift residual): a round-N notice whose own retry succeeds stale
      // now survives — the fresher round's read state wins.
      if (roundCurrent) clearRecoveredApprovalNotice(rarName, out.sameInvestigation);
      // The ACCEPTANCE signal is round-guarded too — `false` releases the
      // card's `submitted` latch on a stale round's success. The remount
      // key already makes this defense-in-depth: a uid change REMOUNTS the
      // card (the old instance unmounts with its latch), so the false
      // release lands on a dead instance as a no-op — but the signal stays
      // truthful (a stale success must not read as "recorded for the
      // current round"), and any future non-remounting card reuses it
      // correctly. The decision DID record server-side; the latch, not the
      // record, is what false releases.
      // Like the decline flip, this acceptance signal uses the CALL-TIME
      // derivation while the stamp re-derives inside the deferred updater —
      // the two can diverge in the deferred window (the DD's named
      // residual).
      return roundCurrent;
    },
    [submitApprovalDecision, stampRoundGuardedResolution, clearRecoveredApprovalNotice, user.name, user.email],
  );

  const handleDecline = useCallback(
    async (rarName: string, reason: string): Promise<boolean | undefined> => {
      const out = await submitApprovalDecision(rarName, "Rejected", reason);
      // Tri-state mapping: same as handleApprove (false releases the
      // latch — refusal or stale-round success).
      if (out === false) return false;
      if (!out) return undefined;
      // CodeRabbit 4962342051: the resolution is RAR-scoped like Approve…
      const roundCurrent = stampRoundGuardedResolution(rarName, out.dispatchedUid, out.markerUid, out.markerId, { name: rarName, decision: "Rejected" as const, decidedBy: user.name || user.email });
      // …but the LOCAL phase flip stays investigation-fenced AND
      // round-guarded: A's decline must not fail B's live
      // conversation, and a stale round's decline must not fail a
      // same-name re-arm's successor conversation (the same investigation).
      // The flip keys on the CALL-TIME derivation returned above — the
      // freshest value available to it; the stamp may take the other branch
      // when a read freezes inside the deferred-updater window (the DD's
      // named residual).
      if (roundCurrent && out.sameInvestigation) setCurrentPhase("failed");
      // Round-guarded like Approve (see its comment): a stale round's
      // success must not clear the fresh round's recovery notice.
      if (roundCurrent) clearRecoveredApprovalNotice(rarName, out.sameInvestigation);
      // Acceptance is round-guarded like Approve (see its comment): a stale
      // round's decline releases the surviving card instance's latch.
      return roundCurrent;
    },
    [submitApprovalDecision, stampRoundGuardedResolution, clearRecoveredApprovalNotice, setCurrentPhase, user.name, user.email],
  );

  const handleDismiss = useCallback(
    async (decisionRrId?: string) => {
      if (restoredReadOnly) { setError(RESTORED_READ_ONLY_ERROR); return; }
      // CodeRabbit 4962342059 (R18-1 sibling): the escape hatches dispatch
      // with the CARD's turn-bound RR, never the live effective RR — an
      // unbound card (its turn observed no RR) or a rotated card is refused
      // instead of sending kubernaut_complete_no_action for a newer
      // investigation.
      const dispatchedRrId = decisionRrId;
      if (!dispatchedRrId) {
        setError("This decision card is not bound to a remediation request. Start a new investigation to act on it.");
        // Round 18 (#377 review): release the card's local `executed` latch.
        setWorkflowResetToken((token) => token + 1);
        return;
      }
      if (dispatchedRrId !== effectiveRrId) {
        setError("This decision belongs to a previous remediation request that is no longer active. Start a new investigation to act on it.");
        setWorkflowResetToken((token) => token + 1);
        return;
      }
      if (workflowActionTaken) {
        setError("Workflow action already taken for this remediation.");
        setWorkflowResetToken((token) => token + 1);
        return;
      }
      // CodeRabbit 4962342099: a pending workflow selection for this RR owns
      // the decision window — the escape hatch must not race it with a
      // complete_no_action dispatch (WorkflowCards also disables the button;
      // this message surfaces for a race through a remounted card).
      if (pendingWorkflowSelection === dispatchedRrId) {
        setError("A workflow selection is still in flight for this remediation. Wait for it to settle before dismissing.");
        setWorkflowResetToken((token) => token + 1);
        return;
      }
      const conversationGeneration = getConversationGeneration();
      // Round 6 (r4939633150): the stream-epoch fence (see handleCancelInvestigation).
      const dispatchedStreamEpoch = getStreamEpoch();
      const res = await callMcpTool("kubernaut_complete_no_action", {
        rr_id: dispatchedRrId,
        reason: "Dismissed by operator: no action needed",
      }, mcpOptions);
      // Round 6 (r4939583120): the rrId fence (see isSameInvestigation).
      if (isStaleMcpResult(res) || !(lifecycle?.isCurrent() ?? true) || !isConversationCurrent(conversationGeneration) || !isSameInvestigation(dispatchedRrId) || getStreamEpoch() !== dispatchedStreamEpoch) return;
      if (res.error) {
        setError(res.error.message);
        return;
      }
      markWorkflowResolved(dispatchedRrId, session.storage);
      setMessages((prev) => [...prev, {
        id: `msg-${Date.now()}`,
        role: "agent" as const,
        text: "Investigation dismissed. No remediation action taken.",
        timestamp: Date.now(),
      }]);
      setCurrentPhase("complete");
    },
    [effectiveRrId, pendingWorkflowSelection, workflowActionTaken, setMessages, setCurrentPhase, setError, mcpOptions, lifecycle, session, getConversationGeneration, getStreamEpoch, isConversationCurrent, isSameInvestigation, restoredReadOnly],
  );

  const handleEscalate = useCallback(async (reason: string, decisionRrId?: string) => {
    if (restoredReadOnly) { setError(RESTORED_READ_ONLY_ERROR); return; }
    // CodeRabbit 4962342059 (R18-1 sibling): same card-RR guard as Dismiss.
    const dispatchedRrId = decisionRrId;
    if (!dispatchedRrId) {
      setError("This decision card is not bound to a remediation request. Start a new investigation to act on it.");
      return;
    }
    if (dispatchedRrId !== effectiveRrId) {
      setError("This decision belongs to a previous remediation request that is no longer active. Start a new investigation to act on it.");
      return;
    }
    if (workflowActionTaken) {
      setError("Workflow action already taken for this remediation.");
      setWorkflowResetToken((token) => token + 1);
      return;
    }
    // CodeRabbit 4962342099: same pending-selection guard as Dismiss.
    if (pendingWorkflowSelection === dispatchedRrId) {
      setError("A workflow selection is still in flight for this remediation. Wait for it to settle before escalating.");
      setWorkflowResetToken((token) => token + 1);
      return;
    }
    const conversationGeneration = getConversationGeneration();
    // Round 6 (r4939633150): the stream-epoch fence (see handleCancelInvestigation).
    const dispatchedStreamEpoch = getStreamEpoch();
    const res = await callMcpTool("kubernaut_complete_no_action", {
      rr_id: dispatchedRrId,
      reason: "Escalated by operator",
      escalation_reason: reason,
    }, mcpOptions);
    // Round 6 (r4939583120): the rrId fence (see isSameInvestigation).
    if (isStaleMcpResult(res) || !(lifecycle?.isCurrent() ?? true) || !isConversationCurrent(conversationGeneration) || !isSameInvestigation(dispatchedRrId) || getStreamEpoch() !== dispatchedStreamEpoch) return;
    if (res.error) {
      setError(res.error.message);
      return;
    }
    markWorkflowResolved(dispatchedRrId, session.storage);
    setMessages((prev) => [...prev, {
      id: `msg-${Date.now()}`,
      role: "agent" as const,
      text: `Escalated to team: "${reason}"`,
      timestamp: Date.now(),
    }]);
    setCurrentPhase("complete");
  }, [effectiveRrId, pendingWorkflowSelection, workflowActionTaken, setMessages, setCurrentPhase, setError, mcpOptions, lifecycle, session, getConversationGeneration, getStreamEpoch, isConversationCurrent, isSameInvestigation, restoredReadOnly]);

  const handleClearHistory = useCallback(() => {
    if (messages.length === 0) {
      try {
        // clearHistory sets its own failure messages (denied snapshot
        // removal, fresh-context allocation); success clears them.
        if (clearConversation() !== false) {
          setError(null);
          // Round 16 R16-9 (CodeRabbit): a SUCCESSFUL explicit clear starts
          // a fresh conversation — the restored marker must not survive it
          // (the empty conversation is not restored). The live-RR guard
          // (sessionResetRef) keeps restored rrIds inert until re-observed.
          setRestoredReadOnly(false);
          // CodeRabbit PR #407 round 2 (Major): a failed first clear wipes
          // messages locally, so the RETRY lands here — this branch must
          // reset the follow-up state exactly like confirmClear, or the
          // latched terminal binding survives over a wiped transcript with
          // a fresh context.
          clearFollowupState();
        }
      } catch {
        // #294: the only throwable here is the #167 scoped-history sweep;
        // the legacy console-session-storage clear retired with the legacy path.
        setError("Unable to clear conversation history from this browser. Retry clearing history.");
      }
    } else {
      setClearConfirmOpen(true);
    }
  }, [messages.length, clearConversation, setError]);

  const confirmClear = useCallback(() => {
    setClearConfirmOpen(false);
    try {
      if (clearConversation() !== false) {
        setError(null);
        // Round 16 R16-9: same reset on the confirmed clear.
        setRestoredReadOnly(false);
        // CodeRabbit PR #407 (Major): the latched terminal RR binding is
        // an explicit conversation-change boundary — New conversation
        // disarms follow-up mode so the fresh conversation starts clean.
        clearFollowupState();
      }
    } catch {
      setError("Unable to clear conversation history from this browser. Retry clearing history.");
    }
  }, [clearConversation, setError]);

  // The side card's resolution — the FRESHER server record supplies
  // both the offer state and the content (AC-12/CC6.1/ASVS V5.1: the server
  // read is the authority; AU-3: the read's attribution must not be lost).
  // The name must match so a marker can never surface another RAR's
  // resolution; the transcript marker itself is history and stays untouched.
  const sideCardResolution = useMemo(() => {
    if (sideCardApproval === null) return undefined;
    const newestMarker = messages.findLast((m) => m.approvalRef?.ref === sideCardApproval.name);
    const markerResolution = newestMarker?.approvalResolution?.name === sideCardApproval.name
      ? newestMarker.approvalResolution
      : undefined;
    // True while no resolution was stamped after the read landed — the
    // marker resolution the read observed at landing is still the newest
    // one (identity holds), so the read postdates the stamp.
    const readObservedCurrentMarker = sideCardReadObservedResolution?.name === sideCardApproval.name
      && sideCardReadObservedResolution.resolution === markerResolution;
    // Fresh-read precedence (same-turn re-arm): a read REPORTING the
    // request PENDING keeps the card decidable even when the same-name
    // marker still carries the prior round's resolution (a same-turn
    // re-arm writes no new marker) — unless a resolution stamped AFTER the
    // read (identity differs from the one the read observed) is the newer
    // fact. A payload with NO decision field (legacy backend DTO) reports
    // nothing about decided-ness: the marker's resolution governs.
    const readDecision = sideCardApproval.decision;
    if (readDecision !== undefined && readDecision !== "Pending") {
      // A DECIDED read renders resolved from the READ's own server record
      // (decision + decided_by) whenever the read is the fresher fact — it
      // postdates the marker's stamped resolution (identity with the one
      // the read observed at landing) or no resolution is stamped at all
      // (decided elsewhere). A resolution stamped AFTER the read is the
      // newer fact; a decision value outside the wire enum renders nothing
      // and keeps marker-pairing.
      const readIsFresher = markerResolution === undefined || readObservedCurrentMarker;
      if (readIsFresher) {
        const decision = toResolutionDecision(readDecision);
        if (decision !== undefined) {
          return { name: sideCardApproval.name, decision, decidedBy: sideCardApproval.decidedBy };
        }
      }
      return markerResolution;
    }
    if (readDecision === "Pending") {
      if (markerResolution !== undefined && readObservedCurrentMarker) {
        return undefined;
      }
    }
    return markerResolution;
  }, [messages, sideCardApproval, sideCardReadObservedResolution]);

  const handleSignOut = useCallback((event: MouseEvent<HTMLAnchorElement>) => {
    cancelStream();
    try {
      // Fence the owner's session prefix STRICTLY before the sign-out
      // sweep (the D9 fence-first discipline, chat-history-store.ts:1090-1099)
      // so the async rekey successor save, the post-handler persist effect,
      // and the pagehide/visibility flush all refuse through save()'s
      // sentinel gate when no invalidation sentinel lands (blocked arm:
      // invalidate returned false; sentinel-less sweep arm: it swept without
      // a sentinel). The helper mirrors the sibling invalidation path's
      // quota-recovery discipline (KubernautChat.tsx:218-222) — on a full
      // origin the sweep reclaims, the fence retries, and the sweep re-runs
      // to remove writes that slipped in before the fence existed. Store
      // implies keys in every owner shape (DD §3); a keys-less owner has no
      // store and nothing to fence.
      if (history?.keys) {
        writeSessionFenceThenSweep(localStorage, history.keys.drawerPrefix, Date.now(), () => history.sweepOnSignOut());
      } else {
        history?.sweepOnSignOut();
      }
      // clearConversation() invalidates the old transcript before attempting
      // to allocate its successor context. A failed allocation must not trap
      // the user in the old authenticated page: the server-side sign-out and
      // lifecycle fence still need to proceed after local state is erased.
      clearConversation();
      notifyAuthLifecycleChanged("signout-started");
      // #340: fence THIS tab's lifecycle too. The broadcast never echoes to
      // the signing-out tab, so without this the abandonment-cancellation
      // unload handler would still see isCurrent()=true while the page
      // tears down — a stale sid must never dispatch (AC-12, M-7). A FALSE
      // return means the invalidation's OWN sweep failed after ours
      // succeeded (quota cliff between the two) — block navigation; the
      // presenter's role=alert retry copy below is the visible surface,
      // and the host's page-level notice mirrors it for a hidden presenter.
      const cleared = lifecycle?.invalidate("signout-started");
      if (cleared === false) {
        event.preventDefault();
        setError("Unable to clear conversation history from this browser. Retry sign out.");
      }
    } catch {
      event.preventDefault();
      setError("Unable to clear conversation history from this browser. Retry sign out.");
    }
  }, [cancelStream, clearConversation, setError, history, lifecycle]);

  return {
    messages, isStreaming, error, connectionStatus, cancelStream, investigationStartTime,
    currentPhase, investigationEngaged, rrId, effectiveRrId, statusConnection, statusMetadata,
    // #238: live-vs-restored rrId provenance (D2) — the conversation-surface
    // snapshot derives the transcript's live-case lineage from it.
    isLiveRrId,
    bannerPhase, alertName, namespace, resource, cluster, recoverySignal, user,
    input, setInput, scrollRef, inputRef, lastRcaMessageId, rcaAnchorRef, handleScroll, userScrolledUpRef, savedScrollTopRef, programmaticScrollRef,
    clearConfirmOpen, setClearConfirmOpen, cancellingInvestigation, rawThinkingEnabled,
    showRawThinkingToggle, showRawThinking, handleToggleRawThinking,
    // The permission-gated approval side card (action surface) + the
    // resolution derived from the transcript's marker (single source).
    sideCardApproval, sideCardResolution,
    // CR #9: the neutral access-changed notice state (owner ruling).
    approvalAccessRevoked,
    handleSubmit, handleKeyDown, handleSuggest, handleFillTemplate, canCancelInvestigation,
    handleCancelInvestigation, handleExecuteWorkflow, handleApprove, handleDecline,
    handleDismiss, handleEscalate, workflowActionTaken, workflowResetToken, handleClearHistory, confirmClear,
    handleSignOut, restoredReadOnly, restoredInterrupted, historyDegraded: (history?.degraded ?? false) || rekeyDegraded, peerKept,
    /** #402 (D7): the resync outcome — drives the honest notes. */
    resyncOutcome,
    /** The sticky unresolved-gap marker. */
    historyIncomplete,
    pendingWorkflowSelection,
    // R18-4: owner-held in-flight approval decisions by RAR.
    pendingApprovalDecisionRars,
    restoredAbandonmentCancelled,
    // #358: pane-close abandonment seam (dock close path).
    abandonActiveInvestigation,
    // Workflow selection is impossible against the backend (terminal/lost
    // RR, or a read-only restored conversation): blocks the Execute button
    // only — the escape hatches stay on the workflowActionTaken gate so a
    // terminal RR that executed nothing remains dismissible.
    workflowSelectBlocked: isTerminal,
    // #397: terminal follow-up surface state for the presenter.
    followupArmed,
    followupBlocked,
    // #397: true in the armed-but-unpublished window (the effect publishes
    // the client via setState) — the presenter disables the send button so
    // the preparing state is honest BEFORE a failed submit, never an A2A
    // fallthrough (plan §5 IT-010).
    followupPreparing: followupArmed && !followupClient,
    // #397 residual §12.4: a restored terminal conversation has no
    // live-observed rrId, so a follow-up session cannot be bound; the note
    // says why (#167 is the tracked fix). #402 (plan §8): the catch-up-read
    // sentence is CONDITIONAL on a resync having actually run — an outcome
    // of "none" never mentions it (gate finding: the unconditional append
    // claimed a read that never happened). "applied" includes the zero-delta
    // case (a read ran and loaded nothing new) — the sentence states the
    // read's CONTENT never counts as live-observed, true for zero-delta too.
    // Resynced rrIds are still not live-observed (D10): a resync never arms
    // follow-up mode.
    followupRestoredNotice: (() => {
      if (!(restoredReadOnly && chatPhase === "complete" && effectiveRrId === undefined)) return undefined;
      const base = "Follow-up questions need a live-observed investigation; this restored conversation cannot open one (reload-safe restoration is tracked in #167).";
      // The settled-merging membership and its "does not count as
      // live-observed" rationale live in ONE place (OCR round: the
      // rationale was duplicated with the common restored notice below) —
      // isSettledMergingOutcome's doc comment carries the shared contract;
      // the truncated case holds because truncated-ready reads loaded SOME
      // content and cut the rest — nothing from the read is live-observed
      // in any settled shape.
      if (isSettledMergingOutcome(resyncOutcome)) {
        return base + " Recorded progress from the catch-up read does not count as live-observed.";
      }
      return base;
    })(),
  };
}

/**
 * The owner-delivery seam (ADR-014 §1). The dock keeps N owners mounted in
 * a pane-keyed registry; the SINGLE active pane's owner is provided here so
 * the one mounted presenter consumes it. The context itself stays
 * single-consumer by construction — the registry, not the context, is
 * multi-pane aware.
 */
// eslint-disable-next-line react-refresh/only-export-components -- internal seam shared with InvestigationChatHost (same reason as useChatConversationSnapshot)
export const ChatOwnerContext = createContext<ReturnType<typeof useChatOwner> | null>(null);

/**
 * #238: the live conversation identity for the workspace presentation
 * gate — the only owner surface exposed outside this module (the
 * context itself stays internal). D2 provenance: `effectiveRrId` is the
 * live-observed rrId, never a restored/RCA-derived id; undefined when
 * no owner is mounted (never qualifies a binding — fail-closed).
 * `rrIds` is the transcript's retained case LINEAGE for PRESENTATION
 * (CodeRabbit reviews, two majors): every agent-message case
 * association in the retained history, RESTORED included — a restored
 * case-2 transcript presented under a case-1 binding is the same leak
 * as a live one. (`resetContext` retains prior-case messages, and a
 * restored conversation's rrIds are not in the live set; filtering
 * live-only here would hide retained case content from the very gate
 * whose job is to withhold it. Status subscriptions and operational
 * actions keep the stricter live-only rule via `effectiveRrId`/
 * `isLiveRrId`, unchanged.) An empty lineage means genuinely no
 * case-scoped content: a fresh conversation or case-less Q&A.
 */
// eslint-disable-next-line react-refresh/only-export-components -- the alternative (moving the context) creates a runtime cycle with chat-surface
export function useChatConversationSnapshot(): ChatConversationIdentity | undefined {
  const owner = useContext(ChatOwnerContext);
  if (!owner) return undefined;
  const rrIds = Array.from(new Set(
    owner.messages
      .filter((message) => message.role === "agent" && message.rrId !== undefined)
      .map((message) => message.rrId as string),
  ));
  return { rrId: owner.effectiveRrId, empty: owner.messages.length === 0, rrIds };
}

/**
 * Page-memory owner used by KubernautChat; the host owns auth lifecycle fencing.
 * #294 (ADR-011): the legacy no-session `ChatOwnerProvider` and the public
 * `ChatContainer` standalone entry were retired with the tab-global
 * sessionStorage persistence; this and the scoped owner below are the only
 * conversation owners.
 */
export function PageLifetimeChatOwnerProvider({ children }: { children: ReactNode }) {
  const [session] = useState(() => createPageChatSession());
  const owner = useChatOwner(session);
  return <ChatOwnerContext.Provider value={owner}>{children}</ChatOwnerContext.Provider>;
}

/** #167: verified scope for reload-safe, login-lifetime history retention. */
export interface ChatOwnerScopeProp {
  /** Canonical backend/source identity (config.backendUrl). */
  source: string;
  /** Verified principal key (iss+sub); never display name or email. */
  principal: string;
  /** Host-verified, nonsecret authenticated session generation. */
  session: string;
}

interface PreparedHistory {
  store: ReturnType<typeof createChatHistoryStore>;
  restored: RestoredChatHistory | null;
  keys: ChatHistoryKeys;
  /**
   * ADR-014 §2: the conversation id this owner's drawer was keyed for —
   * discovered (restore) or freshly generated (no restore). The session
   * seeds from it so saves address the same drawer.
   */
  conversationId: string;
}

/**
 * Scoped owner: derives the scope's drawer segment eagerly before the chat
 * owner mounts (D8), runs the mount-time sweeps, discovers the most
 * recently saved drawer of this session (ADR-014 §2 restore rule: the most
 * recently active investigation reopens; no drawer → fresh conversation,
 * previously-live siblings stay at rest), and hydrates the validated
 * snapshot. Without a scope (or when key derivation/storage is unavailable)
 * the owner is page-memory-only (D2).
 */
export function ScopedChatOwnerProvider({ scope, children }: { scope?: ChatOwnerScopeProp; children: ReactNode }) {
  // undefined = derivation pending (scope present); null = page-memory owner.
  const [prepared, setPrepared] = useState<PreparedHistory | null | undefined>(scope ? undefined : null);
  // #167: one-time non-blocking notice when persistence degrades.
  const [degraded, setDegraded] = useState(false);

  useEffect(() => {
    if (!scope) {
      setPrepared(null);
      return;
    }
    let cancelled = false;
    void (async () => {
      const scopeKeys = await deriveChatHistoryScopeKeys(scope);
      if (cancelled) return;
      if (!scopeKeys) {
        // Non-secure context / digest failure: storage-denied degradation.
        setDegraded(true);
        setPrepared(null);
        return;
      }
      try {
        sweepExpiredChatHistory(localStorage);
        sweepStalePartitions(localStorage, scopeKeys);
      } catch {
        if (!cancelled) {
          setDegraded(true);
          setPrepared(null);
        }
        return;
      }
      if (cancelled) return;
      // ADR-014 §2 dock-restore rule (discovery half): reopen the most
      // recently saved drawer; a legacy pre-drawer key never matches the
      // drawer segment and is treated as absent (no back-compat import).
      const discovered = discoverMostRecentDrawer(localStorage, scopeKeys);
      // Round 9 sibling sweep: the fallback when no drawer was discovered must
      // not throw on a non-secure context (outside the try above) — use the
      // graceful allocator.
      const conversationId = discovered?.conversationId ?? generateConversationId();
      const keys = discovered
        ? { ...scopeKeys, snapshot: discovered.key }
        : await deriveChatHistoryKeys(scope, conversationId);
      if (cancelled) return;
      if (!keys) {
        setDegraded(true);
        setPrepared(null);
        return;
      }
      // CodeRabbit #360 round 3 (fence preservation): NO fence clear here.
      // Discovery already skips fenced drawers and load() refuses them, so
      // any fence present at this point was written by ANOTHER tab after
      // discovery — clearing it would let load() resurrect a drawer that
      // tab just discarded. The fence must survive scoped-owner activation.
      const store = createChatHistoryStore({ keys, conversationId, onDegrade: () => { setDegraded(true); } });
      const restored = store.load();
      if (cancelled) { store.close(); return; }
      setPrepared({ store, restored, keys, conversationId });
    })();
    return () => { cancelled = true; };
  }, [scope]);

  // Per-effect-cycle epoch (D5): StrictMode's simulated cleanup closes the
  // store; the replayed effect reopens it. Production unmount closes it.
  useEffect(() => {
    if (!prepared) return;
    prepared.store.reopen();
    return () => prepared.store.close();
  }, [prepared]);

  // Stable identity: the owner's integration memoizes off this object, so a
  // new literal per render would re-fire the persist effect every render.
  // Always present (even degraded): sign-out cleanup must run regardless of
  // whether history preparation succeeded (CodeRabbit review) — the mode
  // "all" sweep needs no derived keys.
  const history = useMemo<ChatOwnerHistory>(
    () => ({
      store: prepared?.store,
      restored: prepared?.restored ?? null,
      keys: prepared?.keys,
      conversationId: prepared?.conversationId,
      degraded,
      scope,
      sweepOnSignOut: () => {
        sweepScopedChatHistory(localStorage, { mode: "all" });
        // Fresh-eyes round 5 (conscious acceptance): the fence targets the
        // OPEN-TIME key — after a rotation the store writes the successor
        // key. The mode-all sweep above is the primary wipe; this
        // belt-and-braces fence covers the common un-rotated case.
        if (prepared?.keys) addChatHistoryFence(localStorage, prepared.keys.snapshot, Date.now());
      },
    }),
    [prepared, degraded, scope],
  );

  if (prepared === undefined) return null;

  return <ScopedChatOwner history={history}>{children}</ScopedChatOwner>;
}

function ScopedChatOwner({ history, children }: { history: ChatOwnerHistory | undefined; children: ReactNode }) {
  // ADR-014 §2: the session always seeds the conversation id the drawer was
  // keyed for — the restored id when a drawer rehydrates, the fresh uuid the
  // provider generated when none did (previously-live siblings stay at rest).
  // CodeRabbit #360 round 9 (r4948673699): the DEFAULT session allocator
  // requires crypto.randomUUID with no fallback — after a terminal
  // rotation or "New conversation" a pane on a non-secure context could
  // never send again. Pass the dock's graceful allocator; the session's
  // UUID_V4 validation and duplicate-ID checks stay intact.
  const [session] = useState(() => createPageChatSession(generateConversationId, history?.conversationId ? { conversationId: history.conversationId } : undefined));
  const owner = useChatOwner(session, history);
  return <ChatOwnerContext.Provider value={owner}>{children}</ChatOwnerContext.Provider>;
}

/**
 * #358 (ADR-014 §1): one ALWAYS-MOUNTED owner host per docked pane. The
 * owner (useChatOwner) keeps running while minimized — status subscription,
 * gates, pagehide abandonment, history persistence — only the presenter
 * unmounts. When active, the owner is provided through the singleton
 * context seam so the single mounted presenter consumes it.
 *
 * The reported handle is this pane's OWN projection only (pane isolation,
 * M-8 analog): the dock's entry snippet renders from it and nothing else.
 */
export interface PaneOwnerHandle {
  /** Phase-pill value from the pane's own banner state. */
  phase: string | undefined;
  /** The pane's transcript rrId (presentation lineage; D10 applies). */
  rrId: string | undefined;
  streaming: boolean;
  /** Last agent-message text of THIS pane's transcript. */
  lastAgentText: string | undefined;
  /** Reload-restored panes project cached provenance (D10). */
  restored: boolean;
  /**
   * #373 cutover (round-7 MAJOR): the operator has SENT at least one
   * message in THIS pane's transcript (a seeded-but-unsent draft is input,
   * not a message). The chat-surface host's D4b supersede-close consumes
   * this: a session with user content is never an "empty duplicate" and is
   * never discarded by a repeat workspace open.
   */
  hasUserContent: boolean;
  /** #358 §3: pane-close abandonment (same gate as the pagehide path). */
  abandon: () => void;
  /**
   * this pane's sign-out handle for the banner chip —
   * the same sweep + tombstone + boundary semantics the retired chat-header
   * avatar invoked; only the PRESENTED pane's handle reaches the banner.
   * Failure contract: a preventDefaulted event is consumed by the host as
   * the failure signal (its page-level notice carries the explanation
   * when this presenter is hidden).
   */
  signOut: (event: MouseEvent<HTMLAnchorElement>) => void;
}

/**
 * Round 15 A3 + Round 16 R16-10 (CodeRabbit review 6374708954): a presenter
 * crash in ONE pane must not cross the owner boundary and take the whole
 * dock down (sibling panes keep their controls; this pane's OWNER stays
 * mounted — its subscriptions, pagehide/close handlers, McpClient and
 * drawer persistence survive; the dock strip keeps the pane closable).
 * The boundary itself stays mounted with the owner across pane switches
 * (inactive renders NEITHER presenter nor fallback), so the failed state
 * persists — no retry on reactivation; only closing the pane (or a full
 * remount via key change) discards it. The fallback is static: no
 * mid-session reset, so a crash cannot loop.
 */
export class PanePresenterBoundary extends Component<
  { children: ReactNode; inactive?: boolean; fallbackTarget?: HTMLElement | null },
  { failed: boolean }
> {
  state = { failed: false };

  static getDerivedStateFromError() {
    return { failed: true };
  }

  componentDidCatch(error: Error, info: { componentStack?: string | null }) {
    console.error("[PanePresenterBoundary]", error, info.componentStack);
  }

  render() {
    // Round 16 R16-10: the failed state PERSISTS across pane switches — no
    // retry on reactivation (the owner never remounts) — but neither the
    // presenter nor the fallback renders while the pane is inactive.
    if (!this.state.failed) return this.props.children;
    if (this.props.inactive) return null;
    const fallback = (
      <div className="kn-chat" data-pane-surface-failed="true">
        <header className="kn-header">
          <img src="/logo.svg" alt="Kubernaut" style={{ height: 28, width: 28, borderRadius: 6 }} />
          <h1 className="kn-header-title">Kubernaut Console</h1>
        </header>
        <div className="kn-error" role="alert">This conversation surface failed. Reload to retry.</div>
      </div>
    );
    // CodeRabbit #382 (delta round): the chat-surface host renders its
    // always-mounted owner hosts inside a zero-size clipped container; a
    // fallback left there is INVISIBLE. When the host supplies the visible
    // seat (panel column or popover body), the fallback portals into it.
    return this.props.fallbackTarget ? createPortal(fallback, this.props.fallbackTarget) : fallback;
  }
}

export function PaneChatOwnerHost({ paneId, history, active, onHandle, children, fallbackTarget }: {
  paneId: string;
  history: ChatOwnerHistory | undefined;
  active: boolean;
  onHandle: (paneId: string, handle: PaneOwnerHandle) => void;
  children: ReactNode;
  /** CodeRabbit #382: portal the boundary's error fallback into the
   * currently visible seat; absent = render in place (pre-host behavior). */
  fallbackTarget?: HTMLElement | null;
}) {
  // CodeRabbit #360 round 9 (r4948673699): the DEFAULT session allocator
  // requires crypto.randomUUID with no fallback — after a terminal
  // rotation or "New conversation" a pane on a non-secure context could
  // never send again. Pass the dock's graceful allocator; the session's
  // UUID_V4 validation and duplicate-ID checks stay intact.
  const [session] = useState(() => createPageChatSession(generateConversationId, history?.conversationId ? { conversationId: history.conversationId } : undefined));
  const owner = useChatOwner(session, history);
  // Per-effect-cycle epoch (D5), same discipline as ScopedChatOwnerProvider:
  // StrictMode's simulated cleanup closes the store; the replayed effect
  // reopens it. Production unmount closes it.
  const store = history?.store;
  useEffect(() => {
    store?.reopen();
    return () => store?.close();
  }, [store]);
  const lastAgentText = owner.messages.findLast((m) => m.role === "agent")?.text;
  const restored = owner.restoredReadOnly;
  // #373 cutover (round-7 MAJOR): user-content projection — a sent message
  // makes a session NON-discardable for the host's D4b supersede-close.
  const hasUserContent = owner.messages.some((m) => m.role === "user");
  useEffect(() => {
    onHandle(paneId, {
      phase: owner.bannerPhase,
      rrId: owner.rrId,
      streaming: owner.isStreaming,
      lastAgentText,
      restored,
      hasUserContent,
      abandon: owner.abandonActiveInvestigation,
      signOut: owner.handleSignOut,
    });
  }, [paneId, owner.bannerPhase, owner.rrId, owner.isStreaming, lastAgentText, restored, hasUserContent, owner.abandonActiveInvestigation, owner.handleSignOut, onHandle]);
  // Round 16 R16-10 (CodeRabbit re-review): the boundary stays MOUNTED with
  // the owner across pane switches — rendering neither the presenter nor
  // the fallback while inactive — so a failed presenter keeps its fallback
  // instead of being retried on every reactivation (the owner never
  // remounts, so the boundary must not either). A healthy pane mounts its
  // presenter when active, as before.
  return (
    <ChatOwnerContext.Provider value={owner}>
      <PanePresenterBoundary inactive={!active} fallbackTarget={fallbackTarget}>{active ? children : null}</PanePresenterBoundary>
    </ChatOwnerContext.Provider>
  );
}

/** #402 (D7): one resync honest note — the shared surface for the
 * unavailable/failed, truncated, recorded AND the pre-#402
 * history-storage-degraded, draft-restored and peer-kept notices (gate
 * rounds: those hand-rolled the identical DOM and were folded in). The
 * .kn-chat .kn-restored-notice CSS rule is the single padding source.
 * role=status, announced text per WCAG 1.3.1/4.1.2; the composer stays
 * usable in every state. */
function ResyncNote({ title, text }: { title: string; text: string }) {
  return (
    <div className="kn-restored-notice" role="status">
      <div className="kn-approval-denied-card">
        <strong>{title}</strong>
        <p>{text}</p>
      </div>
    </div>
  );
}

/** The owner-delivery seam (ADR-014 §1). The dock keeps N owners mounted in
 * the shared frame while exactly ONE presenter renders at a time — the
 * presenter may unmount while its owning provider stays mounted (hide/show
 * preserves draft and stream state). */
export function ChatPresenter() {
  const owner = useContext(ChatOwnerContext);
  if (!owner) throw new Error("ChatPresenter requires a chat owner provider");
  // ADR-014 Rev 1 rule 6: the presenter can be portaled into the detached
  // popover body (ChatSurfaceModeContext "popover") — decision surfaces
  // read the mode through the same seam AgentBubble uses.
  const surfaceMode = useChatSurfaceMode();
  const {
    messages, isStreaming, error, connectionStatus, cancelStream, investigationStartTime,
    currentPhase, investigationEngaged, rrId, effectiveRrId, statusConnection, statusMetadata,
    bannerPhase, alertName, namespace, resource, cluster, recoverySignal, user,
    input, setInput, scrollRef, inputRef, lastRcaMessageId, rcaAnchorRef, handleScroll, userScrolledUpRef, savedScrollTopRef, programmaticScrollRef,
    clearConfirmOpen, setClearConfirmOpen, cancellingInvestigation, rawThinkingEnabled,
    showRawThinkingToggle, showRawThinking, handleToggleRawThinking,
    // The permission-gated approval side card (action surface) + the
    // resolution derived from the transcript's marker (single source).
    sideCardApproval, sideCardResolution,
    // CR #9: the neutral access-changed notice state (owner ruling).
    approvalAccessRevoked,
    handleSubmit, handleKeyDown, handleSuggest, handleFillTemplate, canCancelInvestigation,
    handleCancelInvestigation, handleExecuteWorkflow, handleApprove, handleDecline,
    handleDismiss, handleEscalate, workflowActionTaken, pendingWorkflowSelection, pendingApprovalDecisionRars, workflowResetToken, handleClearHistory, confirmClear,
    restoredReadOnly, restoredInterrupted, historyDegraded, peerKept, restoredAbandonmentCancelled, workflowSelectBlocked,
    resyncOutcome,
    historyIncomplete,
    followupArmed, followupBlocked, followupPreparing, followupRestoredNotice,
  } = owner;
  const previousRcaMessageIdRef = useRef(lastRcaMessageId);
  useLayoutEffect(() => {
    if (userScrolledUpRef.current && scrollRef.current) {
      scrollRef.current.scrollTop = savedScrollTopRef.current;
    }
  }, [scrollRef, savedScrollTopRef, userScrolledUpRef]);
  useEffect(() => {
    const newRcaPresented = shouldAnchorToNewRca(previousRcaMessageIdRef.current, lastRcaMessageId, userScrolledUpRef.current);
    previousRcaMessageIdRef.current = lastRcaMessageId;
    if (userScrolledUpRef.current) return;
    const el = scrollRef.current;
    if (!el) return;
    programmaticScrollRef.current = true;
    if (newRcaPresented && rcaAnchorRef.current) {
      rcaAnchorRef.current.scrollIntoView({ behavior: "smooth", block: "start" });
    } else {
      el.scrollTo({ top: el.scrollHeight, behavior: "smooth" });
    }
    const timer = setTimeout(() => { programmaticScrollRef.current = false; }, 400);
    return () => { clearTimeout(timer); programmaticScrollRef.current = false; };
  }, [messages, lastRcaMessageId, userScrolledUpRef, programmaticScrollRef, scrollRef, rcaAnchorRef]);
  return (
    <div className="kn-chat">
      <a href="#chat-input" className="kn-sr-only">
        Skip to chat input
      </a>

      {/* Header */}
      <header className="kn-header">
        <img src="/logo.svg" alt="Kubernaut" style={{ height: 28, width: 28, borderRadius: 6 }} />
        <h1 className="kn-header-title">Kubernaut Console</h1>
        {effectiveRrId && statusConnection === "reconnecting" && (
          <span className="kn-status-pill-warning" style={{ fontSize: "0.75rem", animation: "kn-status-pill-pulse 2s infinite" }} role="status">Status reconnecting...</span>
        )}
        {effectiveRrId && statusConnection === "error" && (
          <span className="kn-status-pill-danger" style={{ fontSize: "0.75rem" }} role="status">Status stream lost</span>
        )}
        {effectiveRrId && statusConnection === "not_found" && (
          <span className="kn-status-pill-danger" style={{ fontSize: "0.75rem" }} role="status">Status unavailable</span>
        )}
        {connectionStatus === "reconnecting" && (
          <span className="kn-status-pill-warning" style={{ fontSize: "0.75rem", animation: "kn-status-pill-pulse 2s infinite" }} role="status">Chat reconnecting...</span>
        )}
        {connectionStatus === "lost" && (
          <span className="kn-status-pill-danger" style={{ fontSize: "0.75rem" }} role="status">Chat connection lost</span>
        )}
        {connectionStatus === "interrupted" && (
          <span className="kn-status-pill-danger" style={{ fontSize: "0.75rem" }} role="status">Connection lost -- investigation may still be running</span>
        )}
        {canCancelInvestigation && (
          <button
            type="button"
            className="kn-header-btn kn-header-cancel-btn"
            onClick={handleCancelInvestigation}
            disabled={cancellingInvestigation}
            aria-label={cancellingInvestigation ? "Cancelling investigation" : "Cancel investigation"}
            title={cancellingInvestigation ? "Cancelling investigation" : "Cancel investigation"}
          >
            <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden="true">
              <path d="M6 6l8 8M14 6l-8 8" />
            </svg>
          </button>
        )}
        {/* Raw-thinking preference remains supported, but its header toggle is intentionally hidden for now. */}
        {showRawThinkingToggle && rawThinkingEnabled && (
          <button
            type="button"
            onClick={handleToggleRawThinking}
            className="kn-header-btn"
            aria-pressed={showRawThinking}
            aria-label={showRawThinking ? "Hide raw thinking" : "Show raw thinking"}
            title={showRawThinking ? "Hide raw thinking" : "Show raw thinking"}
          >
            {showRawThinking ? (
              <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 20 20" fill="currentColor" style={{ width: 20, height: 20 }}>
                <path d="M10 3.5c-4.14 0-7.5 3.5-8.5 6.5 1 3 4.36 6.5 8.5 6.5s7.5-3.5 8.5-6.5c-1-3-4.36-6.5-8.5-6.5zM10 14a4 4 0 110-8 4 4 0 010 8z" />
                <path d="M10 8a2 2 0 100 4 2 2 0 000-4z" />
              </svg>
            ) : (
              <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 20 20" fill="currentColor" style={{ width: 20, height: 20 }}>
                <path d="M3.28 2.22a.75.75 0 00-1.06 1.06l14.5 14.5a.75.75 0 101.06-1.06l-1.62-1.62c1.7-1.32 2.97-3.06 3.62-4.6-1-3-4.36-6.5-8.5-6.5-1.36 0-2.62.35-3.73.94L3.28 2.22zM10 5.5c.6 0 1.18.08 1.73.23l-1.6 1.6a2 2 0 00-2.4 2.4l-2.06 2.06A5.98 5.98 0 015.72 8.7C6.86 6.7 8.3 5.5 10 5.5zm0 9c-4.14 0-7.5-3.5-8.5-6.5.4-1.2 1.13-2.4 2.1-3.44l1.47 1.47A5.98 5.98 0 004.2 9.63c1 2 3.36 4.37 5.8 4.37.62 0 1.22-.09 1.79-.27l1.24 1.24c-.9.35-1.9.53-3.03.53z" />
              </svg>
            )}
          </button>
        )}
        <button
          type="button"
          onClick={handleClearHistory}
          className="kn-header-btn"
          aria-label="New conversation"
          title="New conversation"
        >
          <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 20 20" fill="currentColor" style={{ width: 20, height: 20 }}>
            <path d="M5.433 13.917l1.262-3.155A4 4 0 017.58 9.42l6.92-6.918a2.121 2.121 0 013 3l-6.92 6.918c-.383.383-.84.685-1.343.886l-3.154 1.262a.5.5 0 01-.65-.65z" />
            <path d="M3.5 5.75c0-.69.56-1.25 1.25-1.25h5.5a.75.75 0 000-1.5h-5.5A2.75 2.75 0 002 5.75v8.5A2.75 2.75 0 004.75 17h8.5A2.75 2.75 0 0016 14.25v-5.5a.75.75 0 00-1.5 0v5.5c0 .69-.56 1.25-1.25 1.25h-8.5c-.69 0-1.25-.56-1.25-1.25v-8.5z" />
          </svg>
        </button>
      </header>

      <InvestigationContext
        rrId={investigationEngaged ? rrId : undefined}
        alertName={alertName}
        namespace={namespace}
        resource={resource}
        cluster={cluster}
      />

      {/* Messages */}
      <main
        ref={scrollRef}
        onScroll={handleScroll}
        className="kn-messages"
        role="log"
        aria-label="Conversation"
      >
        {messages.length === 0 ? (
          <WelcomeState onSuggest={handleSuggest} onFillTemplate={handleFillTemplate} />
        ) : (
          messages.map((msg) => {
            if (msg.role === "user") {
              return <UserBubble key={msg.id} text={msg.text} timestamp={msg.timestamp} />;
            }
            // #402 (D7): the resync seam marker renders as a distinct,
            // labeled boundary — recorded content, stored form, never a
            // stream-parity claim (announced text, not color-only: WCAG
            // 1.3.1). SIBLING-SWEEP DISPOSITION (gate round): this branch
            // sits BEFORE AgentBubble and intercepts every resyncMarker
            // message — AgentBubble never renders one, so no AgentBubble
            // sibling needs marker handling; restored marker messages from
            // the snapshot flow through this same branch (the store
            // round-trips resyncMarker: true).
            if (msg.resyncMarker === true) {
              // Agent-only BY CONSTRUCTION here (gate round: the user branch
              // returned above, so a marker can never be a user entry at this
              // point — the earlier explicit role conjunct was dead).
              return (
                <div key={msg.id} className="kn-resync-marker" role="note">
                  <p>{msg.text}</p>
                </div>
              );
            }
            // The in-transcript approval card is gone — the side card
            // outside the transcript owns the decision surface.
            return (
              <AgentBubble
                key={msg.id}
                message={msg}
                investigationStartTime={investigationStartTime}
                onExecuteWorkflow={handleExecuteWorkflow}
                onDismiss={handleDismiss}
                onEscalate={handleEscalate}
                recoverySignal={recoverySignal}
                showRawThinking={showRawThinking}
                rcaAnchorRef={msg.id === lastRcaMessageId ? rcaAnchorRef : undefined}
                // CodeRabbit #360 round 10 (r4949584032): pending is a
                // SEPARATE prop — it must NOT enter actionTaken (WorkflowCards
                // latches `executed` from actionTaken, and a stale result
                // would strand the card on "Executed"). actionTaken stays a
                // COMPLETED-action signal; the rrId-scoped pending prop
                // disables Execute without latching.
                workflowActionTaken={workflowActionTaken || restoredReadOnly}
                workflowSelectionPending={pendingWorkflowSelection}
                workflowSelectBlocked={workflowSelectBlocked || restoredReadOnly}
                workflowResetToken={workflowResetToken}
              />
            );
          })
        )}
      </main>

      {/* The permission-gated approval SIDE CARD — the action surface
       * (RAR-08/NAV-04). Rendered OUTSIDE the transcript, fed solely by the
       * verified `kubernaut_get_approval_request` read (owner-held state);
       * a denied read never renders it. Reuses ApprovalCard for the
       * decision surface so the RAR audit path (kubernaut_approve +
       * review_token, AU-2/AU-3) is unchanged.
       * ADR-014 Rev 1 rule 6: decision controls NEVER render in the
       * detached popover — the presenter is portaled into the popover body
       * under ChatSurfaceModeContext "popover" (InvestigationChatHost), so
       * the same seam that suppresses AgentBubble's decision controls
       * (IT-CONSOLE-POPOVER-043) suppresses the side card; the popover
       * shows the phase-driven "Needs decision" banner + "Open panel →"
       * instead. */}
      {sideCardApproval !== null && surfaceMode !== "popover" && (
        <aside className="kn-approval-side-card" aria-label="Pending approval request" data-testid="approval-side-card">
          <ApprovalCard
            // Fresh-read precedence: keyed by RAR, the read's review_token,
            // AND the round identity — the DTO's rarUid on the card content
            // itself (the retired lockstep round state existed only
            // because the round number was not on the card). A fresh round
            // (uid change) REMOUNTS the card even when a same-token re-arm
            // keeps name and token identical, so the prior round's local
            // submitted latch, reason, and countdown never block or leak
            // into the re-armed round; a same-round re-read updates content
            // in place. The uid segment falls back to "" only on a uid-less
            // DTO (field-less DTO backend — the RQ-2 degradation, docs/tests/495).
            key={`${sideCardApproval.name}:${sideCardApproval.reviewToken ?? ""}:${sideCardApproval.rarUid ?? ""}`}
            request={sideCardApproval}
            resolution={sideCardResolution}
            onApprove={(reason) => handleApprove(sideCardApproval.name, reason)}
            onDecline={(reason) => handleDecline(sideCardApproval.name, reason)}
            userName={user.name || user.email}
            decisionPending={pendingApprovalDecisionRars.has(sideCardApproval.name)}
          />
        </aside>
      )}

      {/* CR #9 + owner ruling: the neutral access-changed notice, rendered
       * where the cleared card was. Session state only — no approval data
       * (CC6.1); role="status" announces the change (WCAG; EU AI Act
       * Art. 14 operator awareness). Fires ONLY on the transition (a card
       * existed, its re-read was denied); the never-authorized shape sees
       * just the marker (scope decision 4). Same ADR-014 rule-6 popover
       * seam as the card. */}
      {approvalAccessRevoked !== null && sideCardApproval === null && surfaceMode !== "popover" && (
        <div className="kn-approval-access-note" role="status" data-testid="approval-access-note">
          Approval access changed — the decision controls for this approval are no longer available to you.
        </div>
      )}

      {/* Live status announcements (screen reader only) */}
      <div aria-live="polite" aria-atomic="true" className="kn-sr-only">
        {isStreaming && "Agent is responding"}
        {connectionStatus === "reconnecting" && "Chat stream reconnecting"}
        {connectionStatus === "lost" && "Chat connection lost"}
        {connectionStatus === "interrupted" && "Connection lost. Investigation may still be running."}
        {effectiveRrId && statusConnection === "reconnecting" && "Status stream reconnecting"}
        {effectiveRrId && statusConnection === "error" && "Status stream lost"}
        {effectiveRrId && statusConnection === "not_found" && "Status unavailable"}
      </div>

      {/* #406: the permission-denied approval banner is RETIRED with the
       * in-transcript card (RAR-08/NAV-04: users without approval rights
       * never see approval UI of any kind). The transcript's inert marker
       * remains; `approvalDenied` stays owner-internal (watchdog disarm). */}

      {/* #167 (D7): restored conversations render disconnected and read-only.
       * #402 (CodeRabbit): the catch-up read's known gap is stated on the
       * COMMON restored notice — a transcript read reconstructs only the
       * text timeline; the investigation and verification-step INDICATORS
       * are stream-only and unreconstructable, so they stay absent even
       * after a successful (zero-delta) read. Stated here rather than only
       * on the outcome notes because a zero-delta read renders NO outcome
       * note at all — this notice is the one surface every restored
       * conversation shows. CONDITIONAL on a SETTLED MERGING read (OCR
       * round: the unconditional form claimed a read that had not run or
       * had failed — the unavailable/failed outcomes carry their own
       * notes, mirroring the followupRestoredNotice conditional above). */}
      {restoredReadOnly && messages.length > 0 && (() => {
        const prefix = `${restoredInterrupted
          ? "The live connection was interrupted before this conversation was saved. "
          : "This conversation was restored from this browser. "}${restoredAbandonmentCancelled
          ? "A cancellation request was sent for this investigation when the console page closed; the request's outcome is not confirmed in the browser. "
          : ""}`;
        const settledMerging = isSettledMergingOutcome(resyncOutcome);
        const gap = settledMerging
          ? "A transcript catch-up read restores the message timeline, but investigation and verification-step indicators are only available on the live stream and stay absent here. "
          : "";
        return (
          <ResyncNote title="Restored from this browser" text={`${prefix}${gap}Cached content does not prove the investigation is still running. Send a message to reconnect — nothing is resent automatically.`} />
        );
      })()}
      {restoredReadOnly && messages.length === 0 && input.trim() !== "" && (
        <ResyncNote title="Draft restored from this browser" text="An unsent draft was restored. It is not sent automatically." />
      )}
      {/* #402 (D7): the resync honest notes — every unreachable or
       * unrecoverable state renders its note; the chat is never shown as an
       * empty-but-successful transcript, and the composer stays usable in
       * every state. DELIBERATELY not gated on restoredReadOnly (gate
       * round): the outcome describes the conversation's recorded-progress
       * state and stays TRUE after the user reconnects (a live send does
       * not retroactively make the unavailable tail available); the note
       * retires with the conversation (IT-402-024's reset probe). */}
      {resyncOutcome?.kind === "unavailable" && (
        <ResyncNote title="Recorded progress unavailable" text={resyncOutcome.message} />
      )}
      {/* The `failed` outcome carries its OWN title (gate round: it is a
       * distinct class — the snapshot's exact-mode stamp is inconsistent
       * (no floor), a LOCAL invariant violation, not a server
       * unavailability — sharing the unavailable title misclassified it). */}
      {resyncOutcome?.kind === "failed" && (
        <ResyncNote title="Recorded progress not merged" text={resyncOutcome.message} />
      )}
      {/* #425: the incomplete note also renders from the persisted gap
       * marker — the latest read's completeness never clears an
       * unrecovered gap. */}
      {(resyncOutcome?.kind === "truncated" || historyIncomplete) && (
        <ResyncNote title="Recorded progress incomplete" text="Some earlier progress since this conversation was last viewed is not shown. Content may repeat what is already shown." />
      )}
      {resyncOutcome?.kind === "recorded" && (
        <ResyncNote title="Recorded progress added" text="Progress recorded on the server was added to this conversation. It predates exact merge keys, so content may repeat what is already shown." />
      )}
      {historyDegraded && (
        <ResyncNote title="History storage unavailable" text="This browser is not persisting conversation history. It will not survive a reload." />
      )}
      {/* Round 15 A2 (review 6374708954): a destructive op was skipped
       * because another tab holds this conversation — the local action
       * proceeded; the drawer was kept. Distinct from the degraded banner:
       * storage is healthy. */}
      {peerKept && (
        <ResyncNote title="Kept for another tab" text="This conversation is open in another tab, so it was kept in browser storage instead of being discarded here." />
      )}

      <PhaseIndicator
        phase={bannerPhase}
        phaseMetadata={statusMetadata}
        isActive={isStreaming || (!restoredReadOnly && bannerPhase !== "investigation" && bannerPhase !== undefined)}
      />

      {/* Error */}
      {error && (
        <div className="kn-error" role="alert">{error}</div>
      )}

      {/* #397: terminal follow-up composer state — typed availability
       * blocking and the restored-conversation limitation render as honest
       * alerts; the composer is disabled (not hidden) while blocked. */}
      {followupArmed && followupBlocked && (
        <div className="kn-error" role="alert" data-followup-blocked={followupBlocked}>
          {followupBlockedMessage(followupBlocked)}
        </div>
      )}
      {/* Grounded round-9: the restored-terminal notice is INFORMATIONAL
          (it names #167 as the tracked fix for reload-safe restoration) —
          a polite note, never the assertive error alert reserved for the
          blocked-session error above (WCAG 4.1.3; AU-2 presentation
          adjunct). */}
      {followupRestoredNotice && (
        <div className="kn-note" role="note" data-followup-restored-note="true">{followupRestoredNotice}</div>
      )}

      {/* Input Bar */}
      <form
        id="chat-input"
        onSubmit={handleSubmit}
        className="kn-input-form"
        aria-label="Message input"
      >
        <div
          className="kn-input-wrapper"
          data-focus-delegate
          onClick={(e) => {
            if ((e.target as HTMLElement).tagName !== "BUTTON") {
              inputRef.current?.focus();
            }
          }}
        >
          <textarea
            ref={inputRef}
            value={input}
            onChange={(e) => {
              setInput(e.target.value);
              e.target.style.height = "auto";
              e.target.style.height = `${Math.min(e.target.scrollHeight, 128)}px`;
            }}
            placeholder={isStreaming ? "Type to interrupt..." : currentPhase === "complete" ? "Investigation closed — ask a follow-up question..." : "Send a message..."}
            aria-label="Type your message"
            className="kn-input-field"
            rows={1}
            onKeyDown={handleKeyDown}
          />
          {isStreaming && currentPhase !== "verifying" && !input.trim() ? (
            <button
              type="button"
              onClick={cancelStream}
              className="kn-stop-btn"
              aria-label="Stop agent response"
            >
              <svg style={{ width: 14, height: 14 }} viewBox="0 0 12 12" fill="currentColor" aria-hidden="true">
                <rect x="2" y="2" width="8" height="8" rx="1" />
              </svg>
            </button>
          ) : (
            <button
              type="submit"
              disabled={!input.trim() || (followupArmed && Boolean(followupBlocked)) || followupPreparing}
              className="kn-send-btn"
              aria-label="Send message"
              data-followup-preparing={followupPreparing ? "true" : undefined}
            >
              <svg style={{ width: 16, height: 16 }} viewBox="0 0 14 14" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                <path d="M7 12V2M3 6l4-4 4 4" />
              </svg>
            </button>
          )}
        </div>
      </form>

      {/* Clear History Confirmation Modal */}
      {clearConfirmOpen && (
        <div className="kn-modal-backdrop" onClick={() => setClearConfirmOpen(false)}>
          <div className="kn-modal" onClick={(e) => e.stopPropagation()}>
            <h2>Start new conversation?</h2>
            <p style={{ fontSize: "0.75rem", color: "var(--kn-text-secondary)", marginBottom: "1rem" }}>
              Current history will be cleared. This cannot be undone.
            </p>
            <div style={{ display: "flex", gap: "0.5rem", justifyContent: "flex-end" }}>
              <button
                type="button"
                onClick={() => setClearConfirmOpen(false)}
                style={{ padding: "0.375rem 0.75rem", borderRadius: "0.375rem", border: "1px solid var(--kn-border)", fontSize: "0.75rem", color: "var(--kn-text-secondary)", background: "none", cursor: "pointer" }}
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={confirmClear}
                style={{ padding: "0.375rem 0.75rem", borderRadius: "0.375rem", background: "var(--kn-red-600)", color: "#fff", fontSize: "0.75rem", fontWeight: 600, border: "none", cursor: "pointer" }}
              >
                Clear history
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

