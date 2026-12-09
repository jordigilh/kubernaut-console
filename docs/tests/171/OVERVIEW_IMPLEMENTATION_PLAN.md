# Implementation Plan: Issue #171 remaining scope — operational Overview read

Ephemeral plan for the Overview-only remainder of #171 (the investigations
list/detail/workspace reads landed in PRs #223/#235 and are out of scope here).

## 1. Preflight conclusions (2026-12-08)

> **Rev-1 sections:** §1–4 below describe the superseded dedicated-seam
> design; §5 (composition slice, rev 2) is the shipped delivery.

| Question | Finding | Evidence |
| --- | --- | --- |
| Upstream Overview read contract? | **None exists.** The complete kubernaut main console read surface is: `policies/scope`, `policies/context`, `inventory/managed-resources` (+detail), `workflows` (+detail), `audit/lifecycle`, `clusters` (+detail), `remediation-cases` (+detail/workspace), `executions` (+detail/verification). No overview, summary, aggregate, health or KPI projection. | `api/apifrontend/openapi/apifrontend-v1.yaml` on kubernaut main (all `/api/v1/console/*` paths enumerated); `pkg/apifrontend/handler/router.go` read registrations. |
| Fleet Overview tracker | kubernaut#857 is open (milestone v1.6.z, status Todo, no PR). It is the coordination point #171 names for fleet Overview scope, but it tracks the fleet-dashboard *requirements* (KPI cards / cluster health grid / aggregated metrics — a Backstage-plugin epic whose shape the console must not render without an authoritative sanitized projection), not a console read projection. **No console overview read DD or issue is tracked anywhere;** one in the #2584/#2763 pattern is the vehicle that would feed this seam. | Upstream issue #857; kubernaut issue-title search. |
| #226 deployment-mode gate | Topology is chart-templated `deploymentMode` (`fleet`/`local`), fail-closed `unknown`; the Overview must derive its explore surface from topology, never from cluster counts, and must not fabricate cluster context. | `deployment-topology.ts`, `App.tsx` runtime-config loader. |
| #263 no-token cluster_id model | Local mode carries no `cluster_id` anywhere. The Overview sends no request at all today and invents no cluster identity or relationship. | PR #266 (a34ece8), DD-AF-022 v2. |
| Current `/overview` state | Route, registry entry, section mapping and heading exist; screen renders the generic `NotLiveReadyScreen`. Readiness reason already states "no dashboard aggregate is authorized". | `routes.ts:41`, `registry.ts`, `screen-content.ts:44`, `ConsoleApp.tsx`. |

**Delivery decision (per the #236 workspace precedent and the pre-contract
screens):** design and mount a purpose-built Overview screen at the production
`/overview` route, wired to a host-injected read-service seam, failing closed
with the pending-upstream-contract reason (kubernaut#857). No fixture
presentation, no invented live API, no adapter — because there is no wire
contract to adapt. The seam type is conservative and awaits the upstream
contract; nothing in the standalone host wires a read.

## 2. Scope

**In scope**
- `overview-read.ts`: typed seam (`OverviewAttentionRecord`,
  `OverviewReadOutcome`), upstream-issue constant, pending-contract message.
  Types only — no adapter, no URL, no wire validation (inventing a wire format
  would be faking a contract).
- `overview-page.tsx`: the OverviewScreen. Access gate (deny ⇒ the reader
  never fires), honest read-state machine through `ReadStatePanel`
  (loading/ready/empty/partial/stale/unavailable/forbidden/missing with
  provenance), attention records rendered verbatim with not-recorded markers,
  direct links to exact case identity only, topology-specific explore links
  (resources always; clusters fleet-only; unknown names unknown), retry only
  for a service-declared unavailable, no counts, no KPI, no health claims.
- Renderer registry entry + `ConsoleScreenContext.overview` +
  `ConsoleApp` `overviewRead` host prop (session-fence gated exactly like the
  other readers: withdrawn while the session is unverified, remounted on
  session-generation change).
- Standalone host: mounts the screen via the context it already owns; wires
  **no** read (none exists).
- Tests: UT matrix (component), IT (ConsoleApp wiring + session fence),
  production browser lane (direct link, honest state, no `/api` requests,
  explore navigation).
- Docs: readiness-register amendment, readiness-reason update, CHANGELOG.

**Out of scope / non-goals**
- Any aggregate, KPI, fleet-health, urgency-count or success-rate surface
  (#171: forbidden without an authoritative projection; #857 when it lands).
- An adapter or URL for an overview read (no contract).
- Fixture fallback for `/overview` (the #171 rev-2 fixture amendment covers
  investigations list/case only; the workspace precedent keeps honest
  not-live-ready for uncovered routes).
- Workspace relationships for historical records (exact case identity links
  only).

## 3. Test mapping (pyramid invariant: UT logic, IT wiring, browser journey)

| Layer | ID | Verifies |
| --- | --- | --- |
| UT | `overview-page.test.tsx` | Full status matrix incl. provenance and withheld data on forbidden/missing; deny-does-nothing; pending-contract message with no service; retry only with a service; not-recorded markers; no invented counts/links; topology link rules (fleet/local/unknown). |
| IT | `ConsoleApp.test.tsx` (new block) | `/overview` mounts the screen; supplied `overviewRead` renders attention; session fence withdraws the reader; explore links navigate. |
| Browser | `e2e/console-foundation/overview.production.spec.ts` | Direct link renders the honest pending state; zero `/api` requests; unknown-topology explore surface; SPA navigation to `/resources`. |

Control objectives: AU-6 (read honesty: provenance on data, honest states
otherwise), AC-6/AC-12 (denied/missing withhold all data; unverified session
withdraws the reader), SOC 2 CC6.1/CC6.3 and OWASP ASVS V4/V14 (no
unauthorized data rendered; the `access` list is a presentation gate that
suppresses the reader and links — authorization itself remains
host/server-side per N03, never a browser claim).

## 4. Confidence score

**0.86.** High confidence in the delivery pattern (three precedents in-tree:
#236 workspace screen, #173 settings screens, pre-contract screens) and in the
preflight (upstream OpenAPI enumerated; #857 open). Residual risk: (a) the
seam shape may not match whatever #857 eventually freezes — acceptable, the
seam is host-injected and unwired, a one-adapter change later; (b) review may
prefer the generic `NotLiveReadyScreen` over a purpose-built screen with a
pending state — the settings-screen precedent supports the purpose-built
choice because the screen carries real navigation surface (topology-specific
links) that the generic fallback cannot render.

**Postscript (2026-12-08, post-review):** two design rulings landed after
the reviews. (1) An upstream tracker was briefly opened (kubernaut#2813,
dedicated overview read endpoint) and then **closed not-planned** on the
design-owner ruling that a duplicate/derivable API is bad design: the
Overview is delivered by **composing the existing qualified per-surface
reads**. (2) kubernaut#857 (fleet-dashboard Backstage epic) is
**deprecated** — console features live in this project — resolving #171's
coordination obligation.

## 5. Composition slice (rev 2, same day) — TDD delivery

The seam-only delivery no longer completed #171 once the composition ruling
landed (the reads exist; the design says compose them), so the Overview was
reworked in-place on this PR:

| Aspect | Decision |
| --- | --- |
| Tile | "Recorded remediation work": the kubernaut#2763 case-list read consumed through the SAME host-injected investigations service the /investigations screens use — no new adapter, no new service, no dedicated overview API. |
| Honesty | Rows verbatim (alert summary, target, phase, startedAt) with explicit not-recorded markers; the loaded page is never a total (has_more ⇒ more-may-exist note + route to the full list); NO client-side attention filtering; no counts/KPI/health anywhere. |
| Identity | Exact-identity case links only (shared `validCaseReference`); never an invented workspace relationship. |
| Fencing | The service-level investigations auth fence (#171) governs the tile; the #249/#252 generation remount discards prior-session rows. A fenced service outcome renders the honest denial with all rows withheld. |
| Stability | The list read is memoized on service identity — unrelated re-renders never reset the tile to loading (regression IT, proven red under mutation). |
| No service | The honest not-live-ready state (no retry against nothing, `data-not-live`). |

Test mapping (pyramid invariant, TDD red→green; the IT and browser lanes
were verified load-bearing via mutation): UT matrix (18 cases: status
vocabulary, withhold rules, deny-does-nothing, exact identity, scope gates,
topology, identity stability), ConsoleApp IT (mount, composition wiring +
exact-case navigation, service-fence denial + recovery, re-render identity
stability), production browser lane (5 tests: contract-shaped composition
render, fail-closed unavailable with retry, no-aggregate claim, explore
surface, scoped Back return). Control objectives unchanged: AU-6, AC-6/
AC-12, CC6.1/CC6.3, ASVS V4/V14; N03 presentation-gate wording throughout.

**Confidence score (rev 2): 0.9.** The composition rides an already-merged,
already-fenced read contract (#2763) and reuses the exact service and guard
code the investigations screens exercise in production; the removed
dedicated-seam uncertainty (rev 1's main residual risk) is gone. Remaining
risk: duplicated first-page fetch when a user visits both /overview and
/investigations (accepted — no caching is authorized without a contract;
each screen owns its read), and future tiles (approvals, resources) will
need their own composition decisions.

## 6. Post-review addendum (rev 3, 2026-12-09): unresolved CodeRabbit comments

Triage (Engram recall + in-tree evidence; no memory precedent found — the
authoritative precedent is `investigations-page.tsx:305`):

| Comment | Triage | Action |
| --- | --- | --- |
| #4850623861 — implementation-readiness.md rev-1 passages still name kubernaut#857 as coordination point and an upstream contract/adapter as the path | **Valid.** The superseded banner alone leaves contradictory instructions in the trail. | Scope the rev-1 reduction explicitly to the contradictory live-instruction sentences (#857-as-coordination-point, the pending-contract seam description, the adapter-into-seam path); RETAIN the rev-1 content not duplicated in rev 2 or N05 — the explore-surface topology-honesty constraints (#226 gate; clusters fleet-only; #263/PR #266 no-token cluster_id) and the no-retry-against-nothing constraint — relocating them into the rev-2 paragraph. Rev 2 stays authoritative; model framing: `screen-content.ts` readiness reason. |
| #4850623869 — retry offered for a synthesized (rejected-read) unavailable, violating the tile's stated "service-declared only" rule | **Valid inconsistency, wrong fix direction.** The origin-agnostic retry on `unavailable` matches the cross-screen contract: `investigations-page.tsx:305` and both settings screens (`settings-screens.tsx:132,175`, the other `useReadOutcome` consumers) offer retry on any `unavailable` when a service is wired; no screen in the tree distinguishes origins, and origin-tracking would ripple a `useReadOutcome` API change into the settings screens. `#171`'s no-replay rule concerns write results, not user-initiated read refetches. | Correct the documented rule to the actual (and intended) semantics, stated completely: retry is offered for unavailable outcomes including a failed read; never for denied/missing; and never when no host service is wired. Extend the EXISTING test at `overview-page.test.tsx` (the rejected-read branch) — retitle to drop "service-declared" and assert the Retry button is present after a rejected read and that Retry refetches (call count 2). |

Note: plan §2's "retry only for a service-declared unavailable" wording is
superseded by this section's corrected rule (§3's "retry only with a
service" remains true under the new semantics). No CHANGELOG entry: the
changes are comment/doc/test-only with zero behavior change; this §6 record
is the trail.

Confidence: 0.95 (doc edit + one comment/UT change; no behavior change).
