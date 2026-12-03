# Implementation Plan: #114 — Audit/Compliance page (remediation lifecycle by correlation ID)

Status: ephemeral plan, revision 3 after adversarial review loops 1–2 (7 + 5 findings addressed).
Session worktree: `console-audit-114`, branch `feat/114-audit-page`, base `origin/main`.
Confidence score: **0.88** (rev 4 after loops 1–3; all adversarial loops' findings
resolved and verified against source; residual risk is only
presentation detail).

## 0. Preflight conclusions (evidence-grounded)

- **Not live-ready, by verified upstream fact.** kubernaut #2564/#2565 closed via PR
  #2589, whose PR body and `docs/testing/TEST_PLAN_2564_2565_RAR_APPROVAL_SAFETY.md`
  (inspected at kubernaut `origin/main` = `5e443dcdae3be3868ef607264e162ad26bea63b6`)
  explicitly defer *"typed, paged, redacted RAR-scoped audit evidence and broader
  audit-review UI"*. The backend has `QueryAuditEvents` by `correlation_id`
  (BR-AUDIT-005) and the `l3-audit` persona holds `kubernaut_get_audit_trail`
  (RRID-scoped, lifecycle-phase grouped), but **no qualified console read contract
  exists**. A focused upstream issue will be filed on jordigilh/kubernaut requesting
  the correlation-ID lifecycle audit read contract for this screen (no upstream code).
- Routes `/audit` (governance.audit) and `/audit/events/:eventId` (audit.event)
  already exist from #169 with a `NotLiveReadyScreen` fallback; `sectionForScreen`
  maps both to the `policies` section. Production dispatch lives in
  `packages/standalone/src/console/ConsoleApp.tsx` (shared file — append-only edit).
- Fixture wave pattern: `fixture-governance.tsx` + `governance-fixtures.ts`
  (exact-ID fail-closed lookups, capability-separated access, ReadStatePanel
  read-state discipline, case filter survives detail/return).

## 1. Scope decisions

| Decision | Choice | Rationale |
| --- | --- | --- |
| Live vs fixture | Fixture-backed synthetic presentation in the fixture wave; **no fixture data at production routes** | #2589 deferred the audit-read contract; `implementation-readiness.md:49-51` — the governance wave is "synthetic presentation only" — and `:55` permits "clearly separated typed fixtures … not … presented as live-ready"; `governance-stage-5-fixtures.md:6` — "does not mount in standalone" (loop-1 finding 1, option (a)) |
| Production route content | Purpose-built `AuditTrailScreen`/`AuditEventScreen` render the honest not-live-ready state by default (no data source wired) and accept an injectable scoped read result for future qualified wiring; ready states are exercised via fixture preview + unit tests | Delivers the audit page component + route registration without presenting fixtures as live; keeps the #168/#2589 follow-ups named on screen |
| Compliance-evidence export | **Deferred, out of scope** | screen-inventory actions: "loaded search/filter/read; no raw export"; no evidence-packaging/integrity contract exists; AU-9 export-then-edit risk. Recorded for follow-up |
| Correlation-ID resolution invariant | A correlation ID resolves iff **every** event carrying it resolves, within scope, to **exactly one** case; an empty event set, any event of that correlation belonging to another case or an unresolvable case ⇒ `missing` — never a partial or borrowed record's events (review finding 2) | BR-AUDIT-005 reconstruction semantics; screen-contract "invalid case filter cannot widen scope" |
| Lifecycle phases | Adopt the upstream `kubernaut_get_audit_trail` phase vocabulary verbatim: Signal Processing, Triage, RR Creation, Investigation, Workflow Discovery, Approval, Execution, Effectiveness, Other (`pkg/apifrontend/tools/audit_phase_mapping.go`; "unknown" is prose, not a phase value — loop-2 finding 4); the human-actor approval-decision event lives in the Approval phase | AU-3 attribution story + future live-contract parity |
| Ordering | Newest-first (time desc) within each phase group and for the ungrouped list; asserted in tests (review finding 4) | screen-contracts.md:56 "newest-first among loaded records" |
| Actor attribution | Surface actor (kind service/human) vs initiator vs reviewer separately per event; human acting user on the approval-decision event | AU-3; BR-INTERACTIVE-005/WithActingUser analog |
| AC-6 gating | Audit capability fails closed, by wiring state: when a capability source is wired and lacks audit ⇒ `forbidden`; when nothing is wired (pre-#168 default) the screen renders its not-live-ready default | AC-6 least privilege; "permission-scoped visibility is not authorization" |
| AU-9 read-only | No write/delete/edit/export affordance anywhere; static render only | AU-9 protection of audit information |

## 2. Files

**Owned (governance wave + audit page):**
1. `packages/ui-core/src/console/governance-fixtures.ts` — extend (append) fixture
   data: `correlationId` + `phase` on `GovernanceEvent`; a new synthetic case with a
   complete multi-phase lifecycle covering all nine phases (incl. a human-actor
   approval decision event); lookup helper `findGovernanceLifecycle(data, scope,
   correlationId, caseId?)` implementing the §1 resolution invariant and returning
   `missing` when a supplied `caseId` differs from the resolved case, mirroring
   `findGovernanceEvent` (loop-2 finding 3). New records use
   distinct IDs/actor names so no existing `getByText` uniqueness breaks
   (review finding 7).
2. `packages/ui-core/src/console/fixture-governance.tsx` — extend
   `governance.audit` view with correlation-ID query + phase-grouped lifecycle list
   (newest-first in groups); keep search/outcome filters, case-filter-survives-
   return, capability and read-state discipline; `audit.event` gains phase +
   attribution fields.
3. `packages/ui-core/src/console/audit-screen.tsx` (new) — production-route
   components `AuditTrailScreen` (governance.audit) and `AuditEventScreen`
   (audit.event): route-param driven (`?case=` filter, `:eventId` detail), honest
   not-live-ready default with no injected data, optional injected scoped-read
   result + audit-capability prop for future qualified wiring, explicit
   not-live-ready reason (upstream audit-read contract deferred by kubernaut
   #2589; capability source #168), `data-not-live` markers, back-navigation to
   the same scoped list via `formatConsoleRoute`.
4. `packages/ui-core/src/console/screen-renderers.tsx` (new, neutral registry —
   review finding 6) — `consoleScreenRenderers: Partial<Record<ConsoleScreenId,
   (route: ConsoleRoute) => ReactNode>>` with the two audit entries; sibling
   sessions #112/#113 append their own entries without touching audit files.
5. `packages/ui-core/src/index.ts` — export the new screen components + registry
   (public boundary preserved, append-only).
6. `docs/design/console/governance-stage-5-fixtures.md` — truthful amendment
   describing the new lifecycle/correlation fixture surface and phase vocabulary
   (fixture-wave scope only; no production-route claim added or removed).
7. `docs/tests/114/IMPLEMENTATION_PLAN.md` — this plan, committed with the PR.

**Shared (append-only, expect rebase coordination with #112/#113):**
8. `packages/standalone/src/console/ConsoleApp.tsx` — consult
   `consoleScreenRenderers` before the `NotLiveReadyScreen` fallback (one-line
   dispatch change + import); audit screens render their purpose-built honest
   state; no fixture data is mounted. Update the file header comment to name the
   renderer seam accurately.

**Tests (business-level, control-objective tied):**
9. `governance-fixtures` tests — lifecycle resolution invariant: complete
   reconstruction by correlation ID (BR-AUDIT-005 / SOC2 CC7.2); empty set ⇒
   missing; correlation spanning two cases ⇒ missing; correlation with an
   unresolvable case ⇒ missing; human vs service actor preserved (AU-3).
10. `audit-screen.test.tsx` (new) — default (no data) renders not-live-ready with
    the deferred-contract reason; injected read states covering **all eight**
    contract states incl. `loading`; AC-6 forbidden when a wired capability source
    lacks audit (unwired default stays not-live-ready); AU-9:
    no write/delete/export affordances; detail return preserves scoped list +
    case filter; invalid `?case=` cannot widen scope (incl. valid-but-different
    case at the helper boundary); event detail shows actor/initiator/reviewer
    separately; no raw payload rendering; newest-first ordering; ready state
    displays completeness/retention/paging-limit provenance honestly, never
    fabricated (loop-2 finding 2).
11. `fixture-governance.test.tsx` — extend for the correlation query + phase
    grouping in the fixture preview component, incl. a `loading` state case and
    honest completeness/retention/paging provenance assertions (loop-2 finding 2).
12. `ConsoleApp.test.tsx` — `/audit` renders the audit screen (not-live-ready
    default) with the policies section current; `/audit/events/:id` renders
    detail; unknown routes still not-found; chat stays mounted (O01/O02).

**Upstream:** one GitHub issue on jordigilh/kubernaut requesting the typed, paged,
redacted correlation-ID lifecycle audit read contract for the console audit screen
(references #114, #2589's deferred rows, BR-AUDIT-005). No upstream code.

**Not touched:** e2e/live/**, e2e-live.yml, ApprovalReviewPage/chat-owner files,
scope/workflow fixture waves, mockups, implementation-readiness.md contract text,
screen-contracts.md, screen-inventory.json (design authority unchanged).

## 3. Control-objective mapping (drives the tests)

| Control | Business behavior verified |
| --- | --- |
| FedRAMP AU-3 | Per-event actor kind (service vs human) with separate initiator/reviewer; human acting user on the approval decision event |
| FedRAMP AU-9 | Strictly read-only surface: no delete/clear/edit/export affordance anywhere; fixture data immutable at render |
| FedRAMP AC-6 | Audit screen fails closed to forbidden without an explicit audit capability; nav visibility is not authorization |
| SOC2 CC7.2 | Complete multi-phase lifecycle reconstruction from one correlation ID; honest partial/unknown states; no phase fabrication |
| OWASP ASVS 7.x (logging) / 4.x | Sanitized typed fields only — no raw payload viewer; versioned event reads; fail-closed references |

## 4. Pyramid invariant + verification

Unit (vitest, ui-core + standalone) carries all business logic — target ≥90%
coverage on new code. Per-package CI floors already enforced: ui-core
90/90/90/**88** (branches adjudicated at 88, tracked in #199) and standalone
90/90/90/90 (loop-2 finding 5); the ≥90% new-code target does not lower the
ui-core branch floor. No new browser e2e
required: the production dispatch is covered by unit tests at the ConsoleApp
level; existing mocked e2e lanes keep passing unchanged (they do not touch
`/audit`).

Verification commands (review finding 5):
- `pnpm -r test` (unit) and `pnpm test` at root
- `python3 scripts/check-console-design.py` and `node scripts/check-console-design.mjs`
- `pnpm -r build` / lint as CI runs them

## 5. Risks / open items

- R1: Shared-file conflict with #112/#113 in ConsoleApp.tsx — mitigated by the
  neutral `screen-renderers.tsx` registry (one-line dispatch change).
- R2: Default not-live-ready production presentation must not read as a
  regression — mitigated by an explicit honest message naming the deferred
  upstream audit-read contract and #168.
- R3: Fixture data growth must not break the existing `unique()` fail-closed
  invariants or test text-uniqueness — new records append-only with distinct
  IDs/actor names; lookups extended not replaced.
