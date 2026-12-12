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
  });

  it("keeps host navigation working through the generic context fallback", async () => {
    const node = consoleScreenRenderers["workflows.executions"]?.(listRoute, { executions: { read: service } });
    render(<>{node}</>);
    expect(await screen.findByText("Loaded executions: 1")).toBeVisible();
  });
});
