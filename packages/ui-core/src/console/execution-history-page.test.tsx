// Business-level wiring tests for the #381 audit-reconstructed
// execution-history dimension on the executions screens (kubernaut#2833 at
// delivered at pin 008641737, now at pin 44c62c813).
//
// Control objectives: the two dimensions render separately qualified and
// never merged (distinct headings, distinct evidence, distinct row action
// wording), AU-11 honesty (window echo, retrieval-cap and identity-loss
// warnings, confirmed-empty-only wording, no total anywhere), CC7.2
// provenance wording (reconstruction time, never the panel's "Observed:"),
// the qualified row address on detail links (namesake hazard), the
// independent history gate and its own fail-closed states, and the shared
// auth-lifecycle fence (a cross-tab signout latches BOTH dimensions).

import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ExecutionsPage, ExecutionHistoryDetailPage, VerificationPage } from "./executions-page";
import type { ExecutionsReadService } from "./executions-read";
import type { ExecutionListRead, ExecutionRead, ExecutionVerificationRead } from "./executions-read";
import type { ExecutionHistoryDetailRead, ExecutionHistoryListRead, ExecutionHistoryReadService } from "./execution-history-read";
import { notifyAuthLifecycleChanged, subscribeAuthLifecycleNotifications } from "../lib/auth-notifications";
import type { ConsoleRoute } from "./routes";

const observedAt = "2026-12-14T12:00:00Z";

const listRoute: ConsoleRoute = { screenId: "workflows.executions", params: {}, query: {} };
const historyDetailRoute: ConsoleRoute = { screenId: "executions.history", params: { executionId: "we-abc-123" }, query: { correlationId: "rr-1", clusterId: "cluster-a", namespace: "kubernaut-system" } };

const makeLiveRow = (id: string) => ({
  id,
  namespace: "kubernaut-system",
  workflow: { workflowId: "wf-hash-1", workflowName: "crashloop-rollback-v1", actionType: "RollbackDeployment", version: "1.0.0" },
  target: { resource: "Deployment/apps/api-server", clusterId: "" },
  phase: "Completed",
  correlationId: "rr-1",
});

const readyLiveList: ExecutionListRead = {
  status: "ready",
  rows: [makeLiveRow("we-live-1")],
  provenance: { source: "workflow-execution", observedAt },
  limit: 100,
  hasMore: false,
};

const makeHistoryRow = (id: string) => ({
  id,
  namespace: "kubernaut-system",
  clusterId: "cluster-a",
  correlationId: "rr-1",
  workflow: { workflowId: "wf-hash-1", workflowName: "crashloop-rollback-v1", actionType: "RollbackDeployment", version: "1.0.0" },
  target: { resource: "Deployment/apps/api-server", clusterId: "cluster-a" },
  phase: "Completed",
  phaseHistory: [{ phase: "Pending" }, { phase: "Completed", previousPhase: "Pending" }],
  startedAt: observedAt,
  completedAt: observedAt,
  duration: "5m0s",
  missingFields: ["current_spec_hash: requires live assessment"],
  completeness: "complete" as const,
});

const readyHistoryList = (overrides: Partial<ExecutionHistoryListRead> = {}): ExecutionHistoryListRead => ({
  status: "ready",
  rows: [makeHistoryRow("we-hist-1")],
  provenance: { source: "workflow-execution-history", observedAt },
  window: { tier1Window: "24h", tier2Window: "2160h", effectiveWindow: "2160h", applied: true, eventsTruncated: false, identityLoss: false, since: "2026-11-15T12:00:00Z", until: observedAt },
  limit: 50,
  hasMore: false,
  ...overrides,
});

const readyHistoryDetail = (overrides: Partial<ExecutionHistoryDetailRead> = {}): ExecutionHistoryDetailRead => ({
  status: "ready",
  record: {
    ...makeHistoryRow("we-abc-123"),
    verification: {
      lifecycle: { phase: "Completed", assessmentReason: "Full" },
      application: { overallPhase: "Completed", outcome: "Remediated" },
      assessment: { assessmentReason: "Full", components: { health: { assessed: true, score: 1 }, hash: { preRemediationSpecHash: "aaa", postRemediationSpecHash: "bbb", hashMatch: true } } },
      signal: { name: "alert-1", alertResolved: true, activeCount: 0 },
      recovery: { assessed: true, score: 1 },
    },
  },
  missingFields: ["effectiveness: DS reconstruction row carries no row-qualified effectiveness score"],
  provenance: { source: "workflow-execution-history", observedAt },
  ...overrides,
});

function makeLiveService(): ExecutionsReadService {
  return {
    readList: vi.fn().mockResolvedValue(readyLiveList),
    readExecution: vi.fn().mockResolvedValue({ status: "ready", record: { ...makeLiveRow("we-live-1") }, provenance: { source: "workflow-execution", observedAt } } as ExecutionRead),
    readVerification: vi.fn().mockResolvedValue({ status: "ready" } as unknown as ExecutionVerificationRead),
  };
}

function makeHistoryService(overrides: Partial<ExecutionHistoryReadService> = {}): ExecutionHistoryReadService {
  return {
    readHistory: vi.fn().mockResolvedValue(readyHistoryList()),
    readHistoryExecution: vi.fn().mockResolvedValue(readyHistoryDetail()),
    ...overrides,
  };
}

beforeEach(async () => {
  await new Promise((resolve) => setTimeout(resolve, 0));
});

afterEach(async () => {
  vi.restoreAllMocks();
  // Same fence-unlatch discipline as executions-page.test.tsx (the module
  // fence is shared with the live family and must not leak between tests).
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

describe("UT-CONSOLE-381-201: history section on the executions list screen", () => {
  it("renders both dimensions separately qualified — live and history headings, distinct rows, distinct action wording", async () => {
    render(<ExecutionsPage route={listRoute} navigate={vi.fn()} readExecutions={makeLiveService()} readHistory={makeHistoryService()} />);
    expect(await screen.findByText("Live executions")).toBeVisible();
    expect(screen.getByText("Reconstructed history")).toBeVisible();
    expect(screen.getByText("Loaded executions: 1")).toBeVisible();
    expect(screen.getByText("Loaded reconstructed executions: 1")).toBeVisible();
    // Row action wording keeps the evidence distinct.
    expect(screen.getByText("Name lookup for live execution we-live-1 (may not open the selected instance)")).toBeVisible();
    expect(screen.getByText("Open reconstruction we-hist-1")).toBeVisible();
  });

  it("renders the audit-sourced qualifier and the reconstruction-time provenance line — never the panel's Observed label", async () => {
    render(<ExecutionsPage route={listRoute} navigate={vi.fn()} readExecutions={makeLiveService()} readHistory={makeHistoryService()} />);
    expect(await screen.findByText(/Reconstructed from the DataStorage audit trail/)).toBeVisible();
    expect(screen.getByText(/Reconstructed at 2026-12-14T12:00:00Z — the opening page of the loaded set \(time of reconstruction, not observation\)/)).toBeVisible();
    // The history panel gets no provenance: a leaked provenance line would
    // read "Source: workflow-execution-history · Observed: …" and contradict
    // the qualifier above (the live block's own Observed line is untouched).
    expect(screen.queryByText(/Source: workflow-execution-history/)).toBeNull();
  });

  it("renders the AU-11 window echo from the served fields only", async () => {
    render(<ExecutionsPage route={listRoute} navigate={vi.fn()} readExecutions={makeLiveService()} readHistory={makeHistoryService()} />);
    expect(await screen.findByText(/Effective window: tier1 24h · tier2 2160h · effective 2160h · applied since 2026-11-15T12:00:00Z until 2026-12-14T12:00:00Z/)).toBeVisible();
  });

  it("renders the retrieval-cap and identity-loss warnings when the server signals them", async () => {
    render(<ExecutionsPage route={listRoute} navigate={vi.fn()} readExecutions={makeLiveService()} readHistory={makeHistoryService({ readHistory: vi.fn().mockResolvedValue(readyHistoryList({ window: { tier1Window: "24h", tier2Window: "2160h", effectiveWindow: "2160h", applied: true, eventsTruncated: true, identityLoss: true } })) })} />);
    expect(await screen.findByText("Warning: retrieval cap reached.")).toBeVisible();
    expect(screen.getByText("Warning: identity evidence loss.")).toBeVisible();
  });

  it("renders per-row completeness, verbatim missing_fields markers and the verbatim contradictory-chain error", async () => {
    const rows = [
      makeHistoryRow("we-hist-1"),
      { ...makeHistoryRow("we-hist-2"), completeness: "partial" as const, missingFields: ["workflow.action_type: no audit event carries it"] },
      { id: "we-hist-3", completeness: "partial" as const, error: { code: "contradictory-events", detail: "chain detail X" } },
    ];
    render(<ExecutionsPage route={listRoute} navigate={vi.fn()} readExecutions={makeLiveService()} readHistory={makeHistoryService({ readHistory: vi.fn().mockResolvedValue(readyHistoryList({ rows, status: "partial" })) })} />);
    expect(await screen.findByText("Loaded reconstructed executions: 3")).toBeVisible();
    expect(screen.getByText("current_spec_hash: requires live assessment")).toBeVisible();
    expect(screen.getByText("workflow.action_type: no audit event carries it")).toBeVisible();
    expect(screen.getByText(/code: contradictory-events · detail \(verbatim\): chain detail X/)).toBeVisible();
    // Envelope-partial surfaces its own qualification line.
    expect(screen.getByText(/Reconstruction read state: partial/)).toBeVisible();
  });

  it("links each row to the qualified detail address — correlationId, clusterId and namespace ride the URL", async () => {
    render(<ExecutionsPage route={listRoute} navigate={vi.fn()} readExecutions={makeLiveService()} readHistory={makeHistoryService()} />);
    const link = await screen.findByText("Open reconstruction we-hist-1");
    expect(link.getAttribute("href")).toBe("/executions/we-hist-1/history?correlationId=rr-1&clusterId=cluster-a&namespace=kubernaut-system");
  });

  it("applies the correlation filter through the address (?historyCorrelationId) so Back keeps the scope", async () => {
    const navigate = vi.fn();
    render(<ExecutionsPage route={listRoute} navigate={navigate} readExecutions={makeLiveService()} readHistory={makeHistoryService()} />);
    await screen.findByText("Loaded reconstructed executions: 1");
    const input = screen.getAllByLabelText(/Filter by remediation correlation id/)[0];
    fireEvent.change(input, { target: { value: "rr-1" } });
    fireEvent.submit(input.closest("form")!);
    expect(navigate).toHaveBeenCalledWith("/executions?historyCorrelationId=rr-1");
  });

  it("renders the confirmed-empty line only as the panel's sibling — the exact confirmed-population wording", async () => {
    render(<ExecutionsPage route={listRoute} navigate={vi.fn()} readExecutions={makeLiveService()} readHistory={makeHistoryService({ readHistory: vi.fn().mockResolvedValue(readyHistoryList({ status: "empty", rows: [], hasMore: false })) })} />);
    expect(await screen.findByText(/No reconstructed executions exist in the confirmed empty windowed population/)).toBeVisible();
    expect(screen.getByText("Reconstructed history read: No results")).toBeVisible();
  });

  it("a forbidden history read renders inside the history dimension only — the live block stays ready", async () => {
    render(<ExecutionsPage route={listRoute} navigate={vi.fn()} readExecutions={makeLiveService()} readHistory={makeHistoryService({ readHistory: vi.fn().mockResolvedValue({ status: "forbidden", message: "denied by SAR" }) })} />);
    expect(await screen.findByText("Reconstructed history read: Access denied")).toBeVisible();
    expect(screen.getByText("denied by SAR")).toBeVisible();
    expect(screen.getByText("Loaded executions: 1")).toBeVisible();
    expect(screen.queryByText("Loaded reconstructed executions")).toBeNull();
  });

  it("without a history reader the section renders its own not-live-ready note and the live block renders normally", () => {
    render(<ExecutionsPage route={listRoute} navigate={vi.fn()} readExecutions={makeLiveService()} />);
    expect(screen.getByText(/Reconstructed history: not live-ready in this deployment/)).toBeVisible();
    expect(screen.getByText("Live executions")).toBeVisible();
  });

  it("load more appends continuation rows through the DS cursor", async () => {
    const readHistory = vi.fn()
      .mockResolvedValueOnce(readyHistoryList({ hasMore: true, nextCursor: "tok-1" }))
      .mockResolvedValueOnce(readyHistoryList({ rows: [makeHistoryRow("we-hist-2")] }));
    render(<ExecutionsPage route={listRoute} navigate={vi.fn()} readExecutions={makeLiveService()} readHistory={makeHistoryService({ readHistory })} />);
    fireEvent.click(await screen.findByText("Load more reconstructed executions"));
    await screen.findByText("Open reconstruction we-hist-2");
    expect(readHistory).toHaveBeenLastCalledWith({ cursor: "tok-1" });
  });

  it("a cross-tab signout latches BOTH dimensions data-free denied and voids rows", async () => {
    render(<ExecutionsPage route={listRoute} navigate={vi.fn()} readExecutions={makeLiveService()} readHistory={makeHistoryService()} />);
    await screen.findByText("Loaded reconstructed executions: 1");
    notifyAuthLifecycleChanged("signout-started");
    await act(async () => { await Promise.resolve(); });
    await waitFor(() => {
      expect(screen.getAllByText(/Access denied/).length).toBeGreaterThan(0);
    });
    expect(screen.queryByText("Loaded reconstructed executions: 1")).toBeNull();
    expect(screen.queryByText("Loaded executions: 1")).toBeNull();
  });
});

describe("UT-CONSOLE-381-202: history detail screen wiring", () => {
  it("renders the reconstructed record with its own heading, back link, qualified cross-link and reconstruction-time provenance", async () => {
    render(<ExecutionHistoryDetailPage route={historyDetailRoute} navigate={vi.fn()} readHistory={makeHistoryService()} />);
    expect(await screen.findByText("Reconstructed execution")).toBeVisible();
    expect(screen.getByText("Back to reconstructed history")).toBeVisible();
    expect(screen.getByText("Execution ID: we-abc-123")).toBeVisible();
    const liveLink = screen.getByText(/Name lookup in the live executions for we-abc-123/);
    expect(liveLink.getAttribute("href")).toBe("/executions/we-abc-123");
    expect(screen.getByText(/Reconstructed at 2026-12-14T12:00:00Z \(time of reconstruction, not observation\)/)).toBeVisible();
    expect(screen.getByText("Reconstructed verification dimensions (not the live verification read)")).toBeVisible();
    // The envelope marker renders verbatim; with no attached score the
    // absence note names the per-case marker (#2842 wire).
    expect(screen.getByText(/effectiveness: DS reconstruction row carries no row-qualified effectiveness score/)).toBeVisible();
    expect(screen.getByText(/Effectiveness: not attached on this reconstruction — the absence is carried as the per-case missing_fields marker/)).toBeVisible();
  });

  it("renders an ATTACHED row-qualified effectiveness score (#2842 wire) and never a total", async () => {
    const withScore = readyHistoryDetail({
      record: {
        ...makeHistoryRow("we-abc-123"),
        verification: {
          lifecycle: { phase: "Completed", assessmentReason: "Full" },
          application: { overallPhase: "Completed", outcome: "Remediated" },
          assessment: { assessmentReason: "Full", components: { health: { assessed: true, score: 1 } } },
          effectiveness: { score: 0.85, assessmentStatus: "scored", computedAt: observedAt },
          signal: { name: "alert-1", alertResolved: true, activeCount: 0 },
          recovery: { assessed: true, score: 1 },
        },
      },
      // A DS row WITH a score carries no effectiveness absence marker.
      missingFields: [],
    });
    render(<ExecutionHistoryDetailPage route={historyDetailRoute} navigate={vi.fn()} readHistory={makeHistoryService({ readHistoryExecution: vi.fn().mockResolvedValue(withScore) })} />);
    expect(await screen.findByText("Reconstructed execution")).toBeVisible();
    expect(screen.getByText(/Effectiveness \(row-qualified score riding the DS reconstruction row\): 0.85/)).toBeVisible();
    expect(screen.getByText("Assessment status: scored")).toBeVisible();
    expect(screen.getByText(`Computed: ${observedAt}`)).toBeVisible();
    // The attached score never degrades into an absence note or a total.
    expect(screen.queryByText(/not attached on this reconstruction/)).toBeNull();
    expect(screen.getByText(/never aggregated into a total/)).toBeVisible();
  });

  it("forwards the qualified row address to the read exactly as parsed", async () => {
    const readHistoryExecution = vi.fn().mockResolvedValue(readyHistoryDetail());
    render(<ExecutionHistoryDetailPage route={historyDetailRoute} navigate={vi.fn()} readHistory={makeHistoryService({ readHistoryExecution })} />);
    await screen.findByText("Reconstructed execution");
    expect(readHistoryExecution).toHaveBeenCalledWith("we-abc-123", { correlationId: "rr-1", clusterId: "cluster-a", namespace: "kubernaut-system" });
  });

  it("a missing reconstruction renders the honest withheld line beside the panel", async () => {
    render(<ExecutionHistoryDetailPage route={historyDetailRoute} navigate={vi.fn()} readHistory={makeHistoryService({ readHistoryExecution: vi.fn().mockResolvedValue({ status: "missing", message: "not found" }) })} />);
    expect(await screen.findByText(/No reconstructed record resolves for this execution reference/)).toBeVisible();
  });

  it("without a history reader the honest not-live-ready screen renders", () => {
    render(<ExecutionHistoryDetailPage route={historyDetailRoute} navigate={vi.fn()} />);
    expect(document.querySelector('[data-not-live="true"]')).not.toBeNull();
  });
});

describe("UT-CONSOLE-381-203: absent-dimension rendering and honest-state arms", () => {
  it("renders the window line's not-echoed bounds arms", async () => {
    render(<ExecutionsPage route={listRoute} navigate={vi.fn()} readExecutions={makeLiveService()} readHistory={makeHistoryService({ readHistory: vi.fn().mockResolvedValue(readyHistoryList({ window: { tier1Window: "24h", tier2Window: "2160h", effectiveWindow: "2160h", applied: true, eventsTruncated: false, identityLoss: false } })) })} />);
    expect(await screen.findByText(/applied \(bounds not echoed by the server\)/)).toBeVisible();
  });

  it("renders the window line's lower-bound-only arm", async () => {
    render(<ExecutionsPage route={listRoute} navigate={vi.fn()} readExecutions={makeLiveService()} readHistory={makeHistoryService({ readHistory: vi.fn().mockResolvedValue(readyHistoryList({ window: { tier1Window: "24h", tier2Window: "2160h", effectiveWindow: "2160h", applied: true, eventsTruncated: false, identityLoss: false, until: observedAt } })) })} />);
    expect(await screen.findByText(/lower bound not echoed by the server/)).toBeVisible();
  });

  it("names absent row dimensions instead of blanks (namespace, workflow, target, phase, correlation)", async () => {
    render(<ExecutionsPage route={listRoute} navigate={vi.fn()} readExecutions={makeLiveService()} readHistory={makeHistoryService({ readHistory: vi.fn().mockResolvedValue(readyHistoryList({ rows: [{ id: "we-bare-1", completeness: "complete" as const }] })) })} />);
    await screen.findByText("Loaded reconstructed executions: 1");
    expect(screen.getByText("namespace not recorded")).toBeVisible();
    expect(screen.getAllByText("Not recorded").length).toBeGreaterThan(0);
    expect(screen.getByText("Not reconstructed")).toBeVisible();
  });

  it("renders the confirmed-empty correlation-mode wording when no window was applied", async () => {
    render(<ExecutionsPage route={{ screenId: "workflows.executions", params: {}, query: { historyCorrelationId: "rr-none-99" } }} navigate={vi.fn()} readExecutions={makeLiveService()} readHistory={makeHistoryService({ readHistory: vi.fn().mockResolvedValue(readyHistoryList({ status: "empty", rows: [], hasMore: false, window: { tier1Window: "24h", tier2Window: "2160h", effectiveWindow: "2160h", applied: false, eventsTruncated: false, identityLoss: false } })) })} />);
    expect(await screen.findByText(/No reconstructed executions exist for this correlation id/)).toBeVisible();
  });

  it("a forbidden continuation clears the loaded rows (AC-6) and a failed continuation keeps them with its message", async () => {
    const readHistory = vi.fn()
      .mockResolvedValueOnce(readyHistoryList({ hasMore: true, nextCursor: "tok-1" }))
      .mockResolvedValue({ status: "forbidden", message: "revoked mid-session" });
    const first = render(<ExecutionsPage route={listRoute} navigate={vi.fn()} readExecutions={makeLiveService()} readHistory={makeHistoryService({ readHistory })} />);
    fireEvent.click(await screen.findByText("Load more reconstructed executions"));
    await screen.findByText("Reconstructed history read: Access denied");
    expect(screen.queryByText("Loaded reconstructed executions: 1")).toBeNull();
    first.unmount();
    // A failed continuation keeps rows and names the failure.
    const second = vi.fn()
      .mockResolvedValueOnce(readyHistoryList({ hasMore: true, nextCursor: "tok-1" }))
      .mockResolvedValueOnce({ status: "unavailable", message: "continuation failed" })
      .mockResolvedValue({ status: "unavailable", message: "continuation failed" });
    render(<ExecutionsPage route={listRoute} navigate={vi.fn()} readExecutions={makeLiveService()} readHistory={makeHistoryService({ readHistory: second })} />);
    fireEvent.click(await screen.findByText("Load more reconstructed executions"));
    expect(await screen.findByText("continuation failed")).toBeVisible();
    expect(screen.getByText("Loaded reconstructed executions: 1")).toBeVisible();
  });
});

describe("UT-CONSOLE-381-204: history detail absent-dimension and state arms", () => {
  const bareDetail: ExecutionHistoryDetailRead = {
    status: "ready",
    record: { id: "we-abc-123", completeness: "complete" },
    provenance: { source: "workflow-execution-history", observedAt },
  };

  it("names absent detail dimensions instead of blanks and renders the no-verification note", async () => {
    render(<ExecutionHistoryDetailPage route={{ screenId: "executions.history", params: { executionId: "we-abc-123" }, query: {} }} navigate={vi.fn()} readHistory={makeHistoryService({ readHistoryExecution: vi.fn().mockResolvedValue(bareDetail) })} />);
    expect(await screen.findByText("Reconstructed execution")).toBeVisible();
    expect(screen.getByText("Namespace: Not recorded")).toBeVisible();
    expect(screen.getByText("Target: not reconstructed.")).toBeVisible();
    expect(screen.getByText("Reconstructed phase: Not reconstructed")).toBeVisible();
    expect(screen.getByText(/No reconstructed verification dimensions were carried by this row/)).toBeVisible();
    // Back link without a list scope goes to the plain executions screen.
    expect(screen.getByText("Back to reconstructed history").getAttribute("href")).toBe("/executions");
  });

  it("renders the stale state with its message and the was_execution_failure unknown arm", async () => {
    render(<ExecutionHistoryDetailPage route={{ screenId: "executions.history", params: { executionId: "we-abc-123" }, query: {} }} navigate={vi.fn()} readHistory={makeHistoryService({ readHistoryExecution: vi.fn().mockResolvedValue({ ...readyHistoryDetail({ status: "stale", message: "degraded" }), record: { ...makeHistoryRow("we-abc-123"), failure: { reason: "TaskFailed" } } }) })} />);
    expect(await screen.findByText(/Reconstructed execution read: Stale/)).toBeVisible();
    expect(screen.getByText("degraded")).toBeVisible();
    expect(screen.getByText("Whether the workflow ran before failing was not recorded.")).toBeVisible();
  });

  it("renders the signal-without-alert-pair arm and the empty-components arm", async () => {
    render(<ExecutionHistoryDetailPage route={{ screenId: "executions.history", params: { executionId: "we-abc-123" }, query: {} }} navigate={vi.fn()} readHistory={makeHistoryService({ readHistoryExecution: vi.fn().mockResolvedValue(readyHistoryDetail({ record: {
      ...makeHistoryRow("we-abc-123"),
      verification: { assessment: { components: {} }, signal: { name: "alert-1", alertResolved: false } },
    } })) })} />);
    expect(await screen.findByText(/No alert-assessed pair was recorded for this signal/)).toBeVisible();
    expect(screen.getByText("Recorded signal name: alert-1")).toBeVisible();
    expect(screen.getByText("Alert resolved: no")).toBeVisible();
    expect(screen.getByText("No component pairs were recorded.")).toBeVisible();
  });

  it("a cross-tab signout latches the detail screen denied; a revalidate clears it", async () => {
    render(<ExecutionHistoryDetailPage route={historyDetailRoute} navigate={vi.fn()} readHistory={makeHistoryService()} />);
    await screen.findByText("Reconstructed execution");
    notifyAuthLifecycleChanged("signout-started");
    await act(async () => { await Promise.resolve(); });
    await waitFor(() => {
      expect(screen.getByText(/Reconstructed execution read: Access denied/)).toBeVisible();
    });
    // The reference stays (it is the request, not data); the reconstruction data is withheld.
    expect(screen.queryByText(/Reconstructed at /)).toBeNull();
    notifyAuthLifecycleChanged();
    await act(async () => { await Promise.resolve(); });
    await waitFor(() => {
      expect(screen.getByText("Execution ID: we-abc-123")).toBeVisible();
    });
  });

  it("renders the phase trajectory with timestamps and the hash-evidence line", async () => {
    render(<ExecutionHistoryDetailPage route={historyDetailRoute} navigate={vi.fn()} readHistory={makeHistoryService()} />);
    expect(await screen.findByText(/Phase trajectory \(event order\): Pending; Pending → Completed/)).toBeVisible();
    expect(screen.getByText(/Reconstructed hash evidence: aaa → bbb \(hash match: true\)/)).toBeVisible();
  });
});

describe("UT-CONSOLE-381-205: kitchen-sink dimension coverage (every optional arm rendered at least once)", () => {
  const fullRecord: NonNullable<ExecutionHistoryDetailRead["record"]> = {
    id: "we-abc-123",
    namespace: "kubernaut-system",
    clusterId: "cluster-a",
    correlationId: "rr-1",
    workflow: { workflowId: "wf-hash-1", workflowName: "crashloop-rollback-v1", actionType: "RollbackDeployment", version: "1.0.0" },
    target: { resource: "Deployment/apps/api-server", clusterId: "" },
    phase: "Failed",
    phaseHistory: [{ phase: "Running", previousPhase: "Pending", timestamp: observedAt }],
    createdAt: observedAt,
    startedAt: observedAt,
    completedAt: observedAt,
    duration: "5m0s",
    failure: { reason: "TaskFailed", failedTask: "rollback", failedStep: "step-2", wasExecutionFailure: false },
    error: { code: "contradictory-events", detail: "chain detail X" },
    verification: {
      lifecycle: { phase: "Completed", assessmentReason: "Full", completedAt: observedAt, validityDeadline: observedAt },
      application: { overallPhase: "Completed", outcome: "Remediated" },
      assessment: { assessmentReason: "Full", components: {
        health: { assessed: true, score: 1 },
        alert: { assessed: true, score: 0.8 },
        metrics: { assessed: false },
        hash: { preRemediationSpecHash: "aaa", postRemediationSpecHash: "bbb", hashMatch: false },
      } },
      signal: { assessed: true, score: 1, name: "alert-1", alertResolved: true, activeCount: 2 },
      recovery: { assessed: true, score: 1 },
    },
    missingFields: ["current_spec_hash: requires live assessment"],
    completeness: "partial" as const,
  };

  it("renders a fully populated reconstruction with the partial qualification, every section and the error", async () => {
    render(<ExecutionHistoryDetailPage route={historyDetailRoute} navigate={vi.fn()} readHistory={makeHistoryService({ readHistoryExecution: vi.fn().mockResolvedValue({ status: "partial", message: "degraded", record: fullRecord, missingFields: ["effectiveness: DS reconstruction row carries no row-qualified effectiveness score"], provenance: { source: "workflow-execution-history", observedAt } }) })} />);
    expect(await screen.findByText(/Reconstructed execution read: Partial/)).toBeVisible();
    expect(screen.getByText("degraded")).toBeVisible();
    // The empty-string cluster id reads as the local hub (the contract's meaning).
    expect(screen.getByText("Target: Deployment/apps/api-server · Local hub cluster")).toBeVisible();
    expect(screen.getByText(/Running \(at 2026-12-14T12:00:00Z\)/)).toBeVisible();
    expect(screen.getByText("Pre-execution failure (the workflow did not run).")).toBeVisible();
    expect(screen.getByText(/detail \(verbatim\): chain detail X/)).toBeVisible();
    expect(screen.getByText("Validity deadline: 2026-12-14T12:00:00Z")).toBeVisible();
    expect(screen.getByText(/hash match: false/)).toBeVisible();
    expect(screen.getByText(/Signal \(alert resolution\): 1 \(assessed\)/)).toBeVisible();
    expect(screen.getByText("Recovery (health): 1 (assessed)")).toBeVisible();
    expect(screen.getByText("Missing dimensions (verbatim markers): current_spec_hash: requires live assessment")).toBeVisible();
    expect(screen.getByText(/Envelope missing fields: effectiveness/)).toBeVisible();
  });

  it("renders a bare reconstructed verification with every dimension present but empty (hash markers, no pairs)", async () => {
    const mountBare = (components: Record<string, unknown>) => render(<ExecutionHistoryDetailPage route={historyDetailRoute} navigate={vi.fn()} readHistory={makeHistoryService({ readHistoryExecution: vi.fn().mockResolvedValue(readyHistoryDetail({ record: {
      ...makeHistoryRow("we-abc-123"),
      verification: { lifecycle: {}, application: {}, assessment: { components }, signal: { activeCount: 2 } },
    } })) })} />);
    // Empty hash members render the not-recorded markers (never fabricated).
    const first = mountBare({ hash: {} });
    expect(await screen.findByText(/Reconstructed hash evidence: pre-hash not recorded → post-hash not recorded/)).toBeVisible();
    expect(screen.getByText(/Active count: 2/)).toBeVisible();
    expect(screen.getByText(/No alert-assessed pair was recorded for this signal/)).toBeVisible();
    first.unmount();
    // An assessment with no recorded pairs at all names that honestly.
    mountBare({});
    expect(await screen.findByText("No component pairs were recorded.")).toBeVisible();
  });

  it("renders a fully populated history list row (workflow members, scoped cluster) and the Clear filter arm", async () => {
    const navigate = vi.fn();
    render(<ExecutionsPage route={listRoute} navigate={navigate} readExecutions={makeLiveService()} readHistory={makeHistoryService({ readHistory: vi.fn().mockResolvedValue(readyHistoryList({
      rows: [{ ...fullRecord, completeness: "complete" as const, error: undefined, failure: { reason: "OOMKilled", wasExecutionFailure: true } }],
    })) })} />);
    await screen.findByText("Loaded reconstructed executions: 1");
    expect(screen.getAllByText("wf-hash-1 · RollbackDeployment · v1.0.0").length).toBeGreaterThan(0);
    // Filter typing + submit exercises the apply arm (the Clear arms are
    // probed by their own dedicated clicks in UT-CONSOLE-381-208).
    const input = screen.getAllByLabelText(/Filter by remediation correlation id/)[0];
    fireEvent.change(input, { target: { value: "rr-1" } });
    fireEvent.submit(input.closest("form")!);
    expect(navigate).toHaveBeenCalledWith("/executions?historyCorrelationId=rr-1");
  });

  it("renders the loading state while the history read is pending (no rows, no provenance)", () => {
    render(<ExecutionsPage route={listRoute} navigate={vi.fn()} readExecutions={makeLiveService()} readHistory={makeHistoryService({ readHistory: vi.fn(() => new Promise<ExecutionHistoryListRead>(() => {})) })} />);
    expect(screen.getByText("Reconstructed history read: Loading")).toBeVisible();
    expect(screen.queryByText(/Reconstructed at /)).toBeNull();
    expect(screen.queryByText("Loaded reconstructed executions")).toBeNull();
  });

  it("renders a windowed list without bounds echoed and the more-may-exist note without a continuation token", async () => {
    render(<ExecutionsPage route={listRoute} navigate={vi.fn()} readExecutions={makeLiveService()} readHistory={makeHistoryService({ readHistory: vi.fn().mockResolvedValue(readyHistoryList({ hasMore: true, window: { tier1Window: "24h", tier2Window: "2160h", effectiveWindow: "2160h", applied: true, eventsTruncated: false, identityLoss: false } })) })} />);
    expect(await screen.findByText(/applied \(bounds not echoed by the server\)/)).toBeVisible();
    expect(screen.getByText(/More rows may exist within the served window/)).toBeVisible();
    expect(screen.queryByText("Load more reconstructed executions")).toBeNull();
  });
});

describe("UT-CONSOLE-381-206: CodeRabbit round probes — list screen", () => {
  const bothFiltersRoute: ConsoleRoute = { screenId: "workflows.executions", params: {}, query: { workflowId: "wf-1", historyCorrelationId: "rr-1" } };

  it("renders the live block's own not-live-ready note when ONLY the history reader is supplied (independent gates)", () => {
    render(<ExecutionsPage route={listRoute} navigate={vi.fn()} readHistory={makeHistoryService()} />);
    expect(screen.getByText("Live executions")).toBeVisible();
    expect(screen.getByText(/Live executions: not live-ready in this deployment/)).toBeVisible();
  });

  it("apply and clear in BOTH forms preserve the other dimension's filter key", () => {
    const liveNavigate = vi.fn();
    const { unmount } = render(<ExecutionsPage route={bothFiltersRoute} navigate={liveNavigate} readExecutions={makeLiveService()} readHistory={makeHistoryService()} />);
    const liveInput = screen.getByLabelText(/Filter by exact workflow catalog id/);
    fireEvent.change(liveInput, { target: { value: "wf-2" } });
    fireEvent.submit(liveInput.closest("form")!);
    expect(liveNavigate).toHaveBeenCalledWith("/executions?workflowId=wf-2&historyCorrelationId=rr-1");
    unmount();
    const historyNavigate = vi.fn();
    render(<ExecutionsPage route={bothFiltersRoute} navigate={historyNavigate} readExecutions={makeLiveService()} readHistory={makeHistoryService()} />);
    const historyInput = screen.getAllByLabelText(/Filter by remediation correlation id/)[0];
    fireEvent.change(historyInput, { target: { value: "rr-2" } });
    fireEvent.submit(historyInput.closest("form")!);
    expect(historyNavigate).toHaveBeenCalledWith("/executions?workflowId=wf-1&historyCorrelationId=rr-2");
    // Clear removes only its own key.
    fireEvent.change(historyInput, { target: { value: "" } });
    fireEvent.submit(historyInput.closest("form")!);
    expect(historyNavigate).toHaveBeenLastCalledWith("/executions?workflowId=wf-1");
  });

  it("keeps cross-namespace namesakes on one page (qualified React keys) and across pages (qualified merge)", async () => {
    const namesakeA = makeHistoryRow("we-same-1");
    const namesakeB = { ...makeHistoryRow("we-same-1"), namespace: "other-namespace" };
    render(<ExecutionsPage route={listRoute} navigate={vi.fn()} readExecutions={makeLiveService()} readHistory={makeHistoryService({ readHistory: vi.fn().mockResolvedValue(readyHistoryList({ rows: [namesakeA, namesakeB] })) })} />);
    await screen.findByText("Loaded reconstructed executions: 2");
    expect(screen.getByText("kubernaut-system · cluster-a")).toBeVisible();
    expect(screen.getByText("other-namespace · cluster-a")).toBeVisible();
  });

  it("dedupes a repeat of the same qualified row across pages while keeping a cross-cluster namesake", async () => {
    // First page carries we-abc-123 and we-same-1; the continuation
    // re-serves we-abc-123 (dedup) and adds a cross-cluster namesake of
    // we-same-1 (kept) — 3 loaded rows proves both behaviors.
    const readHistory = vi.fn()
      .mockResolvedValueOnce(readyHistoryList({ rows: [makeHistoryRow("we-abc-123"), makeHistoryRow("we-same-1")], hasMore: true, nextCursor: "tok-1" }))
      .mockResolvedValueOnce(readyHistoryList({ rows: [makeHistoryRow("we-abc-123"), { ...makeHistoryRow("we-same-1"), clusterId: "cluster-b" }] }));
    render(<ExecutionsPage route={listRoute} navigate={vi.fn()} readExecutions={makeLiveService()} readHistory={makeHistoryService({ readHistory })} />);
    fireEvent.click(await screen.findByText("Load more reconstructed executions"));
    expect(await screen.findByText("Loaded reconstructed executions: 3")).toBeVisible();
  });

  it("labels each single-field-missing variant as a name lookup, not an exact-row open", async () => {
    const noCorrelation = { ...makeHistoryRow("we-q-1"), correlationId: undefined };
    const noCluster = { ...makeHistoryRow("we-q-2"), clusterId: undefined };
    const noNamespace = { ...makeHistoryRow("we-q-3"), namespace: undefined };
    render(<ExecutionsPage route={listRoute} navigate={vi.fn()} readExecutions={makeLiveService()} readHistory={makeHistoryService({ readHistory: vi.fn().mockResolvedValue(readyHistoryList({ rows: [noCorrelation, noCluster, noNamespace, makeHistoryRow("we-full-1")] })) })} />);
    await screen.findByText("Loaded reconstructed executions: 4");
    expect(screen.getByText("Open reconstruction we-full-1")).toBeVisible();
    for (const id of ["we-q-1", "we-q-2", "we-q-3"]) {
      expect(screen.getByText(new RegExp(`Name lookup for reconstruction ${id} \\(unqualified address`))).toBeVisible();
    }
  });

  it("retains the retrieval-cap and identity-loss warnings across a clean continuation, and resets them on a fresh scope", async () => {
    // Page 2 echoes a DIFFERENT (clean) window: the loaded set must keep
    // both the page-1 warning flags AND the page-1 (opening) window echo.
    const readHistory = vi.fn()
      .mockResolvedValueOnce(readyHistoryList({ hasMore: true, nextCursor: "tok-1", window: { tier1Window: "24h", tier2Window: "2160h", effectiveWindow: "2160h", applied: true, eventsTruncated: true, identityLoss: true, since: "2026-11-15T12:00:00Z", until: observedAt } }))
      .mockResolvedValueOnce(readyHistoryList({ rows: [makeHistoryRow("we-next-1")], window: { tier1Window: "12h", tier2Window: "720h", effectiveWindow: "720h", applied: true, eventsTruncated: false, identityLoss: false, since: "2026-11-25T12:00:00Z", until: observedAt } }));
    const view = render(<ExecutionsPage route={listRoute} navigate={vi.fn()} readExecutions={makeLiveService()} readHistory={makeHistoryService({ readHistory })} />);
    await screen.findByText("Warning: retrieval cap reached.");
    fireEvent.click(await screen.findByText("Load more reconstructed executions"));
    await screen.findByText("Open reconstruction we-next-1");
    // The opening page's window stays the echo for the whole loaded set —
    // page 2's different bounds do not replace it.
    expect(screen.getByText(/Effective window: tier1 24h · tier2 2160h · effective 2160h · applied since 2026-11-15T12:00:00Z/)).toBeVisible();
    expect(screen.queryByText(/tier1 12h/)).toBeNull();
    expect(screen.getByText("Warning: retrieval cap reached.")).toBeVisible();
    expect(screen.getByText("Warning: identity evidence loss.")).toBeVisible();
    // A fresh scope (new request identity) resets the accumulated flags.
    const fresh = vi.fn().mockResolvedValue(readyHistoryList());
    view.rerender(<ExecutionsPage route={{ screenId: "workflows.executions", params: {}, query: { historyCorrelationId: "rr-9" } }} navigate={vi.fn()} readExecutions={makeLiveService()} readHistory={makeHistoryService({ readHistory: fresh })} />);
    await screen.findByText("Loaded reconstructed executions: 1");
    expect(screen.queryByText("Warning: retrieval cap reached.")).toBeNull();
    expect(screen.queryByText("Warning: identity evidence loss.")).toBeNull();
  });
});

describe("UT-CONSOLE-381-207: CodeRabbit round probes — detail screen", () => {
  it("the back link and the history row link carry BOTH list filters, kept separate from the address fields", async () => {
    const route: ConsoleRoute = { screenId: "executions.history", params: { executionId: "we-abc-123" }, query: { correlationId: "rr-1", clusterId: "cluster-a", namespace: "kubernaut-system", workflowId: "wf-1", historyCorrelationId: "rr-1" } };
    render(<ExecutionHistoryDetailPage route={route} navigate={vi.fn()} readHistory={makeHistoryService()} />);
    expect(await screen.findByText("Reconstructed execution")).toBeVisible();
    expect(screen.getByText("Back to reconstructed history").getAttribute("href")).toBe("/executions?workflowId=wf-1&historyCorrelationId=rr-1");
  });

  it("the live verification return link carries both list filters", () => {
    // The VerificationPage return link is driven by its route query.
    const route: ConsoleRoute = { screenId: "outcomes.verification", params: { executionId: "we-abc-123" }, query: { workflowId: "wf-1", historyCorrelationId: "rr-1" } };
    render(<VerificationPage route={route} navigate={vi.fn()} readExecutions={makeLiveService()} />);
    expect(screen.getByText("Back to execution").getAttribute("href")).toBe("/executions/we-abc-123?workflowId=wf-1&historyCorrelationId=rr-1");
  });

  it("renders signal without recovery and recovery without signal (independent gating)", async () => {
    const signalOnly = render(<ExecutionHistoryDetailPage route={historyDetailRoute} navigate={vi.fn()} readHistory={makeHistoryService({ readHistoryExecution: vi.fn().mockResolvedValue(readyHistoryDetail({ record: { ...makeHistoryRow("we-abc-123"), verification: { signal: { name: "alert-1", alertResolved: true, activeCount: 3 } } } })) })} />);
    expect(await signalOnly.findByText("Recorded signal name: alert-1")).toBeVisible();
    expect(signalOnly.getByText("Alert resolved: yes")).toBeVisible();
    expect(signalOnly.getByText("Active count: 3")).toBeVisible();
    expect(signalOnly.getByText(/Recovery \(health\): not reconstructed/)).toBeVisible();
    expect(signalOnly.queryByText(/Signal and recovery: not reconstructed/)).toBeNull();
    signalOnly.unmount();
    const recoveryOnly = render(<ExecutionHistoryDetailPage route={historyDetailRoute} navigate={vi.fn()} readHistory={makeHistoryService({ readHistoryExecution: vi.fn().mockResolvedValue(readyHistoryDetail({ record: { ...makeHistoryRow("we-abc-123"), verification: { recovery: { assessed: true, score: 0.5 } } } })) })} />);
    expect(await recoveryOnly.findByText("Recovery (health): 0.5 (assessed)")).toBeVisible();
    expect(recoveryOnly.getByText(/Signal \(alert resolution\): not reconstructed/)).toBeVisible();
    expect(recoveryOnly.queryByText(/Signal and recovery: not reconstructed/)).toBeNull();
  });

  it("shows recorded signal evidence alongside the assessed pair, preserving false and 0", async () => {
    render(<ExecutionHistoryDetailPage route={historyDetailRoute} navigate={vi.fn()} readHistory={makeHistoryService({ readHistoryExecution: vi.fn().mockResolvedValue(readyHistoryDetail({ record: { ...makeHistoryRow("we-abc-123"), verification: { signal: { assessed: true, score: 1, name: "alert-1", alertResolved: false, activeCount: 0 } } } })) })} />);
    expect(await screen.findByText(/Signal \(alert resolution\): 1 \(assessed\)/)).toBeVisible();
    expect(screen.getByText("Recorded signal name: alert-1")).toBeVisible();
    expect(screen.getByText("Alert resolved: no")).toBeVisible();
    expect(screen.getByText("Active count: 0")).toBeVisible();
  });

  it("the live-dimension cross-link is labeled a name-only lookup", async () => {
    render(<ExecutionHistoryDetailPage route={historyDetailRoute} navigate={vi.fn()} readHistory={makeHistoryService()} />);
    expect(await screen.findByText(/Name lookup in the live executions for we-abc-123/)).toBeVisible();
    expect(screen.getByText(/keyed by execution name only and cannot be bound to this reconstruction/)).toBeVisible();
  });
});

describe("UT-CONSOLE-381-208: round-2 probe gaps (filter arms, link scopes, signal pair)", () => {
  const bothFiltersRoute: ConsoleRoute = { screenId: "workflows.executions", params: {}, query: { workflowId: "wf-1", historyCorrelationId: "rr-1" } };

  it("the LIVE Clear button preserves the history dimension's filter key (both filters initially set)", async () => {
    const navigate = vi.fn();
    render(<ExecutionsPage route={bothFiltersRoute} navigate={navigate} readExecutions={makeLiveService()} readHistory={makeHistoryService()} />);
    await screen.findByText("Loaded executions: 1");
    fireEvent.click(screen.getAllByRole("button", { name: "Clear filter" })[0]);
    expect(navigate).toHaveBeenCalledWith("/executions?historyCorrelationId=rr-1");
  });

  it("the HISTORY Clear button preserves the live dimension's filter key (both filters initially set)", async () => {
    const navigate = vi.fn();
    const { unmount } = render(<ExecutionsPage route={bothFiltersRoute} navigate={navigate} readExecutions={makeLiveService()} readHistory={makeHistoryService()} />);
    await screen.findByText("Loaded reconstructed executions: 1");
    fireEvent.click(screen.getAllByRole("button", { name: "Clear filter" })[1]);
    expect(navigate).toHaveBeenCalledWith("/executions?workflowId=wf-1");
    unmount();
  });

  it("the history row link carries its address params AND both list filters (kept separate keys)", async () => {
    render(<ExecutionsPage route={bothFiltersRoute} navigate={vi.fn()} readExecutions={makeLiveService()} readHistory={makeHistoryService()} />);
    const link = await screen.findByText("Open reconstruction we-hist-1");
    expect(link.getAttribute("href")).toBe("/executions/we-hist-1/history?correlationId=rr-1&clusterId=cluster-a&namespace=kubernaut-system&historyCorrelationId=rr-1&workflowId=wf-1");
  });

  it("the live drill-in link carries both list filters", async () => {
    const navigate = vi.fn();
    render(<ExecutionsPage route={bothFiltersRoute} navigate={navigate} readExecutions={makeLiveService()} readHistory={makeHistoryService()} />);
    await screen.findByText("Loaded executions: 1");
    fireEvent.click(screen.getByRole("button", { name: "Name lookup for live execution we-live-1 (may not open the selected instance)" }));
    expect(navigate).toHaveBeenCalledWith("/executions/we-live-1?workflowId=wf-1&historyCorrelationId=rr-1");
  });

  it("the history detail's live-lookup bridge and back link both restore the full list scope", async () => {
    const route: ConsoleRoute = { screenId: "executions.history", params: { executionId: "we-abc-123" }, query: { workflowId: "wf-1", historyCorrelationId: "rr-1" } };
    render(<ExecutionHistoryDetailPage route={route} navigate={vi.fn()} readHistory={makeHistoryService()} />);
    expect(await screen.findByText(/Name lookup in the live executions for we-abc-123/)).toBeVisible();
    expect(screen.getByText("Name lookup in the live executions for we-abc-123").getAttribute("href")).toBe("/executions/we-abc-123?workflowId=wf-1&historyCorrelationId=rr-1");
    expect(screen.getByText("Back to reconstructed history").getAttribute("href")).toBe("/executions?workflowId=wf-1&historyCorrelationId=rr-1");
  });

  it("renders an assessed-false signal pair honestly (no fabricated score)", async () => {
    render(<ExecutionHistoryDetailPage route={historyDetailRoute} navigate={vi.fn()} readHistory={makeHistoryService({ readHistoryExecution: vi.fn().mockResolvedValue(readyHistoryDetail({ record: { ...makeHistoryRow("we-abc-123"), verification: { signal: { assessed: false } } } })) })} />);
    // The exact not-assessed pair line — never a fabricated score.
    expect(await screen.findByText("Signal (alert resolution): Not assessed")).toBeVisible();
    expect(screen.queryByText(/Signal \(alert resolution\): [0-9]/)).toBeNull();
  });
});

describe("UT-CONSOLE-381-209: CodeRabbit round-2 probes (page)", () => {
  const bothFiltersRoute: ConsoleRoute = { screenId: "workflows.executions", params: {}, query: { workflowId: "wf-1", historyCorrelationId: "rr-1" } };

  it("labels live row actions as name lookups with the mandated caveat, and keeps the href name-only", async () => {
    const navigate = vi.fn();
    render(<ExecutionsPage route={bothFiltersRoute} navigate={navigate} readExecutions={makeLiveService()} readHistory={makeHistoryService()} />);
    await screen.findByText("Loaded executions: 1");
    fireEvent.click(screen.getByRole("button", { name: /Name lookup for live execution we-live-1/ }));
    // The live endpoint is name-keyed only: the URL carries the name and
    // the list filters, never scope params it does not support.
    expect(navigate).toHaveBeenCalledWith("/executions/we-live-1?workflowId=wf-1&historyCorrelationId=rr-1");
    expect(navigate.mock.calls[0][0]).not.toMatch(/namespace=|clusterId=|correlationId=/);
  });

  it("renders an invalid qualified address (non-label namespace) as a reason note with NO link — a refused read is not a lookup", async () => {
    render(<ExecutionsPage route={listRoute} navigate={vi.fn()} readExecutions={makeLiveService()} readHistory={makeHistoryService({ readHistory: vi.fn().mockResolvedValue(readyHistoryList({ rows: [{ ...makeHistoryRow("we-bad-ns"), namespace: "ns.example" }] })) })} />);
    expect(await screen.findByText(/Reconstruction we-bad-ns cannot be opened: the row's recorded address contains an invalid namespace/)).toBeVisible();
    expect(screen.getByText(/invalid value is preserved rather than dropped/)).toBeVisible();
    // No link at all for this row: the detail API rejects the invalid
    // address with a deterministic 400, so it is never offered as a
    // lookup — and the invalid field is never dropped/broadened into a
    // valid request.
    expect(screen.queryByRole("link", { name: /we-bad-ns/ })).toBeNull();
  });

  it("keeps a VALID qualified address exact (constraint validation does not over-reject)", async () => {
    render(<ExecutionsPage route={listRoute} navigate={vi.fn()} readExecutions={makeLiveService()} readHistory={makeHistoryService()} />);
    expect(await screen.findByText("Open reconstruction we-hist-1")).toBeVisible();
  });

  it("scrolls the CHANGED section into view after each of the four filter navigations", async () => {
    // Record WHICH element scrolled (this.id), and restore the setup
    // stub afterwards rather than deleting it (later tests rely on it).
    const prior = Element.prototype.scrollIntoView;
    const scrolledIds: string[] = [];
    Element.prototype.scrollIntoView = function (this: Element) {
      scrolledIds.push(this.id);
    };
    try {
      const view = render(<ExecutionsPage route={bothFiltersRoute} navigate={vi.fn()} readExecutions={makeLiveService()} readHistory={makeHistoryService()} />);
      // Live Apply + Clear (the live Clear button unmounts once its own
      // filter is cleared — re-query at each step).
      const liveInput = screen.getByLabelText(/Filter by exact workflow catalog id/);
      fireEvent.change(liveInput, { target: { value: "wf-2" } });
      fireEvent.submit(liveInput.closest("form")!);
      expect(scrolledIds).toEqual(["kn-live-executions-h"]);
      fireEvent.click(screen.getAllByRole("button", { name: "Clear filter" })[0]);
      expect(scrolledIds).toEqual(["kn-live-executions-h", "kn-live-executions-h"]);
      // History Apply + Clear (the history section's own handlers).
      const historyInput = screen.getAllByLabelText(/Filter by remediation correlation id/)[0];
      fireEvent.change(historyInput, { target: { value: "rr-2" } });
      fireEvent.submit(historyInput.closest("form")!);
      expect(scrolledIds).toEqual(["kn-live-executions-h", "kn-live-executions-h", "kn-history-h"]);
      fireEvent.click(screen.getAllByRole("button", { name: "Clear filter" })[0]);
      expect(scrolledIds).toEqual(["kn-live-executions-h", "kn-live-executions-h", "kn-history-h", "kn-history-h"]);
      view.unmount();
    } finally {
      Element.prototype.scrollIntoView = prior;
    }
  });

  it("labels the list provenance as the opening page of the loaded set", async () => {
    render(<ExecutionsPage route={listRoute} navigate={vi.fn()} readExecutions={makeLiveService()} readHistory={makeHistoryService()} />);
    expect(await screen.findByText(/Reconstructed at 2026-12-14T12:00:00Z — the opening page of the loaded set \(time of reconstruction, not observation\)/)).toBeVisible();
  });
});

describe("UT-CONSOLE-381-210: round-4 final probes (live namesakes, address reasons, local hub)", () => {
  it("renders BOTH live namesake rows (same id, different namespaces) with the name-lookup label", async () => {
    const namesake = (namespace: string) => ({
      id: "we-same-1",
      namespace,
      workflow: { workflowId: "wf-1", workflowName: "w", actionType: "a", version: "1" },
      target: { resource: "Deployment/apps/api", clusterId: "" },
      phase: "Completed",
      correlationId: "rr-1",
    });
    render(<ExecutionsPage route={listRoute} navigate={vi.fn()} readExecutions={{
      readList: vi.fn().mockResolvedValue({ status: "ready" as const, rows: [namesake("ns-a"), namesake("ns-b")], provenance: { source: "workflow-execution", observedAt }, limit: 100, hasMore: false }),
      readExecution: vi.fn(),
      readVerification: vi.fn(),
    }} readHistory={makeHistoryService()} />);
    await screen.findByText("Loaded executions: 2");
    expect(screen.getAllByRole("button", { name: /Name lookup for live execution we-same-1/ })).toHaveLength(2);
    expect(screen.getByText("ns-a")).toBeVisible();
    expect(screen.getByText("ns-b")).toBeVisible();
  });

  it("renders NO detail link for a local-hub row (the hub qualifier cannot be addressed; a link would broaden the scan)", async () => {
    // A row whose RECORDED cluster id is "" (the local hub): a real
    // qualifier the detail API cannot address (clusterId minLength 1) and
    // the route formatter cannot express — so the link is DISABLED and
    // only the explanation renders (the bot's "disable" branch).
    // A row whose RECORDED cluster id is "" (the local hub): a real
    // qualifier the detail API cannot address (clusterId minLength 1) and
    // the route formatter cannot express — so the link is DISABLED and
    // only the explanation renders (the bot's "disable" branch). The
    // target's cluster id is the SAME recorded hub (both wire fields agree).
    const row = { ...makeHistoryRow("we-hub-1"), clusterId: "", target: { resource: "Deployment/apps/api-server", clusterId: "" } };
    render(<ExecutionsPage route={listRoute} navigate={vi.fn()} readExecutions={makeLiveService()} readHistory={makeHistoryService({ readHistory: vi.fn().mockResolvedValue(readyHistoryList({ rows: [row] })) })} />);
    expect(await screen.findByText(/Reconstruction we-hub-1 cannot be opened exactly: the recorded local-hub cluster id cannot be addressed by the detail read/)).toBeVisible();
    expect(screen.getByText(/No lookup is offered — a link would broaden the scan to every cluster/)).toBeVisible();
    // No link at all for this row — neither exact nor name-lookup.
    expect(screen.queryByRole("link", { name: /reconstruction we-hub-1/ })).toBeNull();
  });

  it("renders an over-long cluster id as a reason note with NO link (defense for direct-mount hosts; adapter rows are bounded)", async () => {
    const row = { ...makeHistoryRow("we-long-1"), clusterId: "c".repeat(254) };
    render(<ExecutionsPage route={listRoute} navigate={vi.fn()} readExecutions={makeLiveService()} readHistory={makeHistoryService({ readHistory: vi.fn().mockResolvedValue(readyHistoryList({ rows: [row] })) })} />);
    expect(await screen.findByText(/Reconstruction we-long-1 cannot be opened: the row's recorded address contains an invalid cluster id/)).toBeVisible();
    expect(screen.queryByRole("link", { name: /we-long-1/ })).toBeNull();
  });

  it("a SUPPLIED-EMPTY namespace is an invalid qualifier: reason note, NO link (never silently dropped into a name lookup)", async () => {
    const row = { ...makeHistoryRow("we-empty-ns"), namespace: "" };
    render(<ExecutionsPage route={listRoute} navigate={vi.fn()} readExecutions={makeLiveService()} readHistory={makeHistoryService({ readHistory: vi.fn().mockResolvedValue(readyHistoryList({ rows: [row] })) })} />);
    expect(await screen.findByText(/Reconstruction we-empty-ns cannot be opened: the row's recorded address contains an invalid namespace/)).toBeVisible();
    expect(screen.queryByRole("link", { name: /we-empty-ns/ })).toBeNull();
    // Never presented as the unqualified name lookup either.
    expect(screen.queryByText(/unqualified address/)).toBeNull();
  });

  it("a SUPPLIED-EMPTY correlation id is an invalid qualifier: reason note, NO link", async () => {
    const row = { ...makeHistoryRow("we-empty-rr"), correlationId: "" };
    render(<ExecutionsPage route={listRoute} navigate={vi.fn()} readExecutions={makeLiveService()} readHistory={makeHistoryService({ readHistory: vi.fn().mockResolvedValue(readyHistoryList({ rows: [row] })) })} />);
    expect(await screen.findByText(/Reconstruction we-empty-rr cannot be opened: the row's recorded address contains an invalid correlation id/)).toBeVisible();
    expect(screen.queryByRole("link", { name: /we-empty-rr/ })).toBeNull();
  });

  it("a local-hub row that ALSO carries an invalid namespace renders BOTH notes (no masking)", async () => {
    const row = { ...makeHistoryRow("we-hub-bad"), clusterId: "", target: { resource: "Deployment/apps/api-server", clusterId: "" }, namespace: "ns.example" };
    render(<ExecutionsPage route={listRoute} navigate={vi.fn()} readExecutions={makeLiveService()} readHistory={makeHistoryService({ readHistory: vi.fn().mockResolvedValue(readyHistoryList({ rows: [row] })) })} />);
    expect(await screen.findByText(/Reconstruction we-hub-bad cannot be opened exactly: the recorded local-hub cluster id cannot be addressed by the detail read/)).toBeVisible();
    expect(screen.getByText(/The row's recorded address also contains an invalid namespace/)).toBeVisible();
    expect(screen.queryByRole("link", { name: /we-hub-bad/ })).toBeNull();
  });
});

describe("UT-CONSOLE-381-211: round-6 probes (collision-free keys, reader replacement)", () => {
  it("distinct rows whose qualifier pairs collide under delimiter joining both render (qualified tuple keys)", async () => {
    const rowA = { ...makeHistoryRow("we-coll-1"), clusterId: "fleet|a", namespace: "ns" };
    const rowB = { ...makeHistoryRow("we-coll-1"), clusterId: "fleet", namespace: "a|ns" };
    render(<ExecutionsPage route={listRoute} navigate={vi.fn()} readExecutions={makeLiveService()} readHistory={makeHistoryService({ readHistory: vi.fn().mockResolvedValue(readyHistoryList({ rows: [rowA, rowB] })) })} />);
    expect(await screen.findByText("Loaded reconstructed executions: 2")).toBeVisible();
    expect(screen.getByText("ns · fleet|a")).toBeVisible();
    expect(screen.getByText("a|ns · fleet")).toBeVisible();
  });

  it("a continuation row whose qualifier pair collides under delimiter joining is KEPT by the qualified merge (not deduped)", async () => {
    const rowA = { ...makeHistoryRow("we-coll-2"), clusterId: "fleet|a", namespace: "ns" };
    const rowB = { ...makeHistoryRow("we-coll-2"), clusterId: "fleet", namespace: "a|ns" };
    const readHistory = vi.fn()
      .mockResolvedValueOnce(readyHistoryList({ rows: [rowA], hasMore: true, nextCursor: "tok-1" }))
      .mockResolvedValueOnce(readyHistoryList({ rows: [rowB] }));
    render(<ExecutionsPage route={listRoute} navigate={vi.fn()} readExecutions={makeLiveService()} readHistory={makeHistoryService({ readHistory })} />);
    fireEvent.click(await screen.findByText("Load more reconstructed executions"));
    expect(await screen.findByText("Loaded reconstructed executions: 2")).toBeVisible();
  });

  it("an absent clusterId and a recorded local-hub clusterId never collide in the qualified tuple (null vs \"\")", async () => {
    const hubRow = { ...makeHistoryRow("we-hub-x"), clusterId: "", target: { resource: "Deployment/apps/api-server", clusterId: "" } };
    const absentRow = { ...makeHistoryRow("we-hub-x"), clusterId: undefined, target: { resource: "Deployment/apps/other", clusterId: undefined } };
    const readHistory = vi.fn()
      .mockResolvedValueOnce(readyHistoryList({ rows: [hubRow], hasMore: true, nextCursor: "tok-1" }))
      // The exact hub tuple re-serves (deduped) while the absent-cluster
      // namesake of the SAME id/correlation/namespace is KEPT — 2 rows.
      .mockResolvedValueOnce(readyHistoryList({ rows: [hubRow, absentRow] }));
    render(<ExecutionsPage route={listRoute} navigate={vi.fn()} readExecutions={makeLiveService()} readHistory={makeHistoryService({ readHistory })} />);
    fireEvent.click(await screen.findByText("Load more reconstructed executions"));
    expect(await screen.findByText("Loaded reconstructed executions: 2")).toBeVisible();
    expect(screen.getByText(/local hub cluster/)).toBeVisible();
    expect(screen.getByText("Deployment/apps/other")).toBeVisible();
  });

  it("a replaced readHistory service does not retain the previous reader's ready record while the new read is pending", async () => {
    const view = render(<ExecutionHistoryDetailPage route={historyDetailRoute} navigate={vi.fn()} readHistory={makeHistoryService()} />);
    expect(await view.findByText("Execution ID: we-abc-123")).toBeVisible();
    expect(view.getByText(/Reconstructed at /)).toBeVisible();
    const pendingReader: ExecutionHistoryReadService = { readHistory: vi.fn(), readHistoryExecution: vi.fn(() => new Promise<ExecutionHistoryDetailRead>(() => {})) };
    view.rerender(<ExecutionHistoryDetailPage route={historyDetailRoute} navigate={vi.fn()} readHistory={pendingReader} />);
    // The prior reader's record is GONE while the replacement read is in
    // flight — the loading state renders, not the stale record.
    await view.findByText("Reconstructed execution read: Loading");
    expect(view.queryByText(/Reconstructed at /)).toBeNull();
    view.unmount();
  });

  it("a replaced reader returning forbidden never shows the previous reader's record", async () => {
    const view = render(<ExecutionHistoryDetailPage route={historyDetailRoute} navigate={vi.fn()} readHistory={makeHistoryService()} />);
    expect(await view.findByText(/Reconstructed at /)).toBeVisible();
    const deniedReader: ExecutionHistoryReadService = { readHistory: vi.fn(), readHistoryExecution: vi.fn().mockResolvedValue({ status: "forbidden", message: "revoked reader" }) };
    view.rerender(<ExecutionHistoryDetailPage route={historyDetailRoute} navigate={vi.fn()} readHistory={deniedReader} />);
    await view.findByText(/Reconstructed execution read: Access denied/);
    expect(view.queryByText(/Reconstructed at /)).toBeNull();
    expect(view.getByText("revoked reader")).toBeVisible();
    view.unmount();
  });

  it("a same-reader retry retains the prior read state while the retry is in flight (retention is bound to the reader, not dropped)", async () => {
    const readHistoryExecution = vi.fn()
      .mockResolvedValueOnce({ status: "unavailable", message: "transient outage" })
      .mockImplementationOnce(() => new Promise<ExecutionHistoryDetailRead>(() => {}));
    const view = render(<ExecutionHistoryDetailPage route={historyDetailRoute} navigate={vi.fn()} readHistory={{ readHistory: vi.fn(), readHistoryExecution } as ExecutionHistoryReadService} />);
    await view.findByText("transient outage");
    fireEvent.click(view.getByRole("button", { name: "Retry Reconstructed execution read" }));
    // The same reader is retrying: the unavailable state stays visible
    // (retention), it does not flip to a bare loading panel.
    expect(view.getByText("transient outage")).toBeVisible();
    expect(view.queryByText("Reconstructed execution read: Loading")).toBeNull();
    view.unmount();
  });
});
