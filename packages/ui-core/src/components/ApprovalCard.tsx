import { useState, useEffect, useRef } from "react";
import type { ApprovalRequest, ApprovalResolution } from "../hooks/useChat";
import {
  formatConfidenceLevel,
  formatConfidenceScore,
  type ApprovalConfidenceBreakdown,
} from "../lib/approval-review";

/**
 * Follow-up to CodeRabbit 4973276697 (approval sibling): the acceptance
 * signal the OWNER's decision handlers return. `false` = the card must
 * release its local `submitted` latch so the operator can decide again —
 * a refusal (missing/stale reviewed-content binding, definitive
 * pre-execution rejection; nothing was dispatched or recorded) OR a
 * STALE-ROUND success (the decision recorded server-side, but a
 * fresh same-RAR read started a new round — a held latch would block the
 * re-armed round). `true` = recorded for the CURRENT round.
 * `undefined` = no signal / unknown outcome: in-flight guard, stale-fence
 * discard, or a transport failure where the approve MAY have recorded
 * server-side (synthesized -1, 5xx, the -32000 tool-isError wrap except a
 * permission-denied prefix, JSON-RPC -32603) — the latch is kept so a
 * re-enabled button cannot re-fire it.
 */
export type ApprovalAcceptance = boolean | undefined | Promise<boolean | undefined>;

interface Props {
  request: ApprovalRequest;
  resolution?: ApprovalResolution;
  onApprove: (reason: string) => ApprovalAcceptance;
  onDecline: (reason: string) => ApprovalAcceptance;
  userName?: string;
  /**
   * R18-4 (CodeRabbit 4956070405): the OWNER reports a decision for THIS
   * RAR still in flight. The card's local `submitted` latch resets on a
   * minimize→restore presenter remount — this owner-held signal is what
   * actually prevents a duplicate (possibly opposite) kubernaut_approve.
   * While pending, BOTH Approve and Decline are disabled.
   */
  decisionPending?: boolean;
  /**
   * Distinct RCA/workflow confidences per the kubernaut #2586 / console #180
   * contract. When present it REPLACES the legacy single-confidence labels;
   * removing those legacy labels is #167's to do when it rewires producers.
   */
  confidenceBreakdown?: ApprovalConfidenceBreakdown;
}

const CONFIDENCE_COLORS: Record<string, "green" | "yellow" | "red" | "grey"> = {
  High: "green",
  Medium: "yellow",
  Low: "red",
};

function formatTimeRemaining(ms: number): string {
  if (ms <= 0) return "expired";
  const minutes = Math.floor(ms / 60_000);
  const hours = Math.floor(minutes / 60);
  if (hours > 0) return `${hours}h ${minutes % 60}m remaining`;
  if (minutes > 0) return `${minutes}m remaining`;
  return `${Math.ceil(ms / 1000)}s remaining`;
}

export function ApprovalCard({ request, resolution, onApprove, onDecline, userName, confidenceBreakdown, decisionPending }: Props) {
  const [timeRemaining, setTimeRemaining] = useState<number>(() => {
    return new Date(request.requiredBy).getTime() - Date.now();
  });
  const [submitted, setSubmitted] = useState(false);
  // The CURRENT request by ref: releaseLatch runs from a settled promise
  // continuation — the click-render's `request` prop is a STALE closure
  // when a same-token re-arm read lands before the response settles.
  // Effect-written (render-time ref writes are forbidden), so a microtask
  // settling between commit and the passive flush still reads the prior
  // value — the fresh-round reset below backstops it within the same
  // flush; the ref narrows the transient, it is not an absolute guarantee.
  const requestRef = useRef(request);
  useEffect(() => { requestRef.current = request; }, [request]);
  // The last request object this card's latch was aligned to: a fresh read
  // landing a NEW object (every read constructs one) means a new round —
  // reset the latch and the countdown so the surviving same-token instance
  // offers the successor round's controls without a remount. Gates: the
  // owner's pending flag (retries on clear — it is a dep); the card-local
  // dispatch marker (the click-to-dispatch microtask window; no retry — it
  // clears at settle); the kept-latch marker (an UNKNOWN-OUTCOME settle's
  // Pending read is stale-ambiguous — the reset must not re-enable a
  // possibly-recorded approve; recovery is the remount path); and a STRICT
  // Pending decision field (an omitted field is a malformed/legacy shape,
  // not decidable evidence). None of the gates consume the alignment, so a
  // later clean round still resets.
  const lastSeenRequestRef = useRef(request);
  const dispatchInFlightRef = useRef(false);
  // Kept-latch state: an UNKNOWN-OUTCOME settle (the handler returned
  // undefined — the approve may have recorded server-side) deliberately
  // keeps the latch. A subsequent Pending read is STALE-AMBIGUOUS relative
  // to that approve (the read may predate the server's recording), so the
  // reset must NOT fire — recovery is the remount path, same as the
  // pre-existing stuck-latch recovery.
  const keptUnknownRef = useRef(false);
  // Decision-neutral default: this single field feeds *either* onApprove or
  // onDecline (whichever button gets clicked), so it must never presuppose
  // which one that'll be. A prior version defaulted to `Approved by
  // ${userName}` unconditionally — clicking Decline without editing the
  // field then sent that literal "Approved by..." text as the *rejection*
  // reason, producing a self-contradictory audit trail (RAR condition:
  // "Rejected by X: Approved by X"). Confirmed live against a real cluster,
  // 2026-08-10 (kubernaut #2061/#2064 decline-path re-validation).
  const [reason, setReason] = useState(() => `Reviewed by ${userName || "operator"}`);
  useEffect(() => {
    if (request === lastSeenRequestRef.current) return;
    if (decisionPending || dispatchInFlightRef.current || keptUnknownRef.current) return;
    // STRICT Pending: an omitted decision field is a distinct (malformed/
    // legacy) shape, not evidence the round is decidable.
    if (request.decision !== "Pending") return;
    lastSeenRequestRef.current = request;
    setTimeRemaining(new Date(request.requiredBy).getTime() - Date.now());
    setSubmitted(false);
    // Parity with the remount path: a new-token round resets the reason
    // (the card key changes); a same-token round surviving this instance
    // must not carry the operator's prior-round text into the successor
    // round's audit trail.
    setReason(`Reviewed by ${userName || "operator"}`);
  }, [request, decisionPending, userName]);

  // Follow-up to CodeRabbit 4973276697 (approval sibling): latch
  // optimistically (double-submit guard alongside the owner-held
  // decisionPending), then release on an explicit `false` — a refusal, or
  // a stale-round success under the approval-round guard (BOTH handlers
  // return it; the latch must not block a re-armed round) — or a handler
  // rejection. `undefined` (in-flight guard,
  // stale-fence discard, unknown-outcome transport failure) keeps the
  // latch. A handler
  // REJECTION releases deliberately: the real owner cannot throw from the
  // dispatch itself (McpClient converts every failure — including
  // malformed post-dispatch envelopes, CodeRabbit 4981715904 — into a
  // result), so a rejection here is a wiring bug — a re-enabled card
  // surfaces it via
  // the owner's guards instead of dead-ending behind a stuck latch.
  const submitDecision = (dispatch: (reason: string) => ApprovalAcceptance) => {
    if (decisionPending) return;
    setSubmitted(true);
    dispatchInFlightRef.current = true;
    // 4982606515: releasing the latch must recalculate the deadline FIRST
    // — while submitted, the countdown interval is paused, so timeRemaining
    // holds a stale positive value and an EXPIRED request would briefly
    // re-enable both buttons until the next tick.
    const releaseLatch = () => {
      dispatchInFlightRef.current = false;
      keptUnknownRef.current = false;
      setTimeRemaining(new Date(requestRef.current.requiredBy).getTime() - Date.now());
      setSubmitted(false);
    };
    // Promise.resolve().then(...) — NOT Promise.resolve(dispatch(reason)) —
    // so a SYNCHRONOUS throw from the handler lands in the rejection
    // handler instead of propagating out of the click and stranding the
    // latch (round-5 review).
    Promise.resolve().then(() => dispatch(reason)).then(
      (accepted) => {
        if (accepted === false) releaseLatch();
        else {
          // `true` = recorded for the current round — the latch's job is
          // done; the card renders resolved. `undefined` = unknown outcome
          // — the latch is KEPT (the approve may have recorded) and the
          // kept-latch marker blocks the fresh-round reset until a clean
          // release (remount or an explicit refusal path).
          dispatchInFlightRef.current = false;
          if (accepted === undefined) keptUnknownRef.current = true;
        }
      },
      () => releaseLatch(),
    );
  };

  useEffect(() => {
    if (submitted || resolution) return;
    const interval = setInterval(() => {
      setTimeRemaining(new Date(request.requiredBy).getTime() - Date.now());
    }, 1000);
    return () => clearInterval(interval);
  }, [request.requiredBy, submitted, resolution]);

  const isExpired = timeRemaining <= 0;
  const isResolved = !!resolution;
  // R18-4: decisionPending (owner-held, RAR-scoped) disables BOTH buttons —
  // it survives the minimize→restore remount that resets the local
  // `submitted` latch above.
  const isDisabled = isResolved || isExpired || submitted || decisionPending;
  const confidenceColor = CONFIDENCE_COLORS[request.confidenceLevel] ?? "grey";
  const confidencePercent = `${Math.round(request.confidence * 100)}%`;

  return (
    <div className="kn-card">
      <div className="kn-card-title">
        <span>Approval Required</span>
        {confidenceBreakdown ? (
          <>
            <span>
              <span
                className={`kn-badge kn-badge--${CONFIDENCE_COLORS[formatConfidenceLevel(confidenceBreakdown.level)] ?? "grey"}`}
                title="Qualifies workflow-selection confidence"
              >
                {formatConfidenceLevel(confidenceBreakdown.level)}<span className="kn-approval-visually-hidden"> (workflow selection)</span>
              </span>
            </span>
            <span>
              <span className="kn-badge kn-badge--grey">RCA: {formatConfidenceScore(confidenceBreakdown.rcaConfidence)}</span>
            </span>
            <span>
              <span className="kn-badge kn-badge--grey">Workflow: {formatConfidenceScore(confidenceBreakdown.workflowConfidence)}</span>
            </span>
          </>
        ) : (
          <>
            <span>
              <span className={`kn-badge kn-badge--${confidenceColor}`}>{request.confidenceLevel}</span>
            </span>
            <span>
              <span className="kn-badge kn-badge--grey">{confidencePercent}</span>
            </span>
          </>
        )}
      </div>
      <div className="kn-card-body">
        <p>{request.reason}</p>

        {request.investigationSummary && (
          <blockquote>
            {request.investigationSummary}
          </blockquote>
        )}

        {Array.isArray(request.evidenceCollected) && request.evidenceCollected.length > 0 && (
          <>
            <small>Evidence:</small>
            <ul className="kn-plain-list">
              {request.evidenceCollected.map((item, idx) => (
                <li key={idx}>{item}</li>
              ))}
            </ul>
          </>
        )}

        {request.policyEvaluation && (
          <>
            <small>
              Policy: {request.policyEvaluation.policyName}
            </small>
            {request.policyEvaluation.matchedRules && request.policyEvaluation.matchedRules.length > 0 && (
              <div className="kn-row">
                {request.policyEvaluation.matchedRules.map((rule, idx) => (
                  <span key={idx} className="kn-badge kn-badge--yellow">{rule}</span>
                ))}
              </div>
            )}
          </>
        )}

        <hr className="kn-divider" />

        <div className="kn-row kn-row--approval-meta">
          {!isResolved && !submitted && (
            <span>
              <span
                data-testid="approval-countdown"
                className={`kn-badge kn-badge--${isExpired ? "red" : "grey"}`}
              >
                {formatTimeRemaining(timeRemaining)}
              </span>
            </span>
          )}
          {isResolved && (
            <span className="kn-push-end">
              <small data-testid="approval-card-resolution">
                {/* 14b: empty decided_by renders no dangling "by " (sibling AgentBubble's guarded shape). */}
                {resolution.decision}{resolution.decidedBy ? ` by ${resolution.decidedBy}` : ""}
              </small>
            </span>
          )}
        </div>

        {!isResolved && (
          <input
            id="approval-reason"
            className="kn-text-input"
            value={reason}
            onChange={(e) => setReason(e.target.value)}
            disabled={isDisabled}
            aria-label="Reason"
            placeholder="Reason for decision"
          />
        )}

        <div className="kn-row--actions kn-row--approval-actions">
          <button
            type="button"
            className="kn-btn kn-btn--primary kn-btn--block"
            onClick={() => submitDecision(onApprove)}
            disabled={isDisabled}
          >
            Approve
          </button>
          <button
            type="button"
            className="kn-btn kn-btn--secondary kn-btn--block"
            onClick={() => submitDecision(onDecline)}
            disabled={isDisabled}
          >
            Decline
          </button>
        </div>
      </div>
    </div>
  );
}
