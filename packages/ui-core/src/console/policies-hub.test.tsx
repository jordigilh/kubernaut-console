// Business-level tests for the #173 Policies & audit hub screen.
//
// Control objectives: the hub links only qualified reads (scope live via
// kubernaut#2584, audit live via #2749), states the policy-context gap
// honestly naming both Rego engines, fails closed without the area grant
// (AC-6 presentation adjunct), and offers no policy test/edit/deploy
// affordance (AU-9).

import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { PoliciesHubScreen } from "./policies-hub";
import { parseConsoleRoute, formatConsoleRoute } from "./routes";

const access = ["policies"] as const;

function renderHub(accessOverride?: readonly ("policies" | "overview")[]) {
  const route = parseConsoleRoute("/policies");
  if (route === null) throw new Error("hub route did not parse");
  const navigate = vi.fn();
  render(<PoliciesHubScreen route={route} access={accessOverride ?? access} navigate={navigate} />);
  return navigate;
}

describe("UT-CONSOLE-173-022: policies hub", () => {
  it("links the live scope and audit reads and states the policy-context gap naming both engines", () => {
    const navigate = renderHub();
    expect(screen.getByRole("heading", { name: "Policies & audit", level: 1 })).toBeInTheDocument();
    const scope = screen.getByRole("link", { name: "Open scope policy" });
    expect(scope).toHaveAttribute("href", formatConsoleRoute("policies.scope"));
    expect(screen.getByRole("link", { name: "Open audit trail" })).toHaveAttribute("href", "/audit");
    expect(screen.getByRole("heading", { name: "Policy context", level: 2 })).toBeInTheDocument();
    expect(screen.getByText(/No upstream policy-context read for the AIAnalysis \(approval\.rego\) and SignalProcessing \(policy\.rego\) engines exists yet/i)).toBeInTheDocument();
    fireEvent.click(scope);
    expect(navigate).toHaveBeenCalledWith("/policies/scope");
  });

  it("fails closed without the policies area grant", () => {
    renderHub(["overview"]);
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
