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
import { ExecutionsPage, VerificationPage } from "./executions-page";
import type { ExecutionsReadService } from "./executions-read";
import type { ExecutionListRead, ExecutionRead, ExecutionVerificationRead } from "./executions-read";
import { notifyAuthLifecycleChanged, subscribeAuthLifecycleNotifications } from "../lib/auth-notifications";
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
// Redundant with the awaited afterEach unlatch below (which cannot return
// with a delivery pending); kept defensively in case a future test queues
// a notification after afterEach has run.
beforeEach(async () => {
  await new Promise((resolve) => setTimeout(resolve, 0));
});

afterEach(async () => {
  vi.restoreAllMocks();
  // The signout fence is module-scoped by design (it must survive
  // remounts across the screen family): unlatch it between tests with a
  // well-formed revalidate, exactly as the runtime would.
  //
  // Delivery is asynchronous (Node's BroadcastChannel under vitest — jsdom
  // implements none, and the storage-event fallback is dead under the test
  // setup's MemoryStorage), and its ordering versus a just-armed timer is
  // event-loop-phase dependent. A fire-and-forget unlatch can therefore land
  // AFTER the next test mounts, and a latch true at mount never recovers
  // (VerificationPage seeds useState(signoutFence.latched) and gates its read
  // on !latched). Await the delivery instead: subscribe a sentinel, send the
  // revalidate, and resolve when the sentinel observes it. Node queues each
  // receiver's delivery at post time in channel-registration order, and
  // pending deliveries flush before a later-armed timer fires, so the
  // module-scope fence subscriber — armed at module-eval time, before the
  // sentinel — is necessarily served first. That ordering is an undocumented
  // implementation detail, not a spec guarantee, hence the timeout fallback:
  // it keeps a transport change from hanging the suite, and the delivered
  // flag turns a fallback hit into a failure AT this afterEach (a latched
  // fence here would otherwise surface dozens of lines later as a confusing
  // "denied" assertion in an unrelated test).
  //
  // Drain one macrotask BEFORE arming the sentinel so a notification still
  // queued by the test body (e.g. a trailing in-test revalidate) delivers
  // first and cannot fire the sentinel ahead of our own revalidate. The
  // sentinel only accepts a well-formed revalidate payload: a stray
  // signout-started would leave the fence latched and must not resolve the
  // await.
  await new Promise((resolve) => setTimeout(resolve, 0));
  const delivered = await new Promise<boolean>((resolve) => {
    let settled = false;
    const finish = (observed: boolean) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      unsubscribe();
      resolve(observed);
    };
    const timeout = setTimeout(() => finish(false), 250);
    const unsubscribe = subscribeAuthLifecycleNotifications((notification) => {
      if (notification === undefined || notification.action === "signout-started") return;
      finish(true);
    });
    notifyAuthLifecycleChanged();
  });
  expect(delivered, "signout-fence unlatch was not observed within 250ms").toBe(true);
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
    fireEvent.click(screen.getByRole("button", { name: "Name lookup for live execution we-abc-123 (may not open the selected instance)" }));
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
    expect(withoutReader.getByText("Executions")).toBeVisible();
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
    fireEvent.click(screen.getByRole("link", { name: "Back to executions" }), { ctrlKey: true });
    expect(navigate).not.toHaveBeenCalled();
  });

  it("the back-to-history link carries the applied filter scope when the detail was reached from a scoped list", async () => {
    const navigate = vi.fn();
    render(<ExecutionsPage route={{ ...detailRoute, query: { workflowId: "wf-hash-1" } }} navigate={navigate} readExecutions={makeService()} />);
    expect(await screen.findByText("Execution ID: we-abc-123")).toBeVisible();
    const back = screen.getByRole("link", { name: "Back to executions" });
    expect(back).toHaveAttribute("href", "/executions?workflowId=wf-hash-1");
    fireEvent.click(back, { button: 0 });
    expect(navigate).toHaveBeenCalledWith("/executions?workflowId=wf-hash-1");
  });

  it("the back-to-history link stays unscoped when no filter was applied", async () => {
    const navigate = vi.fn();
    render(<ExecutionsPage route={detailRoute} navigate={navigate} readExecutions={makeService()} />);
    expect(await screen.findByText("Execution ID: we-abc-123")).toBeVisible();
    const back = screen.getByRole("link", { name: "Back to executions" });
    expect(back).toHaveAttribute("href", "/executions");
    fireEvent.click(screen.getByRole("link", { name: "Back to executions" }), { button: 0 });
    expect(navigate).toHaveBeenCalledWith("/executions");
  });

  it("drilling into a row from a scoped list carries the applied filter on the detail route", async () => {
    const navigate = vi.fn();
    render(<ExecutionsPage route={{ ...listRoute, query: { workflowId: "wf-hash-1" } }} navigate={navigate} readExecutions={makeService()} />);
    await screen.findByText("Loaded executions: 2");
    fireEvent.click(screen.getByRole("button", { name: "Name lookup for live execution we-abc-123 (may not open the selected instance)" }));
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
  it("without any host reader each dimension names its own not-live-ready gap and no read issues", () => {
    render(<ExecutionsPage route={listRoute} navigate={vi.fn()} />);
    // #381: the two dimensions gate independently — a reader-less mount
    // renders the page with each dimension's honest gap note (never a
    // fabricated read), instead of blanking the whole screen.
    expect(screen.getByText("Executions")).toBeVisible();
    expect(screen.getByText(/Live executions: not live-ready in this deployment/)).toBeVisible();
    expect(screen.getByText(/Reconstructed history: not live-ready in this deployment/)).toBeVisible();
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

// #322: the execution-keyed verification screen at
// /executions/:executionId/verification. Control objectives: AC-6 (a
// missing/unresolvable chain never renders another record's verification
// data; a denied read withholds everything), SI-10 (exact-identity
// binding — an outcome renders only for the execution whose route
// produced it), AU-3 (honest state/message surfacing), and the screen
// contract's no-merge/no-aggregation rule (separately qualified states,
// no browser score computation; partial may carry a non-null score).
describe("UT-CONSOLE-322-201: execution-keyed verification screen wiring", () => {
  const verificationRoute: ConsoleRoute = { screenId: "outcomes.verification", params: { executionId: "we-abc-123" }, query: {} };
  const otherVerificationRoute: ConsoleRoute = { screenId: "outcomes.verification", params: { executionId: "we-def-456" }, query: {} };

  it("renders the separately qualified projection with provenance and the no-merge note, and links back to the execution", async () => {
    const navigate = vi.fn();
    render(<VerificationPage route={verificationRoute} navigate={navigate} readExecutions={makeService()} />);
    expect(await screen.findByText(/never merged into one status or aggregated into a total/)).toBeVisible();
    expect(screen.getByText(/Source: workflow-execution · Observed: 2026-12-11T12:00:00Z/)).toBeVisible();
    expect(screen.getByText("EA phase: Completed")).toBeVisible();
    expect(screen.getByText("Recorded outcome: Remediated")).toBeVisible();
    expect(screen.getByText("DS effectiveness score: 0.9")).toBeVisible();
    expect(screen.getByRole("heading", { name: "Verification & outcome", level: 1 })).toBeVisible();
    const back = screen.getByRole("link", { name: "Back to execution" });
    expect(back).toHaveAttribute("href", "/executions/we-abc-123");
    fireEvent.click(back);
    expect(navigate).toHaveBeenCalledWith("/executions/we-abc-123");
    expect(document.querySelector('[data-live="true"]')).not.toBeNull();
  });

  it("an unresolvable chain renders the honest withheld line, never another record's data (AC-6)", async () => {
    render(<VerificationPage route={verificationRoute} navigate={vi.fn()} readExecutions={makeService({ readVerification: vi.fn().mockResolvedValue({ status: "missing" }) })} />);
    expect(await screen.findByText(/No verification record resolves for this execution/)).toBeVisible();
    expect(screen.queryByText(/Recorded outcome|EA phase|DS effectiveness score/)).toBeNull();
    expect(screen.getByRole("alert")).toHaveTextContent(/Missing or out of scope/);
  });

  it("a partial read serves the data with its own qualification — a non-null score rides a partial state, never upgrades it", async () => {
    render(<VerificationPage route={verificationRoute} navigate={vi.fn()} readExecutions={makeService({ readVerification: vi.fn().mockResolvedValue({ ...readyVerification, status: "partial", message: "the DS effectiveness enrichment degraded" }) })} />);
    expect(await screen.findByText(/Verification read state: partial — the DS effectiveness enrichment degraded; the supplied verification data is served as recorded/)).toBeVisible();
    // Partial may have a non-null score: the recorded effectiveness
    // renders as recorded, and the browser computes nothing.
    expect(screen.getByText("DS effectiveness score: 0.9")).toBeVisible();
  });

  it("a rejected read surfaces an honest unavailable state with an explicit retry, never an automatic replay", async () => {
    const readVerification = vi.fn().mockRejectedValue(new Error("boom"));
    render(<VerificationPage route={verificationRoute} navigate={vi.fn()} readExecutions={makeService({ readVerification })} />);
    expect(await screen.findByText(/The verification read failed/)).toBeVisible();
    expect(readVerification).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole("button", { name: /Retry Verification read/i }));
    await waitFor(() => expect(readVerification).toHaveBeenCalledTimes(2));
  });

  it("a stale read serves the data with its own qualification and no invented explanation (AU-3)", async () => {
    render(<VerificationPage route={verificationRoute} navigate={vi.fn()} readExecutions={makeService({ readVerification: vi.fn().mockResolvedValue({ ...readyVerification, status: "stale" }) })} />);
    expect(await screen.findByText("Verification read state: stale; the supplied verification data is served as recorded.")).toBeVisible();
    expect(screen.getByText("EA phase: Completed")).toBeVisible();
  });

  it("a signout in another tab BEFORE this screen mounts latches it: denied on arrival, zero reads issue (AC-6)", async () => {
    notifyAuthLifecycleChanged("signout-started");
    // Cross-tab delivery is asynchronous (BroadcastChannel): drain the
    // queued notification so the module fence is latched before the mount,
    // mirroring the real tab-arrival order.
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
    const readVerification = vi.fn().mockResolvedValue(readyVerification);
    render(<VerificationPage route={verificationRoute} navigate={vi.fn()} readExecutions={makeService({ readVerification })} />);
    expect(await screen.findByText(/Authentication is required for execution reads/)).toBeVisible();
    expect(readVerification).not.toHaveBeenCalled();
    expect(screen.queryByText(/DS effectiveness score|EA phase/)).toBeNull();
    notifyAuthLifecycleChanged();
  });

  it("a revalidate while the verification read is in flight voids the pre-revalidate outcome — only the fresh read renders (SI-10)", async () => {
    let resolveFirstRead: (value: ExecutionVerificationRead) => void = () => {};
    const readVerification = vi.fn()
      .mockImplementationOnce(() => new Promise<ExecutionVerificationRead>((resolve) => { resolveFirstRead = resolve; }))
      .mockImplementationOnce(() => Promise.resolve({ ...readyVerification, verification: { ...readyVerification.verification!, lifecycle: { phase: "Failed", assessmentReason: "SpecDrift" } } }));
    render(<VerificationPage route={verificationRoute} navigate={vi.fn()} readExecutions={makeService({ readVerification })} />);
    // A well-formed revalidate bumps the read generation and refetches.
    notifyAuthLifecycleChanged();
    expect(await act(async () => { resolveFirstRead(readyVerification); await Promise.resolve(); await Promise.resolve(); })).toBeUndefined();
    // The pre-revalidate outcome never renders; the fresh read's own
    // lifecycle phase does.
    expect(await screen.findByText("EA phase: Failed")).toBeVisible();
    expect(screen.queryByText("EA phase: Completed")).toBeNull();
  });

  it("an outcome renders only for the execution whose route produced it — a route change never shows the prior execution's verification (SI-10/AC-6)", async () => {
    const readVerification = vi.fn().mockImplementation((id: string) => Promise.resolve(
      id === "we-abc-123" ? readyVerification : { ...readyVerification, verification: { ...readyVerification.verification!, executionId: id, correlationId: "rr-2" } },
    ));
    const service = makeService({ readVerification });
    const { rerender } = render(<VerificationPage route={verificationRoute} navigate={vi.fn()} readExecutions={service} />);
    expect(await screen.findByText("Execution ID: we-abc-123")).toBeVisible();
    expect(screen.getByText("DS effectiveness score: 0.9")).toBeVisible();
    rerender(<VerificationPage route={otherVerificationRoute} navigate={vi.fn()} readExecutions={service} />);
    // The prior id's projection never renders under the new route: the
    // screen starts honest-loading until the new id's read settles.
    await waitFor(() => expect(screen.getByText("Execution ID: we-def-456")).toBeVisible());
    await screen.findByText(/never merged into one status or aggregated into a total/);
  });

  it("the cross-tab signout fence spans the verification screen, and a revalidate unlatches it", async () => {
    const readVerification = vi.fn().mockResolvedValue(readyVerification);
    const view = render(<VerificationPage route={verificationRoute} navigate={vi.fn()} readExecutions={makeService({ readVerification })} />);
    await view.findByText(/never merged into one status or aggregated into a total/);
    const readsBeforeSignout = readVerification.mock.calls.length;
    notifyAuthLifecycleChanged("signout-started");
    expect(await view.findByText(/Authentication is required for execution reads/)).toBeVisible();
    // No new read issues while latched.
    expect(readVerification.mock.calls.length).toBe(readsBeforeSignout);
    notifyAuthLifecycleChanged();
    await view.findByText(/never merged into one status or aggregated into a total/);
    expect(readVerification.mock.calls.length).toBeGreaterThan(readsBeforeSignout);
  });

  it("a signout while the verification read is in flight voids its outcome — no post-signout data (AC-6)", async () => {
    let resolveRead: (value: ExecutionVerificationRead) => void = () => {};
    const readVerification = vi.fn().mockImplementation(() => new Promise<ExecutionVerificationRead>((resolve) => { resolveRead = resolve; }));
    render(<VerificationPage route={verificationRoute} navigate={vi.fn()} readExecutions={makeService({ readVerification })} />);
    notifyAuthLifecycleChanged("signout-started");
    expect(await screen.findByText(/Authentication is required for execution reads/)).toBeVisible();
    resolveRead(readyVerification);
    await act(async () => { await Promise.resolve(); await Promise.resolve(); });
    expect(screen.queryByText(/DS effectiveness score/)).toBeNull();
    expect(screen.queryByText(/EA phase/)).toBeNull();
  });

  it("renders the honest not-live-ready fallback without a host read", async () => {
    render(<VerificationPage route={verificationRoute} navigate={vi.fn()} readExecutions={undefined} />);
    expect(await screen.findByText(/never presented as live data/i)).toBeVisible();
    expect(document.querySelector("[data-not-live='true']")).not.toBeNull();
    expect(document.querySelector('[data-live="true"]')).toBeNull();
  });

  it("an invalid reference value (the #112 ruling delivers dot segments) never throws — no Back link, the missing state renders (crash safety / AC-6)", async () => {
    // The router deliberately parses "/executions/../verification"-style
    // references to this screen; the route FORMATTER throws on "." / "..".
    // The screen must render the read's honest missing state, never throw.
    const malformed: ConsoleRoute = { screenId: "outcomes.verification", params: { executionId: ".." }, query: {} };
    render(<VerificationPage route={malformed} navigate={vi.fn()} readExecutions={makeService({ readVerification: vi.fn().mockResolvedValue({ status: "missing", message: "The requested execution reference is malformed." }) })} />);
    expect(await screen.findByText(/The requested execution reference is malformed/)).toBeVisible();
    expect(screen.getByRole("alert")).toHaveTextContent(/Missing or out of scope/);
    expect(screen.queryByRole("link", { name: "Back to execution" })).toBeNull();
    // The requested reference still echoes honestly (React-escaped text).
    expect(screen.getByText(/Execution ID: \.\./)).toBeVisible();
  });
});

describe("UT-CONSOLE-322-202: execution detail links to the execution-keyed verification screen (and back)", () => {
  it("the detail screen carries the verification route link with the applied workflow filter", async () => {
    const navigate = vi.fn();
    render(<ExecutionsPage route={{ screenId: "executions.detail", params: { executionId: "we-abc-123" }, query: { workflowId: "wf-hash-1" } }} navigate={navigate} readExecutions={makeService()} />);
    expect(await screen.findByText("Execution ID: we-abc-123")).toBeVisible();
    const link = screen.getByRole("link", { name: "Open the verification screen for this execution" });
    expect(link).toHaveAttribute("href", "/executions/we-abc-123/verification?workflowId=wf-hash-1");
    fireEvent.click(link);
    expect(navigate).toHaveBeenCalledWith("/executions/we-abc-123/verification?workflowId=wf-hash-1");
  });

  it("the verification screen returns to the execution scoped by the same workflow filter", async () => {
    render(<VerificationPage route={{ screenId: "outcomes.verification", params: { executionId: "we-abc-123" }, query: { workflowId: "wf-hash-1" } }} navigate={vi.fn()} readExecutions={makeService()} />);
    expect(await screen.findByText(/never merged into one status or aggregated into a total/)).toBeVisible();
    expect(screen.getByRole("link", { name: "Back to execution" })).toHaveAttribute("href", "/executions/we-abc-123?workflowId=wf-hash-1");
  });
});
