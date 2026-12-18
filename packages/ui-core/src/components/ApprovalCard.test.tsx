import { render, screen, fireEvent, waitFor, act } from "@testing-library/react";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { ApprovalCard } from "./ApprovalCard";
import type { ApprovalRequest, ApprovalResolution } from "../hooks/useChat";

const baseRequest: ApprovalRequest = {
  name: "rar-rr-gitops-drift-abc123",
  namespace: "kubernaut-system",
  remediationRequestName: "rr-gitops-drift-abc123",
  confidence: 0.72,
  confidenceLevel: "Medium",
  reason: "Production namespace requires human approval per policy",
  whyApprovalRequired: "Rego policy matched: production-ns-require-approval",
  investigationSummary: "ConfigMap modified outside GitOps pipeline",
  evidenceCollected: ["ArgoCD detected out-of-sync", "ConfigMap sha256 differs from git HEAD"],
  requiredBy: new Date(Date.now() + 3600_000).toISOString(),
};

// AC-6: Least Privilege — approval card renders structured remediation gate
describe("AC-6: ApprovalCard component", () => {
  const onApprove = vi.fn();
  const onDecline = vi.fn();

  beforeEach(() => {
    vi.useFakeTimers();
    onApprove.mockClear();
    onDecline.mockClear();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("UT-CONSOLE-APPROVAL-001: renders confidence badge with level and numeric score", () => {
    render(
      <ApprovalCard request={baseRequest} onApprove={onApprove} onDecline={onDecline} userName="admin" />
    );

    expect(screen.getByText("Medium")).toBeInTheDocument();
    expect(screen.getByText("72%")).toBeInTheDocument();
  });

  it("UT-CONSOLE-APPROVAL-002: renders reason and evidence collected", () => {
    render(
      <ApprovalCard request={baseRequest} onApprove={onApprove} onDecline={onDecline} userName="admin" />
    );

    expect(screen.getByText(/Production namespace requires human approval/)).toBeInTheDocument();
    expect(screen.getByText(/ArgoCD detected out-of-sync/)).toBeInTheDocument();
    expect(screen.getByText(/ConfigMap sha256 differs from git HEAD/)).toBeInTheDocument();
  });

  it("UT-CONSOLE-APPROVAL-003: displays countdown timer from requiredBy", () => {
    render(
      <ApprovalCard request={baseRequest} onApprove={onApprove} onDecline={onDecline} userName="admin" />
    );

    expect(screen.getByTestId("approval-countdown")).toBeInTheDocument();
  });

  it("UT-CONSOLE-APPROVAL-004: calls onApprove when Approve button clicked", async () => {
    vi.useRealTimers();
    render(
      <ApprovalCard request={baseRequest} onApprove={onApprove} onDecline={onDecline} userName="admin" />
    );

    const approveBtn = screen.getByRole("button", { name: /approve/i });
    fireEvent.click(approveBtn);

    await waitFor(() => {
      expect(onApprove).toHaveBeenCalledTimes(1);
    });
  });

  it("UT-CONSOLE-APPROVAL-005: calls onDecline when Decline button clicked", async () => {
    vi.useRealTimers();
    render(
      <ApprovalCard request={baseRequest} onApprove={onApprove} onDecline={onDecline} userName="admin" />
    );

    const declineBtn = screen.getByRole("button", { name: /decline/i });
    fireEvent.click(declineBtn);

    await waitFor(() => {
      expect(onDecline).toHaveBeenCalledTimes(1);
    });
  });

  it("UT-CONSOLE-APPROVAL-006: disables buttons when resolution is provided (already decided)", () => {
    const resolution: ApprovalResolution = {
      name: "rar-rr-gitops-drift-abc123",
      decision: "Approved",
      decidedBy: "jane.doe@acme.com",
      decidedAt: "2026-06-11T15:50:00Z",
    };

    render(
      <ApprovalCard
        request={baseRequest}
        resolution={resolution}
        onApprove={onApprove}
        onDecline={onDecline}
        userName="admin"
      />
    );

    const approveBtn = screen.getByRole("button", { name: /approve/i });
    const declineBtn = screen.getByRole("button", { name: /decline/i });
    expect(approveBtn).toBeDisabled();
    expect(declineBtn).toBeDisabled();
    expect(screen.getByText(/Approved/)).toBeInTheDocument();
    expect(screen.getByText(/jane.doe@acme.com/)).toBeInTheDocument();
  });

  it("UT-CONSOLE-APPROVAL-007: shows policy evaluation when present", () => {
    const reqWithPolicy: ApprovalRequest = {
      ...baseRequest,
      policyEvaluation: {
        policyName: "production-ns-approval",
        matchedRules: ["require-human-for-prod", "confidence-below-0.9"],
        decision: "RequireApproval",
      },
    };

    render(
      <ApprovalCard request={reqWithPolicy} onApprove={onApprove} onDecline={onDecline} userName="admin" />
    );

    expect(screen.getByText(/production-ns-approval/)).toBeInTheDocument();
    expect(screen.getByText(/require-human-for-prod/)).toBeInTheDocument();
  });

  it("UT-CONSOLE-APPROVAL-008: shows expired state when requiredBy is in the past", () => {
    const expiredRequest: ApprovalRequest = {
      ...baseRequest,
      requiredBy: new Date(Date.now() - 60_000).toISOString(),
    };

    render(
      <ApprovalCard request={expiredRequest} onApprove={onApprove} onDecline={onDecline} userName="admin" />
    );

    expect(screen.getByText(/expired/i)).toBeInTheDocument();
  });

  // AU-2: Reason field renders with pre-filled username
  it("UT-CONSOLE-APPROVAL-009: renders editable reason field pre-filled with username", () => {
    render(
      <ApprovalCard request={baseRequest} onApprove={onApprove} onDecline={onDecline} userName="jane.doe" />
    );

    const reasonInput = screen.getByLabelText("Reason");
    expect(reasonInput).toHaveValue("Reviewed by jane.doe");
  });

  // AU-2: Edited reason is passed to onApprove callback
  it("UT-CONSOLE-APPROVAL-010: passes edited reason to onApprove callback", async () => {
    vi.useRealTimers();
    render(
      <ApprovalCard request={baseRequest} onApprove={onApprove} onDecline={onDecline} userName="admin" />
    );

    const reasonInput = screen.getByLabelText("Reason");
    fireEvent.change(reasonInput, { target: { value: "Emergency fix approved" } });

    const approveBtn = screen.getByRole("button", { name: /approve/i });
    fireEvent.click(approveBtn);

    await waitFor(() => {
      expect(onApprove).toHaveBeenCalledWith("Emergency fix approved");
    });
  });

  // AC-6: Decline passes reason to onDecline
  it("UT-CONSOLE-APPROVAL-011: passes reason to onDecline callback", async () => {
    vi.useRealTimers();
    render(
      <ApprovalCard request={baseRequest} onApprove={onApprove} onDecline={onDecline} userName="admin" />
    );

    const reasonInput = screen.getByLabelText("Reason");
    fireEvent.change(reasonInput, { target: { value: "Risk too high" } });

    const declineBtn = screen.getByRole("button", { name: /decline/i });
    fireEvent.click(declineBtn);

    await waitFor(() => {
      expect(onDecline).toHaveBeenCalledWith("Risk too high");
    });
  });

  // Regression for kubernaut #2061/#2064 decline-path re-validation
  // (2026-08-10): declining *without* first editing the shared reason field
  // must never send approval-flavored text as the rejection reason — the
  // field's pre-filled default has to stay decision-neutral since it feeds
  // whichever button (Approve or Decline) actually gets clicked.
  it("UT-CONSOLE-APPROVAL-012: declining without editing the reason field never sends approval-flavored text", async () => {
    vi.useRealTimers();
    render(
      <ApprovalCard request={baseRequest} onApprove={onApprove} onDecline={onDecline} userName="jane.doe" />
    );

    const declineBtn = screen.getByRole("button", { name: /decline/i });
    fireEvent.click(declineBtn);

    await waitFor(() => {
      expect(onDecline).toHaveBeenCalledTimes(1);
    });
    const [reasonSent] = onDecline.mock.calls[0] as [string];
    expect(reasonSent).not.toMatch(/approved/i);
  });

  // #180 / kubernaut #2586: when a confidence breakdown is supplied it
  // REPLACES the legacy single-confidence labels and keeps RCA and
  // workflow-selection confidence separately labeled. Missing RCA confidence
  // is unknown, not 0%.
  it("UT-CONSOLE-APPROVAL-013: renders labeled RCA and workflow confidences instead of the legacy unlabeled score", () => {
    render(
      <ApprovalCard
        request={baseRequest}
        onApprove={onApprove}
        onDecline={onDecline}
        userName="admin"
        confidenceBreakdown={{ workflowConfidence: 0.9, rcaConfidence: 0.42, level: "High" }}
      />
    );

    expect(screen.getByText("RCA: 42%")).toBeInTheDocument();
    expect(screen.getByText("Workflow: 90%")).toBeInTheDocument();
    // the level qualifies workflow selection, never RCA confidence
    const levelLabel = screen.getByTitle("Qualifies workflow-selection confidence");
    expect(levelLabel).toHaveTextContent("High");
    expect(levelLabel.className).toContain("kn-badge--green");
    // legacy unlabeled confidence labels are replaced, not supplemented
    expect(screen.queryByText("72%")).not.toBeInTheDocument();
    expect(screen.queryByText("Medium")).not.toBeInTheDocument();
  });

  it("UT-CONSOLE-APPROVAL-014: keeps missing RCA confidence distinct from an explicit zero", () => {
    const { rerender } = render(
      <ApprovalCard
        request={baseRequest}
        onApprove={onApprove}
        onDecline={onDecline}
        userName="admin"
        confidenceBreakdown={{ workflowConfidence: 0.76, rcaConfidence: null, level: "Medium" }}
      />
    );

    expect(screen.getByText("RCA: Unknown")).toBeInTheDocument();
    expect(screen.queryByText("RCA: 0%")).not.toBeInTheDocument();

    rerender(
      <ApprovalCard
        request={baseRequest}
        onApprove={onApprove}
        onDecline={onDecline}
        userName="admin"
        confidenceBreakdown={{ workflowConfidence: 0.88, rcaConfidence: 0, level: "High" }}
      />
    );

    expect(screen.getByText("RCA: 0%")).toBeInTheDocument();
    expect(screen.queryByText("RCA: Unknown")).not.toBeInTheDocument();
  });

  it("UT-CONSOLE-APPROVAL-015: falls back to the legacy single-confidence labels when no breakdown is supplied", () => {
    render(
      <ApprovalCard request={baseRequest} onApprove={onApprove} onDecline={onDecline} userName="admin" />
    );

    expect(screen.getByText("Medium")).toBeInTheDocument();
    expect(screen.getByText("72%")).toBeInTheDocument();
  });

  it("UT-CONSOLE-APPROVAL-016: renders an unrecognized level with the neutral fallback instead of fabricating a severity color", () => {
    render(
      <ApprovalCard
        request={baseRequest}
        onApprove={onApprove}
        onDecline={onDecline}
        userName="admin"
        confidenceBreakdown={{ workflowConfidence: 0.9, rcaConfidence: 0.42, level: "Unrecognized" }}
      />
    );

    const levelLabel = screen.getByTitle("Qualifies workflow-selection confidence");
    expect(levelLabel).toHaveTextContent("Unrecognized");
    // unmapped level renders without a borrowed severity color class (grey is the neutral default)
    for (const severity of ["kn-badge--green", "kn-badge--red", "kn-badge--orange", "kn-badge--yellow"]) {
      expect(levelLabel.className).not.toContain(severity);
    }
  });

  // Control objectives: FedRAMP AU-2/AU-3, OWASP ASVS V4.1.1. Follow-up to
  // CodeRabbit 4973276697 (approval sibling): an owner REFUSAL (missing or
  // stale reviewed-content binding, backend rejection — nothing dispatched)
  // returns false and must release the card's `submitted` latch so the
  // operator can decide again; `undefined` (in-flight guard / stale-fence
  // discard where the approve may have recorded server-side) keeps it, and
  // a handler REJECTION releases it.
  it("UT-CONSOLE-APPROVAL-017: a refused decision releases the submitted latch — a keep-latch resolution keeps it", async () => {
    // Refused: Approve resolves false → the card stays decidable.
    const refuseApprove = vi.fn(() => Promise.resolve(false));
    const refused = render(
      <ApprovalCard request={baseRequest} onApprove={refuseApprove} onDecline={vi.fn()} userName="admin" />,
    );
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Approve" })); });
    expect(refuseApprove).toHaveBeenCalledTimes(1);
    expect(screen.getByRole("button", { name: "Approve" })).toBeEnabled();
    expect(screen.getByRole("button", { name: "Decline" })).toBeEnabled();
    refused.unmount();

    // Handler resolves undefined — the union's "keep the latch" member.
    // The real owner's undefined means an in-flight guard or a
    // stale-fence discard (the approve may have recorded server-side);
    // this cell exercises only the card-side release/keep semantics for
    // that value, whatever its producer.
    const keepLatchDecline = vi.fn(() => undefined);
    render(
      <ApprovalCard request={baseRequest} onApprove={vi.fn()} onDecline={keepLatchDecline} userName="admin" />,
    );
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Decline" })); });
    expect(keepLatchDecline).toHaveBeenCalledTimes(1);
    expect(screen.getByRole("button", { name: "Approve" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Decline" })).toBeDisabled();
  });

  // 4973276697 sibling, handler-rejection release: a transport error must
  // not dead-end the card either.
  it("UT-CONSOLE-APPROVAL-018: a rejected decision handler releases the submitted latch", async () => {
    // Rejected after the call (async handler).
    const rejector = vi.fn(() => Promise.reject(new Error("transport")));
    const asyncReject = render(
      <ApprovalCard request={baseRequest} onApprove={rejector} onDecline={vi.fn()} userName="admin" />,
    );
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Approve" })); });
    expect(rejector).toHaveBeenCalledTimes(1);
    expect(screen.getByRole("button", { name: "Approve" })).toBeEnabled();
    expect(screen.getByRole("button", { name: "Decline" })).toBeEnabled();
    asyncReject.unmount();

    // Thrown synchronously (round-5: the throw must land in the rejection
    // handler, not propagate out of the click and strand the latch).
    const thrower = vi.fn(() => { throw new Error("sync wiring bug"); });
    render(
      <ApprovalCard request={baseRequest} onApprove={thrower} onDecline={vi.fn()} userName="admin" />,
    );
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Approve" })); });
    expect(thrower).toHaveBeenCalledTimes(1);
    expect(screen.getByRole("button", { name: "Approve" })).toBeEnabled();
    expect(screen.getByRole("button", { name: "Decline" })).toBeEnabled();
  });

  // CodeRabbit 4982606515 (PR #385): while a decision is pending, the
  // countdown interval is paused — releasing the latch must RECALCULATE
  // the deadline first, so an expired request never briefly re-enables
  // both buttons. Control objectives: WCAG 4.1.2, FedRAMP AU-2/AU-3.
  it("UT-CONSOLE-APPROVAL-019: an expired-while-pending refusal keeps both buttons disabled — an unexpired one stays retryable", async () => {
    // Leg 1 (resolve-false leg, expired): the handler stays pending past
    // requiredBy, then refuses.
    let resolveHandler: ((v: false) => void) | undefined;
    const expiring = { ...baseRequest, requiredBy: new Date(Date.now() + 3_600_000).toISOString() };
    const first = render(
      <ApprovalCard request={expiring} onApprove={() => new Promise<boolean>((resolve) => { resolveHandler = resolve; })} onDecline={vi.fn()} userName="admin" />,
    );
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Approve" })); });
    expect(screen.getByRole("button", { name: "Approve" })).toBeDisabled();
    // The deadline passes while the decision is pending (the countdown
    // interval is paused by `submitted`).
    await act(async () => { vi.advanceTimersByTime(7_200_000); });
    await act(async () => { resolveHandler?.(false); await Promise.resolve(); });
    // Recalculated on release: the request is expired — still disabled.
    expect(screen.getByRole("button", { name: "Approve" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Decline" })).toBeDisabled();
    first.unmount();

    // Leg 2 (rejection leg, expired): same shape, handler rejects. (The
    // 5s rejection timer fires during the FIRST 7.2M advance — the second
    // advance is a microtask flush, not a wait.)
    const rejecting = { ...baseRequest, requiredBy: new Date(Date.now() + 3_600_000).toISOString() };
    const second = render(
      <ApprovalCard request={rejecting} onApprove={() => new Promise<boolean>((_, reject) => { setTimeout(() => reject(new Error("late transport")), 5_000); })} onDecline={vi.fn()} userName="admin" />,
    );
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Approve" })); });
    await act(async () => { vi.advanceTimersByTime(7_200_000); });
    await act(async () => { await Promise.resolve(); });
    expect(screen.getByRole("button", { name: "Approve" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Decline" })).toBeDisabled();
    second.unmount();

    // Leg 3 (unexpired refusal — retryable): the recalculated deadline is
    // still in the future, so the release re-enables both buttons.
    const live = { ...baseRequest, requiredBy: new Date(Date.now() + 3_600_000).toISOString() };
    render(
      <ApprovalCard request={live} onApprove={vi.fn(() => Promise.resolve(false))} onDecline={vi.fn(() => Promise.resolve(false))} userName="admin" />,
    );
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Approve" })); });
    await act(async () => { await Promise.resolve(); });
    expect(screen.getByRole("button", { name: "Approve" })).toBeEnabled();
    expect(screen.getByRole("button", { name: "Decline" })).toBeEnabled();
  });
});
