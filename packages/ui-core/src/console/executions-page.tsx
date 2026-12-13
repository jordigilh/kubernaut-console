// Production Executions screens for kubernaut-console #319 (first candidate
// of the post-#315 adapter unfreeze).
//
// Presents the executions read family of the kubernaut REST contract (see
// executions-read.ts) at the production /executions routes through the
// shared read-state presentation:
// - the history list is a loaded page with a conservative has_more — never
//   a total; Load More appends pages through the server-issued opaque
//   cursor only; the workflowId filter is the exact recorded catalog id
//   (an invalid filter is rejected by the server, never broadened);
// - the detail screen renders the exact typed execution record for the
//   requested reference (exact-identity binding, no latest/first-record
//   resolution) plus the SEPARATELY QUALIFIED verification/outcome read —
//   never merged into one status, never aggregated into a total;
// - explicit not-recorded and missing_fields markers render explicitly;
//   absent fields never become blanks or invented values;
// - a failed read renders its honest fail-closed state, never fixture data.
//
// Without a host-supplied read the honest NotLiveReadyScreen renders (no
// fixture fallback on the live path; the FixtureWorkflows preview remains
// the fixture-console demo's own surface).

import { useEffect, useRef, useState } from "react";
import { ReadStatePanel, type ConsoleReadState } from "./foundation";
import { screenHeadings } from "./screen-content";
import { formatConsoleRoute, type ConsoleRoute } from "./routes";
import { NotLiveReadyScreen } from "./console-screens";
import { subscribeAuthLifecycleNotifications } from "../lib/auth-notifications";
import type {
  ExecutionListRead,
  ExecutionRead,
  ExecutionRow,
  ExecutionVerificationRead,
  ExecutionsReadService,
} from "./executions-read";
import { validExecutionReference } from "./executions-read";
import type { ReadStatus } from "./foundation";

export type { ExecutionsReadService } from "./executions-read";

/**
 * Module-scope signout fence (cross-mount): a cross-tab signout-started
 * notification latches the WHOLE executions screen family — navigating to
 * another screen and back remounts the page as a fresh instance, and the
 * fence must survive that remount so no read issues under credentials the
 * host has begun invalidating. The server remains the enforcement
 * boundary; this fence is the honest client posture. The fence itself is
 * maintained by a document-lifetime subscription (the same
 * document-lifetime pattern auth-notifications itself uses for its
 * BroadcastChannel/storage transport): a well-formed revalidate must
 * unlatch it even when no executions page is currently mounted — a
 * component-scoped listener would drop that notification and leave the
 * family fenced forever after a remount. A remounted instance reads the
 * fence from its initial state and renders the denied state.
 */
const signoutFence = { latched: false };
// Browser-only: the module-scope subscription must not open a
// BroadcastChannel (a persistent handle in Node) when this module is
// imported outside a browser document — e.g. via the index re-exports. In
// jsdom and the browser alike, window exists at module-eval time, so the
// fence subscription runs before the first mount; pure-Node contexts keep
// the fence inert (no renders and no reads occur there).
if (typeof window !== "undefined") {
  subscribeAuthLifecycleNotifications((notification) => {
    if (notification?.action === "signout-started") {
      signoutFence.latched = true;
      return;
    }
    // A malformed cross-tab payload (undefined) is not a revalidate.
    if (notification === undefined) return;
    signoutFence.latched = false;
  });
}

export interface ExecutionsPageProps {
  route: ConsoleRoute;
  /** Host SPA navigation (useConsoleRoute.navigate). */
  navigate: (path: string) => void;
  /** Host-supplied live reads; absent means the honest not-live-ready state. */
  readExecutions?: ExecutionsReadService;
}

/** The list request carries the filter that scoped it (a changed filter is
 * a changed request identity — its outcome never renders for another). */
interface ListState {
  request: { kind: "list"; workflowId?: string };
  /** Generation of the read effect that produced this state; a continuation
   * started against an older generation must never write. */
  epoch: number;
  read: ExecutionListRead | null;
  rows: readonly ExecutionRow[];
  nextCursor?: string;
  hasMore: boolean;
  loadingMore: boolean;
  /** Honest message for a failed continuation; cleared on the next attempt. */
  continuationMessage?: string;
}

type DetailState = { request: { kind: "detail"; executionId: string }; read: ExecutionRead | null; verification: ExecutionVerificationRead | null };

type LiveState = ListState | DetailState | null;

function detailRoute(executionId: string, workflowId?: string): string {
  return formatConsoleRoute("executions.detail", { executionId }, workflowId !== undefined ? { workflowId } : {});
}

function verificationRoute(executionId: string, workflowId?: string): string {
  return formatConsoleRoute("outcomes.verification", { executionId }, workflowId !== undefined ? { workflowId } : {});
}

function readState(read: { status: ReadStatus; message?: string; provenance?: { source: string; observedAt: string } } | null): ConsoleReadState {
  if (read === null) return { status: "loading" };
  return { status: read.status, message: read.message, provenance: read.provenance };
}

function isListState(state: LiveState): state is ListState {
  return state !== null && state.request.kind === "list";
}

function isDetailState(state: LiveState): state is DetailState {
  return state !== null && state.request.kind === "detail";
}

/** An absent phase is a legitimate not-yet-recorded marker, never a blank cell. */
function PhaseValue({ phase }: { phase?: string }) {
  return <>{phase && phase.trim() ? phase : "Not yet recorded"}</>;
}

/** Ordinary unmodified-click SPA navigation, mirroring the shell's handling. */
function linkClickHandler(navigate: (path: string) => void) {
  return (event: React.MouseEvent<HTMLAnchorElement>) => {
    if (!event.metaKey && !event.ctrlKey && !event.shiftKey && !event.altKey && event.button === 0) {
      event.preventDefault();
      navigate(event.currentTarget.getAttribute("href")!);
    }
  };
}

function ClusterValue({ clusterId }: { clusterId?: string }) {
  // An EMPTY recorded cluster id means the local hub cluster (contract text).
  return <>{clusterId === undefined ? "Not recorded" : clusterId.trim() === "" ? "Local hub cluster" : clusterId}</>;
}

export function ExecutionsPage({ route, navigate, readExecutions }: ExecutionsPageProps) {
  const isDetail = route.screenId === "executions.detail";
  const executionId = isDetail ? route.params.executionId : undefined;
  const [live, setLive] = useState<LiveState>(null);
  // While the cross-tab signout fence is set, the DENIED outcome covers the
  // whole session, not just the request it replaced: any route or filter
  // change under the latch must keep showing the honest denied state (no
  // reads issue, so no new outcome could exist), never a fabricated
  // loading-for-a-new-scope view. Initialized from the module fence so a
  // remount after a signout starts denied.
  const [signoutDenied, setSignoutDenied] = useState(signoutFence.latched);
  // Explicit retry for the unavailable state: a nonce refetch, never an
  // automatic replay.
  const [retryNonce, setRetryNonce] = useState(0);
  // Cross-tab sign-out fence and principal-change refetch (the effect below).
  /** Bumped on every list read-effect run; guards continuation writes. */
  const listEpoch = useRef(0);
  /** Bumped by a revalidate notification; guards detail reads against stale pre-revalidate writes. */
  const readGeneration = useRef(0);
  /** The filter is typed local state until applied; applying it re-scopes the list. */
  const [filterDraft, setFilterDraft] = useState(route.query.workflowId ?? "");
  /** The workflowId currently scoping the list (applied filter, trimmed; empty = unfiltered). */
  const [appliedFilter, setAppliedFilter] = useState((route.query.workflowId ?? "").trim() || undefined);

  // URL-driven inbound sync: the filter rides the address (drill-in links
  // carry it, Back restores it), so an externally driven navigation — a
  // URL edit or a history jump to a differently-scoped list — must not
  // keep serving a stale scope under a mismatched URL. React's endorsed
  // adjust-state-during-render pattern (guarded by a ref, so it fires
  // exactly once per query change and not on every render): the local
  // Apply/Clear flow deliberately does not write the URL and never changes
  // route.query, so this cannot fight the local flow.
  const routeWorkflowId = (route.query.workflowId ?? "").trim() || undefined;
  const lastRouteWorkflowId = useRef(routeWorkflowId);
  if (lastRouteWorkflowId.current !== routeWorkflowId) {
    lastRouteWorkflowId.current = routeWorkflowId;
    setAppliedFilter((current) => (current === routeWorkflowId ? current : routeWorkflowId));
    setFilterDraft((current) => (current === (routeWorkflowId ?? "") ? current : routeWorkflowId ?? ""));
  }

  useEffect(() => {
    if (!readExecutions) return;
    // A cross-tab signout latches: while latched, NO read issues (a route
    // or filter change must not resume reads under credentials the host
    // has begun invalidating) and no in-flight outcome commits. Only a
    // well-formed revalidate notification unlatches (below), which then
    // refetches via the retry nonce.
    if (signoutFence.latched) return;
    let cancelled = false;
    // Read generation: bumped by the revalidate handler, so a read in
    // flight from before a revalidate can never write back into the
    // cleared request state even in the window before this effect's
    // cleanup cancels it.
    const generation = readGeneration.current;
    const currentGeneration = () => !cancelled && !signoutFence.latched && generation === readGeneration.current;
    if (isDetail) {
      const request = { kind: "detail" as const, executionId: executionId ?? "" };
      const apply = (read: ExecutionRead | null) => {
        if (currentGeneration()) {
          // A NEW read generation starts from loading on both reads: a
          // stale verification from a previous attempt never renders
          // beside the new record while the new verification is pending.
          // Once both effects' promises race, whichever settles first can
          // still commit — settlement order must not decide what renders.
          setLive((previous) => isDetailState(previous) && previous.request.executionId === (executionId ?? "")
            ? { ...previous, read, verification: read === null ? null : previous.verification }
            : { request, read, verification: null });
        }
      };
      apply(null);
      readExecutions.readExecution(executionId ?? "").then((read) => {
        apply(read);
      }).catch(() => {
        apply({ status: "unavailable", message: "The execution read failed." });
      });
      readExecutions.readVerification(executionId ?? "").then((verification) => {
        if (currentGeneration()) {
          setLive((previous) => isDetailState(previous) && previous.request.executionId === (executionId ?? "") ? { ...previous, verification } : previous);
        }
      }).catch(() => {
        // A rejected verification read is an honest unavailable line, never
        // an eternal "loading" line.
        if (currentGeneration()) {
          setLive((previous) => isDetailState(previous) && previous.request.executionId === (executionId ?? "")
            ? { ...previous, verification: { status: "unavailable", message: "The verification read failed." } }
            : previous);
        }
      });
    } else {
      const request = { kind: "list" as const, ...(appliedFilter !== undefined ? { workflowId: appliedFilter } : {}) };
      listEpoch.current += 1;
      const epoch = listEpoch.current;
      const apply = (read: ExecutionListRead | null) => {
        if (currentGeneration()) {
          setLive({ request, epoch, read, rows: read?.rows ?? [], nextCursor: read?.nextCursor, hasMore: read?.hasMore === true, loadingMore: false });
        }
      };
      apply(null);
      readExecutions.readList(appliedFilter !== undefined ? { workflowId: appliedFilter } : undefined).then((read) => {
        apply(read);
      }).catch(() => {
        apply({ status: "unavailable", message: "The execution-history read failed." });
      });
    }
    return () => {
      cancelled = true;
    };
  }, [readExecutions, isDetail, executionId, appliedFilter, retryNonce]);
  // NOTE: on the detail route the only appliedFilter change is the rare
  // URL-edit sync above; the re-run re-issues an identical read pair for
  // the unchanged id. Harmless by construction — the identity guards above
  // keep the stale read from committing — so the rare-path fetch churn is
  // accepted rather than adding an effect-shaping special case.

  useEffect(() => {
    // Auth-lifecycle observation is NOT gated on the reader: while a host
    // withholds readExecutions, a cross-tab signout still latches the
    // module fence, and the component must keep its signoutDenied mirror
    // current so a later-restored reader renders fresh results instead of
    // a stale denied overlay. The READ effect below stays fully gated.
    return subscribeAuthLifecycleNotifications((notification) => {
      // The module-level subscription maintains the cross-mount fence;
      // this component handler mirrors the notification into its own
      // render state only.
      if (notification?.action === "signout-started") {
        setSignoutDenied(true);
        // Store a data-free forbidden outcome for the current request: the
        // screen shows the honest denied state instead of a stuck Loading,
        // and the latch still voids any in-flight read (AC-6). Bumping the
        // list epoch additionally voids any continuation in flight — its
        // guard `previous.epoch === epoch` can never match again, so rows
        // from a read the signout latched cannot re-append on top of the
        // cleared state.
        const denied = { status: "forbidden" as const, message: "Authentication is required for execution reads." };
        setLive(isDetail
          ? { request: { kind: "detail", executionId: executionId ?? "" }, read: denied, verification: null }
          : { request: { kind: "list", ...(appliedFilter !== undefined ? { workflowId: appliedFilter } : {}) }, epoch: ++listEpoch.current, read: denied, rows: [], hasMore: false, loadingMore: false });
        return;
      }
      // A malformed cross-tab payload (undefined) is not a revalidate.
      if (notification === undefined) return;
      // A well-formed revalidate may carry a principal change: clear the
      // current request's data synchronously and refetch under the current
      // credentials; retained data is replaced, never kept. The revalidate
      // also voids reads in flight from before it (the read-generation
      // bump blocks their writes even within the window before the effect
      // cleanup runs); the fence unlatches in the module-level handler.
      setSignoutDenied(false);
      readGeneration.current += 1;
      if (isDetail) {
        setLive({ request: { kind: "detail", executionId: executionId ?? "" }, read: null, verification: null });
      } else {
        listEpoch.current += 1;
        setLive({ request: { kind: "list", ...(appliedFilter !== undefined ? { workflowId: appliedFilter } : {}) }, epoch: listEpoch.current, read: null, rows: [], hasMore: false, loadingMore: false });
      }
      setRetryNonce((nonce) => nonce + 1);
    });
  }, [readExecutions, isDetail, executionId, appliedFilter]);

  if (!readExecutions) {
    return <NotLiveReadyScreen route={route} />;
  }

  // An outcome is only usable for the request that produced it: during the
  // render between a route/fitler change and its effect, the previous
  // request's outcome renders as loading — never as plausible data for the
  // new request.
  const sameRequest = live !== null
    && (isDetail
      ? live.request.kind === "detail" && live.request.executionId === (executionId ?? "")
      : live.request.kind === "list" && live.request.workflowId === appliedFilter);
  const current = sameRequest ? live : null;
  const currentList = isListState(current) ? current : null;
  const currentDetail = isDetailState(current) ? current : null;
  // Session-scoped denial: under the signout latch the denied state covers
  // every request shape (no reads issue until a revalidate unlatches), and
  // the forbidden panel suppresses children by construction (AC-6).
  const state = signoutDenied
    ? { status: "forbidden" as const, message: "Authentication is required for execution reads." }
    : readState(currentList?.read ?? currentDetail?.read ?? null);
  const onRetry = !signoutDenied && state.status === "unavailable" ? () => setRetryNonce((nonce) => nonce + 1) : undefined;

  const loadMore = async () => {
    if (!readExecutions || currentList === null) return;
    const cursor = currentList.nextCursor;
    if (!cursor || currentList.loadingMore) return;
    // The continuation belongs to this list generation: a revalidate refetch,
    // route change or filter change replaces the page (a new epoch), and a
    // continuation resolving against the old generation must never write.
    const epoch = currentList.epoch;
    setLive((previous) => isListState(previous) && previous.epoch === epoch ? { ...previous, loadingMore: true, continuationMessage: undefined } : previous);
    try {
      const page = await readExecutions.readList({
        ...(currentList.request.workflowId !== undefined ? { workflowId: currentList.request.workflowId } : {}),
        cursor,
      });
      if (page.status === "forbidden") {
        // A forbidden continuation means the server no longer authorizes the
        // list capability: the previously loaded rows are no longer
        // authorized data and are cleared (AC-6), matching the first-page
        // forbidden treatment.
        setLive((previous) => isListState(previous) && previous.epoch === epoch
          ? { ...previous, read: page, rows: [], nextCursor: undefined, hasMore: false, loadingMore: false, continuationMessage: undefined }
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
      setLive((previous) => {
        if (!isListState(previous) || previous.epoch !== epoch) return previous;
        // Sticky qualification: a partial page appended to the loaded set
        // makes part of the loaded history an incomplete read — the read
        // status carries the partial qualification with it, and a later
        // complete page cannot erase what still applies to the earlier
        // rows. The read's provenance stays the FIRST page's (it is the
        // address of the loaded set's head).
        const stickyStatus = previous.read?.status === "partial" || page.status === "partial"
          ? "partial"
          : previous.read?.status === "stale" || page.status === "stale"
            ? "stale"
            : (previous.read?.status ?? page.status);
        return {
          ...previous,
          read: previous.read === null
            ? previous.read
            : {
                ...previous.read,
                status: stickyStatus,
                // The most recent qualification message that a qualifying
                // page actually CARRIES wins: a message-less stale/partial
                // continuation must not clobber the earlier partial's
                // explanation (the read stays labeled with WHY, not just
                // that it is partial).
                ...((page.status === "partial" || page.status === "stale") && page.message !== undefined ? { message: page.message } : {}),
              },
          // Continuation rows append, merged by execution id: the
          // contract's page drift may re-serve a row across pages, and a
          // duplicate id must not double-count or duplicate a React key.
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
        };
      });
    } catch {
      setLive((previous) => isListState(previous) && previous.epoch === epoch
        ? { ...previous, loadingMore: false, continuationMessage: "The continuation read failed." }
        : previous);
    }
  };

  return (
    <section className="kn-console-screen kn-executions-live" data-live="true" data-screen={route.screenId}>
      <h1>{screenHeadings[route.screenId] ?? route.screenId}</h1>
      {isDetail && executionId && (
        <p>
          <a href={formatConsoleRoute("workflows.executions", {}, appliedFilter !== undefined ? { workflowId: appliedFilter } : {})} onClick={linkClickHandler(navigate)}>
            Back to execution history
          </a>
        </p>
      )}
      {!isDetail && (
        // The filter stays reachable in EVERY read state — an empty or
        // rejected result (e.g. an invalid filter rejected with 400) must
        // leave the user able to correct or clear the scope; hiding the
        // form would strand them on Retry with the same bad filter.
        <>
          <form
            className="kn-executions-filter"
            onSubmit={(event) => {
              event.preventDefault();
              // SI-10 at the browser seam: applying an empty/whitespace
              // filter means unfiltered — an empty string is never sent.
              const next = filterDraft.trim();
              const scoped = next.length > 0 ? next : undefined;
              setAppliedFilter(scoped);
              // The filter rides the address (Back and reload keep the
              // scope); the URL sync above keeps state and address
              // consistent when navigation is a no-op or a full reload.
              navigate(formatConsoleRoute("workflows.executions", {}, scoped !== undefined ? { workflowId: scoped } : {}));
            }}
          >
            <label>
              Filter by exact workflow catalog id
              <input type="search" value={filterDraft} onChange={(event) => setFilterDraft(event.target.value)} disabled={signoutDenied} />
            </label>
            <button type="submit" disabled={signoutDenied}>Apply filter</button>
            {appliedFilter !== undefined && (
              <button
                type="button"
                disabled={signoutDenied}
                onClick={() => {
                  setFilterDraft("");
                  setAppliedFilter(undefined);
                  navigate(formatConsoleRoute("workflows.executions"));
                }}
              >
                Clear filter
              </button>
            )}
          </form>
          {appliedFilter !== undefined && <p>Scoped to workflow id {appliedFilter} (exact recorded id; no broadening).</p>}
        </>
      )}
      <ReadStatePanel state={state} label="Execution" onRetry={onRetry}>
        {isDetail ? (
          currentDetail && currentDetail.read && (currentDetail.read.status === "ready" || currentDetail.read.status === "partial" || currentDetail.read.status === "stale") ? (
            <ExecutionDetailView record={currentDetail.read.record!} verification={currentDetail.verification} verificationHref={verificationRoute(currentDetail.read.record!.id, appliedFilter)} onNavigate={navigate} />
          ) : null
        ) : (
          currentList && currentList.read && (currentList.read.status === "ready" || currentList.read.status === "partial" || currentList.read.status === "stale" || currentList.read.status === "empty") ? (
            <>
              <p>Loaded executions: {currentList.rows.length}</p>
              {currentList.hasMore
                ? <p className="kn-exec-loaded-note">More executions may exist — this page is not a total; no count is fabricated.</p>
                : <p className="kn-exec-loaded-note">This is the loaded page of authorized rows, not a total; no paging total exists.</p>}
              {currentList.rows.length > 0 ? (
                <div className="kn-exec-table-scroll">
                  <table>
                    <thead>
                      <tr><th>Execution</th><th>Workflow snapshot</th><th>Target</th><th>Recorded phase</th><th>Parent case</th><th>Timestamps</th><th>Actions</th></tr>
                    </thead>
                    <tbody>
                      {currentList.rows.map((row) => (
                        <tr key={row.id}>
                          <th scope="row">{row.id}<small>{row.namespace}</small></th>
                          <td>{row.workflow.workflowName}<small>{row.workflow.workflowId} · {row.workflow.actionType} · v{row.workflow.version}</small></td>
                          <td>{row.target.resource}<small><ClusterValue clusterId={row.target.clusterId} /></small></td>
                          <td><span className="kn-exec-phase"><PhaseValue phase={row.phase} /></span></td>
                          <td>{row.correlationId ?? "Not recorded"}</td>
                          <td>
                            {row.startedAt ? `Started ${row.startedAt}` : "Not started"}
                            {row.completedAt ? <small>Completed {row.completedAt}</small> : null}
                          </td>
                          <td>
                            <div className="kn-exec-actions">
                              <button type="button" onClick={() => navigate(detailRoute(row.id, appliedFilter))}>Open execution {row.id}</button>
                            </div>
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              ) : (
                <p>No executions are recorded in the loaded page.</p>
              )}
              {currentList.continuationMessage && <p role="status" className="kn-exec-continuation-note">{currentList.continuationMessage}</p>}
              {currentList.hasMore && currentList.nextCursor && (
                <button type="button" onClick={() => void loadMore()} disabled={currentList.loadingMore}>
                  {currentList.loadingMore ? "Loading more…" : "Load more executions"}
                </button>
              )}
            </>
          ) : null
        )}
      </ReadStatePanel>
    </section>
  );
}

function Field({ label, value }: { label: string; value?: string }) {
  return <p>{label}: {value || "Not recorded"}</p>;
}

export interface VerificationPageProps {
  route: ConsoleRoute;
  /** Host SPA navigation (useConsoleRoute.navigate). */
  navigate: (path: string) => void;
  /** Host-supplied live reads; absent means the honest not-live-ready state. */
  readExecutions?: ExecutionsReadService;
}

/**
 * The #322 execution-keyed verification screen at
 * /executions/:executionId/verification. It renders the SEPARATELY QUALIFIED
 * verification/outcome read only (the served projection of the recorded
 * chain execution → RemediationRequest → EffectivenessAssessment, kubernaut
 * #2766): lifecycle/application/assessment/effectiveness/signal/recovery
 * states never merge into one status and never aggregate into a total, the
 * browser computes no score and substitutes no confidence, nil-DS absence
 * surfaces through missing_fields, and an unresolvable chain fails closed
 * as missing — never another execution's verification data (AC-6). The
 * same cross-mount signout fence and revalidate semantics as the sibling
 * executions screens apply; without a host read the honest
 * NotLiveReadyScreen renders.
 */
/** The verification screen's live request shape; read === null means the
 * request's outcome has not settled yet (honest loading). */
type VerificationRequestState = { request: { kind: "verification"; executionId: string }; read: ExecutionVerificationRead | null } | null;

export function VerificationPage({ route, navigate, readExecutions }: VerificationPageProps) {
  const executionId = route.params.executionId;
  const workflowId = (route.query.workflowId ?? "").trim() || undefined;
  // The outcome is bound to the request identity that produced it (the
  // ExecutionsPage discipline): during the render between a route change and
  // its effect, the previous request's outcome renders as loading — never as
  // plausible verification data for the new execution.
  const [live, setLive] = useState<VerificationRequestState>(null);
  const [signoutDenied, setSignoutDenied] = useState(signoutFence.latched);
  // Explicit retry for the unavailable state: a nonce refetch, never an
  // automatic replay.
  const [retryNonce, setRetryNonce] = useState(0);
  const readGeneration = useRef(0);

  useEffect(() => {
    if (!readExecutions) return;
    // While the cross-tab signout fence is latched, NO read issues and no
    // in-flight outcome commits (the screen-family fence, shared with
    // ExecutionsPage).
    if (signoutFence.latched) return;
    let cancelled = false;
    // Read generation: bumped by the revalidate handler, so a read in flight
    // from before a revalidate can never write back into the cleared state
    // even in the window before this effect's cleanup cancels it.
    const generation = readGeneration.current;
    const currentGeneration = () => !cancelled && !signoutFence.latched && generation === readGeneration.current;
    const request = { kind: "verification" as const, executionId: executionId ?? "" };
    const apply = (read: ExecutionVerificationRead | null) => {
      if (currentGeneration()) {
        // A NEW request identity starts from loading; an unchanged request
        // (the retry nonce) keeps its current outcome until the fresh read
        // settles — never a stale verification under a new id.
        setLive((previous) =>
          previous !== null && previous.request.executionId === request.executionId && read === null
            ? previous
            : previous !== null && previous.request.executionId === request.executionId
              ? { ...previous, read }
              : { request, read });
      }
    };
    apply(null);
    readExecutions.readVerification(executionId ?? "").then((read) => {
      apply(read);
    }).catch(() => {
      apply({ status: "unavailable", message: "The verification read failed." });
    });
    return () => {
      cancelled = true;
    };
  }, [readExecutions, executionId, retryNonce]);

  useEffect(() => {
    // Auth-lifecycle observation mirrors ExecutionsPage: the READ effect
    // stays gated on the reader, but the signout latch and the revalidate
    // refetch apply with or without one.
    return subscribeAuthLifecycleNotifications((notification) => {
      if (notification?.action === "signout-started") {
        setSignoutDenied(true);
        // A data-free denied outcome replaces the current request's data:
        // prior-session verification never renders under the latch (AC-6).
        const denied: ExecutionVerificationRead = { status: "forbidden", message: "Authentication is required for execution reads." };
        setLive((previous) => ({
          request: previous?.request ?? { kind: "verification" as const, executionId: executionId ?? "" },
          read: denied,
        }));
        return;
      }
      if (notification === undefined) return;
      setSignoutDenied(false);
      readGeneration.current += 1;
      setLive((previous) => (previous === null ? previous : { ...previous, read: null }));
      setRetryNonce((nonce) => nonce + 1);
    });
  }, [readExecutions, executionId]);

  if (!readExecutions) {
    return <NotLiveReadyScreen route={route} />;
  }

  // An outcome is only usable for the request that produced it.
  const sameRequest = live !== null && live.request.executionId === (executionId ?? "");
  const current = sameRequest ? live.read : null;
  const state = signoutDenied
    ? { status: "forbidden" as const, message: "Authentication is required for execution reads." }
    : readState(current);
  const onRetry = !signoutDenied && state.status === "unavailable" ? () => setRetryNonce((nonce) => nonce + 1) : undefined;
  // The #112 ruling sends dot-segment reference VALUES to the screen (they
  // fail closed at the record level); the route FORMATTER rejects them
  // (routes.ts throws on "." / ".."). The screen must never throw on a
  // malformed reference — the adapter already fails it closed as missing,
  // and the Back link is omitted when the same validity gate rejects it
  // (the formatter's other throw sites — absence, empty — cannot occur for
  // a parsed route parameter, which is always a non-empty string).
  const backHref = executionId !== undefined && validExecutionReference(executionId) ? detailRoute(executionId, workflowId) : undefined;

  return (
    <section className="kn-console-screen kn-executions-live" data-live="true" data-screen={route.screenId}>
      <h1>{screenHeadings[route.screenId] ?? route.screenId}</h1>
      {backHref !== undefined && (
        <p>
          <a href={backHref} onClick={linkClickHandler(navigate)}>Back to execution</a>
        </p>
      )}
      <p>Execution ID: {executionId}</p>
      <ReadStatePanel state={state} label="Verification read" onRetry={onRetry}>
        {current && (current.status === "ready" || current.status === "partial" || current.status === "stale") ? (
          <>
            {(current.status === "partial" || current.status === "stale") && (
              // The verification read carries its own qualification: a
              // DS-degraded (partial) or stale verification still serves the
              // K8s-recorded states, qualified here — never coerced to
              // ready, never merged into the execution record's status.
              <p role="note">Verification read state: {current.status}{current.message ? ` — ${current.message}` : ""}; the supplied verification data is served as recorded.</p>
            )}
            {/* The panel renders the read's own provenance line (Source ·
             * Observed) for every data-bearing state. */}
            <VerificationView verification={current} />
          </>
        ) : null}
      </ReadStatePanel>
      {current && current.status === "missing" && !signoutDenied ? (
        // The recorded verification chain did not resolve for this
        // execution: the honest withheld line, never another record's
        // verification data (AC-6). Rendered beside the panel's missing
        // alert — the panel withholds children for data-free states by
        // design.
        <p role="note">No verification record resolves for this execution; no verification data is shown.</p>
      ) : null}
    </section>
  );
}

/** A component score renders its recorded value only; unassessed or
 * unrepresentable scores stay explicitly absent, never coerced. */
function ComponentScoreView({ label, score }: { label: string; score: { assessed: boolean; score?: number } }) {
  if (score.score !== undefined) {
    // The "(not assessed)" arm is unreachable from the live adapter (a
    // score paired with assessed:false fails the whole read closed); it is
    // kept as presentation hardening for any future service-shaped input.
    return <p>{label}: {score.score} {score.assessed ? "(assessed)" : "(not assessed)"}</p>;
  }
  return <p>{label}: {score.assessed ? "Assessed; recorded value outside the published 0-1 range" : "Not assessed"}</p>;
}

function VerificationView({ verification }: { verification: ExecutionVerificationRead }) {
  const record = verification.verification;
  if (!record) return null;
  const missing = new Set(verification.missingFields ?? []);
  return (
    <div className="kn-exec-verification">
      <p className="kn-exec-verification-note">Verification and outcome States are separately qualified and independently sourced; they are never merged into one status or aggregated into a total.</p>
      <section className="kn-exec-scope"><h3>Verification lifecycle</h3>
        <Field label="EA phase" value={record.lifecycle.phase} />
        {record.lifecycle.assessmentReason && <Field label="Assessment reason" value={record.lifecycle.assessmentReason} />}
        {record.lifecycle.completedAt && <Field label="Completed" value={record.lifecycle.completedAt} />}
        {record.lifecycle.validityDeadline && <Field label="Validity deadline" value={record.lifecycle.validityDeadline} />}
      </section>
      <section className="kn-exec-scope"><h3>Application</h3>
        <Field label="RR overall phase" value={record.application.overallPhase} />
        <Field label="Recorded outcome" value={record.application.outcome} />
      </section>
      <section className="kn-exec-scope"><h3>Assessment</h3>
        {record.assessment.assessmentReason && <Field label="Assessment reason" value={record.assessment.assessmentReason} />}
        <ComponentScoreView label="Health component" score={record.assessment.components.health} />
        <ComponentScoreView label="Alert component" score={record.assessment.components.alert} />
        <ComponentScoreView label="Metrics component" score={record.assessment.components.metrics} />
        <p>Spec hash: {record.assessment.components.hash.computed
          ? `computed (${record.assessment.components.hash.postRemediationSpecHash ?? "pre-hash not recorded"} → ${record.assessment.components.hash.currentSpecHash ?? "current hash not recorded"})`
          : "not computed"}</p>
      </section>
      <section className="kn-exec-scope"><h3>Effectiveness</h3>
        {record.effectiveness ? (
          <>
            <p>DS effectiveness score: {record.effectiveness.score === null ? "no component scores recorded" : record.effectiveness.score}</p>
            {record.effectiveness.assessmentStatus && <Field label="Assessment status" value={record.effectiveness.assessmentStatus} />}
            {record.effectiveness.computedAt && <Field label="Computed" value={record.effectiveness.computedAt} />}
          </>
        ) : missing.has("effectiveness") ? (
          <p>Effectiveness: explicitly missing in this deployment (nil DataStorage seam) — recorded in missing_fields, never inferred.</p>
        ) : (
          <p>Effectiveness: not supplied by this read.</p>
        )}
      </section>
      <section className="kn-exec-scope"><h3>Signal and recovery</h3>
        <ComponentScoreView label="Signal (alert resolution)" score={record.signal} />
        <ComponentScoreView label="Recovery (health)" score={record.recovery} />
      </section>
      {(record.signalTarget || record.remediationTarget) && (
        <section className="kn-exec-scope"><h3>Sanitized targets</h3>
          {record.signalTarget && <Field label="Signal target" value={[record.signalTarget.kind, record.signalTarget.name].filter(Boolean).join("/") || "Not recorded"} />}
          {record.signalTarget?.namespace && <Field label="Signal target namespace" value={record.signalTarget.namespace} />}
          {record.remediationTarget && <Field label="Remediation target" value={[record.remediationTarget.kind, record.remediationTarget.name].filter(Boolean).join("/") || "Not recorded"} />}
          {record.remediationTarget?.namespace && <Field label="Remediation target namespace" value={record.remediationTarget.namespace} />}
        </section>
      )}
      {verification.missingFields && verification.missingFields.length > 0 && (
        <p className="kn-exec-missing-fields">Missing fields: {verification.missingFields.join(", ")}</p>
      )}
    </div>
  );
}

function ExecutionDetailView({ record, verification, verificationHref, onNavigate }: { record: NonNullable<ExecutionRead["record"]>; verification: ExecutionVerificationRead | null; verificationHref: string; onNavigate: (path: string) => void }) {
  return (
    <div className="kn-exec-detail">
      <p>Execution ID: {record.id}</p>
      <section className="kn-exec-scope"><h2>Workflow snapshot</h2>
        <Field label="Workflow id" value={record.workflow.workflowId} />
        <Field label="Recorded workflow name" value={record.workflow.workflowName} />
        <Field label="Action type" value={record.workflow.actionType} />
        <Field label="Version" value={record.workflow.version} />
      </section>
      <section className="kn-exec-scope"><h2>Target and lifecycle</h2>
        <Field label="Namespace" value={record.namespace.trim() === "" ? "Empty (recorded)" : record.namespace} />
        <p>Target: {record.target.resource} · <ClusterValue clusterId={record.target.clusterId} /></p>
        <p>Recorded phase: <PhaseValue phase={record.phase} /></p>
        {record.correlationId && <Field label="Parent case (correlation)" value={record.correlationId} />}
        {record.createdAt && <Field label="Created" value={record.createdAt} />}
        {record.startedAt && <Field label="Started" value={record.startedAt} />}
        {record.completedAt && <Field label="Completed" value={record.completedAt} />}
        {record.duration && <Field label="Recorded duration" value={record.duration} />}
      </section>
      {record.failure ? (
        <section className="kn-exec-scope"><h2>Structured failure</h2>
          <Field label="Classification" value={record.failure.reason} />
          {record.failure.failedTask && <Field label="Failed task" value={record.failure.failedTask} />}
          {record.failure.failedStep && <Field label="Failed step" value={record.failure.failedStep} />}
          <p>{record.failure.wasExecutionFailure ? "The workflow ran and failed." : "Pre-execution failure (the workflow did not run)."}</p>
        </section>
      ) : (
        <p className="kn-exec-scope">Structured failure: not recorded.</p>
      )}
      <section className="kn-exec-scope" aria-label="Verification and outcome">
        <h2>Verification &amp; outcome</h2>
        {/* #322: the execution detail links to the execution-keyed
         * verification screen (its own production route), in addition to the
         * inline projection below — the two always carry the same recorded
         * states, never merged into one status. */}
        <p><a href={verificationHref} onClick={linkClickHandler(onNavigate)}>Open the verification screen for this execution</a></p>
        {verification === null ? (
          <p role="note">Verification read: loading.</p>
        ) : verification.status === "ready" || verification.status === "partial" || verification.status === "stale" ? (
          <>
            {(verification.status === "partial" || verification.status === "stale") && (
              // The verification read carries its own qualification: a
              // DS-degraded (partial) or stale verification still serves
              // the K8s-recorded states — its state and message surface
              // here, never merged into the execution record's status.
              <p role="note">Verification read state: {verification.status}{verification.message ? ` — ${verification.message}` : ""}; the supplied verification data is served as recorded.</p>
            )}
            <VerificationView verification={verification} />
          </>
        ) : verification.status === "missing" ? (
          // The verification chain did not resolve for this execution: the
          // honest line, never another record's verification data (AC-6).
          <p role="note">No verification record resolves for this execution; no verification data is shown.</p>
        ) : (
          <p role="note">Verification read: {verification.status}{verification.message ? ` — ${verification.message}` : ""}; no verification data is shown.</p>
        )}
      </section>
    </div>
  );
}
