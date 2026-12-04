# Implementation Plan: #171 — Recorded investigations live reads (RR list + typed case read)

Ephemeral plan for branch `feat/171-investigations-live-reads`. Scope: the
Investigations screens (`investigations.list`, `investigations.case`) and their
data layer. `investigations.workspace` stays not-live-ready (#170). The
Overview read portion of #171 is a parallel session's territory and is not
touched.

## 1. Preflight findings (verified 2026-12-02)

| Question | Verified answer | Evidence |
| --- | --- | --- |
| Console REST read for investigations? | **Does not exist.** The AF OpenAPI console paths are `policies/scope`, `inventory/managed-resources` (+detail), and (post #2753/#2752/#2754) clusters, workflow catalog, correlation-ID audit lifecycle. No RR/investigations console REST read. | `api/apifrontend/openapi/apifrontend-v1.yaml` on upstream main; merged PRs #2753/#2752/#2754. |
| What did kubernaut#2564/#2565 actually expose? | PR #2589 (merged) landed the RAR decision-safety baseline: conditional decision writes, deadline/expiry handling, safe repeats, and a **bounded parent projection on approval-request reads**. It explicitly **deferred** typed/paged/redacted RAR-scoped review evidence and reviewed-content/version binding. Nothing landed for RR case lifecycle/history joins or workspace relationships. | Issue #2589 body; `pkg/apifrontend/tools/crd_tools.go` on upstream main. |
| RR list surface? | **Exists** as the typed MCP tool `kubernaut_list_remediations`: rows `{id, namespace, name, phase, kind, target}` + `count`. No paging contract, no provenance/timestamps, no alert scope. Namespace is server-injected (controller NS, ADR-057). | `pkg/apifrontend/tools/crd_tools.go` `ListRemediationsResult` on upstream main. |
| Typed case read surface? | **Partially exists**: `kubernaut_get_remediation` returns `{id, namespace, name, phase, kind, target}` (`detail` is declared but never populated). A missing RR fails with the verified marker `not found: the requested resource does not exist`. No lifecycle history, attribution, alert scope, or related-record joins. | `HandleGetRemediation`, `ToUserFriendlyError` (`ErrNotFound`) on upstream main. |
| Authorization markers at the MCP bridge? | `permission denied: …` tool-result text from `checkRBAC` (`mcp_bridge.go`), decoded console-side as code `-32000` (`mcp-wire.ts`); unauthenticated `/mcp` requests get HTTP 401 (`auth/middleware.go`). `-32002` is a **console-internal** convention (`mcp-client.ts`, PR #220), not a bridge marker — kept only as defensive parity. | `pkg/apifrontend/handler/mcp_bridge.go`, `auth/middleware.go`; `mcp-wire.ts`, `mcp-client.ts`. |
| Console transport seam to reach MCP from the browser? | `createScopedMcpClient` (proxy mode, same-origin `/mcp`) exists on main, fully tested, currently unwired. | `packages/ui-core/src/lib/scoped-mcp-client.ts`. |
| Precedent for MCP-based live reads? | PR #220 (#163, in flight, not to be touched): `approval-live.ts` adapter over a narrow `call` seam + host session manager. Clusters precedent (#112/kubernaut#2753): REST read adapter, honest read states, fixture fallback until host wiring. | `packages/ui-core/src/console/clusters-read.ts`, `clusters-page.tsx`; PR #220 diff (studied read-only). |

## 2. Scope decisions

| Decision | Choice | Rationale |
| --- | --- | --- |
| `investigations.list` | **Wire live** via `kubernaut_list_remediations` | The RR-list surface exists in the lane-resolved kubernaut. Readiness discipline: no paging metadata exists → the loaded page is presented as a loaded page (loaded count = post-exclusion rendered rows, explicitly not a fleet total; the wire `count` is not trusted or displayed); provenance is the read itself (source = tool read, observedAt = read time); per-row alert scope is **not supplied** by the tool and is never inferred from `target`. `phase` is a free server string (Go enum + `omitempty`, so `""` or an absent key = not yet reconciled is legitimate): unrecognized-but-string phases render **verbatim** as server-authoritative data — never excluded or guessed; an absent `phase` key maps to `""` (the "Not yet recorded" marker). Exclusion + `partial` (loss named) applies only to structurally malformed rows (missing/non-string `id`, present-but-non-string `phase`). |
| `investigations.case` | **Wire the typed RR read** via `kubernaut_get_remediation` (exact `rr_id`), with lifecycle/attribution/related joins rendered as explicit **not-supplied** markers | The typed RR case read exists; the lifecycle/history joins do not. Presenting what the server supplies, and honestly naming what it does not, is the #163-established pattern (`NOT_SUPPLIED_*`). No browser joins, no fallback to another record. |
| `investigations.workspace` | **No live wiring** | No verified-workspace-relationship surface exists anywhere upstream. Screen stays not-live-ready (#170 owns the workspace). |
| Missing surfaces | **File one upstream issue** on jordigilh/kubernaut specifying the required reads: typed RR case lifecycle/attribution read (scoped lifecycle/history joins), RR-list provenance/paging envelope, and a verified existing-workspace relationship read. Precedents #2723/#2753. | Task directive: do not fake a missing surface. |
| Fixtures | **Stay**, as the clearly-separated runtime fallback when a host does not supply the live read, synthetic-labeled, upstream issue linked in the fallback notice. **Authorization record:** the public #171 issue body does not itself authorize a fixture-backed production mount ("Synthetic screens from #162/#166 are presentation evidence only"), so the readiness-register amendment added by this change rests on (a) the #171 dispatch directive — "If a needed surface does not exist: do not fake it … keep fixtures as a clearly-separated runtime fallback with the issue linked, and land that state" — quoted in the public PR description that carries this work, and (b) an explicit design-owner sign-off request (ADR-012 style), reconciled with the "presentation evidence only" sentence by the synthetic labeling and fail-closed states. If design ownership rejects the sign-off, the fallback swaps to `NotLiveReadyScreen` at the unwired routes — a one-line change. | The fallback is only reachable when a host does not wire the service (the standalone `App.tsx` wires it unconditionally); it is covered at component level, not in the production e2e lane (matching the clusters precedent, which never tests its fixture fallback there). |
| Host wiring | A small `investigations-session` host module owning one scoped MCP client (proxy mode), recreated on auth-lifecycle change and fenced on `signout-started`, exposing a referentially stable read function | Read-only screens need no reviewer identity or incarnation machinery; duplicating PR #220's full `ApprovalsSessionManager` would maximize its conflict surface. Known conflict risk with #220 in `App.tsx`/`ConsoleApp.tsx` is accepted and kept to additive prop pass-through lines. |

## 3. Files

New (console/ui-core):
- `packages/ui-core/src/console/investigations-read.ts` — live adapter: narrow
  `InvestigationsLiveCall` seam `(name, args) => Promise<McpResult>`;
  `readInvestigationsList()` and `readInvestigationCase(rrId)`; strict wire
  validation (structural malformation — missing/non-string `id`, non-string
  `phase` — excludes the row and yields `partial` with the loss named;
  unrecognized-but-string phases render verbatim); error classification
  (`permission denied:` → forbidden; 401 (and `-32002` as console-side
  defensive parity) → forbidden with auth-loss observation; `not found:` →
  missing; fence markers (`MCP client invalidated`, `MCP session
  superseded`, `MCP authorization unavailable`, invalid-scoped-response) →
  `unavailable` with an explanatory message — **no ninth read state**; else
  unavailable). A 10s deadline across the call maps a hung transport to
  `unavailable` (timed out). No retry, no cache, no fixture fallback inside
  the adapter.
- `packages/ui-core/src/console/investigations-page.tsx` — production screens
  for `investigations.list`/`investigations.case` (shared read-state
  presentation, provenance line, loaded-count honesty, exact-ID case read,
  back navigation via host `navigate`, explicit retry for unavailable, no
  workspace affordance in live mode). Without the host service →
  `FixtureInvestigations` fallback (embedded, synthetic note + upstream issue
  link).
- `packages/ui-core/src/lib/investigations-session.ts` — host-owned scoped
  MCP client + auth-lifecycle fence (subscribe
  `subscribeAuthLifecycleNotifications`; `signout-started` invalidates;
  any other notification recreates the client).

Modified:
- `packages/ui-core/src/console/screen-renderers.tsx` — append
  `investigations.list`/`investigations.case` renderers + context field
  (append-only registry).
- `packages/standalone/src/console/ConsoleApp.tsx` — additive `investigations`
  prop pass-through.
- `packages/standalone/src/App.tsx` — construct the investigations session and
  pass its read (module-level, mirroring `clustersRead`).
- `packages/ui-core/src/index.ts` — export the new public types/factory.
- `packages/ui-core/src/console/screen-content.ts` — update readiness reasons
  for `investigations.list`/`investigations.case` (surface wired; missing
  joins named; upstream issue linked).
- `packages/ui-core/src/console/fixture-investigations.tsx` — fallback notice
  links the upstream issue (fixtures otherwise unchanged).
- Docs: `docs/design/console/implementation-readiness.md` register rows,
  `docs/design/console/investigation-stage-4-matrix.md` live-seam section.

Upstream (GitHub issue only, no code): jordigilh/kubernaut —
"[Feature] Console investigations reads: typed RR case lifecycle read, RR-list
provenance/paging, verified workspace relationship" referencing #171, #855,
precedents #2723/#2753.

## 4. Tests (pyramid: unit-heavy, one mocked-browser lane)

Unit (`investigations-read.test.ts`):
- Wire mapping: valid rows → ready; empty rows → empty; unrecognized-but-string
  phase renders verbatim; structurally malformed row (missing/non-string id,
  non-string phase) → excluded with `partial` and the loss named; malformed
  envelope → unavailable (fail closed); loaded count is post-exclusion rows
  and the wire `count` is not displayed.
- Case read: exact rr_id passed through; `not found:` → missing with no data;
  `permission denied:` → forbidden with no data; 401 (the verified upstream
  signal) → forbidden + onAuthLost fired once, `-32002` kept as the
  console-parity case; malformed payload → unavailable; empty rr_id →
  missing without a call.
- No alert-scope inference: target fields never populate alert scope. An
  empty-string phase (legitimate not-yet-reconciled) renders an explicit
  "not yet recorded" marker, never a blank cell.
- Filters: **deferred in this slice, as a recorded decision.** The list tool
  accepts server-side `phase`/`kind`/`name` filters, but there is no
  qualified projection/provenance envelope for filtered reads and the screen
  has no filter UI today; #171's filter AC is addressed by this recorded
  deferral and a follow-up note, not silently.

Component (`investigations-page.test.tsx`):
- All eight read states on list and case; empty ≠ denied ≠ unavailable.
- Direct link to an unknown/mismatched caseId → missing, no data, no fallback
  row.
- Forbidden/missing withhold rows and counts (AC-6/ASVS V4.1: denied read
  leaks nothing).
- No workspace affordance in live mode; fallback mode (service absent) mounts
  the synthetic-labeled fixture with the issue link.
- Retry button refetches unavailable only; no automatic replay.
- Route change between list and case keeps request/outcome pairing (loading,
  never stale plausible data — ClustersPage `sameRequest` pattern).

Session (`investigations-session.test.ts`):
- `signout-started` invalidates the client (subsequent reads fail closed);
  revalidate notification recreates it; stable read identity across renders.

Mocked e2e (`e2e/console-foundation/investigations.production.spec.ts`):
- Route `/investigations` and `/investigations/case/:id` with `/mcp` fully
  mocked at the JSON-RPC surface (initialize + tools/call); assert ready rows,
  provenance, not-supplied markers, forbidden and missing states withhold
  data. Every `/api` and unrouted `/mcp` request fails closed. The
  fixture-fallback state is covered at component level only (the standalone
  host wires the read unconditionally, so the fallback is unreachable in this
  lane — same as the clusters precedent).

Coverage target: ≥90% statements/branches on the three new source files;
tests verify business-level behavior (honest states, no leakage, no invented
joins), tied to FedRAMP AC-6 (least privilege — server-authoritative
forbidden), AU-6 (provenance/freshness honesty), OWASP ASVS V4.1/V5.1
(access control fails closed; no data on denied/missing) — no
coverage-only tests.

## 5. Sequence

1. File the upstream issue (needed for links in code/docs).
2. Adapter + unit tests.
3. Page + component tests.
4. Session + renderer + host wiring + exports.
5. Readiness reasons, fixture fallback notice, docs.
6. Mocked e2e spec; run `pnpm test`, `pnpm lint`, `pnpm build`, mocked e2e
   lanes (`console-foundation`, `console-production`).
7. Adversarial review loop #2 (implementation), address, re-run.
8. PR to main referencing #171; `pr.watch` pipeline + CodeRabbit.

## 6. Confidence

**0.78** (after adversarial plan review; findings 1-7 addressed). High
confidence in the surface findings (read from upstream main source and merged
PR records) and in the adapter/page pattern (two in-repo precedents).
Residual risks: (a) PR #220 conflict surface is wider than App.tsx/
ConsoleApp.tsx — it also modifies `screen-content.ts`, `index.ts`,
`scoped-mcp-client.ts` (adds backend-incarnation options) and both App tests;
rebase and re-verify after it merges. `investigations-session` deliberately
does not adopt backend-incarnation fencing: the screens are read-only with no
drafts or receipts, and the scoped client's expired-session re-handshake on a
later explicit call is the accepted fallback; this rationale is recorded in
the module. (b) `/mcp` e2e mocking under Playwright may need session-header
handling beyond the unit-level `fetchFn` mocks — spike in step 6, fall back to
component-level coverage of the same behaviors if the lane proves brittle.
(c) Whether the deployed browser persona grants `kubernaut_list_remediations`
is deployment-variable — out of scope here, the forbidden state is the honest
rendering and live-lane qualification belongs to #184/#215.

## 7. Plan-review disposition

**Loop 1** (verdict PLAN NEEDS CHANGES, 7 findings — all addressed): (1)
fixture-fallback authorization record added; (2) `-32002` attribution
corrected to a console-internal convention, 401 is the verified upstream
signal; (3) unknown-phase policy inverted — verbatim rendering, exclusion
only for structural malformation, loaded count defined post-exclusion; (4)
unreachable e2e fallback assertion dropped to component level; (5) PR #220
conflict surface expanded and incarnation decision recorded; (6) 10s read
deadline added; (7) fence markers map onto `unavailable`, no ninth state.

**Loop 2** (verdict PLAN NEEDS CHANGES, 1 major + 3 minors — all addressed):
(1) the authorization record no longer cites the private dispatch as a public
source; it rests on the PR description quote plus a design-owner sign-off
request with a `NotLiveReadyScreen` swap as the fallback; (2) the auth-loss
unit test now exercises 401 as the primary case; (3) empty-string phase
renders an explicit "not yet recorded" marker; (4) filters are a recorded
deferral with rationale, not an omission.

## 8. REST-contract migration (kubernaut#2763, merged 2026-12-04)

The frozen wire contract landed as kubernaut PR #2763. This slice swaps the
console from the MCP tools to the three REST console reads, verified against
`origin/main` of kubernaut at the openapi spec (`apifrontend-v1.yaml`):

| Decision | Choice | Rationale |
| --- | --- | --- |
| Transport | REST via `createInvestigationsRead({getToken, fetchImpl, baseUrl, timeoutMs})` (clusters-read.ts pattern: one deadline across token + read, Bearer when the deployment uses one) | The reads are now console REST reads behind consoleReadChain; the scoped-MCP seam for these screens is deleted with its session module. |
| List | `GET /api/v1/console/remediation-cases` — strict envelope validation (source const, observed_at RFC3339, completeness enum, paging {limit, has_more, next_cursor?}); rows now carry the alert summary; `Load More` appends pages through the opaque cursor; loaded count is accumulated rows, never a total | Same state mapping as clusters: success→ready, empty→empty, partial→partial; unavailable/forbidden/not_found state-only; 401/403→forbidden, 404-list→unavailable, 400→unavailable, 503→unavailable. |
| Case | `GET .../{rr_id}` — typed record with spec-sourced alert scope, lifecycle (phase progress, conditions, completion status), attribution (mutation-only operator_audit + bounded DS enrichment with truncated flag + explicit not_recorded markers); exact-identity binding on the echoed id; (partial, partial) pair only | Removes the "Original alert scope" and "Recorded lifecycle history and attribution" markers. `related.approval_request` stays cut (#2565/#2589), so the related-records marker stays. |
| Workspace | `GET .../{rr_id}/workspace` — verification outcome always rendered; session data only when verified; rr_id echo must equal the request or the read fails closed | Verified outcome renders the "Open existing workspace" affordance into the #170 route (which honestly renders not-live-ready); unverified/missing render no affordance; a failed relationship read renders an honest unavailable line without data. |
| RBAC note | The operator `kubernaut-console-reader` ClusterRole update is a tracked cross-repo follow-up NOT yet landed — until it ships, installs fail closed forbidden | Honest forbidden is the correct rendering; no client workaround. |
| Auth lifecycle | The page's sign-out fence and revalidate-refetch behavior are unchanged | The transport changed, not the ownership rules. |

Tests: adapter unit tests re-grounded on the REST wire (envelope validation,
state mapping, exact-identity, withheld-workspace, cursor continuation);
component tests for the new fields, Load More, and the workspace affordance;
the mocked production e2e swaps the /mcp JSON-RPC mocks for the REST
contract surface.
