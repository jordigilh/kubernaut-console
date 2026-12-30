# #487 — Origin-Keyed Notice Round Guard (DD / plan of record)

Closes jordigilh/kubernaut-console#487. Retires the #475 DD's notice-SET
parity residual row (docs/tests/475/IMPLEMENTATION_PLAN.md) by in-place
amendment. Bounded spec; nothing else lives here. Ratification record
goes on the issue.

## Defect

The two recovery-notice SET sites inside `dispatchApprovalDecision`
(missing-binding, binding-denial) run with no round guard, while the
handlers' CLEAR is round-guarded (the #475 `roundCurrent` gate). Both SET
sites are preceded, in the same invocation, by `refreshApprovalBinding` —
a read that BUMPS the per-RAR approval-round map. Two consequences:

1. The direct round guard (`current === dispatchedRound`) is WRONG for
   these paths: the dispatch's own refresh bump makes the dispatch's own
   legitimate denial banner read as stale (suite-verified during #475:
   IT-CONSOLE-CHAT-2783-002 and UT-CONSOLE-406-059 fail at the guarded
   build; reverted in-loop).
2. Unguarded, a prior round's dispatch can SET its recovery notice while
   a superseding round is already live: the re-arm's status-path read
   lands inside the dispatch's refresh window, the refresh loses
   latest-read ownership (the shared read-sequence check) and returns
   without bumping, and the SET then runs with the fresh round's card
   rendered — a stale round's error claims the recovery-notice slot and
   instructs a re-read against a fresh, decidable card.

## Reachability trace (what the RED cell keys to)

1. Round N: the status-path read lands (card, token vN); the operator
   clicks Approve — `dispatchedRound` N is captured, the
   `kubernaut_approve` call is held (the #475-proven latency window).
2. The re-arm (a concurrent-actor premise: the backend re-issues the
   same-named RAR while the decision is in flight): the RR leaves and
   re-enters `AwaitingApproval` with the same name; the status-path
   fetch starts — a LATER read on the shared latest-read sequence — and
   LANDS during the approve's flight (the round bumps to N+1; a fresh
   card with a new token renders and remounts).
3. The approve resolves with a reviewed-content denial; the branch
   deletes the stale binding and its `refreshApprovalBinding` read
   starts — and fails without bumping (transport failure, stale result,
   or caller fence — the earlier-started status read cannot bump again,
   and no later read exists).
4. Today: the SET runs — the recovery-notice latch and the "could not
   be re-read" banner display against the fresh round's live card.
   Post-fix: the SET is suppressed (the map reads N+1 against the
   dispatch-time baseline N); the fresh round keeps its surface.

## Requirements

- R1: `refreshApprovalBinding`, `freezeReadObservedResolution`, and every
  consumer of their returns are UNCHANGED. In particular the binding
  strip's condition (`refreshed !== true`) keeps its landed-no-strip
  semantics untouched — a landed refresh preserves the token it just
  wrote, and the strip still fires when the refresh did not land.
- R2: Each notice SET site derives its round baseline from the bump's
  ORIGIN:
  - Binding-denial site: the not-landed baseline is the DISPATCH-TIME
    round (the existing `dispatchedRound` captured before the wire
    call) — a branch-entry capture would absorb a superseding bump that
    landed during the approve's own flight, re-opening the exact defect
    class the guard closes (round-2 review finding). When the refresh
    landed, the baseline is the map value sampled at the continuation —
    provably the refresh's own bump: the refresh's tail from its bump
    through `return true` is one synchronous block, the caller's
    resumption is queued during that block, and the ownership check
    guarantees no later-started read's landing is pending; nothing can
    queue between the refresh's return and the caller's resumption. The
    site comment pins this queue-order argument and both re-opening
    vectors (an await inserted in the caller's stretch, or the refresh's
    tail becoming async between its bump and return).
  - Missing-binding site: the branch entry is synchronous from the
    click (no wire call precedes its refresh), so the pre-refresh
    capture IS the dispatch-time value; the landed case is identical to
    the denial site.
  - Denied arm: a superseded denied refresh returns `false` (the
    ownership check precedes the error branch), so `"denied"` implies no
    read started after the refresh — but the DISPATCH-TIME baseline can
    still suppress a denied banner when a re-arm landed during the
    approve's flight. That suppression is correct and acceptable: the
    refresh's access-revoked notice (its card-clearing write) is the
    compensating surface, and the banner must not instruct a re-read
    the server just refused.
- R3: The SET (the `approvalNoticeRarRef` latch AND the banner) proceeds
  only while the map still reads the baseline. Nothing else in the
  branches changes: the drift fences, the conditional binding strip
  (untouched per R1), and the `false` returns all keep their behavior.
- R4: The handlers' round-guarded CLEAR is untouched. The stale-round
  clear is already prevented: a round only advances by a read landing,
  and a read landing during a successful dispatch's flight always breaks
  `roundCurrent`; same-RAR dispatches are serialized by the in-flight
  guard, so the notice's writer ordering stays round-monotonic.
- R5: The generic error banner (`setError(res.error.message)`) is
  evaluated and NOT round-guarded: it reports an UNKNOWN-outcome failure
  (the decision may have recorded server-side) with no compensating
  surface guarantee, and no self-bump ambiguity exists on that path (no
  refresh runs on any dispatching path before the wire call). Recorded
  in Residuals.
- R6: `clearConversation` and the status-path fetch are unchanged.

## Sibling sweep

- Handlers' notice CLEAR: already round-guarded; the discriminator cells
  join the non-regression roster.
- The `approval_request_resolved` server-push path (useChat): no local
  dispatch exists to carry a round; stays under the adjudicated
  wire-identity residual (kubernaut#2953). Unchanged.
- The access-revoked notice and the fetch-error notice
  (`lastRarFetchErrorRef`) are separate surfaces with their own clears;
  untouched.
- `approvalNoticeRarRef` has exactly the two SET sites and the one
  guarded clear; no other setter exists (reviewer-verified).

## Acceptance cells

All in `packages/ui-core/src/components/ChatContainer.status-stream.test.tsx`.
The interleaving needs per-call controlled read deferreds (the existing
hold-one-at-a-time controller faults on the second concurrent read the
trace requires), shaped on the discriminator harness; the approve mock
returns a definitive reviewed-content denial.

- UT-CONSOLE-487-001 (RED, binding-denial site, superseded refresh): the
  trace above — after the stale settlement the banner and the notice
  latch are ABSENT and the fresh round's card stays decidable. The
  journey then completes in THREE decisions: the re-decision on the
  fresh card takes the missing-binding path (the branch's binding delete
  and the strip removed the fresh token), its own refresh lands and its
  "was re-read" banner proceeds on the held baseline; the third decision
  dispatches with the re-read token and closes the card. Control
  objectives: AC-12, SOC2 CC6.1.
- UT-CONSOLE-487-002 (RED, missing-binding site): the sibling
  interleaving with no cached token — the re-arm read starts after the
  branch's refresh (higher read sequence) and lands first, so the
  refresh loses ownership and returns without bumping; the stale "could
  not be read" banner is absent; the fresh round's card stays decidable.
- Non-regression roster: IT-CONSOLE-CHAT-2783-002 and UT-CONSOLE-406-059
  (the self-bump is absorbed; the legitimate denial banners proceed),
  IT-CONSOLE-CHAT-254-001 (refresh-failure banner proceeds on the
  dispatch-time baseline), UT-CONSOLE-475-001/002 (the CLEAR guard is
  untouched), IT-CONSOLE-CHAT-2783-001,
  IT-CONSOLE-APPROVAL-DECISION-011 and UT-CONSOLE-APPROVAL-DECISION-013
  (the remaining binding-denial-site cells; 011 pins the "could not be
  re-read" banner at the exact SET arm this guard modifies),
  IT-CONSOLE-APPROVAL-DECISION-012 and the always-tokenless owner-fence
  cell (the missing-binding-site banner cells).
- UT-CONSOLE-406-068 extension (round-2 finding): the denied-arm cell
  gains the denied-banner assertion (it currently asserts only the
  access note) so the denied arm's proceed behavior is pinned — no
  existing cell asserts that banner.

## Probes

- P1 (RED receipt): UT-CONSOLE-487-001 observed failing pre-fix (the
  banner shows against the fresh round's card) — quoted in the GREEN
  commit message.
- P2: IT-CONSOLE-CHAT-2783-002's banner still renders (landed baseline
  proceeds).
- P3: UT-CONSOLE-406-059's banner still renders.

## Gates

vitest (`cd packages/ui-core && pnpm exec vitest run`), repo-root
`pnpm lint` (0 errors), `pnpm exec tsc -b` (zero new-error files vs the
main baseline), `saga-detector.py --diff origin/main..HEAD` with the
exit code captured (never a grep count), coverage ≥90% changed
lines/branches, REFACTOR gate per the standing machine-verified form
(Form A or Form B). OCR loop per the standing exit (two consecutive
recorded rounds with findings_new == 0). No e2e changes → the
console-foundation lane is not triggered.

## Residuals

- Decline-consequence census (the suppressed SET is a declined value):
  the consumers are the banner render and the notice-latch's clear gate.
  Both abstain — no banner renders, no latch is taken, and the fresh
  round's own dispatch failure sets its own notice. Suppression
  coincides with a fresh rendered card by construction (the bump and the
  card write are the same synchronous read-landing block); a superseding
  read that ERRORS never bumps, so its banner is never suppressed — the
  operator keeps feedback in every suppression-free path.
- The guard's landed arm cannot fire a suppression in any reachable
  ordering (the refresh's synchronous tail plus the queue-order argument
  close the window; reviewer-proven vacuity): it stays as
  defense-in-depth and pins the invariant with a site comment naming
  both re-opening vectors. A future refactor inserting an await in the
  caller's stretch — or making the refresh's tail async between its
  bump and return — re-opens the window.
- Denied-arm suppression under the dispatch-time baseline (a re-arm
  landing during the approve's flight): acceptable by design — the
  refresh's access-revoked notice is the compensating surface (R2).
- Stale-banner linger (pre-existing, bounded): a re-arm read landing
  AFTER the SET leaves the prior round's banner rendered against the
  fresh card; nothing clears a banner on a read landing, only a same-RAR
  success does. The banner's instruction (decide on the current card)
  stays valid; unfixable by this slice without a new clear surface.
- R5's unguarded generic banner: a prior round's raw error can still
  render; unknown-outcome visibility outweighs round purity.
- Option-selection receipt (ADD path, owner-gated): the added surface is
  the baseline capture plus one comparison per SET site (the guard).
  DECLINE cannot serve (the issue mandates the parity fix; the residual
  is owner-adjudicated). REUSE carries the entire mechanism — the
  per-RAR round map and the refresh's existing return semantics; the
  sampled-map baseline is provably the refresh's own bump (R2), so no
  origin-reporting seam is minted. The ADD is the guard itself, demanded
  by the issue's acceptance shape.
