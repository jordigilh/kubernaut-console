import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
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
    expect(screen.getByText(/not among the records/)).toBeVisible();
    expect(screen.queryByText(/Actor: operator-b/)).not.toBeInTheDocument();
  });

  it("resolves an event beyond the first lifecycle page by following the cursor", async () => {
    let call = 0;
    const adapter = adapterWith(async () => {
      call += 1;
      return call === 1
        ? page({ hasMore: true, nextCursor: "cur-2", lifecycle: { correlationId: "corr-1", caseId: "case-1", events: [event] } })
        : page({ lifecycle: { correlationId: "corr-1", caseId: "case-1", events: [{ ...event, id: "evt-2", time: "2026-02-01T09:20:00Z" }] } });
    });
    render(<AuditEventLiveScreen route={parseConsoleRoute("/audit/events/evt-2", "?correlation=corr-1")!} adapter={adapter} />);
    await waitFor(() => expect(screen.getByText("Event ID: evt-2")).toBeVisible());
    expect(adapter.read).toHaveBeenLastCalledWith("corr-1", { limit: 200, cursor: "cur-2" });
  });

  it("propagates a denied read instead of converting it to missing", async () => {
    const adapter = adapterWith(async () => ({ status: "forbidden" as const, message: "denied" }));
    render(<AuditEventLiveScreen route={parseConsoleRoute("/audit/events/evt-1", "?correlation=corr-1")!} adapter={adapter} />);
    await waitFor(() => expect(screen.getByText(/Access denied/)).toBeVisible());
    expect(screen.queryByText(/not among the records/)).not.toBeInTheDocument();
  });

  it("propagates a malformed-event page as unavailable instead of converting it to missing (no silent drop)", async () => {
    // #334 whole-page contract: a lifecycle page carrying one dot-segment
    // event id fails the whole read closed as unavailable; the detail
    // resolution surfaces that honest state — it can neither serve the
    // valid sibling event (withheld with the page) nor misreport "missing"
    // for what was really a malformed read.
    const adapter = adapterWith(async () => ({ status: "unavailable" as const, message: "The audit lifecycle read returned a malformed event." }));
    render(<AuditEventLiveScreen route={parseConsoleRoute("/audit/events/evt-1", "?correlation=corr-1")!} adapter={adapter} />);
    await waitFor(() => expect(screen.getByText(/The audit lifecycle read returned a malformed event/)).toBeVisible());
    expect(screen.queryByText(/not among the records/)).not.toBeInTheDocument();
    expect(screen.queryByText(/Actor: operator-b/)).not.toBeInTheDocument();
  });

  it("fails closed when the supplied case filter does not match the resolved case (detail)", async () => {
    const adapter = adapterWith(async () => page());
    render(<AuditEventLiveScreen route={parseConsoleRoute("/audit/events/evt-1", "?correlation=corr-1&case=case-other")!} adapter={adapter} />);
    await waitFor(() => expect(screen.getByText(/does not match the supplied case filter/)).toBeVisible());
    expect(screen.queryByText(/Actor: operator-b/)).not.toBeInTheDocument();
  });

  it("never renders the previous event's record under a new event URL (fail-closed navigation)", async () => {
    const adapter = adapterWith(async () => page());
    const { rerender } = render(<AuditEventLiveScreen route={parseConsoleRoute("/audit/events/evt-1", "?correlation=corr-1")!} adapter={adapter} />);
    await waitFor(() => expect(screen.getByText("Actor: operator-b")).toBeVisible());
    rerender(<AuditEventLiveScreen route={parseConsoleRoute("/audit/events/evt-2", "?correlation=corr-1")!} adapter={adapter} />);
    expect(screen.queryByText("Actor: operator-b")).not.toBeInTheDocument();
    await waitFor(() => expect(screen.getByText(/Missing or out of scope/)).toBeVisible());
  });
});

describe("UT-CONSOLE-114-LIVE5: live audit list navigation and paging failures", () => {
  it("follows a changed ?correlation= in the URL instead of keeping the old trail", async () => {
    let readCount = 0;
    const adapter = adapterWith(async (correlationId) => {
      readCount += 1;
      return page({
        correlationId,
        lifecycle: { correlationId, caseId: "case-1", events: [{ ...event, correlationId }] },
      });
    });
    const { rerender } = render(<AuditTrailLiveScreen route={parseConsoleRoute("/audit", "?correlation=corr-1")!} adapter={adapter} />);
    await waitFor(() => expect(screen.getByText("Event ID: evt-1")).toBeVisible());
    rerender(<AuditTrailLiveScreen route={parseConsoleRoute("/audit", "?correlation=corr-2")!} adapter={adapter} />);
    await waitFor(() => expect(adapter.read).toHaveBeenLastCalledWith("corr-2", { limit: 200 }));
    await waitFor(() => expect(screen.getAllByText("Correlation ID: corr-2").length).toBeGreaterThan(0));
    expect(readCount).toBe(2);
  });

  it("keeps loaded events and surfaces the error when a continuation fails", async () => {
    let call = 0;
    const adapter = adapterWith(async () => {
      call += 1;
      return call === 1
        ? page({ hasMore: true, nextCursor: "cur-expired" })
        : { status: "unavailable", message: "The cursor has expired." };
    });
    render(<AuditTrailLiveScreen route={parseConsoleRoute("/audit")!} adapter={adapter} />);
    fireEvent.change(screen.getByLabelText("Query by correlation ID"), { target: { value: "corr-1" } });
    fireEvent.click(screen.getByRole("button", { name: "Read lifecycle" }));
    await waitFor(() => expect(screen.getByRole("button", { name: "Load more events" })).toBeVisible());
    fireEvent.click(screen.getByRole("button", { name: "Load more events" }));
    await waitFor(() => expect(screen.getByText(/cursor has expired/)).toBeVisible());
    expect(screen.getByText("Event ID: evt-1")).toBeVisible();
    expect(screen.getByRole("button", { name: "Load more events" })).toBeEnabled();
  });

  it("renders an unavailable state when the adapter itself rejects", async () => {
    const adapter = { read: vi.fn(async () => { throw new Error("boom"); }) };
    render(<AuditTrailLiveScreen route={parseConsoleRoute("/audit")!} adapter={adapter} />);
    fireEvent.change(screen.getByLabelText("Query by correlation ID"), { target: { value: "corr-1" } });
    fireEvent.click(screen.getByRole("button", { name: "Read lifecycle" }));
    await waitFor(() => expect(screen.getByText(/Unavailable/)).toBeVisible());
    expect(screen.getByText(/did not complete/)).toBeVisible();
  });

  it("invalidates a URL-owned read when the URL correlation is removed", async () => {
    let resolveRead: ((value: AuditLifecyclePageRead) => void) | undefined;
    const adapter = adapterWith(() => new Promise<AuditLifecyclePageRead>((resolve) => { resolveRead = resolve; }));
    const { rerender } = render(<AuditTrailLiveScreen route={parseConsoleRoute("/audit", "?correlation=corr-1")!} adapter={adapter} />);
    // The URL correlation is removed while the read is still in flight.
    rerender(<AuditTrailLiveScreen route={parseConsoleRoute("/audit")!} adapter={adapter} />);
    expect(screen.getByRole("note")).toHaveTextContent(/Enter an exact correlation ID/);
    // The late response must not render records under the cleared URL.
    await act(async () => { resolveRead?.(page()); });
    expect(screen.queryByText(/Event ID: evt-1/)).not.toBeInTheDocument();
    expect(screen.getByRole("note")).toHaveTextContent(/Enter an exact correlation ID/);
  });

  it("clears displayed records when a continuation is denied (AC-6)", async () => {
    let call = 0;
    const adapter = adapterWith(async () => {
      call += 1;
      return call === 1
        ? page({ hasMore: true, nextCursor: "cur-2" })
        : { status: "forbidden" as const, message: "grant revoked mid-read" };
    });
    render(<AuditTrailLiveScreen route={parseConsoleRoute("/audit")!} adapter={adapter} />);
    fireEvent.change(screen.getByLabelText("Query by correlation ID"), { target: { value: "corr-1" } });
    fireEvent.click(screen.getByRole("button", { name: "Read lifecycle" }));
    await waitFor(() => expect(screen.getByRole("button", { name: "Load more events" })).toBeVisible());
    fireEvent.click(screen.getByRole("button", { name: "Load more events" }));
    await waitFor(() => expect(screen.getByText(/Access denied/)).toBeVisible());
    expect(screen.queryByText(/Event ID: evt-1/)).not.toBeInTheDocument();
  });

  it("fails closed when the supplied case filter does not match the resolved case (list)", async () => {
    const adapter = adapterWith(async () => page());
    render(<AuditTrailLiveScreen route={parseConsoleRoute("/audit", "?correlation=corr-1&case=case-other")!} adapter={adapter} />);
    await waitFor(() => expect(screen.getByText(/does not match the supplied case filter/)).toBeVisible());
    expect(screen.queryByText(/Event ID: evt-1/)).not.toBeInTheDocument();
  });

  it("keeps loaded events when a continuation rejects (same guarantee as in-band failure)", async () => {
    let call = 0;
    const adapter = { read: vi.fn(async () => { call += 1; if (call === 1) return page({ hasMore: true, nextCursor: "cur-2" }); throw new Error("cursor read failed"); }) };
    render(<AuditTrailLiveScreen route={parseConsoleRoute("/audit")!} adapter={adapter} />);
    fireEvent.change(screen.getByLabelText("Query by correlation ID"), { target: { value: "corr-1" } });
    fireEvent.click(screen.getByRole("button", { name: "Read lifecycle" }));
    await waitFor(() => expect(screen.getByRole("button", { name: "Load more events" })).toBeVisible());
    fireEvent.click(screen.getByRole("button", { name: "Load more events" }));
    await waitFor(() => expect(screen.getByText(/next page could not be read/)).toBeVisible());
    expect(screen.getByText("Event ID: evt-1")).toBeVisible();
    expect(screen.getByRole("button", { name: "Load more events" })).toBeEnabled();
  });

  it("recovers paging when a fresh load supersedes an in-flight continuation", async () => {
    let call = 0;
    const adapter = adapterWith(async (correlationId) => {
      call += 1;
      // Continuation hangs until superseded; the fresh read resolves with
      // more pages so the recovered button is observable.
      if (call === 2) return new Promise<AuditLifecyclePageRead>(() => {});
      return page({
        correlationId,
        lifecycle: { correlationId, caseId: "case-1", events: [{ ...event, correlationId }] },
        hasMore: true,
        nextCursor: `cur-${call}`,
      });
    });
    render(<AuditTrailLiveScreen route={parseConsoleRoute("/audit")!} adapter={adapter} />);
    fireEvent.change(screen.getByLabelText("Query by correlation ID"), { target: { value: "corr-1" } });
    fireEvent.click(screen.getByRole("button", { name: "Read lifecycle" }));
    await waitFor(() => expect(screen.getByRole("button", { name: "Load more events" })).toBeVisible());
    fireEvent.click(screen.getByRole("button", { name: "Load more events" }));
    // The continuation is in flight: the button relabels to "Loading…" and disables.
    await waitFor(() => expect(screen.getByRole("button", { name: "Loading…" })).toBeDisabled());
    // A fresh query supersedes the hanging continuation.
    fireEvent.change(screen.getByLabelText("Query by correlation ID"), { target: { value: "corr-1" } });
    fireEvent.click(screen.getByRole("button", { name: "Read lifecycle" }));
    await waitFor(() => expect(screen.getByText("Event ID: evt-1")).toBeVisible());
    // Paging must not be deadlocked by the superseded continuation.
    expect(screen.getByRole("button", { name: "Load more events" })).toBeEnabled();
  });

  it("auto-reads a deep-linked correlation when the adapter arrives late", async () => {
    const adapter = adapterWith(async () => page());
    const { rerender } = render(<AuditTrailLiveScreen route={parseConsoleRoute("/audit", "?correlation=corr-1")!} />);
    expect(screen.getByText(/Not live-ready/i)).toBeVisible();
    rerender(<AuditTrailLiveScreen route={parseConsoleRoute("/audit", "?correlation=corr-1")!} adapter={adapter} />);
    await waitFor(() => expect(adapter.read).toHaveBeenCalledWith("corr-1", { limit: 200 }));
    await waitFor(() => expect(screen.getByText("Event ID: evt-1")).toBeVisible());
  });

  it("never appends a drifted page when the total changes while paging (frozen-contract drift signal)", async () => {
    let call = 0;
    const adapter = adapterWith(async () => {
      call += 1;
      return page({
        hasMore: call === 1,
        nextCursor: call === 1 ? "cur-2" : undefined,
        total: call === 1 ? 2 : 3,
        lifecycle: {
          correlationId: "corr-1",
          caseId: "case-1",
          events: call === 1 ? [event] : [{ ...event, id: "evt-drifted", time: "2026-02-01T09:30:00Z" }],
        },
      });
    });
    render(<AuditTrailLiveScreen route={parseConsoleRoute("/audit")!} adapter={adapter} />);
    fireEvent.change(screen.getByLabelText("Query by correlation ID"), { target: { value: "corr-1" } });
    fireEvent.click(screen.getByRole("button", { name: "Read lifecycle" }));
    await waitFor(() => expect(screen.getByRole("button", { name: "Load more events" })).toBeVisible());
    fireEvent.click(screen.getByRole("button", { name: "Load more events" }));
    await waitFor(() => expect(screen.getByText(/record count changed while paging/)).toBeVisible());
    // The drifted page is never appended: loaded events kept, drifted event absent.
    expect(screen.getByText("Event ID: evt-1")).toBeVisible();
    expect(screen.queryByText("Event ID: evt-drifted")).not.toBeInTheDocument();
  });

  it("keeps a stale page stale even when more pages remain", async () => {
    const adapter = adapterWith(async () => page({ status: "stale", hasMore: true, nextCursor: "cur-2" }));
    render(<AuditTrailLiveScreen route={parseConsoleRoute("/audit")!} adapter={adapter} />);
    fireEvent.change(screen.getByLabelText("Query by correlation ID"), { target: { value: "corr-1" } });
    fireEvent.click(screen.getByRole("button", { name: "Read lifecycle" }));
    await waitFor(() => expect(screen.getByText("Event ID: evt-1")).toBeVisible());
    expect(screen.getByText(/Stale/)).toBeVisible();
    expect(screen.queryByText(/Partial/)).not.toBeInTheDocument();
  });
});
