# ADR-012: Clusters page scope and fixture-wave production mount

## Status

Accepted (2026-12-01) — implements [#112](https://github.com/jordigilh/kubernaut-console/issues/112),
rooted in [ADR-010](010-prototype-led-console-design.md) and the #169
production routing/shell (PR #198). The §"Mounting" interpretation below is
flagged in the PR for design-owner sign-off.

## Context

Issue #112 (from parent #40) sketches a Clusters page with two ambition
levels: (1) static summary counts plus per-cluster cards (provider, K8s
version, node count, active remediations, last-seen), or (2) a richer
cross-cluster query/rollup "fleet ops" dashboard. It asks for an explicit
scope decision, notes a persona consideration, and records that the page's
data does not fit the console's current A2A/MCP investigation-only contract.

The design authority constrains both options:

- `screen-contracts.md` (`clusters.list`): "list/detail; **no health
  inference**"; `clusters.detail`: "**Registry identity is not health**";
  "Resources opens the same inventory filtered to that cluster."
- `scope-stage-5-fixtures.md`: "Registry identities do not establish health,
  provider, version, nodes, last-seen or operational status."
- `implementation-readiness.md`: "Schema/filter presence is not a browser
  grant, global health/count API or runtime qualification"; no qualified live
  fleet-registry read exists; source-only frontend components may use clearly
  separated typed fixtures while upstream contracts are unresolved, but must
  not be presented as live-ready.
- `design-and-navigation.md` (N04): Clusters is fleet-only even for a
  one-cluster fleet; local omits Clusters; unknown never silently becomes
  local.

## Decision

**Conservative scope, further constrained: registry identities and
classification only.** The Clusters page (`/clusters`, `/clusters/:clusterId`)
presents permission-scoped registry identities and classification with
freshness/missing fields explicit. It deliberately does **not** present
healthy/degraded/offline counts, provider, K8s version, node count, active
remediations or last-seen, and performs no browser-side fleet-health
computation. The richer cross-cluster rollup (issue option 2) is a fast-follow
gated on an upstream backend contract; the scoped fleet-registry read
(identity/classification) will be requested upstream.

**Persona:** deferred to #168. The trusted identity/capability source is not
wired; `access` is presentation visibility only and every screen
independently fails closed on its own reads, so no capability claim is
implied by the UI.

## Mounting fixture presentation at a production route

Standing statements previously kept the Stage 5 scope fixture wave out of the
production app ("not mounted in standalone"; production screens "never
fixture data"). **Decision:** the `/clusters` routes render the scope fixture
wave's registry presentation (`FixtureScope`) through a thin
production-facing wrapper (`ClustersPage`). Authorizing signal: the #112
dispatch, which explicitly directs building the page on the Stage 5 scope
fixture wave's patterns. **Rejected alternative:** keep the
`NotLiveReadyScreen` fail-closed state at `/clusters` until the live
fleet-registry read closes — rejected because it delivers none of the
registry presentation the dispatch asks for while the fixture wave already
satisfies the readiness register's conditions for fixture use:

- the synthetic note ("Synthetic fixture — read-only; topology and access are
  not live evidence") and `ReadStatePanel` provenance
  (source/observedAt/completeness) are always rendered with data;
- the read is labelled "Fixture read", never live-ready;
- content is withheld unless the authoritative topology is fleet — and the
  current standalone default topology is `unknown` (fail-closed), so the
  shipping behavior is the honest unavailable state;
- identity checks fail closed (unknown/duplicate/cross-scope references are
  missing-or-out-of-scope, never list/first-record fallback);
- the page is read-only with no network requests.

Consequential honest updates shipped with this ADR: the `ConsoleApp.tsx`
header comment, the `console-screens.tsx` module comment, and the
"not mounted in standalone" / "not production routes" sentences in
`scope-stage-5-fixtures.md` and `implementation-readiness.md` now describe
this mount.

## Navigation and temporary dead-end

The page routes through the #169 History-API router: internal view buttons
delegate through a closed, fail-closed mapping (`clustersRouteFor`) so
Back/Forward and direct links keep normal semantics; unmapped fixture
targets never navigate and warn. The contract-mandated "Open resources for
{cluster}" button currently lands on the resources screen's honest
not-live-ready state with the cluster filter echoed; it becomes the filtered
inventory when that screen's read is qualified.

## Live read seam (kubernaut#2750)

The frozen upstream contract (kubernaut PR #2753, OpenAPI spec
`api/apifrontend/openapi/apifrontend-v1.yaml`) is implemented console-side as
`readFleetClusters` (`clusters-read.ts`): a strict wire-validation adapter
mapping the snake_case envelope and typed fail-closed errors onto the console
read states — envelope `success`→ready, `empty`→successful-empty,
`partial`/`stale`→their data-bearing states, a 200 body carrying a
non-success projection state (`unavailable`/`forbidden`/`not_found`)→that
state with data withheld, 403→forbidden, 404 on detail→missing with no
fallback (a 404 on the list means the read itself is absent→unavailable),
503→unavailable with retry, 401→forbidden while the auth-provider seam owns
re-auth, 400 on detail→missing. Detail carries the record nested under
`cluster`; the list leaves `items` optional (omitted reads as an empty page;
a present non-array value is invalid).
`ClustersPage` accepts an optional host-supplied `readClusters` function:

- **Absent (default, pre-merge):** fixture-backed presentation exactly as
  shipped — synthetic note, fixture provenance, client-side fleet-only
  topology gate.
- **Present (live):** the same audited registry view is driven by the
  contract read with a live note ("Registry read — identity and
  classification only; operational health is not assessed") and the typed
  backend response as the authoritative topology signal (the 503 is the
  fleet-only gate; the client-side gate is not applied; a success envelope
  whose `topology` is not fleet is invalid). A failed read renders its
  fail-closed state with an explicit user-initiated retry — never an
  automatic replay, and never a silent fallback to fixture data. Detail
  reads take the record nested under `cluster` per the spec; anything
  ambiguous fails closed to missing.

The host (`App.tsx`) wires the authenticated read once the kubernaut PR
merges; until then no live read is attempted anywhere. Console↔AF validation
runs jointly after that merge.

**Wiring (landed after kubernaut#2753 merged):** `App.tsx` builds the reader
with `createClustersRead({ getToken: () => authProvider.getToken() })` — the
same reverse-proxy seam and auth boundary as the #114 audit adapter — and
passes it to `ConsoleApp` as `clustersRead`. The wiring is unconditional and
fail-closed: until a deployment serves the endpoint, reads render the honest
unavailable state, never a fixture fallback. Cross-stack coverage:
`e2e/console-foundation/clusters.production.spec.ts` (real app against
contract-shaped mocked AF responses); deployed-stack validation is the live
lane (#215).

## Consequences

- The Clusters page is fixture-backed synthetic presentation until the
  upstream fleet-registry read is qualified; no live-read claim is made
  anywhere in the UI.
- Parallel screen-fleet work (#113 workflows, #114 audit) can reuse the
  `onNavigate` seam + closed-mapping pattern for their fixture waves.
- The design-owner sign-off on the mount interpretation is requested in the
  PR; if declined, reverting the `ConsoleApp.tsx` route branch restores the
  fail-closed state without touching the fixture wave.
