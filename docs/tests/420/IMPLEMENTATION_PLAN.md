# Implementation Plan — Issue #420: test-strength fixes (imports, vacuous pins, absolute counts, stale comments)

Status: PROPOSED — awaiting owner ratification on #420
Branch: `test/420-test-strength` (based on origin/main 47a40fe)
Scope: test/comment hygiene ONLY. Production code untouched (zero files under `src/` outside `*.test.*` change).

## 0. Preflight verdict (receipts against current origin/main 47a40fe)

History note: a prior attempt exists — PR #423 (branch `fix/420-test-strength`,
commits a69970b/cc7b585/d2642f1/ea8e3d2, OCR-loop-validated) was CLOSED unmerged
because it based on `feat/397-terminal-followup` and CodeRabbit skips non-main
bases. This plan re-lands the SURVIVING delta on current main: findings 1–3
landed on main via #407's own grounded rounds (the #447 forensic receipt
confirms: "everything through round 13 + #420 is already on main"), and #458
substantially reworked the audit-live surface the old branch touched — so the
remaining items are re-verified below against CURRENT code, not ported blind.

Every verdict is empirical (code read + run probes on 47a40fe):

| # | Finding (issue) | Verdict on main 47a40fe | Receipt |
|---|---|---|---|
| F1 | HIGH, followup.test.tsx:161 — `React.ContextType` used without importing `React` (UMD-global ride); tsc gate must catch this class | **Already fixed** — named `import type { ContextType } from "react"` with the #420 receipt comment explaining why tsc never flagged it (a UMD namespace is legal in type position; TS2686 fires only on value usage — NOT a test-file-baseline miss) | ChatContainer.followup.test.tsx:16-23, 141-143 |
| F2 | Medium, memory.test.tsx:230 — vacuous ID_B value pin (`mockReturnValueOnce` pins `results[1]` by construction) | **Already fixed** — exact-delta draw-order pin (exactly ONE `randomUUID` draw at terminal) + honest #420 documentation of why draw order is the pin (no live consumer of the rotated UUID post-terminal; ADR-008 supersession, owner decision 2026-12-20) | ChatOwner.memory.test.tsx:206-238 |
| F3 | Low, session.test.tsx:239-240 — absolute lifetime `toBe(1)` A2A count including setup | **Already dispositioned** — kept absolute per the grounded re-triage (baseline-relative superseded; the pane's only A2A dispatch IS the initial send, pinned with the #420 receipt) | ChatContainer.session.test.tsx:239-242 |
| F4 | Low, integration.test.tsx:777-778 — comment claims "in jsdom queryByText DOES match the textarea"; verify and fix the prose | **Prose fix only** — probed empirically on 47a40fe (throwaway cell, deleted after the run): `queryAllByText("Second message")` after `fireEvent.change` on a controlled textarea returns exactly 1 match, tag `TEXTAREA`. The claim is TRUE but states no mechanism; reword to the empirical fact (the textarea's value property surfaces to text matching) with the #420 receipt | probe receipt above; filtered-bubble assertion unchanged |
| F5 | Low, mcp-client.followup.test.ts:158-160 — expiry half asserts only `expect(expired.error).toBeDefined()` | **Half-fixed on main** — code is pinned (`toMatchObject({ code: 404 })`, mcp-client.followup.test.ts:197) but the MESSAGE is not; add `/^HTTP 404/` pin (the bodiless `{}` 404 normalizes to the HTTP-derived message via mcp-client.ts:277-278) | mcp-client.followup.test.ts:191-198 vs mcp-client.ts:277-278 |
| F6 | Low, audit-live.test.tsx:432-433 — drift-before-short-page ordering pinned only for the scan loop | **Not fixed** — UT-CONSOLE-397-032b (audit-live.test.tsx:510-531) pins the scan loop only; the trail loop's existing drift cell (:304-336) uses a terminal second page (hasMore:false) so the short-page stop rule never competes with drift — the ordering is unpinned. Add the trail sibling: a SHORT page 2 with an OFFERED continuation and a changed total must surface the drift error, never the short-page note (trail loop: drift check at audit-live.tsx:128 runs before the short-page stop at :151 — GREEN pin on main) | audit-live.tsx:121-155 |
| F7 | Low, audit-live.test.tsx:518 — hardcoded `200` in new assertions | **Not fixed** — no `AUDIT_PAGE_SIZE` import in the test; literal `200` appears as the page-size value in `fullEvents` (:29) and in read-assertion sites (:53, :61, :80, :131, :184, :300, :596, :605). Sweep: pin the production page size by its exported name at every assertion site where the value MEANS page size (import `AUDIT_PAGE_SIZE` from ./audit-live; `total: 201` is a drift fixture value, not page size — stays literal) | audit-live.tsx:22 `export const AUDIT_PAGE_SIZE = 200` |

## 1. Fix scope (small-surgical, test files only)

1. **ChatContainer.integration.test.tsx** (F4): reword the :772-776 comment to
   the probed mechanism + `#420 (low, sig 615483d0a72a7364)` receipt. The
   filtered-bubble assertion itself is unchanged (issue: "the assertion stays").
2. **mcp-client.followup.test.ts** (F5): add
   `expect(expired.error?.message).toMatch(/^HTTP 404/)` beside the existing
   code pin, with the one-line #420 receipt naming the normalization site.
3. **audit-live.test.tsx** (F6): add the trail-loop drift-ordering sibling
   inside UT-CONSOLE-397-032b — page 1 full + continuation + total 201; page 2
   SHORT with offered continuation and total 150 → drift error visible,
   short-page note ABSENT, drifted events ABSENT, loaded events kept,
   Load-more RETIRED (#419 D2 semantics on current main).
4. **audit-live.test.tsx** (F7): import `AUDIT_PAGE_SIZE`; replace every
   page-size-meaning literal in assertions and the `fullEvents` factory with
   the exported constant (9 sites).

No production files change. No new cell IDs beyond the trail sibling, which
lives in the existing UT-CONSOLE-397-032b describe (the cell-ID convention is
per-file; the sibling carries the existing describe's ID).

## 2. Cells stay discriminating (no synthetic coverage)

| Cell (existing ID) | Discriminating failure |
|---|---|
| Chat integration rate-limit cell | unchanged — already observable-behavior pinning; only its comment becomes empirical |
| UT-CONSOLE-397-002 expiry half | a 404 normalization that loses the code OR the HTTP-derived message (e.g. surfacing a typed body member that the bodiless `{}` cannot carry, or a `-1` malformed wrap) |
| UT-CONSOLE-397-032b trail sibling | drift ordering regression: the short-page stop firing before the drift check would render the short-page note and append nothing but claim a clean stop — the drift error (the honest failure) would be silently swallowed; also fails if the drifted page is appended |
| audit paging cells (F7) | page-size drift between test fixtures/assertions and the production constant — post-sweep, every page-size meaning references the constant by name, so a constant change propagates coherently to both sides (no stale-literal desync; CodeRabbit 341ef20ee2628bbdc9aa2175 verified) |

All are GREEN pins of existing main behavior (no RED defect exists — the issue
is test-strength hygiene, not a production bug). RED-first does not apply; each
new/strengthened assertion is run and observed passing against the pinned
production semantics, and each is MUTATION-VALIDATED against its named failure
mode (throwaway production mutations, reverted and verified byte-identical
after):

- **M1 (032b trail sibling):** moving the trail drift check AFTER the
  short-page stop's early return reddens exactly the trail sibling (the scan
  cell's terminal page does not compete with the stop rule — consistent with
  the discrimination table).
- **M2 (expiry message pin):** the bodiless `{}` 404 surfaces via the
  `nonOkMcpResult` fallback message (the :278 rewrite never fires — the
  fallback already carries `code: 404`); mutating that fallback message
  reddens the expiry cell (plus the two sibling cells pinning the same
  source — the 503 generic arm and the F13a bounded-body arm).
- **M3 (AUDIT_PAGE_SIZE pins):** shrinking the constant to 150 reddened
  cells whose fixtures still hardcoded 200-family literals — the desync the
  sweep closes (observed at the pre-sweep commit: the paging fixture's
  literal 199+1 events vs its `String(AUDIT_PAGE_SIZE)` assertion; the
  audit-live read-argument cells already tracked the constant on both sides
  and correctly kept passing — CodeRabbit 341ef20ee2628bbdc9aa2175).
  After the sweep every page-size meaning references the constants, so a
  constant change propagates coherently to fixtures AND assertions: zero
  cells fail on a mere constant change (re-verified on final HEAD) — the
  sweep's design goal. The remaining literals (drift totals 201/202,
  short-page sizes 50/10) are deliberately arbitrary.

## 3. Gates

- vitest (packages/ui-core) full suite green.
- eslint 0 errors; `tsc -b` zero new-error files vs the main baseline.
- Coverage ≥90% changed lines and branches (delta is test-only; no production
  coverage change).
- Control objectives stay pinned in the touched cells' comments (FedRAMP
  AU-2/AU-3 honest incompleteness reporting, AC-6 where the drift arm denies
  the append, SOC2 CC6.1).
- Post-implementation: guarantee line-trace + adversarial loop, OCR pass at 0
  undispositioned findings, then PR — owner merges.

## 4. Residuals

None new. The do-not-reflag list (#379 `retargetKeys`, #380
unfenced-deletion) is untouched.
