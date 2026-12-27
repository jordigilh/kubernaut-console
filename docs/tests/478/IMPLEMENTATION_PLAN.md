# #478 — useChat dispatch-failure settle residuals (double-surface, generic-arm overwrite, retirement settle)

Follow-up to PR #477 (issue #418). Preflighted against merged main `b1c222ac1`.
The three findings were implemented and gate-validated during #477's OCR
loop, then reverted for scope; the shapes below are proven, not speculative.

## Preflight facts (verified against b1c222ac1)

- **F1+F2 (double-surface + overwrite), LIVE:** the follow-up tail catch's
  generic arm (useChat.ts:1386-1387) sets `setError(FOLLOWUP_DISPATCH_FAILED_MESSAGE)`
  AND `updateAgent({ ..., text: FOLLOWUP_DISPATCH_FAILED_MESSAGE })` — the
  identical text on both surfaces, and an unconditional write that could
  clobber outcome text. The `followupErrorSurfaced` arm (1377-1384) already
  uses the correct shape (`updateAgent({isStreaming:false})` +
  `noteContentless`).
- **F3 (retirement settle), LIVE:** the A2A catch's fenced early-return
  (useChat.ts:2278) settles nothing — a lifecycle-retired send's placeholder
  and hook flags strand until the next send. The follow-up finally's CR3 arm
  (1417-1420) is the in-code precedent to mirror; `updateAgent` cannot be
  used there (its lifecycle/conversation fences no-op the settle), so the
  direct-`setMessages` shape is required.
- The note gates are on main: `streamDelivered` (merged `240b0ae3`) and
  `streamInterrupted` (merged `e3e2e6e6`); `noteContentless` writes only on a
  contentless placeholder (preserves existing content by construction).
- Cells UT/IT-CONSOLE-418-001..009 are on main and pin the surrounding
  behavior. UT-418-003 pins the CURRENT double-surface text — its
  expectation is updated BY this fix (deliberate, per R1).

## Requirements

**R1 — one message, two roles (F1 + F2).** The generic arm becomes:
`setError(FOLLOWUP_DISPATCH_FAILED_MESSAGE); updateAgent({ isStreaming: false });
noteContentless(FOLLOWUP_NOT_DELIVERED_MESSAGE);` — the banner carries the
failure, the bubble carries the not-delivered note only when contentless
(the A2A sibling's shape). Kills the double-surface and makes the write
overwrite-proof in one shape change.

**R2 — CR3 parity for the A2A catch's fenced arm (F3).** On the fenced
(aborted/retired/rotated) early-return, when `abortRef.current === controller`
and the lifecycle retired or the conversation rotated: settle the placeholder
(direct `setMessages`, `text || A2A_NOT_DELIVERED_MESSAGE`, gated by
`!streamInterrupted && !streamDelivered` for the note) and the hook flags
(`setIsStreamingTracked(false)`, guarded idle). Aborted sends keep the
existing behavior (cancelStream/supersede own the settle).

## Acceptance cells

1. **UT-478-001 (RED pre-fix, R1):** the throwing-`onOutcome` scenario
   (today's UT-418-003) — banner = `FOLLOWUP_DISPATCH_FAILED_MESSAGE`,
   bubble = `FOLLOWUP_NOT_DELIVERED_MESSAGE`, never the identical pair.
   UT-418-003's text expectation updates to this two-role contract.
2. **UT-478-002 (RED pre-fix, R2):** retire the lifecycle mid-stream, then
   the stream rejects — `isStreaming` settles false, the placeholder settles
   (direct map, note gated), no unhandled rejection.
3. **Regression pins:** UT/IT-CONSOLE-418-001..009 (with 003's updated pin),
   the rate-limit draft-restore cell, and the refusal cells pass unchanged.
4. **NA row (fact-cited):** the overwrite-protection half of R1 (existing
   content stands in the generic arm) has no reachable seam today — every
   text-writing arm returns immediately; protection is by construction
   (`noteContentless`), pinned indirectly by UT-478-001's contentless case.

## Gates

vitest green; eslint 0 errors; `tsc -b` zero new-error files; changed-line
coverage on the diff; control objectives: SOC2 CC6.1 (log-then-surface
unchanged), AC-6 (typed refusal honesty — refusal text never clobbered).

## Amendment A1 — pre-implementation adversarial review findings (folded in)

1. **Reachability fact (R2).** The "rotated" leg is unreachable on the A2A
   path: every conversation-generation bump aborts and nulls the controller
   (useChat.ts:2339-2341), and every supersede aborts first (1010-1012) —
   so `!isCurrentConversation()` at the catch implies `signal.aborted`. Only
   lifecycle retirement reaches the settle. The rotation leg stays in the
   predicate as CR3-parity defense, not as a claimable scenario.
2. **Exact settle predicate (R2).** `!controller.signal.aborted &&
   abortRef.current === controller && (!isCurrentConversation() ||
   !(authCtx?.lifecycle?.isCurrent() ?? true))` — the `!aborted` leg keeps
   cancelStream (which aborts without nulling abortRef and settles the
   placeholder itself without a note) out of the arm. Map:
   `m.id === agentMsgId && m.isStreaming → { ...m, isStreaming: false,
   text: m.text || (!streamInterrupted && !streamDelivered ?
   A2A_NOT_DELIVERED_MESSAGE : m.text) }`.
3. **Correct precedent citation.** The placeholder-settle precedent is the
   finally's else-branch map (useChat.ts:1407-1410); the CR3 flag reset is
   1417-1420. R2 mirrors BOTH arms as the composite in item 2.
4. **Gate-variant pins required.** UT-CONSOLE-478-002 gains two variants:
   retire-after-interrupted → no note (the interrupted banner stays the
   single surface); retire-after-delivered → existing text stands / empty
   stays empty, never the note. The note gates are otherwise unpinned on
   the new arm.
5. **Guarded idle named.** `if (!connectionDegraded) setConnectionStatus("idle")`
   — a plain idle would clobber the interrupted status while its banner
   stays.
6. **Log before the new settle.** The R2 arm logs before settling (mirrors
   the catch's console.error) — a retirement-rejection is a real failure;
   CC6.1 diagnosability holds for the new surface too.
7. **Mock-catch parity.** The USE_MOCK catch's fenced arm (useChat.ts:2167)
   has the identical R2 gap — fixed alongside with the same predicate (same
   shape, one site).
8. **Out of scope (receipted).** The follow-up wire-catch
   (useChat.ts:1286) writes the failure text bubble-only on a current
   send's wire rejection (no banner) — not a #418 double-surface (no
   identical pair; pinned by useChat.followup-fence.test.tsx:93). The
   post-R1 divergence (wire failure → bubble-only text; tail throw →
   banner + note) is accepted for this slice; aligning it is follow-up
   material if the owner wants one shape.
9. **Conventions.** Cells are UT-CONSOLE-478-001/002 (repo prefix);
   coverage gates restated: ≥90% changed lines AND ≥90% changed branches;
   UT-CONSOLE-478-002's control objectives add AC-12 (session-termination
   honesty) alongside CC6.1/AC-6.

## Amendment A2 — post-implementation review findings (folded in)

1. **The resolve path is the production-reachable retirement exit (HIGH).**
   The real client never rejects a retired send (sse-reader swallows wire
   errors; a2a-client resolves every outcome; isCurrent checkpoints return
   early) — the catch arm alone could not kill the F3 strand.
   `settleRetiredSend` runs on BOTH exit paths.
2. **The note is failure-exit only.** A stream that RESOLVES normally after
   retirement failed at nothing — a not-delivered claim there would be
   false and would violate the session fence's untouched-placeholder
   contract (UT-CONSOLE-199-017, AC-12). The resolve path settles flags
   only; the catch arm keeps the note (the follow-up finally's precedent
   for failure settles). UT-CONSOLE-478-005 pins the corrected contract.
3. **Delivered-text mutant pin.** UT-CONSOLE-478-006 pins that written
   answer text stands across a retirement settle (a mutant dropping the
   `m.text ||` precedence fails it).
4. **Banner-absence pin.** UT-CONSOLE-478-002/005 assert `error` stays
   null on the retirement settle — the note + console.error carry the
   failure; a banner would imply a live composer error in a fenced UI.
5. **USE_MOCK parity scoped OUT (receipt correction).** The mock catch's
   identical gap stays unfixed: `USE_MOCK` builds are mock/e2e-only
   (VITE_MOCK_A2A unset in every unit lane and production), and its new
   branches would be dead in the unit harness and tank the ≥90%
   changed-branch gate.
6. **Accepted residual (pre-existing).** A SUPERSEDED A2A send's
   placeholder strands streaming (supersede aborts; the resolved "aborted"
   outcome settles nothing; the A2A branch has no finally) — the follow-up
   branch settles superseded sends via its finally, the A2A side does not,
   pre-dating this PR. The comment claims cancelStream-only ownership.

## Amendment A3 — gate round 1 findings (folded in)

1. **USE_MOCK sibling parity RESTORED (reverses A2 item 5).** The gate's
   sibling-sweep finding is legitimate: the mock catch's fenced arm and
   success leg now call settleRetiredSend(true/false) like the real
   stream's exits. The coverage concern did not materialize — the changed
   regions show zero uncovered lines and global thresholds stay green.
2. **Nested ternary flattened.** The note is a named const
   (`withNote && !streamInterrupted && !streamDelivered`), the spread
   keeps only `!m.text` as explicit defense-in-depth (implied by
   !streamDelivered — text only arrives via handleEvent).
3. **CC6.1 pin strengthened.** UT-CONSOLE-478-002 asserts the exact
   console.error label + payload ("a2a stream dispatch failed", the thrown
   message) — a mutant dropping the log fails it; incidental
   console.error noise cannot satisfy it.
4. **UT-CONSOLE-478-006's comment corrected.** The discriminating leg is
   !streamDelivered (the artifact event proves delivery); !m.text is
   defense-in-depth, not the cell's mutant target.

## Amendment A4 — ensemble round 1 dispositions (folded in)

Fixed (one-liners):
1. `dispatched &&` dead guard removed from UT-CONSOLE-478-005.
2. The follow-up tail catch's log moved before its fence with the same
   `!aborted` guard — log-then-surface parity across all three catches.

Receipted standing dispositions (no code change):
3. **Mock-path settle calls unprobed** — `USE_MOCK` is a build-time const,
   unset in every unit lane; the branches are dead there and the e2e mock
   lanes are the exercising surface (A3 item 1's receipt).
4. **Rotation leg unprobed on the real path** — every rotation aborts the
   controller first (A1 item 1's reachability receipt); the leg is
   CR3-parity defense.
5. **Stream callbacks early-return for retired sends without settling** —
   correct by flow: after any callback, `streamA2A` resolves and the
   resolve-path settle runs; the callbacks cannot strand what the settle
   owns. Their silence mirrors the resolve path's (retirement is the
   observable event).
6. **The catch arms call settleRetiredSend on the aborted leg** — a
   self-guarded no-op by the predicate's own `!aborted` leg; harmless and
   keeps one call shape per arm.
7. **The fence-triple repeated inline** — per-branch controllers make a
   shared helper two copies (the #418 standing disposition).

## Amendment A5 — ensemble corroborated findings, second wave (folded in)

Fixed:
1. **ONE live-failure settle.** `settleFollowupLiveFailure(banner)` shared by
   the wire catch and the tail catch's generic arm — the banner is the
   caller's (SPECIFIC `friendlyError(message)` for wire failures, A2A
   onError parity; the generic for unknown tail throws), the bubble the
   neutral note. The wire catch's pinned cell updated to the specific
   banner.
2. **ONE flag-settle tail.** `settleStreamFlags()` shared by
   settleStreamFailure and settleRetiredSend (tracked + degraded-guarded
   idle) — the pair cannot drift.
3. **Vacuous-assertion hardening.** UT-CONSOLE-478-002/004/005 assert
   `agent` is defined before the `?.` chains — a missing placeholder now
   fails the cells instead of passing them.

Receipted standing dispositions (no code change):
4. **Predicate re-evaluation** (catch computes the fence, settleRetiredSend
   re-checks) — defense-in-depth per A1 item 2; one call shape per arm.
5. **The follow-up finally's not-delivered note on contentless retired
   sends** — pre-existing pinned behavior (followup-fence cells), the
   follow-up branch's own finally contract; out of this slice's scope.
6. **Mock-leg coverage** — A4 item 3's receipt (USE_MOCK dead in unit
   lanes; e2e mock lanes are the exercising surface).

## Residuals / out of scope

- No change to the `followupErrorSurfaced` arm, the follow-up finally, or any
  A2A callback — they already carry the target shapes.
- The blocked-composer alert, draft-restore contract, and all #418 acceptance
  cells are untouchable (regression pins).
- The follow-up wire-catch's bubble-only failure text (per amendment item 8).
