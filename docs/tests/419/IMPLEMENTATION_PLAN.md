# #419 — audit-live paging semantics: continuation shape, bound edge, failure-mode staleness

Status: ephemeral plan, revision 1 — pre-implementation. Base: `origin/main` @ `79bb8cd`
(baseline receipt: `audit-live.test.tsx` + `audit-live.paging.test.tsx` 43/43 green on a clean
worktree at that commit). Branch: `fix/419-audit-live-paging`.

## 0. Preflight — the issue's five findings against current origin/main

The findings were authored against the #407 review tail; later grounded-round commits in that
same PR landed fixes for several of them. Triage at `79bb8cd` (`packages/ui-core/src/console/audit-live.tsx`):

| # | Finding (sig) | Current state |
|---|---|---|
| F1 | rejected-shape gap — `hasMore:true` without usable cursor (2791c50b8432c7b3) | **Fixed in code** (grounded round-5): honest note at `:153-155`, `trailIncomplete` covers `page?.hasMore === true` at `:263`, Load-more retired; pinned by round-7 cells. **Open: the written contract (§1, owner decision).** |
| F2 | event-found path coerces `partial` on `hasMore === true` (6afbee46eda55012) | **Fixed** (`:329` uses `offersContinuation`, same predicate as the stop rules). **Open: no cell pins the event-FOUND rejected shape (§4, cell 003).** |
| F3 | bound near-miss — bound note only when the 100th page itself offers a continuation (49fc15e958f7ac79) | **Open.** The short-page stop (`:136`) returns before the bound check (`:145`), so at the 100-page bound with a SHORT page + continuation: `boundHit` is never set and the note is the short-page copy — the bound is silent (§2, cells 001/002). |
| F4 | stale paging disciplines after an authoritative continuation failure (edd7d457e35990bf) | **Mostly fixed**: forbidden/missing continuation replaces the read (`:101-107`, cell `UT-CONSOLE-114-LIVE5` "clears displayed records when a continuation is denied"); unavailable keeps events + retry (transient arm). **Open: retirement of `trailIncomplete`/Load-more in that branch is unpinned, and the unavailable retry arm needs an explicit contract (§3).** |
| F5 | scan-loop defensiveStop near-miss — `hasMore:true` no cursor does not stop the scan (782533dd45906841) | **Fixed** (`:346-349` fails closed to unavailable; round-8/round-10 cells). No work. |

Acceptance line from the issue — "every hasMore/nextCursor consumer goes through
`offersContinuation` (or a documented equivalent)" — holds at `:136`, `:145`, `:153`, `:238`,
`:263` (documented equivalent: the rejected-shape disjunct deliberately reads `hasMore`
directly to keep `trailIncomplete` true on the shape `offersContinuation` rejects),
`:274`, `:329`, `:346`, `:359`, `:365`. The single exception `:263` is the documented
equivalent and gets a pin (cell 001 asserts it stays true at the bound).

## 1. Owner decision 1 — the continuation-shape contract (F1)

**Decision needed** (the issue's named owner decision, second of the #407 batch alongside #415):
what does `hasMore === true` without a usable `nextCursor` (absent, empty, or whitespace-only
via the adapter's `nonEmptyString` gate) mean?

**Proposal (ratify the implemented behavior):** it is a **malformed page — honest note, never a
terminal read and never a retry affordance**:

- A page offers a continuation iff `hasMore === true` AND `nextCursor` is a non-empty string
  (`offersContinuation`, `:36-38`).
- The rejected shape keeps loaded events, renders the honest incompleteness note, keeps the
  page's own status (no `partial` coercion), marks the trail incomplete, and retires Load-more
  — the server claimed more records but offered no way to read them, so a retry button would be
  an affordance that cannot succeed.
- The scan loop fails closed to `unavailable` with the hedge, never a definitive `missing`
  (absence cannot be proven while the server claims more records).

**Alternative rejected:** treating it as a terminal read would report a complete trail the
server itself contradicts (AU-2 honesty); treating it as a retryable `partial` offers a
retry that provably cannot fetch anything.

No code change: the grounded round-5/7/10 implementation and cells already encode this; the
decision is recorded here and re-pinned by cell 003 (found-event arm) so both loops are covered.

## 2. Owner decision 2 — the bound edge (F3)

**Decision needed:** which discipline wins when the 100-page bound and the short-page stop
coincide (the 100th page is SHORT and offers a continuation)?

**Proposal: the bound wins at page ≥ 100.** The bound is the consumer-side cap: even a full
100th page stops there, so a short 100th page must not silently downgrade to the short-page
anomaly note. Concretely:

1. 100th page FULL + continuation → bound note, Load-more retired, events kept, incomplete
   (pinned today by the `UT-CONSOLE-397-033` walk; unchanged).
2. 100th page SHORT + continuation → **bound note** (not the short-page copy), `boundHit` set,
   Load-more retired, events kept, incomplete. *Code change: hoist the bound check above the
   short-page stop in the load loop (`:136-148`); RED cell 001.*
3. 100th page FULL or SHORT + no continuation (`hasMore:false`/absent) → terminal complete
   read, silent by design — the trail did not stop at the bound, it ended. GREEN guard cell 002
   (mirrors `UT-CONSOLE-397-030`) so it can never drift into "trust hasMore".
4. 100th page rejected shape (`hasMore:true`, no cursor) → the §1 rejected-shape note (no
   continuation could ever be issued, so the bound discipline does not apply); behavior
   unchanged from the round-7 pattern, covered by §1's existing cells.
5. The `load()` bound guard (`:76`) stays: a 101st read is never issued, including a
   continuation racing the retirement re-render.

The scan loop's bound is unchanged (loop condition + the honest unavailable bound state,
`UT-CONSOLE-397-033b` GREEN-pinned).

## 3. Owner decision 3 — failure-mode staleness (F4)

**Decision needed:** which continuation failures retire the paging disciplines vs keep a retry
affordance?

**Proposal: authority failures replace the read; transient failures keep the retry.**

- `forbidden` / `missing` continuation → replace the read (records cleared — AC-6: denied
  records stop being displayed), retire Load-more and `trailIncomplete`, no paging note
  (`:101-107`, unchanged). Cell 004 pins the retirement (`trailIncomplete` false, no
  Load-more, no note) — the F4 staleness guarantee.
- `unavailable` / `stale` / thrown continuation → keep loaded events and the prior page's
  continuation, surface `moreError` (assertive alert) with the retry affordance
  (`:108-109`, `:160` — retryable transient failures). Cell 005 GREEN-pins this arm.
- Invariant pinned by 004/005 together: `pagingStopped`/`boundHit`/`pagingNote` can never be
  set while a continuation is issuable — every true-setting site coincides with a page that
  either offers no continuation or is excluded from the Load-more render gate (`:274`) — so
  the forbidden branch cannot inherit stale disciplines.

**Named residual (owner-accepted or follow-up):** a 400-rejected cursor surfaces as
`unavailable` ("The next page could not be read") and keeps a retry affordance that cannot
succeed by retrying the same cursor — the adapter's frozen state vocabulary does not
distinguish permanent cursor rejection from transient unavailability, and splitting it means
touching the frozen #2749 state mapping (beyond this slice's surgical cap). The retry is
honest (the error names the failure; retrying re-displays it) and cannot corrupt state.
Disposition: owner accepts the residual here, or routes a follow-up issue for an
adapter-level permanent/transient distinction.

## 4. Acceptance cells

All in `packages/ui-core/src/console`, prefixed `UT-CONSOLE-419-`, reusing the paging-test
harness's stubbed `AuditTrailScreen` (which surfaces `trailIncomplete` and the composed
status) and the shared `fullEvents`/`fullPage` fixtures. Control objectives: FedRAMP AU-2
(honest review-trail completeness), AC-6 (denied records retire), SOC2 CC6.1; WCAG 4.1.3
(status vs alert live regions stay as the round-8 pins fixed them).

| Cell | Type | Defect it catches (line-level) |
|---|---|---|
| UT-CONSOLE-419-001 | RED (F3) | Trail walk: 99 full pages + a SHORT 100th page with continuation renders the BOUND note, retires Load-more, keeps 19,950 events, `trailIncomplete` true, exactly 100 reads. The negative assertion (`queryByText(/short page despite the offered/)`) runs BEFORE the bound-copy assertion so the RED failure names the defect. Catches: short-page check ordered before the bound check (`:136` vs `:145`). |
| UT-CONSOLE-419-002 | GREEN guard (F3) | Trail walk: 100th page full with `hasMore:false` → ready, no note, `trailIncomplete` false, no Load-more. Catches: bound or stop logic starting to trust `hasMore` for terminal detection. |
| UT-CONSOLE-419-003 | pin (F1/F2) | Scan loop: event FOUND on a `hasMore:true`-no-cursor page → status stays `ready` (never coerced `partial`), event rendered. Catches: any event-found coercion drifting off `offersContinuation` (`:329`). |
| UT-CONSOLE-419-004 | pin (F4) | Trail: continuation returns `forbidden` mid-trail → records cleared, Load-more gone, `trailIncomplete` false, no paging note. Catches: stale hasMore-driven state surviving an authoritative failure. |
| UT-CONSOLE-419-005 | GREEN guard (F4) | Trail: continuation returns `unavailable` mid-trail → events kept, `moreError` alert visible, Load-more stays enabled. Catches: transient arm accidentally collapsing into the replace arm. |

RED receipts: cell 001 is authored first and observed failing at `79bb8cd` (the short-page
copy renders); cells 002-005 are guards over existing behavior (GREEN receipts quoted).

## 5. Implementation shape

1. `audit-live.tsx`: hoist the trail loop's bound check above the short-page stop; the bound
   branch returns (the rejected-shape check below cannot co-fire with it). One comment line
   updated to name decision 2. No other production change — F1/F2/F4/F5 are pin-only.
2. `audit-live.paging.test.tsx`: cells 001/002/004/005 (bound walks + failure-mode interplay,
   stubbed screen). `audit-live.test.tsx`: cell 003 (scan loop, real screen seam).
3. Gates: `vitest run` (ui-core package) ≥90% changed lines/branches on the delta, eslint 0
   errors, `tsc -b` zero new-error files vs the main baseline. Then the OCR gate at 0, then
   the PR (owner merges).

## 6. Out of scope

- The scan loop's bound/stopping semantics beyond cell 003 (already pinned by 397-032b/033b).
- The adapter's permanent-vs-transient unavailable vocabulary (§3 residual).
- #415's empty-string payload decision (sibling issue, own lane).
- Drift-vs-bound ordering at page 100: the drift check (`:118-120`) precedes both the
  short-page stop and the (hoisted) bound check, and the hoist does not touch that ordering;
  the trail-loop drift precedence family is pinned mid-trail by the
  `UT-CONSOLE-114-LIVE5` drift cell (`audit-live.test.tsx:304`). Review round-1 receipt:
  behavior unchanged by this slice; excluded rather than re-walked.
