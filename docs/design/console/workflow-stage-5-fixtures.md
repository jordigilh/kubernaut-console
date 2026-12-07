# Stage 5 first wave — workflow fixture presentation

`FixtureWorkflows` provides source-only synthetic presentations for
`workflows.catalog`, `workflows.detail`, `workflows.executions`,
`executions.detail`, and `outcomes.verification`. It is not mounted in
standalone and has no router, API, adapter, network, storage, operational action,
identity or permission implementation. Supply the existing console foundation
stylesheet. The synthetic scope and status inputs are not authorization evidence.

The separately maintained `workflow-fixtures.ts` models definitions with exact
ID/version, independently recorded execution snapshots, and explicitly related
assessments. Uniqueness and scope checks reject missing, duplicated or mismatched
identities and relationships, without choosing latest or first. The display
keeps execution, application, assessment, effectiveness, signal and recovery
separate; unknown fields remain unrecorded. All eight shared read states are
available, and denied/missing views withhold fixture records and provenance.
The component tests cover fixture boundaries only; they do not qualify backend
authorization, source projections, real timestamps, accessibility or live data.
Workflow and assessment schemas here are fixture models, not upstream contracts.

## Remaining handoff

The subsequent [scope fixture wave](scope-stage-5-fixtures.md) covers Overview,
Managed Resources and Clusters. The [governance fixture wave](governance-stage-5-fixtures.md)
covers Policies & Audit and Administration/settings as synthetic presentation.
No general audit, SRE, catalog or execution grant follows from a fixture link.
Parameter editing, overrides, #2570 and V8 remain on hold.

Live Stage 3 RAR remains parked on #2564/#2565, reviewed binding and evidence
contracts, authorization, ownership, logout and concurrency evidence. G1–G5,
NAV, RAR, investigation/ownership, supported browser/device/AT and deployed
acceptance remain open. This fixture wave closes no live acceptance gate.

## #113 Workflows catalog production mount (scoped amendment, rev 3)

Rev 4 (2026-12-06, #252): the read is host-owned. The rev-3 mount terms
are unchanged except that `WorkflowsPage` no longer carries a page-level
default HTTP adapter — an absent `read` prop renders the honest
not-live-ready state and issues no read, and `ConsoleApp` withdraws the
host-injected read while the session is unverified (the #249/#253 uniform
session fence), closing the last documented fence exception. The raw
`createHttpWorkflowsReadAdapter` remains a host-facing escape hatch;
`createWorkflowsRead` (token deadline) is the normal host wiring.

Rev 3 (2026-12-02): the upstream endpoint is merged — kubernaut#2752, commit
`8f85efc53` — and the console host wiring is complete. This revision records
the live-read state; the rev-2 mount terms below are unchanged in substance.

Issue #113 assigns the Workflows screen territory, including its production
route registration, to the console team. The production routes `/workflows`
(`workflows.catalog`) and `/workflows/:workflowId` (`workflows.detail`) render
`WorkflowsPage`, which reads the kubernaut#2751 REST contract
(`GET /api/v1/console/workflows[/{id}]`, capabilities `kubernaut_list_workflows`
/ `kubernaut_get_workflow`) through a read adapter. Detail resolves by the
exact content-hash id alone — the id is 1:1 with the version under the
content-hash identity model, and the maintainer decided (2026-12-02) that
clean deployments carry no back-compat surface, so no `?version=` query
parameter exists; the version is displayed from the resolved record. The host
(`App.tsx`) wires the read with `createWorkflowsRead({ getToken: () =>
authProvider.getToken() })` — the same reverse-proxy seam and auth boundary
as the #114 audit and #112 clusters reads, one deadline across token
acquisition and the read. A deployment that does not serve the endpoint, or
where the capability is not granted, fails closed to the honest
unavailable/forbidden state — the page never presents fixture data as live.
Where the deployment grants the read, any stack built from current kubernaut
main serves real catalog data with zero further console changes.

The mount is register-compliant only with all of the following, which tests
must assert:

- reads fail closed: absent/unknown/mismatched references are missing (never
  latest/first-record), 401/403 are forbidden, contract mismatches and source
  failures are unavailable, and no read retries or broadens automatically;
  a deadline abort (token acquisition or the read itself) is an honest
  timeout, never a hang or a network-failure mislabel;
- records render only together with the read's authoritative provenance
  (observed-at, completeness when supplied); authoritative timestamps
  (createdAt, registeredAt) display verbatim and are never refreshed;
- a list page carrying `nextCursor` (more records remain beyond the response
  budget, kubernaut#2752) renders as the partial read state — a paging
  signal only, never implying `completeness: partial` — and a
  present-but-malformed cursor fails closed as a contract mismatch;
- `status` is the CRD `catalogStatus` publication label (a label, not
  health), and no operational control (Select/Run/parameter edit) exists.

Recorded maintainer notes (rev 3, no silent behavior change): the merged
upstream `WorkflowCatalogPage` schema marks `observedAt` and `completeness`
required, while the console adapter deliberately tolerates their absence and
omits them from provenance rather than failing the read — pre-existing
lenience kept as-is; tightening it is a maintainer decision. The catalog list
offers no Retry affordance (unlike the #112 clusters read); adding one is a
behavior change requiring its own decision.

Only `workflows.catalog` and `workflows.detail` are mounted this way. The
`workflows.executions`, `executions.detail` and `outcomes.verification`
screens keep their honest not-live-ready states, and every other fixture
wave remains unmounted in standalone. This paragraph authorizes nothing
beyond the #113 catalog slice; any later fixture-backed or contract-backed
production mount needs its own scoped decision.
