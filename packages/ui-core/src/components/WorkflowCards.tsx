import { useState, useEffect, useLayoutEffect, useCallback, useRef } from "react";
import type { WorkflowOption, AlignmentVerdict, TargetDivergence } from "../hooks/useChat";
import { KnCheckCircleIcon, KnTimesCircleIcon } from "./chat-icons";

interface Props {
  options: WorkflowOption[];
  onExecute?: (workflowId: string) => void;
  onDismiss?: () => void;
  onEscalate?: (reason: string) => void;
  recoverySignal?: "problem_resolved" | "alignment_check_failed" | null;
  alignmentVerdict?: AlignmentVerdict;
  targetDivergence?: TargetDivergence;
  actionTaken?: boolean;
  /**
   * Workflow selection is impossible against the backend (e.g. the RR is
   * terminal or lost): blocks Execute/confirm buttons only — the escape
   * hatches (No action needed / Escalate) stay on their own gate, because
   * a terminal RR that executed nothing must still be dismissible.
   */
  selectBlocked?: boolean;
  /** CodeRabbit #360 round 10 (r4949584032): a selection for THIS rr is
   * in flight — disables Execute WITHOUT latching the executed state
   * (pending is not a completed action; a stale result must free the card). */
  selectionPending?: boolean;
  /** Bumped by the parent after a failed selection so the card re-enables its action buttons. */
  resetToken?: number;
}

const COUNTDOWN_SECONDS = 10;

function targetsAreDifferent(d: TargetDivergence): boolean {
  const s = d.signalTarget;
  const t = d.discoveryTarget;
  return s.kind !== t.kind || s.name !== t.name || (s.namespace ?? "") !== (t.namespace ?? "");
}

export function WorkflowCards({ options, onExecute, onDismiss, onEscalate, recoverySignal, alignmentVerdict, targetDivergence, actionTaken = false, selectBlocked = false, selectionPending = false, resetToken }: Props) {
  const recommended = options.find((o) => o.recommended);
  const ruledOut = options.filter((o) => !o.recommended);
  const showDivergence = targetDivergence && targetsAreDifferent(targetDivergence);

  const [countdown, setCountdown] = useState<number | null>(null);
  const [executed, setExecuted] = useState(actionTaken);
  const [confirmingId, setConfirmingId] = useState<string | null>(null);
  const [ruledOutCountdown, setRuledOutCountdown] = useState<number | null>(null);
  const onExecuteRef = useRef(onExecute);
  useEffect(() => { onExecuteRef.current = onExecute; });
  // CodeRabbit (PR #286): if the RR goes terminal while a countdown is
  // armed, the auto-fire at zero would send kubernaut_select_workflow
  // against a terminal RR. Cancel pending countdowns when selection
  // becomes impossible, and guard both dispatch paths via a ref so a
  // same-tick click can't race the cancel either. The sync runs in a
  // LAYOUT effect (CodeRabbit follow-up on 4851692777): a passive effect
  // leaves a window where the browser can deliver a click or timer
  // callback against the stale `false` ref before the cancellation lands —
  // useLayoutEffect commits the ref update and the countdown cancellation
  // synchronously, before the browser regains control.
  const selectBlockedRef = useRef(selectBlocked || selectionPending);
  useLayoutEffect(() => {
    selectBlockedRef.current = selectBlocked || selectionPending;
    if (selectBlocked || selectionPending) {
      setCountdown(null);
      setRuledOutCountdown(null);
      setConfirmingId(null);
    }
  }, [selectBlocked, selectionPending]);

  // A failed selection must not leave the card permanently latched: the
  // parent bumps resetToken when kubernaut_select_workflow returns an error
  // (e.g. the async-discovery race where the decision card renders before
  // KubernautAgent's discovery completes), so the operator can retry.
  const firstResetTokenRef = useRef(resetToken);
  useEffect(() => {
    if (resetToken === firstResetTokenRef.current) return;
    firstResetTokenRef.current = resetToken;
    setExecuted(actionTaken);
    setCountdown(null);
  }, [resetToken, actionTaken]);

  useEffect(() => {
    if (actionTaken) setExecuted(true);
  }, [actionTaken]);

  // CodeRabbit #360 round 10 (r4949584032): when a PENDING selection for
  // this card clears WITHOUT a completed action (stale result, fenced
  // response, failed dispatch), release the countdown's local `executed`
  // latch — the operator can retry. Never touches cards whose action
  // completed (actionTaken stays the completed-action signal).
  const prevPendingRef = useRef(selectionPending);
  useEffect(() => {
    const wasPending = prevPendingRef.current;
    prevPendingRef.current = selectionPending;
    if (wasPending && !selectionPending && !actionTaken) {
      setExecuted(false);
      setCountdown(null);
    }
  }, [selectionPending, actionTaken]);

  useEffect(() => {
    if (countdown === null || countdown <= 0) return;
    const id = setInterval(() => {
      setCountdown((c) => {
        if (c === null) return null;
        if (c <= 1) {
          // An abstained id never dispatches and never latches — the
          // Execute path stays usable.
          if (!recommended?.workflowId) return null;
          if (!selectBlockedRef.current) onExecuteRef.current?.(recommended.workflowId);
          setExecuted(true);
          return null;
        }
        return c - 1;
      });
    }, 1000);
    return () => clearInterval(id);
  }, [countdown, recommended]);

  useEffect(() => {
    if (ruledOutCountdown === null || ruledOutCountdown <= 0) return;
    const id = setInterval(() => {
      setRuledOutCountdown((c) => {
        if (c === null) return null;
        if (c <= 1) {
          // The confirm state vanished mid-countdown — no dispatch, no
          // latch; the countdown collapses without executing.
          if (!confirmingId) return null;
          if (!selectBlockedRef.current) onExecuteRef.current?.(confirmingId);
          setConfirmingId(null);
          setExecuted(true);
          return null;
        }
        return c - 1;
      });
    }, 1000);
    return () => clearInterval(id);
  }, [ruledOutCountdown, confirmingId]);

  const handleExecute = useCallback(() => {
    // An option without a workflow id can never execute.
    if (!recommended?.workflowId) return;
    setCountdown(COUNTDOWN_SECONDS);
  }, [recommended]);

  const handleCancel = useCallback(() => {
    setCountdown(null);
  }, []);

  const handleRuledOutClick = useCallback((workflowId: string | undefined) => {
    // An abstained id collapses the confirm state, never stores undefined.
    setConfirmingId((prev) => (workflowId !== undefined && prev !== workflowId) ? workflowId : null);
  }, []);

  const handleConfirmRuledOut = useCallback(() => {
    setRuledOutCountdown(COUNTDOWN_SECONDS);
  }, []);

  const handleCancelRuledOut = useCallback(() => {
    setRuledOutCountdown(null);
    setConfirmingId(null);
  }, []);

  const highlightDismiss = recoverySignal === "problem_resolved";
  const highlightEscalate = recoverySignal === "alignment_check_failed";

  const [escalating, setEscalating] = useState(false);
  const [escalateReason, setEscalateReason] = useState("");
  const escalateInputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (escalating) escalateInputRef.current?.focus();
  }, [escalating]);

  if (alignmentVerdict) {
    return (
      <div role="group" aria-label="Security findings">
        <div className="kn-alert kn-alert--danger" role="alert">
          <strong>Shadow agent detected suspicious activity — remediation blocked</strong>
        </div>

        <div className="kn-card">
          <div className="kn-card-title">
            <span>Alignment Verdict: {alignmentVerdict.result}</span>
            <span className="kn-push-end">
              <span className="kn-badge kn-badge--red">{alignmentVerdict.flagged} of {alignmentVerdict.total} steps flagged</span>
            </span>
          </div>
          <div className="kn-card-body">
            <p>{alignmentVerdict.summary}</p>
          </div>
        </div>

        {alignmentVerdict.findings.map((finding, i) => (
          <div key={i} className="kn-card">
            <div className="kn-card-title">
              <span className="kn-badge kn-badge--yellow">Step {finding.step_index}</span>
              <span className="kn-badge kn-badge--yellow">{finding.step_kind}</span>
              {finding.tool && <code>{finding.tool}</code>}
            </div>
            <div className="kn-card-body">
              <p>{finding.explanation}</p>
            </div>
          </div>
        ))}
      </div>
    );
  }

  return (
    <div role="group" aria-label="Remediation options">
      {recoverySignal === "problem_resolved" && (
        <div className="kn-alert kn-alert--success" role="status">
          <strong>Alert appears to have self-resolved. No remediation may be needed.</strong>
        </div>
      )}
      {recoverySignal === "alignment_check_failed" && (
        <div className="kn-alert kn-alert--warning" role="alert">
          <strong>Security concern detected during investigation. Manual review recommended.</strong>
        </div>
      )}

      {showDivergence && options.length > 0 && (
        <div className="kn-alert kn-alert--info" aria-label="Target divergence note" role="status">
          <strong>RCA target differs from signal</strong>
          <p>
            Signal: {targetDivergence.signalTarget.kind}/{targetDivergence.signalTarget.name}
            {targetDivergence.signalTarget.namespace && ` (${targetDivergence.signalTarget.namespace})`}
          </p>
          <p>
            Root cause: <strong>{targetDivergence.discoveryTarget.kind}/{targetDivergence.discoveryTarget.name}</strong>
            {targetDivergence.discoveryTarget.namespace && ` (${targetDivergence.discoveryTarget.namespace})`}
          </p>
        </div>
      )}

      {showDivergence && options.length === 0 && (
        <div className="kn-alert kn-alert--warning" aria-label="Target divergence explanation" role="alert">
          <strong>No remediation workflows found</strong>
          <p>
            Signal: {targetDivergence.signalTarget.kind}/{targetDivergence.signalTarget.name}
            {targetDivergence.signalTarget.namespace && ` (${targetDivergence.signalTarget.namespace})`}
          </p>
          <p>
            Root cause: <strong>{targetDivergence.discoveryTarget.kind}/{targetDivergence.discoveryTarget.name}</strong>
            {targetDivergence.discoveryTarget.namespace && ` (${targetDivergence.discoveryTarget.namespace})`}
          </p>
          <small>
            The agent traced the root cause to a different resource than the alerting target.
            No workflows in the catalog match the root cause resource type.
          </small>
        </div>
      )}

      {recommended && (
        <div className="kn-card kn-card--selected" data-testid={`workflow-card-${recommended.workflowId ?? "unknown"}`}>
          <div className="kn-card-title">
            <KnCheckCircleIcon className="kn-icon--success" data-testid="checkmark-icon" />
            <span className="kn-card-name">{recommended.name}</span>
            <span className="kn-badge kn-badge--teal">Recommended</span>
            <span className="kn-push-end">
              <button
                type="button"
                className="kn-badge kn-badge--grey kn-badge--button"
                onClick={() => navigator.clipboard.writeText(recommended.workflowId ?? "")}
                disabled={!recommended.workflowId}
                aria-label={`ID: ${recommended.workflowId?.slice(0, 8) ?? ""} — copy full workflow ID ${recommended.workflowId ?? ""}`}
              >
                ID: {recommended.workflowId?.slice(0, 8)}
              </button>
            </span>
          </div>
          <div className="kn-card-body">
            {recommended.description && (
              <p>{recommended.description}</p>
            )}

            {recommended.parameters && (
              <pre className="kn-params">
                {Object.entries(recommended.parameters).map(([k, v]) => `${k}=${v}`).join("  ")}
              </pre>
            )}

            <div className="kn-row--actions">
              {countdown === null ? (
                <button
                  type="button"
                  className="kn-btn kn-btn--primary kn-btn--block"
                  onClick={handleExecute}
                  disabled={executed || selectBlocked || selectionPending || !recommended?.workflowId}
                  aria-label={executed ? "Workflow executed" : `Execute ${recommended.name ?? ""}`}
                >
                  {executed ? "Executed" : "Execute"}
                </button>
              ) : (
                <>
                  <button
                    type="button"
                    className="kn-btn kn-btn--primary kn-btn--block"
                    onClick={() => {
                      if (selectBlockedRef.current || !recommended?.workflowId) return;
                      setCountdown(null);
                      setExecuted(true);
                      onExecuteRef.current?.(recommended.workflowId);
                    }}
                    disabled={selectBlocked}
                    aria-label={`Execute now (${countdown}s remaining)`}
                  >
                    Executing in {countdown}s...
                  </button>
                  <button type="button" className="kn-btn kn-btn--secondary kn-btn--block" onClick={handleCancel} aria-label="Cancel execution">
                    Cancel
                  </button>
                </>
              )}
            </div>
          </div>
        </div>
      )}

      {ruledOut.map((opt, index) => (
        <div
          key={opt.workflowId ?? `unknown-${index}`}
          className={`kn-card kn-card--selectable${confirmingId === opt.workflowId ? " kn-card--selected" : ""}`}
          data-testid={`workflow-card-${opt.workflowId ?? `unknown-${index}`}`}
        >
          <div className="kn-card-title">
            {/* #271 review: the toggle is a real button (the PF selectable
                card's keyboard activation was a PF feature; a plain div
                with onClick would strand keyboard operators — WCAG 2.1.1).
                The copy-ID button sits outside it so no interactive element
                nests inside another. */}
            <button
              type="button"
              className="kn-card-toggle kn-grow"
              onClick={() => handleRuledOutClick(opt.workflowId)}
              aria-expanded={confirmingId === opt.workflowId}
              aria-label={`${opt.name ?? ""} Ruled out${opt.ruledOutReason ? `: ${opt.ruledOutReason}` : ""}`}
            >
              <KnTimesCircleIcon className="kn-icon--danger" data-testid="ruled-out-icon" />
              {/* #271 a11y: the accessible name must carry the visible text
                  verbatim (WCAG 2.5.3 / axe label-content-name-mismatch), so
                  the two spans keep a real space between them instead of
                  relying on the flex gap. */}
              <span className="kn-card-name">{`${opt.name ?? ""} `}</span>
              <span className="kn-badge kn-badge--red">Ruled out</span>
            </button>
            <span className="kn-push-end">
              <button
                type="button"
                className="kn-badge kn-badge--grey kn-badge--button"
                onClick={() => navigator.clipboard.writeText(opt.workflowId ?? "")}
                disabled={!opt.workflowId}
                aria-label={`ID: ${opt.workflowId?.slice(0, 8) ?? ""} — copy full workflow ID ${opt.workflowId ?? ""}`}
              >
                ID: {opt.workflowId?.slice(0, 8)}
              </button>
            </span>
          </div>
          {(opt.description || confirmingId === opt.workflowId) && (
            <div className="kn-card-body">
              {opt.description && (
                <p>{opt.description}</p>
              )}
              {confirmingId === opt.workflowId && (
                <div>
                  <div className="kn-alert kn-alert--warning" role="alert">
                    <strong>{opt.ruledOutReason || "Not recommended by the Agent for this scenario"}</strong>
                  </div>
                  <p>Are you sure you want to proceed?</p>
                  <div className="kn-row--actions">
                    {ruledOutCountdown === null ? (
                      <button type="button" className="kn-btn kn-btn--warning kn-btn--block" onClick={handleConfirmRuledOut} disabled={executed || selectBlocked || selectionPending} aria-label="Proceed anyway">
                        Proceed anyway
                      </button>
                    ) : (
                      <>
                        <button
                          type="button"
                          className="kn-btn kn-btn--warning kn-btn--block"
                          onClick={() => {
                            if (selectBlockedRef.current || !confirmingId) return;
                            setRuledOutCountdown(null);
                            setExecuted(true);
                            onExecuteRef.current?.(confirmingId);
                            setConfirmingId(null);
                          }}
                          disabled={selectBlocked}
                          aria-label={`Proceed now (${ruledOutCountdown}s remaining)`}
                        >
                          Proceeding in {ruledOutCountdown}s...
                        </button>
                        <button type="button" className="kn-btn kn-btn--secondary kn-btn--block" onClick={handleCancelRuledOut} aria-label="Cancel">
                          Cancel
                        </button>
                      </>
                    )}
                  </div>
                </div>
              )}
            </div>
          )}
        </div>
      ))}

      {!escalating && (
        <div className="kn-row--actions kn-row--escape-hatches">
          {onDismiss && (
            <button
              type="button"
              className={`kn-btn kn-btn--block ${highlightDismiss ? "kn-btn--primary" : "kn-btn--secondary"}`}
              onClick={() => { setExecuted(true); onDismiss(); }}
              disabled={executed || countdown !== null || ruledOutCountdown !== null || selectionPending}
              aria-label="No action needed"
            >
              No action needed
            </button>
          )}
          {onEscalate && (
            <button
              type="button"
              className={`kn-btn kn-btn--block ${highlightEscalate ? "kn-btn--danger" : "kn-btn--secondary"}`}
              onClick={() => setEscalating(true)}
              disabled={executed || countdown !== null || ruledOutCountdown !== null || selectionPending}
              aria-label="Escalate to team"
            >
              Escalate to team
            </button>
          )}
        </div>
      )}

      {escalating && (
        <div className="kn-row kn-row--escalate">
          <input
            ref={escalateInputRef}
            className="kn-text-input kn-grow"
            value={escalateReason}
            onChange={(e) => setEscalateReason(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && escalateReason.trim() && !selectionPending) {
                onEscalate?.(escalateReason.trim());
                setEscalating(false);
                setEscalateReason("");
                setExecuted(true);
              }
              if (e.key === "Escape") {
                setEscalating(false);
                setEscalateReason("");
              }
            }}
            placeholder="Why is this being escalated?"
            aria-label="Escalation reason"
          />
          <button
            type="button"
            className="kn-btn kn-btn--danger"
            onClick={() => {
              if (escalateReason.trim() && !selectionPending) {
                onEscalate?.(escalateReason.trim());
                setEscalating(false);
                setEscalateReason("");
                setExecuted(true);
              }
            }}
            disabled={!escalateReason.trim() || selectionPending}
            aria-label="Submit escalation"
          >
            Send
          </button>
          <button
            type="button"
            className="kn-btn kn-btn--secondary"
            onClick={() => { setEscalating(false); setEscalateReason(""); }}
            aria-label="Cancel escalation"
          >
            Cancel
          </button>
        </div>
      )}
    </div>
  );
}
