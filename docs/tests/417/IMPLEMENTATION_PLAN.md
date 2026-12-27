# Implementation Plan: #417 — [397-followup] B. Transcript pairing comparator: notAfter/byTime unification with a written contract

Status: plan of record, ratified by the issue body (Work/Acceptance sections, #417).
Session worktree: `417-pairing-comparator`, branch `fix/417-transcript-pairing-comparator`, base `origin/main` @ `b34567bd`.
Confidence score: 0.93.

## 0. Preflight conclusions (evidence-grounded)

- **Base:** `origin/main` @ `b34567bd` (includes #406 via PR #472, #438 via #436's adoption, #442, #449, #458). The worktree's stray local commit `d0ddd273` (#339 wiring) is content-identical to merged `24b3c631` (PR #440) — reset to base loses nothing.
- **Current comparator shape** (`packages/ui-core/src/console/followup-transcript.ts`): `byTime` (sort ladder: numeric key → padded-string fraction → `localeCompare` tiebreak), `sameInstant` (equal key AND equal fraction, both parseable), `notAfter = byTime(a,b) <= 0 || sameInstant(a.time, b.time)`. Behavior is test-green; the defect is prose: three stacked round-stamped comment blocks (store finding 5, CR PR #407 rounds 1–2, OCR rounds 2/4, grounded rounds 8/9/10/11) describe the derivation from different rounds, and the both-unparseable path is documented in two places whose wording can be read to disagree (issue sig 2738370140683b8f).
- **Existing pinning cells** (`followup-transcript.test.tsx`): mixed-precision same-second pairing (UT-CONSOLE-397-020 arm 1), single-unparseable query eligible (round-10 arm), unparseable outcome fails to pair (round-11 O7 arm), both-unparseable string order (round-10 arm), different-precision same instant mutual eligibility (CR PR #407 round-2 arm). **Gap:** no equal-precision cell (identical timestamp strings on query and outcome — mutual eligibility plus input/sort-order independence; the strictly-before ladder arm is separately pinned by the mixed-precision cell).
- **#406 contract caveat (read per the issue's note, #406 closing comment / kubernaut#2908 CodeRabbit round-1 minor):** the transcript read's `approval_ref` is a **model-supplied hint string**, optional and ignored by the decision tool — never authoritative approval identity until bound to verified decision state. Implication for THIS contract: the comparator's authority hierarchy must be stated the same way. The **string tiebreak is a sort-totality device with no temporal authority** (exactly the class of "hint" the #406 caveat warns against elevating), and the **exchange id is the server-owned exact link** (its `""`-as-absent convention matches #406's marker payload convention: empty-string-as-absent on the marker field). Pairing identity rests on (1) the server's exchange id where present, (2) verified parseable instants where not — never on the tiebreak.

## 1. The pairing-eligibility contract (authoritative statement)

Two distinct orders govern the transcript projection. Conflating them is the defect class this contract closes.

**A. `byTime` — the TOTAL ORDER for SORTING (display stability).** Its only job is a total, stable chronological order for rendering and for candidate-pool enumeration. Ladder: (1) numeric instant key (`Date.parse`; unparseable → `-Infinity`, sorts first — it resolves whole-millisecond ordering that lexicographic comparison mis-orders); (2) sub-millisecond fraction compared as length-padded strings (`""` ≡ `"0"` ≡ `"000…"`, never numeric conversion — precision loss beyond ~16 digits); (3) `localeCompare` on the raw string as the final tiebreak. Rung (3) exists ONLY to make the order total: it is a **string hint about display order, never a claim about temporal sequence**, and must never leak into pairing eligibility (the approval_ref hint caveat's class: a model/unverified hint treated as identity, tracked upstream as kubernaut issue 2908).

**B. `notAfter` — MUTUAL ELIGIBILITY for pairing.** A query is eligible for an outcome iff the query is not chronologically after the outcome. It derives from the `byTime` ladder (one comparison path, no re-implementation to drift) with ONE explicit bridge on top:

1. **Both times parseable:** eligible iff `byTime(query, outcome) <= 0`, PLUS the **sameInstant bridge** — equal key AND equal fraction (semantically the same instant, any precision or lexical form: `10:00:00Z` ≡ `10:00:00.000Z`) are MUTUALLY eligible regardless of rung (3). The bridge exists because rung (3) can order a same-instant query after its outcome; eligibility must not inherit that display hint.
2. **Exactly one time unparseable:** the `-Infinity` key sorts first — the unparseable side is eligible ONLY as the query. An unparseable OUTCOME is not provably after its query and fails to pair (fail-closed; the answer renders as an orphan exchange, the query degrades to `answerNotRecorded`). Never fabricate a temporal order on a malformed row.
3. **Both times unparseable:** one-way string order (padded fraction, then `localeCompare`) — no BRIDGE-based mutual eligibility (`sameInstant` requires both parseable — two `-Infinity` keys must not masquerade as the same instant), beyond what the string order itself yields for strings it compares equal (identical strings, and any distinct strings the localeCompare collation compares equal — collation equality is environment-dependent and never assumed by a cell); the `-Infinity` subtraction NaN never leaks into a boolean.

**Identity authority order** (the empty-string-as-absent convention shared with the exchange-id link and the marker-payload fields): a NONEMPTY `followup_exchange_id` is the server's exact link and bypasses temporal eligibility entirely; `""`/absent is the documented legacy shape (empty-string-as-absent, matching the marker payload convention) and falls to the temporal contract above.

## 2. Work

1. This plan: the authoritative contract (§1).
2. `packages/ui-core/src/console/followup-transcript.ts`: consolidate the comparator comment blocks into ONE contract statement mirroring §1; delete the round-stamped note stacking (store finding 5 / CR PR #407 / OCR round-2 8f405b9 / OCR round-4 / grounded round-8/9/10/11 stamps on the comparator block specifically) — history stays in `docs/tests/397/IMPLEMENTATION_PLAN.md`. No behavior change.
3. `packages/ui-core/src/console/followup-transcript.test.tsx`: add the missing equal-precision cell (identical timestamp strings — mutual eligibility via `byTime = 0` plus input/sort-order independence: a textless outcome listed FIRST in the input array, so any predicate leaning on position rather than the comparator fails). The strictly-before ladder arm is already uniquely pinned by the existing mixed-precision cell; the different-precision and both-unparseable cells already exist and pin their arms.

## 3. Cells

- `UT-CONSOLE-397-020` new arm — **equal-precision mutual eligibility**: query and outcome both `"2026-02-01T10:00:00Z"`; textless outcome pairs with its query; the outcome is listed FIRST in the input array so the sort cannot mask a position-leaning predicate (defect caught: an eligibility predicate that orders equal instants by input or string position).
- Existing different-precision arm (CR PR #407 round 2) pins the `sameInstant` bridge; existing both-unparseable arm (grounded round-10) pins the string-order one-way rule; existing O7 arm pins the unparseable-outcome fail-closed. **OCR ensemble round-2 extension (1/4 LOW, verified):** the identical-unparseable-strings boundary the contract documents (string order compares them equal → mutual eligibility without the parseability-gated bridge) is pinned by a sibling cell — identical malformed strings pair; distinct ones stay one-way (orphan + answerNotRecorded).
- No new production code ⇒ no RED receipt required; the new cell is GREEN-pinned as a guard (matching how UT-…-030/032 were pinned in #397 §5).

## 4. Gates

- `packages/ui-core` vitest green (all files); eslint 0 errors; `tsc -b` zero new-error files vs the main baseline.
- Acceptance per the issue: ONE comment block states the contract; no round-stamped note stacking on the comparator; UT-CONSOLE-397 pairing cells green.
- Owner merges; no force-push; no CodeRabbit thread resolution without owner authorization.

## 5. Residuals

- None new. The #406 `approval_ref` binding caveat remains tracked on kubernaut#2908 (upstream); this contract only cites it as the authority-hierarchy precedent.
