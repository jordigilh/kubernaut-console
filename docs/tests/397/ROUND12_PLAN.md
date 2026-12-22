# Round 12 — CodeRabbit review 6461539705 (threadless architecture finding)

Source: PR #407 review [6461539705](https://github.com/jordigilh/kubernaut-console/pull/407#pullrequestreview-6461539705)
(2026-12-22T14:09:17Z, CHILL profile, commit `49b05d6`, file `scripts/bundle-size.sh`).
One finding, Minor, Architecture, kind: **inferred** (future-state — "Once the
extended reader serves Q&A payloads"). Verified by trace in current code
(`followup-transcript.ts:265-289`): `takeQuery(event, event.question)` consumes
the EARLIEST unconsumed identical-text candidate; with two identical-text
preceding queries and one outcome, it consumes the first and leaves the second
rendered `answerNotRecorded` — the record does not determine which attempt the
outcome answers. **Verified ⇒ requirement rows.** Owner disposition (this
session): **code fix** — explicitly ambiguous presentation (the exchange-level
link remains the upstream kubernaut#2899 dependency).

## Spec of record — both fields verbatim

### Issue field (what is wrong)

> Once the extended reader serves Q&A payloads, audit reviewers can still see the wrong attempt marked unanswered even when the outcome carries its question text. If an operator asks the same question twice in one session, the first attempt has no recorded outcome, and the second receives an answer or refusal, exact-text matching consumes the first attempt and leaves the second marked unanswered. The merge base made no per-attempt attribution. Disabling the textless fallback does not fix this case: repeated text also needs an exchange-level link or an explicitly ambiguous presentation.

### Prompt-for-AI-agents field (how to fix)

> Architecture findings:
> - minor: Once the extended reader serves Q&A payloads, audit reviewers can still see the wrong attempt marked unanswered even when the outcome carries its question text. If an operator asks the same question twice in one session, the first attempt has no recorded outcome, and the second receives an answer or refusal, exact-text matching consumes the first attempt and leaves the second marked unanswered. The merge base made no per-attempt attribution. Disabling the textless fallback does not fix this case: repeated text also needs an exchange-level link or an explicitly ambiguous presentation.

(The two fields agree; no disagreement to surface.)

## Requirement rows

| # | Requirement (discrete) | Rule |
|---|---|---|
| R1 | When the attempts of a (question-text, session-bucket) group exceed the outcomes that consumed one of them (≥1 consumer), the projection must NOT present a determinate per-attempt attribution — every exchange of the group (consumed outcomes AND the leftover unanswered attempt) is flagged ambiguous. | Group-level two-pass (see Design). FIFO consumption is retained (structural one-to-one kept). |
| R2 | "an explicitly ambiguous presentation" — the ambiguity must be VISIBLE to the audit reviewer, not only a data flag: the screen renders a note naming the cause (identical question text repeated; no exchange-level link in this read). | `FollowupTranscriptSection` renders a note on `attributionAmbiguous` exchanges. |
| R3 | The exchange-level link is the upstream dependency — the note/record names kubernaut#2899 as the tracked home for the durable fix (plan residual §5). | Plan-of-record residual already covers the read-contract dependency; the round-12 note in `IMPLEMENTATION_PLAN.md` names the repeated-text sub-case explicitly. |
| R4 | No regression on the unambiguous cases: identical text with every attempt answered (FIFO, no flag); distinct texts (no flag); session scoping keeps per-session repeated text unambiguous (no flag); outcome with zero candidates (self-contained, no flag); partial-page arm unchanged. | Probes P2, P4, P6–P8. |

## Design (round-12 plan-review revision — group-level two-pass)

The per-outcome-at-pairing-time predicate (original draft) undercounts when an
intervening same-text query sits between two same-text outcomes (plan-review
gap 2) and overcounts demand from unpairable outcomes (gap 1). The corrected
rule is a GROUP-level post-pass:

- **Pass 1 (unchanged):** the existing FIFO pairing runs exactly as today;
  record, per outcome, the consumed query id (if any).
- **Pass 2 (group ambiguity):** group attempts by
  `key = (question text T, bucket)` where bucket is `"*"` when
  `crossBucketSafe` (≤1 distinct session on record) else the event's
  `mcpSessionId ?? ""` — the bucket mirrors the candidate-pool scope exactly.
  For each group: `attempts` = query_received events with `question === T` in
  the bucket (a query with `question === undefined` joins no group — the
  textless residual, below); `consumers` = outcomes that CONSUMED a query of
  the group in pass 1 **and carry their own question text** (fresh-eyes
  defect 2: a textless consumer is not demand — its pairing is the guess the
  flag discloses; its exchange still flags). A group is **ambiguous** iff
  `consumers ≥ 1 && eligibleAttempts > consumers`, where `eligibleAttempts`
  counts only attempts `notAfter`-eligible for at least one consumer
  (fresh-eyes defect 1: a temporally unreachable attempt is determinately
  unanswered, never ambiguity). Unparseable-time outcomes never consume (O7
  fail-closed) and so never count; self-contained outcomes that found no
  candidate consumed nothing and do not count. Fresh-eyes defect 3
  (zero-consumer groups stay unflagged) is outside the finding's one-session
  scope — recorded in residual §5.
- **Flag application (round-13, per exchange — supersedes the original
  blanket rule):** the group gate decides whether ambiguity exists
  (demand-eligible attempts > text-bearing consumers); the flag then applies
  PER EXCHANGE. An outcome exchange is flagged only when more than one
  demand-eligible attempt is notAfter-eligible for THAT outcome (a uniquely
  attributable outcome is determinate — textless consumers included: their
  FIFO pairing is disclosed as a guess exactly when more than one attempt
  could have been theirs). An unanswered attempt is flagged only when it is
  itself demand-eligible (a temporally unreachable attempt is determinately
  unanswered). When attempts ≤ consumers, some perfect matching consumes
  every attempt and the rendered exchange multiset is identical under every
  consistent matching (identical text) — no flag, no noise.
- The flag spreads only when the predicate holds (conditional spread,
  mirroring `answerEmptyOnRecord` at `followup-transcript.ts:329` —
  `answerEmptyOnRecord`-style no-hard-false discipline; plan-review gap 9).

### Sibling sweep (b) — every site of the pattern

1. `followup-transcript.ts:307-309` (answer branch) — fixed.
2. `followup-transcript.ts:333-335` (refusal branch) — fixed (same helper).
3. `takeQuery` textless fallback (`requireQuestionText === undefined`) —
   **owner-dispositioned residual, named in the plan amendment (R3)**: a
   textless outcome after two identical-text queries still consumes the first,
   unflagged. The finding itself scopes this out ("Disabling the textless
   fallback does not fix this case"); the fallback is the round-2
   owner-accepted chronological-precedence rule (CodeRabbit
   r5008427466/r5008588095; plan row 8); the durable fix is the upstream
   exchange-level link (kubernaut#2899). Recorded so a future pass cannot
   re-derive it as unaddressed.
4. Live path (`useChat`/`ChatContainer`) — **not-applicable**: plan row 7 —
   the live pane shows the `kubernaut_followup_query` result; the projection
   is the reconstructability surface. No audit pairing exists there.
5. `audit-adapter.ts` — maps columns only; no pairing.
6. No other exact-text pairing exists in the codebase (grep
   `requireQuestionText`, `candidate.question ===`).

### Probes (c) — empirical, in `followup-transcript.test.tsx`

| Probe | Boundary | Asserts |
|---|---|---|
| P1 | Finding's exact scenario: 2 identical-text queries, 1 answered outcome (outcome carries text) | outcome exchange `attributionAmbiguous: true`; exactly one `answerNotRecorded` remains; answer anchored on the outcome event |
| P2 | 2 identical-text queries, 2 outcomes both carrying text | NO flag on either; FIFO pairs both (regression guard) |
| P3 | 3 identical-text queries, 2 outcomes | both outcomes flagged; one `answerNotRecorded` |
| P4 | identical text across two sessions, each with its own outcome | no flag (session scoping keeps candidates=1) |
| P5 | refusal branch: 2 identical-text queries, 1 refusal carrying text | refused exchange flagged `attributionAmbiguous` |
| P6 | distinct texts, one unanswered | no flag (existing cells already pin; asserted here as guard) |
| P7 | partial-page: only the later identical-text query + outcome loaded | no flag; consumed per the existing partial-page rule (candidate count 1) |
| P8 | outcome carries text, zero eligible candidates | no flag; self-contained exchange (existing behavior) |
| P9 | render probe: `FollowupTranscriptSection` with a flagged exchange | the ambiguity note is visible, SELECTED by its dedicated `data-followup-ambiguity` attribute (`role="note"` is kept for a11y but is NOT the test selector — the incomplete hedge and unanswered prose already use it); note renders in the `<li>` body after the answer/refusal prose, so the kind-ladder parity claim of `renderFollowupAnswer` is untouched |
| P10 | mixed kinds: 3 identical-text queries, one answer + one refusal carrying T | both outcome exchanges flagged; the leftover attempt flagged |
| P11 | negative render guard: the P2 fixture (both attempts answered) rendered | NO ambiguity note anywhere in the section |
| P12 | interleaving (plan-review gap 2): q1(T), q2(T), E(T), q3(T), O(T) | both outcomes flagged; the leftover q3 flagged; 5 exchanges, 2 answers |
| P13 | empty-string text boundary: two `question: ""` queries, one outcome carrying `question: ""` | flagged — `""` is a valid group key (the adapter preserves empty strings as record anomalies) |
| P14 | unparseable outcome time (gap 1): q1(T), q2(T), E(T), O(T) with unparseable time | O never consumes (orphan, existing O7 rule); E flagged; O's exchange unflagged |
| P15 | fresh-eyes defect 2 + round-13: textless consumer among repeated text | the textless consumer does not count as demand (group gate unchanged); per-exchange, its temporally-forced pairing (one eligible attempt) stays unflagged while the text-bearing outcome with two eligible attempts flags |
| P16 | fresh-eyes defect 1: attempt POSTDATES the only outcome | determinate — no flag anywhere |
| P17 | render: ambiguity note co-renders with the incomplete-trail hedge | both notes visible on a flagged partial trail |
| P18 | textless-only arm (owner-dispositioned residual): a textless outcome among repeated text with NO text-bearing outcome | stays UNFLAGGED — the round-2 FIFO chronological-precedence rule; pins the residual §5 amendment |

### Stale/overclaiming prose audit (d)

- `takeQuery` comment block: extend to state the ambiguity rule and its scope
  (group-level post-pass; text-bearing attempts only) — claims verified on
  every path. Note: the implementation HOISTS candidate enumeration (`find` →
  filtered list) — the pairing semantics are unchanged.
- `followup-transcript.ts:352-353` ("Unpaired queries … no answer/refusal
  event exists for it") — overclaims under ambiguity (the attempt may in fact
  be the answered one; attribution is underdetermined): reworded.
- `followup-transcript.ts:301-306` (self-contained-outcome comment) — gains a
  sentence: the branch also participates in group accounting via its consumed
  query (when it consumes).
- `FollowupExchange.attributionAmbiguous` doc comment: states present-only-when-holds
  (mirrors `answerEmptyOnRecord` discipline), on both carriers (outcome
  exchanges and unanswered attempts).
- Header comment of `followup-transcript.ts` ("pure projection … pairs …"):
  gains one sentence naming the ambiguity rule.
- Screen comment near the note: names the cause and #2899; no "always/never"
  beyond the verified rule.
- `IMPLEMENTATION_PLAN.md` row 8 / residual §5: amend with the round-12 note
  (repeated-text sub-case named; ambiguous presentation landed; exchange-level
  link remains upstream #2899).

## Coverage map (filled after implementation, before push)

| Requirement | Code location | Probe/evidence | Observed result + command/hash |
|---|---|---|---|
| R1 ambiguity predicate (group two-pass) | `followup-transcript.ts` pass 2 + both branches | P1, P2, P3, P5, P7, P10, P12, P13, P14, P15, P16, P18 | 49/49 green — `npx vitest run src/console/followup-transcript.test.tsx` (P16 pins defect-1 exclusion; P15/P18 pin defect-2 demand rule); pushed `a5753e3` |
| R2 visible note | `audit-screen.tsx` FollowupTranscriptSection `<li>` body | P9, P11, P17 | 49/49 green — same command; P11 negative guard renders zero notes |
| R3 upstream record | `IMPLEMENTATION_PLAN.md` residual §5 amendment | doc diff | Amendment names the repeated-text sub-case, the textless residual (pinned UT-CONSOLE-397-025/P18), and the zero-consumer caveat |
| R4 no-regression guards | same | P2, P4, P6, P8, P11 | 49/49 green — same command |
| Suite sweep (strict-equal cells hold) | full `followup-transcript.test.tsx` run | suite green, `toEqual` cells at :34,:326,:343,:354,:366,:381,:401 unaffected | `npx vitest run src/console/followup-transcript.test.tsx` → 49 passed / 0 failed |
| Repo gates | full ui-core suite, eslint, tsc | `npx vitest run` (3086 total: 3084 passed/2 skipped incl. +1 new), `npx eslint src` 0 errors, `npx tsc -b` error files unchanged vs main baseline (none of the 3 touched files) | all green |

## Round 13 — CodeRabbit review 6466061910, inline r5021984003 (Minor, on the round-12 change)

### Spec of record (verbatim)

> **Apply ambiguity flags per exchange, not to the whole text group.**
>
> Group membership currently flags exchanges whose attribution is temporally determinate:
>
> - Q1, Q2, A, Q3: Q1/Q2 make the group ambiguous, but Q3 follows every outcome and is determinately unanswered. The unanswered loop nevertheless flags Q3.
> - Q1, A1, Q2, Q3, A2: only Q1 can precede A1, but the consumed-outcome loop also flags A1 because the later attempts make the group ambiguous.
>
> Retain the eligible attempt IDs and evaluate each outcome's temporal attribution before applying the flag. Leave temporally unreachable unanswered attempts and uniquely attributable outcomes unflagged, while preserving warnings on genuinely ambiguous exchanges.
>
> Update the blanket application rule in `docs/tests/397/ROUND12_PLAN.md:64-71` and add both sequences as regression cases.

### Requirement rows

| # | Requirement | Rule |
|---|---|---|
| R13-1 | The group gate (demand-eligible attempts > text-bearing consumers) is UNCHANGED — it decides whether ambiguity exists at all. | No code change. |
| R13-2 | Within an ambiguous group, an UNANSWERED attempt is flagged only when it is demand-eligible (notAfter-eligible for at least one consumer) — a temporally unreachable attempt is determinately unanswered. | Flag application checks the retained eligible-attempt id set. Probe P19 (Q3 unflagged). |
| R13-3 | Within an ambiguous group, an OUTCOME exchange is flagged only when its own temporal attribution is ambiguous: more than one group attempt is notAfter-eligible for that outcome. A uniquely attributable outcome (single eligible attempt) is unflagged. | Per-outcome eligible-set size > 1. Probes P20 (A1 unflagged, A2 flagged), P1/P3/P5/P10/P12/P13 unchanged (all >1), P15 amended (the textless consumer has exactly one eligible attempt → unflagged; the text-bearing outcome keeps the flag). |
| R13-4 | The blanket-application prose in this plan (Design §Flag application) is corrected to the per-exchange rule. | This section supersedes it. |

### Probes

| Probe | Sequence | Asserts |
|---|---|---|
| P19 | Q1(T), Q2(T), A(T), Q3(T) — Q3 postdates the only outcome | A flagged; leftover Q2 flagged; Q3 unflagged (temporally unreachable) |
| P20 | Q1(T), A1(T), Q2(T), Q3(T), A2(T) | A1 UNFLAGGED (only Q1 precedes it — uniquely attributable); A2 flagged (Q2/Q3 both precede); leftover Q3 flagged (eligible for A2) |
| P15 (amended) | q1, textless-at, q2, a2(T) | textless-at UNFLAGGED (one eligible attempt — its FIFO pairing is temporally forced, no longer a blanket-flagged guess); a2 flagged; group gate unchanged (textless not demand) |

### Coverage map (round 13)

| Requirement | Location | Probe | Observed |
|---|---|---|---|
| R13-2 | `followup-transcript.ts` flag application (unanswered loop) | P19 | 51/51 green — `npx vitest run src/console/followup-transcript.test.tsx`; P19 fails under the blanket rule |
| R13-3 | `followup-transcript.ts` flag application (consumedBy loop) | P20, P15 | 51/51 green — same command; P20/P15 fail under the blanket rule |
| R13-1 no-regression | group gate untouched | P1–P18 suite | full ui-core suite 3089 passed / 2 skipped; eslint 0 errors; tsc zero errors in touched files |

### Residual — OWNER ACCEPTED (2026-12-22)

The per-outcome predicate (>1 demand-eligible attempt notAfter-eligible for the
outcome) ignores CROSS-CONSUMER forcing: in `q_a, A0, q_b, A2, q_c, q_e, A3`
(all same text), q_a is forced to A0 in every consistent matching, which makes
A2↔q_b forced too — A2 is determinate, yet the count (q_a, q_b both precede
it) flags it. The round-13 spec's literal rule mandates this; the finding's
"uniquely attributable" spirit is stronger (Hall-type forcing). **Owner
decision (2026-12-22): ACCEPT as a rare-shape residual** — over-warning is the
fail-closed direction; the durable fix is the upstream exchange-level link.
The upstream ask is recorded on [kubernaut#2899](https://github.com/jordigilh/kubernaut/issues/2899)
(extend the projection with a per-exchange correlation id).
