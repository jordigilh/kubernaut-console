// Production Investigations screens for kubernaut-console #171.
//
// Presents the recorded-investigation reads (kubernaut_list_remediations /
// kubernaut_get_remediation, see investigations-read.ts) at the production
// /investigations routes through the shared read-state presentation:
// - the list is a loaded page, never a total; provenance is the read itself;
// - per-row alert scope, lifecycle history and attribution are NOT supplied
//   by the landed reads and render explicit not-supplied markers
//   (upstream kubernaut#2757) — never inferred, never browser-joined;
// - an exact requested case ID either matches or is missing; no fallback row;
// - no workspace affordance: no verified-relationship surface exists;
// - a failed read renders its honest fail-closed state, never fixture data.
//
// Without a host-supplied read, the synthetic FixtureInvestigations preview
// mounts as a clearly-separated runtime fallback (synthetic-labeled, issue
// linked). That mount is recorded in implementation-readiness.md with a
// design-owner sign-off request (ADR-012 pattern); if ownership rejects it,
// the fallback swaps to NotLiveReadyScreen.

import { useEffect, useRef, useState } from "react";
import { ReadStatePanel, type ConsoleReadState } from "./foundation";
import { screenHeadings } from "./screen-content";
import { formatConsoleRoute, type ConsoleRoute } from "./routes";
import { FixtureInvestigations } from "./fixture-investigations";
import { subscribeAuthLifecycleNotifications } from "../lib/auth-notifications";
import {
  INVESTIGATIONS_UPSTREAM_ISSUE,
  type InvestigationCaseRead,
  type InvestigationsListRead,
} from "./investigations-read";

/** The only valid fixture scope; any other value renders missing (fail closed). */
const INVESTIGATIONS_FALLBACK_SCOPE = "fixture-scope-a";

export interface InvestigationsReadService {
  /** Referentially stable live reads; a changed identity refetches. */
  readList: () => Promise<InvestigationsListRead>;
  readCase: (rrId: string) => Promise<InvestigationCaseRead>;
}

export interface InvestigationsPageProps {
  route: ConsoleRoute;
  /** Host SPA navigation (useConsoleRoute.navigate). */
  navigate: (path: string) => void;
  /** Host-supplied live reads; absent means the synthetic-labeled fallback. */
  readInvestigations?: InvestigationsReadService;
}

// The request key is a discriminated shape, not an overloaded string: a
// case literally named "list" must never collide with the list sentinel.
type LiveRequest = { kind: "list" } | { kind: "case"; caseId: string };
type LiveState = { request: LiveRequest; read: InvestigationsListRead | InvestigationCaseRead | null } | null;

function caseRoute(caseId: string): string {
  return formatConsoleRoute("investigations.case", { caseId });
}

function PhaseValue({ phase }: { phase: string }) {
  // An empty phase is a legitimate not-yet-reconciled record; it surfaces as
  // an explicit marker, never a blank cell (stage-4 matrix item 5).
  return <>{phase.trim() ? phase : "Not yet recorded"}</>;
}

function NotSupplied({ what, issue = INVESTIGATIONS_UPSTREAM_ISSUE }: { what: string; issue?: string }) {
  return <p className="kn-inv-not-supplied">{what}: not supplied by this read ({issue}).</p>;
}

function liveReadState(read: InvestigationsListRead | InvestigationCaseRead | null): ConsoleReadState {
  if (read === null) return { status: "loading" };
  const provenance = read.provenance === undefined
    ? undefined
    : { source: read.provenance.source, observedAt: read.provenance.observedAt };
  return { status: read.status, message: read.message, provenance };
}

export function InvestigationsPage({ route, navigate, readInvestigations }: InvestigationsPageProps) {
  const isCase = route.screenId === "investigations.case";
  const caseId = isCase ? route.params.caseId : undefined;
  const [live, setLive] = useState<LiveState>(null);
  // Explicit retry for the unavailable state: a nonce refetch, never an
  // automatic replay.
  const [retryNonce, setRetryNonce] = useState(0);

  // Cross-tab sign-out fence: a signout-started notification from another
  // tab clears the loaded rows/record immediately and voids any in-flight
  // read, so already-loaded investigation data does not stay visible after
  // the session ended elsewhere. The next navigation refetches through the
  // session manager, which fails reads closed until a revalidate.
  const signedOut = useRef(false);

  useEffect(() => {
    if (!readInvestigations) return;
    let cancelled = false;
    // Each effect run (route change, retry) starts from the current auth
    // state — the previous run's pending read is cancelled by this effect's
    // own cleanup — so the one-way signedOut latch only needs to void
    // outcomes of reads in flight when the sign-out arrived.
    signedOut.current = false;
    const request: LiveRequest = isCase ? { kind: "case", caseId: caseId ?? "" } : { kind: "list" };
    const apply = (read: InvestigationsListRead | InvestigationCaseRead | null) => {
      if (!cancelled && !signedOut.current) setLive({ request, read });
    };
    if (isCase) {
      apply(null);
      readInvestigations.readCase(caseId ?? "").then(apply).catch(() => {
        apply({ status: "unavailable", message: "The recorded-case read failed." });
      });
    } else {
      apply(null);
      readInvestigations.readList().then(apply).catch(() => {
        apply({ status: "unavailable", message: "The recorded-investigations read failed." });
      });
    }
    return () => {
      cancelled = true;
    };
  }, [readInvestigations, isCase, caseId, retryNonce]);

  useEffect(() => {
    if (!readInvestigations) return;
    // The handler captures the current request shape; the effect resubscribes
    // on route change so it never stores an outcome for a stale route.
    const request: LiveRequest = isCase ? { kind: "case", caseId: caseId ?? "" } : { kind: "list" };
    return subscribeAuthLifecycleNotifications((notification) => {
      if (notification?.action === "signout-started") {
        signedOut.current = true;
        // Store a data-free forbidden outcome for the current request: the
        // screen shows the honest denied state (with its exits) instead of a
        // stuck Loading, and the latch still voids any in-flight read.
        setLive({ request, read: { status: "forbidden", message: "Authentication is required for investigation reads." } });
        return;
      }
      // A malformed cross-tab payload (undefined) is not a revalidate.
      if (notification === undefined) return;
      // A well-formed revalidate may carry a principal change — the chat
      // re-verifies and notifies without a signout — so retained data may
      // belong to a previous principal. Refetch: the session manager retires
      // its client on revalidate, so the next read uses the current
      // principal's credentials and the server's authorization; the previous
      // principal's data is replaced, never retained.
      setRetryNonce((nonce) => nonce + 1);
    });
  }, [readInvestigations, isCase, caseId]);

  if (!readInvestigations) {
    // Clearly-separated runtime fallback (kubernaut#2757): synthetic-labeled,
    // fail-closed, never presented as live. Internal fixture navigation only.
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
      : live.request.kind === "list");
  const current = sameRequest ? live.read : null;
  const state = liveReadState(current);
  // Narrow the union: only the list read carries rows.
  const listRead = current !== null && "rows" in current ? current : null;
  const caseRead = current !== null && "record" in current ? current : null;
  const heading = screenHeadings[route.screenId] ?? route.screenId;
  const onRetry = state.status === "unavailable" ? () => setRetryNonce((nonce) => nonce + 1) : undefined;

  return (
    <section className="kn-console-screen kn-investigations-live" data-live="true" data-screen={route.screenId}>
      <h1>{heading}</h1>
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
      <ReadStatePanel state={state} label="Investigation" onRetry={onRetry}>
        {isCase ? (
          caseRead?.record ? (
            <div className="kn-inv-case">
              <p>RR ID: {caseRead.record.id}</p>
              <p>Recorded lifecycle: <PhaseValue phase={caseRead.record.phase} /></p>
              <p>Server-selected namespace: {caseRead.record.namespace ?? "Not supplied"}</p>
              <p>RCA target: {caseRead.record.targetKind && caseRead.record.targetName ? `${caseRead.record.targetKind}/${caseRead.record.targetName}` : caseRead.record.targetKind ?? caseRead.record.targetName ?? "Not supplied"}</p>
              <NotSupplied what="Original alert scope" />
              <NotSupplied what="Recorded lifecycle history and attribution" />
              {/* RAR-scoped related-record projection: cut from kubernaut#2757's
                  slice (no bounded read path); tracked via the #2565/#2589
                  follow-ups, not #2757. */}
              <NotSupplied what="Related records" issue="kubernaut#2565/#2589 follow-ups" />
              <p role="note">No verified existing-workspace relationship is supplied by this read; no workspace can be opened.</p>
            </div>
          ) : null
        ) : (
          listRead?.rows ? (
            <>
              <p>Loaded cases: {listRead.rows.length}</p>
              <p className="kn-inv-loaded-note">This is one loaded page of authorized rows, not a total; no paging contract exists yet ({INVESTIGATIONS_UPSTREAM_ISSUE}).</p>
              <div className="kn-inv-table-scroll">
                <table>
                  <thead>
                    <tr><th>Case</th><th>RCA target</th><th>Recorded lifecycle</th><th>Actions</th></tr>
                  </thead>
                  <tbody>
                    {listRead.rows.map((row) => (
                      <tr key={row.id}>
                        <th scope="row">{row.id}</th>
                        <td>{row.targetKind && row.targetName ? `${row.targetKind}/${row.targetName}` : row.targetKind ?? row.targetName ?? "Not supplied"}</td>
                        <td><span className="kn-inv-phase"><PhaseValue phase={row.phase} /></span></td>
                        <td>
                          <div className="kn-inv-actions">
                            <button type="button" onClick={() => navigate(caseRoute(row.id))}>Open case {row.id}</button>
                          </div>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
              <NotSupplied what="Per-case alert scope" />
            </>
          ) : null
        )}
      </ReadStatePanel>
    </section>
  );
}
