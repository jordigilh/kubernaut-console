// Registry-level tests for the #171 Investigations production renderers:
// the append-only renderer registry wires the live reads through the host
// context, falls back to the synthetic-labeled preview when the service is
// absent, and never presents the fallback as live.

import { render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { consoleScreenRenderers } from "./screen-renderers";
import type { InvestigationsReadService } from "./investigations-page";
import type { InvestigationCaseRead, InvestigationCaseRecord, InvestigationListRead, InvestigationWorkspaceRead } from "./investigations-read";
import type { ConsoleRoute } from "./routes";

const listRoute: ConsoleRoute = { screenId: "investigations.list", params: {}, query: {} };
const caseRoute: ConsoleRoute = { screenId: "investigations.case", params: { caseId: "rr-1" }, query: {} };

const observedAt = "2026-12-04T12:00:00Z";

const readyList: InvestigationListRead = {
  status: "ready",
  rows: [{ id: "rr-1", name: "rr-1", namespace: "kubernaut-system", phase: "Analyzing", target: "Deployment/api-server", alert: { signalName: "HighErrorRate" } }],
  provenance: { source: "remediation-request", observedAt },
  hasMore: false,
};

const record: InvestigationCaseRecord = {
  id: "rr-1",
  target: { kind: "Deployment", name: "api-server" },
  alert: { signalName: "HighErrorRate" },
  phaseProgress: {},
  conditions: [],
  completionStatus: {},
  notRecorded: [],
};

const readyCase: InvestigationCaseRead = {
  status: "ready",
  record,
  provenance: { source: "remediation-request", observedAt },
};

const verifiedWorkspace: InvestigationWorkspaceRead = {
  status: "ready",
  outcome: "verified",
  method: "owner-reference-gvk-name-uid",
  workspace: { sessionName: "is-rr-1", phase: "Active" },
  provenance: { source: "remediation-request", observedAt },
};

const service: InvestigationsReadService = {
  readList: () => Promise.resolve(readyList),
  readCase: () => Promise.resolve(readyCase),
  readWorkspace: () => Promise.resolve(verifiedWorkspace),
};

describe("UT-CONSOLE-171-030: renderer registry wiring", () => {
  it("renders the live list through the investigations context", async () => {
    const node = consoleScreenRenderers["investigations.list"]?.(listRoute, { investigations: { read: service, onNavigate: vi.fn() } });
    render(<>{node}</>);
    expect(await screen.findByText("Loaded cases: 1")).toBeVisible();
    expect(document.querySelector('[data-live="true"]')).not.toBeNull();
  });

  it("renders the live case through the investigations context", async () => {
    const node = consoleScreenRenderers["investigations.case"]?.(caseRoute, { investigations: { read: service, onNavigate: vi.fn() } });
    render(<>{node}</>);
    expect(await screen.findByText("RR ID: rr-1")).toBeVisible();
    expect(document.querySelector('[data-live="true"]')).not.toBeNull();
  });

  it("falls back to the synthetic-labeled preview when the service is absent", () => {
    const node = consoleScreenRenderers["investigations.list"]?.(listRoute, {});
    render(<>{node}</>);
    expect(screen.getByText("Synthetic fixture — read-only; no live investigation or chat")).toBeVisible();
    expect(document.querySelector('[data-fixture-fallback="true"]')).not.toBeNull();
    expect(document.querySelector('[data-live="true"]')).toBeNull();
  });

  it("keeps host navigation working through the generic context fallback", async () => {
    const node = consoleScreenRenderers["investigations.list"]?.(listRoute, { investigations: { read: service } });
    render(<>{node}</>);
    expect(await screen.findByText("Loaded cases: 1")).toBeVisible();
  });

  it("renders the honest unavailable state when the read fails", async () => {
    const failing: InvestigationsReadService = {
      readList: () => Promise.resolve({ status: "unavailable", message: "backend down" }),
      readCase: () => Promise.resolve({ status: "unavailable", message: "backend down" }),
      readWorkspace: () => Promise.resolve({ status: "unavailable" }),
    };
    const node = consoleScreenRenderers["investigations.list"]?.(listRoute, { investigations: { read: failing } });
    render(<>{node}</>);
    expect(await screen.findByText("Investigation: Unavailable")).toBeVisible();
    expect(screen.queryByText(/Loaded cases:/)).not.toBeInTheDocument();
  });
});

describe("UT-CONSOLE-236-030: workspace renderer registry wiring", () => {
  const workspaceRoute: ConsoleRoute = { screenId: "investigations.workspace", params: { rrId: "rr-1" }, query: {} };

  it("renders the live workspace through the investigations context", async () => {
    const node = consoleScreenRenderers["investigations.workspace"]?.(workspaceRoute, { investigations: { read: service, onNavigate: vi.fn() } });
    render(<>{node}</>);
    expect(await screen.findByText("Workspace session: is-rr-1")).toBeVisible();
    expect(document.querySelector('[data-live="true"]')).not.toBeNull();
  });

  it("returns no node without the host read so the honest not-live-ready fallback renders", () => {
    // The #171 fixture-fallback amendment covers list/case only: the
    // workspace route must never mount the synthetic preview.
    expect(consoleScreenRenderers["investigations.workspace"]?.(workspaceRoute, {})).toBeUndefined();
    expect(consoleScreenRenderers["investigations.workspace"]?.(workspaceRoute, undefined)).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// #238: the qualified conversation binding threads through the same
// investigations context; the screen stays relationship-gated first.
// ---------------------------------------------------------------------------

describe("UT-CONSOLE-238-040: workspace conversation binding threading", () => {
  const workspaceRoute: ConsoleRoute = { screenId: "investigations.workspace", params: { rrId: "rr-1" }, query: {} };

  it("threads a host conversation contract through to the screen: a binding for another case never presents", async () => {
    const conversation = {
      resolveBinding: (rrId: string) => rrId === "rr-2"
        ? { rrId: "rr-2", scope: { source: "https://af", principal: "p", session: "s", driver: "d" } }
        : undefined,
    };
    const node = consoleScreenRenderers["investigations.workspace"]?.(workspaceRoute, { investigations: { read: service, onNavigate: vi.fn(), conversation } });
    render(<>{node}</>);
    expect(await screen.findByText("Workspace session: is-rr-1")).toBeVisible();
    // A binding exists (for rr-2), but this route's conversation gate stays
    // honestly closed: the #236 note renders, no presenter mounts.
    expect(screen.getByText(/interactive conversation surface is not live-ready/)).toBeVisible();
  });

  it("stays relationship-gated first: no read service means no screen, regardless of a binding", () => {
    const conversation = { resolveBinding: () => ({ rrId: "rr-1", scope: { source: "https://af", principal: "p", session: "s", driver: "d" } }) };
    expect(consoleScreenRenderers["investigations.workspace"]?.(workspaceRoute, { investigations: { conversation } as never })).toBeUndefined();
  });
});
