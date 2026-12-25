# Issue #442 — Implementation Plan: bound rendering latency of the follow-up transcript projection

Status: in implementation (worktree `kubernaut-console-442`, branch `perf/442-transcript-projection-latency` from `origin/main` @ `0f11235`).

## 1. Triage findings (verified against `origin/main` code, not the issue prose)

- **Baseline measured (2026-12-24, this machine, vitest 5.1.2 / node)**: a
  synthetic 20,000-event trail (#397's 100-page × 200-event scan bound) with a
  realistic followup-heavy mix — 18,000 non-followup events, 1,000
  `query_received` (half exchange-id-linked), 800 `answer_delivered` (half
  linked), 100 `out_of_scope_refused`, 100 lifecycle events — projects in
  **~80–90 ms per call** (4 runs: 112.9 / 81.0 / 79.4 / 89.3 ms; first run
  includes JIT warm-up). 1,000 exchanges result.
- **The issue's "memoize the projection" half is already done on main**:
  `audit-screen.tsx` `FollowupTranscriptSection` memoizes on `events` identity
  (`useMemo(() => projectFollowupTranscript(events), [events])`). The
  projection therefore re-runs per trail/page application, not per keystroke.
  This plan does not touch it.
- **`audit-live.tsx` is not a hot spot**: the paging loops dedup via a `Set` of
  loaded ids (O(page) per page), the page-bound and drift checks are O(1)
  comparisons, and the projection consumes the memoized `events` array. No
  change planned there. The issue's "drift/dedup state grow with the loaded
  trail" describes memory growth proportional to the loaded trail, which is
  inherent to keeping the trail on screen — not per-render recompute.
- **The cost lives inside `projectFollowupTranscript`** (`followup-transcript.ts`):
  1. `resolveOutcomeQuery`'s exchange-id path runs
     `orderedQueries.filter(...)` per id-bearing outcome → O(queries × outcomes).
  2. `takeQuery` (the legacy FIFO path) runs `candidateScopeOf`'s
     `orderedQueries.filter(...)` plus a full candidate-list filter per
     outcome → O(queries × outcomes), re-`Date.parse`-ing timestamps on every
     `notAfter` comparison.
  3. The round-12/13 group-ambiguity post-pass runs `orderedQueries.find(...)`
     per consumed query (twice: the `consumedBy` loop and `outcomeAmbiguous`)
     and per unanswered attempt → O(queries² ) on the lookup pattern.

## 2. Owner budget decision (recorded 2026-12-24)

- **Target: ≤ 25 ms** for the 20,000-event projection on the measuring machine.
- **No hard CI wall-clock threshold**: the owner confirmed there is no isolated
  benchmark hardware (no `ssh helios08` lane), so a strict ms assertion in CI
  would be flaky-by-environment. The gate is instead:
  - the bench lane **records** wall time on every run (console receipt),
  - it **asserts deterministic correctness** of the projected result (pairing,
    ambiguity flags, counts), and
  - it carries only a **generous pathological-regression bound** (the
    projection must complete the 20k trail well inside CI timeouts — bound set
    at 1,500 ms, ~17× the baseline, ~any-regression-of-order headroom).
- Before/after numbers are committed with the change (this file, §6, updated at
  the end) and quoted on the PR.

## 3. Implementation (surgical, inside `followup-transcript.ts` only)

All changes keep the projection pure and behavior-identical; the existing
~60-cell suite is the behavior pin. No exported signature changes.

1. **Per-call indexes over `orderedQueries`** (built once after the sort):
   - `queriesByExchangeId: Map<string, AuditEventRecord[]>` — collapses
     `resolveOutcomeQuery`'s unique-link scan to the (usually one) queries
     carrying that id; the `linked.length === 1` unique-match rule, the
     consumed check, and the session-conflict check are applied to the list
     unchanged.
   - `queryById: Map<string, AuditEventRecord>` — replaces every
     `orderedQueries.find((q) => q.id === …)` in the ambiguity post-pass and
     the unanswered loop.
2. **Candidate buckets for the FIFO path** — `candidateScopeOf` currently
   re-filters `orderedQueries` per outcome. Precompute time-ordered lists:
   `sessionlessQueries` (predicate verbatim `(q.mcpSessionId ?? "") === ""` —
   an empty-string session id IS sessionless per the current arm at
   `followup-transcript.ts:336`; the adapter preserves `""` as a record
   anomaly, never masked), and `Map<sessionId, AuditEventRecord[]>` keyed on
   the RAW `mcpSessionId` compared with `===` (a `""`-session outcome matches
   the `""`-session bucket exactly as the current arm at `:341` does).
   Every bucket is built as a SINGLE-FILTER pass over time-sorted
   `orderedQueries`, inheriting its order — never as a merge/concat of
   sublists (a merge can reorder `byTime`-equal rows whose relative order
   decides which query `takeQuery`'s `candidates[0]` consumes; pre-impl
   review finding 1). Under `crossBucketSafe` every query's
   `mcpSessionId` is either `undefined` or the single distinct session, so
   the "same-session-or-sessionless" list is literally `orderedQueries`
   itself — arms 1 and 3 of `candidateScopeOf` return it verbatim, no
   merge ever exists.
3. **Early-exit first-match in `takeQuery`** — `candidates[0]` of the filtered
   list is the first match in iteration order; replace
   `filter(...)[0]` with an iterate-and-return-first loop. Identical
   selection, no full-list pass.
4. **Per-call timestamp key memo** — `notAfter`/`byTime` re-`Date.parse` the
   same strings O(n log n) times in the sort and O(candidates) times per
   outcome. A per-call `Map<string, number>` memoizing `timeKey` keeps the
   exact semantics (NaN → -Infinity, no normalization) and parses each
   distinct timestamp string at most twice (both sides of comparisons share
   the memo).
5. **Permanent bench lane** (replaces the throwaway probe used for §1):
   `UT-CONSOLE-442-001` in `followup-transcript.test.tsx` — builds the §1
   synthetic trail, records wall time, asserts the deterministic result
   and the §2 generous bound. A fixed-seed trail keeps the cell
   reproducible (no `Math.random`). **Full-result assertion (pre-impl
   review finding 3): the generator derives the EXPECTED ordered exchange
   list (projection order, matching the final `byTime` sort at
   `followup-transcript.ts:640-643`) from its own bookkeeping (each
   query's assigned exchange id, session, question text, expected
   outcome/flag) and the cell asserts the complete
   **ordered** `ready` result (`toEqual` on `{ status, exchanges }` in
   projection order — not a multiset comparison, which would pass a
   mis-ordered transcript that violates the pinned oldest-first reading
   order; pre-impl review round 2, finding 1) — no spot-checks, which would miss exactly
   the mispaired/reordered regression class the index change risks.** The
   timing bound retries once on timeout before failing (pre-impl review
   finding 4, waiver-scaled): a saturated CI node must not flake a pure-CPU
   17×-headroom bound.
   Control objective pinned in the cell comment: FedRAMP AU-2/AU-3 — the
   transcript must remain reconstructable at the #397 scan bound; the bound
   guards the read's availability, not a fabricated content claim.

Out of scope (recorded, not done here): restructuring `audit-live.tsx`
paging (§1: not a hot spot); raising the paging bound; any adapter change.

## 4. Test gates

- `UT-CONSOLE-442-001` bench cell per §3.5; all existing
  `UT-CONSOLE-397-*` cells stay green unchanged (behavior pin).
- Coverage: changed lines/branches ≥ 90% (the indexing code paths are
  exercised by the existing pairing suite; the bench cell covers the
  large-trail arms).
- `eslint` 0 errors; `tsc -b` zero new-error files vs the main baseline.

## 5. Review plan (per the kubernaut-development-methodology skill)

1. Pre-implementation adversarial review of THIS plan (subagent,
   memory-grounded) until no new addressable findings.
2. Implement (single surgical commit series: bench cell first with the
   recorded baseline, then the indexing change, re-measure).
3. Guarantee line-trace + adversarial review loops until clean.
4. OCR pass to 0 open findings, then PR; monitor pipeline and CodeRabbit.
   The owner merges.

## 6. Results (filled at completion)

- **Before: 87.0 ms** (UT-CONSOLE-442-001 receipt at commit c1814b9, unmodified
  projection; consistent with the throwaway probe's 4-run 79-113 ms range).
- **After: 15.2 ms** (same cell, same machine, optimized projection) — under
  the 25 ms owner target, a 5.7× reduction.
- All 66 followup-transcript cells green unchanged (behavior pin);
  package suite 3,218 passed; eslint 0 errors; `tsc -b` zero new-error files
  vs the main baseline; coverage: followup-transcript.ts 100% stmts/lines/
  funcs, 94.76% branches; package branches 90.36% ≥ the 90% floor.
- The optimization is behavior-identical indexing only: per-call
  `queriesById` / `queriesByExchangeId` / `queriesBySession` +
  `sessionlessQueries` buckets (single-filter passes over time-sorted
  `orderedQueries`), first-match iteration in `takeQuery`, and a per-call
  `timeKey` memo. No exported signature changed.
- **CodeRabbit PR #452 review follow-up (Minor, "per-bucket cursor for
  consumed FIFO prefixes"):** accepted and implemented. The residual
  quadratic prefix rescan was measured on an all-FIFO 20,000-event trail
  (10k queries × 10k answers, single session): **≈ 720 ms before the
  cursor → 66.9 ms after** (`UT-CONSOLE-442-003` receipt), and
  `UT-CONSOLE-442-001` improved 15.2 → 14.6 ms. The cursor skips only
  entries already consumed when the scan last ended (consumption is
  monotonic within a call); it never advances past unconsumed entries
  failing the current outcome's predicates, and the `consumedQueries`
  check is kept for entries consumed via the exchange-id path after the
  cursor was set — per the finding's own constraints.
- Suite after the cursor: 3,220 passed; module 100% stmts/lines/funcs,
  94.97% branches; package branches 90.36% ≥ 90% floor.
