# Implementation Plan: #415 — Empty-string payload semantics across adapter and transcript ([397-followup] A)

Status: plan of record (authored + proceeding per the #418/#478 precedent — the owner arbitrates on the issue thread).
Branch: `fix/415-empty-string-payload-semantics`, base `origin/main` @ `5e9aeeeb`.
Parent: #397 (PR #407 review tail — the OCR round-3/round-4 oscillation pair).

## 1. The owner ruling this slice records (proposed; the issue's decision question)

On followup-typed rows, an empty-string payload column means **preserved record anomaly** — the round-3 semantics stand, and the round-4 findings are fixed as *consumption* defects, not by reversing preservation. Dropping `""` to absent would masquerade a served-but-blanked extension row as version skew at the degraded gate — the exact defect round-3 rejected; the renderer already names `""` per column (`followupValue`, grounded round-5/round-8), and the pinned cells (adapter `""`-preservation, P13 `""`-group-key, `answerEmptyOnRecord`) all encode preservation.

**The rule, per column (the acceptance criterion's "one documented rule"):**

| Column | `""` at the adapter | `""` in pairing | `""` at the exchange | Anomaly naming |
| --- | --- | --- | --- | --- |
| `question` | preserved (unchanged) | **NOT carried text** — the outcome pairs by the chronological (textless) rule, exactly like an absent question | the paired query's non-empty text wins; an unpaired outcome keeps its own `""` | "Question: empty on the record" (existing renderer prose) |
| `answer` | preserved (unchanged) | n/a | `answerEmptyOnRecord` (undefined-or-`""`, existing pin — store finding 3 + OCR round-2 4feb8164) | "The answer content is empty on the record." |
| `refusal_reason` | preserved (unchanged) | the outcome's `""` question rule applies (same resolver) | **new** `refusalReasonEmptyOnRecord?: true` — set only on `""`, mirroring the answer arm's flag; the `?? reason` fallback stays undefined-only | "Refused: the refusal reason is empty on the record." (existing prose, now flag-driven) |
| `context_as_of` | preserved (unchanged) | n/a | passed through | `followupValue` "empty on the record" (existing) |

**The two axes (the rule's core statement):** *presence* and *emptiness* are separate. Presence (`!== undefined`) drives the degraded/unknown-subtype gates, the group-ambiguity keying and demand counting (P13: `""` is a valid text-group key), and the fail-closed family gate. Emptiness (`=== ""`) drives only the pairing arm and the per-arm anomaly naming. Null/undefined stay honestly absent (round-4 boundary pin).

**Deliberately out of scope (named, not silent):**
- `mcp_session_id ""` keeps its documented dual-arm sessionless/`""`-bucket treatment (#442 review round 2, finding (b) receipt).
- Whitespace-only values (`" "`) are server-owned text, not the `""` anomaly class (the r6490775600 exchange-id precedent: compared as received, never trimmed); the pairing text-match arm accepts them as text.
- `followup_exchange_id ""` stays the documented no-link encoding (absent on the record) — a different, already-ruled convention.

This ruling is recorded in `docs/tests/397/IMPLEMENTATION_PLAN.md` (owner-decisions section) per the issue's work item 1.

## 2. Design (exact deltas)

1. `packages/ui-core/src/console/followup-transcript.ts`
   - `resolveOutcomeQuery`'s FIFO arm: hoist a carried-text predicate — `event.question` gates the exact text-match arm only when non-empty; `""` falls to `takeQuery(event)` (the chronological arm). Fixes the round-4 medium (c4a74513/010e2e11): today a `""`-question outcome refuses its own query's real text, fabricating a phantom `answerNotRecorded` and rendering the empty question as if it were the asked text.
   - One module-level `exchangeQuestionOf(outcomeQuestion, queryQuestion)` helper used by BOTH outcome arms: `""` outcome → the paired query's text (`query?.question ?? ""`); otherwise the existing `??` chain. The unpaired outcome keeps its `""` so the anomaly renders named, never masked as absent.
   - Refusal arm: `...(event.refusalReason === "" ? { refusalReasonEmptyOnRecord: true as const } : {})` — present only when the anomaly holds (no hard-false noise), mirroring `answerEmptyOnRecord`. `refusalReason` keeps `event.refusalReason ?? event.reason` (the `""` never reaches the fallback).
   - `FollowupExchange` gains `refusalReasonEmptyOnRecord?: true`.
   - Group-ambiguity machinery, presence gates, `answerEmptyOnRecord`: **unchanged** (P13 pins `""` group-key semantics; the demand condition stays presence-based — a `""`-question outcome that FIFO-consumes a query counts as that group's text-bearing consumer, so its guess is disclosed, exactly as P13 pins for the `""` group).
2. `packages/ui-core/src/console/audit-screen.tsx`
   - `renderFollowupAnswer`'s refused case consumes the typed flag (`refusalReasonEmptyOnRecord === true` → the existing empty-reason prose) instead of re-deriving emptiness from the string. Prose unchanged; kind ladder unchanged (`refused`).
3. `packages/ui-core/src/console/audit-adapter.ts`
   - No behavior change. `followupString`'s comment gains one line naming #415 as the ruling's record (pairing treats `""` as not-text; preservation unchanged).
4. `docs/tests/397/IMPLEMENTATION_PLAN.md` — the ruling entry (work item 1).

**Consumer census (decline-consequence, pre-computed):** the new carried-text guard degrades only *pairing authority* for `""`. Consumers of the outcome's question: the resolver (abstains to the chronological rule), the exchange question (query text wins / own `""` named), the renderer (names `""`), the group-demand count (presence-based, unaffected). No consumer masks or fabricates.

## 3. Acceptance cells (UT-CONSOLE-415-*; control objectives FedRAMP AU-2/AU-3, AC-6, SI-10; SOC2 CC7.2; ASVS V5.1)

- `UT-CONSOLE-415-001` (adapter, GREEN guard): one `answer_delivered` row with `question: ""`, `answer: null`, `context_as_of: ""` → page ready; record keeps `question: ""`, `contextAsOf: ""` (preserved anomaly) and `answer: undefined` (absent arm). Pins BOTH boundary arms the round-3/round-4 pair oscillated over.
- `UT-CONSOLE-415-002` (RED): `query_received("what changed?")` + `answer_delivered(question: "", answer: "scaled to 3")` → ONE exchange: question "what changed?", answer "scaled to 3", no `answerNotRecorded`, no `answerEmptyOnRecord`. Defect caught: the `""`-question pairing break + masquerade (round-4 medium).
- `UT-CONSOLE-415-003` (RED): `query_received("can you restart prod?")` + `out_of_scope_refused(question: "", refusal_reason: "")` → ONE exchange: question "can you restart prod?", `refused: true`, `refusalReason: ""`, `refusalReasonEmptyOnRecord: true`. Defect caught: the refusal arm's pairing break + missing empty-flag (round-4 low, 16fe66d5).
- `UT-CONSOLE-415-004` (GREEN guard): an orphan `answer_delivered(question: "", answer: "x")` → exchange question stays `""`; rendered prose "Question: empty on the record" + "Answer: x". Guards the derivation from masking the unpaired outcome's own `""`.
- `UT-CONSOLE-415-005` (GREEN guard, render): `out_of_scope_refused(question: "", refusal_reason: "")` renders "Refused: the refusal reason is empty on the record." — pins the prose survives the flag-driven rewrite; `data-followup-exchange="refused"`.
- `UT-CONSOLE-415-006` (RED, flag arms): repeated "what changed?" attempts + a `""`-question answer → the FIFO pairing is DISCLOSED: the answered exchange and the leftover attempt both carry `attributionAmbiguous`. Defect caught: a `""` outcome silently excluded from (or collapsing) group demand.

Existing cells that must not flip (the regression spec): P13 (`""` group key), UT-CONSOLE-397-021 reason-fallback, the `answerEmptyOnRecord` cell, UT-CONSOLE-397-022 degraded gate, UT-CONSOLE-397-023 adapter preservation, the F7 event-detail cell.

## 4. Probes

- Pre-fix RED run of 002/003/006 with failure output quoted in the execution record.
- Post-fix: full `packages/ui-core` vitest, eslint 0 errors, `tsc -b` zero new-error files vs the main baseline, coverage ≥90% changed lines AND branches.

## 5. Residuals

1. `mcp_session_id ""` dual-arm treatment (named above; #442 receipt) — outside the four-column ruling.
2. Whitespace-only content is server-owned text (named above; r6490775600 precedent).
3. `answerEmptyOnRecord` (undefined-or-`""`) vs `refusalReasonEmptyOnRecord` (`""`-only): the delta is the pre-existing pinned semantics of each arm; the ruling extends only where the round-4 finding scoped.
