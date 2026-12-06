# Stage 5 — governance and administration fixtures

`FixtureGovernance` is an isolated in-memory presentation for
`governance.policies`, `policies.approval`, `policies.scope`,
`governance.audit`, `audit.event`, `administration`, `settings.console`,
`settings.platform`, and `settings.access`. It does not mount in standalone.
Its records and capabilities are synthetic, not upstream schemas, reads or
authorization. The foundation stylesheet is required. There is no router,
adapter, network, persistence, operational action or identity implementation.

The private fixture model separates historical evaluation and current policy,
supplied effective scope and provenance, sanitized events and their case
relationships, and platform and access ownership. Lookups require exact unique
IDs and scope; a duplicate or mismatched case prevents its events from resolving.
Audit and policy capabilities are independent. Audit search and outcome filters
apply only to loaded scoped events, and the case filter survives detail/return.
The shared read panel represents all eight states; denied or missing reads do not
show records or provenance. Theme preview is local only. The scope policy has
no cross-fixture inventory link because no shared fixture navigation contract
is provided; the separate `FixtureScope` inventory remains independently scoped.

Fixtures establish neither source redaction nor actual permissions, identity,
logout behavior, paging, freshness, owner isolation or browser/AT acceptance.
Live Stage 3 remains parked on upstream #2564/#2565, decision/evidence,
authorization, ownership, logout and concurrency evidence. G1–G5, NAV, RAR,
investigation/ownership and deployed acceptance remain open. Parameter editing,
workflow overrides, #2570 and V8 remain on hold. Stage 5 fixture coverage is
not release readiness or a claim of production screen implementation.

## Lifecycle reconstruction by correlation ID (#114)

The audit view additionally reconstructs one complete remediation lifecycle
from the loaded fixture events by exact correlation ID (BR-AUDIT-005 shape).
A correlation ID resolves only when every event carrying it resolves, within
scope, to exactly one case; an empty set, a cross-case or out-of-scope event,
a duplicate event identity, or a case filter that differs from the resolved
case fails closed to the missing state and never shows another record's
events. The unresolved query control remains reachable so it can be cleared.
Resolved events group by the upstream `kubernaut_get_audit_trail` phase
vocabulary (Signal Processing, Triage, RR Creation, Investigation, Workflow
Discovery, Approval, Execution, Effectiveness, Other), newest-first within
each phase; phases without recorded events are omitted, and notification
events have no dedicated upstream phase and are recorded under Other. The
human-actor approval decision keeps actor, initiator and reviewer distinct
(AU-3 shape). This vocabulary and grouping are shared with the production
`AuditTrailScreen`/`AuditEventScreen` (#114), which remain not-live-ready:
no qualified live audit read exists (upstream PR #2589 explicitly deferred
typed, paged, redacted RAR-scoped audit evidence and broader audit-review
UI), and those screens never mount fixture data. No export path exists
(AU-9).

The lifecycle view implements the `governance.audit` contract's loaded-page
search/outcome filter and newest-first ordering over the reconstructed
lifecycle: within the single-correlation view the contract's "newest-first
among loaded records" applies within each phase group, and an active filter
can only hide lifecycle events visibly — the controls stay rendered — never
silently.

## #173 policies hub and scope policy production mount (scoped amendment, rev 1)

`governance.policies` and `policies.scope` now render at their production
routes through purpose-built components reading the kubernaut#2584
policy-scope contract (`GET /api/v1/console/policies/scope`, merged upstream
as kubernaut#2665) through the same reverse-proxy seam and auth boundary as
the other live reads. The scope page presents server-derived
inclusion/exclusion precedence and provenance (label validity including
`invalid`/`absent`, scope source, cluster-scoped flag), keeps current policy
metadata separate from bounded historical evaluations, and pages only through
the server-issued cursor. The scope page applies the same topology/cluster
gate and fail-closed read-state discipline as #172; the hub itself mounts
with the policies context and no topology or cluster gate (it links reads,
it does not perform one). There is no fixture fallback on these routes. With
the #234 amendment below, `policies.approval` also mounts at its production
route reading the kubernaut#2772 contract. `administration`,
`settings.console`, `settings.platform` and `settings.access` remain
preview-only and unmounted: no upstream effective-config or
trusted-identity read surface exists (#164 checklist, #168). Deployed-stack
validation is the live lane (#215).

Amendment (#173): the `policies.approval` fixture view is retitled
'Policy context' (proposed rename of the screen heading, pending
design-owner sign-off in the #173 PR) and its synthetic policy record is
reshaped to the two-engine model — AIAnalysis (approval.rego, with
threshold) and SignalProcessing (policy.rego, without) — while keeping the
historical-vs-current separation per engine. The route/ID `policies.approval`
is deliberately unchanged: renaming the screen ID touches routes, registry
and e2e broadly and remains an explicit follow-up owner decision.

## #234 policy-context production mount (scoped amendment, rev 1)

The kubernaut#2772 read contract landed as kubernaut PR #2775
(`GET /api/v1/console/policies/context`, frozen spec in
`api/apifrontend/openapi/apifrontend-v1.yaml`; capability
`kubernaut_read_policy_context`, a distinct name so scope-read holders do
not silently gain Rego source disclosure — kubernaut-operator#704/#705,
console-reader v1.6, DD-AF-021). The `policies.approval` production route
now renders the purpose-built `PolicyContextPage` reading that contract
through the same reverse-proxy seam and auth boundary as the other live
reads (`createPolicyContextRead`; no second transport, no browser token
storage). The screen is cluster-independent (GET-only, no query parameters,
no topology gate) and follows the approved v9 design: per-engine summary
strips (health per BR-AI-014 with provenance, sha256 content-fingerprint
revision, threshold value+unit, ConfigMap update metadata), bounded recorded
recent decisions with server-issued case links (displayed as provenance;
navigation goes through the console investigations route), and read-only
Rego source behind capped disclosures with the truncation marker. Every
read fails closed to its honest state — 401/403 to forbidden, 503 and
malformed shapes to unavailable, state-only 200 bodies mapped directly with
data withheld, empty withheld rather than synthesized. No drift concept and
no mutation surface. The unmounted synthetic fixture view is unchanged and
remains preview-only. Deployed-stack validation is the live lane (#215
family, tracked separately).
