import type { Ref } from "react";
import type { ChatMessage } from "../hooks/useChat";
import { ThinkingPanel } from "./ThinkingPanel";
import { RCACard } from "./RCACard";
import { AgentCTA } from "./AgentCTA";
import { WorkflowCards } from "./WorkflowCards";
import { VerificationTimer } from "./VerificationTimer";
import { MarkdownContent } from "./MarkdownContent";
import { StreamingCursor } from "./StreamingCursor";
import { TypingIndicator } from "./TypingIndicator";
import { useChatSurfaceMode } from "./chat-surface-mode";

interface Props {
  message: ChatMessage;
  investigationStartTime?: number;
  onExecuteWorkflow?: (workflowId: string, decisionRrId?: string) => void;
  onDismiss?: (decisionRrId?: string) => void;
  onEscalate?: (reason: string, decisionRrId?: string) => void;
  recoverySignal?: "problem_resolved" | "alignment_check_failed" | null;
  workflowActionTaken?: boolean;
  /** Workflow selection is impossible against the backend (terminal/lost RR): blocks Execute, not the escape hatches. */
  workflowSelectBlocked?: boolean;
  /** CodeRabbit #360 round 10 (r4949584032): the rrId a workflow selection
   * is PENDING for — scoped per-message against the card's TURN-BOUND rrId
   * (CodeRabbit 4962341992): useChat binds the decision message's rrId from
   * its own turn's rr events, so the pending/release lifecycle reaches the
   * card it belongs to and never drifts to a newer investigation's cards. */
  workflowSelectionPending?: string | null;
  /** Bumped after a failed workflow selection; re-enables the decision card for a retry. */
  workflowResetToken?: number;
  /** console#53: forwarded to ThinkingPanel to gate the raw-thinking content stream. Defaults to true. */
  showRawThinking?: boolean;
  rcaAnchorRef?: Ref<HTMLDivElement>;
}

function formatTime(ts: number): string {
  return new Date(ts).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
}

export function AgentBubble({ message, investigationStartTime, onExecuteWorkflow, onDismiss, onEscalate, recoverySignal, workflowActionTaken, workflowSelectBlocked, workflowSelectionPending, workflowResetToken, showRawThinking = true, rcaAnchorRef }: Props) {
  const hasContent = message.text.trim().length > 0;
  const hasThinking = message.thinking && message.thinking.length > 0;
  const hasRCA = !!message.rca;
  const hasRCAData = hasRCA && (
    (message.rca!.causalChain && message.rca!.causalChain.length > 0) ||
    message.rca!.toolCallsCount > 0
  );
  const hasWorkflows = message.workflowOptions && message.workflowOptions.length > 0;
  // useChat only sets workflowOptions when the backend's summary includes
  // the options array (even empty, for no_matching_workflows) -- an RCA
  // arriving with no options field means discover_workflows hasn't completed
  // yet, so the escape-hatch buttons wait alongside the workflow selection
  // instead of rendering against a still-in-flight discovery. The RCA card
  // itself still renders early (intended); only the decision buttons are gated.
  const discoveryComplete = message.workflowOptions !== undefined && !message.isStreaming;
  const showEscapeHatches = hasRCAData && !hasWorkflows && discoveryComplete;
  const showWorkflowDiscoveryPending = hasRCAData && message.isStreaming && !hasWorkflows;
  // #1922/kubernaut-console#50: a backend RCA-shaped payload without a causal
  // chain or tool-call count (e.g. KA's session_active dedup fallback) must
  // still surface *something* to the user. hasRCAData intentionally hides the
  // full RCACard for this shape (2026-07-31 fix, avoids a placeholder-only
  // findings card), but that must not mean rendering nothing at all — fall
  // back to plain text so the user sees why nothing else appeared.
  const rcaFallbackText = hasRCA && !hasRCAData ? (message.rca!.summary?.trim() || message.text.trim()) : "";
  const hasRCAFallbackText = rcaFallbackText.length > 0;
  // #406: presence of the inert reference MARKER (not an approval request —
  // the action surface is the permission-gated side card).
  const hasApprovalRef = !!message.approvalRef;
  const hasAlignmentVerdict = !!message.alignmentVerdict;
  // CodeRabbit 4962341992 (R18-1): the card's TURN-BOUND RR identity — the
  // rrId useChat bound from the card's own turn (its stream's rr events
  // land on the active message). It is never re-resolved from the live
  // effective RR: a card whose turn observed no RR stays unbound and the
  // owner-side action guard refuses it, so an earlier card can never borrow
  // a later turn's RR.
  const cardRrId = message.rrId;
  // ADR-014 Rev 1 rule 6 (CodeRabbit #382): decision controls stay on the
  // PANEL — the popover mount suppresses every decision surface below and
  // shows the host's "Needs decision" banner + "Open panel →" instead. The
  // transcript itself renders unchanged.
  const suppressDecisionControls = useChatSurfaceMode() === "popover";
  const selectionPendingForThisCard = workflowSelectionPending != null && workflowSelectionPending === cardRrId;

  return (
    <div className="kn-agent-row kn-fade-in">
      <div className="kn-agent-content">
        {!hasWorkflows && !hasRCA && hasContent && (
          <div className="kn-agent-bubble">
            <MarkdownContent text={message.text.trimEnd()} />
            {message.isStreaming && <StreamingCursor />}
          </div>
        )}

        {!hasWorkflows && hasRCAFallbackText && (
          <div className="kn-agent-bubble" data-testid="rca-fallback-text">
            <MarkdownContent text={rcaFallbackText} />
          </div>
        )}

        {hasWorkflows && !hasRCA && hasContent && (
          <AgentCTA text={message.text} />
        )}

        {hasThinking && (
          <ThinkingPanel
            entries={message.thinking!}
            isActive={message.isStreaming ?? false}
            startTime={investigationStartTime}
            label={message.thinkingLabel}
            showRawThinking={showRawThinking}
          />
        )}

        {hasRCA && hasRCAData && (
          <div ref={rcaAnchorRef}>
            <RCACard rca={message.rca!} />
          </div>
        )}

        {showWorkflowDiscoveryPending && (
          <div className="kn-workflow-card-skeleton" role="status" aria-live="polite" data-testid="workflow-discovery-pending">
            <div className="kn-workflow-skeleton-header">
              <span className="kn-skeleton kn-workflow-skeleton-icon" aria-hidden="true" />
              <strong>Preparing remediation workflow</strong>
              <span className="kn-skeleton kn-workflow-skeleton-badge" aria-hidden="true" />
              <span className="kn-skeleton kn-workflow-skeleton-id" aria-hidden="true" />
            </div>
            <p className="kn-workflow-skeleton-caption">Identifying the action type, then selecting a matching workflow.</p>
            <span className="kn-skeleton kn-workflow-skeleton-line kn-workflow-skeleton-line-wide" aria-hidden="true" />
            <span className="kn-skeleton kn-workflow-skeleton-line kn-workflow-skeleton-line-medium" aria-hidden="true" />
            <span className="kn-skeleton kn-workflow-skeleton-parameter" aria-hidden="true" />
            <span className="kn-skeleton kn-workflow-skeleton-button" aria-hidden="true" />
          </div>
        )}

        {hasWorkflows && !suppressDecisionControls && (
          <WorkflowCards
            options={message.workflowOptions!}
            onExecute={(workflowId) => onExecuteWorkflow?.(workflowId, cardRrId)}
            onDismiss={() => onDismiss?.(cardRrId)}
            onEscalate={(reason) => onEscalate?.(reason, cardRrId)}
            recoverySignal={recoverySignal}
            targetDivergence={message.targetDivergence}
            actionTaken={workflowActionTaken}
            selectBlocked={workflowSelectBlocked}
            // R18-1: scoped to the card's turn-bound identity (above).
            selectionPending={selectionPendingForThisCard}
            resetToken={workflowResetToken}
          />
        )}

        {showEscapeHatches && !suppressDecisionControls && (
          <WorkflowCards
            options={[]}
            onDismiss={() => onDismiss?.(cardRrId)}
            onEscalate={(reason) => onEscalate?.(reason, cardRrId)}
            recoverySignal={recoverySignal}
            targetDivergence={message.targetDivergence}
            actionTaken={workflowActionTaken}
            // CodeRabbit 4962342059: the escape-hatch path passes the SAME
            // turn-bound identity as the workflow card, so Dismiss and
            // Escalate dispatch for the card's own RR and never a newer
            // investigation's.
            selectionPending={selectionPendingForThisCard}
            // 4973276697 (both card shapes): this options-less card is its
            // OWN WorkflowCards instance — without forwarding the reset
            // token, the owner's refusal bump never reached it and a
            // refused Dismiss/Escalate left THIS card latched as
            // "Executed" until a presenter remount.
            resetToken={workflowResetToken}
          />
        )}

        {hasAlignmentVerdict && (
          <WorkflowCards
            options={[]}
            recoverySignal={recoverySignal}
            alignmentVerdict={message.alignmentVerdict}
          />
        )}

        {hasApprovalRef && (
          // #406 (kubernaut#2903 GAP 2): the transcript's ONLY approval
          // surface — a durable lightweight REFERENCE MARKER, never the
          // approval card. Inert by construction: no approval data, no
          // link, no actions. The ref is a CANDIDATE KEY ONLY; the
          // permission-gated side card (the action surface, rendered by
          // the presenter outside the transcript) is fed solely by the
          // authoritative approvals read. Mount-agnostic transcript
          // content: the ADR-014 rule-6 popover suppression applies to
          // decision controls, not to transcript facts.
          <div className="kn-approval-ref-marker" data-testid="approval-ref-marker" role="note">
            <strong>Approval required</strong>
            <p>
              This decision requires human approval. Reference: <code>{message.approvalRef!.ref}</code>.
              {" "}Review and decide in the Approvals console.
            </p>
          </div>
        )}

        {message.approvalResolution && (
          // Rendered independently of the marker (plan §1 row 7): the
          // resolution's convergence fallback can land it on a message
          // that carries no marker — an orphaned resolution must still
          // surface, never vanish. The resolution's OWN name is rendered
          // so the note is self-identifying exactly in that orphan (or
          // name-mismatch) case — the reader can tell WHICH decision it
          // concerns without a marker to pair against.
          <p className="kn-approval-ref-resolution" data-testid="approval-ref-resolution" role="note">
            Decision {message.approvalResolution.name}: {message.approvalResolution.decision}
            {message.approvalResolution.decidedBy ? ` by ${message.approvalResolution.decidedBy}` : ""}.
          </p>
        )}

        {message.phase === "verifying" && message.stabilizationWindow && message.stabilizationWindow > 0 && (
          <VerificationTimer
            stabilizationWindow={message.stabilizationWindow}
            startedAt={message.verifyingStartedAt}
            steps={message.verificationSteps}
          />
        )}

        {message.isStreaming && !hasContent && !hasThinking && (
          <TypingIndicator />
        )}

        {!message.isStreaming && message.timestamp && (
          <p className="kn-agent-time">{formatTime(message.timestamp)}</p>
        )}
      </div>
    </div>
  );
}
