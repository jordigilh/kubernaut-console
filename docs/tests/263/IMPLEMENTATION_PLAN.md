# Implementation Plan — #263: align console cluster_id with the no-token identity model

Upstream contract: DD-AF-022 v2 (kubernaut#2792), implemented by kubernaut PR
jordigilh/kubernaut#2796 (in CI/review at dispatch time). **Breaking contract
change against already-shipped console reads — GA-blocking.**

## 0. Preflight verdict

Verified against the current worktree (origin/main):

- `ConsoleClusterID` today is console-required on every managed-resources /
  policy-scope request (`resources-read.ts`, `policy-scope-read.ts` both guard
  `clusterId.trim() === ""` → `missing`), and local topology defaults
  `clusterId: "local"` in `resources-page.tsx:93` and
  `policies-scope-page.tsx:43` — exactly the behavior #263 removes.
- Call sites that assert or send `cluster_id=local`: the two adapters and their
  UT suites (`resources-read.test.ts`, `policy-scope-read.test.ts`), the two
  pages and their UT suites, e2e `console-foundation/resources.spec.ts`,
  `policy-scope.spec.ts`, `resources.production.spec.ts` (#226
  deploymentMode=local gate). `workflows.production.spec.ts`,
  clusters/investigations/audit specs and the fixture harness
  (`console-foundation-browser.tsx`) carry no `local` cluster assertions
  (topology-only) — no change needed there.
- No console UI models the hub as a selectable cluster named "local": the
  Clusters screen is fleet-only (N04); the only `local` modeling is the
  request-parameter default being removed.
- `ConsoleApp.tsx` wiring passes the adapters through unchanged; loosening the
  request type is backward compatible for the host.

## 1. Scope decisions

| Decision | Choice | Rationale |
| --- | --- | --- |
| Request parameter | `clusterId` becomes optional on `ResourcesRequest` / `PolicyScopeRequest`; absent or `""` ⇒ omit `cluster_id` entirely (hub). Present-but-blank (e.g. `"  "`) keeps the honest `missing` fail-closed — a present value is never silently rerouted to the hub (N04 twin: absent never silently becomes a named cluster, and a named selection never silently becomes the hub). | DD-AF-022 v2: `ConsoleClusterID` `required:false`, `minLength:0`, empty allowed; absent/empty = hub. |
| Local-mode list | Topology `local` ⇒ request with **no** `clusterId` (drop the `local` default). An explicit `?cluster=` filter in local mode is out of scope: rejected honestly (no request, missing state), never silently dropped to the hub. | Issue item 1/2; review round 1 (mockup parity: "the deep link is not broadened to a global inventory"). |
| Local-mode detail | A local-topology detail link without `?cluster=` issues the **hub** read with no `cluster_id`. An explicit `?cluster=` in local mode is out of scope and rejected honestly (no request) — never silently dropped to the hub and never fleet-routed from a local deployment. Fleet/unknown without a filter still fail closed. | Consequence of the no-parameter hub model; fail-closed semantics preserved everywhere a selection exists; review round 1 (mockup parity). |
| Fleet mode | Unchanged: CRD-derived cluster IDs from `?cluster=`, required, never defaulted. | Issue item 4. |
| Record-level `cluster_id` | **Unchanged** (strict non-empty wire validation). Whether hub-served records carry an absent/empty `cluster_id` is not stated by the issue and must be re-verified against the merged upstream spec before contract-freeze. | Do not invent hub wire shapes (issue: "Do NOT invent hub fallback behavior anywhere"). |
| Links | Local-mode list rows and policy-scope inventory links stop carrying `?cluster=` (the request context is the hub). Fleet links keep `?cluster=<fleet id>`; both pages build fleet links from the page's validated request context, not the served record's own cluster_id. | Absence-of-selection model (issue item 5); review round 1 consistency finding. |
| `inventoryLink` provenance | Still rendered as server-supplied text; e2e fixtures updated to the queryless shape. | Presentation-only. |

## 2. Steps

1. `resources-read.ts`: `clusterId?: string` on both request variants; build
   the query without `cluster_id` when absent/empty; keep the blank-guard;
   update header comments.
2. `policy-scope-read.ts`: same for `PolicyScopeRequest`.
3. `resources-page.tsx`: `clusterForRead` — local list ⇒ no clusterId; local
   detail without filter ⇒ hub read; row links use the request context only;
   update header comments.
4. `policies-scope-page.tsx`: local ⇒ no clusterId; `inventoryHref` drops
   `?cluster=` when the request context is the hub; header comments.
5. UT updates (business-level, tied to AC-6/AC-12 presentation adjunct,
   SOC 2 CC6.1/CC6.3, ASVS V4/V14): adapters assert queryless hub URLs and
   fail-closed blank values; pages assert local reads with no clusterId,
   local drill-in, fleet behavior unchanged.
6. e2e: `resources.spec.ts`, `policy-scope.spec.ts` (fixture lane) and
   `resources.production.spec.ts` (#226 gate: served `deploymentMode=local`
   now issues the live read with **no** `cluster_id`).
7. Docs: `design-and-navigation.md` (topology/cluster paragraph),
   `decisions.md` N04 note, amendment on `docs/tests/172-173/IMPLEMENTATION_PLAN.md`,
   CHANGELOG entry.
8. Adversarial review loops (subagent, Engram-grounded) until no new
   addressable findings; then PR linked to #263, noting the #2796 dependency
   and merge-ordering constraint.

## 3. Sequencing / verification gate — CLOSED (2026-12-08)

kubernaut#2796 **merged** (`433cda8fc` on kubernaut main). Gate re-verified
against the merged spec and handler:

1. **Hub record `cluster_id` shape — resolved:** merged main serves hub
   records with `cluster_id: ""` (field required on the wire; empty = the
   nameless hub; only FMC-dispatched fleet records carry a name). `wireResource`
   now maps an empty `cluster_id` to `clusterId: undefined` (hub record) and
   fails closed on an absent or non-string value; local-mode fixtures use the
   merged hub shape; the Cluster field renders "Not applicable — hub cluster"
   for hub records.
2. **Parameter optionality — verified:** `ConsoleClusterID` on merged main is
   `required: false`, `minLength: 0`, absent/empty = the hub — matches the
   adapters' queryless hub URLs exactly.
3. **Fail-closed routing — verified:** the merged spec text pins "a non-empty
   identity that cannot be routed fails closed (never a hub fallback)" — a
   fleet cluster actually named `local` gets ordinary fleet routing.

The console PR may land once CI is green; the #184 live-lane spec flip lands
with or after it, before the next live-lane dispatch.

## 4. Confidence score

**0.78** — high confidence on the console-side surface (all call sites
enumerated via Engram; request-side change is exactly what the issue
mandates), discounted for (a) the unmerged upstream spec — hub record
`cluster_id` shape and local-detail-read semantics are inferred, not
spec-verified; (b) the local-mode detail-without-filter gate change is a
consequence, not an explicit issue line item. Both are flagged for the
pre-merge re-verification gate in §3.

## 5. Post-PR CodeRabbit round (PR #266, comment 4830154524)

Finding (Minor · Functional Correctness, validated): in
`e2e/console-foundation/policy-scope.spec.ts` the hub-omission test asserts
`requests[0]` immediately after the "Scope policy" **heading** check — the
heading renders before the read effect fires, so the route callback may not
have recorded the request yet; `new URL(requests[0])` can throw on
`undefined` (intermittent failure).

Sibling audit (facts — no other racy instance of the pattern;
`policy-context.spec.ts:132-141` uses the same request-array pattern but
behind the data-dependent `Health: degraded` wait, and the chat fixture
specs guard with `expect.poll` before indexing):
- `resources.spec.ts` "local topology addresses the hub…": `requests[0]` is
  accessed only after `Resource ID: res-e2e-a` is visible — data-dependent
  (the read completed), safe.
- `resources.spec.ts` "pages forward…": `requests[1]` accessed after the
  appended page's record is visible, safe.
- `resources.production.spec.ts` #226 gate: the `cluster_id`-absent loop runs
  after `Resource ID: res-e2e-a` is visible, safe.

Plan:
1. Move the `requests[0]` assertion in the policy-scope hub-omission test
   below the auto-waiting `Effective scope: Managed` check (CodeRabbit's
   suggested diff — read data implies the request was recorded), and use
   the robust expected-value form `new URL(PAGE, page.url()).origin + API`
   so the assertion cannot throw a raw TypeError if the array is ever
   empty again — it would produce a Playwright diff instead.
2. No other code change; reply inline to comment 4830154524 with the action.
