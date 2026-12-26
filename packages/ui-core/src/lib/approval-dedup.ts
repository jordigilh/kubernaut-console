import type { ChatMessage } from "../hooks/useChat";

/**
 * Finds the message that should hold the approval marker for a given RAR,
 * so the caller can update it in place instead of appending a new one.
 *
 * ChatContainer has two independent paths that can each populate the
 * approval marker for the same RAR: the chat SSE artifact stream (`useChat.ts`,
 * "approval_request" event, applied via an in-place update to the current
 * turn's agent message) and a separate status-polling effect that fetches
 * the RAR via `kubernaut_get_approval_request` after an async round trip and
 * appends a *new* message on completion. Live audit-trace evidence for
 * console#115 showed both paths compute the identical bare RAR name on this
 * backend (kubernaut#1959 made `approval_request_name` bare-only), which
 * ruled out a name-format mismatch as the cause -- the actual defect is a
 * timing race: the polling path's fetch can resolve, and its check run,
 * *before* the SSE artifact stream's event has landed on the turn's message
 * at all, so a same-key comparison still finds nothing to dedupe against
 * and a second message gets appended.
 *
 * The fix is structural, not just a better comparison key: both paths must
 * converge on the *same message object* keyed by `rrId` (set on the turn's
 * agent message from the very first `rr_update` SSE event, long before any
 * approval decision), so whichever path resolves first, the other updates
 * that same message in place instead of appending a second one -- and if a
 * message with the marker already populated exists there, the caller
 * skips entirely (idempotent, no-op).
 *
 * `rarName` remains a fallback lookup for messages that never had `rrId`
 * attached to them (predates rrId being set, or came from a source that
 * doesn't set it). #406: the convergence key is the approval reference
 * MARKER (`approvalRef.ref` — the live-rar candidate is the RAR name);
 * the transcript never carries the approval card itself.
 *
 * Returns the index of the message to update in place, or -1 if a brand
 * new message should be appended (no existing message ties back to this
 * decision by either key).
 */
export function findApprovalMessageIndex(
  messages: ChatMessage[],
  rrId: string | undefined,
  rarName: string,
): number {
  if (rrId) {
    const byRrId = messages.findLastIndex((m) => m.role === "agent" && m.rrId === rrId);
    if (byRrId !== -1) return byRrId;
  }
  // findLastIndex (newest) matches the rrId path: a re-armed RAR converges onto the current turn's marker.
  return messages.findLastIndex((m) => m.approvalRef?.ref === rarName);
}

/**
 * #295 → #406: the watchdog-disarm predicate — an approval MARKER already
 * rendered for this RR (either path: the SSE approval_request artifact or
 * the status-replay fetch). An rrId-less marker also counts (the SSE merge
 * target only lacks rrId when no rr_update/artifact event hit it) but ONLY
 * when it belongs to the CURRENT turn (at/after the last user message), so
 * a stale rrId-less marker from a prior live turn — or a RESTORED marker
 * from a previous browser session (restored rrIds are presentation-only,
 * never `effectiveRrId`; a restored marker also always precedes the first
 * send that establishes a live RR) — cannot false-disarm a live RR's
 * watchdog. Extracted from ChatContainer's `hasRenderedApproval` memo so
 * the restore corner is unit-pinnable.
 */
export function hasRenderedApprovalMarker(
  messages: readonly ChatMessage[],
  effectiveRrId: string | undefined,
): boolean {
  if (effectiveRrId === undefined) return false;
  let lastUserIdx = -1;
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i].role === "user") { lastUserIdx = i; break; }
  }
  return messages.some((m, i) =>
    m.role === "agent" && m.approvalRef !== undefined &&
    (m.rrId === effectiveRrId || (m.rrId === undefined && i >= lastUserIdx)),
  );
}
