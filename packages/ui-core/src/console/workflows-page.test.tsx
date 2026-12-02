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

function readyAdapter(overrides?: Partial<Record<"list" | "get", ReturnType<WorkflowsReadAdapter["list"]> | ReturnType<WorkflowsReadAdapter["get"]>>>): WorkflowsReadAdapter {
  return {
    list: overrides?.list ? async () => overrides!.list as ReturnType<WorkflowsReadAdapter["list"]> : async () => ({ status: "ready" as const, provenance: PROVENANCE, records }),
    get: overrides?.get ? async () => overrides!.get as ReturnType<WorkflowsReadAdapter["get"]> : async () => ({ status: "ready" as const, provenance: PROVENANCE, record: records[0] }),
  };
}

const catalogRoute: ConsoleRoute = { screenId: "workflows.catalog", params: {}, query: {} };
function detailRoute(workflowId: string, version?: string): ConsoleRoute {
  return { screenId: "workflows.detail", params: { workflowId }, query: version === undefined ? {} : { version } };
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
    expect(link).toHaveAttribute("href", "/workflows/wf-a?version=2.3.1");
    fireEvent.click(link);
    expect(onNavigate).toHaveBeenCalledWith("/workflows/wf-a?version=2.3.1");
    fireEvent.click(link, { metaKey: true });
    expect(onNavigate).toHaveBeenCalledTimes(1);
  });
});

describe("UT-CONSOLE-113-012: detail resolution is exact and fails closed", () => {
  afterEach(cleanup);

  it("renders only supplied fields for an exact ID and version", async () => {
    render(<WorkflowsPage route={detailRoute("wf-a", "2.3.1")} read={readyAdapter()} />);
    await waitFor(() => expect(screen.getByText("Workflow version: 2.3.1")).toBeInTheDocument());
    expect(screen.getByText("Status: Active")).toBeInTheDocument();
    expect(screen.getByText("Created: 2026-01-01T00:00:00Z")).toBeInTheDocument();
    expect(screen.getByText("ExpandPersistentVolumeClaim — Resize the bound claim")).toBeInTheDocument();
    expect(screen.queryByText(/View recorded executions/i)).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /run|select|retry|edit/i })).not.toBeInTheDocument();
  });

  it("renders not recorded for absent action type and registered timestamp", async () => {
    render(<WorkflowsPage route={detailRoute("wf-c", "1.0.0")} read={readyAdapter({ get: { status: "ready", provenance: PROVENANCE, record: records[2] } })} />);
    await waitFor(() => expect(screen.getByText("Action type: Not recorded")).toBeInTheDocument());
    expect(screen.getByText("Registered: Not recorded")).toBeInTheDocument();
  });

  it("renders an action type without a description as its name alone", async () => {
    render(<WorkflowsPage route={detailRoute("wf-b", "1.4.0")} read={readyAdapter({ get: { status: "ready", provenance: PROVENANCE, record: records[1] } })} />);
    await waitFor(() => expect(screen.getByText("GracefulRestart")).toBeInTheDocument());
    expect(screen.queryByText(/—/)).not.toBeInTheDocument();
  });

  it("renders the stored whenNotToUse and preconditions fields when supplied", async () => {
    const withGuardrails = { ...records[0], whenNotToUse: "Do not use during maintenance windows", preconditions: "PVC must be bound" };
    render(<WorkflowsPage route={detailRoute("wf-a", "2.3.1")} read={readyAdapter({ get: { status: "ready", provenance: PROVENANCE, record: withGuardrails } })} />);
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
    render(<WorkflowsPage route={detailRoute("wf-a", "2.3.1")} read={readyAdapter()} onNavigate={onNavigate} />);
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
    ["absent version", detailRoute("wf-a")],
    ["empty version", detailRoute("wf-a", "")],
    ["whitespace version", detailRoute("wf-a", "   ")],
  ])("fails closed for %s without reading anything", async (_name, route) => {
    const read = { list: vi.fn(), get: vi.fn() } as unknown as WorkflowsReadAdapter;
    render(<WorkflowsPage route={route} read={read} />);
    await waitFor(() => expect(screen.getByRole("alert")).toBeInTheDocument());
    // ASVS V5 / FedRAMP AC-3/AC-4 analog: no record, provenance or field from
    // any other workflow version is rendered, and nothing is fetched.
    expect(screen.queryByText(ANY_RECORD)).not.toBeInTheDocument();
    expect(read.get).not.toHaveBeenCalled();
  });

  it.each([
    ["unknown version", { status: "missing" as const, message: "No workflow version matches the requested reference." }],
    ["denied read", { status: "forbidden" as const, message: "The workflow catalog read was denied (HTTP 403)." }],
    ["unavailable read", { status: "unavailable" as const, message: "The workflow catalog read is not available (HTTP 503)." }],
  ])("withholds records and provenance for %s", async (_name, result) => {
    render(<WorkflowsPage route={detailRoute("wf-z", "9.9.9")} read={readyAdapter({ get: result })} />);
    await waitFor(() => expect(screen.getByRole("alert")).toBeInTheDocument());
    expect(screen.queryByText(ANY_RECORD)).not.toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Back to catalog" })).toBeInTheDocument();
  });

  it("echoes only the requested reference, never another record", async () => {
    render(<WorkflowsPage route={detailRoute("wf-z", "1.2.3")} read={readyAdapter({ get: { status: "missing", message: "No workflow version matches the requested reference." } })} />);
    await waitFor(() => expect(screen.getByRole("alert")).toBeInTheDocument());
    expect(screen.queryByText(/wf-a|wf-b|wf-c/)).not.toBeInTheDocument();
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
  });
});
