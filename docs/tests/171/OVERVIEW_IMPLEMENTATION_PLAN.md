# Implementation Plan: Issue #171 remaining scope — operational Overview read

Ephemeral plan for the Overview-only remainder of #171 (the investigations
list/detail/workspace reads landed in PRs #223/#235 and are out of scope here).

## 1. Preflight conclusions (2026-12-08)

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
reads** (remediation cases #2763 first), tracked in kubernaut-console#171.
(2) kubernaut#857 (fleet-dashboard Backstage epic) is **deprecated** —
console features live in this project — resolving #171's coordination
obligation. The seam's honest state names kubernaut-console#171 as the open
tracker; the landing switch (N05) is gated on the composition slice
shipping.
