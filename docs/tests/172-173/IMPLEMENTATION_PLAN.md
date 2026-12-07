# Implementation Plan — #172/#173: scope + governance live reads

Worktree `feat/172-173-scope-governance-live-reads` from `origin/main`. Ephemeral
plan; the readiness-register amendments below are the durable record.

> **Amendment (#263, DD-AF-022 v2 / kubernaut#2796):** the "Cluster selection"
> rows in §1 are superseded for local topology. `cluster_id` is now **optional**
> on every managed-resources / policy-scope request: local mode omits the
> parameter entirely (the hub has no name and no token — never
> `cluster_id=local`, which is ordinary fleet routing after kubernaut#2796);
> a local-topology detail link without `?cluster=` addresses the hub, while
> fleet/unknown still require an explicit context and fail closed. Fleet-mode
> behavior is unchanged. See `docs/tests/263/IMPLEMENTATION_PLAN.md`.

## 0. Preflight verdict (the #164 gate)

**The #164 dependency has landed upstream.** kubernaut#2584 is CLOSED, merged as
kubernaut#2665 (`work/2584-policyread`) and followed by the sibling console-read
contracts #2749 (audit lifecycle), #2750/#2753 (clusters), #2751 (workflows) —
all present on kubernaut `origin/main` (verified read-only 2026-12-02; local
canonical checkout was 92 commits behind and was not modified).

Available console read routes (OpenAPI `api/apifrontend/openapi/apifrontend-v1.yaml`
on kubernaut origin/main is the source of truth):

| Route | Console screens | Status |
| --- | --- | --- |
| `GET /api/v1/console/policies/scope` | `policies.scope` | **landed, unwired** |
| `GET /api/v1/console/inventory/managed-resources` (+ `/{resourceID}`) | `resources.list`, `resources.detail` | **landed, unwired** |
| `GET /api/v1/console/clusters` (+ `/{clusterID}`) | `clusters.*` | landed, wired (#112 / kubernaut#2750 merged as #2753) — do not regress |
| `GET /api/v1/console/audit/lifecycle` | `governance.audit`, `audit.event` | landed, wired (#114) |
| `GET /api/v1/console/workflows` (+ `/{workflowId}`) | `workflows.*` | landed, wired (#113) |

**No upstream surface exists for:** `overview` (scoped attention), an approval-policy
read (`policies.approval`), a general audit event list (only the correlation-ID
lifecycle read exists), `administration`, and `settings.*` (platform/access reads).
Those screens keep the honest `NotLiveReadyScreen` fallback; their fixture waves
stay clearly separated and unmounted, per `implementation-readiness.md:43-60`.
No upstream issue is required for this PR (the gate landed); remaining gaps stay
named in the readiness reasons on-screen and in the register.

Contract facts that shape the client (both verified against the spec):

- `cluster_id` is **required** on every list/exact/policy-scope request;
  `local` maps to the hub. Non-local managed-resource lists dispatch to FMC
  (state-only `unavailable` when unconfigured; `403` on SAR denial).
  **[Superseded by the #263 amendment above: `cluster_id` is optional;
  absent/empty = the hub; `cluster_id=local` is ordinary fleet routing
  after kubernaut#2796.]**
- `ManagedResourcePage` is **snake_case** (`observed_at`, `next_cursor`,
  `state`, `freshness {state, as_of}`, `completeness`, `items[]`).
  `PolicyScopePage` is **camelCase** (`apiVersion`, `kind: PolicyScopeList`,
  `observedAt`, `nextCursor`). Each envelope is validated strictly against its
  own shape; a malformed body fails closed as unavailable.
- `ManagedResource` requires `id, cluster_id, group, version, kind, name, scope`;
  `ManagedScope` requires `included, resource_label, namespace_label, source,
  cluster_scoped` with `resource_label`/`namespace_label` ∈ {`"true"`, `"false"`,
  `absent`, `invalid`} and `source` ∈ {`resource-label`, `namespace-label`,
  `none`, `unavailable`}. No fields beyond these are synthesized.
- `PolicyScopeItem` requires `id, resource, currentPolicies[], inventoryLink`;
  optional `historicalEvaluations[]` (≤20). `PolicyMetadata` requires
  `type ∈ {aiAnalysis, signalProcessing}`, `configMapName`, `configMapKey ∈
  {approval.rego, policy.rego}`, `revision` (sha256), optional `threshold`.
- Errors: `400` problem+json (invalid filter), `401` (unauthenticated),
  `403`/`503` as `ConsoleStateEnvelope {state, message, request_id?}`; detail
  `404` = absent-or-denied (indistinguishable by design). `ConsoleReadState`
  enum: `success, empty, partial, stale, unavailable, forbidden, not_found`.
- `limit` ≤ 100 (default 50), `cursor` opaque ≤ 512. `next_cursor` is the only
  forward mechanism; pages are not snapshots.

## 1. Scope decisions

| Decision | Choice | Rationale |
| --- | --- | --- |
| Which screens go live | `resources.list`, `resources.detail`, `policies.scope`, plus a purpose-built read-only `governance.policies` hub | Only these have landed upstream surfaces; everything else keeps the honest fallback |
| `overview` | Keep `NotLiveReadyScreen` | No upstream attention/inventory-summary surface; readiness reason already names it; #172's local-mode "expose Managed Resources directly" is satisfied by `/resources` being a top-level route in the shell |
| Cluster selection — list/scope | **[superseded for local topology by the #263 amendment above]** Local topology ⇒ `cluster_id=local`; fleet topology ⇒ the explicit `?cluster=` query param, **required**: fleet with no filter renders the honest fail-closed state ("a cluster filter is required") and issues **no** request; **unknown topology never silently becomes local** — it renders the honest unavailable state and issues no request | `cluster_id` is required on every request (spec, `ConsoleClusterID`); design-and-navigation.md:49-50 "Unknown/unavailable topology never silently becomes local. Reject out-of-scope filters rather than widening them"; synthesizing a default cluster would widen the filter |
| Cluster selection — detail | **[superseded for local topology by the #263 amendment above]** Every detail request sends `cluster_id` from `?cluster=`. A **direct-linked detail without `?cluster=`** (normal direct-link semantics) has nothing valid to send: it fails closed to the honest missing state ("cluster context required") and issues no request — never defaults to `local`. All cross-screen detail links (list rows, `policies.scope` inventory links) carry `?cluster=` explicitly | Spec: exact-read filter parser accepts only `cluster_id` (`console_policyread.go`); detail-404 is already absent-or-denied, and an absent cluster is the client-side twin of that fail-closed rule |
| Detail 200 shape | The detail 200 body is a **bare `ManagedResource`** (`serveInventoryGet` returns `inventory.Resource` directly) — strict record shape check, no envelope state mapping, no 200-non-success branch, and **no observed-at/freshness provenance on the detail screen** (the panel shows the record only) | Verified in spec + handler; the clusters envelope/provenance pattern does not apply to detail |
| Provenance fields | Neither `ManagedResourcePage` nor `PolicyScopePage` carries a `source` field (unlike the clusters envelope). The read panel shows observed_at/freshness/completeness from the wire; the label is the static client-side read label, never a synthesized server provenance value | `additionalProperties: false` envelopes with no `source` member |
| Error mapping deltas vs clusters-read | Detail `400` → `missing` (matching clusters-read.ts:175-178 exactly); list `400` → `unavailable`. The client does **not** special-case non-local clusters — the server owns 403-forbidden (non-local namespace-list SAR denial) and state-only unavailable (FMC unconfigured) | Mapping is 1:1 with clusters-read, including its detail-400 branch |
| `policies.scope` → inventory link | Render the server-supplied `inventoryLink` provenance but navigate via the console route `/resources/{item.resource.id}?cluster={item.resource.cluster_id}` (same-origin proxy seam). **[Superseded for local mode by the #263 amendment above: hub-context links carry no `?cluster=`.]** | No direct browser access to internal services; the console route keeps one transport and normal Back semantics |
| `governance.policies` hub | Purpose-built `PoliciesHubScreen`: scope card live-links to `/policies/scope`, approval card renders the honest not-live-ready reason inline, audit card links to the already-live `/audit` | #164 checklist "Add the policy-to-inventory navigation"; screen contract: "Policy read and audit read are separate capabilities" |
| Fixture fallback | **None.** Live reads fail closed to their honest read states; fixture waves stay in the fixture-only preview entry, unmounted in standalone | ADR-012/#113 precedent: "never a fixture fallback" once the contract read is wired |
| Transport | Reuse the clusters-read pattern: `fetchFn` + `AbortController` deadline, `createXRead({ getToken })` host factory, Bearer when the deployment uses one, `credentials: same-origin`, `cache: no-store`, no retry/cache/fallback | Same reverse-proxy seam and auth boundary as #114/#218 wiring in `App.tsx` |

## 2. Files

**New (ui-core):** *(field lists below predate the #263 amendment — `clusterId`
is optional on both request types as of #263; see the amendment above.)*
1. `packages/ui-core/src/console/resources-read.ts` — typed client for the
   managed-resources list/detail contract (snake_case envelope). Exports
   `ManagedResourceRecord`, `ManagedScopeRecord`, `ResourcesRequest`
   (`{kind: "list", clusterId, cursor?, limit?}` | `{kind: "detail", resourceId,
   clusterId}`), `ResourcesReadOutcome {status, message?, data?, nextCursor?}`,
   `readManagedResources`, `createManagedResourcesRead`. List state mapping 1:1
   with clusters-read (200-state → ready/empty/partial/stale/data-withheld
   unavailable|forbidden|missing; 401 → forbidden; 403 → forbidden; 404 list →
   unavailable; 400 detail → missing, list → unavailable; 503 → unavailable).
   Detail: strict bare-`ManagedResource` shape check (no envelope), 404 →
   missing, 400 → missing.
2. `packages/ui-core/src/console/policy-scope-read.ts` — typed client for
   `GET /api/v1/console/policies/scope` (camelCase envelope, `kind:
   PolicyScopeList` const check). Exports `PolicyScopeItemRecord`,
   `PolicyScopeRequest {clusterId, cursor?, limit?}`, `PolicyScopeReadOutcome`,
   `readPolicyScope`, `createPolicyScopeRead`. Same error mapping; the client
   never special-cases non-local clusters (the server owns 403/unavailable).
3. `packages/ui-core/src/console/resources-page.tsx` — production
   `ResourcesPage` (list + detail), route-driven via `ConsoleRoute` params
   (`:resourceId`) and query (`?cluster=`), back navigation preserves the
   filter (`formatConsoleRoute`), `ReadStatePanel` provenance
   (observed_at/freshness/completeness from the wire; static client read
   label, no synthesized `source`), "Load more" only via server-issued
   `next_cursor` (user-initiated, no auto-paging), topology gate (local ⇒
   `local`, fleet ⇒ required `?cluster=`, unknown ⇒ honest unavailable, fleet
   without filter ⇒ honest missing/required-filter state; direct-linked detail
   without `?cluster=` ⇒ honest missing, no request), withheld data on every
   non-ready state, retry is user-initiated only.
4. `packages/ui-core/src/console/policies-scope-page.tsx` — production
   `PolicyScopePage`: server-derived inclusion/exclusion with provenance
   (`scope.source`, label validity incl. `invalid`/`absent` shown honestly,
   `cluster_scoped` ⇒ "no namespace inheritance"), current policy metadata
   (type/config reference/revision/threshold-or-unknown) kept separate from
   bounded historical evaluations, cursor paging, inventory link via console
   route. No Rego/ConfigMap contents, no mutation.
5. `packages/ui-core/src/console/policies-hub.tsx` — `PoliciesHubScreen` for
   `governance.policies`.

**Edited:**
6. `screen-renderers.tsx` — append entries for `resources.list`,
   `resources.detail`, `governance.policies`, `policies.scope`; extend
   `ConsoleScreenContext` with a nested `resources?: {topology, access,
   navigate, readResources?}` service object (mirroring the clusters precedent,
   so the page owns its topology gate and back-with-filter navigation) and
   `policyScopeRead?` (absent ⇒ not-live-ready fallback). Append-only, no other
   screen touched; **amend the file-header comment** that lists the carried
   services.
7. `ConsoleApp.tsx` — pass the two new reads through and **amend its header
   comment** (currently "Every non-chat screen renders its honest
   not-live-ready state until the upstream read contracts close" and the
   fixture-backed Clusters description — both become false after this change).
8. `packages/standalone/src/App.tsx` — build both readers with
   `createXRead({ getToken: () => authProvider.getToken() })`, unconditional,
   fail-closed (same comment discipline as the #112/kubernaut#2753 clusters
   wiring).
9. `screen-content.ts` — update readiness reasons for the four wired screens
   (name kubernaut#2584 as the contract source; deployment-gated).
10. `packages/ui-core/src/index.ts` — export the new modules/types.
11. Docs amendments (the durable readiness record):
    - `docs/design/console/scope-stage-5-fixtures.md` — scoped amendment:
      `resources.*` now mount live on the #2584 managed-resources contract;
      `overview` remains preview-only.
    - `docs/design/console/governance-stage-5-fixtures.md` — scoped amendment:
      `policies.scope` + `governance.policies` hub mount live; approval/
      administration/settings remain preview-only.
    - `docs/design/console/implementation-readiness.md` — extend the "scoped
      exception" paragraph (#113) to record the #172/#173 mounts and their
      contract references.
12. Tests:
    - `resources-read.test.ts`, `policy-scope-read.test.ts` — every wire state,
      malformed/extra-field bodies, camelCase-vs-snake_case strictness, label
      enums, cursor pass-through, timeout, token-seam failure, 404/403/400/503
      mapping (detail-400 → missing), no-retry/no-cache; plus the named
      fail-closed cases: an `empty` label contradicting non-empty `items` fails
      closed; `items` present-but-non-array vs omitted on both envelopes;
      bounded-array validation (`historicalEvaluations` ≤ 20,
      `matchedRules` ≤ 16); the bare-record detail shape (no envelope fields
      accepted, envelope-shaped detail body fails closed).
    - `resources-page.test.tsx`, `policies-scope-page.test.tsx`,
      `policies-hub.test.tsx` — route-param detail, filter preservation on
      back, unknown-topology gate, **direct-linked detail without `?cluster=`
      fails closed with no request issued**, **fleet list without a cluster
      filter fails closed with no request issued**, withheld data on
      denied/missing states, user-initiated retry/paging, a11y labels.
    - `e2e/console-foundation/resources.production.spec.ts` and
      `policies.production.spec.ts` — real app against contract-shaped mocked
      AF responses (mirror `clusters.production.spec.ts`), PR-blocking via the
      existing mocked e2e lane; **e2e-live is not touched** (#184 lane red,
      separate owners).

## 3. Boundaries

- No changes to: `fixture-scope.tsx`/`fixture-governance.tsx` behavior (they
  remain the isolated preview), the live Clusters read path (#112, wired to
  kubernaut#2750 merged as #2753 — do not regress), ApprovalReviewPage
  / chat-owner files, workflows/investigation fixtures, `e2e-live.yml`.
- No browser joins across reads (the resources page does not verify `?cluster=`
  against the clusters read; the server owns scope).
- Read-only everywhere: GET only; no endpoints/secrets/restart/test/save
  affordances on any screen in this wave (FedRAMP AU-9; ASVS V5 §4.2/§14.1
  fail-closed client behavior, §14.2 no client-side trust in server-omitted
  data).

## 4. Test/pyramid posture

Business-level behavior verified, not coverage padding: fail-closed on every
malformed/ambiguous wire shape; unknown topology never local; opaque IDs never
decoded; no data or provenance rendered on denied/missing; paging only via the
server cursor; per-screen independent authorization failure (AC-6 least
privilege is server-enforced and the client never presumes it). Target ≥90%
line coverage on the new modules, enforced by the existing coverage config.

## 5. Confidence score

**0.82 after the round-1 review amendments** — contract verified directly on
kubernaut origin/main (routes, schemas, required `cluster_id`, envelope
shapes, bare-record detail 200); the round-1 adversarial review's five major
findings (required cluster on direct links and fleet lists, missing `source`
field, bare-record detail shape, topology seam) are folded into the decisions
above. Residual risk: e2e mocking fidelity for the two envelope casings, and
design-owner sign-off on the hub screen's inline not-live-ready approval card
(flagged in the PR like ADR-012's flagged interpretation).

## 6. Round-1 adversarial review disposition

10 findings (5 major, 4 minor, 1 nit), all addressed in this revision:
detail-required `cluster_id` + direct-link fail-closed (F1), fleet-no-filter
fail-closed (F2), no synthesized `source` provenance (F3), bare-record detail
200 (F4), nested resources context seam with topology (F5), #218 → #112/#2753
citation fix (F6), ConsoleApp/screen-renderers header comment amendments (F7),
no client-side non-local special-casing (F8), detail-400 → missing (F9), named
test cases incl. empty-label contradiction and bounded arrays (F10).
