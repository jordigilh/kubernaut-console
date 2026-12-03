# Implementation Plan — #112 Clusters page (fleet-wide registry overview)

Ephemeral plan for issue #112, branch `feat/112-clusters-page` from `origin/main`
(includes #169 shell/routing via PR #198 and the Stage 5 scope fixture wave).
Confidence score: **0.84** (see Risks). Revision 2 after adversarial plan review
(round 1 findings all addressed; disposition notes inline).

## 1. Scope decision (the issue's open question)

**Conservative option, constrained further by the design authority.**

- `docs/design/console/screen-contracts.md` (`clusters.list`): "list/detail; **no
  health inference**"; `clusters.detail`: "**Registry identity is not health**".
- `docs/design/console/scope-stage-5-fixtures.md`: "Registry identities do not
  establish health, provider, version, nodes, last-seen or operational status."
- `docs/design/console/implementation-readiness.md`: no global health/count API
  is authorized; fixture-backed screens are synthetic presentation and must
  never be presented as live-ready.

Therefore this page delivers: fleet-only registry identities and classification
with freshness/missing fields explicit, per-cluster registry cards, detail →
same filtered inventory. It does **not** deliver `#40`'s healthy/degraded/
offline counts, provider, K8s version, node count, active remediations or
last-seen, and no browser-side fleet-health computation. The richer
cross-cluster rollup (issue option 2) stays a fast-follow gated on upstream
backend contracts; this decision is recorded in **ADR-012**.

**Persona consideration (issue requirement, explicitly dispositioned):** the
issue asks the page to consume the existing backend persona signal. The trusted
identity/capability source is not wired yet (#168); `access` today is
presentation visibility only and `ConsoleApp` defaults to all sections
(`ConsoleApp.tsx:26-40`, `registry.ts:1`). ADR-012 defers persona-derived
visibility to #168 and records that every screen independently fails closed on
its own reads, so no capability claim is implied by the UI.

**Backend dependency:** the live fleet registry list/detail read is not
qualified. Until then the page mounts the Stage 5 scope fixture wave's
synthetic presentation with honest labeling, which
`implementation-readiness.md:55` permits ("Source-only frontend
components/tests may use clearly separated typed fixtures while upstream
contracts are unresolved, but must not be presented as live-ready"). An
upstream issue on `kubernaut` will be filed for the scoped fleet-registry read
contract (identity/classification only); no code outside kubernaut-console.

## 2. Mounting fixture presentation at a production route (interpretation decision)

Three standing statements currently say fixture presentation stays out of the
production app:

- `scope-stage-5-fixtures.md:5` — "It is not mounted in standalone."
- `console-screens.tsx:6-10` — production screens render "never fixture data …
  Synthetic fixture previews remain isolated in the fixture waves and the
  test-only browser entry."
- `ConsoleApp.tsx:1-8` header — "Every non-chat screen renders its honest
  not-live-ready state … nothing here presents fixture data as live."

**Decision:** mount the fixture-backed Clusters presentation at the production
`/clusters` routes. Authorizing instruction: the #112 dispatch (design owner)
explicitly directs building the Clusters page on the Stage 5 scope fixture
wave's patterns. **Rejected alternative:** keep `NotLiveReadyScreen` at
`/clusters` until the fleet-registry read closes — rejected because it leaves
the delivered screen empty of the registry presentation the owner asked for,
while the fixture wave's honest-labeling and fail-closed logic already meets
the readiness register's conditions (synthetic note, provenance, no live-ready
claim, content withheld on unknown topology — which is the current production
default). ADR-012 records this interpretation, the rejected alternative, and
the owner-review obligation; the PR description flags it for design-owner
sign-off. Consequential honest updates:

- `ConsoleApp.tsx` header comment rewritten to describe the clusters exception
  (no false invariant left in the shared file).
- `console-screens.tsx` module comment scope narrowed to the screens it still
  covers.
- `scope-stage-5-fixtures.md` "not mounted in standalone" sentence updated to
  describe the synthetic-labeled, fail-closed production mount, citing ADR-012
  and noting the pending design-owner sign-off so the doc carries its own
  decision trail.
- `implementation-readiness.md:45-48` ("not production routes … likewise")
  narrowed so the scope-wave clause cross-references the ADR-012 clusters mount
  instead of contradicting it.

## 3. Architecture (builds on #169/#198 patterns)

1. **`packages/ui-core/src/console/fixture-scope.tsx`** (owned): add an optional
   `onNavigate?: (screen: FixtureScopeScreen) => void` seam to
   `FixtureScopeProps`. When present, every internal view button calls
   `onNavigate(target)` instead of `setView(target)`; when absent (fixture
   preview, existing tests) behavior is unchanged. The synthetic note,
   `ReadStatePanel` provenance and fail-closed read-state logic stay the single
   source of truth.
2. **`packages/ui-core/src/console/clusters-page.tsx`** (new, exported via
   `packages/ui-core/src/index.ts`): `ClustersPage` — the production screen for
   `clusters.list`/`clusters.detail`.
   - Props (pinned): `route: ConsoleRoute`; `topology: Topology`;
     `access: readonly NavigationId[]`; `navigate: (path: string) => void`.
     Internals fixed: `scope = "fixture-scope-a"` (the only valid fixture
     scope; any other value renders missing for everyone), `status = "ready"`
     (fixture read state; the reachable production read states are ready /
     successful-empty / permission-denied / missing-or-out-of-scope /
     unavailable — `loading`/`partial`/`stale` remain unit-test-only via the
     underlying `FixtureScope` props), `embedded = true`.
   - Maps the route to a `FixtureScopeScreen`: `clusters.list`, or
     `clusters.detail` with `route.params.clusterId`. Non-contract query
     params on `clusters.list` (e.g. `?cluster=X`) are ignored — they neither
     filter nor widen the registry list; pinned by test.
   - **Closed, fail-closed navigation mapping:** `clusters.list` → `/clusters`,
     `clusters.detail` → `/clusters/:clusterId`,
     `resources.list` with cluster → `/resources?cluster=`. Any other
     `FixtureScopeScreen` target is not mapped, does not navigate, and emits a
     development-mode warning (`console.warn`) so a future fixture-wave button
     that ships unmapped is noticed immediately (pinned by test) — an unmapped
     target must never silently push an arbitrary route.
   - Embeds `FixtureScope` with the mapped `access` areas (`clusters`, and
     `resources` when granted) so all read states, fleet-only gating and
     identity fail-closed checks come from the fixture wave's audited logic.
   - `FixtureScope`'s content-based remount key means a re-render with a
     new-but-content-equal `access` array does not remount; pinned by test.
3. **"Open resources for {cluster}" button — honest temporary dead-end.**
   `screen-contracts.md` (`clusters.detail`) requires "Resources opens the same
   inventory filtered to that cluster"; the resources screen is not live yet,
   so the mapped `/resources?cluster=X` destination renders the honest
   not-live-ready state with the filter echoed (`console-screens.tsx:34-52`,
   the established #169 pattern for direct links). ADR-012 documents this
   temporary state; the test asserts the destination behavior rather than
   implying the inventory works.
4. **`packages/standalone/src/console/ConsoleApp.tsx`** (SHARED — append-only
   discipline, rebase coordination expected with #113/#114): in the route
   content branch, `clusters.list`/`clusters.detail` render
   `<ClustersPage …/>`; every other non-chat screen keeps
   `NotLiveReadyScreen`. Edits: the route-content branch plus the header
   comment rewrite from §2 — nothing else.
5. **Routes**: `routes.ts` already registers `/clusters` and `/clusters/:clusterId`
   with exact matching and no list fallback. `parseConsoleRoute` rejects
   malformed percent-encoding and empty segments; a literal `.`/`..` param
   value parses as a route segment and fails closed later through
   `findScopeCluster` → missing-or-out-of-scope (the `.`/`..` rejection lives
   in `formatConsoleRoute`, the builder). No change; tests pin the fail-closed
   outcome for `/clusters/..`.
6. **Docs**: `docs/adr/012-clusters-page-scope.md` records the scope decision,
   the §2 mount interpretation (with rejected alternative and owner-review
   flag), the persona deferral (#168), and the resources dead-end disposition;
   `docs/adr/README.md` index entry; the §2 doc updates.

## 4. Test plan (pyramid invariant; business behavior tied to controls)

Control labels below are **presentation-layer adjuncts**: the actual
enforcement control is the backend boundary; the page's job is to fail closed
and not overstate (the UI filter is not authorization — `registry.ts:1`).

Unit level (`clusters-page.test.tsx`, `fixture-scope.test.tsx` additions):

| Behavior | Objective |
| --- | --- |
| fleet: lists registry IDs + classification; no health counts/KPIs, no provider/version/nodes/last-seen claims | Design contract (honest reporting; no unauthorized health inference) |
| synthetic labeling + provenance (source/observedAt/completeness) always visible with data; never presented as live-ready | Readiness register |
| detail: exact unique cluster only; unknown, duplicate, cross-scope or `.`/`..` `clusterId` → missing-or-out-of-scope, never list/first-record fallback | OWASP ASVS V14.4 fail-securely; least-visibility presentation (backend AC-6 is the control) |
| `access` without `clusters` → permission-denied, data and provenance withheld | Least-visibility presentation adjunct (FedRAMP AC-6 / SOC2 CC6.1 enforced at backend) |
| local topology: fleet-only message, content withheld | Design N04 (local omits Clusters) |
| unknown topology: unavailable, never silent local fallback | Design N04 fail-closed default (current production reality) |
| navigation pushes real routes (list ↔ detail, detail → `/resources?cluster=`); destination for resources shows honest not-live-ready with filter echoed; Back/Forward works through popstate | #169 routing contract |
| unmapped `FixtureScopeScreen` target does not navigate and warns in development | Closed fail-closed seam |
| same-URL navigation no-op (unit-level: a mapping target equal to the current route is swallowed by the `use-console-route` same pathname+search guard; no reachable UI button triggers it) | Defensive seam pin |
| non-contract query params on `clusters.list` are ignored (no widening/filtering) | Exact-reference discipline |
| re-render with content-equal `access` array identity does not remount | Remount-key stability |
| read-only: no fetch, no action buttons beyond navigation | Readiness register |
| all read states render honestly (loading/ready/successful-empty/partial/stale/unavailable/permission-denied/missing — via `FixtureScope` props, unit-level) | Read-states discipline |

Integration level (`ConsoleApp.test.tsx` additions): `/clusters` and
`/clusters/cluster-fixture-a` render the Clusters page through the real App
wiring with fleet topology; direct detail link shows only the requested
reference; **direct link to `/clusters` under unknown topology shows the
unavailable state while nav shows "Topology unavailable"**; **Back/Forward
between `/clusters` and `/clusters/cluster-fixture-a`** through the seam; chat
stays mounted (O01/O02 untouched).

Existing PR-blocking mocked e2e (`playwright.console-foundation.config.ts`,
`playwright.console-production.config.ts`) must stay green — no e2e file edits
(`e2e/live/**` and `e2e-live.yml` are #184's; console-foundation specs are left
untouched to minimize rebase conflicts with #113/#114).

Coverage: ≥90% on new/changed files (vitest coverage), no tests added solely
for coverage.

## 5. Steps

1. `onNavigate` seam in `fixture-scope.tsx` + fixture tests stay green.
2. `clusters-page.tsx` + unit tests; export from `index.ts`.
3. `ConsoleApp.tsx` wiring (route branch + header comment) + integration tests.
4. ADR-012, `console-screens.tsx` comment scope, doc touch-ups.
5. Coverage check ≥90%, full UT suite, lint/typecheck, mocked e2e locally.
6. Upstream issue on `kubernaut` for the scoped fleet-registry read contract.
7. Adversarial implementation review loop; PR to `main` referencing #112
   (description flags the §2 interpretation for design-owner sign-off);
   pr.watch pipeline + CodeRabbit.

## 6. Risks / confidence

- **0.84 confidence.** Main risks: (a) the §2 mount interpretation needs
  design-owner sign-off — mitigated by ADR-012 recording the rejected
  alternative and the PR flag; the real standalone default (unknown topology)
  still renders the honest unavailable state; (b) shared `ConsoleApp.tsx` edit
  is minimal, but rebase with #113/#114 is expected; (c) the `onNavigate` seam
  shape may differ from what #113/#114 choose — the PR description will flag
  the pattern for alignment; (d) the resources dead-end is temporary and
  documented, not hidden.

## 7. Live read path (post kubernaut#2750 merge — not in this PR's first cut)

Upstream contract frozen by the kubernaut #2750 backend session (OpenAPI spec
`api/apifrontend/openapi/apifrontend-v1.yaml` on their PR is the source of
truth). Implemented on this branch **after** their PR merges, then console↔AF
e2e validation together (owner's sequencing).

- **Adapter**: `GET /api/v1/console/clusters` (list, no query params) and
  `GET /api/v1/console/clusters/{clusterID}` (detail), behind the existing
  reverse-proxy seam and Bearer auth chain — no new transport. Response is
  snake_case; the adapter maps to the console model client-side
  (`cluster_id`→`id`, `observed_at`→`observedAt`, `classification` nullable →
  rendered explicitly-unassessed, never coerced).
- **Envelope fields (frozen contract, per the #2753 OpenAPI spec)**: `state`
  (the shared ConsoleReadState vocabulary — success/empty/partial/stale and
  state-only unavailable/forbidden/not_found), `source`, `observed_at`
  (RFC3339), `freshness {state, as_of}` (deliberately not surfaced in the
  first cut), `completeness` (schema enum complete|partial; the registry is
  all-or-nothing so partial is not served), and `topology` ("fleet" — a
  success body claiming otherwise is invalid). List `items` is optional
  (absence reads as an empty page); detail nests the record under `cluster`.
  The adapter validates all of these except `freshness`; the OpenAPI spec on
  the kubernaut PR remains the single source of truth.
- **Read-state mapping (1:1)**: envelope `state:"success"`→ready,
  `"empty"`→successful-empty; `403 {state:"forbidden"}`→forbidden;
  `404 {state:"not_found"}`→missing (no fallback); `503 {state:"unavailable"}`
  →unavailable with retry (also the authoritative fleet-only gate for direct
  links); `401` follows the existing console read pattern
  (ApprovalReadState/a2a-client) via the auth-provider seam. Provenance
  (`source`, `observed_at`) renders verbatim; `missing_fields` on detail lines
  up with the screen's "not assessed or recorded" statement.
- **Authorization**: backend-enforced SAR capabilities
  `kubernaut_list_fleet_clusters` / `kubernaut_get_fleet_cluster`; the
  console's `access` stays presentation-only.
- **Tests**: adapter unit tests against contract-shaped fixtures (each state
  and error code), integration through `ConsoleApp`, and the console↔AF
  validation with the backend session after merge.
