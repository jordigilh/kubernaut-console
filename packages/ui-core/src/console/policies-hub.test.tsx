// Business-level tests for the #173 Policies & audit hub screen.
//
// Control objectives: the hub links only qualified reads (scope live via
// kubernaut#2584, audit live via #2749, policy context live via
// kubernaut#2772 when the host supplies the read), states the
// policy-context gap honestly naming both Rego engines when it does not,
// fails closed without the area grant (AC-6 presentation adjunct), and
// offers no policy test/edit/deploy affordance (AU-9).

import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { PoliciesHubScreen } from "./policies-hub";
import { parseConsoleRoute, formatConsoleRoute } from "./routes";
import type { PolicyContextReadOutcome } from "./policy-context-read";

const access = ["policies"] as const;

function renderHub(options?: { accessOverride?: readonly ("policies" | "overview")[]; readPolicyContext?: () => Promise<PolicyContextReadOutcome> }) {
  const route = parseConsoleRoute("/policies");
  if (route === null) throw new Error("hub route did not parse");
  const navigate = vi.fn();
  render(<PoliciesHubScreen route={route} access={options?.accessOverride ?? access} navigate={navigate} readPolicyContext={options?.readPolicyContext} />);
  return navigate;
}

describe("UT-CONSOLE-173-022: policies hub", () => {
  it("links the live scope and audit reads and states the policy-context gap naming both engines when no read is wired", () => {
    const navigate = renderHub();
    expect(screen.getByRole("heading", { name: "Policies & audit", level: 1 })).toBeInTheDocument();
    const scope = screen.getByRole("link", { name: "Open scope policy" });
    expect(scope).toHaveAttribute("href", formatConsoleRoute("policies.scope"));
    expect(screen.getByRole("link", { name: "Open audit trail" })).toHaveAttribute("href", "/audit");
    expect(screen.getByRole("heading", { name: "Policy context", level: 2 })).toBeInTheDocument();
    expect(screen.getByText(/The policy-context read for the AIAnalysis \(approval\.rego\) and SignalProcessing \(policy\.rego\) engines is not wired in this host/i)).toBeInTheDocument();
    fireEvent.click(scope);
    expect(navigate).toHaveBeenCalledWith("/policies/scope");
  });

  it("links the policy-context read when the host wires it", () => {
    const navigate = renderHub({ readPolicyContext: () => Promise.resolve({ status: "ready" }) });
    const context = screen.getByRole("link", { name: "Open policy context" });
    expect(context).toHaveAttribute("href", "/policies/approval");
    expect(screen.queryByText(/is not wired in this host/i)).not.toBeInTheDocument();
    fireEvent.click(context);
    expect(navigate).toHaveBeenCalledWith("/policies/approval");
  });

  it("fails closed without the policies area grant", () => {
    renderHub({ accessOverride: ["overview"] });
    expect(screen.getByText(/Access denied/)).toBeInTheDocument();
    expect(screen.queryByRole("link", { name: "Open scope policy" })).not.toBeInTheDocument();
    expect(screen.queryByRole("link", { name: "Open audit trail" })).not.toBeInTheDocument();
  });

  it("is read-only: no policy test/edit/deploy affordances", () => {
    renderHub();
    for (const label of [/^test/i, /^edit/i, /^deploy/i, /^save/i, /^restart/i]) {
      expect(screen.queryByRole("button", { name: label })).not.toBeInTheDocument();
    }
  });

  it("keeps modified link clicks native (new-tab semantics are the browser's)", () => {
    const navigate = renderHub();
    fireEvent.click(screen.getByRole("link", { name: "Open audit trail" }), { metaKey: true });
    expect(navigate).not.toHaveBeenCalled();
  });
});
