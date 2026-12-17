import { useState, useEffect } from "react";
import type { ApprovalRequest, ApprovalResolution } from "../hooks/useChat";
import {
  formatConfidenceLevel,
  formatConfidenceScore,
  type ApprovalConfidenceBreakdown,
} from "../lib/approval-review";

interface Props {
  request: ApprovalRequest;
  resolution?: ApprovalResolution;
  onApprove: (reason: string) => void;
  onDecline: (reason: string) => void;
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
              <small>
                {resolution.decision} by {resolution.decidedBy}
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
            onClick={() => { if (decisionPending) return; setSubmitted(true); onApprove(reason); }}
            disabled={isDisabled}
          >
            Approve
          </button>
          <button
            type="button"
            className="kn-btn kn-btn--secondary kn-btn--block"
            onClick={() => { if (decisionPending) return; setSubmitted(true); onDecline(reason); }}
            disabled={isDisabled}
          >
            Decline
          </button>
        </div>
      </div>
    </div>
  );
}
