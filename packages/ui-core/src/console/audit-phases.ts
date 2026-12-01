// Lifecycle-phase vocabulary for remediation audit reconstruction (#114).
//
// The phase names are the upstream `kubernaut_get_audit_trail` grouping
// vocabulary, verbatim (kubernaut pkg/apifrontend/tools/audit_phase_mapping.go),
// so a future qualified live read maps without re-learning phases. Events with
// an absent or unrecognized phase group under "Other" — the upstream fallback —
// never under an invented phase.

export const auditPhaseOrder = [
  "Signal Processing",
  "Triage",
  "RR Creation",
  "Investigation",
  "Workflow Discovery",
  "Approval",
  "Execution",
  "Effectiveness",
  "Other",
] as const;

export type AuditPhase = (typeof auditPhaseOrder)[number];

/** Minimal structural shape so fixture records and injected reads both group. */
export interface PhaseGroupedEvent {
  phase?: string;
  time: string;
}

export interface AuditPhaseGroup<Event extends PhaseGroupedEvent> {
  phase: AuditPhase;
  /** Newest-first within the group (screen-contracts.md). */
  events: readonly Event[];
}

function normalizePhase(phase: string | undefined): AuditPhase {
  return (auditPhaseOrder as readonly string[]).includes(phase ?? "") ? (phase as AuditPhase) : "Other";
}

/**
 * Group sanitized audit events by lifecycle phase in canonical phase order,
 * newest-first within each phase. Phases with no recorded events are omitted
 * (recorded evidence only; no phase fabrication).
 */
export function groupAuditEventsByPhase<Event extends PhaseGroupedEvent>(
  events: readonly Event[],
): AuditPhaseGroup<Event>[] {
  const groups = new Map<AuditPhase, Event[]>();
  for (const event of events) {
    const phase = normalizePhase(event.phase);
    const group = groups.get(phase) ?? [];
    group.push(event);
    groups.set(phase, group);
  }
  return auditPhaseOrder
    .filter((phase) => groups.has(phase))
    .map((phase) => ({
      phase,
      events: (groups.get(phase) ?? []).slice().sort((a, b) => b.time.localeCompare(a.time)),
    }));
}
