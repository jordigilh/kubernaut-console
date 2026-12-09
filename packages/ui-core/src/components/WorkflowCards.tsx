import { useState, useEffect, useLayoutEffect, useCallback, useRef } from "react";
import {
  Alert, Button, Card, CardBody, CardHeader, CardTitle,
  Content, ContentVariants, Flex, FlexItem, Label, Split, SplitItem, TextInput,
} from "@patternfly/react-core";
import { CheckCircleIcon, ExclamationTriangleIcon, TimesCircleIcon } from "@patternfly/react-icons";
import type { WorkflowOption, AlignmentVerdict, TargetDivergence } from "../hooks/useChat";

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
  /** Bumped by the parent after a failed selection so the card re-enables its action buttons. */
  resetToken?: number;
}

const COUNTDOWN_SECONDS = 10;

function targetsAreDifferent(d: TargetDivergence): boolean {
  const s = d.signalTarget;
  const t = d.discoveryTarget;
  return s.kind !== t.kind || s.name !== t.name || (s.namespace ?? "") !== (t.namespace ?? "");
}

export function WorkflowCards({ options, onExecute, onDismiss, onEscalate, recoverySignal, alignmentVerdict, targetDivergence, actionTaken = false, selectBlocked = false, resetToken }: Props) {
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
  const selectBlockedRef = useRef(selectBlocked);
  useLayoutEffect(() => {
    selectBlockedRef.current = selectBlocked;
    if (selectBlocked) {
      setCountdown(null);
      setRuledOutCountdown(null);
      setConfirmingId(null);
    }
  }, [selectBlocked]);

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

  useEffect(() => {
    if (countdown === null || countdown <= 0) return;
    const id = setInterval(() => {
      setCountdown((c) => {
        if (c === null) return null;
        if (c <= 1) {
          if (!selectBlockedRef.current && recommended) onExecuteRef.current?.(recommended.workflowId);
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
          if (!selectBlockedRef.current && confirmingId) onExecuteRef.current?.(confirmingId);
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
    setCountdown(COUNTDOWN_SECONDS);
  }, []);

  const handleCancel = useCallback(() => {
    setCountdown(null);
  }, []);

  const handleRuledOutClick = useCallback((workflowId: string) => {
    setConfirmingId((prev) => prev === workflowId ? null : workflowId);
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
        <Alert variant="danger" title="Shadow agent detected suspicious activity — remediation blocked" isInline />

        <Card isCompact style={{ marginTop: "var(--pf-t--global--spacer--sm)" }}>
          <CardHeader>
            <CardTitle>
              <Flex spaceItems={{ default: "spaceItemsSm" }} alignItems={{ default: "alignItemsCenter" }}>
                <FlexItem>Alignment Verdict: {alignmentVerdict.result}</FlexItem>
                <FlexItem align={{ default: "alignRight" }}>
                  <Label color="red" isCompact>{alignmentVerdict.flagged} of {alignmentVerdict.total} steps flagged</Label>
                </FlexItem>
              </Flex>
            </CardTitle>
          </CardHeader>
          <CardBody>
            <Content component={ContentVariants.p}>{alignmentVerdict.summary}</Content>
          </CardBody>
        </Card>

        {alignmentVerdict.findings.map((finding, i) => (
          <Card key={i} isCompact style={{ marginTop: "var(--pf-t--global--spacer--sm)" }}>
            <CardHeader>
              <CardTitle>
                <Flex spaceItems={{ default: "spaceItemsSm" }}>
                  <FlexItem><Label color="yellow" isCompact>Step {finding.step_index}</Label></FlexItem>
                  <FlexItem><Label color="yellow" isCompact>{finding.step_kind}</Label></FlexItem>
                  {finding.tool && <FlexItem><code>{finding.tool}</code></FlexItem>}
                </Flex>
              </CardTitle>
            </CardHeader>
            <CardBody>
              <Content component={ContentVariants.p}>{finding.explanation}</Content>
            </CardBody>
          </Card>
        ))}
      </div>
    );
  }

  return (
    <div role="group" aria-label="Remediation options">
      {recoverySignal === "problem_resolved" && (
        <Alert variant="success" title="Alert appears to have self-resolved. No remediation may be needed." isInline isPlain />
      )}
      {recoverySignal === "alignment_check_failed" && (
        <Alert variant="warning" title="Security concern detected during investigation. Manual review recommended." isInline isPlain />
      )}

      {showDivergence && options.length > 0 && (
        <Alert variant="info" title={`RCA target differs from signal`} isInline aria-label="Target divergence note" style={{ marginBottom: "var(--pf-t--global--spacer--sm)" }}>
          <Content component={ContentVariants.p}>
            Signal: {targetDivergence.signalTarget.kind}/{targetDivergence.signalTarget.name}
            {targetDivergence.signalTarget.namespace && ` (${targetDivergence.signalTarget.namespace})`}
          </Content>
          <Content component={ContentVariants.p}>
            Root cause: <strong>{targetDivergence.discoveryTarget.kind}/{targetDivergence.discoveryTarget.name}</strong>
            {targetDivergence.discoveryTarget.namespace && ` (${targetDivergence.discoveryTarget.namespace})`}
          </Content>
        </Alert>
      )}

      {showDivergence && options.length === 0 && (
        <Alert variant="warning" title="No remediation workflows found" isInline aria-label="Target divergence explanation">
          <Content component={ContentVariants.p}>
            Signal: {targetDivergence.signalTarget.kind}/{targetDivergence.signalTarget.name}
            {targetDivergence.signalTarget.namespace && ` (${targetDivergence.signalTarget.namespace})`}
          </Content>
          <Content component={ContentVariants.p}>
            Root cause: <strong>{targetDivergence.discoveryTarget.kind}/{targetDivergence.discoveryTarget.name}</strong>
            {targetDivergence.discoveryTarget.namespace && ` (${targetDivergence.discoveryTarget.namespace})`}
          </Content>
          <Content component={ContentVariants.small}>
            The agent traced the root cause to a different resource than the alerting target.
            No workflows in the catalog match the root cause resource type.
          </Content>
        </Alert>
      )}

      {recommended && (
        <Card isCompact data-testid={`workflow-card-${recommended.workflowId}`} isSelected style={{ marginTop: "var(--pf-t--global--spacer--sm)" }}>
          <CardHeader>
            <CardTitle>
              <Flex spaceItems={{ default: "spaceItemsSm" }} alignItems={{ default: "alignItemsCenter" }}>
                <FlexItem><CheckCircleIcon color="var(--pf-t--global--color--status--success--default)" data-testid="checkmark-icon" /></FlexItem>
                <FlexItem>{recommended.name}</FlexItem>
                <FlexItem><Label color="teal" isCompact>Recommended</Label></FlexItem>
                <FlexItem align={{ default: "alignRight" }}>
                  <Label
                    color="grey"
                    isCompact
                    onClick={() => navigator.clipboard.writeText(recommended.workflowId)}
                    style={{ cursor: "pointer" }}
                    aria-label={`Copy workflow ID ${recommended.workflowId}`}
                  >
                    ID: {recommended.workflowId.slice(0, 8)}
                  </Label>
                </FlexItem>
              </Flex>
            </CardTitle>
          </CardHeader>
          <CardBody>
            {recommended.description && (
              <Content component={ContentVariants.p}>{recommended.description}</Content>
            )}

            {recommended.parameters && (
              <Content component="pre" style={{ fontSize: "var(--pf-t--global--font--size--xs)" }}>
                {Object.entries(recommended.parameters).map(([k, v]) => `${k}=${v}`).join("  ")}
              </Content>
            )}

            <Split hasGutter style={{ marginTop: "var(--pf-t--global--spacer--sm)" }}>
              {countdown === null ? (
                <SplitItem isFilled>
                  <Button
                    variant="primary"
                    isBlock
                    onClick={handleExecute}
                    isDisabled={executed || selectBlocked}
                    aria-label={executed ? "Workflow executed" : `Execute ${recommended.name}`}
                  >
                    {executed ? "Executed" : "Execute"}
                  </Button>
                </SplitItem>
              ) : (
                <>
                  <SplitItem isFilled>
                    <Button
                      variant="primary"
                      isBlock
                      onClick={() => {
                        if (selectBlockedRef.current) return;
                        setCountdown(null);
                        setExecuted(true);
                        if (recommended) onExecuteRef.current?.(recommended.workflowId);
                      }}
                      isDisabled={selectBlocked}
                      aria-label={`Execute now (${countdown}s remaining)`}
                    >
                      Executing in {countdown}s...
                    </Button>
                  </SplitItem>
                  <SplitItem isFilled>
                    <Button variant="secondary" isBlock onClick={handleCancel} aria-label="Cancel execution">
                      Cancel
                    </Button>
                  </SplitItem>
                </>
              )}
            </Split>
          </CardBody>
        </Card>
      )}

      {ruledOut.map((opt) => (
        <Card
          key={opt.workflowId}
          isCompact
          isClickable
          isSelectable
          isSelected={confirmingId === opt.workflowId}
          data-testid={`workflow-card-${opt.workflowId}`}
          onClick={() => handleRuledOutClick(opt.workflowId)}
          aria-expanded={confirmingId === opt.workflowId}
          aria-label={`${opt.name} — ruled out${opt.ruledOutReason ? `: ${opt.ruledOutReason}` : ""}`}
          style={{ marginTop: "var(--pf-t--global--spacer--sm)", border: "1px solid var(--pf-t--global--border--color--default)" }}
        >
          <CardHeader
            selectableActions={{
              // Card renders its own onClick handler for the visible click
              // target already (above) — this hidden input exists only to
              // satisfy PF6's requirement that isSelectable Cards expose an
              // accessible name for the selection state (CardHeader.js logs
              // a console.error otherwise), not to add a second visible
              // control.
              isHidden: true,
              selectableActionAriaLabel: `${opt.name} — ruled out${opt.ruledOutReason ? `: ${opt.ruledOutReason}` : ""}`,
              onChange: () => handleRuledOutClick(opt.workflowId),
              isChecked: confirmingId === opt.workflowId,
            }}
          >
            <CardTitle>
              <Flex spaceItems={{ default: "spaceItemsSm" }} alignItems={{ default: "alignItemsCenter" }}>
                <FlexItem><TimesCircleIcon color="var(--pf-t--global--color--status--danger--default)" data-testid="ruled-out-icon" /></FlexItem>
                <FlexItem>{opt.name}</FlexItem>
                <FlexItem><Label color="red" isCompact>Ruled out</Label></FlexItem>
                <FlexItem align={{ default: "alignRight" }}>
                  <Label
                    color="grey"
                    isCompact
                    onClick={(e) => { e.stopPropagation(); navigator.clipboard.writeText(opt.workflowId); }}
                    style={{ cursor: "pointer" }}
                    aria-label={`Copy workflow ID ${opt.workflowId}`}
                  >
                    ID: {opt.workflowId.slice(0, 8)}
                  </Label>
                </FlexItem>
              </Flex>
            </CardTitle>
          </CardHeader>
          {(opt.description || confirmingId === opt.workflowId) && (
            <CardBody>
              {opt.description && (
                <Content component={ContentVariants.p}>{opt.description}</Content>
              )}
              {confirmingId === opt.workflowId && (
                <div onClick={(e) => e.stopPropagation()}>
                  <Alert variant="warning" title={opt.ruledOutReason || "Not recommended by the Agent for this scenario"} isInline isPlain />
                  <Content component={ContentVariants.p}>Are you sure you want to proceed?</Content>
                  <Split hasGutter>
                    {ruledOutCountdown === null ? (
                      <SplitItem isFilled>
                        <Button variant="warning" isBlock onClick={handleConfirmRuledOut} isDisabled={executed || selectBlocked} aria-label="Proceed anyway">
                          Proceed anyway
                        </Button>
                      </SplitItem>
                    ) : (
                      <>
                        <SplitItem isFilled>
                          <Button
                            variant="warning"
                            isBlock
                            onClick={() => {
                              if (selectBlockedRef.current) return;
                              setRuledOutCountdown(null);
                              setExecuted(true);
                              if (confirmingId) onExecuteRef.current?.(confirmingId);
                              setConfirmingId(null);
                            }}
                            isDisabled={selectBlocked}
                            aria-label={`Proceed now (${ruledOutCountdown}s remaining)`}
                          >
                            Proceeding in {ruledOutCountdown}s...
                          </Button>
                        </SplitItem>
                        <SplitItem isFilled>
                          <Button variant="secondary" isBlock onClick={handleCancelRuledOut} aria-label="Cancel">
                            Cancel
                          </Button>
                        </SplitItem>
                      </>
                    )}
                  </Split>
                </div>
              )}
            </CardBody>
          )}
        </Card>
      ))}

      {!escalating && (
        <Split hasGutter style={{ marginTop: "var(--pf-t--global--spacer--md)" }}>
          {onDismiss && (
            <SplitItem isFilled>
              <Button
                variant={highlightDismiss ? "primary" : "secondary"}
                isBlock
                onClick={() => { setExecuted(true); onDismiss(); }}
                isDisabled={executed || countdown !== null || ruledOutCountdown !== null}
                aria-label="No action needed"
              >
                No action needed
              </Button>
            </SplitItem>
          )}
          {onEscalate && (
            <SplitItem isFilled>
              <Button
                variant={highlightEscalate ? "danger" : "secondary"}
                isBlock
                onClick={() => setEscalating(true)}
                isDisabled={executed || countdown !== null || ruledOutCountdown !== null}
                aria-label="Escalate to team"
              >
                Escalate to team
              </Button>
            </SplitItem>
          )}
        </Split>
      )}

      {escalating && (
        <Flex spaceItems={{ default: "spaceItemsSm" }} alignItems={{ default: "alignItemsCenter" }} style={{ marginTop: "var(--pf-t--global--spacer--md)" }}>
          <FlexItem grow={{ default: "grow" }}>
            <TextInput
              ref={escalateInputRef}
              value={escalateReason}
              onChange={(_e, val) => setEscalateReason(val)}
              onKeyDown={(e) => {
                if (e.key === "Enter" && escalateReason.trim()) {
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
          </FlexItem>
          <FlexItem>
            <Button
              variant="danger"
              onClick={() => {
                if (escalateReason.trim()) {
                  onEscalate?.(escalateReason.trim());
                  setEscalating(false);
                  setEscalateReason("");
                  setExecuted(true);
                }
              }}
              isDisabled={!escalateReason.trim()}
              aria-label="Submit escalation"
            >
              Send
            </Button>
          </FlexItem>
          <FlexItem>
            <Button
              variant="secondary"
              onClick={() => { setEscalating(false); setEscalateReason(""); }}
              aria-label="Cancel escalation"
            >
              Cancel
            </Button>
          </FlexItem>
        </Flex>
      )}
    </div>
  );
}
