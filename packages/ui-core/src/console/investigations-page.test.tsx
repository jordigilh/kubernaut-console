// Business-level tests for the #171 production Investigations screens.
//
// Control objectives (presentation adjuncts; the backend enforces the real
// boundary): the eight read states stay distinct; a denied or missing read
// withholds rows, records and counts (FedRAMP AC-6 / OWASP ASVS V4.1); no
// workspace affordance or invented relationship appears; the fallback is
// synthetic-labeled and never presented as live.

import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { notifyAuthLifecycleChanged } from "../lib/auth-notifications";
import { InvestigationsPage } from "./investigations-page";
import { createInvestigationsReadService, INVESTIGATIONS_UPSTREAM_ISSUE } from "./investigations-read";
import type { InvestigationsReadService } from "./investigations-page";
import type { InvestigationCaseRead, InvestigationsListRead } from "./investigations-read";
import type { ConsoleRoute } from "./routes";

const listRoute: ConsoleRoute = { screenId: "investigations.list", params: {}, query: {} };
const caseRoute = (caseId: string): ConsoleRoute => ({ screenId: "investigations.case", params: { caseId }, query: {} });

const readyList: InvestigationsListRead = {
  status: "ready",
  rows: [
    { id: "rr-1", namespace: "kubernaut-system", phase: "Investigating", targetKind: "Deployment", targetName: "api-server" },
    { id: "rr-2", namespace: "kubernaut-system", phase: "", targetKind: null, targetName: null },
  ],
  provenance: { source: "kubernaut_list_remediations", observedAt: "2026-12-02T12:00:00Z" },
};

const readyCase: InvestigationCaseRead = {
  status: "ready",
  record: { id: "rr-1", namespace: "kubernaut-system", phase: "Investigating", targetKind: "Deployment", targetName: "api-server" },
  provenance: { source: "kubernaut_get_remediation", observedAt: "2026-12-02T12:00:00Z" },
};

function deferredList() {
  let resolve!: (read: InvestigationsListRead) => void;
  const promise = new Promise<InvestigationsListRead>((r) => { resolve = r; });
  return { promise, resolve };
}

function service(list: Promise<InvestigationsListRead> = Promise.resolve(readyList), caseRead: (id: string) => Promise<InvestigationCaseRead> = () => Promise.resolve(readyCase)): InvestigationsReadService {
  return { readList: () => list, readCase: caseRead };
}

describe("UT-CONSOLE-171-010: live list presentation", () => {
  it("renders ready rows with provenance, loaded-count honesty and not-supplied markers", async () => {
    render(<InvestigationsPage route={listRoute} navigate={() => undefined} readInvestigations={service()} />);
    expect(await screen.findByText("Loaded cases: 2")).toBeVisible();
    expect(screen.getByText(/Source: kubernaut_list_remediations · Observed: 2026-12-02T12:00:00Z/)).toBeVisible();
    expect(screen.getByText(/one loaded page of authorized rows, not a total/)).toBeVisible();
    const row = screen.getByRole("row", { name: /rr-1/ });
    expect(within(row).getByText("Deployment/api-server")).toBeVisible();
    // An empty phase surfaces as an explicit marker, never a blank cell.
    expect(within(screen.getByRole("row", { name: /rr-2/ })).getByText("Not yet recorded")).toBeVisible();
    expect(screen.getByText(/Per-case alert scope: not supplied by this read/)).toBeVisible();
    expect(screen.queryByRole("button", { name: /Open existing workspace/ })).not.toBeInTheDocument();
  });

  it("navigates to the exact case route from a row action", async () => {
    const navigate = vi.fn();
    render(<InvestigationsPage route={listRoute} navigate={navigate} readInvestigations={service()} />);
    fireEvent.click(await screen.findByRole("button", { name: "Open case rr-1" }));
    expect(navigate).toHaveBeenCalledWith("/investigations/case/rr-1");
  });

  it("renders the honest empty state distinct from denial and failure", async () => {
    const empty = service(Promise.resolve({ status: "empty", rows: [], provenance: { source: "s", observedAt: "t" } }));
    const { rerender } = render(<InvestigationsPage route={listRoute} navigate={() => undefined} readInvestigations={empty} />);
    expect(await screen.findByText("Investigation: No results")).toBeVisible();
    rerender(<InvestigationsPage route={listRoute} navigate={() => undefined} readInvestigations={service(Promise.resolve({ status: "forbidden", message: "permission denied: role lacks access" }))} />);
    await screen.findByText("Investigation: Access denied");
    expect(screen.queryByText(/Loaded cases:/)).not.toBeInTheDocument();
    rerender(<InvestigationsPage route={listRoute} navigate={() => undefined} readInvestigations={service(Promise.resolve({ status: "unavailable", message: "backend down" }))} />);
    await screen.findByText("Investigation: Unavailable");
    expect(screen.getByRole("button", { name: "Retry Investigation" })).toBeVisible();
  });

  it("renders partial with its named loss", async () => {
    const partial = service(Promise.resolve({ status: "partial", rows: [{ id: "rr-1", namespace: null, phase: "Investigating", targetKind: null, targetName: null }], message: "1 case was excluded because the server row was structurally invalid.", provenance: { source: "s", observedAt: "t" } }));
    render(<InvestigationsPage route={listRoute} navigate={() => undefined} readInvestigations={partial} />);
    expect(await screen.findByText("Investigation: Partial")).toBeVisible();
    expect(screen.getByText(/1 case was excluded/)).toBeVisible();
    expect(screen.getByText("Loaded cases: 1")).toBeVisible();
  });

  it("retries an unavailable read only on explicit request", async () => {
    const first = deferredList();
    let attempt = 0;
    const reads: Promise<InvestigationsListRead>[] = [first.promise, Promise.resolve(readyList)];
    const retryable: InvestigationsReadService = {
      readList: () => reads[attempt++] ?? Promise.resolve({ status: "unavailable" }),
      readCase: () => Promise.resolve(readyCase),
    };
    first.resolve({ status: "unavailable", message: "backend down" });
    render(<InvestigationsPage route={listRoute} navigate={() => undefined} readInvestigations={retryable} />);
    const retry = await screen.findByRole("button", { name: "Retry Investigation" });
    expect(attempt).toBe(1);
    fireEvent.click(retry);
    expect(await screen.findByText("Loaded cases: 2")).toBeVisible();
    expect(attempt).toBe(2);
  });

  it("renders loading while a read is pending, never prior-route data", async () => {
    const pending = deferredList();
    const { rerender } = render(<InvestigationsPage route={listRoute} navigate={() => undefined} readInvestigations={service(pending.promise)} />);
    expect(screen.getByText("Investigation: Loading")).toBeVisible();
    // Route change to a case: the pending list outcome must not leak in.
    rerender(<InvestigationsPage route={caseRoute("rr-1")} navigate={() => undefined} readInvestigations={service(pending.promise, () => new Promise(() => undefined))} />);
    expect(screen.getByText("Investigation: Loading")).toBeVisible();
    expect(screen.queryByText(/Loaded cases:/)).not.toBeInTheDocument();
    pending.resolve({ status: "ready", rows: [], provenance: { source: "s", observedAt: "t" } });
    await waitFor(() => expect(screen.getByText("Investigation: Loading")).toBeVisible());
  });
});

describe("UT-CONSOLE-171-011: live case presentation", () => {
  it("renders the exact record with not-supplied markers and no workspace affordance", async () => {
    render(<InvestigationsPage route={caseRoute("rr-1")} navigate={() => undefined} readInvestigations={service()} />);
    expect(await screen.findByText("RR ID: rr-1")).toBeVisible();
    expect(screen.getByText("Recorded lifecycle: Investigating")).toBeVisible();
    expect(screen.getByText("Server-selected namespace: kubernaut-system")).toBeVisible();
    expect(screen.getByText(/^Original alert scope: not supplied by this read/)).toBeVisible();
    expect(screen.getByText(/^Recorded lifecycle history and attribution: not supplied by this read/)).toBeVisible();
    // The related-records marker is keyed to the #2565/#2589 follow-ups, not
    // kubernaut#2757 (cut from that slice by its adversarial review).
    expect(screen.getByText(/^Related records: not supplied by this read \(kubernaut#2565\/#2589 follow-ups\)/)).toBeVisible();
    expect(screen.getByText(/No verified existing-workspace relationship is supplied/)).toBeVisible();
    expect(screen.queryByRole("button", { name: /Open existing workspace/ })).not.toBeInTheDocument();
  });

  it("withholds all data on a denied or missing direct link", async () => {
    const denied = service(Promise.resolve(readyList), () => Promise.resolve({ status: "forbidden", message: "permission denied: role lacks access" }));
    const { rerender } = render(<InvestigationsPage route={caseRoute("rr-secret")} navigate={() => undefined} readInvestigations={denied} />);
    expect(await screen.findByText("Investigation: Access denied")).toBeVisible();
    expect(screen.queryByText(/RR ID:/)).not.toBeInTheDocument();
    rerender(<InvestigationsPage route={caseRoute("rr-gone")} navigate={() => undefined} readInvestigations={service(Promise.resolve(readyList), () => Promise.resolve({ status: "missing", message: "The requested recorded case does not exist or is out of scope." }))} />);
    await screen.findByText("Investigation: Missing or out of scope");
    expect(screen.queryByText(/RR ID:/)).not.toBeInTheDocument();
  });

  it("renders a case literally named list without colliding with the list sentinel", async () => {
    const named: InvestigationsReadService = {
      readList: () => Promise.resolve(readyList),
      readCase: (id) => Promise.resolve({ status: "ready", record: { id, namespace: "kubernaut-system", phase: "Investigating", targetKind: null, targetName: null }, provenance: { source: "s", observedAt: "t" } }),
    };
    render(<InvestigationsPage route={caseRoute("list")} navigate={() => undefined} readInvestigations={named} />);
    expect(await screen.findByText("RR ID: list")).toBeVisible();
  });

  it("keeps the scoped back link to the list", async () => {
    const navigate = vi.fn();
    render(<InvestigationsPage route={caseRoute("rr-1")} navigate={navigate} readInvestigations={service()} />);
    const back = await screen.findByRole("link", { name: "Back to investigations" });
    expect(back).toHaveAttribute("href", "/investigations");
    fireEvent.click(back);
    expect(navigate).toHaveBeenCalledWith("/investigations");
    // A modified click stays native: the host router must not intercept it.
    fireEvent.click(back, { ctrlKey: true });
    expect(navigate).toHaveBeenCalledTimes(1);
  });

  it("renders a target with only a kind or only a name without inventing the other", async () => {
    const partial = service(Promise.resolve({ status: "ready", rows: [
      { id: "rr-kind", namespace: null, phase: "Investigating", targetKind: "Deployment", targetName: null },
      { id: "rr-name", namespace: null, phase: "Investigating", targetKind: null, targetName: "api-server" },
    ], provenance: { source: "s", observedAt: "t" } }));
    render(<InvestigationsPage route={listRoute} navigate={() => undefined} readInvestigations={partial} />);
    expect(await screen.findByText("Loaded cases: 2")).toBeVisible();
    expect(within(screen.getByRole("row", { name: /rr-kind/ })).getByText("Deployment")).toBeVisible();
    expect(within(screen.getByRole("row", { name: /rr-name/ })).getByText("api-server")).toBeVisible();
  });
});

describe("UT-CONSOLE-171-012: clearly-separated fallback", () => {
  it("mounts the synthetic-labeled fixture with the upstream issue linked, never as live", () => {
    render(<InvestigationsPage route={listRoute} navigate={() => undefined} />);
    expect(screen.getByText(/Live recorded-investigation reads are not wired in this host/)).toBeVisible();
    expect(screen.getByText(new RegExp(INVESTIGATIONS_UPSTREAM_ISSUE))).toBeVisible();
    expect(screen.getByText("Synthetic fixture — read-only; no live investigation or chat")).toBeVisible();
    // The fallback never carries live markers or live provenance.
    expect(document.querySelector('[data-live="true"]')).toBeNull();
    expect(screen.queryByText(/Source: kubernaut_list_remediations/)).not.toBeInTheDocument();
    const root = document.querySelector('[data-fixture-fallback="true"]');
    expect(root).not.toBeNull();
  });

  it("falls back on the case screen too, without live data", () => {
    render(<InvestigationsPage route={caseRoute("rr-fixture-01")} navigate={() => undefined} />);
    expect(screen.getByText("Synthetic fixture — read-only; no live investigation or chat")).toBeVisible();
    expect(screen.queryByText(/RR ID: rr-1/)).not.toBeInTheDocument();
  });

  it("discards a late outcome from a superseded route", async () => {
    const pending = deferredList();
    const { rerender } = render(<InvestigationsPage route={listRoute} navigate={() => undefined} readInvestigations={service(pending.promise, () => Promise.resolve(readyCase))} />);
    expect(screen.getByText("Investigation: Loading")).toBeVisible();
    rerender(<InvestigationsPage route={caseRoute("rr-1")} navigate={() => undefined} readInvestigations={service(pending.promise, () => Promise.resolve(readyCase))} />);
    expect(screen.getByText("Investigation: Loading")).toBeVisible();
    // The stale list outcome resolves after the route change: it must not render.
    pending.resolve({ status: "ready", rows: [{ id: "rr-stale", namespace: null, phase: "Investigating", targetKind: null, targetName: null }], provenance: { source: "s", observedAt: "t" } });
    await screen.findByText("RR ID: rr-1");
    expect(screen.queryByText("rr-stale")).not.toBeInTheDocument();
  });

  it("contains a rejected read from a superseded route", async () => {
    const pending = deferredList();
    const { rerender } = render(<InvestigationsPage route={listRoute} navigate={() => undefined} readInvestigations={service(pending.promise)} />);
    rerender(<InvestigationsPage route={caseRoute("rr-1")} navigate={() => undefined} readInvestigations={service(pending.promise, () => Promise.resolve(readyCase))} />);
    pending.resolve({ status: "forbidden", message: "late denial" } as InvestigationsListRead);
    await screen.findByText("RR ID: rr-1");
    expect(screen.queryByText("late denial")).not.toBeInTheDocument();
  });

  it("maps a thrown read to the honest unavailable state (list and case)", async () => {
    const throwing: InvestigationsReadService = {
      readList: () => Promise.reject(new Error("transport")),
      readCase: () => Promise.reject(new Error("transport")),
    };
    const { rerender } = render(<InvestigationsPage route={listRoute} navigate={() => undefined} readInvestigations={throwing} />);
    expect(await screen.findByText("Investigation: Unavailable")).toBeVisible();
    expect(screen.getByText("The recorded-investigations read failed.")).toBeVisible();
    rerender(<InvestigationsPage route={caseRoute("rr-1")} navigate={() => undefined} readInvestigations={throwing} />);
    expect(await screen.findByText("The recorded-case read failed.")).toBeVisible();
  });

  it("composes the host wiring factory over a call seam", async () => {
    const call = vi.fn().mockResolvedValue({ result: { content: [{ type: "text", text: JSON.stringify({ remediations: [], count: 0 }) }] } });
    const composed = createInvestigationsReadService({ call });
    const list = await composed.readList();
    expect(list.status).toBe("empty");
    expect(call).toHaveBeenCalledWith("kubernaut_list_remediations", {});
  });

  it("replaces loaded data with the denied state when sign-out starts in another tab", async () => {
    render(<InvestigationsPage route={listRoute} navigate={() => undefined} readInvestigations={service()} />);
    expect(await screen.findByText("Loaded cases: 2")).toBeVisible();
    notifyAuthLifecycleChanged("signout-started");
    // Loaded rows and provenance are replaced by a data-free denied outcome —
    // never a stuck Loading — and the pending read (if any) cannot
    // repopulate them.
    expect(await screen.findByText("Investigation: Access denied")).toBeVisible();
    expect(screen.queryByText(/Loaded cases:/)).not.toBeInTheDocument();
    expect(screen.queryByText(/Source: kubernaut_list_remediations/)).not.toBeInTheDocument();
  });

  it("shows the denied state for a sign-out that arrives during the first load", async () => {
    const pending = deferredList();
    render(<InvestigationsPage route={listRoute} navigate={() => undefined} readInvestigations={service(pending.promise)} />);
    expect(screen.getByText("Investigation: Loading")).toBeVisible();
    notifyAuthLifecycleChanged("signout-started");
    expect(await screen.findByText("Investigation: Access denied")).toBeVisible();
    // The in-flight read cannot repopulate live state after the sign-out.
    pending.resolve(readyList);
    await waitFor(() => expect(screen.getByText("Investigation: Access denied")).toBeVisible());
    expect(screen.queryByText(/Loaded cases:/)).not.toBeInTheDocument();
  });

  it("refetches on a well-formed revalidate so a principal change replaces retained data", async () => {
    const first = deferredList();
    let attempt = 0;
    const reads: Promise<InvestigationsListRead>[] = [first.promise, Promise.resolve({ status: "empty", rows: [], provenance: { source: "s", observedAt: "t" } })];
    const refetchable: InvestigationsReadService = {
      readList: () => reads[attempt++] ?? Promise.resolve({ status: "unavailable" }),
      readCase: () => Promise.resolve(readyCase),
    };
    render(<InvestigationsPage route={listRoute} navigate={() => undefined} readInvestigations={refetchable} />);
    expect(screen.getByText("Investigation: Loading")).toBeVisible();
    first.resolve(readyList);
    expect(await screen.findByText("Loaded cases: 2")).toBeVisible();
    // The chat fires a plain revalidate when it re-verifies (possibly as a
    // new principal): the retained data must be refetched, not kept.
    notifyAuthLifecycleChanged();
    expect(await screen.findByText("Investigation: No results")).toBeVisible();
    expect(screen.queryByText(/Loaded cases:/)).not.toBeInTheDocument();
    expect(attempt).toBe(2);
  });

  it("ignores malformed cross-tab payloads without refetching", async () => {
    const call = vi.fn().mockResolvedValue(readyList);
    const stable: InvestigationsReadService = { readList: () => Promise.resolve(readyList), readCase: () => Promise.resolve(readyCase) };
    render(<InvestigationsPage route={listRoute} navigate={() => undefined} readInvestigations={stable} />);
    expect(await screen.findByText("Loaded cases: 2")).toBeVisible();
    // A garbage storage payload surfaces as undefined: no revalidate, no refetch.
    window.dispatchEvent(new StorageEvent("storage", { key: "kubernaut-console-auth-notification", newValue: "not json" }));
    await waitFor(() => expect(screen.getByText("Loaded cases: 2")).toBeVisible());
    expect(call).not.toHaveBeenCalled();
  });
});
