import { describe, it, expect } from "vitest";
import { render, screen } from "@testing-library/react";
import { VerificationTimer } from "./VerificationTimer";
import type { VerificationStep } from "../hooks/useChat";

describe("VerificationTimer", () => {
  it("UT-CONSOLE-VERIFY-001: renders with data-testid", () => {
    render(<VerificationTimer stabilizationWindow={120} />);
    expect(screen.getByTestId("verification-timer")).toBeInTheDocument();
  });

  it("UT-CONSOLE-VERIFY-002: displays initial countdown text", () => {
    render(<VerificationTimer stabilizationWindow={120} />);
    expect(screen.getByText("2m 0s remaining")).toBeInTheDocument();
  });

  it("UT-CONSOLE-VERIFY-003: progress bar has role=progressbar with aria attributes", () => {
    render(<VerificationTimer stabilizationWindow={60} />);
    const bar = screen.getByRole("progressbar");
    expect(bar).toHaveAttribute("aria-valuemin", "0");
    expect(bar).toHaveAttribute("aria-valuemax", "100");
    expect(bar).toHaveAttribute("aria-valuenow");
    expect(bar).toHaveAttribute("aria-label");
  });

  it("UT-CONSOLE-VERIFY-004: shows 'Verifying stability' label", () => {
    render(<VerificationTimer stabilizationWindow={30} />);
    expect(screen.getByText("Verifying stability")).toBeInTheDocument();
  });

  it("UT-CONSOLE-VERIFY-005: renders verification steps activity log", () => {
    const steps: VerificationStep[] = [
      { step: "stabilization_elapsed", status: "completed", elapsedSeconds: 60, updatedAt: Date.now() },
      { step: "alert_check", status: "in_progress", detail: "Waiting for KubePodCrashLooping to clear", retryCount: 2, elapsedSeconds: 75, updatedAt: Date.now() },
    ];
    render(<VerificationTimer stabilizationWindow={120} steps={steps} />);

    expect(screen.getByTestId("verification-steps")).toBeInTheDocument();
    expect(screen.getByText("Stabilization window")).toBeInTheDocument();
    expect(screen.getByText("Alert decay check")).toBeInTheDocument();
    expect(screen.getByText("Waiting for KubePodCrashLooping to clear")).toBeInTheDocument();
    expect(screen.getByText("retry 2")).toBeInTheDocument();
  });

  it("UT-CONSOLE-VERIFY-006: does not render steps section when steps array is empty", () => {
    render(<VerificationTimer stabilizationWindow={120} steps={[]} />);
    expect(screen.queryByTestId("verification-steps")).not.toBeInTheDocument();
  });

  it("UT-CONSOLE-VERIFY-007: renders completed step with check icon", () => {
    const steps: VerificationStep[] = [
      { step: "health_check", status: "completed", elapsedSeconds: 90, updatedAt: Date.now() },
    ];
    render(<VerificationTimer stabilizationWindow={120} steps={steps} />);
    expect(screen.getByText("Health assessment")).toBeInTheDocument();
  });

  it("UT-CONSOLE-VERIFY-008: renders failed step text", () => {
    const steps: VerificationStep[] = [
      { step: "alert_check", status: "failed", detail: "Alert did not clear within window", elapsedSeconds: 120, updatedAt: Date.now() },
    ];
    render(<VerificationTimer stabilizationWindow={120} steps={steps} />);
    expect(screen.getByText("Alert decay check")).toBeInTheDocument();
  });

  it("UT-CONSOLE-503-001: the two new contract step names render their labels", () => {
    const steps: VerificationStep[] = [
      { step: "metrics_check", status: "completed", elapsedSeconds: 42, updatedAt: Date.now() },
      { step: "phase_transition", status: "failed", detail: "EA phase: Failed", updatedAt: Date.now() },
    ];
    render(<VerificationTimer stabilizationWindow={120} steps={steps} />);
    expect(screen.getByText("Metrics comparison")).toBeInTheDocument();
    expect(screen.getByText("Assessment phase")).toBeInTheDocument();
    expect(screen.getByText("EA phase: Failed")).toBeInTheDocument();
  });

  it("UT-CONSOLE-VERIFY-009: displays elapsed time for each step", () => {
    const steps: VerificationStep[] = [
      { step: "stabilization_elapsed", status: "completed", elapsedSeconds: 45, updatedAt: Date.now() },
    ];
    render(<VerificationTimer stabilizationWindow={120} steps={steps} />);
    expect(screen.getByText("+45s")).toBeInTheDocument();
  });

  it("UT-CONSOLE-VERIFY-010: a future startedAt (backward clock skew) clamps the countdown, aria and bar", () => {
    // #271 CodeRabbit F2: `remaining` used to overshoot the window, so the
    // countdown announced more time than exists and the bar width went
    // negative (browsers drop it, freezing the bar at its last width).
    render(<VerificationTimer stabilizationWindow={120} startedAt={Date.now() + 300_000} />);
    const bar = screen.getByRole("progressbar");
    expect(bar).toHaveAttribute("aria-valuenow", "0");
    expect(bar.querySelector(".kn-progress__bar")).toHaveStyle({ width: "0%" });
    expect(screen.getByText("2m 0s remaining")).toBeInTheDocument();
    expect(screen.queryByText(/^2m [1-9]/)).not.toBeInTheDocument();
  });

  it("UT-CONSOLE-VERIFY-011: a zero-second window reports completion, not a phantom countdown", () => {
    // The `:100` arm of the progress expression: a zero window completes
    // immediately. Under the old unclamped arithmetic a future startedAt made
    // this render a positive countdown on a zero-second window.
    render(<VerificationTimer stabilizationWindow={0} startedAt={Date.now() + 300_000} />);
    expect(screen.getByText("completing...")).toBeInTheDocument();
    expect(screen.getByRole("progressbar")).toHaveAttribute("aria-valuenow", "100");
  });
});
