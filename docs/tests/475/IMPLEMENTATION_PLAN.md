# #475 — Approval-Round Discriminator (DD / plan of record)

Closes jordigilh/kubernaut-console#475. Bounded spec; nothing else lives here.
Ratification record goes on the issue.

## Defect

`handleApprove`/`handleDecline` stamp `approvalResolution` onto the transcript
marker by RAR NAME only. When a same-name RAR re-arm's fresh `Pending` read
lands inside the round-1 decision's latency window, the round-1 response
arriving AFTER that read stamps round 1's resolution onto the round-2
marker: `sideCardResolution` sees `markerResolution !== undefined` with an
identity that no longer matches the frozen `sideCardReadObservedResolution`
(frozen before the stamp), returns the earlier decision, and `ApprovalCard`
disables both buttons. The panel then blocks round 2 for the rest of the
episode — the established-surface check keeps the watchdog disarmed, so no
re-read heals it. Server-side, round 1 is recorded and round 2 stays
decidable; the defect is client-side only.

## Reachability trace (what the RED cell keys to)

1. Round 1: status enters `AwaitingApproval` for RAR X; the status-path read
   lands (`kubernaut_get_approval_request` → `Pending`, token `v1`);
   `freezeReadObservedResolution(X)` freezes the marker resolution observed
   at landing; the side card renders decidable.
2. The operator clicks Approve; `dispatchApprovalDecision(X, "Approved")`
   sends `kubernaut_approve` with token `v1`. The response is in flight.
3. Re-arm: the RR leaves and re-enters `AwaitingApproval` with the SAME name
   X (the fetch latch released on exit, so the status path re-fetches). The
   fresh read lands (`Pending`, token `v2`) — a NEW approval round. It
   freezes the observed marker resolution again and replaces the card
   (a SAME-TOKEN re-arm is the exception — the `name:reviewToken` key is
   unchanged and the card instance survives; the acceptance signal's
   round guard covers that window, see R8).
4. Round 1's `kubernaut_approve` response NOW resolves successfully.
   Today: both success handlers stamp `{decision: "Approved"}` onto every
   message with `approvalRef.ref === X` — name-only keying — including the
   round-2 marker. `sideCardResolution`'s frozen-observed identity check
   fails (the stamp postdates the freeze), so the read no longer wins; the
   card resolves and round 2 is blocked.
5. Post-fix: the round-1 response is guarded on the round it was dispatched
   for; the round-2 card stays decidable.

## Requirements

- R1: A local per-RAR approval-round sequence, incremented at every fresh
  `kubernaut_get_approval_request` landing that freezes read-observed
  resolution (both existing call sites: the status-path fetch and
  `refreshApprovalBinding`). Client-side only; no wire change, no
  `review_token` reliance (tokens detect changed bindings, not same-token
  rounds — kubernaut#2953 leaves the wire without instance identity).
- R2: `dispatchApprovalDecision` captures, immediately before the
  `kubernaut_approve` call (ChatContainer.tsx:1609): (a) the per-RAR round
  value, and (b) the id of the NEWEST marker message matching the RAR at
  dispatch time. Both travel back to the success handlers on the
  confirmed-success return shape. No pre-dispatch refresh exists on any
  dispatching path — both `refreshApprovalBinding` calls inside
  `dispatchApprovalDecision` (:1591 missing-binding, :1659 post-denial)
  return without dispatching; every path reaching the `kubernaut_approve`
  call got there with a cached token and no refresh in the same invocation
  (adversarial review F1).
- R3: The success handlers' stamping is round-guarded:
  - Round UNCHANGED since dispatch (no fresh read landed in the window):
    current behavior — stamp every matching marker (the
    4962342051 RAR-scoped retained-marker contract, incl. cross-RAR drift,
    is untouched: a DIFFERENT RAR's read does not change this RAR's round).
  - Round CHANGED: stamp ONLY the captured dispatch-time marker id, and
    ONLY when it is no longer the newest matching marker (a later-turn
    re-arm minted a round-2 marker — round 1's marker keeps its own
    resolution). When the captured id IS still the newest matching marker
    (same-turn re-arm converged onto the shared marker), SKIP the stamp
    entirely — an older round's response never resolves the newer round's
    marker.
- R4: Map keys and lookups are EXACT-STRING only — the read's canonical
  `approvalData.name` at both freeze sites, the card's name at capture
  (they coincide: the card IS the read's payload). `matchesRarName` never
  touches the map: a bare/qualified spelling pair would fork one RAR into
  two round sequences and silently break the discriminator (adversarial
  review F4).
- R5: `handleDecline`'s local phase flip (`setCurrentPhase("failed")`) is
  round-guarded the same way: a stale round's decline must not fail the
  round-2 conversation. (The stamping sibling named in the issue: the flip
  is investigation-fenced but a same-name re-arm is the SAME investigation,
  so the existing fence does not cover it.)
- R6: `clearConversation` resets the per-RAR round map (a new conversation
  owes no rounds), alongside the existing approval ref resets.
- R7 (amended, ensemble round): the recovery-notice clear is round-guarded
  — a stale round's success must not clear a notice the fresh round's
  failed dispatch set (the notice ref is RAR-keyed, shared across
  same-name rounds). BOTH directions: it protects the new round's notice,
  and it sacrifices the old round's notice-clear when its own retry
  succeeds stale (symmetric to the pre-existing drift residual).
- R8 (fan-out, identity review): the ACCEPTANCE signal is round-guarded —
  `handleApprove`/`handleDecline` return the stamp helper's call-time
  `roundCurrent` instead of `true`, so a stale round's success returns
  `false` and releases the card instance's `submitted` latch. Without this,
  a same-token re-arm (the card's `name:reviewToken` key unchanged — the
  #2953-adjacent window) keeps the round-1 instance latched into round 2
  with no healing path. The decision still records server-side; `false`
  here releases the latch only (ApprovalCard is the sole consumer).
  Pinned by UT-CONSOLE-475-005.

## Sibling sweep (issue's coverage question)

The `approval_request_resolved` path in `useChat.ts` (~line 1722) stamps the
marker by parsed wire NAME only. It is SERVER-PUSHED: there is no local
dispatch, so no dispatch-round exists to carry — the round sequence cannot
discriminate it. It stays under the adjudicated wire-identity residual
(kubernaut#2953: the server provides no instance token). Recorded here as
evaluated, not fixed; no code change to `useChat.ts` in this slice.

## Acceptance cells

All in `packages/ui-core/src/components/ChatContainer.status-stream.test.tsx`,
harness per UT-CONSOLE-406-044/047 (mock `kubernaut_approve` resolution
deferred by a controlled promise so the re-arm lands inside the latency
window).

- UT-CONSOLE-475-001 (RED, the trace above, same-turn re-arm): round-1
  Approve response resolves after the re-arm's fresh Pending read → the
  round-2 card stays decidable; no resolution is stamped on the shared
  marker; a subsequent round-2 Approve dispatches with the `v2` token and
  its own response closes the card. SEQUENCING (review F2, mandatory — the
  in-flight guard disables both buttons while round 1's dispatch is held,
  pre-fix AND post-fix): re-arm read lands → resolve the round-1 deferred →
  await guard settlement (`pendingApprovalDecisionRars` released) → THEN
  assert Approve/Decline enabled. Control objectives: AC-12 (the approval
  journey stays completable), SOC2 CC6.1.
- UT-CONSOLE-475-002 (decline sibling + R5 phase-flip guard): same trace
  via Decline, same sequencing → round-2 card stays decidable AND the
  stale decline does not flip the phase to `failed`. Control objectives:
  AC-12 (the decline journey stays completable — the phase-flip guard is
  an AC-12 concern).
- UT-CONSOLE-475-003 (R3's changed-round marker split, later-turn re-arm):
  the re-arm's read converges onto a NEW turn's marker; the late round-1
  response stamps ONLY the round-1 marker (round-1 marker keeps its own
  resolution) and the round-2 card stays decidable, same sequencing.
  Control objectives: AC-12.
- F1/F2 non-regression (fresh-read precedence): the existing
  UT-CONSOLE-406-044/047/048 cells stay green — round-unchanged stamping,
  stamp-then-read ordering, and fresh-decided-read rendering are
  untouched in behavior. 047 was later edited ONLY for behavior-preserving
  reuse (the shared `pendingBindingRead` builder and the
  `sendFromComposer` driver, per OCR round-8/round-9 findings); no
  assertion changed.

## Probes

- P1 (RED receipt): UT-CONSOLE-475-001 observed failing pre-fix (Approve
  disabled after the late response) — quoted in the GREEN commit message.
- P2: round-unchanged control — UT-CONSOLE-406-047's round-1 click closes
  the card (stamp not over-guarded).
- P3: cross-RAR retained stamp (4962342051) — a decision succeeding while a
  DIFFERENT RAR's read landed mid-window still stamps its own marker
  (round map is per-RAR; existing retained-card cells cover, re-run green).

## Gates

vitest (`cd packages/ui-core && pnpm exec vitest run`), repo-root
`pnpm lint` (0 errors), `pnpm exec tsc -b` (zero new-error files vs the
16-file baseline), `saga-detector.py --diff <merge-base>..HEAD`, no e2e
changes → the console-foundation lane is not triggered. Coverage ≥90%
changed lines/branches. REFACTOR gate per R10 (Form A or Form B,
machine-verified). OCR loop under the R11+D1 trial-arm exit: TWO
CONSECUTIVE rounds with findings_new == 0.

## Residuals

- Same-turn re-arm skip-stamp (review F3): round 1's CONFIRMED SUCCESS never
  reaches the transcript — the shared marker gets no resolution for round 1,
  and if the operator never decides round 2 the marker shows nothing for
  the episode. Server-side is authoritative and the card is the live
  surface; accepted by design.
- Server-push marker + unchanged-round response (post-implementation review
  finding 1): a round-2 marker minted by useChat's SSE `approval_request`
  artifact BEFORE any round-2 read lands is stamped by a round-1 response
  (round unchanged — no read yet). The blocking symptom does not recur: the
  subsequent Pending read freezes the stamped resolution, the identity
  matches, and fresh-read precedence keeps the card decidable.
- A fresh same-RAR read landing between dispatch and response of a decision
  for the SAME server-side round is nearly unreachable (review F5): while a
  card is rendered the pickup watchdog is disarmed and the fetch latch
  (`approvalFetchedRef`) holds across the in-flight window — a mid-window
  same-RAR read is almost exclusively the re-arm itself. In that corner the
  stamp is skipped; the server-side record is correct and the re-issued
  token means the in-flight decision's binding is stale and normally errors
  out server-side first.
- The `useChat` `approval_request_resolved` name-only keying stays under
  kubernaut#2953 (see sibling sweep); it bites only the cross-round window —
  the local-dispatch and server-push stamps converge on the same decision
  value in the common case.
- Deferred-updater window (OCR round-5 HIGH, 2026-12-27): the stamp's
  `setMessages` updater is deferred to render; a fresh same-RAR read whose
  freeze lands in that window still governs the STAMP (the updater
  re-derives the round from the ref — read-only, StrictMode-idempotent).
  Supersession receipts: round-2's updater-purity hoist demand is
  SUPERSEDED for the stamp arm (admissible read-only ref access inside the
  updater; mutations remain forbidden); round-4's one-shared-derivation
  demand is SUPERSEDED (two derivations exist because the deferred window
  demands it). The FLIP (handleDecline's phase flip) keeps the call-time
  derivation — the freshest value available to its synchronous consumption.
  Residual directions: in the freeze-FIRST ordering the stale flip
  persists through round 2's whole decision window (the re-arm already
  re-entered AwaitingApproval — no further phase change until round 2
  resolves) and enters `persistSnapshot`; in the deferred-window ordering
  the read's own `setCurrentPhase("decision")` clobbers the flip in the
  same flush (fixture probe 2 — the user never sees "Failed"). UI-only
  either way: the watchdog keys on `statusPhase`, not `currentPhase`, so
  round 2 stays decidable.
- Distinct-marker deferred window (fixture pass 2026-12-27, pinned by
  UT-CONSOLE-475-101): when a later-turn re-arm's round-2 marker MINT is
  itself a deferred updater queued BEHIND the stamp's updater, the stamp's
  newest-check runs against the pre-mint transcript and takes the
  same-turn skip branch — round 1's OWN marker never receives its
  resolution. The earlier "covered by the same updater re-derivation (one
  code path)" claim was EMPIRICALLY FALSE. The skip branch is load-bearing
  for the same-turn case (unconditional stamping would re-fire the #475
  defect — plan-review verified), so this interleaving is an ACCEPTED
  RESIDUAL: round 1's transcript record is timing-dependent; the
  server-side record is authoritative. No wrong-state risk (round 2 stays
  decidable, no cross-round leak).
- Same-token re-arm + deferred window (fan-out, identity review): the
  acceptance guard (R8) uses the call-time derivation — a read freezing
  between the handler's resume and the updater's run leaves
  `roundCurrentAtCall` true while the stamp correctly skips, so the
  surviving same-token instance's latch stays held in that narrowed
  window. Sub-case of the #2953 same-token class; unreachable in cells
  (requires the freeze inside one scheduler tick).
- Round-map key fallback forking (fan-out, store + identity reviews): the
  map keys on the read payload's canonical name, whose DTO fallback is the
  per-call-site requested name — a server payload that omits
  `metadata.name`/`name` on one read and includes it on another forks one
  RAR into two round sequences and silently degrades to round-unchanged
  stamping. Same class as R4's bare/qualified pair; the exact-ref filter
  still applies (no wrong-marker stamp). Requires server payload-shape
  inconsistency across rounds for the same RAR.
- Cross-conversation round/id aliasing (fan-out, async review): the
  deferred updater is round-fenced, not generation-fenced — a stale
  response whose updater runs after `clearConversation` + a same-name
  re-entry + a completed read inside one render tick could alias the reset
  map's round number (`?? 0` on both sides also conflates "absent" with
  round 0). Theoretical (the generation fence at the dispatch discards the
  response before the handler in every reachable path); the deferred-updater
  re-derivation is belt-and-suspenders, not load-bearing.
- Notice-SET parity (ensemble, declined 2026-12-27 per the in-loop option
  selection): the recovery-notice SET and the error banners inside
  `dispatchApprovalDecision` are NOT round-guarded (the handlers' CLEAR
  is), so a stale round's error can overwrite a fresh round's notice. The
  direct fix was implemented and REVERTED: the denial paths' own
  `refreshApprovalBinding` bumps the round (it is a read), so a
  round-currency gate suppresses the LEGITIMATE denial banners
  (IT-CONSOLE-CHAT-2783-002 / UT-CONSOLE-406-059 fail — suite-verified).
  A correct fix must distinguish the dispatch's own refresh bump from a
  superseding round; deferred to a follow-up. Narrow: requires a failed
  dispatch in one round plus a failed dispatch in the next, same name,
  same investigation.
- Re-land sub-case (ensemble): a retry read that re-lands on the EXISTING
  marker (no new marker minted) bumps the round and freezes the
  PRE-decision resolution — a confirmed success arriving after it takes
  the skip branch with no later read to self-heal. The operator sees a
  decidable card for an already-decided round; the next dispatch's
  server-side binding check rejects the stale binding. Accepted residual
  (the re-issued token path); same class as the documented same-round
  residual.
- Cell 004's microtask drain count (OCR round-8, owner-approved 2026-12-27
  — "approve the residual in a document so that it's part of the corpus of
  data"): the count stays hard-coded with the hop-map comment. Basis: the
  finding's count-independence arm is unimplementable inside a single act
  block (React does not render mid-act — no DOM observable of the stamp;
  DOM-probe receipt), and the fail-fast arm's debug probe would mint
  production surface for a test concern; the sentinel variant relocates the
  same count while adding a registration-order fragility and a silent
  chain-deepening degradation. ACCEPTED RESIDUAL: a future handler-chain
  change (adding an await) can silently hollow cell 004's premise while
  the cell stays green. Mitigations: the hop-map comment names the exact
  chain; the production fix is order-robust (updater re-derivation at
  render) so the cell is a regression probe, not the fix's correctness
  proof; the RED receipt at 30562888 pins what the cell discriminated when
  written.
- Held-read harness fault branch (ensemble, cluster 7): when a second read
  arrives while one is held, the mock records the fault AND still returns a
  fabricated valid Pending read — accepted because every accessor rethrows
  the fault, so the test fails loudly at its next harness touch before any
  assertion can observe the corrupted flow.
