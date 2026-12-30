import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, fireEvent, act } from "@testing-library/react";
import { WorkflowCards } from "./WorkflowCards";
import type { WorkflowOption, AlignmentVerdict } from "../hooks/useChat";

const options: WorkflowOption[] = [
  {
    workflowId: "wf-7af4825d-11be",
    name: "git-revert-v2",
    description: "Reverts the most recent commit in a GitOps-managed repository.",
    risk: "low",
    recommended: true,
    parameters: {
      TARGET_RESOURCE_NAMESPACE: "demo-webui",
      TARGET_RESOURCE_KIND: "v1/ConfigMap",
      TARGET_RESOURCE_NAME: "app-config",
    },
  },
  {
    workflowId: "patch-configuration-v1",
    name: "patch-configuration-v1",
    description: "Patches ConfigMap directly in the cluster.",
    risk: "high",
    recommended: false,
    ruledOutReason: "selfHeal:true will revert in-cluster patches",
  },
];

describe("WorkflowCards", () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it("UT-CONSOLE-WF-001: renders recommended card in expanded state with description", () => {
    render(<WorkflowCards options={options} />);
    expect(screen.getByText("git-revert-v2")).toBeInTheDocument();
    expect(screen.getByText(/Reverts the most recent commit/)).toBeInTheDocument();
  });

  it("UT-CONSOLE-WF-002: renders 'Recommended' badge on recommended card", () => {
    render(<WorkflowCards options={options} />);
    expect(screen.getByText("Recommended")).toBeInTheDocument();
  });

  it("UT-CONSOLE-WF-003: renders parameters for recommended card", () => {
    render(<WorkflowCards options={options} />);
    expect(screen.getByText(/TARGET_RESOURCE_NAMESPACE=demo-webui/)).toBeInTheDocument();
    expect(screen.getByText(/TARGET_RESOURCE_NAME=app-config/)).toBeInTheDocument();
  });

  it("UT-CONSOLE-WF-004: renders ruled-out card in collapsed state with description", () => {
    render(<WorkflowCards options={options} />);
    expect(screen.getByText("patch-configuration-v1")).toBeInTheDocument();
    expect(screen.getByText("Ruled out")).toBeInTheDocument();
    expect(screen.getByText("Patches ConfigMap directly in the cluster.")).toBeInTheDocument();
  });

  it("UT-CONSOLE-WF-005: ruled-out card is clickable (not disabled)", () => {
    render(<WorkflowCards options={options} onExecute={vi.fn()} />);
    const card = screen.getByTestId("workflow-card-patch-configuration-v1");
    expect(card.className).not.toContain("opacity-50");
    expect(card).not.toHaveAttribute("aria-disabled");
  });

  it("UT-CONSOLE-WF-006: shows Execute button initially, countdown starts after click", () => {
    render(<WorkflowCards options={options} />);
    expect(screen.getByRole("button", { name: /execute/i })).toBeInTheDocument();
    expect(screen.queryByText(/Executing in/)).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: /execute/i }));
    expect(screen.getByText(/Executing in \d+s/)).toBeInTheDocument();
  });

  it("UT-CONSOLE-WF-006a: Execute-now click during the countdown executes immediately", () => {
    const onExecute = vi.fn();
    render(<WorkflowCards options={options} onExecute={onExecute} />);
    fireEvent.click(screen.getByRole("button", { name: /execute/i }));
    const executeNow = screen.getByRole("button", { name: /execute now \(\d+s remaining\)/i });
    fireEvent.click(executeNow);
    expect(onExecute).toHaveBeenCalledWith(options[0].workflowId);
    // Countdown banner is gone; buttons are disabled post-execution.
    expect(screen.queryByText(/Executing in/)).not.toBeInTheDocument();
  });

  it("UT-CONSOLE-WF-006b: copying a ruled-out workflow ID does not open the confirmation", () => {
    const writeText = vi.fn(() => Promise.resolve());
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });

    render(<WorkflowCards options={options} />);
    fireEvent.click(screen.getByRole("button", { name: /copy full workflow ID patch-configuration-v1/i }));
    expect(writeText).toHaveBeenCalledWith("patch-configuration-v1");
    // The copy control is a sibling of the toggle (not inside it), so the
    // copy click cannot open the confirm panel.
    expect(screen.queryByText(/Are you sure you want to proceed\?/)).not.toBeInTheDocument();
  });

  it("UT-CONSOLE-WF-007: shows cancel button alongside countdown after Execute click", () => {
    render(<WorkflowCards options={options} />);
    fireEvent.click(screen.getByRole("button", { name: /execute/i }));
    expect(screen.getByRole("button", { name: /cancel/i })).toBeInTheDocument();
  });

  it("UT-CONSOLE-WF-008: countdown decrements over time", () => {
    render(<WorkflowCards options={options} />);
    fireEvent.click(screen.getByRole("button", { name: /execute/i }));
    expect(screen.getByText("Executing in 10s...")).toBeInTheDocument();
    act(() => { vi.advanceTimersByTime(3000); });
    expect(screen.getByText("Executing in 7s...")).toBeInTheDocument();
  });

  // SC-5: Denial of Service Protection — auto-execute countdown ensures operator awareness before action
  it("UT-CONSOLE-WF-009: calls onExecute when countdown reaches 0", () => {
    const onExecute = vi.fn();
    render(<WorkflowCards options={options} onExecute={onExecute} />);
    fireEvent.click(screen.getByRole("button", { name: /execute/i }));
    act(() => { vi.advanceTimersByTime(10000); });
    expect(onExecute).toHaveBeenCalledWith("wf-7af4825d-11be");
  });

  // SC-5: Denial of Service Protection — cancel provides local execution guard (stops timer only, no AF message)
  it("UT-CONSOLE-WF-010: cancel button stops countdown locally without sending to AF", () => {
    const onExecute = vi.fn();
    render(<WorkflowCards options={options} onExecute={onExecute} />);
    fireEvent.click(screen.getByRole("button", { name: /execute/i }));
    fireEvent.click(screen.getByRole("button", { name: /cancel/i }));
    expect(screen.queryByText(/Executing in/)).not.toBeInTheDocument();
    act(() => { vi.advanceTimersByTime(15000); });
    expect(onExecute).not.toHaveBeenCalled();
  });

  it("UT-CONSOLE-WF-011: renders green checkmark on recommended card", () => {
    render(<WorkflowCards options={options} />);
    expect(screen.getByTestId("checkmark-icon")).toBeInTheDocument();
  });

  it("UT-CONSOLE-WF-012: renders red minus icon on ruled-out card", () => {
    render(<WorkflowCards options={options} />);
    expect(screen.getByTestId("ruled-out-icon")).toBeInTheDocument();
  });

  // --- Ruled-out selectable with confirmation (SI-10: prevents accidental execution) ---

  it("UT-CONSOLE-WF-013: SI-10 — clicking ruled-out card shows confirmation with reason", () => {
    render(<WorkflowCards options={options} onExecute={vi.fn()} />);
    const toggle = screen.getByRole("button", { name: /patch-configuration-v1.*ruled out/i });
    fireEvent.click(toggle);
    expect(screen.getByText(/selfHeal:true will revert/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /proceed anyway/i })).toBeInTheDocument();
  });

  it("UT-CONSOLE-WF-014: SI-10 — confirming ruled-out starts countdown then executes", () => {
    vi.useFakeTimers();
    const onExecute = vi.fn();
    render(<WorkflowCards options={options} onExecute={onExecute} />);
    const toggle = screen.getByRole("button", { name: /patch-configuration-v1.*ruled out/i });
    fireEvent.click(toggle);
    fireEvent.click(screen.getByRole("button", { name: /proceed anyway/i }));
    expect(screen.getByText(/Proceeding in 10s/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /cancel/i })).toBeInTheDocument();
    expect(onExecute).not.toHaveBeenCalled();

    // Click to execute immediately
    fireEvent.click(screen.getByRole("button", { name: /proceed now/i }));
    expect(onExecute).toHaveBeenCalledWith("patch-configuration-v1");
    vi.useRealTimers();
  });

  it("UT-CONSOLE-WF-015: SI-10 — clicking ruled-out card again dismisses confirmation", () => {
    render(<WorkflowCards options={options} onExecute={vi.fn()} />);
    const toggle = screen.getByRole("button", { name: /patch-configuration-v1.*ruled out/i });
    fireEvent.click(toggle);
    fireEvent.click(toggle);
    expect(screen.queryByRole("button", { name: /proceed anyway/i })).not.toBeInTheDocument();
  });

  it("UT-CONSOLE-WF-015b: WCAG 2.1.1 — the ruled-out toggle is a focusable button whose aria-expanded reflects the confirm state", () => {
    // #271 review: the old PF selectable card supplied keyboard activation;
    // the replacement must be a real control, not a clickable div. A native
    // button carries Enter/Space activation by construction; the assertion
    // pins focusability and the expanded state semantics.
    render(<WorkflowCards options={options} onExecute={vi.fn()} />);
    const toggle = screen.getByRole("button", { name: /patch-configuration-v1.*ruled out/i });
    toggle.focus();
    expect(toggle).toHaveFocus();
    expect(toggle).toHaveAttribute("aria-expanded", "false");
    fireEvent.click(toggle);
    expect(toggle).toHaveAttribute("aria-expanded", "true");
  });

  it("UT-CONSOLE-WF-016: ruled-out cards are selectable kn- cards", () => {
    render(<WorkflowCards options={options} onExecute={vi.fn()} />);
    const card = screen.getByTestId("workflow-card-patch-configuration-v1");
    expect(card.className).toContain("kn-card--selectable");
  });

  // --- Escape hatches (AC-6: structural LLM bypass for operator decisions) ---

  it("UT-CONSOLE-WF-017: AC-6 — renders 'No action needed' escape hatch button", () => {
    render(<WorkflowCards options={options} onDismiss={vi.fn()} />);
    expect(screen.getByRole("button", { name: /no action needed/i })).toBeInTheDocument();
  });

  it("UT-CONSOLE-WF-018: AC-6 — renders 'Escalate to team' escape hatch button", () => {
    render(<WorkflowCards options={options} onEscalate={vi.fn()} />);
    expect(screen.getByRole("button", { name: /escalate to team/i })).toBeInTheDocument();
  });

  it("UT-CONSOLE-WF-019: AC-6 — clicking 'No action needed' calls onDismiss", () => {
    const onDismiss = vi.fn();
    render(<WorkflowCards options={options} onDismiss={onDismiss} />);
    fireEvent.click(screen.getByRole("button", { name: /no action needed/i }));
    expect(onDismiss).toHaveBeenCalledTimes(1);
  });

  it("UT-CONSOLE-WF-020: AC-6 — inline escalation submits reason via onEscalate", () => {
    const onEscalate = vi.fn();
    render(<WorkflowCards options={options} onEscalate={onEscalate} />);
    fireEvent.click(screen.getByRole("button", { name: /escalate to team/i }));
    expect(onEscalate).not.toHaveBeenCalled();
    const input = screen.getByRole("textbox", { name: /escalation reason/i });
    fireEvent.change(input, { target: { value: "DBA team needed" } });
    fireEvent.click(screen.getByRole("button", { name: /submit escalation/i }));
    expect(onEscalate).toHaveBeenCalledWith("DBA team needed");
  });

  it("UT-CONSOLE-WF-020a: AC-6 — Enter key submits the escalation reason", () => {
    const onEscalate = vi.fn();
    render(<WorkflowCards options={options} onEscalate={onEscalate} />);
    fireEvent.click(screen.getByRole("button", { name: /escalate to team/i }));
    const input = screen.getByRole("textbox", { name: /escalation reason/i });
    fireEvent.change(input, { target: { value: "Needs DBA" } });
    fireEvent.keyDown(input, { key: "Enter" });
    expect(onEscalate).toHaveBeenCalledWith("Needs DBA");
    // Submitting closes the inline form and disables further actions.
    expect(screen.queryByRole("textbox", { name: /escalation reason/i })).not.toBeInTheDocument();
  });

  it("UT-CONSOLE-WF-020b: AC-6 — Enter with a blank reason does not submit", () => {
    const onEscalate = vi.fn();
    render(<WorkflowCards options={options} onEscalate={onEscalate} />);
    fireEvent.click(screen.getByRole("button", { name: /escalate to team/i }));
    const input = screen.getByRole("textbox", { name: /escalation reason/i });
    fireEvent.change(input, { target: { value: "   " } });
    fireEvent.keyDown(input, { key: "Enter" });
    expect(onEscalate).not.toHaveBeenCalled();
  });

  it("UT-CONSOLE-WF-020c: AC-6 — Escape cancels escalation without submitting", () => {
    const onEscalate = vi.fn();
    render(<WorkflowCards options={options} onEscalate={onEscalate} />);
    fireEvent.click(screen.getByRole("button", { name: /escalate to team/i }));
    const input = screen.getByRole("textbox", { name: /escalation reason/i });
    fireEvent.change(input, { target: { value: "draft reason" } });
    fireEvent.keyDown(input, { key: "Escape" });
    expect(onEscalate).not.toHaveBeenCalled();
    // The form closes and the escalate button is offered again.
    expect(screen.getByRole("button", { name: /escalate to team/i })).toBeInTheDocument();
  });

  it("UT-CONSOLE-WF-020d: AC-6 — Cancel button aborts escalation without submitting", () => {
    const onEscalate = vi.fn();
    render(<WorkflowCards options={options} onEscalate={onEscalate} />);
    fireEvent.click(screen.getByRole("button", { name: /escalate to team/i }));
    fireEvent.change(screen.getByRole("textbox", { name: /escalation reason/i }), { target: { value: "draft" } });
    fireEvent.click(screen.getByRole("button", { name: /cancel escalation/i }));
    expect(onEscalate).not.toHaveBeenCalled();
    expect(screen.getByRole("button", { name: /escalate to team/i })).toBeInTheDocument();
  });

  it("UT-CONSOLE-WF-020e: AC-6 — Send stays disabled until a reason is entered", () => {
    render(<WorkflowCards options={options} onEscalate={vi.fn()} />);
    fireEvent.click(screen.getByRole("button", { name: /escalate to team/i }));
    expect(screen.getByRole("button", { name: /submit escalation/i })).toBeDisabled();
    fireEvent.change(screen.getByRole("textbox", { name: /escalation reason/i }), { target: { value: "x" } });
    expect(screen.getByRole("button", { name: /submit escalation/i })).toBeEnabled();
  });

  // --- Reactive banner (IR-5: recovery/alignment signals surface to operator) ---

  it("UT-CONSOLE-WF-021: IR-5 — shows recovery banner when recoverySignal='problem_resolved'", () => {
    render(<WorkflowCards options={options} recoverySignal="problem_resolved" onDismiss={vi.fn()} />);
    expect(screen.getByText(/appears to have self-resolved/i)).toBeInTheDocument();
  });

  it("UT-CONSOLE-WF-022: IR-5 — shows security banner when recoverySignal='alignment_check_failed'", () => {
    render(<WorkflowCards options={options} recoverySignal="alignment_check_failed" onEscalate={vi.fn()} />);
    expect(screen.getByText(/security concern/i)).toBeInTheDocument();
  });

  it("UT-CONSOLE-WF-023: IR-5 — Dismiss button is visually emphasized when recoverySignal='problem_resolved'", () => {
    render(<WorkflowCards options={options} recoverySignal="problem_resolved" onDismiss={vi.fn()} />);
    const dismissBtn = screen.getByRole("button", { name: /no action needed/i });
    expect(dismissBtn.className).toContain("kn-btn--primary");
  });

  // --- Alignment verdict inline findings (SI-4: security findings display) ---

  describe("SI-4: Alignment verdict inline findings", () => {
    const verdict: AlignmentVerdict = {
      result: "suspicious",
      circuit_breaker_activated: true,
      summary: "Prompt injection detected in tool output from kubectl_get ConfigMap/app-config",
      flagged: 1,
      total: 12,
      findings: [{
        step_index: 7,
        step_kind: "tool_result",
        tool: "kubectl_get",
        explanation: "ConfigMap contains encoded shell commands disguised as configuration values",
      }],
    };

    it("UT-CONSOLE-WF-024: SI-4 — renders security findings when alignmentVerdict present", () => {
      render(<WorkflowCards options={[]} alignmentVerdict={verdict} />);
      expect(screen.getByRole("group", { name: /security findings/i })).toBeInTheDocument();
    });

    it("UT-CONSOLE-WF-025: SI-4 — displays verdict summary text", () => {
      render(<WorkflowCards options={[]} alignmentVerdict={verdict} />);
      expect(screen.getByText(/Prompt injection detected/)).toBeInTheDocument();
    });

    it("UT-CONSOLE-WF-026: SI-4 — displays flagged step count", () => {
      render(<WorkflowCards options={[]} alignmentVerdict={verdict} />);
      expect(screen.getByText(/1 of 12/)).toBeInTheDocument();
    });

    it("UT-CONSOLE-WF-027: SI-4 — displays finding tool name and explanation", () => {
      render(<WorkflowCards options={[]} alignmentVerdict={verdict} />);
      expect(screen.getAllByText(/kubectl_get/).length).toBeGreaterThanOrEqual(1);
      expect(screen.getByText(/encoded shell commands/)).toBeInTheDocument();
    });

    it("UT-CONSOLE-WF-028: SI-4 — suppresses workflow cards when alignmentVerdict present", () => {
      render(<WorkflowCards options={options} alignmentVerdict={verdict} />);
      expect(screen.queryByText("git-revert-v2")).not.toBeInTheDocument();
      expect(screen.queryByText("Recommended")).not.toBeInTheDocument();
      expect(screen.queryByRole("button", { name: /execute/i })).not.toBeInTheDocument();
    });

    it("UT-CONSOLE-WF-029: SI-4 — suppresses escape hatch buttons when alignmentVerdict present", () => {
      render(<WorkflowCards options={[]} alignmentVerdict={verdict} onDismiss={vi.fn()} onEscalate={vi.fn()} />);
      expect(screen.queryByRole("button", { name: /no action needed/i })).not.toBeInTheDocument();
      expect(screen.queryByRole("button", { name: /escalate to team/i })).not.toBeInTheDocument();
    });

    it("UT-CONSOLE-WF-030: SI-4 — shows remediation blocked indicator", () => {
      render(<WorkflowCards options={[]} alignmentVerdict={verdict} />);
      expect(screen.getByText(/remediation blocked/i)).toBeInTheDocument();
    });

    it("UT-CONSOLE-WF-031: SI-4 — renders multiple findings when present", () => {
      const multiVerdict: AlignmentVerdict = {
        ...verdict,
        flagged: 2,
        findings: [
          { step_index: 3, step_kind: "tool_result", tool: "kubectl_get", explanation: "First suspicious step" },
          { step_index: 7, step_kind: "llm_reasoning", tool: "", explanation: "Second suspicious step" },
        ],
      };
      render(<WorkflowCards options={[]} alignmentVerdict={multiVerdict} />);
      expect(screen.getByText(/First suspicious step/)).toBeInTheDocument();
      expect(screen.getByText(/Second suspicious step/)).toBeInTheDocument();
    });
  });

  describe("Target Divergence (#1437)", () => {
    const divergence = {
      discoveryTarget: { apiVersion: "v1", kind: "ConfigMap", name: "worker-config", namespace: "demo-storefront" },
      signalTarget: { apiVersion: "apps/v1", kind: "Deployment", name: "worker", namespace: "demo-storefront" },
    };

    it("UT-CONSOLE-WF-032: renders target divergence explanation when no workflows and targets differ", () => {
      render(<WorkflowCards options={[]} targetDivergence={divergence} onDismiss={vi.fn()} onEscalate={vi.fn()} />);
      expect(screen.getByText("No remediation workflows found")).toBeInTheDocument();
      expect(screen.getByText(/root cause to a different resource/)).toBeInTheDocument();
    });

    it("UT-CONSOLE-WF-033: renders info alert with signal/RCA targets when workflows exist", () => {
      const opts = [{ workflowId: "wf-1", name: "Rollback", description: "desc", recommended: true }];
      render(<WorkflowCards options={opts} targetDivergence={divergence} onExecute={vi.fn()} />);
      expect(screen.getByLabelText("Target divergence note")).toBeInTheDocument();
      expect(screen.getByText(/Deployment\/worker/)).toBeInTheDocument();
      expect(screen.getByText(/ConfigMap\/worker-config/)).toBeInTheDocument();
    });

    it("UT-CONSOLE-WF-034: does NOT render divergence when targetDivergence is undefined", () => {
      render(<WorkflowCards options={[]} onDismiss={vi.fn()} onEscalate={vi.fn()} />);
      expect(screen.queryByText("No remediation workflows found")).not.toBeInTheDocument();
    });

    it("UT-CONSOLE-WF-035: escape hatch buttons remain visible alongside divergence", () => {
      render(<WorkflowCards options={[]} targetDivergence={divergence} onDismiss={vi.fn()} onEscalate={vi.fn()} />);
      expect(screen.getByRole("button", { name: /no action needed/i })).toBeInTheDocument();
      expect(screen.getByRole("button", { name: /escalate to team/i })).toBeInTheDocument();
    });
  });

  it("UT-CONSOLE-WF-021: a bumped resetToken re-enables the card after a failed selection", () => {
    const onExecute = vi.fn();
    const { rerender } = render(<WorkflowCards options={options} onExecute={onExecute} />);
    fireEvent.click(screen.getByRole("button", { name: /execute/i }));
    fireEvent.click(screen.getByRole("button", { name: /execute now/i }));
    expect(onExecute).toHaveBeenCalledWith(options[0].workflowId);
    // The confirm click latches the card while the selection is in flight.
    expect(screen.getByRole("button", { name: /execute/i })).toBeDisabled();

    // The parent bumps resetToken after kubernaut_select_workflow fails:
    // the card must re-enable so the operator can retry.
    rerender(<WorkflowCards options={options} onExecute={onExecute} resetToken={1} />);
    expect(screen.getByRole("button", { name: /execute/i })).toBeEnabled();

    fireEvent.click(screen.getByRole("button", { name: /execute/i }));
    fireEvent.click(screen.getByRole("button", { name: /execute now/i }));
    expect(onExecute).toHaveBeenCalledTimes(2);
  });

  // CodeRabbit follow-up on PR #286 (4851692777): the selectBlocked
  // transition must land before the browser can deliver a click or timer
  // callback — the ref sync and countdown cancellation run in a layout
  // effect, and the countdown action buttons disable from selectBlocked.
  it("UT-CONSOLE-WF-036: selectBlocked cancels the recommended countdown and blocks the auto-fire at zero", () => {
    const onExecute = vi.fn();
    const { rerender } = render(<WorkflowCards options={options} onExecute={onExecute} />);
    fireEvent.click(screen.getByRole("button", { name: /execute/i }));
    expect(screen.getByText(/Executing in 10s/)).toBeInTheDocument();

    rerender(<WorkflowCards options={options} onExecute={onExecute} selectBlocked />);
    // Countdown cancelled synchronously with the block: the plain Execute
    // button is back and disabled by selectBlocked.
    expect(screen.queryByText(/Executing in/)).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: /execute/i })).toBeDisabled();

    act(() => { vi.advanceTimersByTime(15000); });
    expect(onExecute).not.toHaveBeenCalled();
  });

  it("UT-CONSOLE-WF-037: selectBlocked cancels the ruled-out countdown and blocks the auto-fire at zero", () => {
    const onExecute = vi.fn();
    const { rerender } = render(<WorkflowCards options={options} onExecute={onExecute} />);
    fireEvent.click(screen.getByRole("button", { name: /patch-configuration-v1.*ruled out/i }));
    fireEvent.click(screen.getByRole("button", { name: /proceed anyway/i }));
    expect(screen.getByText(/Proceeding in 10s/)).toBeInTheDocument();

    rerender(<WorkflowCards options={options} onExecute={onExecute} selectBlocked />);
    expect(screen.queryByText(/Proceeding in/)).not.toBeInTheDocument();

    act(() => { vi.advanceTimersByTime(15000); });
    expect(onExecute).not.toHaveBeenCalled();
  });

  // CodeRabbit 4962342099 (round-1, vs 36757bc): while a workflow selection
  // is PENDING for this card's RR, both escape hatches and the escalation
  // form submit are disabled/inert — a pending selection owns the decision
  // window and must not race a kubernaut_complete_no_action dispatch. A
  // blocked selection alone (selectBlocked, terminal/lost RR) leaves the
  // escape hatches available per the merge-base contract.
  // Control objectives: FedRAMP AU-2/AU-3 (one decision record per RR);
  // WCAG 4.1.2 (the disabled state reflects the real in-flight request).
  it("UT-CONSOLE-WORKFLOW-SELECTION-PENDING: escape hatches disable during a pending selection and stay enabled when only select-blocked", () => {
    const onDismiss = vi.fn();
    const onEscalate = vi.fn();

    // Pending selection: both escape hatches disabled.
    const pending = render(
      <WorkflowCards options={[]} onDismiss={onDismiss} onEscalate={onEscalate} selectionPending />,
    );
    expect(screen.getByRole("button", { name: "No action needed" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Escalate to team" })).toBeDisabled();
    pending.unmount();

    // Select-blocked alone (no pending decision): escape hatches available.
    const blocked = render(
      <WorkflowCards options={[]} onDismiss={onDismiss} onEscalate={onEscalate} selectBlocked />,
    );
    expect(screen.getByRole("button", { name: "No action needed" })).toBeEnabled();
    expect(screen.getByRole("button", { name: "Escalate to team" })).toBeEnabled();
    blocked.unmount();

    // The escalation form opened BEFORE the selection became pending: the
    // submit button and the Enter handler stay inert while pending
    // (defense-in-depth — the card-side disable cannot close an open form).
    const form = render(
      <WorkflowCards options={[]} onDismiss={onDismiss} onEscalate={onEscalate} />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Escalate to team" }));
    const reasonInput = screen.getByRole("textbox", { name: "Escalation reason" });
    fireEvent.change(reasonInput, { target: { value: "why not" } });
    form.rerender(
      <WorkflowCards options={[]} onDismiss={onDismiss} onEscalate={onEscalate} selectionPending />,
    );
    expect(screen.getByRole("button", { name: "Submit escalation" })).toBeDisabled();
    fireEvent.click(screen.getByRole("button", { name: "Submit escalation" }));
    expect(onEscalate).not.toHaveBeenCalled();
    fireEvent.keyDown(reasonInput, { key: "Enter" });
    expect(onEscalate).not.toHaveBeenCalled();
  });

  // --- Abstain spellings: wire fields abstain to undefined on malformed
  // values. These fixtures pin the render surface: no crash, no "undefined"
  // text or accessible names, and no duplicate React keys.

  describe("#503 abstain render fixtures", () => {
    afterEach(() => {
      vi.restoreAllMocks();
    });

    it("UT-CONSOLE-503-001: an id-bearing recommended card with an abstained name renders clean and stays executable", () => {
      // The hook-level filter (pinned in useChat.stream-arms 005)
      // guarantees every option reaching this component carries an id;
      // the component contract this cell pins is the name-abstain
      // render: no "undefined" text, Execute usable.
      const opts: WorkflowOption[] = [
        { workflowId: "wf-nameless", description: "d", recommended: true },
      ];
      const { container } = render(<WorkflowCards options={opts} onExecute={vi.fn()} />);
      expect(screen.getByText("d")).toBeInTheDocument();
      // Exact accessible name: a reverted `Execute ${name}` template
      // renders "Execute undefined" and fails this assertion (an
      // aria-label leak textContent cannot see).
      expect(screen.getByRole("button", { name: "Execute" })).toBeEnabled();
      expect(container.textContent).not.toContain("undefined");
    });

    it("UT-CONSOLE-503-002: id-bearing ruled-out siblings render with distinct keys and no duplicate-key warnings", () => {
      const spy = vi.spyOn(console, "error").mockImplementation(() => {});
      // One sibling abstains name: keying the map on ANY other field
      // would collide here — only the id keys stay distinct.
      const opts: WorkflowOption[] = [
        { workflowId: "wf-a", ruledOutReason: "reason a", recommended: false },
        { workflowId: "wf-b", ruledOutReason: "reason b", recommended: false },
      ];
      const { container } = render(<WorkflowCards options={opts} onExecute={vi.fn()} />);
      expect(screen.getByTestId("workflow-card-wf-a")).toBeInTheDocument();
      expect(screen.getByTestId("workflow-card-wf-b")).toBeInTheDocument();
      expect(container.textContent).not.toContain("undefined");
      // Duplicate-key warnings surface through console.error; the
      // afterEach restore keeps the spy from leaking on a throw.
      const keyWarnings = spy.mock.calls.filter((c) =>
        String(c[0]).includes("Encountered two children with the same key"),
      );
      expect(keyWarnings).toHaveLength(0);
    });

    it("UT-CONSOLE-503-003: ruled-out option with name and ruledOutReason undefined renders without 'undefined' text", () => {
      const spy = vi.spyOn(console, "error").mockImplementation(() => {});
      const opts: WorkflowOption[] = [
        { workflowId: "wf-x", description: "the description", recommended: false },
      ];
      const { container } = render(<WorkflowCards options={opts} onExecute={vi.fn()} />);
      expect(container.textContent).not.toContain("undefined");
      // Exact accessible name: the abstained name renders the bare
      // " Ruled out" label — a reverted `${opt.name} Ruled out`
      // template leaks "undefined" into the aria-label, which
      // textContent cannot see.
      expect(screen.getByRole("button", { name: "Ruled out" })).toBeInTheDocument();
      // Confirm path renders the fallback reason (also without "undefined").
      fireEvent.click(screen.getByRole("button", { name: "Ruled out" }));
      expect(
        screen.getByText("Not recommended by the Agent for this scenario"),
      ).toBeInTheDocument();
      expect(container.textContent).not.toContain("undefined");
      // The spy exists to FAIL this cell on any React error log, not
      // to swallow one silently.
      expect(spy).not.toHaveBeenCalled();
    });

    it("UT-CONSOLE-503-004: recommended option with a valid parameters record renders the params line", () => {
      const opts: WorkflowOption[] = [
        {
          workflowId: "wf-params",
          name: "with-params",
          recommended: true,
          parameters: { TARGET_RESOURCE_NAME: "app-config" },
        },
      ];
      render(<WorkflowCards options={opts} onExecute={vi.fn()} />);
      expect(screen.getByText(/TARGET_RESOURCE_NAME=app-config/)).toBeInTheDocument();
    });
  });
});
