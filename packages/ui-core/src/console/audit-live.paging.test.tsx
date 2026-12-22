// UT-CONSOLE-397-033: trail paging bound — loop-appropriate honesty.
//
// The bound walk renders 100 full pages (20,000 events); the real
// AuditTrailScreen renders every loaded event, which makes the walk O(n²)
// in jsdom (~4 minutes). This harness stubs the presentational screen —
// whose per-event rendering is fully covered by its own cells — so the
// walk exercises the container's paging disciplines at unit speed while
// still asserting the surfaces the plan pins: the bound note copy, the
// Load-more retirement, the kept events, and the status composition.

import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AuditTrailLiveScreen } from "./audit-live";
import type { AuditLifecycleAdapter, AuditLifecyclePageRead } from "./audit-adapter";
import type { AuditEventRecord } from "./audit-screen";
import { parseConsoleRoute } from "./routes";

vi.mock("./audit-screen", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./audit-screen")>();
  // Grounded round-5: the stub SURFACES trailIncomplete (the prop whose
  // incompleteness signal the bound walk and short-page stop must prove —
  // the real screen is covered by its own cells, but the prop's value is
  // asserted here so the container→screen contract cannot go unprobed).
  const AuditTrailScreenStub = ({ read, trailIncomplete }: { read?: { status?: string; lifecycle?: { events: readonly AuditEventRecord[] } }; trailIncomplete?: boolean }) => (
    <div
      data-testid="trail-stub"
      data-status={read?.status ?? "none"}
      data-events={read?.lifecycle?.events.length ?? 0}
      data-incomplete={String(trailIncomplete ?? false)}
    />
  );
  return { ...actual, AuditTrailScreen: AuditTrailScreenStub };
});

const event = (id: string): AuditEventRecord => ({
  id, caseId: "case-1", correlationId: "corr-1", version: "1.0",
  time: "2026-02-01T09:10:00Z", phase: "Approval", category: "approval", action: "approval.decided", outcome: "approved",
  actor: { kind: "human", name: "operator-b" }, initiator: "initiator-a", reviewer: "operator-b", reason: "Recorded rationale",
});

const fullPage = (n: number): AuditLifecyclePageRead => ({
  status: "ready",
  correlationId: "corr-1",
  lifecycle: { correlationId: "corr-1", caseId: "case-1", events: Array.from({ length: 200 }, (_, i) => event(`evt-${n}-${i}`)) },
  completeness: "partial",
  retention: "Minimum 90 days",
  paging: "20,000 events on record",
  hasMore: true,
  nextCursor: `cur-${n + 1}`,
});

afterEach(() => cleanup());

describe("UT-CONSOLE-397-033: trail paging bound — loop-appropriate honesty", () => {
  it("Grounded round-7 (F6): a page with hasMore:true and an EMPTY-STRING cursor is the same rejected shape — note, no Load-more, incomplete flag", async () => {
    const rejectedShapePage: AuditLifecyclePageRead = {
      status: "ready",
      correlationId: "corr-1",
      lifecycle: { correlationId: "corr-1", caseId: "case-1", events: fullPage(1).lifecycle?.events ?? [] },
      completeness: "partial",
      retention: "Minimum 90 days",
      paging: "20,000 events on record",
      hasMore: true,
      nextCursor: "",
    };
    const adapter: AuditLifecycleAdapter = { read: vi.fn(async () => rejectedShapePage) };
    render(<AuditTrailLiveScreen route={parseConsoleRoute("/audit")!} adapter={adapter} />);
    fireEvent.change(screen.getByLabelText("Query by correlation ID"), { target: { value: "corr-1" } });
    fireEvent.click(screen.getByRole("button", { name: "Read lifecycle" }));
    await waitFor(() => expect(screen.getByText(/without a usable continuation cursor/)).toBeVisible());
    expect(screen.queryByRole("button", { name: "Load more events" })).not.toBeInTheDocument();
    expect(screen.getByTestId("trail-stub")).toHaveAttribute("data-events", "200");
    // The incompleteness signal reaches the screen (hasMore is the
    // server's own claim; the cursor is unusable).
    expect(screen.getByTestId("trail-stub")).toHaveAttribute("data-incomplete", "true");
    expect(adapter.read).toHaveBeenCalledTimes(1);
  });

  it("Grounded round-10: trail loop — a SHORT page with hasMore:true and no cursor renders the no-cursor note (it wins over the short-page stop)", async () => {
    const rejected: AuditLifecyclePageRead = {
      status: "ready",
      correlationId: "corr-1",
      lifecycle: { correlationId: "corr-1", caseId: "case-1", events: Array.from({ length: 50 }, (_, i) => event(`evt-short-${i}`)) },
      completeness: "partial",
      retention: "Minimum 90 days",
      paging: "20,000 events on record",
      hasMore: true,
      nextCursor: "",
    };
    const adapter: AuditLifecycleAdapter = { read: vi.fn(async () => rejected) };
    render(<AuditTrailLiveScreen route={parseConsoleRoute("/audit")!} adapter={adapter} />);
    fireEvent.change(screen.getByLabelText("Query by correlation ID"), { target: { value: "corr-1" } });
    fireEvent.click(screen.getByRole("button", { name: "Read lifecycle" }));
    await waitFor(() => expect(screen.getByText(/without a usable continuation cursor/)).toBeVisible());
    expect(screen.queryByText(/short page despite the offered/)).not.toBeInTheDocument();
    expect(screen.getByTestId("trail-stub")).toHaveAttribute("data-incomplete", "true");
  });

  it("at the 100-page bound loaded events are KEPT, Load-more retires, and the bound note is not the retry-continuation text", async () => {
    let readCount = 0;
    const adapter: AuditLifecycleAdapter = { read: vi.fn(async () => { readCount += 1; return fullPage(readCount); }) };
    render(<AuditTrailLiveScreen route={parseConsoleRoute("/audit")!} adapter={adapter} />);
    fireEvent.change(screen.getByLabelText("Query by correlation ID"), { target: { value: "corr-1" } });
    fireEvent.click(screen.getByRole("button", { name: "Read lifecycle" }));
    await waitFor(() => expect(screen.getByRole("button", { name: "Load more events" })).toBeVisible());
    // Walk to the bound: pages 2..100 (99 continuation clicks). Each click
    // waits for its read AND for the button to settle before the next one —
    // under parallel-worker load a click racing the disabled re-render would
    // issue a spurious extra read and hit the bound early.
    for (let click = 0; click < 99; click += 1) {
      fireEvent.click(screen.getByRole("button", { name: "Load more events" }));
      // eslint-disable-next-line no-await-in-loop
      await waitFor(() => expect(adapter.read).toHaveBeenCalledTimes(click + 2), { timeout: 10_000 });
      if (click < 98) {
        // eslint-disable-next-line no-await-in-loop
        await waitFor(() => expect(screen.getByRole("button", { name: "Load more events" })).toBeEnabled(), { timeout: 10_000 });
      }
    }
    // The 100th page landed: the bound retires Load-more with the honest note.
    await waitFor(() => expect(screen.getByText(/Paging bound reached/)).toBeVisible());
    expect(screen.queryByRole("button", { name: "Load more events" })).not.toBeInTheDocument();
    // Bound-specific copy — NOT the retry-continuation text (round-4 finding 1c).
    expect(screen.queryByText(/retry the continuation/)).not.toBeInTheDocument();
    // Loaded events are KEPT: the stub sees the full 20,000 accumulated events.
    expect(screen.getByTestId("trail-stub")).toHaveAttribute("data-events", "20000");
    // Grounded round-5: the incompleteness signal reaches the screen — at
    // the bound the trail IS incomplete (hasMore true on the last page).
    expect(screen.getByTestId("trail-stub")).toHaveAttribute("data-incomplete", "true");
    // The composed read keeps the page's own status — no Partial coercion
    // alongside a suppressed Load-more button.
    expect(screen.getByTestId("trail-stub")).toHaveAttribute("data-status", "ready");
    // Exactly 100 reads: the bound never issues a 101st.
    expect(adapter.read).toHaveBeenCalledTimes(100);
  });
});
