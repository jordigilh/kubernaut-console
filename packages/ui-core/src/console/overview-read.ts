// Console-side seam types for the operational Overview read of #171's
// remaining scope. NO ADAPTER EXISTS HERE, DELIBERATELY: the preflight
// (2026-12-08, recorded in docs/tests/171/OVERVIEW_IMPLEMENTATION_PLAN.md)
// found no upstream overview/summary/aggregate read contract — the complete
// kubernaut main console read surface is policies/context, policy scope,
// managed resources, workflows, audit lifecycle, clusters, remediation cases
// and executions. The fleet Overview dashboard (KPI cards, cluster health
// grid, aggregated metrics) is tracked in kubernaut#857 and is open.
//
// Until that contract lands, the Overview screen mounts at its production
// route with the honest pending-upstream-contract state: no fixture
// presentation, no invented live API, no counts, no KPI or fleet-health
// claims. These types define the host-injected read-service seam so a host
// that later supplies a qualified projection can wire it without screen
// changes; the shape is conservative and awaits the upstream contract —
// supplying it is a host-side contract decision, never a console-side
// invention.

import type { ConsoleReadState } from "./foundation";

/** Open tracker for the overview read work: composing existing per-surface reads. */
export const OVERVIEW_UPSTREAM_ISSUE = "kubernaut-console#171";

/**
 * The honest message rendered when no qualified overview read exists. Names
 * the open tracker; never claims unavailable data is merely empty. The
 * delivery design is composition: the overview presents recorded work by
 * consuming the existing qualified per-surface reads (remediation cases,
 * managed resources, …), each tile honoring its own capability — no new
 * duplicate aggregate API upstream (kubernaut#2813 was rejected on those
 * grounds; the fleet-dashboard epic kubernaut#857 is deprecated).
 */
export const OVERVIEW_PENDING_CONTRACT_MESSAGE =
  "No qualified overview read is wired yet — the operational overview stays unavailable " +
  "(tracked in " + OVERVIEW_UPSTREAM_ISSUE + ": the overview will compose the existing per-surface reads). " +
  "No dashboard aggregate, KPI or fleet-health claim is authorized.";

/** One recorded attention item exactly as a qualified host read supplied it. */
export interface OverviewAttentionRecord {
  /** Stable record identity; rendered verbatim, never a link by itself. */
  id: string;
  /** Sanitized recorded summary; the console adds nothing to it. */
  summary: string;
  /** When the attention was recorded; absent renders "Not recorded". */
  recordedAt?: string;
  /**
   * Exact remediation-case identity when the host read recorded one. Direct
   * navigation only — the console never infers a case (and never a workspace)
   * relationship for a historical record.
   */
  caseId?: string;
}

/**
 * Outcome of a host-supplied overview read. `attention` renders only on the
 * data-bearing statuses (ready/partial/stale); forbidden, missing,
 * unavailable and empty withhold all attention data. No count, total or
 * aggregate field exists by design: #171 forbids counts without an
 * authoritative projection.
 */
export interface OverviewReadOutcome extends ConsoleReadState {
  attention?: readonly OverviewAttentionRecord[];
}
