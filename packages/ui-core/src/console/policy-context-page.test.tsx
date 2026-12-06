// Business-level tests for the #173 policy-context screen
// (route policies.context, kubernaut#2772/DD-AF-021 read).
//
// Control objectives: honest state reporting for every read state (loading,
// ready, empty, partial, stale, unavailable + retry, forbidden — AC-6),
// read-only presentation (no policy test/edit/deploy — AU-9/CM-5), the
// capped Rego disclosure shown read-only with an honest truncation notice,
// threshold displayed as value + unit only, historical evaluation kept
// separate from deployed policy, case links navigating the console route
// (least-privilege: the audit read enforces its own capability), and the
// persona-scoping honesty note (DD-AF-021).

import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { PolicyContextScreen } from "./policy-context-page";
import { parseConsoleRoute } from "./routes";
import type { PolicyContextData, PolicyContextReadOutcome } from "./policy-context-read";

const access = ["policies", "administration"] as const;
const RFC3339 = "2026-12-05T12:00:00Z";
const REVISION = `sha256:${"a".repeat(64)}`;

function aiEngine(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    type: "aiAnalysis",
    configMapName: "kubernaut-policies",
    configMapKey: "approval.rego",
    revision: REVISION,
    revisionSource: "configMap-content",
    updatedAt: RFC3339,
    updatedAtSource: "managedFields",
    threshold: { value: 0.8, source: "runtime-config", kind: "rego-approval" },
    health: { status: "healthy", source: "status.approval", observedAt: RFC3339 },
    source: "package main\n",
    sourceTruncated: false,
    recentEvaluations: [{ source: "AIAnalysis", observedAt: RFC3339, policyHash: REVISION, matchedRules: ["allow"], decision: "auto-execute", caseId: "rr-demo-01", caseLink: "/api/v1/console/audit/lifecycle?correlation_id=rr-demo-01" }],
    ...overrides,
  };
}

function spEngine(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    type: "signalProcessing",
    configMapName: "kubernaut-policies",
    configMapKey: "policy.rego",
    revision: REVISION,
    revisionSource: "configMap-content",
    health: { status: "unknown", source: "not-recorded" },
    source: "package main\n",
    sourceTruncated: false,
    recentEvaluations: [],
    ...overrides,
  };
}

function readyData(engines?: Record<string, unknown>[]): PolicyContextData {
  return {
    engines: (engines ?? [aiEngine(), spEngine()]) as PolicyContextData["engines"],
    observedAt: RFC3339,
    freshness: { state: "fresh", asOf: RFC3339 },
    completeness: "complete",
  };
}

function renderScreen(options?: { accessOverride?: readonly string[]; read?: () => Promise<PolicyContextReadOutcome> }) {
  const route = parseConsoleRoute("/policies/context");
  if (route === null) throw new Error("route did not parse");
  const navigate = vi.fn();
  render(<PolicyContextScreen route={route} access={(options?.accessOverride ?? access) as typeof access} navigate={navigate} readPolicyContext={options?.read} />);
  return navigate;
}

describe("UT-CONSOLE-173-PC-SCREEN: policy-context screen", () => {
  it("renders loading before the read resolves", () => {
    renderScreen({ read: () => new Promise(() => { /* never */ }) });
    expect(screen.getByText(/Policy-context read: Loading/i)).toBeInTheDocument();
  });

  it("fails closed without the policies area grant", () => {
    renderScreen({ accessOverride: ["overview"], read: () => Promise.resolve({ status: "ready", data: readyData() }) });
    expect(screen.getByText(/Policy-context read: Access denied/i)).toBeInTheDocument();
    expect(screen.queryByText(/AIAnalysis/)).not.toBeInTheDocument();
  });

  it("renders both engines with provenance, threshold-as-value-unit and health honestly", async () => {
    renderScreen({ read: () => Promise.resolve({ status: "ready", data: readyData() }) });
    await waitFor(() => expect(screen.getByText("Source: policy-configmaps · Observed: " + RFC3339)).toBeInTheDocument());
    expect(screen.getByRole("heading", { name: "Policy context", level: 1 })).toBeInTheDocument();
    expect(screen.getByRole("heading", { name: /AIAnalysis \(approval\.rego\)/i, level: 2 })).toBeInTheDocument();
    expect(screen.getByRole("heading", { name: /SignalProcessing \(policy\.rego\)/i, level: 2 })).toBeInTheDocument();
    expect(screen.getAllByText(`ConfigMap revision: ${REVISION}`)).toHaveLength(2);
    expect(screen.getByText("Threshold: 0.8 · confidence")).toBeInTheDocument();
    expect(screen.getAllByText("Threshold: Not applicable — this engine has no approval threshold.")).toHaveLength(1);
    expect(screen.getByText(/Health: unknown — never treated as healthy/i)).toBeInTheDocument();
    expect(screen.getByText("Source: policy-configmaps · Observed: " + RFC3339)).toBeInTheDocument();
    // Schema constants never appear as screen copy.
    expect(screen.queryByText("runtime-config")).not.toBeInTheDocument();
  });

  it("keeps unknown threshold, update time and health unknown", async () => {
    const data = readyData([aiEngine({ threshold: undefined, updatedAt: undefined, updatedAtSource: undefined, health: { status: "unknown", source: "not-recorded" } }), spEngine()]);
    renderScreen({ read: () => Promise.resolve({ status: "ready", data }) });
    await waitFor(() => expect(screen.getByText("Threshold: Unknown")).toBeInTheDocument());
    expect(screen.getAllByText(/Updated: Unknown \(source: not recorded\)/i).length).toBeGreaterThan(0);
  });

  it("discloses the Rego source read-only with an honest truncation notice", async () => {
    const data = readyData([aiEngine({ sourceTruncated: true }), spEngine()]);
    renderScreen({ read: () => Promise.resolve({ status: "ready", data }) });
    await waitFor(() => expect(screen.getByText("Source: policy-configmaps · Observed: " + RFC3339)).toBeInTheDocument());
    fireEvent.click(screen.getAllByText("Show policy source (read-only)")[0]);
    expect(screen.getByText(/longer than the disclosure cap; this view is truncated/i)).toBeInTheDocument();
    expect(screen.getAllByText(/Policy source is read-only; no test, edit or deploy exists on this screen/i)).toHaveLength(2);
  });

  it("lists recorded evaluations with case links navigating the console audit route", async () => {
    const navigate = renderScreen({ read: () => Promise.resolve({ status: "ready", data: readyData() }) });
    await waitFor(() => expect(screen.getByText(/Historical evaluation is recorded evidence, not the deployed policy/i)).toBeInTheDocument());
    const caseLink = screen.getByRole("link", { name: "rr-demo-01" });
    expect(caseLink).toHaveAttribute("href", "/audit?correlation=rr-demo-01");
    expect(screen.getByText(/Authorized case link: \/api\/v1\/console\/audit\/lifecycle/)).toBeInTheDocument();
    fireEvent.click(caseLink);
    expect(navigate).toHaveBeenCalledWith("/audit?correlation=rr-demo-01");
  });

  it("states the SP engine's absent evaluations as an engine property, not an error", async () => {
    renderScreen({ read: () => Promise.resolve({ status: "ready", data: readyData() }) });
    await waitFor(() => expect(screen.getByText(/No recorded evaluations supplied — this engine does not persist evaluation fields/i)).toBeInTheDocument());
  });

  it("keeps the persona-scoping honesty note visible with data", async () => {
    renderScreen({ read: () => Promise.resolve({ status: "ready", data: readyData() }) });
    await waitFor(() => expect(screen.getByText(/Visibility is scoped by the policy-context capability, not per user/i)).toBeInTheDocument());
  });

  it.each([["partial", /Policy-context read: Partial/i], ["stale", /Policy-context read: Stale/i], ["empty", /Policy-context read: No results/i]] as const)("renders the %s state honestly", async (status, text) => {
      renderScreen({ read: () => Promise.resolve({ status, data: status === "empty" ? undefined : readyData() }) });
      await waitFor(() => expect(screen.getByText(text)).toBeInTheDocument());
    });

  it("offers an explicit retry from the unavailable state", async () => {
    const read = vi.fn()
      .mockResolvedValueOnce({ status: "unavailable", message: "Policy-context read unavailable." })
      .mockResolvedValueOnce({ status: "ready", data: readyData() });
    renderScreen({ read: read as () => Promise<PolicyContextReadOutcome> });
    await waitFor(() => expect(screen.getByText(/Policy-context read: Unavailable/i)).toBeInTheDocument());
    fireEvent.click(screen.getByRole("button", { name: /Retry Policy-context read/i }));
    await waitFor(() => expect(screen.getByText("Source: policy-configmaps · Observed: " + RFC3339)).toBeInTheDocument());
    expect(read).toHaveBeenCalledTimes(2);
  });

  it("fails closed when the read throws", async () => {
    renderScreen({ read: () => Promise.reject(new Error("boom")) });
    await waitFor(() => expect(screen.getByText(/Policy-context read: Unavailable/i)).toBeInTheDocument());
  });

  it("renders a read identity change as loading, never the previous outcome", async () => {
    const route = parseConsoleRoute("/policies/context");
    if (route === null) throw new Error("route did not parse");
    const navigate = vi.fn();
    const first = () => Promise.resolve({ status: "ready", data: readyData() } as PolicyContextReadOutcome);
    const view = render(<PolicyContextScreen route={route} access={access} navigate={navigate} readPolicyContext={first} />);
    await waitFor(() => expect(screen.getByText("Source: policy-configmaps · Observed: " + RFC3339)).toBeInTheDocument());
    // A changed read identity (host rewiring) must not show the old outcome.
    const second = () => new Promise<PolicyContextReadOutcome>(() => {
      // never resolves
    });
    view.rerender(<PolicyContextScreen route={route} access={access} navigate={navigate} readPolicyContext={second} />);
    expect(screen.getByText(/Policy-context read: Loading/i)).toBeInTheDocument();
    expect(screen.queryByText(/Source: policy-configmaps/)).not.toBeInTheDocument();
  });

  it("is read-only: no policy test/edit/deploy/save/restart affordances", async () => {
    renderScreen({ read: () => Promise.resolve({ status: "ready", data: readyData() }) });
    await waitFor(() => expect(screen.getByText("Source: policy-configmaps · Observed: " + RFC3339)).toBeInTheDocument());
    for (const label of [/^test/i, /^edit/i, /^deploy/i, /^save/i, /^restart/i]) {
      expect(screen.queryByRole("button", { name: label })).not.toBeInTheDocument();
    }
  });

  it("keeps modified case-link clicks native (new-tab semantics are the browser's)", async () => {
    const navigate = renderScreen({ read: () => Promise.resolve({ status: "ready", data: readyData() }) });
    await waitFor(() => expect(screen.getByRole("link", { name: "rr-demo-01" })).toBeInTheDocument());
    for (const modifiers of [{ metaKey: true }, { ctrlKey: true }, { shiftKey: true }, { altKey: true }]) {
      fireEvent.click(screen.getByRole("link", { name: "rr-demo-01" }), modifiers);
      fireEvent.click(screen.getByRole("link", { name: "Back to policies" }), modifiers);
    }
    expect(navigate).not.toHaveBeenCalled();
  });

  it("settles to the honest unavailable state when the reader is absent, including after a successful read", async () => {
    const route = parseConsoleRoute("/policies/context");
    if (route === null) throw new Error("route did not parse");
    const first = () => Promise.resolve({ status: "ready", data: readyData() } as PolicyContextReadOutcome);
    const view = render(<PolicyContextScreen route={route} access={access} navigate={vi.fn()} readPolicyContext={first} />);
    await waitFor(() => expect(screen.getByText("Source: policy-configmaps · Observed: " + RFC3339)).toBeInTheDocument());
    view.rerender(<PolicyContextScreen route={route} access={access} navigate={vi.fn()} />);
    expect(screen.getByText(/Policy-context read: Unavailable/i)).toBeInTheDocument();
    expect(screen.getByText(/The policy-context read is not wired in this host/i)).toBeInTheDocument();
    // No retry affordance without a reader to retry.
    expect(screen.queryByRole("button", { name: /Retry Policy-context read/i })).not.toBeInTheDocument();
    expect(screen.queryByText(/Source: policy-configmaps/)).not.toBeInTheDocument();
  });

  it("fails closed when the reader throws synchronously", async () => {
    renderScreen({ read: (() => { throw new Error("sync boom"); }) as () => Promise<PolicyContextReadOutcome> });
    await waitFor(() => expect(screen.getByText(/Policy-context read: Unavailable/i)).toBeInTheDocument());
  });

  it("renders an evaluation without a case reference without fabricating a link", async () => {
    const data = readyData([aiEngine({ recentEvaluations: [{ source: "AIAnalysis", observedAt: RFC3339, matchedRules: [] }] }), spEngine()]);
    renderScreen({ read: () => Promise.resolve({ status: "ready", data }) });
    await waitFor(() => expect(screen.getByText("Matched rules: None recorded")).toBeInTheDocument());
    expect(screen.queryByRole("link", { name: /rr-demo/i })).not.toBeInTheDocument();
    expect(screen.queryByText(/Authorized case link:/i)).not.toBeInTheDocument();
  });
});
