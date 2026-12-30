import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, act } from "@testing-library/react";
import { PhaseIndicator } from "./PhaseIndicator";

describe("PhaseIndicator", () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it("UT-PHASE-001: renders null when no phase is set", () => {
    const { container } = render(<PhaseIndicator />);
    expect(container.firstChild).toBeNull();
  });

  it("UT-PHASE-002: renders indicator with correct label for investigation", () => {
    render(<PhaseIndicator phase="investigation" />);
    expect(screen.getByTestId("phase-indicator")).toHaveTextContent("Investigating");
  });

  it("UT-PHASE-003: renders indicator with correct label for remediation", () => {
    render(<PhaseIndicator phase="remediation" />);
    expect(screen.getByTestId("phase-indicator")).toHaveTextContent("Executing");
  });

  it("UT-PHASE-004: renders indicator with correct label for verifying", () => {
    render(<PhaseIndicator phase="verifying" />);
    expect(screen.getByTestId("phase-indicator")).toHaveTextContent("Verifying");
  });

  it("UT-PHASE-005: renders indicator with correct label for complete", () => {
    render(<PhaseIndicator phase="complete" />);
    expect(screen.getByTestId("phase-indicator")).toHaveTextContent("Complete");
  });

  it("UT-PHASE-006: renders indicator with correct label for failed", () => {
    render(<PhaseIndicator phase="failed" />);
    expect(screen.getByTestId("phase-indicator")).toHaveTextContent("Failed");
  });

  it("UT-PHASE-007: red dot for failed phase", () => {
    render(<PhaseIndicator phase="failed" />);
    const dot = screen.getByTestId("phase-dot");
    expect(dot.style.background).toBe("var(--kn-red-400)");
  });

  it("UT-PHASE-008: green dot for investigation phase", () => {
    render(<PhaseIndicator phase="investigation" />);
    const dot = screen.getByTestId("phase-dot");
    expect(dot.style.background).toBe("var(--kn-green-400)");
  });

  it("UT-PHASE-009: pulse class on active phases", () => {
    render(<PhaseIndicator phase="investigation" />);
    const dot = screen.getByTestId("phase-dot");
    expect(dot.className).toContain("kn-pulse");
  });

  it("UT-PHASE-010: no pulse class on terminal phases", () => {
    render(<PhaseIndicator phase="complete" />);
    const dot = screen.getByTestId("phase-dot");
    expect(dot.className).not.toContain("kn-pulse");
  });

  it("UT-PHASE-011: timer increments when isActive is true", () => {
    render(<PhaseIndicator phase="investigation" isActive={true} />);
    expect(screen.queryByTestId("phase-substatus")).toBeNull();

    act(() => { vi.advanceTimersByTime(2000); });
    expect(screen.getByTestId("phase-substatus")).toHaveTextContent("2s");

    act(() => { vi.advanceTimersByTime(60000); });
    expect(screen.getByTestId("phase-substatus")).toHaveTextContent("1m 2s");
  });

  it("UT-PHASE-012: timer freezes when isActive is false", () => {
    const { rerender } = render(<PhaseIndicator phase="investigation" isActive={true} />);

    act(() => { vi.advanceTimersByTime(5000); });
    expect(screen.getByTestId("phase-substatus")).toHaveTextContent("5s");

    rerender(<PhaseIndicator phase="investigation" isActive={false} />);
    act(() => { vi.advanceTimersByTime(10000); });
    expect(screen.getByTestId("phase-substatus")).toHaveTextContent("5s");
  });

  it("UT-PHASE-013: timer resets when phase changes", () => {
    const { rerender } = render(<PhaseIndicator phase="investigation" isActive={true} />);

    act(() => { vi.advanceTimersByTime(5000); });
    expect(screen.getByTestId("phase-substatus")).toHaveTextContent("5s");

    rerender(<PhaseIndicator phase="remediation" isActive={true} />);
    expect(screen.queryByTestId("phase-substatus")).toBeNull();

    act(() => { vi.advanceTimersByTime(3000); });
    expect(screen.getByTestId("phase-substatus")).toHaveTextContent("3s");
  });

  it("UT-PHASE-014: no timer shown for terminal phases", () => {
    render(<PhaseIndicator phase="complete" isActive={true} />);
    act(() => { vi.advanceTimersByTime(5000); });
    expect(screen.queryByTestId("phase-substatus")).toBeNull();
  });

  it("UT-PHASE-015: shows sub-status with EA metadata during verifying", () => {
    render(
      <PhaseIndicator
        phase="verifying"
        isActive={true}
        phaseMetadata={{
          ea_phase: "Stabilizing",
          stabilization_deadline: new Date(Date.now() + 90000).toISOString(),
          started_at: new Date(Date.now()).toISOString(),
        }}
      />
    );

    act(() => { vi.advanceTimersByTime(30000); });
    expect(screen.getByTestId("phase-substatus")).toHaveTextContent("Stabilizing");
    expect(screen.getByTestId("phase-substatus")).toHaveTextContent("30s");
    expect(screen.getByTestId("phase-substatus")).toHaveTextContent("1m 30s");
  });

  it("UT-PHASE-015a: EA phase without a deadline falls back to the elapsed timer", () => {
    render(<PhaseIndicator phase="verifying" isActive={true} phaseMetadata={{ ea_phase: "Assessing" }} />);
    act(() => { vi.advanceTimersByTime(2000); });
    expect(screen.getByTestId("phase-substatus")).toHaveTextContent("Assessing · 2s");
  });

  it("UT-PHASE-015b: unparseable deadline falls back to the elapsed timer", () => {
    render(
      <PhaseIndicator
        phase="verifying"
        isActive={true}
        phaseMetadata={{ ea_phase: "Stabilizing", stabilization_deadline: "not-a-date" }}
      />
    );
    act(() => { vi.advanceTimersByTime(2000); });
    expect(screen.getByTestId("phase-substatus")).toHaveTextContent("Stabilizing · 2s");
  });

  it("UT-PHASE-015c: unparseable started_at falls back to the elapsed timer", () => {
    render(
      <PhaseIndicator
        phase="verifying"
        isActive={true}
        phaseMetadata={{
          ea_phase: "Stabilizing",
          stabilization_deadline: new Date(Date.now() + 90000).toISOString(),
          started_at: "not-a-date",
        }}
      />
    );
    act(() => { vi.advanceTimersByTime(2000); });
    expect(screen.getByTestId("phase-substatus")).toHaveTextContent("Stabilizing · 2s");
  });

  it("UT-PHASE-015d: elapsed time is clamped to the stabilization window", () => {
    render(
      <PhaseIndicator
        phase="verifying"
        isActive={true}
        phaseMetadata={{
          ea_phase: "Stabilizing",
          stabilization_deadline: new Date(Date.now() + 5000).toISOString(),
          started_at: new Date(Date.now()).toISOString(),
        }}
      />
    );
    act(() => { vi.advanceTimersByTime(30000); });
    // 30s elapsed against a 5s window renders as the 5s total, not 30s.
    expect(screen.getByTestId("phase-substatus")).toHaveTextContent("5s / 5s");
  });

  it("UT-PHASE-016: has aria-live polite for accessibility", () => {    render(<PhaseIndicator phase="investigation" />);
    const indicator = screen.getByTestId("phase-indicator");
    expect(indicator).toHaveAttribute("aria-live", "polite");
  });

  // #497: the EA-metadata blind casts. A truthy non-string previously
  // template-coerced into the rendered sub-status ("[object Object] · …");
  // the abstain spelling falls back to the elapsed timer (ASVS V5.1).
  it("UT-CONSOLE-497-006: verifying metadata with truthy non-string EA fields falls back to the elapsed timer", () => {
    render(
      <PhaseIndicator
        phase="verifying"
        isActive={true}
        phaseMetadata={{
          ea_phase: { bad: 1 },
          stabilization_deadline: { bad: 1 },
          started_at: { bad: 1 },
        }}
      />
    );
    act(() => { vi.advanceTimersByTime(2000); });
    const sub = screen.getByTestId("phase-substatus");
    expect(sub).toHaveTextContent("2s");
    expect(sub.textContent).not.toContain("[object Object]");
  });

  it("UT-CONSOLE-497-006b: a valid ea_phase with non-string deadline and started_at renders the elapsed fallback", () => {
    // The abstained deadline skips the parse path entirely — the fallback
    // is the elapsed string, never a coerced "[object Object]".
    render(
      <PhaseIndicator
        phase="verifying"
        isActive={true}
        phaseMetadata={{
          ea_phase: "Stabilizing",
          stabilization_deadline: { bad: 1 },
          started_at: { bad: 1 },
        }}
      />
    );
    act(() => { vi.advanceTimersByTime(2000); });
    expect(screen.getByTestId("phase-substatus")).toHaveTextContent("Stabilizing · 2s");
  });

  it("UT-CONSOLE-497-006c: a valid deadline with a non-string started_at keeps the elapsed fallback (the normalized parse path)", () => {
    // With a valid deadline the parse path RUNS: the abstained started_at
    // cannot produce a start instant, so the window total stays undefined
    // and the fallback renders — never NaN.
    render(
      <PhaseIndicator
        phase="verifying"
        isActive={true}
        phaseMetadata={{
          ea_phase: "Stabilizing",
          stabilization_deadline: new Date(Date.now() + 90000).toISOString(),
          started_at: { bad: 1 },
        }}
      />
    );
    act(() => { vi.advanceTimersByTime(2000); });
    expect(screen.getByTestId("phase-substatus")).toHaveTextContent("Stabilizing · 2s");
    expect(screen.getByTestId("phase-substatus").textContent).not.toContain("NaN");
  });

  it("UT-CONSOLE-497-006d: empty-string EA fields abstain — the elapsed fallback renders (the boundary)", () => {
    // asNullableString abstains "" exactly like a truthy non-string; the
    // old cast treated a truthy non-empty string as present, so the empty
    // string is the near-miss shape this pins.
    render(
      <PhaseIndicator
        phase="verifying"
        isActive={true}
        phaseMetadata={{ ea_phase: "", stabilization_deadline: "", started_at: "" }}
      />
    );
    act(() => { vi.advanceTimersByTime(2000); });
    const sub = screen.getByTestId("phase-substatus");
    expect(sub).toHaveTextContent("2s");
    expect(sub.textContent).not.toContain("Stabilizing");
  });

  it("UT-CONSOLE-497-006e: numeric deadline/started_at abstain — the elapsed-only form, never the windowed form", () => {
    // Discriminating vs the old blind cast: with a POSITIVE numeric
    // window (start 1749999990000, deadline 1750000000000), the old code
    // parsed both numbers into a windowed total and rendered
    // 'Stabilizing · elapsed / total'; the abstain renders elapsed-only.
    render(
      <PhaseIndicator
        phase="verifying"
        isActive={true}
        phaseMetadata={{
          ea_phase: "Stabilizing",
          stabilization_deadline: 1750000000000,
          started_at: 1749999990000,
        }}
      />
    );
    act(() => { vi.advanceTimersByTime(2000); });
    const sub = screen.getByTestId("phase-substatus");
    expect(sub).toHaveTextContent("Stabilizing · 2s");
    expect(sub.textContent).not.toMatch(/\/\s*\d/);
  });
});
