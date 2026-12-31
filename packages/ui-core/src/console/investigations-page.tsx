// Production Investigations screens for kubernaut-console #171.
//
// Presents the recorded-investigation reads of the kubernaut#2763 REST
// contract (see investigations-read.ts) at the production /investigations
// routes through the shared read-state presentation:
// - the list is a loaded page with a conservative has_more — never a total;
//   Load More appends pages through the server-issued opaque cursor only;
// - the case screen renders the RR-spec-sourced alert scope, the recorded
//   lifecycle and the mutation-only attribution the server supplies, with
//   explicit not-recorded markers; related records remain not supplied
//   (kubernaut#2565/#2589 follow-ups) — no browser joins, no inference;
// - the workspace relationship renders only what the server verified: a
//   verified outcome shows the open affordance into the #236 route; the
//   #236 workspace screen itself reads the same relationship read and
//   renders the recorded session context ONLY for a verified outcome,
//   with an honest not-live-ready note where the interactive conversation
//   surface belongs (G1–G5 open; the canonical conversation stays the
//   mounted chat at "/", no second chat is created); unverified and
//   missing withhold all session data; a failed relationship read renders
//   its honest state without data;
// - an exact requested case ID either matches or is missing; no fallback row;
// - a failed read renders its honest fail-closed state, never fixture data.
//
// Without a host-supplied read, the synthetic FixtureInvestigations preview
// mounts as a clearly-separated runtime fallback (synthetic-labeled) on the
// list and case routes only; the workspace route (#236) keeps the honest
// NotLiveReadyScreen. That mount is recorded in implementation-readiness.md
// with a design-owner sign-off request (ADR-012 pattern); if ownership
// rejects it, the fallback swaps to NotLiveReadyScreen.

import { Fragment, useEffect, useRef, useState } from "react";
import { ReadStatePanel, type ConsoleReadState } from "./foundation";
import { screenHeadings } from "./screen-content";
import { formatConsoleRoute, type ConsoleRoute } from "./routes";
import { NotLiveReadyScreen } from "./console-screens";
import { FixtureInvestigations } from "./fixture-investigations";
import { subscribeAuthLifecycleNotifications } from "../lib/auth-notifications";
import {
  bindingQualifiesRoute,
  useChatSurface,
  type QualifiedConversationBinding,
  type WorkspaceConversationHost,
} from "../components/chat-surface";
import { ChatSurfacePanelSeat, useInvestigationChatHost } from "../components/InvestigationChatHost";
import { HistoryIncompleteNote } from "../components/ResyncNote";
import { useInvestigationRouteBridge } from "../components/chat-surface-route-bridge";
import {
  deriveChatHistoryScopeKeys,
  discoverDrawerByRrId,
  readChatHistoryDrawer,
  type ChatHistoryScope,
  type HistorySnapshotMessage,
} from "../lib/chat-history-store";
import {
  INVESTIGATIONS_UPSTREAM_ISSUE,
  isTerminalRemediationPhase,
  validCaseReference,
  type InvestigationCaseRead,
  type InvestigationCaseRow,
  type InvestigationListRead,
  type InvestigationWorkspaceRead,
  type InvestigationsReadService,
} from "./investigations-read";
import type { ReadStatus } from "./foundation";

/** The only valid fixture scope; any other value renders missing (fail closed). */
const INVESTIGATIONS_FALLBACK_SCOPE = "fixture-scope-a";

// Re-exported for existing import sites — the public entry (index.ts
// re-exports the service type from here) and the auth fence
// (lib/investigations-auth-fence.ts), plus screen-renderers and tests.
// The declaration itself lives next to its factory in
// investigations-read.ts (console#318).
export type { InvestigationsReadService };

export interface InvestigationsPageProps {
  route: ConsoleRoute;
  /** Host SPA navigation (useConsoleRoute.navigate). */
  navigate: (path: string) => void;
  /** Host-supplied live reads; absent means the synthetic-labeled fallback. */
  readInvestigations?: InvestigationsReadService;
  /** #238: host-owned qualified per-case conversation binding; absent ⇒ the honest note. */
  conversation?: WorkspaceConversationHost;
  /**
   * #392 CodeRabbit round-2 (r4994031555): true when `navigate` is the
   * host's SPA navigator; false when the renderer fell back to
   * browserInvestigationsNavigate (a full document navigation that would
   * discard the bridge's in-memory intent). The Chat action records its
   * workspace-open intent ONLY when spaNavigate — without SPA navigation it
   * stays pure navigation (fail closed, no auto-open, no storage writes).
   */
  spaNavigate?: boolean;
}

// The request key is a discriminated shape, not an overloaded string: a
// case literally named "list" must never collide with the list sentinel.
// (The per-state `request` literals below are self-describing.)

interface ListState {
  request: { kind: "list" };
  /**
   * Generation of the read effect that produced this state. A continuation
   * started against an older generation (a revalidate refetch or route
   * change replaced the page) must never write: its rows belong to a
   * superseded page and could duplicate or stale-append.
   */
  epoch: number;
  /** First-page read state; rows accumulate across pages. */
  read: InvestigationListRead | null;
  rows: readonly InvestigationCaseRow[];
  nextCursor?: string;
  hasMore: boolean;
  loadingMore: boolean;
  /** Honest message for a failed continuation; cleared on the next attempt. */
  continuationMessage?: string;
}

type CaseState = { request: { kind: "case"; caseId: string }; read: InvestigationCaseRead | null; workspace: InvestigationWorkspaceRead | null };
/**
 * #236 (amended by the CodeRabbit 6432007237 round): the workspace route reads
 * the relationship AND the case record for the exact rrId. The case read carries
 * the RemediationRequest lifecycle (overallPhase) — the SOLE authority for
 * remediation-terminal decisions; the workspace read's phase is the
 * InvestigationSession phase (display-only, never a terminal input).
 * caseRead === null means the case read is IN FLIGHT (distinct from a settled
 * forbidden/unavailable read, which is phase-unknown → non-terminal).
 */
type WorkspaceState = { request: { kind: "workspace"; rrId: string }; read: InvestigationWorkspaceRead | null; caseRead: InvestigationCaseRead | null };
type LiveState = ListState | CaseState | WorkspaceState | null;

function caseRoute(caseId: string): string {
  return formatConsoleRoute("investigations.case", { caseId });
}

function workspaceRoute(rrId: string): string {
  return formatConsoleRoute("investigations.workspace", { rrId });
}

function PhaseValue({ phase }: { phase?: string }) {
  // An absent phase is a legitimate not-yet-reconciled record; it surfaces
  // as an explicit marker, never a blank cell (stage-4 matrix item 5).
  return <>{phase && phase.trim() ? phase : "Not yet recorded"}</>;
}

function readState(read: { status: ReadStatus; message?: string; provenance?: { source: string; observedAt: string } } | null): ConsoleReadState {
  if (read === null) return { status: "loading" };
  return { status: read.status, message: read.message, provenance: read.provenance };
}

function AlertSummary({ alert }: { alert: InvestigationCaseRow["alert"] }) {
  // An empty signal name is the target-only-RR shape: an explicit
  // not-recorded marker, never a blank cell.
  return <>{alert.signalName.trim() ? alert.signalName : "Not recorded"}{alert.severity ? <small> · {alert.severity}</small> : null}{alert.signalType ? <small> · {alert.signalType}</small> : null}</>;
}

function isListState(state: LiveState): state is ListState {
  return state !== null && state.request.kind === "list";
}

function isCaseState(state: LiveState): state is CaseState {
  return state !== null && state.request.kind === "case";
}

function isWorkspaceState(state: LiveState): state is WorkspaceState {
  return state !== null && state.request.kind === "workspace";
}

/**
 * #373 cutover (ADR-014 Rev 1 rule 1): the Investigations list's session
 * entry — the Rev 1 replacement for the dropped FAB. Renders only when a
 * chat-surface host exists (the pre-verification console and every
 * not-live-ready host render nothing); a case-less fresh conversation
 * occupies the floating chat window until its agent resolves a case.
 */
function NewInvestigationAffordance() {
  const host = useInvestigationChatHost();
  if (host === null) return null;
  return (
    <p>
      <button
        type="button"
        className="kn-inv-new-investigation"
        onClick={() => { void host.openSession(""); }}
      >
        New investigation
      </button>
    </p>
  );
}

export function InvestigationsPage({ route, navigate, readInvestigations, conversation, spaNavigate = false }: InvestigationsPageProps) {
  const isCase = route.screenId === "investigations.case";
  const caseId = isCase ? route.params.caseId : undefined;
  const isWorkspace = route.screenId === "investigations.workspace";
  const rrId = isWorkspace ? route.params.rrId : undefined;
  const [live, setLive] = useState<LiveState>(null);
  // Explicit retry for the unavailable state: a nonce refetch, never an
  // automatic replay.
  const [retryNonce, setRetryNonce] = useState(0);
  const routeBridge = useInvestigationRouteBridge();

  // Cross-tab sign-out fence and principal-change refetch (see the
  // subscription effect below).
  const signedOut = useRef(false);
  /** Bumped on every list read-effect run; guards continuation writes. */
  const listEpoch = useRef(0);

  useEffect(() => {
    if (!readInvestigations) return;
    let cancelled = false;
    // Each effect run (route change, retry) starts from the current auth
    // state — the previous run's pending read is cancelled by this effect's
    // own cleanup — so the one-way signedOut latch only needs to void
    // outcomes of reads in flight when the sign-out arrived.
    signedOut.current = false;
    if (isCase) {
      const request = { kind: "case" as const, caseId: caseId ?? "" };
      const apply = (read: InvestigationCaseRead | null) => {
        if (!cancelled && !signedOut.current) {
          // Functional and identity-guarded: a workspace relationship that
          // already settled (the relationship read can finish first) is
          // preserved when the case read settles later — the settlement
          // order must not decide whether the affordance or the honest
          // failure line renders.
          setLive((previous) => isCaseState(previous) && previous.request.caseId === (caseId ?? "")
            ? { ...previous, read, workspace: previous.workspace }
            : { request, read, workspace: null });
        }
      };
      apply(null);
      readInvestigations.readCase(caseId ?? "").then((read) => {
        apply(read);
      }).catch(() => {
        apply({ status: "unavailable", message: "The recorded-case read failed." });
      });
      readInvestigations.readWorkspace(caseId ?? "").then((workspace) => {
        if (!cancelled && !signedOut.current) {
          setLive((previous) => isCaseState(previous) && previous.request.caseId === (caseId ?? "") ? { ...previous, workspace } : previous);
        }
      }).catch(() => {
        // A rejected relationship read is an honest unavailable, never an
        // eternal "loading" line.
        if (!cancelled && !signedOut.current) {
          setLive((previous) => isCaseState(previous) && previous.request.caseId === (caseId ?? "")
            ? { ...previous, workspace: { status: "unavailable", message: "The workspace-relationship read failed." } }
            : previous);
        }
      });
    } else if (isWorkspace) {
      // #236 (amended by CodeRabbit 6432007237): the workspace route reads the
      // relationship AND the case record for the exact requested rrId — the
      // case read's lifecycle.overallPhase is the RemediationRequest phase, the
      // sole authority for remediation-terminal decisions (the workspace read's
      // phase is the InvestigationSession phase, display-only).
      const request = { kind: "workspace" as const, rrId: rrId ?? "" };
      const apply = (read: InvestigationWorkspaceRead | null) => {
        if (!cancelled && !signedOut.current) {
          setLive((previous) => isWorkspaceState(previous) && previous.request.rrId === (rrId ?? "")
            ? { ...previous, read }
            : { request, read, caseRead: null });
        }
      };
      const applyCase = (caseRead: InvestigationCaseRead | null) => {
        if (!cancelled && !signedOut.current) {
          setLive((previous) => isWorkspaceState(previous) && previous.request.rrId === (rrId ?? "")
            ? { ...previous, caseRead }
            : previous);
        }
      };
      apply(null);
      readInvestigations.readWorkspace(rrId ?? "").then((read) => {
        apply(read);
      }).catch(() => {
        apply({ status: "unavailable", message: "The workspace-relationship read failed." });
      });
      // Parallel case read; identity-guarded so a late read for a superseded
      // rrId never writes. A rejection settles as unavailable (phase-unknown,
      // NOT an eternal in-flight null — the settle effect must never hang).
      readInvestigations.readCase(rrId ?? "").then((caseRead) => {
        applyCase(caseRead);
      }).catch(() => {
        applyCase({ status: "unavailable", message: "The recorded-case read failed." });
      });
    } else {
      const request = { kind: "list" as const };
      listEpoch.current += 1;
      const epoch = listEpoch.current;
      const apply = (read: InvestigationListRead | null) => {
        if (!cancelled && !signedOut.current) {
          setLive({ request, epoch, read, rows: read?.rows ?? [], nextCursor: read?.nextCursor, hasMore: read?.hasMore === true, loadingMore: false });
        }
      };
      apply(null);
      readInvestigations.readList().then((read) => {
        apply(read);
      }).catch(() => {
        apply({ status: "unavailable", message: "The recorded-investigations read failed." });
      });
    }
    return () => {
      cancelled = true;
    };
  }, [readInvestigations, isCase, caseId, isWorkspace, rrId, retryNonce]);

  useEffect(() => {
    if (!readInvestigations) return;
    // The handler captures the current request shape; the effect resubscribes
    // on route change so it never stores an outcome for a stale route.
    return subscribeAuthLifecycleNotifications((notification) => {
      if (notification?.action === "signout-started") {
        signedOut.current = true;
        // Store a data-free forbidden outcome for the current request: the
        // screen shows the honest denied state (with its exits) instead of a
        // stuck Loading, and the latch still voids any in-flight read.
        const denied = { status: "forbidden" as const, message: "Authentication is required for investigation reads." };
        setLive(isCase
          ? { request: { kind: "case", caseId: caseId ?? "" }, read: denied, workspace: null }
          : isWorkspace
            ? { request: { kind: "workspace", rrId: rrId ?? "" }, read: denied, caseRead: denied }
            : { request: { kind: "list" }, epoch: listEpoch.current, read: denied, rows: [], hasMore: false, loadingMore: false });
        return;
      }
      // A malformed cross-tab payload (undefined) is not a revalidate.
      if (notification === undefined) return;
      // A well-formed revalidate may carry a principal change — the chat
      // re-verifies and notifies without a signout — so retained data may
      // belong to a previous principal. Clear the current request's data
      // synchronously (the previous principal's data must not render during
      // the refetch window, not even for the single render between this
      // notification and the read effect's own reset), then refetch under
      // the current credentials; the previous principal's data is replaced,
      // never retained.
      if (isCase) {
        setLive({ request: { kind: "case", caseId: caseId ?? "" }, read: null, workspace: null });
      } else if (isWorkspace) {
        setLive({ request: { kind: "workspace", rrId: rrId ?? "" }, read: null, caseRead: null });
      } else {
        // A new list generation: a continuation in flight for the previous
        // epoch must never write its rows after this clear.
        listEpoch.current += 1;
        setLive({ request: { kind: "list" }, epoch: listEpoch.current, read: null, rows: [], hasMore: false, loadingMore: false });
      }
      setRetryNonce((nonce) => nonce + 1);
    });
  }, [readInvestigations, isCase, caseId, isWorkspace, rrId]);

  // #389 strand 1 (plan §3.3): the pending workspace-open intent's
  // AUTHORITATIVE settle — extensional table, evaluated on EVERY read
  // settlement while the intent is UNCONSUMED (requested OR armed; the
  // armed → dropped edge covers a revalidate re-settle flipping a verified
  // non-terminal read to terminal/unverified before consumption). ARM only
  // on outcome "verified" AND non-terminal AND a qualified binding; every
  // other settled read DROPS (fail closed — a lingering intent must never
  // auto-open an investigation the operator no longer wants). Status-level
  // forbidden/unavailable/missing reads are observable HERE (no
  // workspace-branch component renders for them). AC-12: the auto-open
  // fires only on an available, authorized, verified relationship.
  useEffect(() => {
    if (!isWorkspace || routeBridge === null || readInvestigations === undefined) return;
    const intent = routeBridge.pendingWorkspaceOpen;
    if (intent === null || intent.rrId !== (rrId ?? "")) return; // route-match guard
    if (!isWorkspaceState(live) || live.request.rrId !== (rrId ?? "")) return;
    const read = live.read;
    const caseRead = live.caseRead;
    // #394 §7 (Minor · security): an armed verdict is only valid while the
    // read that armed it stays SETTLED. A same-route revalidation (retryNonce
    // or principal-change refetch) or a route-return request reset returns
    // the reads to loading while the chat lifecycle stays mounted — EITHER
    // loading leg (the workspace read, or the case read landing later than
    // it) demotes armed→requested through the SAME resetWorkspaceOpen
    // primitive as route departure (r4994031548), never a plain return that
    // leaves the stale verdict consumable mid-window (patience timer,
    // unresolved-set flip, rrId report). One combined guard, because the
    // read-null leg always runs first in a reset (the read effect never
    // clears the case read alone): the demotion is identical on both legs.
    // Load-bearing ordering: the demotion flips pendingWorkspaceOpen state
    // → the host's consumption effect re-runs → its cleanup tears down the
    // DEFER patience timer → the re-run early-returns on status !==
    // "armed" — no stale timer fires once the demotion commits. Residual
    // (one commit, #394 review-gate disposition, cross-ref #395): the
    // demotion state lands on the NEXT commit, so a patience timer firing
    // inside that single-commit propagation gap still sees the armed prop —
    // the same pre-existing shape as the #392 route-departure demotion
    // (r4994031548); only the deferred generation-check-at-attach redesign
    // closes it. The re-arm follows when
    // the fresh read re-settles verified/non-terminal/qualified; the drop
    // follows otherwise (AC-12). Demotion can only fire on a genuine
    // `live` reset (the read effect's deps: route params, retryNonce,
    // service identity, or the auth-notification clear) — the
    // spurious-demotion cost is one refetch cycle and re-arms, the same
    // fail-safe direction the :1040-1050 route-report-lag comment already
    // ratified.
    // CodeRabbit 6432007237 (BLOCKER guard): the case read must SETTLE before
    // the table runs — an in-flight null is NOT phase-unknown (treating it so
    // armed the intent the moment the workspace read landed, firing the
    // auto-open before the RR phase arrived). Settled forbidden/unavailable/
    // missing reads below fall to the phase-unknown fail-open (non-terminal).
    if (read === null || caseRead === null) {
      if (intent.status === "armed") routeBridge.resetWorkspaceOpen(intent.rrId);
      return; // a read is still loading — nothing settled yet
    }
    const statusSettled = read.status === "ready" || read.status === "partial" || read.status === "stale";
    // The RR lifecycle phase (CodeRabbit 6432007237): the RemediationRequest's
    // overall_phase from the case read is the SOLE terminal authority. A
    // settled-but-withheld case record (partial lacking overallPhase, denied,
    // unavailable, missing) is phase-unknown → NON-terminal (fail-open to
    // interactivity; the workspace read still governs AC-12 arming below).
    const caseSettled = caseRead.status === "ready" || caseRead.status === "partial" || caseRead.status === "stale";
    const rrPhase = caseSettled ? caseRead.record?.overallPhase : undefined;
    if (
      !statusSettled
      || read.outcome !== "verified"
      || !read.workspace
      || isTerminalRemediationPhase(rrPhase)
      || !bindingQualifiesRoute(conversation?.resolveBinding(intent.rrId), intent.rrId)
    ) {
      routeBridge.settleWorkspaceOpen(intent.rrId, "drop");
      return;
    }
    routeBridge.settleWorkspaceOpen(intent.rrId, "arm");
  }, [isWorkspace, rrId, live, routeBridge, conversation, readInvestigations]);

  if (!readInvestigations) {
    // #236: the #171 fixture-fallback amendment (rev 2) covers the list and
    // case routes only — the workspace route without a host read keeps the
    // honest not-live-ready state, never a synthetic workspace.
    if (isWorkspace) return <NotLiveReadyScreen route={route} />;
    // Clearly-separated runtime fallback: synthetic-labeled, fail-closed,
    // never presented as live. Internal fixture navigation only.
    return (
      <div className="kn-investigations-fallback" data-fixture-fallback="true">
        <p role="note" className="kn-inv-fallback-notice">
          Live recorded-investigation reads are not wired in this host. The synthetic preview below is
          presentation evidence only, never live data. Missing read surfaces are tracked in {INVESTIGATIONS_UPSTREAM_ISSUE}.
        </p>
        <FixtureInvestigations
          embedded
          scope={INVESTIGATIONS_FALLBACK_SCOPE}
          initialScreen={isCase ? { screen: "investigations.case", caseId: caseId ?? "" } : { screen: "investigations.list" }}
          status="ready"
        />
      </div>
    );
  }

  // An outcome is only usable for the request that produced it: during the
  // render between a route change and its effect, the previous request's
  // outcome renders as loading — never as plausible data for the new route.
  const sameRequest = live !== null
    && (isCase
      ? live.request.kind === "case" && live.request.caseId === (caseId ?? "")
      : isWorkspace
        ? live.request.kind === "workspace" && live.request.rrId === (rrId ?? "")
        : live.request.kind === "list");
  const current = sameRequest ? live : null;
  const currentList = isListState(current) ? current : null;
  const currentCase = isCaseState(current) ? current : null;
  const currentWorkspace = isWorkspaceState(current) ? current : null;
  const state = readState(currentList?.read ?? currentCase?.read ?? currentWorkspace?.read ?? null);
  const onRetry = state.status === "unavailable" ? () => setRetryNonce((nonce) => nonce + 1) : undefined;
  // The #112 ruling sends dot-segment reference VALUES to the screen (they
  // fail closed at the record level); the route FORMATTER throws on them
  // (routes.ts rejects "." / ".."). The screen must never throw on a
  // malformed reference — readWorkspace already fails it closed as missing,
  // and the Back-to-case link is omitted when the same validity gate
  // (validCaseReference, the predicate readWorkspace uses) rejects it. The
  // reads trim a reference before that gate, so the link keys on the trimmed
  // id and renders exactly when the destination read would be attempted; the
  // formatter's other throw sites cannot occur for a parsed route parameter,
  // which is always a non-empty string (#331 pattern, #334).
  const workspaceCaseId = rrId?.trim();
  const workspaceBackHref = workspaceCaseId !== undefined && validCaseReference(workspaceCaseId) ? caseRoute(workspaceCaseId) : undefined;

  const loadMore = async () => {
    if (!readInvestigations || currentList === null) return;
    const cursor = currentList.nextCursor;
    if (!cursor || currentList.loadingMore) return;
    // The continuation belongs to this list generation: a revalidate refetch
    // or route change replaces the page (a new epoch), and a continuation
    // resolving against the old generation must never write — its rows
    // belong to a superseded page and could duplicate or stale-append.
    const epoch = currentList.epoch;
    // Functional, request-guarded writes only: a continuation that resolves
    // after a route change or a revalidate refetch must never clobber the
    // newer state with stale accumulated rows.
    setLive((previous) => isListState(previous) && previous.epoch === epoch ? { ...previous, loadingMore: true, continuationMessage: undefined } : previous);
    try {
      const page = await readInvestigations.readList({ cursor });
      if (page.status === "forbidden") {
        // A forbidden continuation means the server no longer authorizes the
        // list capability: the previously loaded rows are no longer
        // authorized data and are cleared (AC-6), matching the first-page
        // forbidden treatment.
        setLive((previous) => isListState(previous) && previous.epoch === epoch
          ? { ...previous, read: page, rows: [], nextCursor: undefined, hasMore: false, loadingMore: false }
          : previous);
        return;
      }
      if (page.status !== "ready" && page.status !== "partial" && page.status !== "stale" && page.status !== "empty") {
        // A failed continuation keeps the loaded rows and names the failure;
        // it never replaces them with an error-only view.
        setLive((previous) => isListState(previous) && previous.epoch === epoch
          ? { ...previous, loadingMore: false, continuationMessage: page.message ?? "The continuation read failed." }
          : previous);
        return;
      }
      setLive((previous) => isListState(previous) && previous.epoch === epoch
        ? {
            ...previous,
            // Continuation rows append, merged by case id: the contract's
            // page drift may re-serve a row across pages, and a duplicate
            // id must not double-count or duplicate a React key. The cursor
            // still advances when a page carries only already-loaded cases.
            rows: (() => {
              const seen = new Set(previous.rows.map((row) => row.id));
              const merged = [...previous.rows];
              for (const row of page.rows ?? []) {
                if (seen.has(row.id)) continue;
                seen.add(row.id);
                merged.push(row);
              }
              return merged;
            })(),
            nextCursor: page.nextCursor,
            hasMore: page.hasMore === true,
            loadingMore: false,
          }
        : previous);
    } catch {
      setLive((previous) => isListState(previous) && previous.epoch === epoch
        ? { ...previous, loadingMore: false, continuationMessage: "The continuation read failed." }
        : previous);
    }
  };

  return (
    <section className="kn-console-screen kn-investigations-live" data-live="true" data-screen={route.screenId}>
      <h1>{screenHeadings[route.screenId] ?? route.screenId}</h1>
      {/* #373 cutover (ADR-014 Rev 1 rule 1): sessions open from the
       * Investigations LIST — the Rev 1 replacement for the dropped FAB.
       * List-only (round-8 MINOR): on the case/workspace screens a
       * case-less open has no seat and the raw gate blocks the window —
       * the click would strand the session. */}
      {route.screenId === "investigations.list" && <NewInvestigationAffordance />}
      {isCase && (
        <p>
          <a
            href={formatConsoleRoute("investigations.list")}
            onClick={(event) => {
              if (!event.metaKey && !event.ctrlKey && !event.shiftKey && !event.altKey && event.button === 0) {
                event.preventDefault();
                navigate(formatConsoleRoute("investigations.list"));
              }
            }}
          >
            Back to investigations
          </a>
        </p>
      )}
      {isWorkspace && workspaceBackHref !== undefined && (
        // Computed above from the SAME validity gate readWorkspace fails the
        // reference closed as missing on (keyed on the trimmed id, the read's
        // own reference semantics): the link renders exactly when the
        // destination read would be attempted, so the formatter never sees a
        // value it throws on (the #112 ruling delivers dot-segment VALUES to
        // this screen; omission follows the no-nearest-match precedent).
        <p>
          <a
            href={workspaceBackHref}
            onClick={(event) => {
              if (!event.metaKey && !event.ctrlKey && !event.shiftKey && !event.altKey && event.button === 0) {
                event.preventDefault();
                navigate(workspaceBackHref);
              }
            }}
          >
            Back to case {workspaceCaseId}
          </a>
        </p>
      )}
      <ReadStatePanel state={state} label="Investigation" onRetry={onRetry}>
        {isWorkspace ? (
          // The workspace read carries no empty outcome: a successful read
          // always carries the verification block (the adapter fails a
          // state-only envelope closed as unavailable), so the data-bearing
          // statuses are ready/partial/stale only.
          currentWorkspace && currentWorkspace.read && (currentWorkspace.read.status === "ready" || currentWorkspace.read.status === "partial" || currentWorkspace.read.status === "stale") ? (
            <WorkspaceView read={currentWorkspace.read} caseRead={currentWorkspace.caseRead} caseId={rrId ?? ""} conversation={conversation} />
          ) : null
        ) : isCase ? (
          currentCase && currentCase.read?.record ? (
            <CaseView record={currentCase.read.record} caseRead={currentCase.read} workspace={currentCase.workspace} navigate={navigate} />
          ) : null
        ) : (
          currentList && currentList.read && (currentList.read.status === "ready" || currentList.read.status === "partial" || currentList.read.status === "stale" || currentList.read.status === "empty") ? (
            <>
              <p>Loaded cases: {currentList.rows.length}</p>
              {currentList.hasMore
                ? <p className="kn-inv-loaded-note">More cases may exist — this page is not a total; no count is fabricated.</p>
                : <p className="kn-inv-loaded-note">This is the loaded page of authorized rows, not a total; no paging total exists.</p>}
              <div className="kn-inv-table-scroll">
                <table>
                  <thead>
                    <tr><th>Case</th><th>Alert</th><th>RCA target</th><th>Recorded lifecycle</th><th>Actions</th></tr>
                  </thead>
                  <tbody>
                    {currentList.rows.map((row) => (
                      <tr key={row.id}>
                        <th scope="row">{row.id}</th>
                        <td><AlertSummary alert={row.alert} /></td>
                        <td>{row.target ?? "Not supplied"}</td>
                        <td><span className="kn-inv-phase"><PhaseValue phase={row.phase} /></span></td>
                        <td>
                          <div className="kn-inv-actions">
                            <CaseOpenButton row={row} navigate={navigate} />
                            <CaseChatButton row={row} navigate={navigate} conversation={conversation} bridge={routeBridge} spaNavigate={spaNavigate} />
                          </div>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
              {currentList.continuationMessage && <p role="status" className="kn-inv-continuation-note">{currentList.continuationMessage}</p>}
              {currentList.hasMore && currentList.nextCursor && (
                <button type="button" onClick={() => void loadMore()} disabled={currentList.loadingMore}>
                  {currentList.loadingMore ? "Loading more…" : "Load more cases"}
                </button>
              )}
            </>
          ) : null
        )}
      </ReadStatePanel>
    </section>
  );
}

function CaseView({ record, caseRead, workspace, navigate }: {
  record: NonNullable<InvestigationCaseRead["record"]>;
  caseRead: InvestigationCaseRead;
  workspace: InvestigationWorkspaceRead | null;
  navigate: (path: string) => void;
}) {
  const target = [record.target.kind, record.target.name].filter(Boolean).join("/") || "Not supplied";
  return (
    <div className="kn-inv-case">
      <p>RR ID: {record.id}</p>
      <p>Recorded lifecycle: <PhaseValue phase={record.overallPhase} /></p>
      <p>Server-selected namespace: {record.namespace ?? "Not supplied"}</p>
      <p>RCA target: {target}{record.target.namespace ? ` (namespace ${record.target.namespace})` : ""}{record.clusterId ? ` · cluster ${record.clusterId}` : ""}</p>
      <section className="kn-inv-scope"><h3>Original alert scope</h3><dl>
        <dt>Signal</dt><dd>{record.alert.signalName.trim() ? record.alert.signalName : "Not recorded"}</dd>
        {record.alert.severity && <><dt>Severity</dt><dd>{record.alert.severity}</dd></>}
        {record.alert.signalType && <><dt>Type</dt><dd>{record.alert.signalType}</dd></>}
        {record.alert.signalSource && <><dt>Source</dt><dd>{record.alert.signalSource}</dd></>}
        {record.alert.signalFingerprint && <><dt>Fingerprint</dt><dd>{record.alert.signalFingerprint}</dd></>}
        {record.alert.signalLabels && <><dt>Labels</dt><dd>{Object.entries(record.alert.signalLabels).map(([key, value]) => `${key}=${value}`).join(", ")}</dd></>}
        {record.firingTime && <><dt>Firing</dt><dd>{record.firingTime}</dd></>}
        {record.receivedTime && <><dt>Received</dt><dd>{record.receivedTime}</dd></>}
      </dl></section>
      <section className="kn-inv-scope"><h3>Recorded lifecycle history</h3><dl>
        {record.startedAt && <><dt>Started</dt><dd>{record.startedAt}</dd></>}
        {record.completedAt && <><dt>Completed</dt><dd>{record.completedAt}</dd></>}
        {Object.entries(record.phaseProgress).map(([phase, time]) => (
          <Fragment key={phase}><dt>{phase}</dt><dd>{time}</dd></Fragment>
        ))}
        {record.conditions.map((condition, index) => (
          <Fragment key={`${condition.type}-${index}`}><dt>Condition {condition.type}</dt><dd>{condition.status}{condition.reason ? ` · ${condition.reason}` : ""}{condition.message ? ` · ${condition.message}` : ""}</dd></Fragment>
        ))}
        {Object.entries(record.completionStatus).map(([key, value]) => (
          <Fragment key={key}><dt>{key}</dt><dd>{typeof value === "string" ? value : String(value)}</dd></Fragment>
        ))}
      </dl></section>
      <section className="kn-inv-scope"><h3>Attribution</h3><dl>
        <dt>Mutation audit</dt>
        <dd>{record.operatorAudit?.lastModifiedBy
          ? `${record.operatorAudit.lastModifiedBy}${record.operatorAudit.lastModifiedAt ? ` at ${record.operatorAudit.lastModifiedAt}` : ""} (mutation attribution only)`
          : "Not recorded"}</dd>
        {record.auditRecorded && <>
          <dt>Acting users (bounded correlation)</dt>
          <dd>{record.auditRecorded.actingUsers.length > 0 ? record.auditRecorded.actingUsers.join(", ") : "None recorded"}{record.auditRecorded.truncated ? " · list truncated — not complete" : ""}</dd>
        </>}
        {record.notRecorded.map((marker) => (
          <Fragment key={marker}><dt>{marker}</dt><dd>Not recorded</dd></Fragment>
        ))}
      </dl></section>
      <p className="kn-inv-not-supplied">Related records: not supplied by this read ({INVESTIGATIONS_UPSTREAM_ISSUE}).</p>
      <WorkspaceRelationship caseId={record.id} workspace={workspace} caseStatus={caseRead.status} navigate={navigate} />
    </div>
  );
}

/** The shared #334 exact-identity gate, the twin of the overview screen's
 * AttentionLink: a case id outside the remediation-case identifier shape —
 * including a dot-segment value the route formatter throws on, which wireRow
 * does not reject — renders no affordance rather than a route to some other
 * record. The read's reference semantics decide: readCase trims before the
 * same validCaseReference gate (a padded id the read would still resolve is
 * addressed by its trimmed form), so the gate and the formatted route both
 * key on the trimmed id.
 */
function CaseOpenButton({ row, navigate }: { row: InvestigationCaseRow; navigate: (path: string) => void }) {
  const caseId = row.id.trim();
  if (!validCaseReference(caseId)) return null;
  return <button type="button" onClick={() => navigate(caseRoute(caseId))}>Open case {caseId}</button>;
}

/**
 * #389 strand 1: the per-case "Chat" action (owner spec 2026-12-19) —
 * navigate to the case's workspace; the workspace read settles a pending
 * open intent that opens the session at the panel seat. The list-time gates
 * are a UX filter only (fail closed: unqualified or terminal navigates
 * WITHOUT a request); the workspace read settles authoritatively
 * (plan §3.3). AC-12: an open intent exists only for a qualified,
 * non-terminal row.
 */
function CaseChatButton({ row, navigate, conversation, bridge, spaNavigate }: {
  row: InvestigationCaseRow;
  navigate: (path: string) => void;
  conversation?: WorkspaceConversationHost;
  bridge: ReturnType<typeof useInvestigationRouteBridge>;
  /** #392 round-2 (r4994031555): an intent survives only SPA navigation. */
  spaNavigate: boolean;
}) {
  const caseId = row.id.trim();
  if (!validCaseReference(caseId)) return null;
  const onClick = () => {
    const qualified = bindingQualifiesRoute(conversation?.resolveBinding(caseId), caseId);
    const terminal = isTerminalRemediationPhase(row.phase);
    // Fail closed: only a qualified, non-terminal row on an SPA navigator
    // records the intent; navigation itself is always offered (the case
    // record is viewable). Without SPA navigation the fallback is a full
    // document navigation that discards the bridge's in-memory intent —
    // recording it would be a promise the destination can never keep.
    if (qualified && !terminal && spaNavigate) bridge?.requestWorkspaceOpen(caseId);
    navigate(workspaceRoute(caseId));
  };
  return <button type="button" className="kn-inv-chat-action" onClick={onClick}>Chat</button>;
}

function WorkspaceRelationship({ caseId, workspace, caseStatus, navigate }: {
  caseId: string;
  workspace: InvestigationWorkspaceRead | null;
  caseStatus: ReadStatus;
  navigate: (path: string) => void;
}) {
  if (workspace === null) {
    return <p role="note" className="kn-inv-workspace">Workspace relationship: {caseStatus === "ready" || caseStatus === "partial" || caseStatus === "stale" ? "loading" : "unavailable with the case read"}.</p>;
  }
  if (workspace.status === "ready" || workspace.status === "partial" || workspace.status === "stale") {
    if (workspace.outcome === "verified" && workspace.workspace) {
      return (
        <p role="note" className="kn-inv-workspace">
          Verified existing workspace: {workspace.workspace.sessionName}
          {workspace.workspace.phase ? ` (${workspace.workspace.phase})` : ""}.
          {/* record.id is provably a valid case reference here: readCase fails
           * any reference validCaseReference rejects closed as missing (so no
           * record exists for it), and wireRecord binds the record's id to the
           * requested one exactly — the formatter never sees a dot segment
           * (the #334 sweep note). */}
          <button type="button" onClick={() => navigate(workspaceRoute(caseId))}>Open existing workspace {caseId}</button>
        </p>
      );
    }
    return <p role="note" className="kn-inv-workspace"><WithheldWorkspaceOutcome outcome={workspace.outcome} /></p>;
  }
  return <p role="note" className="kn-inv-workspace">Workspace relationship: {workspace.status} — no session data is shown.</p>;
}

/** The shared AC-6 withheld-outcome line (one copy, two mounts). */
function WithheldWorkspaceOutcome({ outcome }: { outcome?: "verified" | "unverified" | "missing" }) {
  return <>No verified existing-workspace relationship ({outcome ?? "unknown"}); no workspace can be opened.</>;
}

/**
 * #389 strand 1: the read-only terminal chat history view (plan §3.4).
 * Renders the saved transcript for a case from the CURRENT verified
 * session's drawers — never a session (no owner, no MCP session, no
 * sends; follow-ups are AF-managed behind kubernaut#2884). Three-way
 * honest lookup: a matching drawer ⇒ the transcript; no match ⇒ the
 * no-history note; a denied/unavailable storage read ⇒ the degraded
 * notice (never the no-history note). The async lookup applies its result
 * only when it still mounts (the live seat wins races — the parent stops
 * rendering this view the moment a session presents at the route).
 */
function TerminalChatHistoryView({ caseId, scope }: { caseId: string; scope: ChatHistoryScope }) {
  const surface = useChatSurface();
  const [state, setState] = useState<
    | { status: "loading" }
    | { status: "none" }
    | { status: "unavailable" }
    | { status: "restored"; messages: HistorySnapshotMessage[]; historyIncomplete: boolean }
  >({ status: "loading" });
  useEffect(() => {
    let cancelled = false;
    void (async () => {
      // CC6.1 (post-impl review finding 5): the `localStorage` PROPERTY
      // access itself can throw where storage is blocked — guard the whole
      // lookup so the view shows the honest unavailable notice instead of
      // sticking on "Loading chat history…" forever.
      try {
        // #392 CodeRabbit Major (r4993674295): search BOTH persistence
        // partitions — the chat OWNER's scope (surface.historyScope, the
        // partition the owner's store writes; the standalone deployment
        // pins its source to the configured backendUrl "") first, then the
        // workspace binding's scope (whose source is window.location.origin
        // in standalone — a DIFFERENT partition because key derivation
        // hashes the literal source). Owner-first preserves the writer's
        // drawers; the binding-scope pass preserves drawers written under
        // the legacy/aligned identity. Identical triples collapse to one
        // pass. Missing surface or field (the view can render outside a
        // ChatSurfaceContext host) falls back to the binding scope only.
        const ownerScope = surface?.historyScope;
        const partitions: ChatHistoryScope[] = ownerScope !== undefined
          && (ownerScope.source !== scope.source || ownerScope.principal !== scope.principal || ownerScope.session !== scope.session)
          ? [ownerScope, scope]
          : [scope];
        // #392 round-2 (arch cross-partition-newest): the globally-NEWEST
        // verified candidate across BOTH partitions renders (the label says
        // "the most recent saved conversation that referenced this case" —
        // owner-first ordering could show an older transcript when the
        // binding partition holds a newer one). Ties keep the OWNER
        // partition (first, strict >). A partition's "unavailable" (denied
        // enumeration/read, OR its OWN session sentinel — the sentinel is
        // per-partition by construction, so a fenced owner partition says
        // nothing about the binding partition) no longer short-circuits the
        // other partition: record it, continue, and the view degrades only
        // when NO partition produced a verified transcript (a denied
        // partition can never prove "no history" — CC6.1 fail-closed).
        let bestRestored: { savedAt: number; messages: HistorySnapshotMessage[]; historyIncomplete: boolean } | null = null;
        let sawUnavailable = false;
        for (const partition of partitions) {
          const scopeKeys = await deriveChatHistoryScopeKeys(partition);
          if (cancelled) return;
          if (!scopeKeys) {
            // Derivation unavailable — record and try the next partition
            // (the other scope may derive fine); degrades only if nothing
            // verified anywhere.
            sawUnavailable = true;
            continue;
          }
          // #394 latent-Minor fix (consume-time re-verification): a drawer
          // discovered by rrId can be REWRITTEN by an active tab before
          // this read lands — the newer bytes may no longer reference the
          // case (retention/size cap evicting the only matching message).
          // Re-verify the rrId against the RESTORED projection at the point
          // of read and fall back to the NEXT-BEST candidate; a transcript
          // is never labeled as this case's history unless it still
          // references it. #392 CodeRabbit Minor (r4993674286): a read
          // "no-match" (drawer deleted or fenced between discovery and
          // read) ALSO continues to the next candidate; "unavailable"
          // stays the immediate degraded result (partition-wide denial —
          // continuing could not help). Bounded: each pass excludes one
          // more key, so the loop terminates in no-match at worst.
          // AC-6/AU-2/AU-3.
          const excluded = new Set<string>();
          for (;;) {
            const found = discoverDrawerByRrId(localStorage, scopeKeys, caseId, Date.now(), excluded);
            if (cancelled) return;
            if (found.outcome === "unavailable") {
              sawUnavailable = true;
              break; // this partition's storage is denied — next partition
            }
            if (found.outcome !== "drawer") break; // partition exhausted
            const result = readChatHistoryDrawer(localStorage, { ...scopeKeys, snapshot: found.drawer.key });
            if (cancelled) return;
            if (result.outcome === "unavailable") {
              sawUnavailable = true;
              break; // partition-level denial — next partition
            }
            if (result.outcome === "restored" && result.restored.restoredRrIds.has(caseId)) {
              // #392 round-3 (r4994311326): rank on the READ-TIME savedAt
              // (the validated snapshot's own value, carried through the
              // projection) — a concurrent rewrite between discovery and
              // read changes both the messages AND their savedAt, and the
              // discovery-time value would mis-rank the rewritten drawer
              // against the other partition's candidates.
              if (bestRestored === null || result.restored.savedAt > bestRestored.savedAt) {
                bestRestored = { savedAt: result.restored.savedAt, messages: result.restored.messages, historyIncomplete: result.restored.historyIncomplete === true };
              }
              // This partition's best verified candidate — continue to the
              // next partition (its newest may be newer).
              break;
            }
            // Read no-match (deleted/fenced between discovery and read) or
            // the rrId no longer in the restored projection (concurrent
            // rewrite) — try the next candidate.
            excluded.add(found.drawer.key);
          }
        }
        if (cancelled) return;
        if (bestRestored !== null) setState({ status: "restored", messages: bestRestored.messages, historyIncomplete: bestRestored.historyIncomplete });
        else if (sawUnavailable) setState({ status: "unavailable" });
        else setState({ status: "none" });
      } catch {
        if (!cancelled) setState({ status: "unavailable" });
      }
    })();
    return () => { cancelled = true; };
  }, [scope, caseId, surface?.historyScope]);
  return (
    <div className="kn-inv-terminal-history" data-terminal-history={caseId}>
      <p className="kn-inv-history-note" role="note">
        This remediation is closed. Chat history is read-only — the most recent saved conversation that referenced this case.
      </p>
      {state.status === "loading" && <p className="kn-inv-history-note">Loading chat history…</p>}
      {state.status === "none" && <p className="kn-inv-history-note">No recorded chat history for this case in this browser session.</p>}
      {state.status === "unavailable" && (
        <p className="kn-inv-history-note" role="status">Browser storage is unavailable: the saved chat history for this case cannot be read right now.</p>
      )}
      {state.status === "restored" && state.historyIncomplete && (
        // #510 (AU-2/AU-3): the restored view's honesty marker — the shared
        // HistoryIncompleteNote (pane variant: a static transcript omits
        // content; it does not re-walk recorded progress); set by a
        // save-time or read-time keyed eviction, or a resync gap. Rendered
        // OUTSIDE the transcript's scroll region — a standing note, like
        // the chat surface's own note stack, not a row that scrolls away.
        <HistoryIncompleteNote variant="pane" />
      )}
      {state.status === "restored" && (
        <div className="kn-inv-history-transcript" role="region" aria-label="Chat history — read-only">
          <ol>
            {state.messages.map((message) => (
              <li key={message.id} data-role={message.role}>
                <span className="kn-inv-history-role">{message.role === "user" ? "Operator" : "Agent"}</span>
                <p>{message.text}</p>
                {/* #392 CodeRabbit Major (r4993674291): an RCA message can
                 * carry its result in rca.summary + rca.causalChain with
                 * EMPTY text — without this branch the saved diagnosis
                 * renders as an empty Agent entry. Read-only content only:
                 * no workflow or approval controls (the live presenter owns
                 * those). WCAG 4.1.2/1.3.1: the findings region is labelled
                 * and structured. */}
                {message.role !== "user" && message.rca !== undefined && message.text.length === 0 && (
                  <div className="kn-inv-history-rca" role="group" aria-label="Root-cause analysis — read-only">
                    {message.rca.summary.length > 0 && <p className="kn-inv-history-rca-summary">{message.rca.summary}</p>}
                    {message.rca.causalChain.length > 0 && (
                      <ol className="kn-inv-history-rca-chain" aria-label="Causal chain">
                        {message.rca.causalChain.map((step, index) => (
                          <li key={`${message.id}-rca-${index}`}>{step}</li>
                        ))}
                      </ol>
                    )}
                  </div>
                )}
              </li>
            ))}
          </ol>
        </div>
      )}
      <textarea
        aria-label="Conversation history — read-only"
        disabled
        rows={1}
        className="kn-inv-history-composer"
        placeholder="Follow-ups are not available for a closed remediation."
      />
    </div>
  );
}

/**
 * #238: the gated conversation region inside the verified workspace view.
 * The presenter mounts ONLY when the shared chat surface is ready (D9),
 * the host supplied a qualified binding for this exact case (G5 — never
 * fabricated client-side), the live conversation matches the binding
 * (or is empty), and the server verified this exact rrId's workspace
 * relationship (AC-6). Every other combination fails closed to an
 * honest line — a binding can never present another case's transcript.
 *
 * #389 strand 1: a TERMINAL case with NO live session at the route renders
 * the read-only history view INSTEAD of the panel seat (rule 11 keeps the
 * composer for LIVE/just-completed sessions; the historical shape is
 * read-only). The live-at-route gate is `seatPresented.rrId === caseId` OR
 * `host.unresolvedSeatAttachRoute === caseId` (the attach presents at the
 * seat while its rrId is unresolved — plan §3.4b).
 */
function WorkspaceConversationArea({ caseId, verified, conversation, phase, rrPhase }: {
  caseId: string;
  verified: boolean;
  conversation?: WorkspaceConversationHost;
  /** #392/6432007237: the SESSION phase — display-only, never a terminal input. */
  phase?: string;
  /** #392/6432007237: the RemediationRequest lifecycle phase — the terminal authority. */
  rrPhase?: string;
}) {
  const host = useInvestigationChatHost();
  const binding: QualifiedConversationBinding | undefined = conversation?.resolveBinding(caseId);
  // #358 (ADR-014 Rev 1, rule 1): the workspace no longer mounts an inline
  // presenter — the panel seat inside this region is the single presenter's
  // mount point, and the popover (provider-internal, above the console) is
  // its only other home (rule 7: panel XOR popover). A qualified,
  // server-verified relationship opens a NEW investigation session for this
  // case; every other combination fails closed to an honest line. The
  // binding gate still applies: no fabricated relationship, no cross-case
  // session.
  const canOpenPanel = verified && bindingQualifiesRoute(binding, caseId);
  // #389: live-at-route — the presented session is this case's, OR the
  // route's unresolved attach presents at the seat.
  const seatPresented = host !== null && host.presentedPaneId !== null
    ? host.sessions.find((session) => session.paneId === host.presentedPaneId)
    : undefined;
  const liveAtRoute = seatPresented !== undefined
    && (seatPresented.rrId === caseId || host!.unresolvedSeatAttachRoute === caseId);
  // CodeRabbit 6432007237: remediation-terminal decisions use the RR phase
  // ONLY (the session phase is not interchangeable — a terminal RR can retain
  // an Active/Disconnected session, and a completed session does not prove the
  // remediation finished). Absent → phase-unknown → non-terminal (interactive;
  // rule 11 keeps the composer; AC-12's arm is settle-gated on the same phase).
  const terminal = isTerminalRemediationPhase(rrPhase);
  // CodeRabbit round-11 (rule 5): the panel is where session close lives —
  // "Return to case" only dismisses the WINDOW; the word-labelled close here
  // is the REAL discard (abandonment + drawer clear + registry removal
  // through host.closeSession; the ✕ glyph stays reserved for it per the
  // amendment's one-glyph-one-meaning rule).
  const presentedSession = seatPresented;
  return (
    <>
      {canOpenPanel && host && terminal && !liveAtRoute ? (
        <div className="kn-inv-workspace-conversation kn-inv-workspace-conversation-terminal">
          <TerminalChatHistoryView caseId={caseId} scope={{ source: binding!.scope.source, principal: binding!.scope.principal, session: binding!.scope.session }} />
        </div>
      ) : canOpenPanel && host ? (
        <div className="kn-inv-workspace-conversation">
          {/* #373 cutover: the panel seat — the host portals the presented
           * session's presenter here while this workspace route is mounted
           * (pendingRouteAttach presents it immediately, before the owner
           * resolves the case rrId). */}
          <ChatSurfacePanelSeat />
          {presentedSession && (
            <button
              type="button"
              className="kn-inv-close-session"
              onClick={() => host.closeSession(presentedSession.paneId)}
            >
              Close investigation
            </button>
          )}
          <p className="kn-inv-not-supplied">
            The workspace conversation opens as a new investigation session for this case.
          </p>
          <button
            type="button"
            className="kn-inv-open-panel"
            onClick={() => { void host.openSession(`Investigate case ${caseId}`); }}
          >
            Open investigation in panel
          </button>
        </div>
      ) : (
        <p role="note" className="kn-inv-not-supplied">
          The interactive conversation surface is not live-ready in this workspace (source-parity gates G1–G5 open;
          the scoped chat-owner contract is tracked in #168/#184). No second conversation is created here; the
          investigation panel and floating chat window remain the console&apos;s single conversation surface.
        </p>
      )}
      {!canOpenPanel && (
        <p className="kn-inv-not-supplied">Chat and workflow actions inside the workspace are not supplied by a qualified surface; no actions render.</p>
      )}
    </>
  );
}

/**
 * #236: the relationship-gated workspace screen. Renders ONLY the recorded
 * context the server verified; #238 gates the interactive conversation
 * through the shared chat surface and the qualified per-case binding —
 * never a second chat and never a faked relationship to the mounted
 * conversation. Unverified/missing/denied outcomes keep their honest
 * withheld states (AC-6).
 */
function WorkspaceView({ read, caseRead, caseId, conversation }: { read: InvestigationWorkspaceRead; caseRead: InvestigationCaseRead | null; caseId: string; conversation?: WorkspaceConversationHost }) {
  if (read.outcome !== "verified" || !read.workspace) {
    // AC-6: unverified/missing withhold all session data; the adapter
    // already fails closed on a withheld outcome carrying workspace data.
    return (
      <div className="kn-inv-workspace-view">
        <p role="note"><WithheldWorkspaceOutcome outcome={read.outcome} /></p>
      </div>
    );
  }
  const workspace = read.workspace;
  // CodeRabbit 6432007237: the RemediationRequest lifecycle phase from the
  // case read — the SOLE terminal authority. The session phase above is
  // display-only (a terminal RR can retain an Active/Disconnected session;
  // a completed session does not prove the remediation finished). A settled
  // but withheld case record is phase-unknown → non-terminal.
  const caseSettled = caseRead !== null && (caseRead.status === "ready" || caseRead.status === "partial" || caseRead.status === "stale");
  const rrPhase = caseSettled ? caseRead.record?.overallPhase : undefined;
  return (
    <div className="kn-inv-workspace-view" data-workspace-verified="true">
      <p>RR ID: {caseId}</p>
      <p>Workspace session: {workspace.sessionName}</p>
      <p>Session phase: {workspace.phase && workspace.phase.trim() ? workspace.phase : "Not yet recorded"}</p>
      <p>Remediation phase: {rrPhase && rrPhase.trim() ? rrPhase : "Not yet recorded"}</p>
      {workspace.createdAt && <p>Session created: {workspace.createdAt}</p>}
      <p>Verification method: {read.method}</p>
      <section className="kn-inv-scope" aria-label="Conversation status">
        <h3>Conversation</h3>
        <WorkspaceConversationArea caseId={caseId} verified={read.outcome === "verified"} conversation={conversation} phase={workspace.phase} rrPhase={rrPhase} />
      </section>
    </div>
  );
}

// Note (review NIT-7): `verified` here is always true at this call site —
// the withheld branch above already returns early — but it is passed
// explicitly so the area's predicate consumes the COMPLETE condition and a
// future refactor of the withheld branch cannot silently open the gate.
