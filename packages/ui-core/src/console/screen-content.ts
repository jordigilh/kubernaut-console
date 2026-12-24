// Screen-purpose presentation metadata for the production console (#169),
// sourced from docs/design/console/screen-inventory.json and the readiness
// register in implementation-readiness.md. Data only — no components, so it
// can be shared across component files without breaking fast refresh.

/** Visible heading per screen purpose (screen-inventory headingHint). */
export const screenHeadings: Readonly<Record<string, string>> = {
  "overview": "Overview",
  "approvals.inbox": "Approvals",
  "approvals.review": "Review remediation",
  "investigations.list": "Recorded remediation cases",
  "investigations.case": "Recorded case",
  "investigations.workspace": "Interactive workspace",
  "workflows.catalog": "Workflows",
  "workflows.detail": "Workflow detail",
  "workflows.executions": "Executions",
  "executions.detail": "Execution detail",
  "outcomes.verification": "Verification & outcome",
  "executions.history": "Reconstructed execution",
  "resources.list": "Managed resources",
  "resources.detail": "Resource detail",
  "clusters.list": "Clusters",
  "clusters.detail": "Cluster context",
  "governance.policies": "Policies & audit",
  "policies.context": "Policy context",
  "policies.scope": "Policy scope",
  "governance.audit": "Audit trail",
  "audit.event": "Audit event",
  "administration": "Settings",
  "settings.console": "Console settings",
  "settings.access": "Access context",
};

/**
 * Pending upstream contract per screen group, from the readiness register.
 * The approvals screens (#163) render live via the landed name-based RAR
 * contract (kubernaut PR #2589); typed/paged/redacted audit-event evidence
 * remains deferred upstream, so no approvals entry is listed here.
 */
export const screenReadinessReasons: Readonly<Record<string, string>> = {
  "investigations.list": "Live reads use the kubernaut#2763 REST contract (/api/v1/console/remediation-cases): loaded page with conservative has_more, no total. The operator kubernaut-console-reader ClusterRole follow-up is pending — installs without the capability grant fail closed forbidden.",
  "investigations.case": "Live reads use the kubernaut#2763 typed case contract (spec-sourced alert scope, lifecycle, mutation attribution); related-record projections remain tracked in the kubernaut#2565/#2589 follow-ups.",
  "investigations.workspace": "The workspace-relationship read is live via the kubernaut#2763 contract (verified relationship only; session data withheld unless verified). The interactive conversation surface landed gated (kubernaut-console#238, complete): it presents only when the host's qualified per-case scope binding is present at runtime (#168/#184); until one is present the honest not-live-ready note renders and the canonical conversation stays the mounted chat. The dock is a separate decision.",
  "overview": "The Overview screen composes the qualified per-surface reads: the recorded-work tile reads the kubernaut#2763 case-list read through the host investigations service (with its auth fence); without a host service the honest not-live-ready state renders. No dashboard aggregate, KPI or fleet-health claim is authorized (dedicated overview API rejected as duplicate, kubernaut#2813; fleet-dashboard epic kubernaut#857 deprecated).",
  "workflows.catalog": "The workflow catalog read (kubernaut#2751) is host-owned: without a host-injected read supplied for this session or deployment, no read issues and no catalog data renders (#252).",
  "workflows.detail": "The exact-version workflow definition read (kubernaut#2751) is host-owned: without a host-injected read supplied for this session or deployment, the definition fails closed (#252).",
  "workflows.executions": "Live reads use the executions REST contract (/api/v1/console/executions): loaded page with conservative has_more, no total, exact workflowId filter, opaque cursor. Authorized by the kubernaut_list_workflow_executions capability SAR; installs without the grant fail closed forbidden. The audit-reconstructed history (kubernaut#2833, delivered at pin 008641737, now at pin 44c62c813) surfaces as a distinctly qualified section below these observed-now rows — a separate read with its own capability (kubernaut_list_workflow_execution_history), never merged with them.",
  "executions.detail": "Live reads use the typed execution record and verification contracts (/api/v1/console/executions/{executionID} and /verification): exact-identity binding, sanitized record and separately-qualified verification projection on one screen. The audit-reconstructed history family (kubernaut#2833, delivered at pin 008641737, now at pin 44c62c813) is delivered at /executions/:executionId/history and stays separately qualified.",
  "outcomes.verification": "Live reads use the execution-keyed verification contract (GET /api/v1/console/executions/{executionID}/verification, kubernaut#2766): the recorded chain execution → RemediationRequest → EffectivenessAssessment resolves by recorded references only and serves separately qualified lifecycle/application/assessment/effectiveness/signal/recovery states — never merged, never aggregated into a total, no browser score computation. A nil-DS deployment surfaces missing_fields explicitly; a runtime DS degradation reads partial; an unresolvable or out-of-scope chain fails closed missing, never another record's verification data. Authorized by the kubernaut_get_workflow_execution capability SAR.",
  "executions.history": "The screen reads the audit-reconstructed execution-history contract (kubernaut#2833, pin 44c62c813, GET /api/v1/console/execution-history/{executionID}): rows are reconstructed solely from the DataStorage audit trail — no live CR state is consulted — with the qualified row address (correlationId/clusterId/namespace) resolving exactly the listed row and detail plus reconstructed verification dimensions travelling on one row. The effectiveness dimension carries the kubernaut#2842 row-qualified score riding the DS reconstruction row when present, and its per-case missing_fields marker when absent (never fabricated, never aggregated into a total); a contradictory chain is the verbatim row error with derived dimensions withheld; a scan that cannot prove absence fails closed. Authorized by the kubernaut_get_workflow_execution_history capability SAR (a live executions capability does NOT open this route); installs without the grant fail closed forbidden.",
  "resources.list": "The managed-resource inventory read is deployed with kubernaut#2584; until the endpoint serves, the read fails closed.",
  "resources.detail": "The managed-resource exact read is deployed with kubernaut#2584; until the endpoint serves, the read fails closed.",
  "clusters.list": "Live reads use the kubernaut#2750 fleet-registry contract (/api/v1/console/clusters): a parameterless, all-or-nothing snapshot of registry identity and classification only — no health inference or fleet state. Fleet-disabled deployments and a registry that has not completed sync fail closed unavailable, never an empty page. Authorized by the kubernaut_list_fleet_clusters capability SAR; installs without the grant fail closed forbidden. Without a host-wired clusters context the honest not-live-ready note renders.",
  "clusters.detail": "Live reads use the exact registry read (kubernaut#2750, /api/v1/console/clusters/{clusterID}): exact-ID binding — unknown or out-of-scope references fail closed typed not_found and never fall back to the list or another record; the hub cluster is not addressable (it has no fleet identity). Authorized by the kubernaut_get_fleet_cluster capability SAR; installs without the grant fail closed forbidden. Without a host-wired clusters context the honest not-live-ready note renders.",
  "governance.policies": "The policies hub links the live scope-policy, policy-context and audit reads; without a host-injected policy-context read that card names the gap.",
  "policies.context": "The two-engine policy-context read is deployed with kubernaut#2772 (DD-AF-021); until the endpoint serves, the read fails closed.",
  "policies.scope": "The server-derived policy-scope read is deployed with kubernaut#2584; until the endpoint serves, the read fails closed.",
  "governance.audit": "Live reads use the correlation-scoped lifecycle read (kubernaut#2749, /api/v1/console/audit/lifecycle): one sanitized, typed, redacted and newest-first trail per exact correlation ID — no unscoped or global audit read exists anywhere on the contract. Authorized by the narrow kubernaut_get_audit_trail capability SAR (the l3-audit persona via the kubernaut-tool-audit ClusterRole); installs without the grant fail closed forbidden. Without the host-wired audit adapter the honest not-live-ready note renders. The terminal follow-up Q&A transcript (#397, kubernaut#2884 consumption) projects from this same read's apifrontend.followup.* typed events: DataStorage must upgrade together with API Frontend — older correlation readers reject the new event types, and the transcript fails closed to the honest version-skew note (upstream read-extension request: kubernaut#2899).",
  "audit.event": "Audit event detail is correlation-scoped only: it resolves from the same kubernaut#2749 lifecycle read (/api/v1/console/audit/lifecycle) — no standalone event endpoint exists. Without the host-wired audit adapter the honest not-live-ready note renders.",
  "administration": "The hub separates browser, platform and identity ownership; the platform-configuration read was declined upstream (kubernaut#2767) and the hub states that boundary; access context reads fail closed until qualified.",
  "settings.console": "Console settings are browser-local presentation only; persistence is a separate host contract.",
  "settings.access": "Trusted identity comes from the host-verified session; a trusted capability source is not yet wired (#168).",
};
