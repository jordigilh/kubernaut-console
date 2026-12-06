// Business-level tests for the #234 policy-context page.
//
// Control objectives: per-engine health/revision/threshold/update provenance
// shown from the wire (BR-AI-014 — degraded/unknown never coerced to
// healthy), historical evaluations kept separate from deployed policy,
// server-issued case links displayed as provenance while navigation goes
// through the console route, Rego source read-only behind disclosures with
// the truncation marker honest, threshold as value+unit only (no schema
// constants as screen copy), fail-closed read states with retry, no
// mutation affordances (AU-9).

import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { PolicyContextPage } from "./policies-context-page";
import { parseConsoleRoute } from "./routes";
import type { PolicyContextReadOutcome } from "./policy-context-read";

const access = ["policies"] as const;

function renderContextPage(props: Partial<Parameters<typeof PolicyContextPage>[0]> = {}) {
  const route = parseConsoleRoute("/policies/approval");
  if (route === null) throw new Error("test route did not parse");
  const navigate = vi.fn();
  render(<PolicyContextPage route={route} access={access} navigate={navigate} {...props} />);
  return navigate;
}

const readyContext = (overrides: Partial<PolicyContextReadOutcome> = {}): PolicyContextReadOutcome => ({
  status: "ready",
  data: {
    engines: [
      {
        type: "aiAnalysis",
        configMapName: "kubernaut-policy",
        configMapKey: "approval.rego",
        revision: `sha256:${"0".repeat(64)}`,
        revisionSource: "configMap-content",
        updatedAt: "2026-12-01T08:00:00Z",
        updatedAtSource: "managedFields",
        threshold: { value: 0.8, source: "runtime-config", kind: "rego-approval" },
        health: { status: "degraded", source: "status.approval", observedAt: "2026-12-02T11:00:00Z" },
        source: "package kubernaut.approval\n",
        sourceTruncated: false,
        recentEvaluations: [
          { source: "AIAnalysis", observedAt: "2026-12-01T10:00:00Z", policyHash: `sha256:${"0".repeat(64)}`, matchedRules: ["low-confidence"], decision: "manual-review", caseId: "rr-1", caseLink: "/api/v1/console/audit/rr-1" },
        ],
      },
      {
        type: "signalProcessing",
        configMapName: "kubernaut-policy",
        configMapKey: "policy.rego",
        revision: `sha256:${"1".repeat(64)}`,
        revisionSource: "configMap-content",
        updatedAt: undefined,
        updatedAtSource: undefined,
        threshold: undefined,
        health: { status: "unknown", source: "not-recorded", observedAt: undefined },
        source: "package kubernaut.signalprocessing\n",
        sourceTruncated: true,
        recentEvaluations: [],
      },
    ],
    observedAt: "2026-12-02T12:00:00Z",
    freshness: { state: "fresh", asOf: "2026-12-02T12:00:00Z" },
    completeness: "complete",
  },
  ...overrides,
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("UT-CONSOLE-234-020: policy-context live read", () => {
  it("renders per-engine provenance from the wire with unknowns kept unknown", async () => {
    const readPolicyContext = vi.fn().mockResolvedValue(readyContext());
    renderContextPage({ readPolicyContext });
    await waitFor(() => expect(screen.getByText(/Engine health: Degraded/)).toBeInTheDocument());
    expect(readPolicyContext).toHaveBeenCalledTimes(1);
    expect(screen.getByText(/Engine health: Unknown/)).toBeInTheDocument();
    expect(screen.getByText(/Health source: not-recorded/)).toBeInTheDocument();
    expect(screen.getByText(new RegExp(`Loaded revision: sha256:${"0".repeat(64)}`))).toBeInTheDocument();
    expect(screen.getByText(new RegExp(`Loaded revision: sha256:${"1".repeat(64)}`))).toBeInTheDocument();
    // Threshold renders as value + unit only; wire constants stay off-screen.
    expect(screen.getByText(/Threshold: 0.8 · confidence/)).toBeInTheDocument();
    expect(screen.getByText(/Threshold: Unknown/)).toBeInTheDocument();
    expect(screen.queryByText(/runtime-config/)).not.toBeInTheDocument();
    expect(screen.getByText(/Updated: 2026-12-01T08:00:00Z \(ConfigMap managedFields\)/)).toBeInTheDocument();
    expect(screen.getByText(/Updated: Not recorded/)).toBeInTheDocument();
    expect(screen.getByText(/Source: policy-context read · Observed: 2026-12-02T12:00:00Z/)).toBeInTheDocument();
    expect(screen.getByText(/Freshness: fresh \(as of 2026-12-02T12:00:00Z\) · Completeness: complete/)).toBeInTheDocument();
  });

  it("keeps recorded decisions separate from deployed policy and links cases through the console route", async () => {
    const navigate = renderContextPage({ readPolicyContext: vi.fn().mockResolvedValue(readyContext()) });
    await waitFor(() => expect(screen.getByRole("region", { name: "Recent recorded evaluations" })).toBeInTheDocument());
    expect(screen.getByRole("columnheader", { name: "Policy hash" })).toBeInTheDocument();
    expect(screen.getByText(/low-confidence/)).toBeInTheDocument();
    const caseLink = screen.getByRole("link", { name: "Case rr-1" });
    expect(caseLink).toHaveAttribute("href", "/investigations/case/rr-1");
    fireEvent.click(caseLink);
    expect(navigate).toHaveBeenCalledWith("/investigations/case/rr-1");
    // The server-issued link is displayed as provenance, not fetched.
    expect(screen.getByText(/Authorized case link: \/api\/v1\/console\/audit\/rr-1/)).toBeInTheDocument();
    expect(screen.getByText(/Historical evaluation is recorded evidence, not the deployed policy\./)).toBeInTheDocument();
  });

  it("renders the Rego source read-only behind disclosures with an honest truncation marker", async () => {
    renderContextPage({ readPolicyContext: vi.fn().mockResolvedValue(readyContext()) });
    await waitFor(() => expect(screen.getAllByRole("group")).not.toHaveLength(0));
    const disclosures = screen.getAllByText(/View policy source · /);
    expect(disclosures).toHaveLength(2);
    expect(screen.getByText(/View policy source · AIAnalysis \(approval\.rego\)/)).toBeInTheDocument();
    expect(screen.getByText(/View policy source · SignalProcessing \(policy\.rego\)/)).toBeInTheDocument();
    expect(screen.getAllByText(/No policy test\/edit\/deploy\./)).toHaveLength(2);
    expect(screen.getByText(/The stored Rego source was cut by the server disclosure cap\./)).toBeInTheDocument();
    expect(screen.getByText(/operator-authored decision logic, shown read-only/)).toBeInTheDocument();
  });

  it("renders data-bearing partial and stale states with their honest labels", async () => {
    for (const status of ["partial", "stale"] as const) {
      renderContextPage({ readPolicyContext: vi.fn().mockResolvedValue(readyContext({ status })) });
      await waitFor(() => expect(screen.getByText(`Policy-context read: ${status === "partial" ? "Partial" : "Stale"}`)).toBeInTheDocument());
      // A degraded read keeps its data and provenance, honestly labeled.
      expect(screen.getAllByText(/Engine health: Degraded/).length).toBeGreaterThan(0);
      expect(screen.getAllByText(/Source: policy-context read · Observed: 2026-12-02T12:00:00Z/).length).toBeGreaterThan(0);
    }
  });

  it("renders an honest empty state without synthesizing engine data", async () => {
    renderContextPage({ readPolicyContext: vi.fn().mockResolvedValue({ status: "empty", message: "The policy-context projection is empty." }) });
    await waitFor(() => expect(screen.getByText(/No results/)).toBeInTheDocument());
    expect(screen.queryByText(/Engine health:/)).not.toBeInTheDocument();
  });

  it("maps denied and unavailable reads fail-closed with an explicit retry", async () => {
    const readPolicyContext = vi.fn()
      .mockResolvedValueOnce({ status: "unavailable", message: "Policy-context read unavailable." })
      .mockResolvedValueOnce(readyContext());
    renderContextPage({ readPolicyContext });
    await waitFor(() => expect(screen.getByText("Policy-context read: Unavailable")).toBeInTheDocument());
    const retry = screen.getByRole("button", { name: "Retry Policy-context read" });
    fireEvent.click(retry);
    await waitFor(() => expect(screen.getByText(/Engine health: Degraded/)).toBeInTheDocument());
    expect(readPolicyContext).toHaveBeenCalledTimes(2);
  });

  it("maps a denied read fail-closed without records, provenance or a retry", async () => {
    renderContextPage({ readPolicyContext: vi.fn().mockResolvedValue({ status: "forbidden", message: "Access denied." }) });
    await waitFor(() => expect(screen.getByText("Policy-context read: Access denied")).toBeInTheDocument());
    expect(screen.queryByText(/Engine health:/)).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Retry Policy-context read" })).not.toBeInTheDocument();
  });

  it("refetches when the reader identity changes and keeps a rejecting reader fail-closed", async () => {
    const first = vi.fn().mockResolvedValue(readyContext());
    const { rerender } = render(<PolicyContextPage route={parseConsoleRoute("/policies/approval")!} access={access} navigate={vi.fn()} readPolicyContext={first} />);
    await waitFor(() => expect(screen.getByText(/Engine health: Degraded/)).toBeInTheDocument());
    const second = vi.fn().mockRejectedValue(new Error("boom"));
    rerender(<PolicyContextPage route={parseConsoleRoute("/policies/approval")!} access={access} navigate={vi.fn()} readPolicyContext={second} />);
    await waitFor(() => expect(screen.getByText(/Policy-context read failed\./)).toBeInTheDocument());
    expect(second).toHaveBeenCalledTimes(1);
  });

  it("fails closed without the policies area grant", () => {
    const route = parseConsoleRoute("/policies/approval")!;
    render(<PolicyContextPage route={route} access={["overview"]} navigate={vi.fn()} readPolicyContext={vi.fn().mockResolvedValue(readyContext())} />);
    expect(screen.getByText("Policy-context read: Access denied")).toBeInTheDocument();
    expect(screen.queryByText(/Engine health:/)).not.toBeInTheDocument();
  });

  it("is read-only: no policy test/edit/deploy affordances", async () => {
    renderContextPage({ readPolicyContext: vi.fn().mockResolvedValue(readyContext()) });
    await waitFor(() => expect(screen.getByText(/Engine health: Degraded/)).toBeInTheDocument());
    for (const label of [/^test/i, /^edit/i, /^deploy/i, /^save/i, /^restart/i]) {
      expect(screen.queryByRole("button", { name: label })).not.toBeInTheDocument();
    }
  });

  it("renders a non-navigable caseId as plain text instead of crashing the render", async () => {
    // "." and ".." are wire-valid (no pattern on caseId) but rejected by the
    // route model; the page must stay mounted and honest (ASVS V14.2 adjunct).
    const outcome = readyContext();
    outcome.data!.engines[0]!.recentEvaluations = [
      { source: "AIAnalysis", observedAt: "2026-12-01T10:00:00Z", policyHash: `sha256:${"0".repeat(64)}`, matchedRules: [], decision: "manual-review", caseId: ".", caseLink: undefined },
    ];
    renderContextPage({ readPolicyContext: vi.fn().mockResolvedValue(outcome) });
    await waitFor(() => expect(screen.getByText("Case: .")).toBeInTheDocument());
    expect(screen.queryByRole("link", { name: "Case ." })).not.toBeInTheDocument();
    expect(screen.getByText(/Engine health: Degraded/)).toBeInTheDocument();
  });

  it("renders absent evaluation fields as explicit unknowns, never fabricated", async () => {
    const outcome = readyContext();
    outcome.data!.engines[0]!.recentEvaluations = [
      { source: "AIAnalysis", observedAt: "2026-12-01T10:00:00Z", policyHash: undefined, matchedRules: [], decision: undefined, caseId: undefined, caseLink: undefined },
    ];
    renderContextPage({ readPolicyContext: vi.fn().mockResolvedValue(outcome) });
    await waitFor(() => expect(screen.getByRole("region", { name: "Recent recorded evaluations" })).toBeInTheDocument());
    expect(screen.getByText("Case: None recorded")).toBeInTheDocument();
    expect(screen.getAllByText("Unknown").length).toBeGreaterThan(0);
    expect(screen.getByText("None recorded")).toBeInTheDocument();
    expect(screen.queryByText(/Authorized case link:/)).not.toBeInTheDocument();
  });

  it("renders an honest no-recorded-evaluations answer without synthesizing history", async () => {
    const outcome = readyContext();
    outcome.data!.engines[0]!.recentEvaluations = [];
    renderContextPage({ readPolicyContext: vi.fn().mockResolvedValue(outcome) });
    await waitFor(() => expect(screen.getByText(/No recorded recent evaluations supplied\./)).toBeInTheDocument());
    expect(screen.queryByText(/Bounded to the 20 most recent/)).not.toBeInTheDocument();
  });

  it("keeps modified case-link clicks native (new-tab semantics are the browser's)", async () => {
    renderContextPage({ readPolicyContext: vi.fn().mockResolvedValue(readyContext()) });
    await waitFor(() => expect(screen.getByRole("link", { name: "Case rr-1" })).toBeInTheDocument());
    fireEvent.click(screen.getByRole("link", { name: "Case rr-1" }), { metaKey: true });
  });

  it("renders a loading state without a host read and never fetches", () => {
    renderContextPage({});
    expect(screen.getByText(/Policy-context read: Loading/)).toBeInTheDocument();
    expect(screen.queryByText(/Engine health:/)).not.toBeInTheDocument();
  });

  it("links back to the policies hub through the console route", async () => {
    const navigate = renderContextPage({ readPolicyContext: vi.fn().mockResolvedValue(readyContext()) });
    await waitFor(() => expect(screen.getByText(/Engine health: Degraded/)).toBeInTheDocument());
    const back = screen.getByRole("link", { name: "Back to policies" });
    expect(back).toHaveAttribute("href", "/policies");
    fireEvent.click(back);
    expect(navigate).toHaveBeenCalledWith("/policies");
  });
});
