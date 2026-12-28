# #418 — ChatContainer composer-path dedup (blocked-state surfacing, reset block, .catch parity)

DD / plan of record for [jordigilh/kubernaut-console#418](https://github.com/jordigilh/kubernaut-console/issues/418)
(parent #397, PR #407 OCR round-4 tail; sibling #415). Preflighted against
`origin/main` b34567bd — the issue's line numbers are stale; all locations below
are current-main.

## Preflight facts (verified against b34567bd)

- **F3 (reset-block dedup) is already DONE on main.** `dispatchWithDraftRestore`
  (ChatContainer.tsx:956-971) is the single shared submit/reset tail for the
  follow-up and A2A branches ("Grounded round-11 (O3)"); both branches route
  through it with parameterized log/user messages (ChatContainer.tsx:1007, 1026).
  No work. Recorded as a satisfied requirement, not re-implemented.
- **F4 (.catch shape parity) is partially done** — the reset and message shapes
  are shared, but the catch's error surfacing is not single-source (see R1).
- **F1 (Medium, catch-overwrite) is LIVE**: the dispatch tail's `.catch`
  (ChatContainer.tsx:962-966) unconditionally `setError(userMessage)`, so a
  `streamA2A` rejection (useChat.ts:2067, reachable when `onEvent`/`onError`
  handlers throw) overwrites the specific error `onError` already surfaced
  (useChat.ts:2079) with the generic message.
- **F2 (blocked-state duplicate surfacing) is LIVE**: `followupBlocked` renders
  twice — the composer-level alert (ChatContainer.tsx:2815-2818, `role=alert`,
  WCAG 4.1.3-bound to the composer) AND the submit-time `setError`
  (ChatContainer.tsx:985-987) minting a second `kn-error` carrying the same
  `followupBlockedMessage(reason)` literal.

## Requirements

**R1 — dispatch catch is fallback-only (F1 + F4, "single-source error surfacing").**
`useChat.sendMessage`'s A2A branch owns its stream-failure surfacing exactly as
the follow-up branch already does (callFollowupQuery, useChat.ts:1212-1227):
wrap `await streamA2A(...)` in a fence-first catch. A local
`streamErrorSurfaced` flag is set by the `onError` and `onStreamInterrupted`
callbacks. On rejection:

1. fences first (aborted / retired lifecycle / retired conversation) → `return true`;
2. `streamErrorSurfaced` → `console.error` the rejection, `return true` — the
   specific error and settled streaming state stand; nothing overwrites them;
3. otherwise (an unexpected throw with nothing surfaced) → `setError(friendlyError(...))`,
   settle streaming (`updateAgent({isStreaming:false})`,
   `setIsStreamingTracked(false)`, `setConnectionStatus("idle")`), `return true`.

Consequence: `sendMessage` no longer rejects for post-dispatch wire failures,
so `dispatchWithDraftRestore`'s `.catch` fires only for pre-publication throws
where no specific error exists — the generic message is by construction the
fallback only when nothing more specific surfaced. Draft-restore parity: a
failed dispatched send keeps parity with the follow-up branch (the published
user bubble is the record; the draft is not re-restored over it).

**R2 — `followupBlocked` has ONE renderer (F2).**
The composer-level alert is the single surface for the blocked reason (it is
the affordance-gate's own explanation, `role=alert`, already announced on
latch). Remove the submit-time `setError(followupBlockedMessage(...))` at
ChatContainer.tsx:985-987 — a blocked composer is disabled and the alert is
always rendered while blocked, so the second `kn-error` is a duplicate mint.
The per-exchange transcript note (`Follow-up query failed: <reason>`,
useChat.ts:1278) stays BY DESIGN: it is the failed exchange's audit record
(owned by the outcome path), a different surface with a different lifetime
from the live composer gate.

**R3 — no new code for F3/F4 beyond R1/R2.** The shared reset tail and the
parameterized branch messages already on main satisfy the issue's Work items;
R1 completes the last unshared piece (failure surfacing).

## Acceptance cells

All follow the file's existing `UT-CONSOLE-` / `IT-CONSOLE-` prefix convention.

1. **IT cell (RED pre-fix, F1):** A2A send whose stream rejects AFTER `onError`
   surfaced a specific message → the specific message remains on screen, the
   generic "The message failed to send; try again." never appears, and
   streaming state settles. RED today: the generic message overwrites.
2. **IT cell (F1 arm 2):** A2A send rejects with NOTHING surfaced (pre-stream
   throw) → `friendlyError` message surfaces, streaming settles, the container
   fallback still restores the draft when the send never published.
3. **UT cell (RED pre-fix, F2):** armed terminal pane receives a blocking
   session-class rejection (`followup_unavailable`) → the unavailable message
   renders EXACTLY once (the composer alert); the transcript keeps its
   per-exchange record; an Enter-submit while blocked mints no second
   `kn-error`. RED today: `setError` renders a second copy.
4. **Regression pin:** the double-submit rate-limit draft-restore cell
   (ChatContainer.integration.test.tsx ~776) passes unchanged.
5. **Regression pin:** follow-up refusal/refusal-adjacent cells
   (ChatContainer.followup.test.tsx) pass unchanged.

## Probes

- P1: reject-from-`onEvent` probe — `mockStreamA2A` implementation that calls
  `onError` then throws; asserts invariant of cell 1.
- P2: blocking-rejection transcript probe — real McpClient over the followup
  fetch stub returning the typed `followup_unavailable` error; asserts the
  single-renderer invariant of cell 3.
- P3: `tsc -b` and eslint baseline delta before/after — no new-error files.

## Gates

vitest suite green; eslint 0 errors; `tsc -b` zero new-error files vs main
baseline; changed-line/branch coverage ≥90% on the diff; control objectives
AC-6 (typed refusal honesty — the blocked reason stays honest and singular),
WCAG 4.1.3 (the alert remains the status-message binding for the composer),
SOC2 CC6.1 (failure surfacing is diagnosable: log-then-surface order kept).

## Amendment A1 — pre-implementation adversarial review findings (folded in)

1. **Flag coverage widened (MED).** `streamErrorSurfaced` is set not only in
   `onError`/`onStreamInterrupted` but ALSO at the three mid-stream
   `setError` sites inside `handleEvent`/`handleStatusEvent`
   (useChat.ts:1393 malformed investigation summary, :1687 malformed approval
   request, :1731 malformed approval resolution) — otherwise a later-frame
   rejection reintroduces the F1 overwrite through those doors.
2. **Follow-up branch gets the same fence-first catch (MED).** The branch's
   `try/finally` (useChat.ts:1195-1341) has NO catch: throws from
   `parseFollowupReuseRejection`, `adoptSession`, `parseFollowupQueryResult`,
   a throwing `onOutcome`, or the `updateAgent` updater reject post-publication
   into the container's generic fallback. Add a catch mirroring
   `callFollowupQuery`'s: fences → `return true`; else log +
   `FOLLOWUP_DISPATCH_FAILED_MESSAGE` + settle the placeholder; the `finally`'s
   ownership logic keeps settling tracked/idle state.
3. **Container catch is bugs-only; no draft restore over a published bubble
   (MED).** Every pre-publication bail RETURNS false (it never throws), so
   after R1+A1.2 every rejection still reaching
   `dispatchWithDraftRestore`'s `.catch` is post-publication.
   `setInput(text)` is DROPPED from that catch (restoring the draft over the
   already-published user bubble is wrong); the catch keeps `console.error` +
   `setError(userMessage)` as the diagnosability fallback for
   nothing-specific-surfaced throws (e.g. `buildStreamRequest`).
4. **connectionStatus clobber guard (LOW).** Arm 3 (`setError(friendlyError)`)
   sets `idle` only when the stream had not already reported
   `onConnectionLost`/`onReconnecting` (a local degraded flag) — a degraded
   status indicator must survive the settle.
5. **R2's silent Enter-while-blocked no-op accepted (LOW).** The alert renders
   under the identical condition (`followupArmed && followupBlocked`) that
   gated the removed branch, so no information is lost — only the duplicate
   announcement. Recorded as accepted design.
6. **F3 completion.** `setInvestigationCancelled(false)` + the
   `restoredReadOnly` unfence block are still duplicated across the two
   `submitInput` branches (ChatContainer.tsx:993-1002 / 1015-1022); fold them
   into `dispatchWithDraftRestore` so the shared reset is whole, per the
   issue's Work item 1.
7. **Shared literal.** `"The follow-up query failed unexpectedly; ask again
   in a moment."` currently exists at useChat.ts:1225 and
   ChatContainer.tsx:1011; hoist ONE exported const and use it at all four
   sites (wire catch, new tail catch, container fallback, container branch
   message).

Cell 2's premise is corrected accordingly: an A2A rejection with nothing
surfaced pins `friendlyError` text + settled streaming + NO draft re-restore
over the published bubble (there is no pre-publication throw to pin).

## Residuals / out of scope

- The issue's original line numbers and its finding 3 (reset dedup) are stale
  against main; recorded here rather than re-litigated.
- No change to the A2A/followup user-visible messages for the non-blocking
  paths; existing tests' expectations must not change (issue acceptance).
- A malformed-payload `setError` (flag site) followed by a stream that dies
  WITHOUT `onComplete`/`onError` can leave the streaming indicator up —
  pre-existing behavior on main, unchanged by this fix, out of scope.
