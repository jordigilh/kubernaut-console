import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { WorkflowsPage } from "./workflows-page";
import type { ConsoleRoute } from "./routes";
import type { WorkflowsReadAdapter, WorkflowRecord } from "./workflows-read";

const records: WorkflowRecord[] = [
  { id: "wf-a", version: "2.3.1", name: "Expand persistent volume claim", description: "Resize", applicability: "StatefulSet with bound PVC", status: "Active", createdAt: "2026-01-01T00:00:00Z", actionType: { name: "ExpandPersistentVolumeClaim", description: "Resize the bound claim" } },
  { id: "wf-b", version: "1.4.0", name: "Graceful restart", status: "Deprecated", createdAt: "2026-01-01T00:00:00Z", actionType: { name: "GracefulRestart" } },
  { id: "wf-c", version: "1.0.0", name: "Legacy node drain", status: "Archived" },
];

const PROVENANCE = { source: "Kubernaut workflow catalog read", observedAt: "2026-12-01T12:00:00Z" };

type ListResult = Awaited<ReturnType<WorkflowsReadAdapter["list"]>>;
type GetResult = Awaited<ReturnType<WorkflowsReadAdapter["get"]>>;

function readyAdapter(overrides?: { list?: ListResult; get?: GetResult }): WorkflowsReadAdapter {
  return {
    list: async () => overrides?.list ?? { status: "ready" as const, provenance: PROVENANCE, records },
    get: async () => overrides?.get ?? { status: "ready" as const, provenance: PROVENANCE, record: records[0] },
  };
}

const catalogRoute: ConsoleRoute = { screenId: "workflows.catalog", params: {}, query: {} };
function detailRoute(workflowId: string): ConsoleRoute {
  return { screenId: "workflows.detail", params: { workflowId }, query: {} };
}

// Record/provenance content that must never render in a fail-closed state.
// The requested reference itself IS echoed (screen contract), so it is not
// part of this pattern.
const ANY_RECORD = /Kubernaut workflow catalog read|Workflow version:|Workflow ID:|ExpandPersistentVolumeClaim|GracefulRestart|Legacy node drain|Expand persistent volume claim|Graceful restart/;

describe("UT-CONSOLE-113-010: catalog presentation renders the live contract read", () => {
  afterEach(cleanup);

  it("renders records together with the read's authoritative provenance", async () => {
    render(<WorkflowsPage route={catalogRoute} read={readyAdapter()} />);
    expect(screen.getByText(/Loading/i)).toBeInTheDocument();
    await waitFor(() => expect(screen.getByRole("heading", { name: "Workflows", level: 1 })).toBeInTheDocument());
    await waitFor(() => expect(screen.getByText(/Observed: 2026-12-01T12:00:00Z/)).toBeInTheDocument());
    expect(within(screen.getByRole("table")).getAllByRole("row")).toHaveLength(records.length + 1);
  });

  it("keeps the filter form inert and offers no operational controls", async () => {
    const fetch = vi.spyOn(globalThis, "fetch");
    const storage = vi.spyOn(Storage.prototype, "setItem");
    render(<WorkflowsPage route={catalogRoute} read={readyAdapter()} />);
    await waitFor(() => expect(screen.getByRole("table")).toBeInTheDocument());
    fireEvent.submit(screen.getByLabelText("Filter by ID, name or action type").closest("form")!);
    fireEvent.click(screen.getByRole("tab", { name: "Action types" }));
    expect(screen.queryByRole("button", { name: /run|select|retry|edit|delete|override|execute|approve|deploy/i })).not.toBeInTheDocument();
    expect(fetch).not.toHaveBeenCalled();
    expect(storage).not.toHaveBeenCalled();
    fetch.mockRestore(); storage.mockRestore();
  });
});

describe("UT-CONSOLE-113-011: catalog tabs and filters", () => {
  afterEach(cleanup);

  it("switches tabs with an accessible pattern and focus following the arrow keys", async () => {
    render(<WorkflowsPage route={catalogRoute} read={readyAdapter()} />);
    await waitFor(() => expect(screen.getByRole("table")).toBeInTheDocument());
    const tablist = screen.getByRole("tablist", { name: "Workflow catalog views" });
    const catalogTab = within(tablist).getByRole("tab", { name: "Workflows catalog" });
    const actionTypesTab = within(tablist).getByRole("tab", { name: "Action types" });
    fireEvent.click(actionTypesTab);
    expect(actionTypesTab).toHaveAttribute("aria-selected", "true");
    expect(screen.getByRole("tabpanel", { name: "Action types" })).toBeVisible();
    expect(screen.getByText("GracefulRestart")).toBeInTheDocument();
    // ArrowRight wraps back to the first tab; focus follows selection.
    actionTypesTab.focus();
    fireEvent.keyDown(actionTypesTab, { key: "ArrowRight" });
    expect(catalogTab).toHaveAttribute("aria-selected", "true");
    expect(document.activeElement).toBe(catalogTab);
    fireEvent.click(actionTypesTab);
    actionTypesTab.focus();
    fireEvent.keyDown(actionTypesTab, { key: "ArrowLeft" });
    expect(catalogTab).toHaveAttribute("aria-selected", "true");
    expect(document.activeElement).toBe(catalogTab);
    expect(screen.getByRole("tabpanel", { name: "Workflows catalog" })).toBeVisible();
    fireEvent.keyDown(catalogTab, { key: "Enter" });
    expect(catalogTab).toHaveAttribute("aria-selected", "true");
  });

  it("makes the selected tab panel keyboard-focusable (WAI-ARIA tabs)", async () => {
    render(<WorkflowsPage route={catalogRoute} read={readyAdapter()} />);
    await waitFor(() => expect(screen.getByRole("table")).toBeInTheDocument());
    // Only the selected panel is rendered; focus it, then switch and repeat.
    for (const tabName of ["Workflows catalog", "Action types"] as const) {
      const panel = screen.getByRole("tabpanel", { name: tabName });
      panel.focus();
      expect(document.activeElement).toBe(panel);
      fireEvent.click(screen.getByRole("tab", { name: tabName === "Workflows catalog" ? "Action types" : "Workflows catalog" }));
    }
  });

  it("records the honest absence when no loaded workflow supplies an action type", async () => {
    const bare = records.map((record) => ({ ...record, actionType: undefined }));
    render(<WorkflowsPage route={catalogRoute} read={readyAdapter({ list: { status: "ready", provenance: PROVENANCE, records: bare } })} />);
    await waitFor(() => expect(screen.getByRole("table")).toBeInTheDocument());
    fireEvent.click(screen.getByRole("tab", { name: "Action types" }));
    expect(screen.getByText(/No action types are recorded in the loaded catalog page/i)).toBeInTheDocument();
    expect(screen.queryByRole("table")).not.toBeInTheDocument();
  });

  it("narrows the catalog by status and text without broadening", async () => {
    render(<WorkflowsPage route={catalogRoute} read={readyAdapter()} />);
    await waitFor(() => expect(screen.getByRole("table")).toBeInTheDocument());
    fireEvent.change(screen.getByLabelText("Status"), { target: { value: "Deprecated" } });
    expect(within(screen.getByRole("table")).getByText("Graceful restart")).toBeInTheDocument();
    // Valid empty (a filter combination with no matches), not a widened list:
    // the read stays as loaded and the message is explicit.
    fireEvent.change(screen.getByLabelText("Filter by ID, name or action type"), { target: { value: "expandpersistent" } });
    expect(screen.getByText(/No workflow versions match the current filters/i)).toBeInTheDocument();
    expect(screen.queryByRole("table")).not.toBeInTheDocument();
    fireEvent.change(screen.getByLabelText("Status"), { target: { value: "" } });
    fireEvent.change(screen.getByLabelText("Filter by ID, name or action type"), { target: { value: "expand" } });
    expect(within(screen.getByRole("table")).getAllByRole("row")).toHaveLength(2);
  });

  it("links each row to the exact workflow version and uses host navigation", async () => {
    const onNavigate = vi.fn();
    render(<WorkflowsPage route={catalogRoute} read={readyAdapter()} onNavigate={onNavigate} />);
    await waitFor(() => expect(screen.getByRole("table")).toBeInTheDocument());
    const link = screen.getByRole("link", { name: "Open workflow wf-a version 2.3.1" });
    expect(link).toHaveAttribute("href", "/workflows/wf-a");
    fireEvent.click(link);
    expect(onNavigate).toHaveBeenCalledWith("/workflows/wf-a");
    fireEvent.click(link, { metaKey: true });
    expect(onNavigate).toHaveBeenCalledTimes(1);
  });
});

describe("UT-CONSOLE-113-012: detail resolution is exact and fails closed", () => {
  afterEach(cleanup);

  it("renders only supplied fields for an exact ID and version", async () => {
    render(<WorkflowsPage route={detailRoute("wf-a")} read={readyAdapter()} />);
    await waitFor(() => expect(screen.getByText("Workflow version: 2.3.1")).toBeInTheDocument());
    expect(screen.getByText("Status: Active")).toBeInTheDocument();
    expect(screen.getByText("Created: 2026-01-01T00:00:00Z")).toBeInTheDocument();
    expect(screen.getByText("ExpandPersistentVolumeClaim — Resize the bound claim")).toBeInTheDocument();
    expect(screen.queryByText(/View recorded executions/i)).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /run|select|retry|edit/i })).not.toBeInTheDocument();
  });

  it("renders not recorded for absent action type and registered timestamp", async () => {
    render(<WorkflowsPage route={detailRoute("wf-c")} read={readyAdapter({ get: { status: "ready", provenance: PROVENANCE, record: records[2] } })} />);
    await waitFor(() => expect(screen.getByText("Action type: Not recorded")).toBeInTheDocument());
    expect(screen.getByText("Registered: Not recorded")).toBeInTheDocument();
  });

  it("renders an action type without a description as its name alone", async () => {
    render(<WorkflowsPage route={detailRoute("wf-b")} read={readyAdapter({ get: { status: "ready", provenance: PROVENANCE, record: records[1] } })} />);
    await waitFor(() => expect(screen.getByText("GracefulRestart")).toBeInTheDocument());
    expect(screen.queryByText(/—/)).not.toBeInTheDocument();
  });

  it("renders the stored whenNotToUse and preconditions fields when supplied", async () => {
    const withGuardrails = { ...records[0], whenNotToUse: "Do not use during maintenance windows", preconditions: "PVC must be bound" };
    render(<WorkflowsPage route={detailRoute("wf-a")} read={readyAdapter({ get: { status: "ready", provenance: PROVENANCE, record: withGuardrails } })} />);
    await waitFor(() => expect(screen.getByText("When not to use: Do not use during maintenance windows")).toBeInTheDocument());
    expect(screen.getByText("Preconditions: PVC must be bound")).toBeInTheDocument();
  });

  it("surfaces incomplete page completeness honestly", async () => {
    render(<WorkflowsPage route={catalogRoute} read={readyAdapter({ list: { status: "partial", provenance: { ...PROVENANCE, completeness: "partial" }, records } })} />);
    await waitFor(() => expect(screen.getByRole("table")).toBeInTheDocument());
    expect(screen.getByText(/Loaded page completeness: partial/i)).toBeInTheDocument();
    expect(screen.getByText(/Workflow catalog read: Partial/i)).toBeInTheDocument();
  });

  it("renders not recorded for catalog cells the server omitted", async () => {
    render(<WorkflowsPage route={catalogRoute} read={readyAdapter({ list: { status: "ready", provenance: PROVENANCE, records: [{ id: "wf-bare", version: "1.0.0", name: "Bare record" }] } })} />);
    await waitFor(() => expect(screen.getByRole("table")).toBeInTheDocument());
    const row = screen.getByRole("row", { name: /wf-bare/ });
    expect(within(row).getAllByText("Not recorded").length).toBeGreaterThanOrEqual(3);
  });

  it("places Back to catalog above the title and keeps modified clicks native", async () => {
    const onNavigate = vi.fn();
    render(<WorkflowsPage route={detailRoute("wf-a")} read={readyAdapter()} onNavigate={onNavigate} />);
    await waitFor(() => expect(screen.getByText("Workflow version: 2.3.1")).toBeInTheDocument());
    const back = screen.getByRole("link", { name: "Back to catalog" });
    const heading = screen.getByRole("heading", { name: "Workflow detail", level: 1 });
    expect(back.compareDocumentPosition(heading) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(back).toHaveAttribute("href", "/workflows");
    fireEvent.click(back, { metaKey: true });
    expect(onNavigate).not.toHaveBeenCalled();
    fireEvent.click(back);
    expect(onNavigate).toHaveBeenCalledWith("/workflows");
  });

  it.each([
    ["unknown workflow id", { status: "missing" as const, message: "No workflow matches the requested reference." }],
    ["denied read", { status: "forbidden" as const, message: "The workflow catalog read was denied (HTTP 403)." }],
    ["unavailable read", { status: "unavailable" as const, message: "The workflow catalog read is not available (HTTP 503)." }],
  ])("withholds records and provenance for %s", async (_name, result) => {
    render(<WorkflowsPage route={detailRoute("wf-z")} read={readyAdapter({ get: result })} />);
    await waitFor(() => expect(screen.getByRole("alert")).toBeInTheDocument());
    // ASVS V5 / FedRAMP AC-3/AC-4 analog: no record, provenance or field from
    // any other workflow is rendered.
    expect(screen.queryByText(ANY_RECORD)).not.toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Back to catalog" })).toBeInTheDocument();
  });

  it("echoes only the requested reference, never another record", async () => {
    render(<WorkflowsPage route={detailRoute("wf-z")} read={readyAdapter({ get: { status: "missing", message: "No workflow matches the requested reference." } })} />);
    await waitFor(() => expect(screen.getByRole("alert")).toBeInTheDocument());
    expect(screen.queryByText(/wf-a|wf-b|wf-c/)).not.toBeInTheDocument();
  });
});

describe("UT-CONSOLE-252-001: host-owned read — no page-level HTTP default", () => {
  afterEach(cleanup);

  it.each([
    ["workflows.catalog", catalogRoute, /host-owned: without a host-injected read/i],
    ["workflows.detail", detailRoute("wf-a"), /host-owned: without a host-injected read/i],
  ])("renders the honest not-live-ready state on %s without a host-injected read", (_name, route, reason) => {
    const fetch = vi.spyOn(globalThis, "fetch");
    render(<WorkflowsPage route={route} />);
    // AC-12/AC-6 presentation adjunct, ASVS V14.2 fail-closed: an unhosted
    // read never fabricates its own network read, and no record or
    // provenance renders — the honest not-live-ready state, not the #113
    // page-owned default HTTP adapter. The readiness reason must state the
    // host-ownership cause (#252), never stale not-yet-qualified copy.
    expect(screen.getByText(/Not live-ready/i)).toBeInTheDocument();
    expect(screen.getByText(reason)).toBeInTheDocument();
    expect(screen.queryByText(ANY_RECORD)).not.toBeInTheDocument();
    expect(screen.queryByRole("table")).not.toBeInTheDocument();
    expect(fetch).not.toHaveBeenCalled();
    fetch.mockRestore();
  });
});

describe("UT-CONSOLE-113-013: catalog list read states", () => {
  afterEach(cleanup);

  it.each([
    ["forbidden", { status: "forbidden" as const, message: "denied" }, /Access denied/i],
    ["unavailable", { status: "unavailable" as const, message: "not available" }, /Unavailable/i],
  ])("withholds records and provenance when the list read is %s", async (_name, result, text) => {
    render(<WorkflowsPage route={catalogRoute} read={readyAdapter({ list: result })} />);
    await waitFor(() => expect(screen.getByText(text)).toBeInTheDocument());
    expect(screen.queryByRole("table")).not.toBeInTheDocument();
    expect(screen.queryByText(ANY_RECORD)).not.toBeInTheDocument();
  });

  it("renders a valid empty catalog with provenance", async () => {
    render(<WorkflowsPage route={catalogRoute} read={readyAdapter({ list: { status: "empty", provenance: PROVENANCE, records: [] } })} />);
    await waitFor(() => expect(screen.getByText(/No results/i)).toBeInTheDocument());
    expect(screen.queryByRole("table")).not.toBeInTheDocument();
    // A successful empty read still shows its authoritative provenance.
    expect(screen.getByText(/Source: Kubernaut workflow catalog read · Observed: 2026-12-01T12:00:00Z/)).toBeInTheDocument();
  });

  it("preserves catalog filters through detail navigation and Back", async () => {
    const onNavigate = vi.fn();
    const { rerender } = render(<WorkflowsPage route={catalogRoute} read={readyAdapter()} onNavigate={onNavigate} />);
    await waitFor(() => expect(screen.getByRole("table")).toBeInTheDocument());
    fireEvent.change(screen.getByLabelText("Status"), { target: { value: "Deprecated" } });
    // The detail link carries the active filters...
    const link = screen.getByRole("link", { name: "Open workflow wf-b version 1.4.0" });
    expect(link).toHaveAttribute("href", "/workflows/wf-b?status=Deprecated");
    fireEvent.click(link);
    expect(onNavigate).toHaveBeenCalledWith("/workflows/wf-b?status=Deprecated");
    // ...and Back restores the filtered catalog.
    const detailWithFilters: ConsoleRoute = { screenId: "workflows.detail", params: { workflowId: "wf-b" }, query: { status: "Deprecated" } };
    rerender(<WorkflowsPage route={detailWithFilters} read={readyAdapter({ get: { status: "ready", provenance: PROVENANCE, record: records[1] } })} onNavigate={onNavigate} />);
    await waitFor(() => expect(screen.getByText("Workflow version: 1.4.0")).toBeInTheDocument());
    const back = screen.getByRole("link", { name: "Back to catalog" });
    expect(back).toHaveAttribute("href", "/workflows?status=Deprecated");
    fireEvent.click(back);
    expect(onNavigate).toHaveBeenCalledWith("/workflows?status=Deprecated");
    const catalogWithFilters: ConsoleRoute = { screenId: "workflows.catalog", params: {}, query: { status: "Deprecated" } };
    rerender(<WorkflowsPage route={catalogWithFilters} read={readyAdapter()} onNavigate={onNavigate} />);
    await waitFor(() => expect(screen.getByRole("table")).toBeInTheDocument());
    expect(screen.getByLabelText("Status")).toHaveValue("Deprecated");
    expect(within(screen.getByRole("table")).getAllByRole("row")).toHaveLength(2);
  });
});

describe("UT-CONSOLE-337-007: a malformed workflow id keeps the catalog honest (crash safety / #337; ASVS V5)", () => {
  afterEach(cleanup);

  it("a host-composed record with a dot-segment id renders its fields but omits the Open workflow link", async () => {
    // formatConsoleRoute throws on "." / ".." workflow ids. The adapter
    // already fails such rows closed whole-read; this screen-level gate
    // guards the host-composed read prop seam the adapter cannot see
    // (audit-screen's #334 precedent): the row renders, the affordance is
    // omitted exactly when the /workflows/:workflowId address is not
    // honestly composable, and addressable siblings keep their links.
    const poisoned: WorkflowRecord[] = [...records, { ...records[0], id: ".." }];
    render(<WorkflowsPage route={catalogRoute} read={readyAdapter({ list: { status: "ready", provenance: PROVENANCE, records: poisoned } })} />);
    await waitFor(() => expect(screen.getByRole("table")).toBeInTheDocument());
    expect(within(screen.getByRole("table")).getAllByRole("row")).toHaveLength(poisoned.length + 1);
    expect(screen.getByText(".. · version 2.3.1")).toBeInTheDocument();
    expect(screen.queryByRole("link", { name: "Open workflow .. version 2.3.1" })).toBeNull();
    // Workflows with honestly addressable ids keep their links.
    expect(screen.getByRole("link", { name: "Open workflow wf-a version 2.3.1" })).toBeInTheDocument();
  });
});
