# Implementation Plan: empty-string payload semantics across adapter and transcript ([397-followup] A)

Status: plan of record (authored + proceeding per the authored-plan-and-proceed precedent — the owner arbitrates on the issue thread).
Branch: `fix/415-empty-string-payload-semantics`, base `origin/main` @ `5e9aeeeb`.
Parent: the terminal follow-up slice (its PR's review tail — the empty-vs-absent oscillation pair).

## 1. The owner ruling this slice records (proposed; the issue's decision question)

On followup-typed rows, an empty-string payload column means **preserved record anomaly** — the preserve semantics stand, and the consumption findings are fixed as *consumption* defects, not by reversing preservation. Dropping `""` to absent would masquerade a served-but-blanked extension row as version skew at the degraded gate — the exact defect preservation rejected; the renderer already names `""` per column (`followupValue`, the existing empty-on-record prose), and the pinned cells (adapter `""`-preservation, P13 `""`-group-key, `answerEmptyOnRecord`) all encode preservation.

**The rule, per column (the acceptance criterion's "one documented rule"):**

| Column | `""` at the adapter | `""` in pairing | `""` at the exchange | Anomaly naming |
| --- | --- | --- | --- | --- |
| `question` | preserved (unchanged) | **NOT carried text** — the outcome pairs by the chronological (textless) rule, exactly like an absent question | the paired query's non-empty text wins; an unpaired outcome keeps its own `""` | "Question: empty on the record" (existing renderer prose) |
| `answer` | preserved (unchanged) | n/a | `answerEmptyOnRecord` (undefined-or-`""`, existing pin — store finding 3 + 4feb8164) | "The answer content is empty on the record." |
| `refusal_reason` | preserved (unchanged) | the outcome's `""` question rule applies (same resolver) | **new** `refusalReasonEmptyOnRecord?: true` — set only when the **resolved** value `(event.refusalReason ?? event.reason) === ""`, mirroring the answer arm's flag; the `?? reason` fallback stays undefined-only on the raw column | "Refused: the refusal reason is empty on the record." (existing prose, now flag-driven) |
| `context_as_of` | preserved (unchanged) | n/a | passed through | `followupValue` "empty on the record" (existing) |

**The three rules (the rule's core statement):** *presence*, *emptiness*, and *demand* are separate. Presence (`!== undefined`) drives the degraded/unknown-subtype gates, the group-ambiguity KEYING, and the fail-closed family gate. Emptiness (`=== ""`) drives only the pairing arm and the per-arm anomaly naming. Demand (a consumed outcome counting toward its group's text-bearing consumers) requires **text equality** with the consumed attempt — `outcome.question === query.question`: P13's `""` group keeps `"" === ""` demand, but a `""`-question outcome consuming a different-text group is the P18 owner-dispositioned textless-residual class (never demand, so it can never suppress another consumer's disclosure). Null/undefined stay honestly absent.

**Deliberately out of scope (named, not silent):**
- `mcp_session_id ""` keeps its documented dual-arm sessionless/`""`-bucket treatment (the per-bucket review receipt, `followup-transcript.ts:331-337`).
- Whitespace-only values (`" "`) are server-owned text, not the `""` anomaly class (the r6490775600 exchange-id precedent: compared as received, never trimmed); the pairing text-match arm accepts them as text.
- `followup_exchange_id ""` stays the documented no-link encoding (absent on the record) — a different, already-ruled convention.

This ruling is recorded in `docs/tests/397/IMPLEMENTATION_PLAN.md` (owner-decisions section) per the issue's work item 1.

## 2. Design (exact deltas)

**Addendum (post-implementation rounds, folded from the PR review):** three behavioral deltas beyond the original §2 list — (1) the `unmatchedTextOutcomes` collection at exchange-push time (an outcome carrying nonempty question text that paired no query, on a row with no exchange-id link), (2) the unmatched-demand gate in the group-ambiguity block (such an outcome counts as its text group's demand only when at least one group attempt is notAfter-eligible for it — unreachable and unparseable-time orphans never inflate demand), and (3) the per-exchange flag loop for unmatched outcomes (reusing `outcomeAmbiguous(event, event)`, keyed by the outcome's own group). Design motive: a blank-question outcome's chronological claim must never drop surviving text evidence from the ambiguity decision. Cells 011-015 pin the machinery; residual §5.6 names the single-attempt two-claimants shape.

1. `packages/ui-core/src/console/followup-transcript.ts`
   - `resolveOutcomeQuery`'s FIFO arm: hoist a carried-text predicate — `event.question` gates the exact text-match arm only when non-empty; `""` falls to `takeQuery(event)` (the chronological arm). Fixes the pairing defect (c4a74513/010e2e11): today a `""`-question outcome refuses its own query's real text, fabricating a phantom `answerNotRecorded` and rendering the empty question as if it were the asked text.
   - One module-level `exchangeQuestionOf(outcomeQuestion, queryQuestion)` helper used by BOTH outcome arms: `""` outcome → the paired query's text (`query?.question ?? ""`); otherwise the existing `??` chain. The unpaired outcome keeps its `""` so the anomaly renders named, never masked as absent.
   - Refusal arm: `...((event.refusalReason ?? event.reason) === "" ? { refusalReasonEmptyOnRecord: true as const } : {})` — present only when the anomaly holds (no hard-false noise), mirroring `answerEmptyOnRecord`; the flag keys on the RESOLVED value so the renderer's flag-only ladder stays prose-faithful for the reason-`""` fallback shape. `refusalReason` keeps `event.refusalReason ?? event.reason`.
   - `FollowupExchange` gains `refusalReasonEmptyOnRecord?: true`.
   - Group-ambiguity demand condition (~line 693): `query.question !== undefined && outcome.question === query.question` — text EQUALITY, not mere presence. The gates, group keying, `answerEmptyOnRecord`, the 442 bench lane: **unchanged**.
   - Comment updates where the predicate change makes existing prose false-by-reading: the answer-branch self-contained comment ("Only an outcome WITHOUT its question text pairs…" — now also a `""`-question outcome pairs) and the FIFO-arm ternary comment.
2. `packages/ui-core/src/console/audit-screen.tsx`
   - `renderFollowupAnswer`'s refused case consumes the typed flag (`refusalReasonEmptyOnRecord === true` → the existing empty-reason prose) instead of re-deriving emptiness from the string. Prose unchanged; kind ladder unchanged (`refused`). **Addendum (PR-review rounds):** the string comparison stays as a type-boundary backstop (`|| refusalReason === ""`) so a hand-constructed flag-less `""` renders named — the projection guarantees flag ⟺ `""`, the backstop makes the ladder total over the exported type; the answer arm's kind ladder gained the same backstop (`answerEmptyOnRecord || answer === ""`), and the ambiguity note's first clause is scoped "in the loaded trail" (the all-outcome-flag population has no unanswered entry to carry the incomplete hedge).
3. `packages/ui-core/src/console/audit-adapter.ts`
   - No behavior change. `followupString`'s comment gains one line naming the ruling's home (pairing treats `""` as not-text; preservation unchanged).
4. `docs/tests/397/IMPLEMENTATION_PLAN.md` — the ruling entry (work item 1).

**Consumer census (decline-consequence, pre-computed):** the new carried-text guard degrades only *pairing authority* for `""`. Consumers of the outcome's question: the resolver (abstains to the chronological rule), the exchange question (query text wins / own `""` named), the renderer (names `""` only for UNPAIRED outcomes — a paired `""`-outcome renders the query's text), the group-demand count (equality-based, unaffected for same-text groups). No consumer masks or fabricates.

## 3. Acceptance cells (UT-CONSOLE-415-001..015; control objectives FedRAMP AU-2/AU-3, AC-6, SI-10; SOC2 CC7.2; ASVS V5.1)

**Addendum:** cells 011-015 were added by the PR-review fix rounds — 011 (the review finding's exact trace: all three outcome exchanges flag), 012 (the notAfter-ineligible orphan never inflates demand), 013 (the refusal branch of the unmatched machinery), 014 (the single-attempt two-claimants shape, residual §5.6), 015 (the incomplete-trail render of the all-outcome-flag population).

- `UT-CONSOLE-415-001` (adapter, GREEN guard): one `answer_delivered` row with `question: ""`, `answer: null`, `context_as_of: ""` → page ready; record keeps `question: ""`, `contextAsOf: ""` (preserved anomaly) and `answer: undefined` (absent arm), plus a second row OMITTING the content keys → all seven dropped columns `undefined`. Pins BOTH boundary arms the empty-vs-absent pair oscillated over.
- `UT-CONSOLE-415-002` (RED): `query_received("what changed?")` + `answer_delivered(question: "", answer: "scaled to 3")` → ONE exchange: question "what changed?", answer "scaled to 3", no `answerNotRecorded`, no `answerEmptyOnRecord`. Defect caught: the `""`-question pairing break + masquerade.
- `UT-CONSOLE-415-003` (RED): `query_received("can you restart prod?")` + `out_of_scope_refused(question: "", refusal_reason: "")` → ONE exchange: question "can you restart prod?", `refused: true`, `refusalReason: ""`, `refusalReasonEmptyOnRecord: true`. Defect caught: the refusal arm's pairing break + missing empty-flag (16fe66d5).
- `UT-CONSOLE-415-004` (GREEN guard): an orphan `answer_delivered(question: "", answer: "x")` → exchange question stays `""`; rendered prose "Question: empty on the record" + "Answer: x". Guards the derivation from masking the unpaired outcome's own `""`.
- `UT-CONSOLE-415-005` (GREEN guard, render, two arms): refusal `""` prose + `data-followup-exchange="refused"`; and the orphan `""`-question refusal keeps its named question.
- `UT-CONSOLE-415-006` (RED — the demand-equality + pairing composite): q1, q2 ("what changed?", 10:01/10:02), a-blank(`question: ""`, 10:03), a-real(`question: "what changed?"`, 10:04) → TWO exchanges (a-blank consumes q1 chronologically, a-real text-matches q2; no `answerNotRecorded`), BOTH flagged `attributionAmbiguous` (the group: 2 attempts > 1 equality-demand consumer a-real; a-blank's exchange flags via the >1-eligible-attempt per-exchange rule). Defect caught: the presence-demand half-fix suppresses the disclosure (the balanced-group trace).
- `UT-CONSOLE-415-007` (GREEN guard — the P18-mirror residual): q1, q2 ("what changed?"), a-blank(`question: ""`) alone → TWO exchanges (a-blank pairs q1 chronologically; q2 unanswered), NO `attributionAmbiguous` anywhere — the `""`-outcome is excluded from a different-text group's demand, exactly the P18 owner-dispositioned textless-residual class. Pins the residual so it cannot silently become flag-suppressing or flag-fabricating.
- `UT-CONSOLE-415-008` (GREEN guard — the flag's resolved-value operand): `out_of_scope_refused` with refusal_reason ABSENT and `reason: ""` → exchange `refusalReason: ""`, `refusalReasonEmptyOnRecord: true`; rendered prose "Refused: the refusal reason is empty on the record." (the reason-`""` fallback shape the raw-column flag would have flipped to the outside-context prose).
- `UT-CONSOLE-415-009` (GREEN guard): a `" "`-question outcome keeps the text-match arm — it orphans (never FIFO-pairs a different-text query); pins the whitespace-is-text boundary of the ruling.
- `UT-CONSOLE-415-010` (GREEN guard): an exchange-id-paired outcome carrying `question: ""` renders the linked query's text (the id arm also flows through `exchangeQuestionOf`).

Existing cells that must not flip (the regression spec): P13 (`""` group key), UT-CONSOLE-397-021 reason-fallback, the `answerEmptyOnRecord` cell, UT-CONSOLE-397-022 degraded gate, UT-CONSOLE-397-023 adapter preservation, the F7 event-detail cell.

## 4. Probes

- Pre-fix RED run of 002/003/006/007/008 with failure output quoted in the execution record.
- Post-fix: full `packages/ui-core` vitest, eslint 0 errors, `tsc -b` zero new-error files vs the main baseline, coverage ≥90% changed lines AND branches.

## 5. Residuals

1. `mcp_session_id ""` dual-arm treatment (named above; the per-bucket review receipt) — outside the four-column ruling.
2. Whitespace-only content is server-owned text (named above; r6490775600 precedent).
3. `answerEmptyOnRecord` (undefined-or-`""`) vs `refusalReasonEmptyOnRecord` (resolved-value `""`): the delta is the pre-existing pinned semantics of each arm; the ruling extends only where the flagging finding scoped.
4. **The P18-mirror:** a `""`-question outcome that FIFO-consumes one of several identical-text attempts of a DIFFERENT-text group renders unflagged — excluded from that group's demand by the equality rule, it is exactly the P18 owner-dispositioned textless-residual class (the ambiguity finding scoped the flag to the text-bearing arm). Pinned by `UT-CONSOLE-415-007`.
5. **Refusal reason masking on the blank-column shape:** refusal_reason `""` with a non-empty `reason` on the same row renders only the empty-reason note in the transcript; the recorded `reason` text is reachable on the event-detail screen (`AuditEventFields`), not the exchange. Pre-existing prose decision, now named by the ruling that bakes it. Decline (document) is the autonomous option; alternative combined prose would be an owner-gated addition. Live-path sibling gap filed as a follow-up issue.
6. **One attempt, two claimants (the single-attempt class):** with a single attempt, a blank-question outcome's FIFO claim and a text-bearing unmatched outcome render two answered exchanges with NO ambiguity flag — the flag's pinned scope is attempt-attribution under repeated identical attempts; which OUTCOME is the real answer (outcome-authenticity) is a different axis, unflagged in the merge base too. Pinned by `UT-CONSOLE-415-014`; an owner ruling could extend the flag to the two-claimants-one-attempt shape.
7. **The void-link door (the corruption arm of the zero-consumer class):** a text-bearing outcome whose exchange-id link FAILED — a duplicate id across outcomes or queries, or a session conflict — is excluded from the unmatched-demand collection with every other id-bearing row (`exchangeIdOf(event) === undefined` guard). When blank-question outcomes have consumed the text group's attempts, that failed-link outcome was the group's only possible demand; its exclusion suppresses the group's flag and the blanks' FIFO guesses render as determinate answers (probe: the 011 trail with the text outcome's id duplicated fires 0 flags where the id-less twin fires 3). Pinned by `UT-CONSOLE-415-016`. Counting void-link outcomes as demand — or flagging their exchanges under the current note, whose "no exchange-level link in this read" premise is FALSE for an id-bearing row — is owner-gated: it touches the exchange-id fail-closed stance and the note's prose.
