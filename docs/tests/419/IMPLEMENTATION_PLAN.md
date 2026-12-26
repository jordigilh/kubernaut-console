# Implementation Plan — Issue #419: audit-live paging semantics (continuation shape, bound edge, failure-mode staleness)

Status: PROPOSED — awaiting owner ratification on #419
Branch: `fix/419-audit-live-paging` (based on origin/main 79bb8cd — the surface is clear of the #406 session's work)

## 0. Preflight verdict (receipts against current origin/main)

The five findings were recorded at the #407 review tail (OCR round #4). The
fixes for most of them landed INSIDE #407's own grounded rounds (rounds 5–11;
the in-code receipts cite them) and are on current main. Every verdict below is
empirical: run against 79bb8cd via a throwaway probe suite (5 probe cells +
1 suspect-shape confirmation cell, all passing on main, deleted after the run)
plus the existing 43 audit-live cells (all green).

| # | Finding (issue) | Verdict on main | Receipt |
|---|---|---|---|
| F1 | :221 rejected-shape gap — trail reports complete on `hasMore:true` without cursor | **Fixed** (grounded round-5): honest note at audit-live.tsx:153-155, `trailIncomplete` true (:263), Load-more hidden (:274) | probe A of the shape family green; existing cells audit-live.test.tsx:396-414, audit-live.paging.test.tsx:55-97 |
| F2 | :304 event-found path coerces partial on raw `hasMore` | **Fixed** (:329 uses `offersContinuation`; `stale` kept) | probe green (event found on rejected-shape page → status `ready`, no Partial); the combo is **unpinned** → pin cell 419-005 |
| F3 | :135-138 bound near-miss — silent at edge combinations | **Fixed** (:145 bound requires `offersContinuation`; every bound-edge combination renders an honest note or is genuinely complete) | probes green: short 100th page + continuation → short-page note wins, bound copy absent, 100 reads exactly; **unpinned** → pin cells 419-007/008 |
| F4 | :92-97 stale disciplines after authoritative continuation failure | **Fixed for forbidden/missing** (:101-110 replace the read; events cleared; affordance retired; `trailIncomplete` false; no stale note possible — every note-setting site retires the button) and **the retryable default is correct for unavailable/transport** (transient; permanent subclass = D2-residual, §1) | probes green; **unpinned** → pin cells 419-003/004. **One genuine defect is RED — see §2** |
| F5 | :322 scan loop does not stop on `hasMore:true` without cursor | **Fixed** (:346-349 fails closed to unavailable before the short-page stop) | existing cells audit-live.test.tsx:469-499 |
| — | Mirror shape (usable cursor, `hasMore` absent) — preflight-discovered | **Correct by contract** (terminal; `has_more` is the sole authority per the #214 plan: "Load-more present exactly when the wire says `has_more`") | probe green; **unpinned** → pin cell 419-006 |

## 1. The written contract (§ owner decisions — the issue's second owner decision of the batch)

These record the semantics ALREADY implemented on main (ratifying the in-loop
decisions as the written contract) plus the one decision the fix requires.

**D1 — Continuation shape (what `hasMore`/`nextCursor` mean).** `has_more` is
the sole authority for "more records exist". `next_cursor` is read only when
`has_more` is true. The four shapes:

| Wire shape | Meaning | Trail loop | Event scan loop |
|---|---|---|---|
| `hasMore:true` + usable cursor (non-empty, non-whitespace-only string) | continuation | Load-more visible, status coerced `partial` (unless `stale`/stopped/bound) | follow cursor, status `partial` on event-found (unless `stale`, audit-live.tsx:329) |
| `hasMore:true` + absent, empty, OR whitespace-only cursor | **rejected shape** (server claimed more but offered no way to read it) | honest incompleteness note, no partial coercion, no affordance, `trailIncomplete:true` | fail closed to `unavailable` (absence cannot be proven), even on a short page |
| `hasMore` false/absent + no cursor | terminal | normal terminal read (no note) | definitive `missing` / terminal |
| `hasMore` false/absent + usable cursor | terminal — the cursor is ignored (`has_more` authoritative; #214) | same as terminal | same as terminal |

Every `hasMore`/`nextCursor` consumer goes through `offersContinuation` or is
a **documented equivalent** (one-line comment at the site with each fix):

| Site | Read | Why it is not `offersContinuation` |
|---|---|---|
| audit-live.tsx:263 | raw `page?.hasMore === true` (trailIncomplete) | the rejected shape must still mark the trail incomplete — the server's own claim |
| audit-live.tsx:276 | raw `page.nextCursor` (onClick + disabled guard) | gate-guarded: reachable only through the :274 `offersContinuation` render gate |
| audit-live.tsx:370 | raw `page.nextCursor` (scan-loop cursor) | gate-guarded: assigned only after the :365 `!offersContinuation` return |

D1 also fixes the definition of "usable cursor": `offersContinuation` must
TRIM-gate (`nextCursor.trim() !== ""`) to match the #429 fold-B family
decision (`nonEmptyString`, TRIM-gated) — today a whitespace-only cursor is a
rejected shape through the frozen adapter (mapPage maps it to `undefined`) but
a false continuation through a host-supplied adapter. One-token fix + pin
(cell 419-009).

**D2 — Failure-mode authority (which continuation failures retire the retry affordance).**

| Continuation failure | Class | Semantics |
|---|---|---|
| forbidden / missing | authoritative | replace the read (AC-6), clear events, retire all paging disciplines |
| unavailable (in-band) / transport rejection | transient by default | keep events, keep Load-more + `role=alert` error, retry can succeed — for the transient subclass; the permanent subclass is the D2-residual below |
| **drift (total changed)** | **authoritative** | **the defect of §2: retire the dead affordance** — retrying the same cursor either re-drifts (futile) or, if the total round-trips to the baseline, passes the guard and appends from a shifted offset (silently skipping or duplicating records — the exact hazard the guard exists to prevent). Either outcome is dishonest; the affordance that CAN succeed is the query-form resubmit, which restarts from page 1 |

**D2-residual (named, owner-visible):** an in-band continuation failure can be
PERMANENT — the container's own fixture vocabulary ("The cursor has expired.")
— in which case the kept retry affordance can never succeed. The container
cannot distinguish permanent from transient in-band failures (the page read
carries no failure class), so the retryable treatment is the honest default
and the never-succeeding subclass is an accepted residual, not fixable in this
scope.

**D3 — Bound-edge precedence.** At the 100-page bound the stop reasons can
coincide; short-page and bound CAN co-occur (both require `offersContinuation`)
and order by the early return at :139 — the short-page note wins and the bound
is not separately named (the short-page note is the proximate cause, both
retire Load-more and mark the trail incomplete, and the bound adds no operator
action). The rejected-shape note is shape-mutually-exclusive with BOTH (it
requires `!offersContinuation`) and is the only note that can render at the
bound for a rejected 100th page. All combinations render an honest note or are
genuinely complete; none is silent.

## 2. The defect (the one RED on main)

`load()`'s drift branch (audit-live.tsx:118-121) surfaces the drift error via
`moreError` and returns; the prior page still offers a continuation, so the
Load-more gate (:274) keeps rendering the button, with the sibling
`role=alert` paragraph (:279) whose fixed tail reads "Loaded events are kept;
**retry the continuation**." — a dead or unsafe affordance: the retry re-reads
the same cursor against a changed total and either re-drifts (futile) or, if
the total round-trips to the baseline, appends from a shifted offset and
silently skips or duplicates records. The F4 principle ("no retry affordance
that cannot honestly succeed") is violated twice over: the affordance is
dead-or-unsafe, and the rendered text invites using it.

Probe receipt (throwaway cell on 79bb8cd, passing): after a drifted
continuation, Load-more is visible with the "retry the continuation" tail; a
re-click issues a third read that drifts again.

## 3. Fix and acceptance cells

### 3.1 Fix (small-surgical, REUSE)

In the drift branch of `load()`:

1. `setPagingStopped(true)` alongside the existing `setMoreError` — the
   existing retirement gate at :274 hides Load-more; the status composition
   (:238) and `trailIncomplete` (:263) already account for `pagingStopped`
   (status keeps `ready`, trail honestly incomplete). No new state.
2. Hoist the `moreError` alert paragraph out of the Load-more conditional
   (next to the paging note) so the drift error stays visible with the button
   retired, and make the wrapper tail conditional:
   `" Loaded events are kept; retry the continuation."` renders only while the
   affordance is live (`!pagingStopped`); the drift message itself already
   carries the correct restart guidance. Live-region decision (deliberately
   extending the round-8 WCAG 4.1.3 rationale at :268-271): the drift stop
   keeps the ASSERTIVE `role=alert` — it is an actionable failure (restart the
   read), unlike the informational `role="status"` stop notes.
3. TRIM-gate `offersContinuation` (`page.nextCursor.trim() !== ""`) per D1
   (the #429 fold-B family decision).
4. One-line comment receipts at the drift branch, the hoisted alert, and the
   three documented-equivalent sites (:263, :276, :370) (#419, D1/D2).

The retryable cells (audit-live.test.tsx:189-206, :253-265) and the drift cell
(:304-336) must keep passing unchanged except where the assertion names the
retired tail (none do today).

### 3.2 Non-goals

- No scan-loop-local or adapter edits (the drift arm already replaces the
  whole read) and no frozen-contract semantic changes. The shared
  `offersContinuation` trim gate (§3.1 step 3) DOES change the scan loop's
  observable behavior for a whitespace-only cursor on a FULL page (previously
  followed at :365/:370; post-fix fails closed at :346 with the rejected-shape
  message); on a SHORT whitespace page both pre and post fail closed — the
  message changes from the short-page defensive-stop copy to the
  rejected-shape copy. Pinned by 419-009's scan half; this is D1's definition,
  not a side effect.
- No re-litigation of the round-5/10 rejected-shape decisions (now D1).

### 3.3 Cells (UT-CONSOLE-419-*)

419-001..004 and 419-007/008 (and 419-006's trailIncomplete half) live in
`audit-live.paging.test.tsx` — the stub harness is required for the
`trailIncomplete` seam (data-incomplete), the same reason the round-5/10
rejected-shape cells use it. The remaining cells live in `audit-live.test.tsx`
with the real screens.

| Cell | Pins | Discriminating failure |
|---|---|---|
| 419-001 | drift continuation failure: Load-more RETIRED, `role=alert` moreError visible WITHOUT the retry tail, events kept, `trailIncomplete` true, status not coerced to partial — including with a `stale` prior page (stale stays stale, tail hidden) | a fix that only swaps the message text but keeps the dead affordance, or coerces stale |
| 419-002 | recovery: resubmitting the query after a drift stop restarts cleanly (paging disciplines reset, pages append again) | a fix that leaves `pagingStopped` latched across a fresh load |
| 419-003 | retryable continuation failure (unavailable) KEEPS the affordance + tail (D2's transient class, GREEN guard for the hoist) | a fix that retires the transient affordance too |
| 419-004 | forbidden continuation (GREEN guard): read replaced, events cleared, the `role=alert` moreError paragraph absent, `trailIncomplete` false | staleness regression on the authoritative-replace path |
| 419-005 | event-found on a rejected-shape page: event rendered, status `ready`, no Partial coercion (F2 pin) | re-drift of :329 onto raw `hasMore` |
| 419-006 | mirror shape (cursor without `hasMore`): terminal — no button, no rejected note, `trailIncomplete` false; scan loop resolves `missing` (D1 row 4) | a "fix" that treats the mirror shape as a continuation or rejected shape |
| 419-007 | bound × short 100th page (paging.test.tsx, stub harness): short-page note wins over bound copy, Load-more retired, incomplete true, exactly 100 reads, events kept (D3, probe B) | bound/short-page precedence drift |
| 419-008 | bound × rejected shape at the 100th page (paging.test.tsx, fixture cursor `" "` so the cell discriminates both regressions): the rejected-cursor note renders (not the bound copy), Load-more retired, incomplete true (D3) | a regression that renders the bound copy for — or lets a whitespace cursor through as — the 100th page's rejected shape |
| 419-009 | whitespace-only cursor (" ") through a host-supplied adapter: rejected shape (note, no affordance, incomplete) in the trail loop; scan loop fails closed (D1 trim definition) | a "usable cursor" that the frozen adapter's own trim gate would reject |

RED-first applies to 419-001 and 419-009 (both observed RED on main: the
drift affordance + tail; the whitespace cursor issuing a wire read).
419-002 is a GREEN fix-guard — it can only fail against a broken fix
(`pagingStopped` latched across the fresh-load reset at :90; on main the drift
branch never sets it, so the cell passes pre-fix). The rest are GREEN pins of
fixed behavior per the preflight.

## 4. Gates

- vitest (packages/ui-core), full suite green; new cells as above.
- Coverage ≥90% changed lines and branches (the delta is small; the trail
  loop's drift arm gains its retirement branch).
- eslint 0 errors; `tsc -b` zero new-error files vs the main baseline.
- Control objectives pinned in cell comments: FedRAMP AU-2/AU-3 (honest
  incompleteness reporting), AC-6 (denied records stop being displayed),
  SOC2 CC6.1, OWASP ASVS V4/V5.1.
- Post-implementation: guarantee line-trace + adversarial loop, OCR pass at 0
  undispositioned findings, then PR (owner merges).

## 5. Residuals

New, named (D2-residual, §1): an in-band continuation failure that is
permanent (e.g. an expired cursor) keeps a retry affordance that cannot
succeed — the page read carries no failure class, so the container cannot
distinguish it from a transient failure; the retryable default is the honest
treatment. The do-not-reflag list (#379 `retargetKeys`, #380
unfenced-deletion) is untouched.
