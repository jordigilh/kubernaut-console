// Production Overview screen for kubernaut-console #171 (remaining scope).
//
// Presents the operational Overview at the production /overview route under
// the #171 screen contract: "Loaded authorized attention/recorded work;
// topology-specific registry/inventory links, explicit freshness and
// completeness. No invented dashboard aggregate, live capacity, success-rate
// trend, fleet health or urgency count."
//
// No upstream overview read contract exists (preflight 2026-12-08; the fleet
// Overview projection is tracked in kubernaut#857 and is open), so this
// screen wires a host-injected read seam and fails closed with the honest
// pending-upstream-contract reason — never a fixture presentation, never an
// invented live API, never counts/KPI/health claims. When a host supplies a
// qualified read, every state renders through the shared ConsoleReadState
// vocabulary with provenance on data-bearing statuses (AU-6), and
// forbidden/missing/unavailable/empty withhold all attention data (AC-6).
// The pending-contract note renders only while no read is wired — never
// alongside live data.
//
// Honesty rules:
// - presentation gate (N03): without the overview entry the reader never
//   fires and the screen renders its honest denied state; `access` is
//   presentation visibility only — authorization stays host/server-side;
// - attention records render verbatim with explicit not-recorded markers; a
//   case link navigates to the exact recorded case identity only — the
//   console never invents a case or workspace relationship for a historical
//   record;
// - the explore surface is navigation, not data: managed resources whenever
//   granted; clusters only for an authoritative fleet topology; unknown
//   names its unknown availability; local mode (no cluster_id anywhere,
//   DD-AF-022 v2) never fabricates cluster context;
// - retry exists only for a service-declared unavailable read; the
//   pending-contract state has nothing to retry;
// - the session fence above this screen (ConsoleApp #249/#252) withdraws the
//   reader while the session is unverified and remounts on a session
//   generation change.

import { useState } from "react";
import { ReadStatePanel } from "./foundation";
import { formatConsoleRoute, type ConsoleRoute } from "./routes";
import { screenHeadings } from "./screen-content";
import { useReadOutcome } from "./use-read-outcome";
import { plainClick } from "./plain-click";
import { validCaseReference } from "./investigations-read";
import {
  OVERVIEW_PENDING_CONTRACT_MESSAGE,
  OVERVIEW_UPSTREAM_ISSUE,
  OVERVIEW_FLEET_COORDINATION_ISSUE,
  type OverviewAttentionRecord,
  type OverviewReadOutcome,
} from "./overview-read";
import type { NavigationId, Topology } from "./registry";

export interface OverviewPageProps {
  route: ConsoleRoute;
  access: readonly NavigationId[];
  navigate: (path: string) => void;
  /** Authoritative deployment topology (#226 gate); never cluster counts. */
  topology: Topology;
  /**
   * Host-supplied qualified overview read; absent ⇒ the honest
   * pending-upstream-contract state. No adapter ships with the console
   * because no upstream contract exists (kubernaut#857).
   */
  readOverview?: () => Promise<OverviewReadOutcome>;
}

function AttentionLink({ record, navigate }: { record: OverviewAttentionRecord; navigate: (path: string) => void }) {
  // Exact-identity rule: a caseId outside the shared remediation-case
  // identifier shape (investigations-read's validCaseReference, trim-then-
  // validate parity with the case reads) renders no link rather than a route
  // to some other record.
  const caseId = record.caseId?.trim();
  if (!caseId || !validCaseReference(caseId)) return null;
  const path = formatConsoleRoute("investigations.case", { caseId });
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
      Open case {caseId}
    </a>
  );
}

function AttentionList({ records, navigate, caseLinksAllowed }: { records: readonly OverviewAttentionRecord[]; navigate: (path: string) => void; caseLinksAllowed: boolean }) {
  if (records.length === 0) {
    // A server-declared data-bearing status with no attention records is an
    // honest empty attention list, not a missing read.
    return <p>No recorded attention supplied.</p>;
  }
  return (
    <ul className="kn-overview-attention">
      {records.map((record) => (
        <li key={record.id}>
          <p>{record.summary}</p>
          <p>Recorded: {record.recordedAt && record.recordedAt.trim() ? record.recordedAt : "Not recorded"}</p>
          {/* Presentation consistency (N03): the exact-identity case link
              renders only when the investigations section is in this
              console's presentation scope; the target screen still fails
              closed on its own reads either way. */}
          {caseLinksAllowed && <AttentionLink record={record} navigate={navigate} />}
        </li>
      ))}
    </ul>
  );
}

export function OverviewScreen({ route, access, navigate, topology, readOverview }: OverviewPageProps) {
  void route; // No route parameters.
  // Presentation gate (N03): `access` is presentation visibility only, never
  // authorization — the capability boundary stays host/server-side. Without
  // the overview entry the screen suppresses its reader and links and renders
  // the honest denied state, so an unlisted reader performs no host reads.
  const granted = access.includes("overview");
  const [retryNonce, setRetryNonce] = useState(0);
  const outcome = useReadOutcome(granted ? readOverview : undefined, retryNonce);
  if (!granted) {
    return (
      <section
        className="kn-console-screen kn-overview"
        data-screen="overview"
        data-live={readOverview !== undefined ? "true" : undefined}
        data-not-live={readOverview === undefined ? "true" : undefined}
      >
        <h1>{screenHeadings.overview}</h1>
        <ReadStatePanel label="Recorded attention" state={{ status: "forbidden", message: "The overview area is not available." }}>
          {null}
        </ReadStatePanel>
      </section>
    );
  }
  const effective: OverviewReadOutcome = readOverview === undefined
    // No qualified read contract exists: the honest pending state, with no
    // retry (nothing is wired to retry against) and no data.
    ? { status: "unavailable", message: OVERVIEW_PENDING_CONTRACT_MESSAGE }
    : outcome;
  const data = effective.attention;
  // data-live semantics (investigations-page precedent): "a host read is
  // wired for this screen", NOT "data is live right now" — while the session
  // fence withdraws a wired read the screen honestly renders its denied
  // state under this attribute.
  return (
    <section
      className="kn-console-screen kn-overview"
      data-screen="overview"
      data-live={readOverview !== undefined ? "true" : undefined}
      data-not-live={readOverview === undefined ? "true" : undefined}
    >
      <h1>{screenHeadings.overview}</h1>
      <p>Recorded attention and inventory context for this console. No dashboard aggregate, live capacity, success-rate trend, fleet health or urgency count is presented.</p>
      <ReadStatePanel
        label="Recorded attention"
        state={effective}
        onRetry={effective.status === "unavailable" && readOverview !== undefined ? () => setRetryNonce((nonce) => nonce + 1) : undefined}
      >
        {effective.status === "ready" || effective.status === "partial" || effective.status === "stale"
          ? data !== undefined
            ? <AttentionList records={data} navigate={navigate} caseLinksAllowed={access.includes("investigations")} />
            // A data-bearing status whose outcome omitted the attention
            // array entirely is not an authoritative empty list: an
            // explicit not-supplied marker, never a blank panel and never
            // a fabricated "no attention".
            : <p role="note" className="kn-overview-not-supplied">Attention not supplied by this read.</p>
          : null}
      </ReadStatePanel>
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
        {readOverview === undefined && (
          <p role="note" className="kn-overview-not-live-note">
            No qualified overview read exists yet; the read projection is tracked in{" "}
            {OVERVIEW_UPSTREAM_ISSUE} and fleet Overview scope is coordinated with{" "}
            {OVERVIEW_FLEET_COORDINATION_ISSUE} (fleet-dashboard requirements, not a console read
            projection). No qualified overview read is wired in this host.
          </p>
        )}
      </section>
    </section>
  );
}
