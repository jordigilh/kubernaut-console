// Business-level wiring tests for the #381 audit-reconstructed
// execution-history dimension on the executions screens (kubernaut#2833 at
// pin 008641737).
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
import { ExecutionsPage, ExecutionHistoryDetailPage } from "./executions-page";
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
  missingFields: ["effectiveness: cluster-unqualified effectiveness seam — see DS follow-up"],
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
    expect(screen.getByText("Open execution we-live-1")).toBeVisible();
    expect(screen.getByText("Open reconstruction we-hist-1")).toBeVisible();
  });

  it("renders the audit-sourced qualifier and the reconstruction-time provenance line — never the panel's Observed label", async () => {
    render(<ExecutionsPage route={listRoute} navigate={vi.fn()} readExecutions={makeLiveService()} readHistory={makeHistoryService()} />);
    expect(await screen.findByText(/Reconstructed from the DataStorage audit trail/)).toBeVisible();
    expect(screen.getByText(/Reconstructed at 2026-12-14T12:00:00Z \(time of reconstruction, not observation\)/)).toBeVisible();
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
    const liveLink = screen.getByText("Open live execution detail for we-abc-123");
    expect(liveLink.getAttribute("href")).toBe("/executions/we-abc-123");
    expect(screen.getByText(/Reconstructed at 2026-12-14T12:00:00Z \(time of reconstruction, not observation\)/)).toBeVisible();
    expect(screen.getByText("Reconstructed verification dimensions (not the live verification read)")).toBeVisible();
    // The envelope marker renders verbatim; effectiveness never appears as data.
    expect(screen.getByText(/effectiveness: cluster-unqualified effectiveness seam/)).toBeVisible();
    expect(screen.getByText(/never attached on a reconstruction/)).toBeVisible();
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
