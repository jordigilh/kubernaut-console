// Production Overview screen for kubernaut-console #171 (remaining scope).
//
// COMPOSITION design (design ruling 2026-12-08, decision N05): the Overview
// presents recorded work by consuming the existing qualified per-surface
// reads — no dedicated overview aggregate API (a duplicate/derivable
// endpoint was rejected upstream, kubernaut#2813 closed not-planned; the
// fleet-dashboard epic kubernaut#857 is deprecated). The first tile is the
// recorded remediation work read: the kubernaut#2763 case-list read through
// the SAME host-injected investigations service the /investigations screens
// use, rendered verbatim with its own provenance and read state.
//
// Honesty rules (#171 acceptance):
// - the loaded page is never a total; has_more renders an explicit
//   more-may-exist note with the route to the full list screen — no count,
//   no KPI, no fleet-health or urgency claim anywhere;
// - no client-side "attention" filtering: recorded work renders as
//   recorded, each row with its server-supplied phase and alert summary;
// - exact-identity case links only (shared validCaseReference guard);
//   never an invented workspace relationship;
// - presentation gate (N03): `access` is presentation visibility only —
//   authorization stays host/server-side; without the overview entry the
//   reader never fires;
// - forbidden/missing/unavailable/empty withhold all row data (AC-6);
//   provenance renders only on data-bearing statuses (AU-6);
// - retry is offered only while a host service is wired, and only for
//   unavailable outcomes — service-declared or a failed read (an explicit,
//   user-initiated refetch, matching the cross-screen investigations and
//   settings contract; #171's no-replay rule concerns write results, not
//   reads). Denied and missing never retry, and no service means nothing
//   to retry against;
// - without a host-supplied service the screen keeps the honest
//   not-live-ready state — never a fixture presentation;
// - the session fence above this screen (the service-level
//   investigations auth fence plus the #249/#252 remount) governs the read.

import { useEffect, useMemo, useState } from "react";
import { ReadStatePanel } from "./foundation";
import { formatConsoleRoute, type ConsoleRoute } from "./routes";
import { screenHeadings } from "./screen-content";
import { useReadOutcome } from "./use-read-outcome";
import { plainClick } from "./plain-click";
import { validCaseReference, type InvestigationListRead, type InvestigationCaseRow, type InvestigationsReadService } from "./investigations-read";
import { subscribeAuthLifecycleNotifications } from "../lib/auth-notifications";
import type { NavigationId, Topology } from "./registry";
import "./overview-page.css";

/** Data-free denied outcome shown immediately on a cross-tab sign-out. */
const SIGNOUT_DENIED: InvestigationListRead = {
  status: "forbidden",
  message: "Authentication is required; no recorded work is shown.",
};

export interface OverviewPageProps {
  route: ConsoleRoute;
  access: readonly NavigationId[];
  navigate: (path: string) => void;
  /** Authoritative deployment topology (#226 gate); never cluster counts. */
  topology: Topology;
  /**
   * Host-supplied investigations read service (#171, kubernaut#2763): the
   * recorded-work tile consumes its list read. Absent ⇒ the honest
   * not-live-ready state. The service carries its own auth-lifecycle fence.
   */
  readInvestigations?: InvestigationsReadService;
}

function AttentionLink({ row, navigate }: { row: InvestigationCaseRow; navigate: (path: string) => void }) {
  // Exact-identity rule: a case id outside the shared remediation-case
  // identifier shape renders no link rather than a route to some other
  // record.
  const id = row.id?.trim();
  if (!id || !validCaseReference(id)) return null;
  const path = formatConsoleRoute("investigations.case", { caseId: id });
  return (
    <a
      href={path}
      onClick={(event) => {
        if (plainClick(event)) {
          event.preventDefault();
          navigate(path);
        }
      }}
    >
      Open case {id}
    </a>
  );
}

function WorkRow({ row, navigate, caseLinksAllowed }: { row: InvestigationCaseRow; navigate: (path: string) => void; caseLinksAllowed: boolean }) {
  // Verbatim server fields with explicit not-recorded markers; the console
  // adds nothing and filters nothing (no client-side attention semantics).
  const alert = [row.alert.signalName?.trim() ? row.alert.signalName : "Not recorded", row.alert.severity, row.alert.signalType]
    .filter(Boolean).join(" · ");
  return (
    <li>
      <p>{alert}</p>
      <p>RCA target: {row.target ?? "Not supplied"}</p>
      <p>Recorded lifecycle: {row.phase && row.phase.trim() ? row.phase : "Not yet recorded"}</p>
      <p>Recorded: {row.startedAt && row.startedAt.trim() ? row.startedAt : "Not recorded"}</p>
      {/* Presentation consistency (N03): the exact-identity case link
          renders only when the investigations section is in this console's
          presentation scope; the target screen still fails closed on its
          own reads either way. */}
      {caseLinksAllowed && <AttentionLink row={row} navigate={navigate} />}
    </li>
  );
}

export function OverviewScreen({ route, access, navigate, topology, readInvestigations }: OverviewPageProps) {
  void route; // No route parameters.
  // Presentation gate (N03): without the overview entry the reader never
  // fires and the screen renders its honest denied state.
  const granted = access.includes("overview");
  const [retryNonce, setRetryNonce] = useState(0);
  // Cross-tab sign-out fence: the service-level fence only denies NEW reads,
  // so the tile carries its own subscription (the same pattern as the
  // investigations screens) — a signout-started notification immediately
  // swaps the presentation to a data-free denied outcome, so prior-session
  // rows never linger; a revalidate notification (possible principal
  // change) clears synchronously and refetches under the current
  // credentials.
  const [deniedAfterSignout, setDeniedAfterSignout] = useState(false);
  useEffect(() => {
    if (!readInvestigations) return;
    return subscribeAuthLifecycleNotifications((notification) => {
      if (notification?.action === "signout-started") {
        setDeniedAfterSignout(true);
        return;
      }
      // A malformed cross-tab payload (undefined) is not a revalidate.
      if (notification === undefined) return;
      // Clear synchronously (useReadOutcome's nonce guard returns loading
      // for the superseded outcome on the very next render) and refetch.
      setDeniedAfterSignout(false);
      setRetryNonce((nonce) => nonce + 1);
    });
  }, [readInvestigations]);
  // Stable read identity per service (useReadOutcome keys its lifecycle on
  // the function reference): memoized so unrelated re-renders never reset
  // the tile to loading.
  const readList = useMemo(
    () => (granted && readInvestigations ? () => readInvestigations.readList() : undefined),
    [granted, readInvestigations],
  );
  const fetched = useReadOutcome(readList, retryNonce);
  // A cross-tab sign-out swaps the presentation to this data-free denied
  // outcome immediately — the service fence only denies new reads, so
  // already-rendered rows must be withdrawn here (AC-6).
  const outcome = deniedAfterSignout ? SIGNOUT_DENIED : fetched;
  if (!granted) {
    return (
      <section className="kn-console-screen kn-overview" data-screen="overview" data-not-live="true">
        <h1>{screenHeadings.overview}</h1>
        <ReadStatePanel label="Recorded remediation work" state={{ status: "forbidden", message: "The overview area is not available." }}>
          {null}
        </ReadStatePanel>
      </section>
    );
  }
  const rows = readInvestigations === undefined ? undefined : outcome.rows;
  // ReadStatePanel renders children only for ready/partial/stale; "empty" is
  // its own no-results state with no children.
  const dataBearing = outcome.status === "ready" || outcome.status === "partial" || outcome.status === "stale";
  return (
    <section
      className="kn-console-screen kn-overview"
      data-screen="overview"
      data-live={readInvestigations !== undefined ? "true" : undefined}
      data-not-live={readInvestigations === undefined ? "true" : undefined}
    >
      <h1>{screenHeadings.overview}</h1>
      <p>Recorded attention and inventory context for this console, composed from the qualified per-surface reads. No dashboard aggregate, live capacity, success-rate trend, fleet health or urgency count is presented.</p>
      {readInvestigations === undefined ? (
        // No host service: the honest not-live-ready state. Nothing is wired
        // to retry against, so no retry affordance renders.
        <ReadStatePanel
          label="Recorded remediation work"
          state={{ status: "unavailable", message: "Live recorded-work reads are not wired in this host. The overview composes the existing per-surface reads; until a host wires them, no live data is presented (tracked in kubernaut-console#171)." }}
        >
          {null}
        </ReadStatePanel>
      ) : (
        <>
          <ReadStatePanel
            label="Recorded remediation work"
            state={outcome}
            onRetry={outcome.status === "unavailable" ? () => setRetryNonce((nonce) => nonce + 1) : undefined}
          >
            {dataBearing && (rows === undefined || rows.length === 0
              ? <p>No recorded remediation work supplied.</p>
              : <>
                  <ul className="kn-overview-attention">
                    {rows.map((row, index) => (
                      // Index-qualified key: the server owns id stability,
                      // and a duplicated id must not misassociate rows.
                      <WorkRow key={`${row.id}#${index}`} row={row} navigate={navigate} caseLinksAllowed={access.includes("investigations")} />
                    ))}
                  </ul>
                  {outcome.hasMore
                    ? <p className="kn-overview-loaded-note">More recorded work may exist — this is the loaded page, not a total; no count is fabricated.</p>
                    : <p className="kn-overview-loaded-note">This is the loaded page of authorized rows, not a total; no paging total exists.</p>}
                </>
            )}
          </ReadStatePanel>
          {/* Presentation consistency (N03): like the row-level case links,
              the full-list route renders only when the investigations
              section is in this console's presentation scope. */}
          {access.includes("investigations") && (
            <p>
              <a
                href={formatConsoleRoute("investigations.list")}
                onClick={(event) => {
                  if (plainClick(event)) {
                    event.preventDefault();
                    navigate(formatConsoleRoute("investigations.list"));
                  }
                }}
              >
                Open investigations
              </a>
            </p>
          )}
        </>
      )}
      <section className="kn-overview-explore" aria-label="Explore scope">
        <h2>Explore scope</h2>
        {access.includes("resources") && (
          <p>
            <a
              href={formatConsoleRoute("resources.list")}
              onClick={(event) => {
                if (plainClick(event)) {
                  event.preventDefault();
                  navigate(formatConsoleRoute("resources.list"));
                }
              }}
            >
              Open managed resources
            </a>
          </p>
        )}
        {topology === "fleet" && access.includes("clusters") && (
          <p>
            <a
              href={formatConsoleRoute("clusters.list")}
              onClick={(event) => {
                if (plainClick(event)) {
                  event.preventDefault();
                  navigate(formatConsoleRoute("clusters.list"));
                }
              }}
            >
              Open clusters
            </a>
          </p>
        )}
        {topology === "unknown" && <p>Fleet registry availability: unknown</p>}
        {topology === "local" && <p>Fleet registry: not applicable in local mode; this deployment manages the hub cluster only.</p>}
        <p role="note" className="kn-overview-not-live-note">
          Links above are navigation only and carry no live data of their own.
        </p>
        {readInvestigations === undefined && (
          <p role="note" className="kn-overview-not-live-note">
            The overview composes the existing per-surface reads (tracked in kubernaut-console#171); no qualified
            read is wired in this host.
          </p>
        )}
      </section>
    </section>
  );
}
