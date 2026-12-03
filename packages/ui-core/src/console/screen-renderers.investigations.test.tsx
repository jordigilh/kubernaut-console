// Registry-level tests for the #171 Investigations production renderers:
// the append-only renderer registry wires the live reads through the host
// context, falls back to the synthetic-labeled preview when the service is
// absent, and never presents the fallback as live.

import { render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { consoleScreenRenderers } from "./screen-renderers";
import type { InvestigationsReadService } from "./investigations-page";
import type { InvestigationsListRead, InvestigationCaseRead } from "./investigations-read";
import type { ConsoleRoute } from "./routes";

const listRoute: ConsoleRoute = { screenId: "investigations.list", params: {}, query: {} };
const caseRoute: ConsoleRoute = { screenId: "investigations.case", params: { caseId: "rr-1" }, query: {} };

const readyList: InvestigationsListRead = {
  status: "ready",
  rows: [{ id: "rr-1", namespace: "kubernaut-system", phase: "Investigating", targetKind: "Deployment", targetName: "api-server" }],
  provenance: { source: "kubernaut_list_remediations", observedAt: "2026-12-02T12:00:00Z" },
};

const readyCase: InvestigationCaseRead = {
  status: "ready",
  record: { id: "rr-1", namespace: "kubernaut-system", phase: "Investigating", targetKind: "Deployment", targetName: "api-server" },
  provenance: { source: "kubernaut_get_remediation", observedAt: "2026-12-02T12:00:00Z" },
};

const service: InvestigationsReadService = {
  readList: () => Promise.resolve(readyList),
  readCase: () => Promise.resolve(readyCase),
};

describe("UT-CONSOLE-171-030: renderer registry wiring", () => {
  it("renders the live list through the investigations context", async () => {
    const navigate = vi.fn();
    const node = consoleScreenRenderers["investigations.list"]?.(listRoute, { investigations: { read: service, onNavigate: navigate } });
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
    };
    const node = consoleScreenRenderers["investigations.list"]?.(listRoute, { investigations: { read: failing } });
    render(<>{node}</>);
    expect(await screen.findByText("Investigation: Unavailable")).toBeVisible();
    expect(screen.queryByText(/Loaded cases:/)).not.toBeInTheDocument();
  });
});
