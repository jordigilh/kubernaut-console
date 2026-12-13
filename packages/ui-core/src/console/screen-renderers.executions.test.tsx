// Registry-level tests for the #319 executions production renderers: the
// append-only renderer registry wires the live reads through the host
// context and yields no renderer when the read service is absent, so the
// honest NotLiveReadyScreen fallback mounts and nothing issues a read.

import { render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { consoleScreenRenderers } from "./screen-renderers";
import type { ExecutionsReadService } from "./executions-page";
import type { ExecutionListRead, ExecutionRead, ExecutionVerificationRead } from "./executions-read";
import type { ConsoleRoute } from "./routes";

const listRoute: ConsoleRoute = { screenId: "workflows.executions", params: {}, query: {} };
const detailRoute: ConsoleRoute = { screenId: "executions.detail", params: { executionId: "we-abc-123" }, query: {} };
const verificationRoute: ConsoleRoute = { screenId: "outcomes.verification", params: { executionId: "we-abc-123" }, query: {} };

const observedAt = "2026-12-11T12:00:00Z";

const readyList: ExecutionListRead = {
  status: "ready",
  rows: [{
    id: "we-abc-123",
    namespace: "kubernaut-system",
    workflow: { workflowId: "wf-hash-1", workflowName: "crashloop-rollback-v1", actionType: "RollbackDeployment", version: "1.0.0" },
    target: { resource: "Deployment/apps/api-server", clusterId: "" },
    phase: "Completed",
  }],
  provenance: { source: "workflow-execution", observedAt },
  limit: 100,
  hasMore: false,
};

const readyRecord: ExecutionRead = {
  status: "ready",
  record: {
    id: "we-abc-123",
    namespace: "kubernaut-system",
    workflow: { workflowId: "wf-hash-1", workflowName: "crashloop-rollback-v1", actionType: "RollbackDeployment", version: "1.0.0" },
    target: { resource: "Deployment/apps/api-server", clusterId: "" },
  },
  provenance: { source: "workflow-execution", observedAt },
};

const readyVerification: ExecutionVerificationRead = {
  status: "missing",
};

// #322: the standalone verification screen renders the execution-keyed
// verification projection; the ready body below is minimal but contract-real.
const readyVerificationRecord: ExecutionVerificationRead = {
  status: "ready",
  verification: {
    executionId: "we-abc-123",
    correlationId: "rr-1",
    lifecycle: { phase: "Completed" },
    application: { outcome: "Remediated" },
    assessment: { components: { health: { assessed: true, score: 1 }, hash: { computed: false }, alert: { assessed: false }, metrics: { assessed: false } } },
    signal: { assessed: false },
    recovery: { assessed: false },
  },
  provenance: { source: "workflow-execution", observedAt },
};

const service: ExecutionsReadService = {
  readList: () => Promise.resolve(readyList),
  readExecution: () => Promise.resolve(readyRecord),
  readVerification: () => Promise.resolve(readyVerification),
};

describe("UT-CONSOLE-319-301: renderer registry wiring", () => {
  it("renders the live execution history through the executions context", async () => {
    const node = consoleScreenRenderers["workflows.executions"]?.(listRoute, { executions: { read: service, onNavigate: vi.fn() } });
    render(<>{node}</>);
    expect(await screen.findByText("Loaded executions: 1")).toBeVisible();
    expect(document.querySelector('[data-live="true"]')).not.toBeNull();
  });

  it("renders the live execution detail through the executions context", async () => {
    const node = consoleScreenRenderers["executions.detail"]?.(detailRoute, { executions: { read: service, onNavigate: vi.fn() } });
    render(<>{node}</>);
    expect(await screen.findByText("Execution ID: we-abc-123")).toBeVisible();
    expect(document.querySelector('[data-live="true"]')).not.toBeNull();
  });

  it("yields no renderer when the read service is absent, so the honest not-live-ready fallback mounts", () => {
    expect(consoleScreenRenderers["workflows.executions"]?.(listRoute, {})).toBeUndefined();
    expect(consoleScreenRenderers["executions.detail"]?.(detailRoute, {})).toBeUndefined();
    expect(consoleScreenRenderers["outcomes.verification"]?.(verificationRoute, {})).toBeUndefined();
  });

  it("renders the live execution-keyed verification screen through the executions context (#322)", async () => {
    const verificationService: ExecutionsReadService = { ...service, readVerification: () => Promise.resolve(readyVerificationRecord) };
    const node = consoleScreenRenderers["outcomes.verification"]?.(verificationRoute, { executions: { read: verificationService, onNavigate: vi.fn() } });
    render(<>{node}</>);
    expect(await screen.findByText("Execution ID: we-abc-123")).toBeVisible();
    expect(screen.getByText(/Source: workflow-execution · Observed: 2026-12-11T12:00:00Z/)).toBeVisible();
    // The projection renders its separately qualified states (the recorded
    // application outcome), never a merged status or a computed total.
    expect(screen.getByText(/Recorded outcome: Remediated/)).toBeVisible();
    expect(document.querySelector('[data-live="true"]')).not.toBeNull();
  });

  it("yields no verification renderer without the executions context, so nothing issues a read (#322)", () => {
    const node = consoleScreenRenderers["outcomes.verification"]?.(verificationRoute, { executions: undefined });
    expect(node).toBeUndefined();
  });

  it("renders through the generic context navigation fallback", async () => {
    const node = consoleScreenRenderers["workflows.executions"]?.(listRoute, { executions: { read: service } });
    render(<>{node}</>);
    expect(await screen.findByText("Loaded executions: 1")).toBeVisible();
  });
});
