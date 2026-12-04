/** Synthetic, sanitized presentation records; not upstream schemas or grants. */
export interface GovernancePolicy {
  id: string; scope: string; owner?: string; configReference?: string;
  /** Rego engine this entry represents (two-engine policy-context model). */
  engine?: string; file?: string;
  currentRevision?: string; currentThreshold?: string;
  historical: { revision?: string; hash?: string; rules?: string; decision?: string };
}
export interface GovernanceScopeRule {
  id: string; scope: string; resource: string; namespace: string | null;
  resourceLabel?: boolean; namespaceLabel?: boolean; effective: string; provenance: string;
}
export interface GovernanceCase { id: string; scope: string }
export interface GovernanceEvent {
  id: string; scope: string; caseId: string; version: string; time: string;
  category: string; action: string; outcome: string;
  actor: { kind: "service" | "human"; name: string }; initiator?: string; reviewer?: string;
  reason?: string; policy?: string; resource?: string;
  /** Correlation ID binding the event to one remediation lifecycle (BR-AUDIT-005). */
  correlationId?: string;
  /** Upstream lifecycle-phase vocabulary (see audit-phases.ts). */
  phase?: string;
}
export interface GovernanceSetting { id: string; scope: string; owner: string; value?: string }
export interface GovernanceFixtureData {
  scope: string; source: string; observedAt?: string; completeness: string; retention: string;
  policies: readonly GovernancePolicy[]; rules: readonly GovernanceScopeRule[];
  cases: readonly GovernanceCase[]; events: readonly GovernanceEvent[]; settings: readonly GovernanceSetting[];
}

export const governanceFixtures: GovernanceFixtureData = {
  scope: "fixture-scope-a", source: "Synthetic governance fixture", observedAt: "2026-01-01T00:00:00Z", completeness: "Partial loaded fixture", retention: "Not supplied",
  // Two-engine policy-context model (#173): AIAnalysis decides auto-execute
  // vs human review (approval.rego, confidence threshold); SignalProcessing
  // decides enrichment/categorization/workflow labels (policy.rego, no
  // threshold). Historical evaluation stays separate from current values.
  policies: [
    { id: "aianalysis-fixture", scope: "fixture-scope-a", engine: "AIAnalysis", file: "approval.rego", owner: "Operator", configReference: "ConfigMap aianalysis-policies · key approval.rego", currentRevision: "sha256:aia-current-fixture", currentThreshold: "0.80 · confidence", historical: { revision: "sha256:aia-recorded-fixture", rules: "low-confidence; gitops-target", decision: "Human review required (RAR)" } },
    { id: "signalprocessing-fixture", scope: "fixture-scope-a", engine: "SignalProcessing", file: "policy.rego", owner: "Operator", configReference: "ConfigMap signalprocessing-config · key policy.rego", currentRevision: "sha256:sp-current-fixture", historical: { rules: "category-oom; workflow-label-gitops", decision: "Enriched · workflow labels assigned" } },
  ],
  rules: [
    { id: "scope-override", scope: "fixture-scope-a", resource: "excluded-example", namespace: "payments", resourceLabel: false, namespaceLabel: true, effective: "Excluded", provenance: "Explicit resource false overrides namespace" },
    { id: "scope-inherited", scope: "fixture-scope-a", resource: "checkout", namespace: "payments", namespaceLabel: true, effective: "Included", provenance: "Namespace inheritance" },
    { id: "scope-cluster", scope: "fixture-scope-a", resource: "node-example", namespace: null, resourceLabel: true, effective: "Included", provenance: "Resource label; no namespace inheritance" },
  ],
  cases: [
    { id: "case-fixture-1", scope: "fixture-scope-a" },
    { id: "case-lifecycle-1", scope: "fixture-scope-a" },
  ],
  events: [
    { id: "event-fixture-1", scope: "fixture-scope-a", caseId: "case-fixture-1", version: "fixture-v1", time: "2026-01-01T00:00:00Z", category: "approval", action: "decision", outcome: "recorded", actor: { kind: "service", name: "fixture-service" }, initiator: "fixture-initiator", reviewer: "fixture-reviewer", resource: "checkout" },
    // One complete synthetic remediation lifecycle by correlation ID (#114):
    // every phase of the upstream vocabulary, exactly one case, human actor on
    // the approval decision. Notification has no dedicated upstream phase and
    // is recorded under "Other" honestly.
    { id: "event-lc-signal", scope: "fixture-scope-a", caseId: "case-lifecycle-1", correlationId: "corr-remediation-042", phase: "Signal Processing", version: "fixture-v1", time: "2026-02-01T09:00:00Z", category: "signal", action: "signal.received", outcome: "recorded", actor: { kind: "service", name: "fixture-signal-collector" }, resource: "checkout" },
    { id: "event-lc-triage", scope: "fixture-scope-a", caseId: "case-lifecycle-1", correlationId: "corr-remediation-042", phase: "Triage", version: "fixture-v1", time: "2026-02-01T09:01:00Z", category: "triage", action: "triage.classified", outcome: "recorded", actor: { kind: "service", name: "fixture-triage-service" }, resource: "checkout" },
    { id: "event-lc-rr", scope: "fixture-scope-a", caseId: "case-lifecycle-1", correlationId: "corr-remediation-042", phase: "RR Creation", version: "fixture-v1", time: "2026-02-01T09:02:00Z", category: "remediation", action: "remediation_request.created", outcome: "recorded", actor: { kind: "service", name: "fixture-orchestrator-service" }, resource: "checkout" },
    { id: "event-lc-analysis", scope: "fixture-scope-a", caseId: "case-lifecycle-1", correlationId: "corr-remediation-042", phase: "Investigation", version: "fixture-v1", time: "2026-02-01T09:05:00Z", category: "analysis", action: "analysis.completed", outcome: "recorded", actor: { kind: "service", name: "fixture-analysis-service" }, resource: "checkout" },
    { id: "event-lc-findings", scope: "fixture-scope-a", caseId: "case-lifecycle-1", correlationId: "corr-remediation-042", phase: "Investigation", version: "fixture-v1", time: "2026-02-01T09:06:00Z", category: "analysis", action: "analysis.findings_recorded", outcome: "recorded", actor: { kind: "service", name: "fixture-analysis-service" }, resource: "checkout" },
    { id: "event-lc-selection", scope: "fixture-scope-a", caseId: "case-lifecycle-1", correlationId: "corr-remediation-042", phase: "Workflow Discovery", version: "fixture-v1", time: "2026-02-01T09:07:00Z", category: "workflow", action: "workflow.selected", outcome: "recorded", actor: { kind: "service", name: "fixture-discovery-service" }, resource: "checkout" },
    { id: "event-lc-approval", scope: "fixture-scope-a", caseId: "case-lifecycle-1", correlationId: "corr-remediation-042", phase: "Approval", version: "fixture-v1", time: "2026-02-01T09:10:00Z", category: "approval", action: "approval.decided", outcome: "approved", actor: { kind: "human", name: "fixture-operator-b" }, initiator: "fixture-initiator-a", reviewer: "fixture-operator-b", reason: "Recorded approval rationale", policy: "aianalysis-fixture", resource: "checkout" },
    { id: "event-lc-execution", scope: "fixture-scope-a", caseId: "case-lifecycle-1", correlationId: "corr-remediation-042", phase: "Execution", version: "fixture-v1", time: "2026-02-01T09:12:00Z", category: "execution", action: "workflow.executed", outcome: "recorded", actor: { kind: "service", name: "fixture-executor-service" }, resource: "checkout" },
    { id: "event-lc-effectiveness", scope: "fixture-scope-a", caseId: "case-lifecycle-1", correlationId: "corr-remediation-042", phase: "Effectiveness", version: "fixture-v1", time: "2026-02-01T09:20:00Z", category: "verification", action: "effectiveness.verified", outcome: "recorded", actor: { kind: "service", name: "fixture-verification-service" }, resource: "checkout" },
    { id: "event-lc-notification", scope: "fixture-scope-a", caseId: "case-lifecycle-1", correlationId: "corr-remediation-042", phase: "Other", version: "fixture-v1", time: "2026-02-01T09:21:00Z", category: "notification", action: "notification.delivered", outcome: "recorded", actor: { kind: "service", name: "fixture-notification-service" }, resource: "checkout" },
  ],
  settings: [{ id: "platform-fixture", scope: "fixture-scope-a", owner: "Operator / GitOps", value: "Not recorded" }, { id: "access-fixture", scope: "fixture-scope-a", owner: "Trusted host access context" }],
};

const valid = (value: string) => Boolean(value.trim());
function unique<T extends { id: string; scope: string }>(data: GovernanceFixtureData, scope: string, id: string, items: readonly T[]): T | undefined {
  if (!valid(scope) || scope !== data.scope || !valid(id)) return undefined;
  const matches = items.filter((item) => item.id === id);
  return matches.length === 1 && matches[0].scope === scope ? matches[0] : undefined;
}
export const findGovernancePolicy = (data: GovernanceFixtureData, scope: string, id: string) => unique(data, scope, id, data.policies);
export const findGovernanceSetting = (data: GovernanceFixtureData, scope: string, id: string) => unique(data, scope, id, data.settings);
export const findGovernanceCase = (data: GovernanceFixtureData, scope: string, id: string) => unique(data, scope, id, data.cases);
export const findGovernanceRule = (data: GovernanceFixtureData, scope: string, id: string) => unique(data, scope, id, data.rules);
export function findGovernanceEvent(data: GovernanceFixtureData, scope: string, id: string, caseId?: string): GovernanceEvent | undefined {
  const event = unique(data, scope, id, data.events);
  if (!event || !findGovernanceCase(data, scope, event.caseId) || (caseId !== undefined && (caseId !== event.caseId || !findGovernanceCase(data, scope, caseId)))) return undefined;
  return event;
}

export interface GovernanceLifecycle {
  correlationId: string;
  caseId: string;
  /** Newest-first (screen-contracts.md). */
  events: readonly GovernanceEvent[];
}

/**
 * Resolve a complete remediation lifecycle by correlation ID (#114, BR-AUDIT-005).
 * A correlation ID resolves iff every event carrying it resolves, within scope,
 * to exactly one case: an empty event set, any event of that correlation
 * belonging to another case or scope, an unresolvable/duplicate event identity,
 * or a supplied case filter that differs from the resolved case all fail closed
 * to undefined — never a partial or borrowed record's events.
 */
export function findGovernanceLifecycle(data: GovernanceFixtureData, scope: string, correlationId: string, caseId?: string): GovernanceLifecycle | undefined {
  if (!valid(scope) || scope !== data.scope || !valid(correlationId)) return undefined;
  const candidates = data.events.filter((item) => item.correlationId === correlationId);
  if (candidates.length === 0) return undefined;
  if (candidates.some((item) => item.scope !== scope)) return undefined;
  const caseIds = new Set(candidates.map((item) => item.caseId));
  if (caseIds.size !== 1) return undefined;
  const [resolvedCaseId] = caseIds;
  if (!findGovernanceCase(data, scope, resolvedCaseId)) return undefined;
  if (caseId !== undefined && caseId !== resolvedCaseId) return undefined;
  if (candidates.some((item) => findGovernanceEvent(data, scope, item.id) !== item)) return undefined;
  return { correlationId, caseId: resolvedCaseId, events: candidates.slice().sort((a, b) => b.time.localeCompare(a.time)) };
}
