// Business-level wiring tests for the #319 Executions production screens.
//
// Control objectives: honest fail-closed presentation (a denied or failed
// read never renders rows — FedRAMP AC-6/SOC2 CC6.1), SI-10 at the browser
// seam (an empty filter is never sent), no fabricated data (loaded page,
// never a total), exact-request routing (an outcome renders only for the
// request that produced it), and the auth-lifecycle fence (a cross-tab
// signout voids in-flight reads into the honest denied state).

import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ExecutionsPage } from "./executions-page";
import type { ExecutionsReadService } from "./executions-read";
import type { ExecutionListRead, ExecutionRead, ExecutionVerificationRead } from "./executions-read";
import { notifyAuthLifecycleChanged } from "../lib/auth-notifications";
import type { ConsoleRoute } from "./routes";

const observedAt = "2026-12-11T12:00:00Z";

const listRoute: ConsoleRoute = { screenId: "workflows.executions", params: {}, query: {} };
const detailRoute: ConsoleRoute = { screenId: "executions.detail", params: { executionId: "we-abc-123" }, query: {} };

const makeRow = (id: string) => ({
  id,
  namespace: "kubernaut-system",
  workflow: { workflowId: "wf-hash-1", workflowName: "crashloop-rollback-v1", actionType: "RollbackDeployment", version: "1.0.0" },
  target: { resource: "Deployment/apps/api-server", clusterId: "" },
  phase: "Completed",
  correlationId: "rr-1",
});

const readyList = (overrides: Partial<ExecutionListRead> = {}): ExecutionListRead => ({
  status: "ready",
  rows: [makeRow("we-abc-123"), makeRow("we-def-456")],
  provenance: { source: "workflow-execution", observedAt },
  limit: 100,
  hasMore: false,
  ...overrides,
});

const readyRecord: ExecutionRead = {
  status: "ready",
  record: { ...makeRow("we-abc-123"), phase: "Failed", duration: "5m0s", failure: { reason: "TaskFailed", failedTask: "rollback", wasExecutionFailure: true } },
  provenance: { source: "workflow-execution", observedAt },
};

const readyVerification: ExecutionVerificationRead = {
  status: "ready",
  verification: {
    executionId: "we-abc-123",
    correlationId: "rr-1",
    lifecycle: { phase: "Completed", assessmentReason: "Full" },
    application: { overallPhase: "Completed", outcome: "Remediated" },
    effectiveness: { score: 0.9, assessmentStatus: "scored" },
    assessment: {
      components: {
        health: { assessed: true, score: 1 },
        hash: { computed: true },
        alert: { assessed: true, score: 1 },
        metrics: { assessed: false },
      },
    },
    signal: { assessed: true, score: 1 },
    recovery: { assessed: true, score: 1 },
  },
  provenance: { source: "workflow-execution", observedAt },
};

function makeService(overrides: Partial<ExecutionsReadService> = {}): ExecutionsReadService {
  return {
    readList: vi.fn().mockResolvedValue(readyList()),
    readExecution: vi.fn().mockResolvedValue(readyRecord),
    readVerification: vi.fn().mockResolvedValue(readyVerification),
    ...overrides,
  };
}

// BroadcastChannel notifications are delivered asynchronously; a stray
// notification queued by a previous test (its trailing revalidate) can
// otherwise land in this test's freshly mounted component and consume a
// queued readList mock. Drain pending deliveries before mounting.
beforeEach(async () => {
  await new Promise((resolve) => setTimeout(resolve, 0));
});

afterEach(() => {
  vi.restoreAllMocks();
  // The signout fence is module-scoped by design (it must survive
  // remounts across the screen family): unlatch it between tests with a
  // well-formed revalidate, exactly as the runtime would.
  notifyAuthLifecycleChanged();
});

describe("UT-CONSOLE-319-201: execution history list wiring", () => {
  it("the signout fence survives remounting the screen family — no post-signout reads on a fresh mount until revalidate", async () => {
    const readList = vi.fn().mockResolvedValue(readyList());
    const first = render(<ExecutionsPage route={listRoute} navigate={vi.fn()} readExecutions={makeService({ readList })} />);
    await first.findByText("Loaded executions: 2");
    const readsBeforeSignout = readList.mock.calls.length;
    notifyAuthLifecycleChanged("signout-started");
    await first.findByText(/Authentication is required for execution reads/);
    first.unmount();
    // A remount after the signout is a fresh component instance, but the
    // fence spans the family: the new instance starts denied, and the read
    // count stays FROZEN at its pre-unmount baseline (this asserts the
    // read-START guard — an implementation that only voids completions
    // would have issued an extra read at the remount's denied render).
    const second = render(<ExecutionsPage route={listRoute} navigate={vi.fn()} readExecutions={makeService({ readList })} />);
    expect(await second.findByText(/Authentication is required for execution reads/)).toBeVisible();
    expect(readList.mock.calls.length).toBe(readsBeforeSignout);
    notifyAuthLifecycleChanged();
    await second.findByText("Loaded executions: 2");
    // Revalidate unlatches: reads resume beyond the frozen baseline.
    expect(readList.mock.calls.length).toBeGreaterThan(readsBeforeSignout);
  });

  it("renders a ready page of authorized rows with provenance and the no-total note", async () => {
    render(<ExecutionsPage route={listRoute} navigate={vi.fn()} readExecutions={makeService()} />);
    expect(await screen.findByText("Loaded executions: 2")).toBeVisible();
    expect(screen.getByText("we-abc-123")).toBeVisible();
    expect(screen.getAllByText("crashloop-rollback-v1").length).toBeGreaterThan(0);
    expect(screen.getByText(/This is the loaded page of authorized rows, not a total/)).toBeVisible();
    expect(document.querySelector('[data-live="true"]')).not.toBeNull();
  });

  it("a denied read (forbidden) withholds all rows and counts (AC-6)", async () => {
    const service = makeService({ readList: vi.fn().mockResolvedValue({ status: "forbidden", message: "capability denied" }) });
    render(<ExecutionsPage route={listRoute} navigate={vi.fn()} readExecutions={service} />);
    expect(await screen.findByText(/capability denied/)).toBeVisible();
    expect(screen.queryByText(/Loaded executions/)).toBeNull();
    expect(screen.queryByText("we-abc-123")).toBeNull();
  });

  it("an unavailable read offers an explicit retry, never an automatic replay", async () => {
    const readList = vi.fn().mockResolvedValue({ status: "unavailable", message: "upstream stall" });
    render(<ExecutionsPage route={listRoute} navigate={vi.fn()} readExecutions={makeService({ readList })} />);
    expect(await screen.findByText(/upstream stall/)).toBeVisible();
    expect(readList).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole("button", { name: /retry/i }));
    await waitFor(() => expect(readList).toHaveBeenCalledTimes(2));
  });

  it("Load More appends continuation rows through the cursor only, deduplicating drifted pages", async () => {
    const readList = vi.fn()
      .mockResolvedValueOnce(readyList({ hasMore: true, nextCursor: "v1:2" }))
      .mockResolvedValueOnce(readyList({ rows: [makeRow("we-def-456"), makeRow("we-ghi-789")] }));
    render(<ExecutionsPage route={listRoute} navigate={vi.fn()} readExecutions={makeService({ readList })} />);
    await screen.findByText("Loaded executions: 2");
    fireEvent.click(screen.getByRole("button", { name: "Load more executions" }));
    await screen.findByText("Loaded executions: 3");
    // The next_cursor token rides the request, never a forged offset.
    expect(readList).toHaveBeenLastCalledWith({ cursor: "v1:2" });
    // Drift re-served we-def-456 across pages; it renders once.
    expect(screen.getAllByText("we-def-456")).toHaveLength(1);
  });

  it("a failed continuation keeps the loaded rows and names the failure", async () => {
    const readList = vi.fn()
      .mockResolvedValueOnce(readyList({ hasMore: true, nextCursor: "v1:2" }))
      .mockResolvedValueOnce({ status: "unavailable", message: "continuation rejected" });
    render(<ExecutionsPage route={listRoute} navigate={vi.fn()} readExecutions={makeService({ readList })} />);
    await screen.findByText("Loaded executions: 2");
    fireEvent.click(screen.getByRole("button", { name: "Load more executions" }));
    expect(await screen.findByText("continuation rejected")).toBeVisible();
    expect(screen.getByText("Loaded executions: 2")).toBeVisible();
  });

  it("a rejecting continuation (thrown read) surfaces the honest failed-continuation line, keeping rows", async () => {
    const readList = vi.fn()
      .mockResolvedValueOnce(readyList({ hasMore: true, nextCursor: "v1:2" }))
      .mockRejectedValueOnce(new Error("network fell over"));
    render(<ExecutionsPage route={listRoute} navigate={vi.fn()} readExecutions={makeService({ readList })} />);
    await screen.findByText("Loaded executions: 2");
    fireEvent.click(screen.getByRole("button", { name: "Load more executions" }));
    expect(await screen.findByText("The continuation read failed.")).toBeVisible();
    expect(screen.getByText("Loaded executions: 2")).toBeVisible();
  });

  it("a has_more page renders the conservative more-may-exist note", async () => {
    render(<ExecutionsPage route={listRoute} navigate={vi.fn()} readExecutions={makeService({ readList: vi.fn().mockResolvedValue(readyList({ hasMore: true, nextCursor: "v1:2" })) })} />);
    expect(await screen.findByText(/More executions may exist — this page is not a total/)).toBeVisible();
  });

  it("the Clear filter affordance resets the applied scope to unfiltered", async () => {
    const readList = vi.fn().mockResolvedValue(readyList());
    render(<ExecutionsPage route={{ ...listRoute, query: { workflowId: "wf-hash-1" } }} navigate={vi.fn()} readExecutions={makeService({ readList })} />);
    await waitFor(() => expect(readList).toHaveBeenLastCalledWith({ workflowId: "wf-hash-1" }));
    fireEvent.click(screen.getByRole("button", { name: "Clear filter" }));
    await waitFor(() => expect(readList).toHaveBeenLastCalledWith(undefined));
    expect(screen.queryByText(/Scoped to workflow id/)).toBeNull();
  });

  it("opening a row navigates to the exact execution detail route", async () => {
    const navigate = vi.fn();
    render(<ExecutionsPage route={listRoute} navigate={navigate} readExecutions={makeService()} />);
    await screen.findByText("Loaded executions: 2");
    fireEvent.click(screen.getByRole("button", { name: "Open execution we-abc-123" }));
    expect(navigate).toHaveBeenCalledWith("/executions/we-abc-123");
  });

  it("absent row fields render explicit markers, never blanks (local-hub and unrecorded branches)", async () => {
    const row = { ...makeRow("we-bare-1"), phase: undefined, correlationId: undefined, target: { resource: "Pod/apps/web-0" } };
    render(<ExecutionsPage route={listRoute} navigate={vi.fn()} readExecutions={makeService({ readList: vi.fn().mockResolvedValue(readyList({ rows: [row] })) })} />);
    expect(await screen.findByText("Loaded executions: 1")).toBeVisible();
    expect(screen.getByText("Not yet recorded")).toBeVisible();
    expect(screen.getAllByText("Not recorded").length).toBeGreaterThan(0);
    expect(screen.getByText("Not started")).toBeVisible();
  });
});

describe("UT-CONSOLE-319-202: SI-10 at the browser seam (filter presence semantics)", () => {
  it("applies the workflowId filter as an exact scope, re-scopes the list and pushes the scope into the URL", async () => {
    const readList = vi.fn().mockResolvedValue(readyList());
    const navigate = vi.fn();
    render(<ExecutionsPage route={listRoute} navigate={navigate} readExecutions={makeService({ readList })} />);
    await screen.findByText("Loaded executions: 2");
    expect(readList).toHaveBeenLastCalledWith(undefined);
    fireEvent.change(screen.getByLabelText(/Filter by exact workflow catalog id/), { target: { value: "wf-hash-1" } });
    fireEvent.click(screen.getByRole("button", { name: "Apply filter" }));
    await waitFor(() => expect(readList).toHaveBeenLastCalledWith({ workflowId: "wf-hash-1" }));
    expect(navigate).toHaveBeenCalledWith("/executions?workflowId=wf-hash-1");
    expect(await screen.findByText(/Scoped to workflow id wf-hash-1/)).toBeVisible();
  });

  it("an empty or whitespace-only filter means unfiltered — never a supplied-but-empty key", async () => {
    const readList = vi.fn().mockResolvedValue(readyList());
    render(<ExecutionsPage route={{ ...listRoute, query: { workflowId: "wf-hash-1" } }} navigate={vi.fn()} readExecutions={makeService({ readList })} />);
    await waitFor(() => expect(readList).toHaveBeenLastCalledWith({ workflowId: "wf-hash-1" }));
    fireEvent.change(screen.getByLabelText(/Filter by exact workflow catalog id/), { target: { value: "   " } });
    fireEvent.click(screen.getByRole("button", { name: "Apply filter" }));
    await waitFor(() => expect(readList).toHaveBeenLastCalledWith(undefined));
  });

  it("the filter stays editable while the read is failed or empty — an invalid filter can be corrected or cleared", async () => {
    const readList = vi.fn().mockResolvedValue({ status: "unavailable", message: "the server rejected the filter" });
    const failed = render(<ExecutionsPage route={listRoute} navigate={vi.fn()} readExecutions={makeService({ readList })} />);
    expect(await failed.findByText(/the server rejected the filter/)).toBeVisible();
    expect(failed.getByRole("button", { name: "Apply filter" })).toBeVisible();
    expect(failed.getByLabelText(/Filter by exact workflow catalog id/)).toBeVisible();
    failed.unmount();
    const empty = render(<ExecutionsPage route={listRoute} navigate={vi.fn()} readExecutions={makeService({ readList: vi.fn().mockResolvedValue(readyList({ status: "empty", rows: [] })) })} />);
    expect(await empty.findByText("Execution: No results")).toBeVisible();
    expect(empty.getByRole("button", { name: "Apply filter" })).toBeVisible();
  });

  it("a partial appended page qualifies the whole loaded set (sticky through later complete pages)", async () => {
    const readList = vi.fn()
      .mockResolvedValueOnce(readyList({ hasMore: true, nextCursor: "v1:2" }))
      .mockResolvedValueOnce(readyList({ status: "partial", message: "part of the history could not be projected", rows: [makeRow("we-p2-a"), makeRow("we-p2-b")], hasMore: true, nextCursor: "v1:4" }))
      .mockResolvedValueOnce(readyList({ rows: [makeRow("we-p3-a")], hasMore: false }));
    render(<ExecutionsPage route={listRoute} navigate={vi.fn()} readExecutions={makeService({ readList })} />);
    await screen.findByText("Loaded executions: 2");
    expect(document.querySelector(".kn-foundation-read")?.getAttribute("data-read-state")).toBe("ready");
    fireEvent.click(screen.getByRole("button", { name: "Load more executions" }));
    await screen.findByText("Loaded executions: 4");
    expect(document.querySelector(".kn-foundation-read")?.getAttribute("data-read-state")).toBe("partial");
    fireEvent.click(screen.getByRole("button", { name: "Load more executions" }));
    await screen.findByText("Loaded executions: 5");
    // A LATER complete page does not erase the partial qualification that
    // still applies to the earlier loaded rows.
    expect(document.querySelector(".kn-foundation-read")?.getAttribute("data-read-state")).toBe("partial");
  });

  it("a message-less stale continuation keeps the earlier partial's explanation (sticky message, not just sticky status)", async () => {
    const readList = vi.fn()
      .mockResolvedValueOnce(readyList({ hasMore: true, nextCursor: "v1:2" }))
      .mockResolvedValueOnce(readyList({ status: "partial", message: "part of the history could not be projected", rows: [makeRow("we-p2-a")], hasMore: true, nextCursor: "v1:4" }))
      .mockResolvedValueOnce(readyList({ status: "stale", rows: [makeRow("we-p3-a")], hasMore: false }));
    render(<ExecutionsPage route={listRoute} navigate={vi.fn()} readExecutions={makeService({ readList })} />);
    await screen.findByText("Loaded executions: 2");
    fireEvent.click(screen.getByRole("button", { name: "Load more executions" }));
    await screen.findByText("Loaded executions: 3");
    expect(screen.getByText("part of the history could not be projected")).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Load more executions" }));
    await screen.findByText("Loaded executions: 4");
    // The partial qualification is sticky over the later stale page
    // (partial > stale priority), AND the original why-it-is-partial
    // message survives the message-less stale page.
    expect(document.querySelector(".kn-foundation-read")?.getAttribute("data-read-state")).toBe("partial");
    expect(screen.getByText("part of the history could not be projected")).toBeVisible();
  });

  it("after a cross-tab signout a route change AND a filter change issue no read until a revalidate unlatches", async () => {
    const readList = vi.fn().mockResolvedValue(readyList());
    const readExecution = vi.fn().mockResolvedValue(readyRecord);
    const view = render(<ExecutionsPage route={listRoute} navigate={vi.fn()} readExecutions={makeService({ readList, readExecution })} />);
    await screen.findByText("Loaded executions: 2");
    notifyAuthLifecycleChanged("signout-started");
    expect(await screen.findByText(/Authentication is required for execution reads/)).toBeVisible();
    // A REAL route change re-runs the read effect with a different identity
    // — the fence's read-start gate must suppress the read entirely (this
    // asserts the START guard, not just the completion guard).
    view.rerender(<ExecutionsPage route={detailRoute} navigate={vi.fn()} readExecutions={makeService({ readList, readExecution })} />);
    await act(async () => { await Promise.resolve(); await Promise.resolve(); });
    expect(readExecution).not.toHaveBeenCalled();
    expect(screen.getByText(/Authentication is required for execution reads/)).toBeVisible();
    view.rerender(<ExecutionsPage route={listRoute} navigate={vi.fn()} readExecutions={makeService({ readList, readExecution })} />);
    // A filter change while still latched issues no read either.
    fireEvent.change(screen.getByLabelText(/Filter by exact workflow catalog id/), { target: { value: "wf-hash-1" } });
    fireEvent.click(screen.getByRole("button", { name: "Apply filter" }));
    await act(async () => { await Promise.resolve(); await Promise.resolve(); });
    expect(readList).toHaveBeenCalledTimes(1);
    expect(screen.getByText(/Authentication is required for execution reads/)).toBeVisible();
    // Revalidation unlatches and permits a new read.
    notifyAuthLifecycleChanged();
    await waitFor(() => expect(readList.mock.calls.length).toBeGreaterThan(1));
  });

  it("a revalidate that arrives while the reader is WITHDRAWN is still observed — a later-restored reader renders results, never a stale denied overlay", async () => {
    const readList = vi.fn().mockResolvedValue(readyList());
    // Reader absent (host withheld) across the signout + revalidate window.
    const withoutReader = render(<ExecutionsPage route={listRoute} navigate={vi.fn()} />);
    expect(withoutReader.getByText("Execution history")).toBeVisible();
    notifyAuthLifecycleChanged("signout-started");
    await act(async () => { await Promise.resolve(); });
    // The host restores a working reader after the revalidate: the fence
    // unlatched via the always-on observation, so fresh reads are served
    // and the stale forbidden mirror never masks them.
    notifyAuthLifecycleChanged();
    await act(async () => { await Promise.resolve(); });
    withoutReader.rerender(<ExecutionsPage route={listRoute} navigate={vi.fn()} readExecutions={makeService({ readList })} />);
    expect(await withoutReader.findByText("Loaded executions: 2")).toBeVisible();
    expect(withoutReader.queryByText(/Authentication is required for execution reads/)).toBeNull();
  });
});

describe("UT-CONSOLE-319-203: execution detail and verification wiring", () => {
  it("renders the exact typed record and the separately qualified verification projection", async () => {
    render(<ExecutionsPage route={detailRoute} navigate={vi.fn()} readExecutions={makeService()} />);
    expect(await screen.findByText("Execution ID: we-abc-123")).toBeVisible();
    expect(screen.getByText(/TaskFailed/)).toBeVisible();
    expect(screen.getByText("EA phase: Completed")).toBeVisible();
    expect(screen.getByText(/never merged into one status/)).toBeVisible();
    expect(screen.getByText("DS effectiveness score: 0.9")).toBeVisible();
    expect(screen.getByText(/Parent case \(correlation\): rr-1/)).toBeVisible();
  });

  it("an unresolvable verification chain renders the honest withheld line, never another record's data (AC-6)", async () => {
    render(<ExecutionsPage route={detailRoute} navigate={vi.fn()} readExecutions={makeService({ readVerification: vi.fn().mockResolvedValue({ status: "missing" }) })} />);
    expect(await screen.findByText("Execution ID: we-abc-123")).toBeVisible();
    expect(await screen.findByText(/No verification record resolves for this execution/)).toBeVisible();
    expect(screen.queryByText(/EA phase/)).toBeNull();
  });

  it("a rejected verification read surfaces an honest unavailable line, never an eternal loading", async () => {
    render(<ExecutionsPage route={detailRoute} navigate={vi.fn()} readExecutions={makeService({ readVerification: vi.fn().mockRejectedValue(new Error("boom")) })} />);
    expect(await screen.findByText(/Verification read: unavailable/)).toBeVisible();
  });

  it("a missing detail renders the missing state without substitution", async () => {
    render(<ExecutionsPage route={detailRoute} navigate={vi.fn()} readExecutions={makeService({ readExecution: vi.fn().mockResolvedValue({ status: "missing", message: "out of scope" }) })} />);
    expect(await screen.findByText("out of scope")).toBeVisible();
    expect(screen.queryByText("Execution ID: we-abc-123")).toBeNull();
  });

  it("missing_fields markers render explicitly nil-DS effectiveness, never hidden", async () => {
    render(<ExecutionsPage route={detailRoute} navigate={vi.fn()} readExecutions={makeService({ readVerification: vi.fn().mockResolvedValue({ ...readyVerification, missingFields: ["effectiveness"], verification: { ...readyVerification.verification!, effectiveness: undefined } }) })} />);
    expect(await screen.findByText(/explicitly missing in this deployment/)).toBeVisible();
    expect(screen.getByText(/Missing fields: effectiveness/)).toBeVisible();
  });

  it("renders every honest unassessed/unrepresentable arm of the verification projection", async () => {
    const verification: ExecutionVerificationRead = {
      status: "ready",
      verification: {
        executionId: "we-abc-123",
        correlationId: "rr-1",
        lifecycle: { phase: "Assessing" },
        application: {},
        assessment: {
          components: {
            health: { assessed: true },
            hash: { computed: false },
            alert: { assessed: false },
            metrics: { assessed: true },
          },
        },
        effectiveness: undefined,
        signal: { assessed: false },
        recovery: { assessed: true },
        signalTarget: { kind: "Deployment", name: "api-server" },
        remediationTarget: { kind: "Deployment", name: "api-server", namespace: "apps" },
      },
      provenance: { source: "workflow-execution", observedAt },
    };
    render(<ExecutionsPage route={detailRoute} navigate={vi.fn()} readExecutions={makeService({ readVerification: vi.fn().mockResolvedValue(verification) })} />);
    expect(await screen.findAllByText(/Assessed; recorded value outside the published 0-1 range/)).toHaveLength(3);
    expect(screen.getByText("Spec hash: not computed")).toBeVisible();
    expect(screen.getByText(/Effectiveness: not supplied by this read/)).toBeVisible();
    expect(screen.getByText("Signal target: Deployment/api-server")).toBeVisible();
    expect(screen.getByText("Remediation target namespace: apps")).toBeVisible();
    // Explicit pin: the preserved namespace renders so the two same-named
    // targets are distinguishable (the old unanchored regex alone would
    // not prove the new format).
    expect(screen.getByText(/Remediation target: Deployment\/api-server/)).toBeVisible();
  });

  it("a verification read with its own partial/stale qualification surfaces it while still serving the data", async () => {
    render(<ExecutionsPage route={detailRoute} navigate={vi.fn()} readExecutions={makeService({ readVerification: vi.fn().mockResolvedValue({ ...readyVerification, status: "partial", message: "the DS effectiveness enrichment degraded" }) })} />);
    expect(await screen.findByText(/Verification read state: partial — the DS effectiveness enrichment degraded/)).toBeVisible();
    expect(screen.getByText("DS effectiveness score: 0.9")).toBeVisible();
  });

  it("a verification read that has not settled yet renders the honest loading line", async () => {
    let resolveVerification: (value: ExecutionVerificationRead) => void = () => {};
    render(<ExecutionsPage route={detailRoute} navigate={vi.fn()} readExecutions={makeService({ readVerification: () => new Promise<ExecutionVerificationRead>((resolve) => { resolveVerification = resolve; }) })} />);
    expect(await screen.findByText(/Verification read: loading/)).toBeVisible();
    resolveVerification(readyVerification);
    await screen.findByText(/EA phase: Completed/);
  });

  it("a partial or stale data-bearing page still renders its rows (degraded reads keep honest data)", async () => {
    for (const status of ["partial", "stale"] as const) {
      const { unmount } = render(<ExecutionsPage route={listRoute} navigate={vi.fn()} readExecutions={makeService({ readList: vi.fn().mockResolvedValue(readyList({ status })) })} />);
      expect(await screen.findByText("Loaded executions: 2")).toBeVisible();
      unmount();
    }
  });

  it("a modified link click keeps native browser behavior (no SPA navigation)", async () => {
    const navigate = vi.fn();
    render(<ExecutionsPage route={detailRoute} navigate={navigate} readExecutions={makeService()} />);
    expect(await screen.findByText("Execution ID: we-abc-123")).toBeVisible();
    fireEvent.click(screen.getByRole("link", { name: "Back to execution history" }), { ctrlKey: true });
    expect(navigate).not.toHaveBeenCalled();
  });

  it("the back-to-history link carries the applied filter scope when the detail was reached from a scoped list", async () => {
    const navigate = vi.fn();
    render(<ExecutionsPage route={{ ...detailRoute, query: { workflowId: "wf-hash-1" } }} navigate={navigate} readExecutions={makeService()} />);
    expect(await screen.findByText("Execution ID: we-abc-123")).toBeVisible();
    const back = screen.getByRole("link", { name: "Back to execution history" });
    expect(back).toHaveAttribute("href", "/executions?workflowId=wf-hash-1");
    fireEvent.click(back, { button: 0 });
    expect(navigate).toHaveBeenCalledWith("/executions?workflowId=wf-hash-1");
  });

  it("the back-to-history link stays unscoped when no filter was applied", async () => {
    const navigate = vi.fn();
    render(<ExecutionsPage route={detailRoute} navigate={navigate} readExecutions={makeService()} />);
    expect(await screen.findByText("Execution ID: we-abc-123")).toBeVisible();
    const back = screen.getByRole("link", { name: "Back to execution history" });
    expect(back).toHaveAttribute("href", "/executions");
    fireEvent.click(screen.getByRole("link", { name: "Back to execution history" }), { button: 0 });
    expect(navigate).toHaveBeenCalledWith("/executions");
  });

  it("drilling into a row from a scoped list carries the applied filter on the detail route", async () => {
    const navigate = vi.fn();
    render(<ExecutionsPage route={{ ...listRoute, query: { workflowId: "wf-hash-1" } }} navigate={navigate} readExecutions={makeService()} />);
    await screen.findByText("Loaded executions: 2");
    fireEvent.click(screen.getByRole("button", { name: "Open execution we-abc-123" }));
    expect(navigate).toHaveBeenCalledWith("/executions/we-abc-123?workflowId=wf-hash-1");
  });

  it("a URL-driven scope change re-syncs the applied filter from the address (no ghost scope under a mismatched URL)", async () => {
    const readList = vi.fn().mockResolvedValue(readyList());
    const view = render(<ExecutionsPage route={{ ...listRoute, query: { workflowId: "wf-a" } }} navigate={vi.fn()} readExecutions={makeService({ readList })} />);
    await waitFor(() => expect(readList).toHaveBeenLastCalledWith({ workflowId: "wf-a" }));
    // Externally driven navigation (URL edit/history jump) to the unfiltered list.
    view.rerender(<ExecutionsPage route={listRoute} navigate={vi.fn()} readExecutions={makeService({ readList })} />);
    await waitFor(() => expect(readList).toHaveBeenLastCalledWith(undefined));
    expect(screen.queryByText(/Scoped to workflow id/)).toBeNull();
  });
});

describe("UT-CONSOLE-319-204: host fallback and auth-lifecycle fence", () => {
  it("without a host read the honest not-live-ready state renders and no read issues", () => {
    render(<ExecutionsPage route={listRoute} navigate={vi.fn()} />);
    expect(document.querySelector('[data-not-live="true"]')).not.toBeNull();
    expect(document.querySelector('[data-live="true"]')).toBeNull();
    expect(screen.getByText("Execution history")).toBeVisible();
  });

  it("a cross-tab signout voids in-flight reads into the honest denied state and clears rows (AC-6)", async () => {
    const service = makeService();
    render(<ExecutionsPage route={listRoute} navigate={vi.fn()} readExecutions={service} />);
    await screen.findByText("Loaded executions: 2");
    notifyAuthLifecycleChanged("signout-started");
    expect(await screen.findByText(/Authentication is required for execution reads/)).toBeVisible();
    expect(screen.queryByText("we-abc-123")).toBeNull();
    expect(screen.queryByText(/Loaded executions/)).toBeNull();
  });

  it("a signout while a list read is in flight voids its outcome; a revalidate refetches", async () => {
    let resolveList: (value: ExecutionListRead) => void = () => {};
    const readList = vi.fn()
      .mockImplementationOnce(() => new Promise<ExecutionListRead>((resolve) => { resolveList = resolve; }))
      .mockResolvedValueOnce(readyList());
    render(<ExecutionsPage route={listRoute} navigate={vi.fn()} readExecutions={makeService({ readList })} />);
    notifyAuthLifecycleChanged("signout-started");
    resolveList(readyList());
    expect(await screen.findByText(/Authentication is required for execution reads/)).toBeVisible();
    expect(screen.queryByText(/Loaded executions/)).toBeNull();
    notifyAuthLifecycleChanged();
    expect(await screen.findByText("Loaded executions: 2")).toBeVisible();
  });

  it("a signout while a CONTINUATION is in flight voids its rows too — prior-session rows cannot re-append (AC-6)", async () => {
    let resolveContinuation: (value: ExecutionListRead) => void = () => {};
    const readList = vi.fn()
      .mockResolvedValueOnce(readyList({ hasMore: true, nextCursor: "v1:2" }))
      .mockImplementationOnce(() => new Promise<ExecutionListRead>((resolve) => { resolveContinuation = resolve; }));
    render(<ExecutionsPage route={listRoute} navigate={vi.fn()} readExecutions={makeService({ readList })} />);
    await screen.findByText("Loaded executions: 2");
    fireEvent.click(screen.getByRole("button", { name: "Load more executions" }));
    await screen.findByText("Loading more…");
    // Signout lands mid-continuation: the denied state installs, then the
    // latched continuation resolves ready — its rows must not re-append.
    notifyAuthLifecycleChanged("signout-started");
    expect(await screen.findByText(/Authentication is required for execution reads/)).toBeVisible();
    resolveContinuation(readyList({ rows: [makeRow("we-ghost-1")] }));
    await act(async () => { await Promise.resolve(); await Promise.resolve(); });
    expect(screen.queryByText("we-ghost-1")).toBeNull();
    expect(screen.queryByText(/Loaded executions/)).toBeNull();
  });
});
