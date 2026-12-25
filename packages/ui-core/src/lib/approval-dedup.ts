import type { ChatMessage, ApprovalResolution } from "../hooks/useChat";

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
 * the transcript never carries the approval card itself. Both branches
 * converge on the MOST RECENT matching message — a mixed direction could
 * converge a later fetch onto an older message while the artifact path
 * updates the newer one.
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
  // Name-fallback scope: within applyApprovalMarkerWrite this arm runs only
  // after arm 1's idempotent skip, so no marker for THIS RAR exists yet —
  // the fallback exists for the exported helper's standalone contract
  // (pre-#406 callers) and matches the module's most-recent direction.
  // Agent-only, matching the rrId arm above: markers are only ever stamped
  // on agent messages, and a convergence target must never name a user
  // message even if a tampered snapshot put a marker on one.
  return messages.findLastIndex((m) => m.role === "agent" && m.approvalRef?.ref === rarName);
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
 * watchdog. Corollary: a restored marker cannot keep a LIVE card's
 * watchdog armed either — a rarName match implies the same RR live again
 * (a genuinely new decision arrives under a NEW RAR name, server-side), so
 * its rrId IS the effective one and arm 1 matches; the plan §6 600s per-RR
 * bound covers any residual. Extracted from ChatContainer's
 * `hasRenderedApproval` memo so the restore corner is unit-pinnable.
 */
export function hasRenderedApprovalMarker(
  messages: readonly ChatMessage[],
  effectiveRrId: string | undefined,
  rarName?: string,
): boolean {
  if (effectiveRrId === undefined) return false;
  let lastUserIdx = -1;
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i].role === "user") { lastUserIdx = i; break; }
  }
  // An rrId-less marker can only count as CURRENT-TURN when a
  // turn exists — with NO user message at all, `i >= lastUserIdx` would
  // degenerate to `i >= -1` (true for every index) and disarm the
  // watchdog off a marker that provably predates every turn on record.
  // A live RR implies a send implies a user message, so requiring one
  // here never blocks the legitimate disarm (pinned by UT-030b).
  // `rarName`, when given, scopes the predicate to ONE RAR's marker (the
  // watchdog's side-card disarm: the card's own RAR, never a sibling's).
  // Cross-family refs never match here by construction: a
  // session-approval-ref marker's ref is an RR id, never a RAR name, and
  // the side card is always live-rar sourced.
  return messages.some((m, i) =>
    m.role === "agent" && m.approvalRef !== undefined &&
    (rarName === undefined || m.approvalRef.ref === rarName) &&
    (m.rrId === effectiveRrId || (m.rrId === undefined && lastUserIdx !== -1 && i >= lastUserIdx)),
  );
}

/**
 * #406: the transcript-side
 * approval MARKER write — ONE skip/converge/guard/append ladder shared by
 * BOTH producers (useChat's live `approval_request` artifact and
 * ChatContainer's status-path fetch), so no producer can drift. Never
 * mutates its input and returns the same reference on no-op; the append
 * arm stamps `timestamp: Date.now()`, so two calls are not byte-identical.
 *
 * Arms, in order:
 * 1. IDEMPOTENT — a marker for this RAR anywhere (either path already
 *    converged it) is a no-op (console#115 either-order race).
 * 2. RESOLUTION-FIRST convergence — when the resolution arrived before
 *    any marker, the marker lands on the message already carrying this
 *    RAR's resolution, keeping the pair on one message. If that message
 *    already hosts a DIFFERENT RAR's marker, the guard falls through to
 *    arms 3–5 and this RAR's marker appends as its own message — the
 *    pair splits by necessity (one message hosts one marker); pinned by
 *    UT-CONSOLE-406-078.
 * 3. RR-CONVERGE (status-path producers) — findApprovalMessageIndex by
 *    the live RR identity stamps the rr-bound turn message (which by
 *    construction already carries the RR id — a message missing rrId can
 *    only match here through the rarName fallback, which arm 1 already
 *    consumed), never clobbering a different RAR's marker.
 * 4. ACTIVE-MESSAGE stamp (live-artifact producers) — the turn's own
 *    agent message, same no-clobber guard.
 * 5. Append a dedicated marker message carrying the live RR identity
 *    (watchdog/disarm and resolution pairing key on it).
 */
export interface ApprovalMarkerWriteOptions {
  rarName: string;
  /** The live artifact producer's turn message (arm 4). */
  agentMsgId?: string;
  /** The status-path producer's live RR identity — drives arm 3 (converge). */
  convergeRrId?: string;
  /** Rides the appended marker message (arm 5) for both producers. */
  appendRrId?: string;
}
export function applyApprovalMarkerWrite(
  messages: ChatMessage[],
  options: ApprovalMarkerWriteOptions,
): ChatMessage[] {
  const { rarName, agentMsgId, convergeRrId, appendRrId } = options;
  const marker: { ref: string; source: "live-rar" } = { ref: rarName, source: "live-rar" };
  // Arm 1 — idempotent (same reference: setMessages bails out of re-render).
  // Conversation-scoped by design (D10): restored and live content coexist
  // in ONE conversation's transcript, and a marker whose candidate ref
  // matches this RAR — live or restored, ANY source — is a duplicate
  // PRESENTATION, never new information. The match is deliberately
  // source-blind (and role-blind — suppression must fail safe): the marker
  // is a candidate key only (approval-ref.ts), so a restored marker proves
  // nothing about the approval FACT — it proves only that this ref was
  // already projected into the transcript, and re-projecting it would
  // render a second marker. Verification of the candidate (the
  // authoritative read) gates the side card, not this arm. (Precision: a
  // session-approval-ref marker's ref is the RR identity, never a RAR
  // name, so only live-originated refs can ever equal `rarName` here —
  // "any source" bounds the SOURCE dimension, not the ref dimension.)
  if (messages.some((m) => m.approvalRef?.ref === rarName)) return messages;
  // One shared stamp for arms 2–4 (clone-spread-assign): the producers'
  // convergence arms must not drift apart in a future edit.
  const stampMarker = (idx: number): ChatMessage[] => {
    const updated = [...messages];
    updated[idx] = { ...updated[idx], approvalRef: marker };
    return updated;
  };
  // Arm 2 — resolution-first convergence (most recent match, mirroring
  // findApprovalMessageIndex's direction). Agent-only, like every
  // convergence target: resolutions only ever land on agent messages.
  const resIdx = messages.findLastIndex((m) => m.role === "agent" && m.approvalResolution?.name === rarName);
  if (resIdx !== -1 && !messages[resIdx].approvalRef) {
    return stampMarker(resIdx);
  }
  // Arm 3 — RR-converge (status-path producers). The matched message
  // carries the RR id by construction (findApprovalMessageIndex matched
  // on it), so no adoption write is needed here.
  if (convergeRrId !== undefined) {
    const idx = findApprovalMessageIndex(messages, convergeRrId, rarName);
    if (idx !== -1 && !messages[idx].approvalRef) {
      return stampMarker(idx);
    }
  }
  // Arm 4 — active-message stamp (live-artifact producers; direction
  // parity with the module's most-recent-match convention). Agent-only,
  // like every stamp arm: the producer names its own turn's agent message,
  // and the guard keeps a convergence target off a user message even if a
  // tampered snapshot reused the id.
  if (agentMsgId !== undefined) {
    const activeIdx = messages.findLastIndex((m) => m.role === "agent" && m.id === agentMsgId);
    if (activeIdx !== -1 && !messages[activeIdx].approvalRef) {
      return stampMarker(activeIdx);
    }
  }
  // Arm 5 — append.
  return [...messages, {
    id: `approval-${rarName}`,
    role: "agent" as const,
    text: "",
    timestamp: Date.now(),
    rrId: appendRrId,
    approvalRef: marker,
  }];
}

/**
 * #406: the transcript-side
 * RESOLUTION write (the live `approval_request_resolved` artifact) — ONE
 * host-guard/append ladder. IDEMPOTENT by RAR name: a re-delivered
 * resolution (whether it previously landed on its marker message or the
 * unpairable append arm) is a same-reference no-op. The name key is the
 * FULL identity of the decision: server-side, a RAR's decision is
 * terminal (kubernaut_approve refuses an already-decided RAR; a genuinely
 * new decision arrives under a NEW RAR name), so a re-delivery carrying a
 * different `decision` value for the SAME name is a replay of a stale
 * artifact, not new information — it is suppressed exactly like a
 * same-value re-delivery, keeping the transcript on the terminal decision
 * (pinned by UT-CONSOLE-406-077). A message can HOST a fresh resolution
 * only when it carries no resolution and no OTHER RAR's marker; an
 * unpairable resolution appends a dedicated message (AgentBubble's
 * independent orphan-resolution render surfaces it).
 */
export function applyApprovalResolutionWrite(
  messages: ChatMessage[],
  agentMsgId: string,
  resolution: ApprovalResolution,
): ChatMessage[] {
  // Idempotent by name — covers re-delivery onto the marker message, the
  // active-message fallback, AND the append arm (a second unpairable
  // delivery must not append a duplicate resolution message). Deliberately
  // NOT keyed on the decision payload: see the docblock — the name IS the
  // decision's identity (terminal server-side), and a differing-decision
  // re-delivery is a stale replay, not an update.
  if (messages.some((m) => m.approvalResolution?.name === resolution.name)) return messages;
  const canHost = (m: ChatMessage): boolean =>
    m.approvalResolution === undefined && (m.approvalRef === undefined || m.approvalRef.ref === resolution.name);
  const appendResolution = (): ChatMessage[] => [...messages, {
    id: `approval-resolution-${resolution.name}`,
    role: "agent" as const,
    text: "",
    timestamp: Date.now(),
    approvalResolution: resolution,
  }];
  // One stamp helper for both host arms (no branch-local duplication).
  const stampResolution = (idx: number): ChatMessage[] => {
    const updated = [...messages];
    updated[idx] = { ...updated[idx], approvalResolution: resolution };
    return updated;
  };
  // Prefer the marker message (most recent match — module direction
  // parity); fall back to the active agent message only when no marker
  // exists. Agent-only convergence target, like every stamp arm.
  // Cross-family refs never match by construction: a resolution name is a
  // RAR name, and a session-approval-ref marker's ref is an RR id — only a
  // live-rar marker can pair here (the #402 seam keys on RR ids).
  const markerIdx = messages.findLastIndex((m) => m.role === "agent" && m.approvalRef?.ref === resolution.name);
  if (markerIdx !== -1) {
    if (canHost(messages[markerIdx])) return stampResolution(markerIdx);
    return appendResolution();
  }
  // Direction parity: the active message is unique by id, but the
  // lookup direction matches the module's most-recent-match convention.
  // Agent-only, like every stamp arm above.
  const activeIdx = messages.findLastIndex((m) => m.role === "agent" && m.id === agentMsgId);
  if (activeIdx !== -1 && canHost(messages[activeIdx])) {
    return stampResolution(activeIdx);
  }
  return appendResolution();
}
