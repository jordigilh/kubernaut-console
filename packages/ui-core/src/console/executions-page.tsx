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
// Without a host-supplied read the honest per-dimension not-live-ready
// notes render on the list screen (each dimension names its own gap); the
// live detail and verification routes render the honest NotLiveReadyScreen
// (no fixture fallback on the live path; the FixtureWorkflows preview
// remains the fixture-console demo's own surface).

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
import { CORRELATION_ID_PATTERN, NAMESPACE_PATTERN, NAMESPACE_MAX_LENGTH, CORRELATION_ID_MAX_LENGTH, CLUSTER_ID_MAX_LENGTH } from "./execution-history-read";
import type {
  ExecutionHistoryComponentScore,
  ExecutionHistoryDetailRead,
  ExecutionHistoryHash,
  ExecutionHistoryListRead,
  ExecutionHistoryReadService,
  ExecutionHistoryRow,
  ExecutionHistoryVerification,
  ExecutionHistoryWindow,
  ExecutionHistoryWorkflowRef,
} from "./execution-history-read";
import type { ReadStatus } from "./foundation";

export type { ExecutionsReadService } from "./executions-read";
export type { ExecutionHistoryReadService } from "./execution-history-read";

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
  /** #381 host-supplied audit-reconstructed history reads; absent means the
   * history section renders its own honest not-live-ready note (the live
   * block above still renders normally — the two dimensions gate
   * independently). */
  readHistory?: ExecutionHistoryReadService;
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

/** Both list filters ride the address (workflowId for the live dimension,
 * historyCorrelationId for the history dimension); every drill-in and
 * return link carries BOTH so Back restores the exact list scope. */
function listQuery(workflowId?: string, historyCorrelationId?: string): Record<string, string> {
  const query: Record<string, string> = {};
  if (workflowId !== undefined) query.workflowId = workflowId;
  if (historyCorrelationId !== undefined) query.historyCorrelationId = historyCorrelationId;
  return query;
}

function detailRoute(executionId: string, query: Record<string, string>): string {
  return formatConsoleRoute("executions.detail", { executionId }, query);
}

function verificationRoute(executionId: string, query: Record<string, string>): string {
  return formatConsoleRoute("outcomes.verification", { executionId }, query);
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

/**
 * A same-screen query update (filter apply/clear) must not strand the
 * operator at the top of the page: navigate() scrolls the document to
 * the top synchronously (use-console-route), so bring the CHANGED
 * section back into view right after — the operator sees the filtered
 * result, not the other dimension. Browser Back/Forward semantics are
 * unaffected (the pushed history entry still carries the query).
 */
function scrollSectionIntoView(headingId: string) {
  document.getElementById(headingId)?.scrollIntoView();
}

function ClusterValue({ clusterId }: { clusterId?: string }) {
  // An EMPTY recorded cluster id means the local hub cluster (contract text).
  return <>{clusterId === undefined ? "Not recorded" : clusterId.trim() === "" ? "Local hub cluster" : clusterId}</>;
}

export function ExecutionsPage({ route, navigate, readExecutions, readHistory }: ExecutionsPageProps) {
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

  if (!readExecutions && isDetail) {
    return <NotLiveReadyScreen route={route} />;
  }
  // On the list route the two dimensions gate independently: a host may
  // supply only one of the two readers. The live block names its own
  // not-live-ready gap (exactly like the history section below) instead
  // of blanking the whole screen.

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
          // Continuation rows append, merged by the qualified identity
          // (the JSON tuple of id, correlation, cluster and namespace —
          // see qualifiedIdentityKey): the contract's page drift
          // may re-serve a row across pages (a duplicate must not
          // double-count or duplicate a React key), while cross-namespace
          // namesakes — distinct records sharing an execution name — both
          // survive, exactly like the reconstructed sibling's merge.
          rows: (() => {
            const keyOf = (row: ExecutionRow) => qualifiedIdentityKey(row.id, row.correlationId, row.target.clusterId, row.namespace);
            const seen = new Set(previous.rows.map(keyOf));
            const merged = [...previous.rows];
            for (const row of page.rows ?? []) {
              const key = keyOf(row);
              if (seen.has(key)) continue;
              seen.add(key);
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
          <a href={formatConsoleRoute("workflows.executions", {}, listQuery(appliedFilter, (route.query.historyCorrelationId ?? "").trim() || undefined))} onClick={linkClickHandler(navigate)}>
            Back to executions
          </a>
        </p>
      )}
      {/* #381: on the list screen the live read becomes its own explicitly
       * qualified dimension ("Live executions") with the audit-reconstructed
       * history section below it — the two are separate reads with separate
       * state machines, and their rows are never merged. */}
      {!isDetail ? (
        <>
          <section className="kn-executions-live-block" aria-labelledby="kn-live-executions-h">
            <h2 id="kn-live-executions-h">Live executions</h2>
            {!readExecutions ? (
              // Independent gate (the history section's discipline): the
              // live dimension names its own gap, never a fabricated read.
              <p role="note">Live executions: not live-ready in this deployment.</p>
            ) : (
            <>
            {/* The filter stays reachable in EVERY read state — an empty or
             * rejected result (e.g. an invalid filter rejected with 400) must
             * leave the user able to correct or clear the scope; hiding the
             * form would strand them on Retry with the same bad filter. */}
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
                // Preserve the OTHER dimension's filter on the address;
                // only this form's key changes.
                navigate(formatConsoleRoute("workflows.executions", {}, listQuery(scoped, (route.query.historyCorrelationId ?? "").trim() || undefined)));
                scrollSectionIntoView("kn-live-executions-h");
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
                    navigate(formatConsoleRoute("workflows.executions", {}, listQuery(undefined, (route.query.historyCorrelationId ?? "").trim() || undefined)));
                    scrollSectionIntoView("kn-live-executions-h");
                  }}
                >
                  Clear filter
                </button>
              )}
            </form>
            {appliedFilter !== undefined && <p>Scoped to workflow id {appliedFilter} (exact recorded id; no broadening).</p>}
            <ReadStatePanel state={state} label="Execution" onRetry={onRetry}>
              {currentList && currentList.read && (currentList.read.status === "ready" || currentList.read.status === "partial" || currentList.read.status === "stale" || currentList.read.status === "empty") ? (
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
                            <tr key={qualifiedIdentityKey(row.id, row.correlationId, row.target.clusterId, row.namespace)}>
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
                                  <button type="button" onClick={() => navigate(detailRoute(row.id, listQuery(appliedFilter, (route.query.historyCorrelationId ?? "").trim() || undefined)))}>Name lookup for live execution {row.id} (may not open the selected instance)</button>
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
              ) : null}
            </ReadStatePanel>
            </>
            )}
          </section>
          <hr className="kn-history-divider" />
          <ExecutionHistorySection route={route} navigate={navigate} readHistory={readHistory} />
        </>
      ) : (
        <ReadStatePanel state={state} label="Execution" onRetry={onRetry}>
          {currentDetail && currentDetail.read && (currentDetail.read.status === "ready" || currentDetail.read.status === "partial" || currentDetail.read.status === "stale") ? (
            <ExecutionDetailView record={currentDetail.read.record!} verification={currentDetail.verification} verificationHref={verificationRoute(currentDetail.read.record!.id, listQuery(appliedFilter, (route.query.historyCorrelationId ?? "").trim() || undefined))} onNavigate={navigate} />
          ) : null}
        </ReadStatePanel>
      )}
    </section>
  );
}

function Field({ label, value }: { label: string; value?: string }) {
  return <p>{label}: {value || "Not recorded"}</p>;
}

// ---------------------------------------------------------------------------
// #381: the audit-reconstructed execution-history dimension (kubernaut#2833
// delivered at pin 008641737, now at pin 44c62c813). A deliberately separate
// state machine from the live reads above: its own request identity,
// epoch/generation, retry nonce and
// not-live-ready gate, while sharing the module-wide signout fence so a
// cross-tab signout latches BOTH dimensions and a revalidate refetches both.
// The history envelope carries no freshness block and observed_at IS the
// time of reconstruction, so the section renders its own provenance line and
// never passes provenance into ReadStatePanel (whose "Observed:" label would
// contradict the reconstruction-time qualifier on the same screen).
// ---------------------------------------------------------------------------

/** The history list request carries the correlation filter that scoped it. */
interface HistoryListState {
  request: { kind: "history"; correlationId?: string };
  /** Generation of the read effect that produced this state. */
  epoch: number;
  read: ExecutionHistoryListRead | null;
  rows: readonly ExecutionHistoryRow[];
  nextCursor?: string;
  hasMore: boolean;
  loadingMore: boolean;
  /** Honest message for a failed continuation; cleared on the next attempt. */
  continuationMessage?: string;
  /**
   * Sticky AU-11 qualifications of the loaded set: OR-accumulated across
   * every accepted page, because the Console keeps the earlier rows when a
   * later page's scan no longer reports a limit — "the Console must retain
   * the qualifications of the rows it keeps". Reset by every apply-style
   * row replacement (fresh read effect), so a new search never inherits
   * the previous scope's flags.
   */
  eventsTruncated: boolean;
  identityLoss: boolean;
}

/**
 * Qualified row identity: the execution name plus correlation, cluster and
 * namespace qualifiers, encoded as a JSON tuple with `null` for absent
 * values. A delimiter-joined string would collide across qualifier pairs
 * (clusterId "fleet|a" + namespace "ns" vs "fleet" + "a|ns"), and the same
 * encoder feeds both lists' React keys AND the Load-more merges; the tuple
 * keeps such pairs distinct, still deduplicates an identical tuple, and
 * preserves the distinction between an ABSENT qualifier (null) and a
 * RECORDED-EMPTY one ("") — a row with no recorded cluster id and a row
 * whose recorded cluster id is the local hub ("") are different records.
 */
function qualifiedIdentityKey(id: string, correlationId: string | undefined, clusterId: string | undefined, namespace: string | undefined): string {
  return JSON.stringify([id, correlationId ?? null, clusterId ?? null, namespace ?? null]);
}

/**
 * Qualified detail link for one reconstructed row: every scope value the row
 * actually carries rides the address (correlationId/clusterId/namespace), so
 * the bounded DS scan resolves exactly the listed row — never a cross-
 * namespace namesake via the newest-wins rule. The applied list filters
 * (both dimensions) ride along so Back returns to the same scope. Three
 * mutually exclusive outcomes:
 * - exact: a row whose address is FULLY qualified AND valid against the
 *   detail API's parameter constraints (correlationId a DNS-1123 subdomain
 *   ≤253; clusterId ≤253; namespace a DNS-1123 label ≤63) renders the
 *   exact-row "Open reconstruction" link;
 * - reason: a row carrying an INVALID supplied field renders NO link at
 *   all — the detail API would refuse the request with a deterministic
 *   400, so offering it as a "lookup" would mislabel a refused read. An
 *   invalid field includes a SUPPLIED-EMPTY one: a recorded "" cannot
 *   satisfy the detail API's minLength/pattern constraints, and dropping
 *   it would silently broaden the request — the invalid value is never
 *   dropped or altered to make the request succeed; only the explanation
 *   renders.
 * - unqualified (no invalid fields, some omitted): the labeled name
 *   lookup that may resolve a different reconstruction (the contract's
 *   newest-wins rule).
 * The ONE special case is a recorded LOCAL-HUB row (clusterId === ""):
 * the hub qualifier is real but inexpressible on the detail API
 * (clusterId minLength 1) and the route formatter drops empty query
 * values, so offering a link would silently broaden the scan to every
 * cluster — `disabled` marks that row and NO link renders, only the
 * explanation. A local-hub row that ALSO carries an invalid correlation
 * or namespace renders BOTH notes — the hub cause and the invalid field
 * are each named (no masking).
 */
const DETAIL_CORRELATION_PATTERN = CORRELATION_ID_PATTERN;
const DETAIL_NAMESPACE_PATTERN = NAMESPACE_PATTERN;

/** True when the row's recorded address fields satisfy the detail API's
 * own parameter constraints — presence alone is not an exact address. */
function hasValidQualifiedAddress(row: ExecutionHistoryRow): boolean {
  const correlationOk = row.correlationId !== undefined
    && row.correlationId.length > 0 && row.correlationId.length <= 253
    && DETAIL_CORRELATION_PATTERN.test(row.correlationId);
  // A recorded EMPTY cluster id is the local hub — a real qualifier the
  // detail API cannot address (clusterId minLength 1), so it is present
  // and bounded but never an exact address; the reason below names it.
  const clusterOk = row.clusterId !== undefined
    && row.clusterId.length <= CLUSTER_ID_MAX_LENGTH && row.clusterId.length > 0;
  const namespaceOk = row.namespace !== undefined
    && row.namespace.length > 0 && row.namespace.length <= 63
    && DETAIL_NAMESPACE_PATTERN.test(row.namespace);
  return correlationOk && clusterOk && namespaceOk;
}

function isFullyQualifiedRow(row: ExecutionHistoryRow): boolean {
  return hasValidQualifiedAddress(row);
}

function historyDetailRoute(row: ExecutionHistoryRow, workflowId: string | undefined, historyCorrelationId: string | undefined): { href: string; exact: boolean; reason?: string; disabled?: boolean } {
  const query: Record<string, string> = {};
  if (row.correlationId !== undefined && row.correlationId.length > 0) query.correlationId = row.correlationId;
  if (row.clusterId !== undefined && row.clusterId.length > 0) query.clusterId = row.clusterId;
  if (row.namespace !== undefined && row.namespace.length > 0) query.namespace = row.namespace;
  if (historyCorrelationId !== undefined) query.historyCorrelationId = historyCorrelationId;
  if (workflowId !== undefined) query.workflowId = workflowId;
  const exact = isFullyQualifiedRow(row);
  // Name the FIRST invalid supplied field so the operator knows why the
  // row cannot be opened. A SUPPLIED-EMPTY field counts as invalid: it
  // cannot satisfy the detail API's minLength/pattern constraints, and a
  // link that silently dropped it would broaden the request (the
  // patterns reject "" outright, so no length>0 guard is needed; the
  // correlation/namespace patterns and the clusterId length bound also
  // cover direct-mount host rows, which are only typed, never
  // runtime-validated). Fields ride an href ONLY when a link renders at
  // all: invalid-field rows render no link (see the row-action reason
  // branch) and the local-hub `disabled` branch renders none either.
  const reason
    = row.correlationId !== undefined && (!DETAIL_CORRELATION_PATTERN.test(row.correlationId) || row.correlationId.length > CORRELATION_ID_MAX_LENGTH) ? "correlation id" as const
    : row.clusterId !== undefined && row.clusterId.length > CLUSTER_ID_MAX_LENGTH ? "cluster id" as const
    : row.namespace !== undefined && (!DETAIL_NAMESPACE_PATTERN.test(row.namespace) || row.namespace.length > NAMESPACE_MAX_LENGTH) ? "namespace" as const
    : undefined;
  // A recorded local-hub row offers NO link: the hub qualifier cannot be
  // expressed (the formatter drops empty query values, and the detail API
  // rejects an empty clusterId), so a link would broaden the scan to
  // every cluster — the bot's "disable that link" branch.
  const disabled = row.clusterId === "";
  return { href: formatConsoleRoute("executions.history", { executionId: row.id }, query), exact, reason, disabled };
}

/** The AU-11 window echo, driven ONLY by the fields the server echoed on
 * the page that opened the loaded set (the DS cursor carries window-bound
 * fields, so the effective window is stable across one pagination
 * sequence). The two honesty warnings above the table are NOT per-page:
 * they render from the loaded set's OR-accumulated flags, because the
 * Console keeps earlier rows whose scan reported the limits. */
function HistoryWindowLine({ window: historyWindow }: { window: ExecutionHistoryWindow }) {
  if (!historyWindow.applied) {
    return <p>Effective window: tier1 {historyWindow.tier1Window} · tier2 {historyWindow.tier2Window} · no window applied (correlation mode).</p>;
  }
  const bounds =
    historyWindow.since !== undefined && historyWindow.until !== undefined
      ? ` · applied since ${historyWindow.since} until ${historyWindow.until}`
      : historyWindow.since !== undefined
        ? ` · applied since ${historyWindow.since} (upper bound not echoed by the server)`
        : historyWindow.until !== undefined
          ? ` · applied until ${historyWindow.until} (lower bound not echoed by the server)`
          : " · applied (bounds not echoed by the server)";
  return <p>Effective window: tier1 {historyWindow.tier1Window} · tier2 {historyWindow.tier2Window} · effective {historyWindow.effectiveWindow}{bounds}.</p>;
}

/** A reconstructed workflow snapshot renders its recorded members only;
 * absent members are named, never fabricated. */
function HistoryWorkflowCell({ workflow }: { workflow?: ExecutionHistoryWorkflowRef }) {
  if (!workflow) return <>"Not recorded"</>;
  const members = [workflow.workflowId, workflow.actionType, workflow.version !== undefined ? `v${workflow.version}` : undefined]
    .filter((member): member is string => member !== undefined && member.length > 0)
    .join(" · ");
  return <>{workflow.workflowName ?? "Not recorded"}<small>{members.length > 0 ? members : "workflow members not recorded"}</small></>;
}

/** The distinctly qualified history section on the executions list screen. */
function ExecutionHistorySection({ route, navigate, readHistory }: { route: ConsoleRoute; navigate: (path: string) => void; readHistory?: ExecutionHistoryReadService }) {
  const [history, setHistory] = useState<HistoryListState | null>(null);
  // Same cross-mount signout fence as the live block (module scope); the
  // denied outcome covers the history dimension independently.
  const [signoutDenied, setSignoutDenied] = useState(signoutFence.latched);
  const [retryNonce, setRetryNonce] = useState(0);
  const historyEpoch = useRef(0);
  const historyGeneration = useRef(0);
  const [filterDraft, setFilterDraft] = useState(route.query.historyCorrelationId ?? "");
  const [appliedFilter, setAppliedFilter] = useState((route.query.historyCorrelationId ?? "").trim() || undefined);

  // URL-driven inbound sync (the live workflowId pattern): the correlation
  // filter rides the address, so an externally driven navigation must not
  // keep serving a stale scope under a mismatched URL.
  const routeCorrelationId = (route.query.historyCorrelationId ?? "").trim() || undefined;
  const lastRouteCorrelationId = useRef(routeCorrelationId);
  if (lastRouteCorrelationId.current !== routeCorrelationId) {
    lastRouteCorrelationId.current = routeCorrelationId;
    setAppliedFilter((current) => (current === routeCorrelationId ? current : routeCorrelationId));
    setFilterDraft((current) => (current === (routeCorrelationId ?? "") ? current : routeCorrelationId ?? ""));
  }

  useEffect(() => {
    if (!readHistory) return;
    // While the cross-tab signout fence is latched, NO history read issues
    // and no in-flight outcome commits (independently of the live block).
    if (signoutFence.latched) return;
    let cancelled = false;
    const generation = historyGeneration.current;
    const currentGeneration = () => !cancelled && !signoutFence.latched && generation === historyGeneration.current;
    const request = { kind: "history" as const, ...(appliedFilter !== undefined ? { correlationId: appliedFilter } : {}) };
    historyEpoch.current += 1;
    const epoch = historyEpoch.current;
    const apply = (read: ExecutionHistoryListRead | null) => {
      if (currentGeneration()) {
        setHistory({ request, epoch, read, rows: read?.rows ?? [], nextCursor: read?.nextCursor, hasMore: read?.hasMore === true, loadingMore: false, eventsTruncated: read?.window?.eventsTruncated === true, identityLoss: read?.window?.identityLoss === true });
      }
    };
    apply(null);
    readHistory.readHistory(appliedFilter !== undefined ? { correlationId: appliedFilter } : undefined).then((read) => {
      apply(read);
    }).catch(() => {
      apply({ status: "unavailable", message: "The reconstructed execution-history read failed." });
    });
    return () => {
      cancelled = true;
    };
  }, [readHistory, appliedFilter, retryNonce]);

  useEffect(() => {
    // Auth-lifecycle observation mirrors the live block: the latch and the
    // revalidate refetch apply with or without a history reader present.
    return subscribeAuthLifecycleNotifications((notification) => {
      if (notification?.action === "signout-started") {
        setSignoutDenied(true);
        // A data-free denied outcome replaces the loaded rows and the epoch
        // bump voids any continuation in flight (AC-6).
        const denied = { status: "forbidden" as const, message: "Authentication is required for execution reads." };
        setHistory((previous) => (previous === null
          ? previous
          : { ...previous, epoch: ++historyEpoch.current, read: denied, rows: [], nextCursor: undefined, hasMore: false, loadingMore: false, eventsTruncated: false, identityLoss: false }));
        return;
      }
      if (notification === undefined) return;
      setSignoutDenied(false);
      historyGeneration.current += 1;
      historyEpoch.current += 1;
      setHistory((previous) => (previous === null
        ? previous
        // The epoch bump voids any continuation in flight from the
        // pre-revalidate principal (AC-6) — its commit guard can never
        // match the cleared state.
        : { ...previous, epoch: historyEpoch.current, read: null, rows: [], nextCursor: undefined, hasMore: false, loadingMore: false, eventsTruncated: false, identityLoss: false }));
      setRetryNonce((nonce) => nonce + 1);
    });
  }, [readHistory]);

  // An outcome is only usable for the request that produced it.
  const sameRequest = history !== null && history.request.kind === "history" && history.request.correlationId === appliedFilter;
  const current = sameRequest ? history : null;
  const fullState: ConsoleReadState = signoutDenied
    ? { status: "forbidden", message: "Authentication is required for execution reads." }
    : readState(current?.read ?? null);
  // The panel gets NO provenance (blocker: its fixed "Observed:" label would
  // contradict the reconstruction-time qualifier rendered above); the state
  // and message still surface honestly.
  const state: ConsoleReadState = { status: fullState.status, ...(fullState.message !== undefined ? { message: fullState.message } : {}) };
  const onRetry = !signoutDenied && state.status === "unavailable" ? () => setRetryNonce((nonce) => nonce + 1) : undefined;

  const loadMore = async () => {
    if (!readHistory || current === null) return;
    const cursor = current.nextCursor;
    if (!cursor || current.loadingMore) return;
    const epoch = current.epoch;
    const requestCorrelationId = current.request.correlationId;
    setHistory((previous) => previous !== null && previous.epoch === epoch ? { ...previous, loadingMore: true, continuationMessage: undefined } : previous);
    try {
      const page = await readHistory.readHistory({
        ...(requestCorrelationId !== undefined ? { correlationId: requestCorrelationId } : {}),
        cursor,
      });
      if (page.status === "forbidden") {
        // A forbidden continuation clears the loaded rows (AC-6), matching
        // the first-page forbidden treatment (flags reset with the rows).
        setHistory((previous) => previous !== null && previous.epoch === epoch
          ? { ...previous, read: page, rows: [], nextCursor: undefined, hasMore: false, loadingMore: false, continuationMessage: undefined, eventsTruncated: page.window?.eventsTruncated === true, identityLoss: page.window?.identityLoss === true }
          : previous);
        return;
      }
      if (page.status !== "ready" && page.status !== "partial" && page.status !== "stale" && page.status !== "empty") {
        // A failed continuation keeps the loaded rows and names the failure.
        setHistory((previous) => previous !== null && previous.epoch === epoch
          ? { ...previous, loadingMore: false, continuationMessage: page.message ?? "The continuation read failed." }
          : previous);
        return;
      }
      setHistory((previous) => {
        if (previous === null || previous.epoch !== epoch) return previous;
        // Sticky qualification: a partial/truncated page appended to the
        // loaded set qualifies the whole loaded set (the live discipline),
        // and the AU-11 warning flags OR-accumulate across accepted pages —
        // a later page scanned without the limit does not un-warn the
        // earlier rows the Console keeps.
        const stickyStatus = previous.read?.status === "partial" || page.status === "partial"
          ? "partial"
          : previous.read?.status === "stale" || page.status === "stale"
            ? "stale"
            : (previous.read?.status ?? page.status);
        return {
          ...previous,
          read: previous.read === null ? previous.read : { ...previous.read, status: stickyStatus, ...((page.status === "partial" || page.status === "stale") && page.message !== undefined ? { message: page.message } : {}), window: previous.read.window ?? page.window },
          eventsTruncated: previous.eventsTruncated || page.window?.eventsTruncated === true,
          identityLoss: previous.identityLoss || page.window?.identityLoss === true,
          // Qualified-identity merge: the same execution name can appear
          // in two namespaces/clusters (the documented namesake hazard) —
          // the composite key keeps both; a repeat of the same qualified
          // row still deduplicates.
          rows: (() => {
            const keyOf = (row: ExecutionHistoryRow) => qualifiedIdentityKey(row.id, row.correlationId, row.clusterId, row.namespace);
            const seen = new Set(previous.rows.map(keyOf));
            const merged = [...previous.rows];
            for (const row of page.rows ?? []) {
              const key = keyOf(row);
              if (seen.has(key)) continue;
              seen.add(key);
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
      setHistory((previous) => previous !== null && previous.epoch === epoch ? { ...previous, loadingMore: false, continuationMessage: "The continuation read failed." } : previous);
    }
  };

  return (
    <section className="kn-history-section" aria-labelledby="kn-history-h">
      <h2 id="kn-history-h">Reconstructed history <span className="kn-history-tag">audit-sourced</span></h2>
      {!readHistory ? (
        // Independent gate: the live block above renders normally; the
        // history dimension names its own gap, never a fabricated read.
        <p role="note">Reconstructed history: not live-ready in this deployment.</p>
      ) : (
        <>
          <div className="kn-history-qualifier">
            <p><strong>Reconstructed from the DataStorage audit trail</strong> — a separate read from the live executions above; the two are never merged. Deleted executions appear while their audit events survive the window.</p>
            {current?.read?.provenance && <p>Reconstructed at {current.read.provenance.observedAt} — the opening page of the loaded set (time of reconstruction, not observation).</p>}
          </div>
          <form
            className="kn-executions-filter"
            onSubmit={(event) => {
              event.preventDefault();
              // SI-10 at the browser seam: applying an empty/whitespace
              // filter means unfiltered; the adapter gate rejects invalid
              // values, never broadening to the windowed list.
              const next = filterDraft.trim();
              const scoped = next.length > 0 ? next : undefined;
              setAppliedFilter(scoped);
              // Preserve the OTHER dimension's filter on the address; only
              // this form's key changes.
              navigate(formatConsoleRoute("workflows.executions", {}, listQuery((route.query.workflowId ?? "").trim() || undefined, scoped)));
              scrollSectionIntoView("kn-history-h");
            }}
          >
            <label>
              Filter by remediation correlation id (exact; DNS-1123)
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
                  navigate(formatConsoleRoute("workflows.executions", {}, listQuery((route.query.workflowId ?? "").trim() || undefined, undefined)));
                  scrollSectionIntoView("kn-history-h");
                }}
              >
                Clear filter
              </button>
            )}
          </form>
          {appliedFilter !== undefined && <p>Scoped to correlation id {appliedFilter} (exact; no broadening).</p>}
          {current?.read?.window && <HistoryWindowLine window={current.read.window} />}
          {current?.eventsTruncated && (
            <p role="note" className="kn-history-warning"><strong>Warning: retrieval cap reached.</strong> Some retained audit events were not read; this page was built from the newest retained events and is not the complete in-window population — no total is implied and none is shown.</p>
          )}
          {current?.identityLoss && (
            <p role="note" className="kn-history-warning"><strong>Warning: identity evidence loss.</strong> Some in-scope event chains skipped WFE-family events whose payload could not be accepted — absence claims and newest-match selections over this population are uncertain.</p>
          )}
          {/* The panel gets no provenance: the section renders its own
           * reconstruction-time provenance line above (blocker: the panel's
           * fixed "Observed:" label would contradict it). */}
          <ReadStatePanel state={state} label="Reconstructed history read" onRetry={onRetry}>
            {current?.read && (current.read.status === "ready" || current.read.status === "partial" || current.read.status === "stale") ? (
              <>
                <p>Loaded reconstructed executions: {current.rows.length}</p>
                {current.read.status === "partial" && (
                  <p role="note">Reconstruction read state: partial{current.read.message ? ` — ${current.read.message}` : ""}; some rows may be incomplete or skipped — the served rows are not the whole population.</p>
                )}
                {current.hasMore
                  ? <p className="kn-exec-loaded-note">More rows may exist within the served window — this page is not a total; no count is fabricated.</p>
                  : <p className="kn-exec-loaded-note">This is the loaded page of reconstructed rows, not a total; no paging total exists.</p>}
                {current.rows.length > 0 ? (
                  <div className="kn-exec-table-scroll">
                    <table>
                      <thead>
                        <tr><th>Execution</th><th>Workflow snapshot</th><th>Target</th><th>Reconstructed phase</th><th>Parent case</th><th>Timestamps</th><th>Completeness</th><th>Actions</th></tr>
                      </thead>
                      <tbody>
                        {current.rows.map((row) => {
                          // Qualified identity: cross-namespace namesakes are
                          // the documented hazard, so the React key (and the
                          // Load-more merge) uses the full address, not the
                          // bare execution name.
                          const qualifiedKey = qualifiedIdentityKey(row.id, row.correlationId, row.clusterId, row.namespace);
                          const link = historyDetailRoute(row, (route.query.workflowId ?? "").trim() || undefined, appliedFilter);
                          return (
                          <tr key={qualifiedKey}>
                            <th scope="row">{row.id}<small>{row.namespace !== undefined && row.namespace.length > 0 ? `${row.namespace}${row.clusterId !== undefined && row.clusterId.length > 0 ? ` · ${row.clusterId}` : row.clusterId === "" ? " · local hub cluster" : ""}` : "namespace not recorded"}</small></th>
                            <td><HistoryWorkflowCell workflow={row.workflow} /></td>
                            <td>{row.target ? <>{row.target.resource}<small><ClusterValue clusterId={row.target.clusterId} /></small></> : "Not recorded"}</td>
                            <td><span className="kn-exec-phase">{row.phase ?? "Not reconstructed"}</span></td>
                            <td>{row.correlationId !== undefined && row.correlationId.length > 0 ? row.correlationId : "Not recorded"}</td>
                            <td>
                              {row.startedAt ? `Started ${row.startedAt}` : "Not recorded"}
                              {row.completedAt ? <small>Completed {row.completedAt}</small> : null}
                            </td>
                            <td>
                              {row.completeness}
                              {row.error && (
                                <p role="note" className="kn-history-error"><strong>Contradictory event chain.</strong> code: {row.error.code} · detail (verbatim): {row.error.detail} — derived dimensions withheld.</p>
                              )}
                              {row.missingFields && row.missingFields.length > 0 && <small>{row.missingFields.join("; ")}</small>}
                            </td>
                            <td>
                              <div className="kn-exec-actions">
                                {link.disabled ? (
                                  <>
                                    {/* Local-hub row: the hub qualifier cannot
                                     * be expressed on the detail API, and a
                                     * link without it broadens the scan to
                                     * every cluster — no link is offered,
                                     * only the explanation. The hub cause is
                                     * named FIRST; a co-occurring invalid
                                     * field gets its own note below rather
                                     * than being masked. */}
                                    <p role="note">Reconstruction {row.id} cannot be opened exactly: the recorded local-hub cluster id cannot be addressed by the detail read. No lookup is offered — a link would broaden the scan to every cluster.</p>
                                    {link.reason !== undefined && (
                                      <p role="note">The row's recorded address also contains an invalid {link.reason}, which the detail read rejects.</p>
                                    )}
                                  </>
                                ) : link.reason !== undefined ? (
                                  // Invalid supplied field: the detail API
                                  // refuses this address with a
                                  // deterministic 400, so this is NOT a
                                  // lookup that may resolve another
                                  // reconstruction — no link is offered and
                                  // the invalid field is never dropped or
                                  // altered to make a request succeed.
                                  <p role="note">Reconstruction {row.id} cannot be opened: the row's recorded address contains an invalid {link.reason}, which the detail read rejects — no lookup is offered, and the invalid value is preserved rather than dropped.</p>
                                ) : (
                                <a href={link.href} onClick={linkClickHandler(navigate)}>{link.exact
                                  ? `Open reconstruction ${row.id}`
                                  : `Name lookup for reconstruction ${row.id} (unqualified address — may resolve a different reconstruction)`}</a>
                                )}
                              </div>
                            </td>
                          </tr>
                          );
                        })}
                      </tbody>
                    </table>
                  </div>
                ) : (
                  <p>No reconstructed executions are in the loaded page.</p>
                )}
                {current.continuationMessage && <p role="status" className="kn-exec-continuation-note">{current.continuationMessage}</p>}
                {current.hasMore && current.nextCursor && (
                  <button type="button" onClick={() => void loadMore()} disabled={current.loadingMore}>
                    {current.loadingMore ? "Loading more…" : "Load more reconstructed executions"}
                  </button>
                )}
              </>
            ) : null}
          </ReadStatePanel>
          {!signoutDenied && current?.read?.status === "empty" && (
            // The confirmed-empty line renders as a sibling of the panel
            // (the panel's fixed "No results" text cannot carry the
            // confirmed-population qualification). state empty is only
            // served under the contract's confirmed-empty conditions.
            <p><strong>{current.read.window?.applied === false
              ? "No reconstructed executions exist for this correlation id (confirmed empty population — no audit events)."
              : "No reconstructed executions exist in the confirmed empty windowed population."}</strong></p>
          )}
        </>
      )}
    </section>
  );
}

/** The history detail request carries the qualified row address that scoped
 * it (forwarded exactly as parsed, supplied-but-empty included — the server
 * rejects those with 400 per the ratified contract). */
interface HistoryDetailState {
  request: { kind: "history-detail"; executionId: string; correlationId?: string; clusterId?: string; namespace?: string };
  read: ExecutionHistoryDetailRead | null;
}

export interface ExecutionHistoryDetailPageProps {
  route: ConsoleRoute;
  /** Host SPA navigation (useConsoleRoute.navigate). */
  navigate: (path: string) => void;
  /** Host-supplied history reads; absent means the honest not-live-ready state. */
  readHistory?: ExecutionHistoryReadService;
}

/**
 * The #381 audit-reconstructed execution detail screen at
 * /executions/:executionId/history. It renders the exact reconstructed row
 * (detail dimensions plus the reconstructed verification dimensions that
 * travel on it) for the qualified row address in the URL — a separately
 * qualified sibling of the live execution detail, never merged with it and
 * never a substitution. Effectiveness carries the #2842 row-qualified
 * score riding the DS reconstruction row when present and its per-case
 * missing_fields marker when absent; a contradictory
 * chain is the verbatim row error with derived dimensions withheld.
 */
export function ExecutionHistoryDetailPage({ route, navigate, readHistory }: ExecutionHistoryDetailPageProps) {
  const executionId = route.params.executionId;
  // The qualified row address: forwarded EXACTLY as parsed (an empty value
  // is the caller's choice; the adapter forwards it and the server rejects
  // it with 400). The list-scope back-link keys are workflowId and
  // historyCorrelationId (BOTH list filters ride the back link).
  const scopeCorrelationId = route.query.correlationId;
  const scopeClusterId = route.query.clusterId;
  const scopeNamespace = route.query.namespace;
  const [live, setLive] = useState<HistoryDetailState | null>(null);
  const [signoutDenied, setSignoutDenied] = useState(signoutFence.latched);
  const [retryNonce, setRetryNonce] = useState(0);
  const readGeneration = useRef(0);
  // The host can replace the readHistory service instance (a re-verified
  // session, a changed deployment). A retained ready record belongs to the
  // READER that produced it: when the reader changes, the prior result is
  // invalidated even at an unchanged address, so a stale record cannot stay
  // visible while the replacement read is pending — or after it fails. Same
  // -reader retries (retryNonce) keep the existing retention.
  const lastReaderRef = useRef(readHistory);

  useEffect(() => {
    if (!readHistory) return;
    if (signoutFence.latched) return;
    let cancelled = false;
    const generation = readGeneration.current;
    const currentGeneration = () => !cancelled && !signoutFence.latched && generation === readGeneration.current;
    const readerChanged = lastReaderRef.current !== readHistory;
    lastReaderRef.current = readHistory;
    const request = {
      kind: "history-detail" as const,
      executionId: executionId ?? "",
      ...(scopeCorrelationId !== undefined ? { correlationId: scopeCorrelationId } : {}),
      ...(scopeClusterId !== undefined ? { clusterId: scopeClusterId } : {}),
      ...(scopeNamespace !== undefined ? { namespace: scopeNamespace } : {}),
    };
    const apply = (read: ExecutionHistoryDetailRead | null) => {
      if (currentGeneration()) {
        setLive((previous) =>
          previous !== null && previous.request.kind === "history-detail"
            && previous.request.executionId === request.executionId
            && previous.request.correlationId === request.correlationId
            && previous.request.clusterId === request.clusterId
            && previous.request.namespace === request.namespace
            && read === null
            && !readerChanged
            ? previous
            : previous !== null && previous.request.kind === "history-detail"
              && previous.request.executionId === request.executionId
              && previous.request.correlationId === request.correlationId
              && previous.request.clusterId === request.clusterId
              && previous.request.namespace === request.namespace
              ? { ...previous, read }
              : { request, read });
      }
    };
    apply(null);
    readHistory.readHistoryExecution(executionId ?? "", {
      ...(scopeCorrelationId !== undefined ? { correlationId: scopeCorrelationId } : {}),
      ...(scopeClusterId !== undefined ? { clusterId: scopeClusterId } : {}),
      ...(scopeNamespace !== undefined ? { namespace: scopeNamespace } : {}),
    }).then((read) => {
      apply(read);
    }).catch(() => {
      apply({ status: "unavailable", message: "The reconstructed execution read failed." });
    });
    return () => {
      cancelled = true;
    };
  }, [readHistory, executionId, scopeCorrelationId, scopeClusterId, scopeNamespace, retryNonce]);

  useEffect(() => {
    return subscribeAuthLifecycleNotifications((notification) => {
      if (notification?.action === "signout-started") {
        setSignoutDenied(true);
        const denied: ExecutionHistoryDetailRead = { status: "forbidden", message: "Authentication is required for execution reads." };
        setLive((previous) => ({
          request: previous?.request ?? { kind: "history-detail", executionId: executionId ?? "" },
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
  }, [readHistory, executionId]);

  if (!readHistory) {
    return <NotLiveReadyScreen route={route} />;
  }

  // An outcome is only usable for the request that produced it.
  const sameRequest = live !== null && live.request.kind === "history-detail"
    && live.request.executionId === (executionId ?? "")
    && live.request.correlationId === scopeCorrelationId
    && live.request.clusterId === scopeClusterId
    && live.request.namespace === scopeNamespace;
  const current = sameRequest ? live.read : null;
  const fullState: ConsoleReadState = signoutDenied
    ? { status: "forbidden", message: "Authentication is required for execution reads." }
    : readState(current);
  // The panel gets NO provenance (the reconstruction-time provenance line
  // renders inside the view; the panel's fixed "Observed:" label would
  // contradict it).
  const state: ConsoleReadState = { status: fullState.status, ...(fullState.message !== undefined ? { message: fullState.message } : {}) };
  const onRetry = !signoutDenied && state.status === "unavailable" ? () => setRetryNonce((nonce) => nonce + 1) : undefined;
  const historyCorrelationId = (route.query.historyCorrelationId ?? "").trim() || undefined;
  // Back to the list with BOTH filters restored (kept separate from the
  // qualified row address fields that scoped this detail read).
  const backHref = formatConsoleRoute("workflows.executions", {}, listQuery((route.query.workflowId ?? "").trim() || undefined, historyCorrelationId));
  // The qualified cross-link into the live dimension: gated by the same
  // reference validity as every live link (the formatter throws on "."
  // / ".."); the wording keeps the two dimensions' evidence distinct.
  const liveDetailHref = executionId !== undefined && validExecutionReference(executionId)
    // The name-lookup bridge carries BOTH list filters so the live detail's
    // Back link restores the same list scope (row 15's invariant).
    ? formatConsoleRoute("executions.detail", { executionId }, listQuery((route.query.workflowId ?? "").trim() || undefined, historyCorrelationId))
    : undefined;

  return (
    <section className="kn-console-screen kn-history-detail" data-live="true" data-screen={route.screenId}>
      <h1>{screenHeadings[route.screenId] ?? route.screenId}</h1>
      <p><a href={backHref} onClick={linkClickHandler(navigate)}>Back to reconstructed history</a></p>
      <p>Execution ID: {executionId}</p>
      {liveDetailHref !== undefined && (
        <p><a className="kn-console-inline-link" href={liveDetailHref} onClick={linkClickHandler(navigate)}>Name lookup in the live executions for {executionId}</a> — the live read is keyed by execution name only and cannot be bound to this reconstruction's cluster, namespace or correlation; it may resolve a different live instance, and the original live record may no longer exist. The two dimensions are never merged.</p>
      )}
      <ReadStatePanel state={state} label="Reconstructed execution read" onRetry={onRetry}>
        {current && (current.status === "ready" || current.status === "partial" || current.status === "stale") ? (
          <HistoryDetailView read={current} />
        ) : null}
      </ReadStatePanel>
      {!signoutDenied && current?.status === "missing" && (
        // The qualified scan did not resolve this reference: the honest
        // withheld line, never another row's reconstruction (AC-6).
        <p role="note">No reconstructed record resolves for this execution reference and row address; no reconstruction data is shown.</p>
      )}
    </section>
  );
}

/** A component pair is a score pair (assessed/score) — the hash sub-block is
 * the only other shape the assessment components can carry. */
function isComponentScore(component: ExecutionHistoryComponentScore | ExecutionHistoryHash): component is ExecutionHistoryComponentScore {
  return "assessed" in component;
}

/** The reconstructed verification dimensions block (never the live
 * verification read); only recorded components appear, never fabricated
 * assessed:false pairs, and the effectiveness dimension renders the
 * #2842 row-qualified score when the DS reconstruction row carried one
 * (the per-case marker renders when it did not). */
function HistoryVerificationView({ verification }: { verification: ExecutionHistoryVerification }) {
  const components = verification.assessment?.components;
  return (
    <section className="kn-exec-scope" aria-label="Reconstructed verification dimensions">
      <h2>Reconstructed verification dimensions (not the live verification read)</h2>
      <p className="kn-exec-verification-note">These dimensions are reconstructed from the audit trail on the same row as the detail above; they are never merged with the live verification read and never aggregated into a total.</p>
      {verification.lifecycle ? (
        <section className="kn-exec-scope"><h3>Verification lifecycle</h3>
          <Field label="EA phase" value={verification.lifecycle.phase} />
          <Field label="Assessment reason" value={verification.lifecycle.assessmentReason} />
          <Field label="Completed" value={verification.lifecycle.completedAt} />
          <Field label="Validity deadline" value={verification.lifecycle.validityDeadline} />
        </section>
      ) : (
        <p role="note">Verification lifecycle: not reconstructed.</p>
      )}
      {verification.application ? (
        <section className="kn-exec-scope"><h3>Application</h3>
          <Field label="RR overall phase" value={verification.application.overallPhase} />
          <Field label="Recorded outcome" value={verification.application.outcome} />
        </section>
      ) : (
        <p role="note">Application: not reconstructed.</p>
      )}
      {verification.assessment ? (
        <section className="kn-exec-scope"><h3>Assessment</h3>
          <Field label="Assessment reason" value={verification.assessment.assessmentReason} />
          {components?.health && isComponentScore(components.health) && <ComponentScoreView label="Health component" score={components.health} />}
          {components?.alert && isComponentScore(components.alert) && <ComponentScoreView label="Alert component" score={components.alert} />}
          {components?.metrics && isComponentScore(components.metrics) && <ComponentScoreView label="Metrics component" score={components.metrics} />}
          {components?.hash && !isComponentScore(components.hash) ? (
            <p>Reconstructed hash evidence: {components.hash.preRemediationSpecHash ?? "pre-hash not recorded"} → {components.hash.postRemediationSpecHash ?? "post-hash not recorded"}{components.hash.hashMatch !== undefined ? ` (hash match: ${components.hash.hashMatch})` : ""}; current_spec_hash requires a live assessment and is never reconstructed.</p>
          ) : (
            <p role="note">Hash evidence: not reconstructed.</p>
          )}
          {components !== undefined && Object.keys(components).length === 0 && <p role="note">No component pairs were recorded.</p>}
        </section>
      ) : (
        <p role="note">Assessment: not reconstructed.</p>
      )}
      {(verification.signal || verification.recovery) ? (
        <section className="kn-exec-scope"><h3>Signal and recovery</h3>
          {verification.signal ? (
            <>
              {verification.signal.assessed !== undefined && (
                <ComponentScoreView label="Signal (alert resolution)" score={{ assessed: verification.signal.assessed, score: verification.signal.score }} />
              )}
              {/* The recorded signal evidence is independent of the
               * assessment pair: name, resolution and count render on
               * their own, preserving recorded false and 0 values. */}
              {verification.signal.name !== undefined && verification.signal.name.length > 0 && <Field label="Recorded signal name" value={verification.signal.name} />}
              {verification.signal.alertResolved !== undefined && <p>Alert resolved: {verification.signal.alertResolved ? "yes" : "no"}</p>}
              {verification.signal.activeCount !== undefined && <p>Active count: {verification.signal.activeCount}</p>}
              {verification.signal.assessed === undefined && (
                // A signal dimension without an alert pair carries no
                // assessed field at all (never a fabricated false).
                <p role="note">No alert-assessed pair was recorded for this signal.</p>
              )}
            </>
          ) : (
            <p role="note">Signal (alert resolution): not reconstructed.</p>
          )}
          {verification.recovery && <ComponentScoreView label="Recovery (health)" score={verification.recovery} />}
          {verification.recovery === undefined && <p role="note">Recovery (health): not reconstructed.</p>}
        </section>
      ) : (
        <p role="note">Signal and recovery: not reconstructed.</p>
      )}
      {/* The effectiveness dimension carries the #2842 ROW-QUALIFIED score
       * riding the DS reconstruction row when present (cluster-qualified
       * by construction); a withheld or absent score surfaces via the
       * per-case missing_fields marker instead — never fabricated, never
       * aggregated into a total. */}
      {verification.effectiveness ? (
        <>
          <p>Effectiveness (row-qualified score riding the DS reconstruction row): {verification.effectiveness.score === null ? "no component scores recorded" : verification.effectiveness.score}</p>
          {verification.effectiveness.assessmentStatus && <Field label="Assessment status" value={verification.effectiveness.assessmentStatus} />}
          {verification.effectiveness.computedAt && <Field label="Computed" value={verification.effectiveness.computedAt} />}
        </>
      ) : (
        <p>Effectiveness: not attached on this reconstruction — the absence is carried as the per-case missing_fields marker; never a fabricated score.</p>
      )}
    </section>
  );
}

/** The reconstructed detail record; every unreconstructed dimension is
 * named, never fabricated, and the row error renders verbatim. */
function HistoryDetailView({ read }: { read: ExecutionHistoryDetailRead }) {
  const record = read.record;
  if (!record) return null;
  return (
    <div className="kn-exec-detail kn-history-detail-view">
      <p>Reconstructed at {read.provenance?.observedAt ?? "unknown time"} (time of reconstruction, not observation), from the workflow-execution-history audit reconstruction.</p>
      <section className="kn-exec-scope"><h2>Workflow snapshot</h2>
        <Field label="Workflow id" value={record.workflow?.workflowId} />
        <Field label="Recorded workflow name" value={record.workflow?.workflowName} />
        <Field label="Action type" value={record.workflow?.actionType} />
        <Field label="Version" value={record.workflow?.version} />
      </section>
      <section className="kn-exec-scope"><h2>Target and lifecycle</h2>
        <Field label="Namespace" value={record.namespace !== undefined && record.namespace.length > 0 ? record.namespace : undefined} />
        {record.clusterId !== undefined && <Field label="Cluster" value={record.clusterId === "" ? "Local hub cluster (recorded)" : record.clusterId} />}
        {record.target ? <p>Target: {record.target.resource} · <ClusterValue clusterId={record.target.clusterId} /></p> : <p role="note">Target: not reconstructed.</p>}
        <p>Reconstructed phase: {record.phase ?? "Not reconstructed"}</p>
        {record.phaseHistory && record.phaseHistory.length > 0 && (
          <p>Phase trajectory (event order): {record.phaseHistory.map((step) => `${step.previousPhase !== undefined ? `${step.previousPhase} → ` : ""}${step.phase}${step.timestamp !== undefined ? ` (at ${step.timestamp})` : ""}`).join("; ")}</p>
        )}
        {record.correlationId !== undefined && record.correlationId.length > 0 && <Field label="Parent case (correlation)" value={record.correlationId} />}
        {record.createdAt && <Field label="Created" value={record.createdAt} />}
        {record.startedAt && <Field label="Started" value={record.startedAt} />}
        {record.completedAt && <Field label="Completed" value={record.completedAt} />}
        {record.duration && <Field label="Recorded duration" value={record.duration} />}
      </section>
      {record.error ? (
        <p role="alert" className="kn-history-error"><strong>Contradictory event chain.</strong> code: {record.error.code} · detail (verbatim): {record.error.detail} — derived dimensions withheld; the row is served as reconstructed, never best-effort.</p>
      ) : null}
      {record.failure ? (
        <section className="kn-exec-scope"><h2>Structured failure</h2>
          <Field label="Classification" value={record.failure.reason} />
          {record.failure.failedTask && <Field label="Failed task" value={record.failure.failedTask} />}
          {record.failure.failedStep && <Field label="Failed step" value={record.failure.failedStep} />}
          <p>{record.failure.wasExecutionFailure === undefined
            ? "Whether the workflow ran before failing was not recorded."
            : record.failure.wasExecutionFailure
              ? "The workflow ran and failed."
              : "Pre-execution failure (the workflow did not run)."}</p>
        </section>
      ) : null}
      {record.verification
        ? <HistoryVerificationView verification={record.verification} />
        : <p role="note">No reconstructed verification dimensions were carried by this row.</p>}
      {record.missingFields && record.missingFields.length > 0 && (
        <p className="kn-exec-missing-fields">Missing dimensions (verbatim markers): {record.missingFields.join(", ")}</p>
      )}
      {read.missingFields && read.missingFields.length > 0 && (
        <p className="kn-exec-missing-fields">Envelope missing fields: {read.missingFields.join(", ")}</p>
      )}
    </div>
  );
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
  const backHref = executionId !== undefined && validExecutionReference(executionId) ? detailRoute(executionId, listQuery(workflowId, (route.query.historyCorrelationId ?? "").trim() || undefined)) : undefined;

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
