import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { FixtureGovernance, type FixtureGovernanceScreen } from "./fixture-governance";
import { findGovernanceCase, findGovernanceEvent, findGovernanceLifecycle, findGovernancePolicy, findGovernanceRule, findGovernanceSetting, governanceFixtures as data } from "./governance-fixtures";
import { groupAuditEventsByPhase } from "./audit-phases";

const scope = "fixture-scope-a";
describe("governance fixture relationships", () => {
  it("requires exact, unique identities and scoped relationships", () => {
    expect(findGovernancePolicy(data, scope, "aianalysis-fixture")).toBe(data.policies[0]);
    expect(findGovernancePolicy(data, scope, "missing")).toBeUndefined();
    expect(findGovernancePolicy({ ...data, policies: [...data.policies, data.policies[0]] }, scope, "aianalysis-fixture")).toBeUndefined();
    expect(findGovernanceRule({ ...data, rules: [data.rules[0], data.rules[0]] }, scope, "scope-override")).toBeUndefined();
    expect(findGovernanceSetting(data, "other", "access-fixture")).toBeUndefined();
    expect(findGovernanceCase(data, scope, "")).toBeUndefined();
    expect(findGovernanceEvent(data, scope, "event-fixture-1", "case-fixture-1")).toBe(data.events[0]);
    expect(findGovernanceEvent(data, scope, "event-fixture-1", "other")).toBeUndefined();
    expect(findGovernanceEvent({ ...data, cases: [...data.cases, data.cases[0]] }, scope, "event-fixture-1")).toBeUndefined();
    expect(findGovernanceEvent({ ...data, events: [...data.events, { ...data.events[0], scope: "other" }] }, scope, "event-fixture-1")).toBeUndefined();
  });
});

describe("lifecycle reconstruction by correlation ID (#114, BR-AUDIT-005)", () => {
  const correlation = "corr-remediation-042";
  it("resolves the complete lifecycle of one correlation to exactly one case, newest-first", () => {
    const lifecycle = findGovernanceLifecycle(data, scope, correlation);
    expect(lifecycle).toBeDefined();
    expect(lifecycle?.caseId).toBe("case-lifecycle-1");
    expect(lifecycle?.events.map((event) => event.id)).toEqual([
      "event-lc-notification", "event-lc-effectiveness", "event-lc-execution", "event-lc-approval",
      "event-lc-selection", "event-lc-findings", "event-lc-analysis", "event-lc-rr", "event-lc-triage", "event-lc-signal",
    ]);
    const times = lifecycle?.events.map((event) => event.time) ?? [];
    expect([...times].sort().reverse()).toEqual(times);
  });
  it("fails closed for unknown, empty or out-of-scope correlations", () => {
    expect(findGovernanceLifecycle(data, scope, "missing")).toBeUndefined();
    expect(findGovernanceLifecycle(data, scope, "")).toBeUndefined();
    expect(findGovernanceLifecycle(data, "other", correlation)).toBeUndefined();
    expect(findGovernanceLifecycle({ ...data, events: [...data.events, { ...data.events.find((e) => e.id === "event-lc-signal")!, scope: "other", id: "event-lc-signal-copy" }] }, scope, correlation)).toBeUndefined();
  });
  it("fails closed when a correlation spans cases, its case is unresolvable, an identity is duplicated, or the case filter differs", () => {
    expect(findGovernanceLifecycle({ ...data, events: [...data.events, { ...data.events.find((e) => e.id === "event-lc-signal")!, id: "event-lc-signal-other-case", caseId: "case-fixture-1" }] }, scope, correlation)).toBeUndefined();
    expect(findGovernanceLifecycle({ ...data, cases: data.cases.filter((item) => item.id !== "case-lifecycle-1") }, scope, correlation)).toBeUndefined();
    expect(findGovernanceLifecycle({ ...data, events: [...data.events, { ...data.events.find((e) => e.id === "event-lc-signal")! }] }, scope, correlation)).toBeUndefined();
    expect(findGovernanceLifecycle(data, scope, correlation, "case-fixture-1")).toBeUndefined();
    expect(findGovernanceLifecycle(data, scope, correlation, "case-lifecycle-1")).toBeDefined();
  });
  it("groups events by the upstream phase vocabulary in canonical order, newest-first, unknown phases under Other", () => {
    const lifecycle = findGovernanceLifecycle(data, scope, correlation)!;
    const groups = groupAuditEventsByPhase(lifecycle.events);
    expect(groups.map((group) => group.phase)).toEqual([
      "Signal Processing", "Triage", "RR Creation", "Investigation", "Workflow Discovery", "Approval", "Execution", "Effectiveness", "Other",
    ]);
    expect(groups.find((group) => group.phase === "Investigation")?.events.map((event) => event.id)).toEqual(["event-lc-findings", "event-lc-analysis"]);
    expect(groupAuditEventsByPhase([{ time: "2026-01-01T00:00:00Z", phase: "Not an upstream phase" }]).map((group) => group.phase)).toEqual(["Other"]);
    expect(groupAuditEventsByPhase([{ time: "2026-01-01T00:00:00Z" }]).map((group) => group.phase)).toEqual(["Other"]);
  });
});

describe("read-only governance screens", () => {
  it("separates administration ownership destinations into labeled cards", () => {
    render(<FixtureGovernance initialScreen={{ screen: "administration" }} embedded />);
    expect(screen.getByRole("heading", { name: "Console preferences" })).toBeInTheDocument();
    expect(screen.getByRole("heading", { name: "Platform configuration" })).toBeInTheDocument();
    expect(screen.getByRole("heading", { name: "Identity & access" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Open platform settings" }).closest("section")).toHaveClass("kn-governance-card");
  });
  it.each(["loading", "empty", "unavailable", "forbidden", "missing"] as const)("withholds content and provenance for %s", (status) => {
    render(<FixtureGovernance status={status} initialScreen={{ screen: "audit.event", eventId: "event-fixture-1" }} />);
    expect(screen.queryByText(/fixture-service|Synthetic governance fixture|Completeness:/)).not.toBeInTheDocument();
  });
  it.each(["ready", "partial", "stale"] as const)("preserves supplied content and provenance for %s", (status) => {
    render(<FixtureGovernance status={status} initialScreen={{ screen: "audit.event", eventId: "event-fixture-1" }} />);
    expect(screen.getByText(/Source: Synthetic governance fixture/)).toHaveTextContent("2026-01-01T00:00:00Z");
    expect(screen.getByText("Actor: fixture-service")).toBeInTheDocument();
  });
  it("renders the two-engine policy context and keeps historical distinct from current per engine", () => {
    render(<FixtureGovernance initialScreen={{ screen: "policies.approval", policyId: "aianalysis-fixture" }} />);
    expect(screen.getByRole("heading", { name: "Policy context", level: 1 })).toBeInTheDocument();
    expect(screen.getByRole("heading", { name: "AIAnalysis · approval.rego", level: 2 })).toBeInTheDocument();
    expect(screen.getByRole("heading", { name: "SignalProcessing · policy.rego", level: 2 })).toBeInTheDocument();
    expect(screen.getByText(/Historical evaluation is not deployed policy/)).toBeInTheDocument();
    // AIAnalysis carries the confidence threshold; SignalProcessing has none.
    expect(screen.getByText("Current threshold: 0.80 · confidence")).toBeInTheDocument();
    expect(screen.getAllByText(/Current threshold:/).length).toBe(1);
    // Historical evaluation stays separate from current values per engine.
    expect(screen.getByText("Recorded revision: sha256:aia-recorded-fixture")).toBeInTheDocument();
    expect(screen.getByText("Current revision: sha256:aia-current-fixture")).toBeInTheDocument();
    expect(screen.getByText("Recorded revision: Unknown")).toBeInTheDocument();
    expect(screen.getAllByText("Recorded hash: Unknown").length).toBe(2);
    expect(screen.getByText("Recorded decision: Human review required (RAR)")).toBeInTheDocument();
    expect(screen.getByText("Recorded decision: Enriched · workflow labels assigned")).toBeInTheDocument();
  });
  it("links the policies hub to the two-engine policy context", () => {
    render(<FixtureGovernance initialScreen={{ screen: "governance.policies" }} />);
    expect(screen.getByRole("heading", { name: "Policy context", level: 2 })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Open policy context" }));
    expect(screen.getByRole("heading", { name: "AIAnalysis · approval.rego", level: 2 })).toBeInTheDocument();
  });
  it("shows supplied scope precedence without computing it", () => {
    render(<FixtureGovernance initialScreen={{ screen: "policies.scope" }} />);
    expect(screen.getByText("Resource label: false")).toBeInTheDocument();
    expect(screen.getByText("Provenance: Namespace inheritance")).toBeInTheDocument();
    expect(screen.getByText("Namespace label: Not applicable — no inheritance")).toBeInTheDocument();
  });
  it("keeps actor, initiator and reviewer separate and returns to the exact filter", () => {
    render(<FixtureGovernance initialScreen={{ screen: "governance.audit", caseId: "case-fixture-1" }} />);
    fireEvent.click(screen.getByRole("button", { name: "Open event event-fixture-1" }));
    expect(screen.getByText("Actor kind: service")).toBeInTheDocument();
    expect(screen.getByText("Initiator: fixture-initiator")).toBeInTheDocument();
    expect(screen.getByText("Reviewer: fixture-reviewer")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Back to audit trail" }));
    expect(screen.getByText("Case filter: case-fixture-1")).toBeInTheDocument();
  });
  it("filters only loaded audit records without changing case scope", () => {
    render(<FixtureGovernance initialScreen={{ screen: "governance.audit", caseId: "case-fixture-1" }} />);
    fireEvent.change(screen.getByLabelText("Search loaded events"), { target: { value: "not-present" } });
    expect(screen.getByText("No matching loaded events.")).toBeInTheDocument();
    expect(screen.getByText("Case filter: case-fixture-1")).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText("Search loaded events"), { target: { value: "fixture-service" } });
    fireEvent.change(screen.getByLabelText("Outcome"), { target: { value: "recorded" } });
    expect(screen.getByText("Event ID: event-fixture-1")).toBeInTheDocument();
  });
  it.each<FixtureGovernanceScreen>([{ screen: "governance.audit", caseId: "missing" }, { screen: "audit.event", eventId: "event-fixture-1", caseId: "missing" }, { screen: "policies.approval", policyId: "missing" }, { screen: "settings.platform", settingId: "access-fixture" }])("fails closed on invalid direct screen $screen", (initialScreen) => {
    render(<FixtureGovernance initialScreen={initialScreen} />);
    expect(screen.getByText(/Missing or out of scope/)).toBeInTheDocument();
    expect(screen.queryByText(/fixture-service|Synthetic governance fixture|Completeness:/)).not.toBeInTheDocument();
  });
  it("does not grant audit from policy access", () => {
    const { rerender } = render(<FixtureGovernance access={["policy"]} />);
    expect(screen.queryByRole("button", { name: "Open audit trail" })).not.toBeInTheDocument();
    rerender(<FixtureGovernance access={["policy"]} initialScreen={{ screen: "audit.event", eventId: "event-fixture-1" }} />);
    expect(screen.getByText(/Access denied/)).toBeInTheDocument();
    expect(screen.queryByText(/fixture-service|Synthetic governance fixture/)).not.toBeInTheDocument();
  });
  it("keeps browser, platform and trusted access ownership separate", () => {
    render(<FixtureGovernance initialScreen={{ screen: "administration" }} />);
    fireEvent.click(screen.getByRole("button", { name: "Open console settings" }));
    fireEvent.click(screen.getByRole("button", { name: "Preview dark theme" }));
    expect(screen.getByText("Theme preview: dark")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Back to administration" }));
    fireEvent.click(screen.getByRole("button", { name: "Open platform settings" }));
    expect(screen.getByText("Ownership source: Operator / GitOps")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Back to administration" }));
    fireEvent.click(screen.getByRole("button", { name: "Open access context" }));
    expect(screen.getByText("Trusted principal: Unknown")).toBeInTheDocument();
    expect(screen.getByText(/Display name, avatar and email/)).toBeInTheDocument();
  });
  it("reconstructs the lifecycle from a correlation ID query in the audit view", () => {
    render(<FixtureGovernance initialScreen={{ screen: "governance.audit" }} embedded />);
    fireEvent.change(screen.getByLabelText("Query by correlation ID"), { target: { value: "corr-remediation-042" } });
    expect(screen.getByText("Reconstructed lifecycle for corr-remediation-042")).toBeInTheDocument();
    expect(screen.getAllByText("Case ID: case-lifecycle-1").length).toBeGreaterThan(0);
    expect(screen.getAllByRole("heading", { name: "Signal Processing" })[0]).toBeInTheDocument();
    expect(screen.getByText("Actor kind: human")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Open event event-lc-approval" }));
    expect(screen.getByText("Phase: Approval")).toBeInTheDocument();
    expect(screen.getByText("Initiator: fixture-initiator-a")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Back to audit trail" }));
    expect(screen.getByText("Reconstructed lifecycle for corr-remediation-042")).toBeInTheDocument();
  });
  it("keeps filter controls visible with the lifecycle so an active filter cannot silently hide events", () => {
    render(<FixtureGovernance initialScreen={{ screen: "governance.audit" }} embedded />);
    fireEvent.change(screen.getByLabelText("Outcome"), { target: { value: "recorded" } });
    fireEvent.change(screen.getByLabelText("Query by correlation ID"), { target: { value: "corr-remediation-042" } });
    // The outcome filter applies to the lifecycle, but the control stays
    // visible so the truncation is discoverable, never silent.
    expect(screen.queryByText("Actor kind: human")).not.toBeInTheDocument();
    expect(screen.getByLabelText("Outcome")).toBeInTheDocument();
    expect(screen.getByText("Reconstructed lifecycle for corr-remediation-042")).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText("Outcome"), { target: { value: "" } });
    expect(screen.getByText("Actor kind: human")).toBeInTheDocument();
  });
  it("fails closed on an unresolved correlation query but keeps the query control clearable", () => {
    render(<FixtureGovernance initialScreen={{ screen: "governance.audit" }} embedded />);
    fireEvent.change(screen.getByLabelText("Query by correlation ID"), { target: { value: "corr-missing" } });
    expect(screen.getByText(/Missing or out of scope/)).toBeInTheDocument();
    expect(screen.queryByText(/fixture-operator-b|Reconstructed lifecycle/)).not.toBeInTheDocument();
    expect(screen.getByLabelText("Query by correlation ID")).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText("Query by correlation ID"), { target: { value: "" } });
    expect(screen.queryByText(/Missing or out of scope/)).not.toBeInTheDocument();
    expect(screen.getByText("Event ID: event-fixture-1")).toBeInTheDocument();
  });
  it("keeps a loading audit read withheld without losing the query control", () => {
    render(<FixtureGovernance status="loading" initialScreen={{ screen: "governance.audit" }} embedded />);
    fireEvent.change(screen.getByLabelText("Query by correlation ID"), { target: { value: "corr-remediation-042" } });
    expect(screen.getByText(/Loading/)).toBeInTheDocument();
    expect(screen.queryByText(/Reconstructed lifecycle|fixture-operator-b|Completeness:/)).not.toBeInTheDocument();
    expect(screen.getByLabelText("Query by correlation ID")).toBeInTheDocument();
  });
  it("offers no mutation or privileged controls or network requests", () => {
    const fetch = vi.spyOn(globalThis, "fetch");
    render(<FixtureGovernance initialScreen={{ screen: "governance.audit" }} />);
    expect(screen.queryByRole("button", { name: /^(run|select|retry|edit|delete|test|deploy|manage|exclude|save|restart|rollback|assign)\b/i })).not.toBeInTheDocument();
    expect(fetch).not.toHaveBeenCalled(); fetch.mockRestore();
  });
});
