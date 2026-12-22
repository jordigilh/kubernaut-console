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
- **Flag application:** every exchange whose pass-1 consumed query is in an
  ambiguous group gets `attributionAmbiguous: true`; every UNCONSUMED query of
  an ambiguous group (the rendered `answerNotRecorded` entry) gets it too.
  Rationale: when `attempts ≤ consumers`, some perfect matching consumes every
  attempt and the rendered exchange multiset is identical under every
  consistent matching (identical text) — no flag. When `attempts > consumers`,
  WHICH attempt stays unanswered is underdetermined by the record — both the
  outcome exchange and the leftover attempt disclose it.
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
| P15 | fresh-eyes defect 2: textless consumer among repeated text | the textless consumer does not count as demand — its exchange AND the text-bearing outcome's exchange both flag |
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
| R1 ambiguity predicate (group two-pass) | `followup-transcript.ts` pass 2 + both branches | P1, P2, P3, P5, P7, P10, P12, P13, P14, P15, P16, P18 | 49/49 green — `npx vitest run src/console/followup-transcript.test.tsx` (P16 pins defect-1 exclusion; P15/P18 pin defect-2 demand rule); _hash after push_ |
| R2 visible note | `audit-screen.tsx` FollowupTranscriptSection `<li>` body | P9, P11, P17 | 49/49 green — same command; P11 negative guard renders zero notes |
| R3 upstream record | `IMPLEMENTATION_PLAN.md` residual §5 amendment | doc diff | Amendment names the repeated-text sub-case, the textless residual (pinned UT-CONSOLE-397-025/P18), and the zero-consumer caveat |
| R4 no-regression guards | same | P2, P4, P6, P8, P11 | 49/49 green — same command |
| Suite sweep (strict-equal cells hold) | full `followup-transcript.test.tsx` run | suite green, `toEqual` cells at :34,:326,:343,:354,:366,:381,:401 unaffected | `npx vitest run src/console/followup-transcript.test.tsx` → 49 passed / 0 failed |
| Repo gates | full ui-core suite, eslint, tsc | `npx vitest run` (3086 total: 3084 passed/2 skipped incl. +1 new), `npx eslint src` 0 errors, `npx tsc -b` error files unchanged vs main baseline (none of the 3 touched files) | all green |
