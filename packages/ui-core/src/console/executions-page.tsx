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
import type { ReadStatus } from "./foundation";

export type { ExecutionsReadService } from "./executions-read";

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
  // Explicit retry for the unavailable state: a nonce refetch, never an
  // automatic replay.
  const [retryNonce, setRetryNonce] = useState(0);
  // Cross-tab sign-out fence and principal-change refetch (the effect below).
  const signedOut = useRef(false);
  /** Bumped on every list read-effect run; guards continuation writes. */
  const listEpoch = useRef(0);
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
    let cancelled = false;
    // Each effect run (route change, filter change, retry) starts from the
    // current auth state; the one-way signedOut latch only voids outcomes
    // of reads in flight when the sign-out arrived.
    signedOut.current = false;
    if (isDetail) {
      const request = { kind: "detail" as const, executionId: executionId ?? "" };
      const apply = (read: ExecutionRead | null) => {
        if (!cancelled && !signedOut.current) {
          // Functional and identity-guarded: a verification read that
          // already settled is preserved when the record read settles later
          // — the settlement order must not decide what renders.
          setLive((previous) => isDetailState(previous) && previous.request.executionId === (executionId ?? "")
            ? { ...previous, read, verification: previous.verification }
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
        if (!cancelled && !signedOut.current) {
          setLive((previous) => isDetailState(previous) && previous.request.executionId === (executionId ?? "") ? { ...previous, verification } : previous);
        }
      }).catch(() => {
        // A rejected verification read is an honest unavailable line, never
        // an eternal "loading" line.
        if (!cancelled && !signedOut.current) {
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
        if (!cancelled && !signedOut.current) {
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
    if (!readExecutions) return;
    // The handler captures the current request shape; the effect resubscribes
    // on route change so it never stores an outcome for a stale route.
    return subscribeAuthLifecycleNotifications((notification) => {
      if (notification?.action === "signout-started") {
        signedOut.current = true;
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
      // credentials; retained data is replaced, never kept.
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
  const state = readState(currentList?.read ?? currentDetail?.read ?? null);
  const onRetry = state.status === "unavailable" ? () => setRetryNonce((nonce) => nonce + 1) : undefined;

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
          }
        : previous);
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
      <ReadStatePanel state={state} label="Execution" onRetry={onRetry}>
        {isDetail ? (
          currentDetail && currentDetail.read && (currentDetail.read.status === "ready" || currentDetail.read.status === "partial" || currentDetail.read.status === "stale") ? (
            <ExecutionDetailView record={currentDetail.read.record!} verification={currentDetail.verification} />
          ) : null
        ) : (
          currentList && currentList.read && (currentList.read.status === "ready" || currentList.read.status === "partial" || currentList.read.status === "stale" || currentList.read.status === "empty") ? (
            <>
              <form
                className="kn-executions-filter"
                onSubmit={(event) => {
                  event.preventDefault();
                  // SI-10 at the browser seam: applying an empty/whitespace
                  // filter means unfiltered — an empty string is never sent.
                  const next = filterDraft.trim();
                  setAppliedFilter(next.length > 0 ? next : undefined);
                }}
              >
                <label>
                  Filter by exact workflow catalog id
                  <input type="search" value={filterDraft} onChange={(event) => setFilterDraft(event.target.value)} />
                </label>
                <button type="submit">Apply filter</button>
                {appliedFilter !== undefined && (
                  <button
                    type="button"
                    onClick={() => {
                      setFilterDraft("");
                      setAppliedFilter(undefined);
                    }}
                  >
                    Clear filter
                  </button>
                )}
              </form>
              {appliedFilter !== undefined && <p>Scoped to workflow id {appliedFilter} (exact recorded id; no broadening).</p>}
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
          {record.remediationTarget && <Field label="Remediation target" value={[record.remediationTarget.kind, record.remediationTarget.name].filter(Boolean).join("/") || "Not recorded"} />}
        </section>
      )}
      {verification.missingFields && verification.missingFields.length > 0 && (
        <p className="kn-exec-missing-fields">Missing fields: {verification.missingFields.join(", ")}</p>
      )}
    </div>
  );
}

function ExecutionDetailView({ record, verification }: { record: NonNullable<ExecutionRead["record"]>; verification: ExecutionVerificationRead | null }) {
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
        {verification === null ? (
          <p role="note">Verification read: loading.</p>
        ) : verification.status === "ready" || verification.status === "partial" || verification.status === "stale" ? (
          <VerificationView verification={verification} />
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
