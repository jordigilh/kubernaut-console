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

## #113 Workflows catalog production mount (scoped amendment)

Issue #113 assigns the Workflows screen territory, including its production
route registration, to the console team while the backend catalog list
endpoint remains unimplemented. Under that assignment, the production routes
`/workflows` (`workflows.catalog`) and `/workflows/:workflowId` with an exact
`?version=` reference (`workflows.detail`) render the synthetic fixture
catalog through `WorkflowsPage` — a clearly labeled synthetic presentation,
not a qualified live read. The mount is register-compliant only with all of
the following, which tests must assert:

- a persistent notice states that the catalog is a synthetic preview and that
  the authorized read-only catalog read is not yet qualified;
- the read panel renders the authored fixture provenance (`Synthetic workflow
  fixture`, authored `observedAt`) together with the records — records never
  render as a plain live-ready read without that provenance and notice;
- the authored `observedAt` value is never refreshed to manufacture freshness;
- detail resolution stays exact (ID plus supplied non-empty version) and fails
  closed with no name/latest/first-record fallback;
- no Select/Run/parameter-edit or other operational control is offered.

Only `workflows.catalog` and `workflows.detail` are mounted this way. The
`workflows.executions`, `executions.detail` and `outcomes.verification`
screens keep their honest not-live-ready states, and every other fixture
wave remains unmounted in standalone. This paragraph authorizes nothing
beyond the #113 catalog slice; any later fixture-backed production mount
needs its own scoped decision.
