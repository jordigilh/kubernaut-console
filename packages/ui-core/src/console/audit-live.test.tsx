import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AuditEventLiveScreen, AuditTrailLiveScreen } from "./audit-live";
import type { AuditLifecycleAdapter, AuditLifecyclePageRead } from "./audit-adapter";
import type { AuditEventRecord } from "./audit-screen";
import { parseConsoleRoute } from "./routes";

const event: AuditEventRecord = {
  id: "evt-1", caseId: "case-1", correlationId: "corr-1", version: "1.0",
  time: "2026-02-01T09:10:00Z", phase: "Approval", category: "approval", action: "approval.decided", outcome: "approved",
  actor: { kind: "human", name: "operator-b" }, initiator: "initiator-a", reviewer: "operator-b", reason: "Recorded rationale",
};

const page = (overrides: Partial<AuditLifecyclePageRead> = {}): AuditLifecyclePageRead => ({
  status: "ready",
  correlationId: "corr-1",
  lifecycle: { correlationId: "corr-1", caseId: "case-1", events: [event] },
  completeness: "complete",
  retention: "Minimum 90 days",
  paging: "2 events on record",
  hasMore: false,
  ...overrides,
});

const adapterWith = (impl: (correlationId: string, options?: { limit?: number; cursor?: string }) => Promise<AuditLifecyclePageRead>): AuditLifecycleAdapter => ({ read: vi.fn(impl) });

afterEach(() => cleanup());

describe("UT-CONSOLE-114-LIVE3: live audit list container", () => {
  it("renders the honest not-live-ready state without an adapter", () => {
    render(<AuditTrailLiveScreen route={parseConsoleRoute("/audit")!} />);
    expect(screen.getByText(/Not live-ready/i)).toBeVisible();
    expect(screen.queryByLabelText("Query by correlation ID")).not.toBeInTheDocument();
  });

  it("shows the query prompt without fetching before a query is submitted", () => {
    const adapter = adapterWith(async () => page());
    render(<AuditTrailLiveScreen route={parseConsoleRoute("/audit")!} adapter={adapter} />);
    expect(screen.getByRole("note")).toHaveTextContent(/Enter an exact correlation ID/);
    expect(adapter.read).not.toHaveBeenCalled();
  });

  it("reads the lifecycle on submit and renders the reconstructed trail (BR-AUDIT-005)", async () => {
    const adapter = adapterWith(async () => page());
    render(<AuditTrailLiveScreen route={parseConsoleRoute("/audit")!} adapter={adapter} />);
    fireEvent.change(screen.getByLabelText("Query by correlation ID"), { target: { value: "corr-1" } });
    fireEvent.click(screen.getByRole("button", { name: "Read lifecycle" }));
    await waitFor(() => expect(screen.getByText("Event ID: evt-1")).toBeVisible());
    expect(adapter.read).toHaveBeenCalledWith("corr-1", { limit: 200 });
    expect(screen.getAllByText("Correlation ID: corr-1").length).toBeGreaterThan(0);
    expect(screen.getByText("Phase: Approval")).toBeVisible();
  });

  it("auto-reads a deep-linked ?correlation= query once on mount", () => {
    const adapter = adapterWith(async () => page());
    render(<AuditTrailLiveScreen route={parseConsoleRoute("/audit", "?correlation=corr-1")!} adapter={adapter} />);
    expect(adapter.read).toHaveBeenCalledWith("corr-1", { limit: 200 });
  });

  it("appends pages through Load more and marks the read partial while pages remain", async () => {
    let call = 0;
    const adapter = adapterWith(async (_correlationId, _options) => {
      call += 1;
      return call === 1
        ? page({ hasMore: true, nextCursor: "cur-2", lifecycle: { correlationId: "corr-1", caseId: "case-1", events: [event] } })
        : page({ hasMore: false, lifecycle: { correlationId: "corr-1", caseId: "case-1", events: [{ ...event, id: "evt-2", time: "2026-02-01T09:20:00Z" }] } });
    });
    render(<AuditTrailLiveScreen route={parseConsoleRoute("/audit")!} adapter={adapter} />);
    fireEvent.change(screen.getByLabelText("Query by correlation ID"), { target: { value: "corr-1" } });
    fireEvent.click(screen.getByRole("button", { name: "Read lifecycle" }));
    await waitFor(() => expect(screen.getByRole("button", { name: "Load more events" })).toBeVisible());
    expect(screen.getByText(/Partial/)).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Load more events" }));
    await waitFor(() => expect(screen.getByText("Event ID: evt-2")).toBeVisible());
    expect(screen.queryByRole("button", { name: "Load more events" })).not.toBeInTheDocument();
    expect(adapter.read).toHaveBeenLastCalledWith("corr-1", { cursor: "cur-2", limit: 200 });
  });

  it("renders the server's authority on access and availability (AC-6 fail-closed)", async () => {
    const adapter = adapterWith(async () => ({ status: "forbidden", message: "denied" }));
    render(<AuditTrailLiveScreen route={parseConsoleRoute("/audit")!} adapter={adapter} />);
    fireEvent.change(screen.getByLabelText("Query by correlation ID"), { target: { value: "corr-1" } });
    fireEvent.click(screen.getByRole("button", { name: "Read lifecycle" }));
    await waitFor(() => expect(screen.getByText(/Access denied/)).toBeVisible());
    expect(screen.queryByText(/Event ID:/)).not.toBeInTheDocument();
  });
});

describe("UT-CONSOLE-114-LIVE4: live audit event detail container", () => {
  it("renders the honest not-live-ready state without an adapter", () => {
    render(<AuditEventLiveScreen route={parseConsoleRoute("/audit/events/evt-1")!} />);
    expect(screen.getByText(/Not live-ready/i)).toBeVisible();
  });

  it("fails closed with guidance when no correlation ID is supplied", () => {
    render(<AuditEventLiveScreen route={parseConsoleRoute("/audit/events/evt-1")!} adapter={adapterWith(async () => page())} />);
    expect(screen.getByText(/Missing or out of scope/)).toBeVisible();
    expect(screen.getByText(/No correlation ID is supplied/)).toBeVisible();
  });

  it("resolves the exact event within the correlation's loaded lifecycle and returns to the scoped list", async () => {
    const adapter = adapterWith(async () => page());
    render(<AuditEventLiveScreen route={parseConsoleRoute("/audit/events/evt-1", "?correlation=corr-1")!} adapter={adapter} />);
    await waitFor(() => expect(screen.getByText("Actor: operator-b")).toBeVisible());
    expect(screen.getByText("Initiator: initiator-a")).toBeVisible();
    expect(screen.getByRole("link", { name: "Back to audit trail" })).toHaveAttribute("href", "/audit?correlation=corr-1");
  });

  it("fails closed when the event is not among the loaded records", async () => {
    const adapter = adapterWith(async () => page());
    render(<AuditEventLiveScreen route={parseConsoleRoute("/audit/events/evt-other", "?correlation=corr-1")!} adapter={adapter} />);
    await waitFor(() => expect(screen.getByText(/Missing or out of scope/)).toBeVisible());
    expect(screen.getByText(/not among the loaded records/)).toBeVisible();
    expect(screen.queryByText(/Actor: operator-b/)).not.toBeInTheDocument();
  });
});
