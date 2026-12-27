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
import { AuditTrailLiveScreen, AUDIT_PAGE_SIZE, AUDIT_PAGING_BOUND } from "./audit-live";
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
      // #419 (CodeRabbit 5058970019): identity seams — a count-only
      // assertion cannot prove stale records were replaced.
      data-first-id={read?.lifecycle?.events[0]?.id ?? "none"}
      data-last-id={read?.lifecycle?.events[read.lifecycle.events.length - 1]?.id ?? "none"}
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
  lifecycle: { correlationId: "corr-1", caseId: "case-1", events: Array.from({ length: AUDIT_PAGE_SIZE }, (_, i) => event(`evt-${n}-${i}`)) },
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
    expect(screen.getByTestId("trail-stub")).toHaveAttribute("data-events", String(AUDIT_PAGE_SIZE));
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
    expect(screen.getByTestId("trail-stub")).toHaveAttribute("data-events", String(AUDIT_PAGING_BOUND * AUDIT_PAGE_SIZE));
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

// UT-CONSOLE-419-001/002/003/004: failure-mode authority (plan §1 D2) — the
// drift continuation failure is AUTHORITATIVE (retire the dead-or-unsafe
// affordance); transient failures keep it; forbidden/missing replace the
// read. The stub harness is required for the trailIncomplete seam
// (data-incomplete), same reason as the round-5/round-10 cells above.
// Control objectives: FedRAMP AU-2/AU-3 (honest incompleteness and restart
// guidance), AC-6 (denied records stop being displayed), SOC2 CC6.1,
// OWASP ASVS V4/V5.1.
describe("UT-CONSOLE-419-001: drift continuation failure retires the dead affordance (D2 authoritative class)", () => {
  it("ready prior page: alert keeps restart guidance, NO retry tail, Load-more retired, events kept, incomplete true, status not coerced", async () => {
    let call = 0;
    const adapter: AuditLifecycleAdapter = { read: vi.fn(async (): Promise<AuditLifecyclePageRead> => {
      call += 1;
      // #419 RED shape (observed on main): the drift branch sets only
      // moreError, so the button + "retry the continuation" tail stay.
      return call === 1 ? { ...fullPage(1), total: 201 } : { ...fullPage(2), total: 202 };
    }) };
    render(<AuditTrailLiveScreen route={parseConsoleRoute("/audit")!} adapter={adapter} />);
    fireEvent.change(screen.getByLabelText("Query by correlation ID"), { target: { value: "corr-1" } });
    fireEvent.click(screen.getByRole("button", { name: "Read lifecycle" }));
    await waitFor(() => expect(screen.getByRole("button", { name: "Load more events" })).toBeVisible());
    fireEvent.click(screen.getByRole("button", { name: "Load more events" }));
    await waitFor(() => expect(screen.getByRole("alert")).toBeVisible());
    expect(screen.getByRole("alert")).toHaveTextContent(/record count changed while paging/);
    // The dead affordance is retired and the tail with it (AU-2 honest paging).
    expect(screen.getByRole("alert")).not.toHaveTextContent(/retry the continuation/);
    expect(screen.queryByRole("button", { name: "Load more events" })).not.toBeInTheDocument();
    expect(screen.getByTestId("trail-stub")).toHaveAttribute("data-events", String(AUDIT_PAGE_SIZE));
    expect(screen.getByTestId("trail-stub")).toHaveAttribute("data-incomplete", "true");
    expect(screen.getByTestId("trail-stub")).toHaveAttribute("data-status", "ready");
  });

  it("stale prior page stays stale through the drift stop — no Partial coercion, no tail leak", async () => {
    let call = 0;
    const adapter: AuditLifecycleAdapter = { read: vi.fn(async (): Promise<AuditLifecyclePageRead> => {
      call += 1;
      return call === 1 ? { ...fullPage(1), status: "stale", total: 201 } : { ...fullPage(2), total: 202 };
    }) };
    render(<AuditTrailLiveScreen route={parseConsoleRoute("/audit")!} adapter={adapter} />);
    fireEvent.change(screen.getByLabelText("Query by correlation ID"), { target: { value: "corr-1" } });
    fireEvent.click(screen.getByRole("button", { name: "Read lifecycle" }));
    await waitFor(() => expect(screen.getByRole("button", { name: "Load more events" })).toBeVisible());
    fireEvent.click(screen.getByRole("button", { name: "Load more events" }));
    await waitFor(() => expect(screen.getByRole("alert")).toBeVisible());
    expect(screen.getByTestId("trail-stub")).toHaveAttribute("data-status", "stale");
    expect(screen.getByRole("alert")).not.toHaveTextContent(/retry the continuation/);
    expect(screen.queryByRole("button", { name: "Load more events" })).not.toBeInTheDocument();
  });
});

describe("UT-CONSOLE-419-002: resubmitting the query after a drift stop restarts cleanly (GREEN fix-guard)", () => {
  it("a fresh load resets the paging disciplines: drift alert gone, fresh trail replaces the kept events", async () => {
    let call = 0;
    const freshPage3 = [
      // Fresh identities lead the resubmit page — a stale-kept trail would
      // still lead with page-1 ids (CodeRabbit 5058970019).
      // #420: (AUDIT_PAGE_SIZE - 1) + the re-served id = exactly one full page.
      ...Array.from({ length: AUDIT_PAGE_SIZE - 1 }, (_, i) => event(`evt-p3-${i}`)),
      // The re-served page-1 id exercises the dedup reset: retained once.
      event("evt-1-0"),
    ];
    const adapter: AuditLifecycleAdapter = { read: vi.fn(async (): Promise<AuditLifecyclePageRead> => {
      call += 1;
      if (call === 1) return { ...fullPage(1), total: 201 };
      if (call === 2) return { ...fullPage(2), total: 202 };
      // The resubmit lands on a fresh trail that OFFERS a continuation — a
      // latched pagingStopped would keep the button retired (the cell's
      // discriminating surface; a terminal page cannot discriminate).
      return { ...fullPage(3), lifecycle: { correlationId: "corr-1", caseId: "case-1", events: freshPage3 }, hasMore: true, nextCursor: "cur-4", total: 202 };
    }) };
    render(<AuditTrailLiveScreen route={parseConsoleRoute("/audit")!} adapter={adapter} />);
    fireEvent.change(screen.getByLabelText("Query by correlation ID"), { target: { value: "corr-1" } });
    fireEvent.click(screen.getByRole("button", { name: "Read lifecycle" }));
    await waitFor(() => expect(screen.getByRole("button", { name: "Load more events" })).toBeVisible());
    fireEvent.click(screen.getByRole("button", { name: "Load more events" }));
    await waitFor(() => expect(screen.getByRole("alert")).toBeVisible());
    fireEvent.click(screen.getByRole("button", { name: "Read lifecycle" }));
    await waitFor(() => expect(adapter.read).toHaveBeenCalledTimes(3), { timeout: 10_000 });
    await waitFor(() => expect(screen.queryByRole("alert")).not.toBeInTheDocument(), { timeout: 10_000 });
    // Fresh trail REPLACES the kept page-1 events (identity, not count —
    // CodeRabbit 5058970019) and the dedup reset retains the re-served id.
    expect(screen.getByTestId("trail-stub")).toHaveAttribute("data-events", String(AUDIT_PAGE_SIZE));
    expect(screen.getByTestId("trail-stub")).toHaveAttribute("data-first-id", "evt-p3-0");
    expect(screen.getByTestId("trail-stub")).toHaveAttribute("data-last-id", "evt-1-0");
    // The disciplines reset: the fresh page's continuation is LIVE again —
    // the button-visibility assertion is the discriminator (a latched
    // pagingStopped keeps it retired); data-incomplete pins the state.
    expect(screen.getByRole("button", { name: "Load more events" })).toBeVisible();
    expect(screen.getByTestId("trail-stub")).toHaveAttribute("data-incomplete", "true");
  });
});

describe("UT-CONSOLE-419-003: transient continuation failure KEEPS the affordance + retry tail (D2 transient class)", () => {
  it("unavailable continuation: button + tail stay, events kept, incomplete true", async () => {
    let call = 0;
    const adapter: AuditLifecycleAdapter = { read: vi.fn(async (): Promise<AuditLifecyclePageRead> => {
      call += 1;
      return call === 1 ? fullPage(1) : { status: "unavailable", message: "The audit lifecycle read is unavailable." };
    }) };
    render(<AuditTrailLiveScreen route={parseConsoleRoute("/audit")!} adapter={adapter} />);
    fireEvent.change(screen.getByLabelText("Query by correlation ID"), { target: { value: "corr-1" } });
    fireEvent.click(screen.getByRole("button", { name: "Read lifecycle" }));
    await waitFor(() => expect(screen.getByRole("button", { name: "Load more events" })).toBeVisible());
    fireEvent.click(screen.getByRole("button", { name: "Load more events" }));
    await waitFor(() => expect(screen.getByRole("alert")).toBeVisible());
    expect(screen.getByRole("alert")).toHaveTextContent(/retry the continuation/);
    expect(screen.getByRole("button", { name: "Load more events" })).toBeVisible();
    expect(screen.getByTestId("trail-stub")).toHaveAttribute("data-events", String(AUDIT_PAGE_SIZE));
    expect(screen.getByTestId("trail-stub")).toHaveAttribute("data-incomplete", "true");
  });
});

describe("UT-CONSOLE-419-004: forbidden continuation replaces the read and retires every discipline (GREEN guard, AC-6)", () => {
  it("denied continuation: read replaced, events cleared, alert cleared, incomplete false, no affordance", async () => {
    let call = 0;
    const adapter: AuditLifecycleAdapter = { read: vi.fn(async (): Promise<AuditLifecyclePageRead> => {
      call += 1;
      return call === 1 ? fullPage(1) : { status: "forbidden", message: "denied" };
    }) };
    render(<AuditTrailLiveScreen route={parseConsoleRoute("/audit")!} adapter={adapter} />);
    fireEvent.change(screen.getByLabelText("Query by correlation ID"), { target: { value: "corr-1" } });
    fireEvent.click(screen.getByRole("button", { name: "Read lifecycle" }));
    await waitFor(() => expect(screen.getByRole("button", { name: "Load more events" })).toBeVisible());
    fireEvent.click(screen.getByRole("button", { name: "Load more events" }));
    await waitFor(() => expect(screen.getByTestId("trail-stub")).toHaveAttribute("data-status", "forbidden"));
    expect(screen.getByTestId("trail-stub")).toHaveAttribute("data-events", "0");
    expect(screen.getByTestId("trail-stub")).toHaveAttribute("data-incomplete", "false");
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Load more events" })).not.toBeInTheDocument();
  });
});

// UT-CONSOLE-419-007/008: bound-edge precedence (plan §1 D3) — short-page
// stop and rejected shape at the 100th page, where existing cells never walk.
// Control objectives: FedRAMP AU-2/AU-3, SOC2 CC6.1, OWASP ASVS V4/V5.1.
describe("UT-CONSOLE-419-007: bound × short 100th page — the short-page note wins over the bound copy", () => {
  it("short 100th page with a continuation: short-page note, no bound copy, Load-more retired, incomplete true, 100 reads", async () => {
    let readCount = 0;
    const adapter: AuditLifecycleAdapter = { read: vi.fn(async () => {
      readCount += 1;
      if (readCount === 100) return { ...fullPage(100), lifecycle: { correlationId: "corr-1", caseId: "case-1", events: Array.from({ length: 50 }, (_, i) => event(`evt-100-${i}`)) } };
      return fullPage(readCount);
    }) };
    render(<AuditTrailLiveScreen route={parseConsoleRoute("/audit")!} adapter={adapter} />);
    fireEvent.change(screen.getByLabelText("Query by correlation ID"), { target: { value: "corr-1" } });
    fireEvent.click(screen.getByRole("button", { name: "Read lifecycle" }));
    await waitFor(() => expect(screen.getByRole("button", { name: "Load more events" })).toBeVisible());
    for (let click = 0; click < 99; click += 1) {
      fireEvent.click(screen.getByRole("button", { name: "Load more events" }));
      await waitFor(() => expect(adapter.read).toHaveBeenCalledTimes(click + 2), { timeout: 10_000 });
      if (click < 98) {
        await waitFor(() => expect(screen.getByRole("button", { name: "Load more events" })).toBeEnabled(), { timeout: 10_000 });
      }
    }
    await waitFor(() => expect(screen.getByText(/short page despite the offered continuation/)).toBeVisible(), { timeout: 10_000 });
    expect(screen.queryByText(/Paging bound reached/)).toBeNull();
    expect(screen.queryByRole("button", { name: "Load more events" })).not.toBeInTheDocument();
    expect(screen.getByTestId("trail-stub")).toHaveAttribute("data-incomplete", "true");
    // 99 full pages (99 × AUDIT_PAGE_SIZE) + the short 100th (50) — kept, not discarded.
    expect(screen.getByTestId("trail-stub")).toHaveAttribute("data-events", String(99 * AUDIT_PAGE_SIZE + 50));
    expect(adapter.read).toHaveBeenCalledTimes(100);
    // The file's walk convention: 100 pages under parallel-worker load exceed
    // the 5s default (same rationale as UT-033 above).
  }, 30_000);
});

describe("UT-CONSOLE-419-008: bound × rejected shape at the 100th page — the rejected-cursor note, never the bound copy", () => {
  it("100th page hasMore:true with a whitespace-only cursor: rejected note, no bound copy, Load-more retired, incomplete true", async () => {
    let readCount = 0;
    const adapter: AuditLifecycleAdapter = { read: vi.fn(async () => {
      readCount += 1;
      // Whitespace cursor: discriminates BOTH the note-choice regression and
      // a trim-gate removal (" " would pass as a continuation pre-#419).
      return readCount === 100 ? { ...fullPage(100), nextCursor: " " } : fullPage(readCount);
    }) };
    render(<AuditTrailLiveScreen route={parseConsoleRoute("/audit")!} adapter={adapter} />);
    fireEvent.change(screen.getByLabelText("Query by correlation ID"), { target: { value: "corr-1" } });
    fireEvent.click(screen.getByRole("button", { name: "Read lifecycle" }));
    await waitFor(() => expect(screen.getByRole("button", { name: "Load more events" })).toBeVisible());
    for (let click = 0; click < 99; click += 1) {
      fireEvent.click(screen.getByRole("button", { name: "Load more events" }));
      await waitFor(() => expect(adapter.read).toHaveBeenCalledTimes(click + 2), { timeout: 10_000 });
      if (click < 98) {
        await waitFor(() => expect(screen.getByRole("button", { name: "Load more events" })).toBeEnabled(), { timeout: 10_000 });
      }
    }
    await waitFor(() => expect(screen.getByText(/without a usable continuation cursor/)).toBeVisible(), { timeout: 10_000 });
    expect(screen.queryByText(/Paging bound reached/)).toBeNull();
    expect(screen.queryByRole("button", { name: "Load more events" })).not.toBeInTheDocument();
    expect(screen.getByTestId("trail-stub")).toHaveAttribute("data-incomplete", "true");
    expect(adapter.read).toHaveBeenCalledTimes(100);
    // The file's walk convention: 100 pages under parallel-worker load exceed
    // the 5s default (same rationale as UT-033 above).
  }, 30_000);
});

// UT-CONSOLE-419-006 (trail-half pin, stub harness): the mirror shape is
// TERMINAL — the cursor is ignored (has_more is the sole authority), so the
// trail is complete. The real-screen half lives in audit-live.test.tsx; this
// half exists for the trailIncomplete seam the real screen surfaces only
// through followup-typed events. Control objectives: AU-2, SOC2 CC6.1.
describe("UT-CONSOLE-419-006: mirror shape — trailIncomplete is false (stub seam)", () => {
  it("a usable cursor without hasMore leaves the trail complete", async () => {
    const mirror: AuditLifecyclePageRead = { ...fullPage(1), hasMore: false, nextCursor: "cur-2" };
    const adapter: AuditLifecycleAdapter = { read: vi.fn(async () => mirror) };
    render(<AuditTrailLiveScreen route={parseConsoleRoute("/audit")!} adapter={adapter} />);
    fireEvent.change(screen.getByLabelText("Query by correlation ID"), { target: { value: "corr-1" } });
    fireEvent.click(screen.getByRole("button", { name: "Read lifecycle" }));
    await waitFor(() => expect(screen.getByTestId("trail-stub")).toHaveAttribute("data-status", "ready"));
    expect(screen.getByTestId("trail-stub")).toHaveAttribute("data-incomplete", "false");
    expect(screen.queryByRole("button", { name: "Load more events" })).not.toBeInTheDocument();
    expect(screen.queryByText(/without a usable continuation cursor/)).toBeNull();
  });
});
