import { fireEvent, render, screen, within } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { WorkflowsPage } from "./workflows-page";
import type { ConsoleRoute } from "./routes";
import { workflowFixtures } from "./workflow-fixtures";

const catalogRoute: ConsoleRoute = { screenId: "workflows.catalog", params: {}, query: {} };
function detailRoute(workflowId: string, version?: string): ConsoleRoute {
  return { screenId: "workflows.detail", params: { workflowId }, query: version === undefined ? {} : { version } };
}

describe("UT-CONSOLE-113-010: catalog presentation is honest synthetic data", () => {
  it("renders the persistent synthetic notice and authored provenance together with records", () => {
    render(<WorkflowsPage route={catalogRoute} />);
    // D4 co-presence: records never render as a plain live-ready read without
    // the notice and the authored fixture provenance.
    expect(screen.getByText(/Synthetic catalog preview — not live data/i)).toBeInTheDocument();
    expect(screen.getByText(new RegExp(`Source: ${workflowFixtures.source} · Observed: ${workflowFixtures.observedAt}`))).toBeInTheDocument();
    expect(screen.getByRole("heading", { name: "Workflows", level: 1 })).toBeInTheDocument();
  });

  it("pins the authored observedAt so freshness is never manufactured (SOC2 CC7.1 analog)", () => {
    render(<WorkflowsPage route={catalogRoute} />);
    // D5: the authored fixture value is shown verbatim; a silent refresh to
    // Date.now() would break this assertion.
    expect(screen.getByText(/Observed: 2026-01-01T00:00:00Z/)).toBeInTheDocument();
  });

  it("offers no operational controls and performs no network or storage access", () => {
    const fetch = vi.spyOn(globalThis, "fetch");
    const storage = vi.spyOn(Storage.prototype, "setItem");
    render(<WorkflowsPage route={catalogRoute} />);
    fireEvent.click(screen.getByRole("tab", { name: "Action types" }));
    expect(screen.queryByRole("button", { name: /run|select|retry|edit|delete|override|execute|approve|deploy/i })).not.toBeInTheDocument();
    expect(fetch).not.toHaveBeenCalled();
    expect(storage).not.toHaveBeenCalled();
    fetch.mockRestore(); storage.mockRestore();
  });
});

describe("UT-CONSOLE-113-011: catalog tabs and filters", () => {
  it("switches between the catalog and action-types tabs with an accessible tab pattern", () => {
    render(<WorkflowsPage route={catalogRoute} />);
    const tablist = screen.getByRole("tablist", { name: "Workflow catalog views" });
    const catalogTab = within(tablist).getByRole("tab", { name: "Workflows catalog" });
    const actionTypesTab = within(tablist).getByRole("tab", { name: "Action types" });
    expect(catalogTab).toHaveAttribute("aria-selected", "true");
    expect(actionTypesTab).toHaveAttribute("aria-selected", "false");
    fireEvent.click(actionTypesTab);
    expect(actionTypesTab).toHaveAttribute("aria-selected", "true");
    expect(screen.getByRole("tabpanel", { name: "Action types" })).toBeVisible();
    expect(screen.getByText("GracefulRestart")).toBeInTheDocument();
    actionTypesTab.focus();
    fireEvent.keyDown(actionTypesTab, { key: "ArrowLeft" });
    expect(catalogTab).toHaveAttribute("aria-selected", "true");
    // WAI-ARIA tabs: focus follows the arrow key together with selection.
    expect(document.activeElement).toBe(catalogTab);
    expect(screen.getByRole("tabpanel", { name: "Workflows catalog" })).toBeVisible();
  });

  it("narrows the catalog by category, status and text without broadening", () => {
    render(<WorkflowsPage route={catalogRoute} />);
    const table = () => screen.getByRole("table");
    expect(within(table()).getAllByRole("row")).toHaveLength(workflowFixtures.workflows.length + 1);
    fireEvent.change(screen.getByLabelText("Category"), { target: { value: "Storage" } });
    expect(within(table()).getAllByRole("row")).toHaveLength(2);
    // Valid empty (a filter combination with no matches), not unavailable and
    // not a widened list: the read stays ready and the message is explicit.
    fireEvent.change(screen.getByLabelText("Filter by ID or name"), { target: { value: "graceful" } });
    expect(screen.getByText(/No workflow versions match the current filters/i)).toBeInTheDocument();
    expect(screen.queryByRole("table")).not.toBeInTheDocument();
    fireEvent.change(screen.getByLabelText("Filter by ID or name"), { target: { value: "" } });
    fireEvent.change(screen.getByLabelText("Category"), { target: { value: "" } });
    fireEvent.change(screen.getByLabelText("Status"), { target: { value: "Deprecated" } });
    expect(within(table()).getByText("Relax pod disruption budget")).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText("Status"), { target: { value: "" } });
    fireEvent.change(screen.getByLabelText("Filter by ID or name"), { target: { value: "graceful" } });
    expect(within(table()).getAllByRole("row")).toHaveLength(2);
  });

  it("links each row to the exact workflow version", () => {
    render(<WorkflowsPage route={catalogRoute} />);
    const link = screen.getByRole("link", { name: "Open workflow wf-fixture-02 version 2.3.1" });
    expect(link).toHaveAttribute("href", "/workflows/wf-fixture-02?version=2.3.1");
  });

  it("uses host navigation for ordinary clicks and native behavior otherwise", () => {
    const onNavigate = vi.fn();
    render(<WorkflowsPage route={catalogRoute} onNavigate={onNavigate} />);
    const link = screen.getByRole("link", { name: "Open workflow wf-fixture-02 version 2.3.1" });
    fireEvent.click(link);
    expect(onNavigate).toHaveBeenCalledWith("/workflows/wf-fixture-02?version=2.3.1");
  });

  it("keeps the filter form inert: submitting reloads nothing", () => {
    render(<WorkflowsPage route={catalogRoute} />);
    const form = screen.getByLabelText("Filter by ID or name").closest("form")!;
    fireEvent.submit(form);
    expect(screen.getByRole("heading", { name: "Workflows", level: 1 })).toBeInTheDocument();
    expect(within(screen.getByRole("table")).getAllByRole("row")).toHaveLength(workflowFixtures.workflows.length + 1);
  });

  it("makes the selected tab panel keyboard-focusable (WAI-ARIA tabs)", () => {
    render(<WorkflowsPage route={catalogRoute} />);
    const actionTypesTab = screen.getByRole("tab", { name: "Action types" });
    fireEvent.click(actionTypesTab);
    const panel = screen.getByRole("tabpanel", { name: "Action types" });
    panel.focus();
    expect(document.activeElement).toBe(panel);
    // Arrow keys keep working from the focused panel's tab.
    fireEvent.keyDown(actionTypesTab, { key: "ArrowLeft" });
    expect(screen.getByRole("tab", { name: "Workflows catalog" })).toHaveAttribute("aria-selected", "true");
    screen.getByRole("tabpanel", { name: "Workflows catalog" }).focus();
    expect(document.activeElement).toBe(screen.getByRole("tabpanel", { name: "Workflows catalog" }));
  });

  it("preserves native anchor behavior for modified clicks (open in new tab/window)", () => {
    const onNavigate = vi.fn();
    render(<WorkflowsPage route={catalogRoute} onNavigate={onNavigate} />);
    const link = screen.getByRole("link", { name: "Open workflow wf-fixture-02 version 2.3.1" });
    for (const modifiers of [{ metaKey: true }, { ctrlKey: true }, { shiftKey: true }, { altKey: true }]) {
      fireEvent.click(link, modifiers);
    }
    expect(onNavigate).not.toHaveBeenCalled();
  });

  it("records absent action types as not recorded, never fabricated", () => {
    render(<WorkflowsPage route={detailRoute("wf-fixture-01", "1.0.7")} />);
    expect(screen.getByText("Action types: Not recorded")).toBeInTheDocument();
    expect(screen.queryByRole("list")).not.toBeInTheDocument();
  });

  it("ignores non-arrow keys on the tablist and keeps modified Back clicks native", () => {
    const onNavigate = vi.fn();
    render(<WorkflowsPage route={detailRoute("wf-fixture-02", "2.3.1")} onNavigate={onNavigate} />);
    fireEvent.click(screen.getByRole("link", { name: "Back to catalog" }), { metaKey: true });
    expect(onNavigate).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("link", { name: "Back to catalog" }));
    expect(onNavigate).toHaveBeenCalledWith("/workflows");
    const { unmount } = render(<WorkflowsPage route={catalogRoute} />);
    const tab = screen.getByRole("tab", { name: "Action types" });
    fireEvent.keyDown(tab, { key: "Enter" });
    expect(tab).toHaveAttribute("aria-selected", "false");
    unmount();
  });
});

describe("UT-CONSOLE-113-012: detail resolution is exact and fails closed", () => {
  it("renders only supplied fields for an exact ID and version", () => {
    render(<WorkflowsPage route={detailRoute("wf-fixture-02", "2.3.1")} />);
    expect(screen.getByText("Workflow version: 2.3.1")).toBeInTheDocument();
    expect(screen.getByText("Category: Storage")).toBeInTheDocument();
    expect(screen.getByText("ExpandPersistentVolumeClaim — Resize the bound claim")).toBeInTheDocument();
    // The executions screen is not part of the #113 mount; no link to it.
    expect(screen.queryByText(/View recorded executions/i)).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /run|select|retry|edit/i })).not.toBeInTheDocument();
  });

  it("places Back to catalog above the title", () => {
    render(<WorkflowsPage route={detailRoute("wf-fixture-02", "2.3.1")} />);
    const back = screen.getByRole("link", { name: "Back to catalog" });
    const heading = screen.getByRole("heading", { name: "Workflow detail", level: 1 });
    expect(back.compareDocumentPosition(heading) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(back).toHaveAttribute("href", "/workflows");
  });

  it.each([
    ["absent version", detailRoute("wf-fixture-02")],
    ["empty version", detailRoute("wf-fixture-02", "")],
    ["whitespace version", detailRoute("wf-fixture-02", "   ")],
    ["unknown version", detailRoute("wf-fixture-02", "9.9.9")],
    ["unknown workflow id", detailRoute("wf-fixture-99", "2.3.1")],
  ])("fails closed for %s with no fallback to another record", (_name, route) => {
    const { unmount } = render(<WorkflowsPage route={route} />);
    expect(screen.getByRole("alert")).toBeInTheDocument();
    // ASVS V5 / FedRAMP AC-3/AC-4 analog: no record, provenance or field from
    // any other workflow version is rendered.
    expect(screen.queryByText(/Source: Synthetic workflow fixture|Workflow version:|Category:|Status:|Action types:/)).not.toBeInTheDocument();
    expect(screen.queryByRole("link", { name: "Back to catalog" })).toBeInTheDocument();
    unmount();
  });

  it("echoes only the requested reference, never another record", () => {
    render(<WorkflowsPage route={detailRoute("wf-fixture-99", "1.2.3")} />);
    expect(screen.getByText(/workflowId: wf-fixture-99/)).toBeInTheDocument();
    expect(screen.getByText(/version 1\.2\.3/)).toBeInTheDocument();
    expect(screen.queryByText(/wf-fixture-0[1-6]/)).not.toBeInTheDocument();
  });
});
