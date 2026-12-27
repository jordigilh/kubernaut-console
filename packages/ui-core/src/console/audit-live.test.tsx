import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AuditEventLiveScreen, AuditTrailLiveScreen, AUDIT_PAGE_SIZE } from "./audit-live";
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

// #397 (short-page stop rule): a legitimate continuation requires a FULL
// first page — a short page with hasMore:true is the defensive-stop case.
const fullEvents = (prefix: string) => Array.from({ length: AUDIT_PAGE_SIZE }, (_, i) => ({ ...event, id: `${prefix}-${i}`, time: "2026-02-01T09:00:00Z" }));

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
    expect(adapter.read).toHaveBeenCalledWith("corr-1", { limit: AUDIT_PAGE_SIZE });
    expect(screen.getAllByText("Correlation ID: corr-1").length).toBeGreaterThan(0);
    expect(screen.getByText("Phase: Approval")).toBeVisible();
  });

  it("auto-reads a deep-linked ?correlation= query once on mount", () => {
    const adapter = adapterWith(async () => page());
    render(<AuditTrailLiveScreen route={parseConsoleRoute("/audit", "?correlation=corr-1")!} adapter={adapter} />);
    expect(adapter.read).toHaveBeenCalledWith("corr-1", { limit: AUDIT_PAGE_SIZE });
  });

  it("appends pages through Load more and marks the read partial while pages remain", async () => {
    let call = 0;
    const adapter = adapterWith(async (_correlationId, _options) => {
      call += 1;
      return call === 1
        ? page({ hasMore: true, nextCursor: "cur-2", lifecycle: { correlationId: "corr-1", caseId: "case-1", events: fullEvents("evt-p1") } })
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
    expect(adapter.read).toHaveBeenLastCalledWith("corr-1", { cursor: "cur-2", limit: AUDIT_PAGE_SIZE });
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
        ? page({ hasMore: true, nextCursor: "cur-2", lifecycle: { correlationId: "corr-1", caseId: "case-1", events: fullEvents("evt-p1") } })
        : page({ lifecycle: { correlationId: "corr-1", caseId: "case-1", events: [{ ...event, id: "evt-2", time: "2026-02-01T09:20:00Z" }] } });
    });
    render(<AuditEventLiveScreen route={parseConsoleRoute("/audit/events/evt-2", "?correlation=corr-1")!} adapter={adapter} />);
    await waitFor(() => expect(screen.getByText("Event ID: evt-2")).toBeVisible());
    expect(adapter.read).toHaveBeenLastCalledWith("corr-1", { limit: AUDIT_PAGE_SIZE, cursor: "cur-2" });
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
    await waitFor(() => expect(adapter.read).toHaveBeenLastCalledWith("corr-2", { limit: AUDIT_PAGE_SIZE }));
    await waitFor(() => expect(screen.getAllByText("Correlation ID: corr-2").length).toBeGreaterThan(0));
    expect(readCount).toBe(2);
  });

  it("keeps loaded events and surfaces the error when a continuation fails", async () => {
    let call = 0;
    const adapter = adapterWith(async () => {
      call += 1;
      return call === 1
        ? page({ hasMore: true, nextCursor: "cur-expired", lifecycle: { correlationId: "corr-1", caseId: "case-1", events: fullEvents("evt-p1") } })
        : { status: "unavailable", message: "The cursor has expired." };
    });
    render(<AuditTrailLiveScreen route={parseConsoleRoute("/audit")!} adapter={adapter} />);
    fireEvent.change(screen.getByLabelText("Query by correlation ID"), { target: { value: "corr-1" } });
    fireEvent.click(screen.getByRole("button", { name: "Read lifecycle" }));
    await waitFor(() => expect(screen.getByRole("button", { name: "Load more events" })).toBeVisible());
    fireEvent.click(screen.getByRole("button", { name: "Load more events" }));
    await waitFor(() => expect(screen.getByText(/cursor has expired/)).toBeVisible());
    expect(screen.getByText("Event ID: evt-p1-0")).toBeVisible();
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
        ? page({ hasMore: true, nextCursor: "cur-2", lifecycle: { correlationId: "corr-1", caseId: "case-1", events: fullEvents("evt-p1") } })
        : { status: "forbidden" as const, message: "grant revoked mid-read" };
    });
    render(<AuditTrailLiveScreen route={parseConsoleRoute("/audit")!} adapter={adapter} />);
    fireEvent.change(screen.getByLabelText("Query by correlation ID"), { target: { value: "corr-1" } });
    fireEvent.click(screen.getByRole("button", { name: "Read lifecycle" }));
    await waitFor(() => expect(screen.getByRole("button", { name: "Load more events" })).toBeVisible());
    fireEvent.click(screen.getByRole("button", { name: "Load more events" }));
    await waitFor(() => expect(screen.getByText(/Access denied/)).toBeVisible());
    expect(screen.queryByText(/Event ID: evt-p1-0/)).not.toBeInTheDocument();
  });

  it("fails closed when the supplied case filter does not match the resolved case (list)", async () => {
    const adapter = adapterWith(async () => page());
    render(<AuditTrailLiveScreen route={parseConsoleRoute("/audit", "?correlation=corr-1&case=case-other")!} adapter={adapter} />);
    await waitFor(() => expect(screen.getByText(/does not match the supplied case filter/)).toBeVisible());
    expect(screen.queryByText(/Event ID: evt-1/)).not.toBeInTheDocument();
  });

  it("keeps loaded events when a continuation rejects (same guarantee as in-band failure)", async () => {
    let call = 0;
    const adapter = { read: vi.fn(async () => { call += 1; if (call === 1) return page({ hasMore: true, nextCursor: "cur-2", lifecycle: { correlationId: "corr-1", caseId: "case-1", events: fullEvents("evt-p1") } }); throw new Error("cursor read failed"); }) };
    render(<AuditTrailLiveScreen route={parseConsoleRoute("/audit")!} adapter={adapter} />);
    fireEvent.change(screen.getByLabelText("Query by correlation ID"), { target: { value: "corr-1" } });
    fireEvent.click(screen.getByRole("button", { name: "Read lifecycle" }));
    await waitFor(() => expect(screen.getByRole("button", { name: "Load more events" })).toBeVisible());
    fireEvent.click(screen.getByRole("button", { name: "Load more events" }));
    await waitFor(() => expect(screen.getByText(/next page could not be read/)).toBeVisible());
    expect(screen.getByText("Event ID: evt-p1-0")).toBeVisible();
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
        lifecycle: { correlationId, caseId: "case-1", events: [...fullEvents(`evt-p${call}`), { ...event, correlationId }] },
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
    await waitFor(() => expect(adapter.read).toHaveBeenCalledWith("corr-1", { limit: AUDIT_PAGE_SIZE }));
    await waitFor(() => expect(screen.getByText("Event ID: evt-1")).toBeVisible());
  });

  it("never appends a drifted page when the total changes while paging (frozen-contract drift signal)", async () => {
    // #397: first page is FULL (AUDIT_PAGE_SIZE events) so the continuation is
    // legitimate under the short-page stop rule; the drift arm itself is
    // unchanged pre-existing behavior (GREEN-pinned regression guard,
    // UT-CONSOLE-397-032 trail arm).
    let call = 0;
    // OCR round-4 (low): the full-page fixture reuses the shared fullEvents
    // factory — no third inline full-page rebuild to drift from the
    // short-page stop-rule cells.
    const full = fullEvents("evt-1");
    const adapter = adapterWith(async () => {
      call += 1;
      return page({
        hasMore: call === 1,
        nextCursor: call === 1 ? "cur-2" : undefined,
        total: call === 1 ? 201 : 202,
        lifecycle: {
          correlationId: "corr-1",
          caseId: "case-1",
          events: call === 1 ? full : [{ ...event, id: "evt-drifted", time: "2026-02-01T09:30:00Z" }],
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
    expect(screen.getByText("Event ID: evt-1-0")).toBeVisible();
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

describe("UT-CONSOLE-397-031: short-page stop rule (R4-2 consumer port) — a short page with an offered continuation stops paging", () => {
  it("trail loop: retires Load-more, keeps the page's own status (no Partial coercion) and shows the honest short-page note", async () => {
    const adapter = adapterWith(async () => page({ hasMore: true, nextCursor: "cur-2" }));
    render(<AuditTrailLiveScreen route={parseConsoleRoute("/audit")!} adapter={adapter} />);
    fireEvent.change(screen.getByLabelText("Query by correlation ID"), { target: { value: "corr-1" } });
    fireEvent.click(screen.getByRole("button", { name: "Read lifecycle" }));
    await waitFor(() => expect(screen.getByText(/short page/)).toBeVisible());
    expect(screen.queryByRole("button", { name: "Load more events" })).not.toBeInTheDocument();
    expect(screen.queryByText(/Partial/)).not.toBeInTheDocument();
    expect(screen.getByText("Event ID: evt-1")).toBeVisible();
  });

  it("trail loop: a short terminal page (hasMore:false) stays a normal terminal read — no defensive note", async () => {
    const adapter = adapterWith(async () => page());
    render(<AuditTrailLiveScreen route={parseConsoleRoute("/audit")!} adapter={adapter} />);
    fireEvent.change(screen.getByLabelText("Query by correlation ID"), { target: { value: "corr-1" } });
    fireEvent.click(screen.getByRole("button", { name: "Read lifecycle" }));
    await waitFor(() => expect(screen.getByText("Event ID: evt-1")).toBeVisible());
    expect(screen.queryByText(/short page/)).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Load more events" })).not.toBeInTheDocument();
  });

  it("scan loop: a short page stops the scan even when the server offers a continuation", async () => {
    let call = 0;
    const fullPage = (n: number, count: number) => page({
      hasMore: true,
      nextCursor: `cur-${n + 1}`,
      lifecycle: { correlationId: "corr-1", caseId: "case-1", events: Array.from({ length: count }, (_, i) => ({ ...event, id: `evt-${n}-${i}`, time: "2026-02-01T09:00:00Z" })) },
    });
    const adapter = adapterWith(async () => {
      call += 1;
      if (call === 1) return fullPage(1, AUDIT_PAGE_SIZE);
      if (call === 2) return fullPage(2, 50);
      return fullPage(3, 10);
    });
    render(<AuditEventLiveScreen route={parseConsoleRoute("/audit/events/evt-absent", "?correlation=corr-1")!} adapter={adapter} />);
    // Grounded round-5: the defensive stop fails closed to unavailable with
    // the honest hedge — the read cannot prove absence, so the definitive
    // "missing" label must not render.
    await waitFor(() => expect(screen.getByText(/may exist beyond the loaded records/)).toBeVisible());
    expect(screen.queryByText(/Missing or out of scope/)).not.toBeInTheDocument();
    // The short page is terminal: the offered cur-3 continuation is never read.
    expect(adapter.read).toHaveBeenCalledTimes(2);
  });
});

describe("Grounded round-7 (F6): hasMore without a usable cursor is surfaced honestly", () => {
  it("a full page with hasMore:true and NO cursor renders the note, retires Load-more, and keeps the trail", async () => {
    const adapter = adapterWith(async () => page({
      hasMore: true,
      nextCursor: undefined,
      lifecycle: { correlationId: "corr-1", caseId: "case-1", events: fullEvents("evt-nocursor") },
    }));
    render(<AuditTrailLiveScreen route={parseConsoleRoute("/audit")!} adapter={adapter} />);
    fireEvent.change(screen.getByLabelText("Query by correlation ID"), { target: { value: "corr-1" } });
    fireEvent.click(screen.getByRole("button", { name: "Read lifecycle" }));
    // The rejected shape is NAMED — never a silent terminal read.
    await waitFor(() => expect(screen.getByText(/without a usable continuation cursor/)).toBeVisible());
    // No retry affordance that could never succeed.
    expect(screen.queryByRole("button", { name: "Load more events" })).not.toBeInTheDocument();
    // Loaded events are kept.
    expect(screen.getByText(`Event ID: evt-nocursor-0`)).toBeVisible();
    expect(adapter.read).toHaveBeenCalledTimes(1);
  });
});

describe("OCR 074e31c: exactly-AUDIT_PAGE_SIZE continuation boundary", () => {
  it(`a page of EXACTLY ${AUDIT_PAGE_SIZE} events with hasMore:true is a legitimate continuation — Load-more stays visible`, async () => {
    const adapter = adapterWith(async () => page({
      hasMore: true,
      nextCursor: "cur-2",
      lifecycle: { correlationId: "corr-1", caseId: "case-1", events: fullEvents("evt-exact") },
    }));
    render(<AuditTrailLiveScreen route={parseConsoleRoute("/audit")!} adapter={adapter} />);
    fireEvent.change(screen.getByLabelText("Query by correlation ID"), { target: { value: "corr-1" } });
    fireEvent.click(screen.getByRole("button", { name: "Read lifecycle" }));
    await waitFor(() => expect(screen.getByText("Event ID: evt-exact-0")).toBeVisible());
    expect(screen.getByRole("button", { name: "Load more events" })).toBeVisible();
    expect(screen.queryByText(/short page/)).not.toBeInTheDocument();
  });
});

describe("UT-CONSOLE-397-030: full-page terminal behavior stays terminal (GREEN-pinned guard)", () => {
  it(`trail loop: a full ${AUDIT_PAGE_SIZE}-event page with hasMore:false renders ready with no Load-more button`, async () => {
    const adapter = adapterWith(async () => page({
      hasMore: false,
      lifecycle: { correlationId: "corr-1", caseId: "case-1", events: fullEvents("evt-full") },
    }));
    render(<AuditTrailLiveScreen route={parseConsoleRoute("/audit")!} adapter={adapter} />);
    fireEvent.change(screen.getByLabelText("Query by correlation ID"), { target: { value: "corr-1" } });
    fireEvent.click(screen.getByRole("button", { name: "Read lifecycle" }));
    await waitFor(() => expect(screen.getByText("Event ID: evt-full-0")).toBeVisible());
    expect(screen.queryByRole("button", { name: "Load more events" })).not.toBeInTheDocument();
    expect(screen.queryByText(/Partial/)).not.toBeInTheDocument();
    expect(screen.queryByText(/short page/)).not.toBeInTheDocument();
  });

  it("Grounded round-11 (O4): a short CONTINUATION page stops paging mid-trail — events kept, Load-more retired, note rendered", async () => {
    // The stop rule also fires on a short page 2 (a full
    // AUDIT_PAGE_SIZE first page, then a short one with hasMore:true +
    // cursor) — the accumulated events
    // are kept and the composed read keeps the page's own status.
    let call = 0;
    const adapter = adapterWith(async () => {
      call += 1;
      if (call === 1) return page({ hasMore: true, nextCursor: "cur-2", lifecycle: { correlationId: "corr-1", caseId: "case-1", events: fullEvents("evt-p1") } });
      return page({ hasMore: true, nextCursor: "cur-3", lifecycle: { correlationId: "corr-1", caseId: "case-1", events: Array.from({ length: 50 }, (_, i) => ({ ...event, id: `evt-p2-${i}`, time: "2026-02-01T09:10:00Z" })) } });
    });
    render(<AuditTrailLiveScreen route={parseConsoleRoute("/audit")!} adapter={adapter} />);
    fireEvent.change(screen.getByLabelText("Query by correlation ID"), { target: { value: "corr-1" } });
    fireEvent.click(screen.getByRole("button", { name: "Read lifecycle" }));
    await waitFor(() => expect(screen.getByRole("button", { name: "Load more events" })).toBeVisible());
    fireEvent.click(screen.getByRole("button", { name: "Load more events" }));
    await waitFor(() => expect(screen.getByText(/short page despite the offered continuation/)).toBeVisible());
    expect(screen.queryByRole("button", { name: "Load more events" })).not.toBeInTheDocument();
    // The accumulated trail is kept: page 1 + page 2 both render.
    expect(screen.getByText("Event ID: evt-p1-0")).toBeVisible();
    expect(screen.getByText("Event ID: evt-p2-0")).toBeVisible();
    expect(adapter.read).toHaveBeenCalledTimes(2);
  });

  it("Grounded round-10: scan loop — a SHORT page with hasMore:true and no usable cursor also fails closed (the combined shape)", async () => {
    // The round-9 order bug: this shape previously fell into the
    // short-page branch's definitive "missing". The no-cursor check must
    // hold for short pages too.
    const adapter = adapterWith(async () => page({
      hasMore: true,
      nextCursor: undefined,
      lifecycle: { correlationId: "corr-1", caseId: "case-1", events: Array.from({ length: 50 }, (_, i) => ({ ...event, id: `evt-short-nocursor-${i}`, time: "2026-02-01T09:00:00Z" })) },
    }));
    render(<AuditEventLiveScreen route={parseConsoleRoute("/audit/events/evt-absent", "?correlation=corr-1")!} adapter={adapter} />);
    await waitFor(() => expect(screen.getByText(/without a usable continuation cursor/)).toBeVisible());
    expect(screen.queryByText(/Missing or out of scope/)).not.toBeInTheDocument();
    expect(adapter.read).toHaveBeenCalledTimes(1);
  });

  it("Grounded round-8: scan loop — hasMore without a usable cursor fails closed to unavailable, never a definitive missing", async () => {
    // The server CLAIMED more records but offered no way to read them —
    // absence cannot be proven; the sibling of the trail loop's
    // rejected-shape honesty.
    const adapter = adapterWith(async () => page({
      hasMore: true,
      nextCursor: undefined,
      lifecycle: { correlationId: "corr-1", caseId: "case-1", events: fullEvents("evt-scan-nocursor") },
    }));
    render(<AuditEventLiveScreen route={parseConsoleRoute("/audit/events/evt-absent", "?correlation=corr-1")!} adapter={adapter} />);
    await waitFor(() => expect(screen.getByText(/without a usable continuation cursor/)).toBeVisible());
    expect(screen.queryByText(/not among the records/)).not.toBeInTheDocument();
    expect(screen.queryByText(/Missing or out of scope/)).not.toBeInTheDocument();
    expect(adapter.read).toHaveBeenCalledTimes(1);
  });

  it("scan loop: a full terminal page without the event stays missing, never a bound error", async () => {
    const adapter = adapterWith(async () => page({
      hasMore: false,
      lifecycle: { correlationId: "corr-1", caseId: "case-1", events: fullEvents("evt-full") },
    }));
    render(<AuditEventLiveScreen route={parseConsoleRoute("/audit/events/evt-absent", "?correlation=corr-1")!} adapter={adapter} />);
    await waitFor(() => expect(screen.getByText(/not among the records/)).toBeVisible());
  });
});

describe("UT-CONSOLE-397-032b: drift runs before every short-page/terminal return (ordering pin)", () => {
  it("scan loop: a short terminal page whose total changed surfaces the drift error, never a false missing", async () => {
    let call = 0;
    const adapter = adapterWith(async () => {
      call += 1;
      if (call === 1) return page({
        hasMore: true,
        nextCursor: "cur-2",
        total: 201,
        lifecycle: { correlationId: "corr-1", caseId: "case-1", events: fullEvents("evt-a") },
      });
      return page({
        hasMore: false,
        total: 150,
        lifecycle: { correlationId: "corr-1", caseId: "case-1", events: Array.from({ length: 50 }, (_, i) => ({ ...event, id: `evt-b-${i}`, time: "2026-02-01T09:10:00Z" })) },
      });
    });
    render(<AuditEventLiveScreen route={parseConsoleRoute("/audit/events/evt-absent", "?correlation=corr-1")!} adapter={adapter} />);
    await waitFor(() => expect(screen.getByText(/record count changed while paging/)).toBeVisible());
    expect(screen.queryByText(/not among the records/)).not.toBeInTheDocument();
  });

  // #420 (low, sig f3761326717ae546): the drift-before-short-page ordering
  // pin above covered only the SCAN loop; this is the trail-loop sibling —
  // the same shrunken-total SHORT page with an OFFERED continuation must
  // surface the drift error BEFORE the short-page stop note fires, and the
  // drifted page is never appended. A short-page-first regression would
  // swallow the honest drift failure behind a clean-looking stop note.
  // FedRAMP AU-2/AU-3 (honest incompleteness), AC-6 (drifted rows denied).
  it("trail loop: a short continuation page whose total changed surfaces the drift error, never the short-page stop", async () => {
    let call = 0;
    const adapter = adapterWith(async () => {
      call += 1;
      if (call === 1) return page({
        hasMore: true,
        nextCursor: "cur-2",
        total: 201,
        lifecycle: { correlationId: "corr-1", caseId: "case-1", events: fullEvents("evt-a") },
      });
      return page({
        hasMore: true,
        nextCursor: "cur-3",
        total: 150,
        lifecycle: { correlationId: "corr-1", caseId: "case-1", events: Array.from({ length: 50 }, (_, i) => ({ ...event, id: `evt-b-${i}`, time: "2026-02-01T09:10:00Z" })) },
      });
    });
    render(<AuditTrailLiveScreen route={parseConsoleRoute("/audit")!} adapter={adapter} />);
    fireEvent.change(screen.getByLabelText("Query by correlation ID"), { target: { value: "corr-1" } });
    fireEvent.click(screen.getByRole("button", { name: "Read lifecycle" }));
    await waitFor(() => expect(screen.getByText("Event ID: evt-a-0")).toBeVisible());
    fireEvent.click(screen.getByRole("button", { name: "Load more events" }));
    await waitFor(() => expect(screen.getByText(/record count changed while paging/)).toBeVisible());
    // Drift won the ordering race: the short-page stop note never fired.
    expect(screen.queryByText(/Paging stopped on a short page/)).not.toBeInTheDocument();
    // The drifted page is never appended; the loaded events are kept.
    expect(screen.queryByText("Event ID: evt-b-0")).not.toBeInTheDocument();
    expect(screen.getByText("Event ID: evt-a-0")).toBeVisible();
    // #419 D2 semantics: drift is authoritative — the dead retry affordance is retired.
    expect(screen.queryByRole("button", { name: "Load more events" })).not.toBeInTheDocument();
  });
});

describe("UT-CONSOLE-397-032: scan-loop drift stays fail-closed when the continuation is offered (GREEN-pinned guard)", () => {
  it("a full page with hasMore:true and a changed total surfaces the drift error", async () => {
    let call = 0;
    const adapter = adapterWith(async () => {
      call += 1;
      return page({
        hasMore: true,
        nextCursor: "cur-2",
        total: call === 1 ? 201 : 150,
        lifecycle: { correlationId: "corr-1", caseId: "case-1", events: fullEvents("evt-a") },
      });
    });
    render(<AuditEventLiveScreen route={parseConsoleRoute("/audit/events/evt-absent", "?correlation=corr-1")!} adapter={adapter} />);
    await waitFor(() => expect(screen.getByText(/record count changed while paging/)).toBeVisible());
  });
});

describe("UT-CONSOLE-397-033b: scan-loop paging bound — the existing unavailable shape (GREEN-pinned guard)", () => {
  it("a 100-page scan without the event resolves to the honest unavailable bound state, never silent truncation", async () => {
    // The scan loop does not accumulate DOM (each page is consumed then
    // dropped), so the walk is cheap without a stubbed screen.
    const adapter: AuditLifecycleAdapter = {
      read: vi.fn(async () => ({
        status: "ready" as const,
        correlationId: "corr-1",
        lifecycle: {
          correlationId: "corr-1",
          caseId: "case-1",
          events: fullEvents("evt-page"),
        },
        completeness: "partial",
        retention: "Minimum 90 days",
        paging: "20,000 events on record",
        hasMore: true,
        nextCursor: "cur-next",
      })),
    };
    render(<AuditEventLiveScreen route={parseConsoleRoute("/audit/events/evt-absent", "?correlation=corr-1")!} adapter={adapter} />);
    await waitFor(() => expect(screen.getByText(/could not be resolved within the paging bound/)).toBeVisible());
    expect(screen.getByText(/Unavailable/)).toBeVisible();
    expect(adapter.read).toHaveBeenCalledTimes(100);
  }, 30_000);
});

describe("UT-CONSOLE-397-035: consumer-side dedup across pages (insert-induced re-serve)", () => {
  it("a re-served event id appends once, and the dedup set resets on a fresh load", async () => {
    let readCount = 0;
    const fullWith = (first: AuditEventRecord, prefix: string) => [
      first,
      // #420: first + (AUDIT_PAGE_SIZE - 1) = exactly one full page.
      ...Array.from({ length: AUDIT_PAGE_SIZE - 1 }, (_, i) => ({ ...event, id: `${prefix}-${i}`, time: "2026-02-01T09:00:00Z" })),
    ];
    const adapter = adapterWith(async () => {
      readCount += 1;
      if (readCount === 1) return page({ hasMore: true, nextCursor: "cur-2", lifecycle: { correlationId: "corr-1", caseId: "case-1", events: fullWith(event, "evt-p1") } });
      if (readCount === 2) return page({ hasMore: true, nextCursor: "cur-3", lifecycle: { correlationId: "corr-1", caseId: "case-1", events: fullWith({ ...event, id: "evt-1" }, "evt-p2") } });
      return page({ hasMore: false, lifecycle: { correlationId: "corr-1", caseId: "case-1", events: fullWith({ ...event, id: "evt-1" }, "evt-p3") } });
    });
    render(<AuditTrailLiveScreen route={parseConsoleRoute("/audit")!} adapter={adapter} />);
    fireEvent.change(screen.getByLabelText("Query by correlation ID"), { target: { value: "corr-1" } });
    fireEvent.click(screen.getByRole("button", { name: "Read lifecycle" }));
    await waitFor(() => expect(screen.getByRole("button", { name: "Load more events" })).toBeVisible());
    fireEvent.click(screen.getByRole("button", { name: "Load more events" }));
    await waitFor(() => expect(screen.getByText("Event ID: evt-p2-1")).toBeVisible());
    expect(adapter.read).toHaveBeenLastCalledWith("corr-1", { cursor: "cur-2", limit: AUDIT_PAGE_SIZE });
    // evt-1 was re-served on page 2: it must render exactly once.
    expect(screen.getAllByText("Event ID: evt-1").length).toBe(1);
    // A fresh load resets the dedup set: the fresh page's events all render
    // (evt-1 once, evt-p3-* despite the prior trail's ids).
    fireEvent.change(screen.getByLabelText("Query by correlation ID"), { target: { value: "corr-1" } });
    fireEvent.click(screen.getByRole("button", { name: "Read lifecycle" }));
    await waitFor(() => expect(screen.getByText("Event ID: evt-p3-1")).toBeVisible(), { timeout: 10_000 });
    expect(screen.getAllByText("Event ID: evt-1").length).toBe(1);
    expect(adapter.read).toHaveBeenLastCalledWith("corr-1", { limit: AUDIT_PAGE_SIZE });
    // The trail renders three full pages (3 × AUDIT_PAGE_SIZE events) in jsdom — under
    // parallel-worker load the wall clock exceeds the 5s default (mirrors
    // UT-033b's bound-walk timeout).
  }, 20_000);
});

// UT-CONSOLE-419-005/006/009: continuation-shape contract pins (plan §1 D1)
// — event-found on a rejected shape keeps the page's own status; the mirror
// shape (cursor without hasMore) is terminal; a whitespace-only cursor is a
// rejected shape, not a continuation. Control objectives: FedRAMP AU-2/AU-3,
// AC-6, SOC2 CC6.1, OWASP ASVS V4/V5.1.
describe("UT-CONSOLE-419-005: event-found on a rejected-shape page keeps the page's own status (F2 pin)", () => {
  it("scan loop: hasMore:true with no cursor → event renders, no Partial coercion", async () => {
    const adapter = adapterWith(async () => page({
      hasMore: true,
      nextCursor: undefined,
      lifecycle: { correlationId: "corr-1", caseId: "case-1", events: fullEvents("evt-r") },
    }));
    render(<AuditEventLiveScreen route={parseConsoleRoute("/audit/events/evt-r-0", "?correlation=corr-1")!} adapter={adapter} />);
    await waitFor(() => expect(screen.getByText("Event ID: evt-r-0")).toBeVisible());
    expect(screen.getByText("Actor: operator-b")).toBeVisible();
    expect(screen.queryByText(/Partial/)).toBeNull();
    expect(adapter.read).toHaveBeenCalledTimes(1);
  });
});

describe("UT-CONSOLE-419-006: mirror shape — a usable cursor without hasMore is terminal (has_more is the sole authority)", () => {
  it("trail loop: no Load-more, no rejected-shape note, no Partial", async () => {
    const adapter = adapterWith(async () => page({
      hasMore: false,
      nextCursor: "cur-2",
      lifecycle: { correlationId: "corr-1", caseId: "case-1", events: fullEvents("evt-m") },
    }));
    render(<AuditTrailLiveScreen route={parseConsoleRoute("/audit")!} adapter={adapter} />);
    fireEvent.change(screen.getByLabelText("Query by correlation ID"), { target: { value: "corr-1" } });
    fireEvent.click(screen.getByRole("button", { name: "Read lifecycle" }));
    await waitFor(() => expect(screen.getByText("Event ID: evt-m-0")).toBeVisible());
    expect(screen.queryByRole("button", { name: "Load more events" })).not.toBeInTheDocument();
    expect(screen.queryByText(/without a usable continuation cursor/)).toBeNull();
    expect(screen.queryByText(/Partial/)).toBeNull();
  });

  it("scan loop: absence is definitive — missing, never unavailable", async () => {
    const adapter = adapterWith(async () => page({
      hasMore: false,
      nextCursor: "cur-2",
      lifecycle: { correlationId: "corr-1", caseId: "case-1", events: fullEvents("evt-m") },
    }));
    render(<AuditEventLiveScreen route={parseConsoleRoute("/audit/events/evt-absent", "?correlation=corr-1")!} adapter={adapter} />);
    await waitFor(() => expect(screen.getByText(/not among the records/)).toBeVisible());
  });
});

describe("UT-CONSOLE-419-009: a whitespace-only cursor is a rejected shape (D1 trim gate)", () => {
  it("trail loop: honest incompleteness note, no affordance, no cursor read issued", async () => {
    const adapter = adapterWith(async () => page({
      hasMore: true,
      nextCursor: " ",
      lifecycle: { correlationId: "corr-1", caseId: "case-1", events: fullEvents("evt-w") },
    }));
    render(<AuditTrailLiveScreen route={parseConsoleRoute("/audit")!} adapter={adapter} />);
    fireEvent.change(screen.getByLabelText("Query by correlation ID"), { target: { value: "corr-1" } });
    fireEvent.click(screen.getByRole("button", { name: "Read lifecycle" }));
    await waitFor(() => expect(screen.getByText(/without a usable continuation cursor/)).toBeVisible());
    expect(screen.queryByRole("button", { name: "Load more events" })).not.toBeInTheDocument();
    expect(adapter.read).toHaveBeenCalledTimes(1);
  });

  it("scan loop: fails closed to unavailable, never a definitive missing", async () => {
    const adapter = adapterWith(async () => page({
      hasMore: true,
      nextCursor: " ",
      lifecycle: { correlationId: "corr-1", caseId: "case-1", events: fullEvents("evt-w") },
    }));
    render(<AuditEventLiveScreen route={parseConsoleRoute("/audit/events/evt-absent", "?correlation=corr-1")!} adapter={adapter} />);
    await waitFor(() => expect(screen.getByText(/without a usable continuation cursor/)).toBeVisible());
    expect(screen.queryByText(/not among the records/)).toBeNull();
  });
});
