// Business-level tests for the #171 production Investigations screens on
// the kubernaut#2763 REST contract.
//
// Control objectives (presentation adjuncts; the backend enforces the real
// boundary): the read states stay distinct; a denied or missing read
// withholds rows, records and counts (FedRAMP AC-6 / OWASP ASVS V4.1); the
// list is a loaded page with a conservative has_more and cursor-only Load
// More; the workspace affordance appears only for a server-verified
// relationship; the fallback is synthetic-labeled and never presented as
// live.

import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { notifyAuthLifecycleChanged } from "../lib/auth-notifications";
import { InvestigationsPage } from "./investigations-page";
import type { InvestigationsReadService } from "./investigations-page";
import { INVESTIGATIONS_UPSTREAM_ISSUE } from "./investigations-read";
import type { InvestigationCaseRead, InvestigationCaseRecord, InvestigationListRead, InvestigationWorkspaceRead } from "./investigations-read";
import type { ConsoleRoute } from "./routes";

const listRoute: ConsoleRoute = { screenId: "investigations.list", params: {}, query: {} };
const caseRoute = (caseId: string): ConsoleRoute => ({ screenId: "investigations.case", params: { caseId }, query: {} });

const observedAt = "2026-12-04T12:00:00Z";

const readyList: InvestigationListRead = {
  status: "ready",
  rows: [
    { id: "rr-1", name: "rr-1", namespace: "kubernaut-system", phase: "Analyzing", target: "Deployment/api-server", alert: { signalName: "HighErrorRate", severity: "warning" }, startedAt: observedAt },
    { id: "rr-2", name: "rr-2", namespace: "", alert: { signalName: "DiskPressure" } },
  ],
  provenance: { source: "remediation-request", observedAt },
  hasMore: false,
};

const record: InvestigationCaseRecord = {
  id: "rr-1",
  namespace: "kubernaut-system",
  target: { kind: "Deployment", name: "api-server", namespace: "kubernaut-system" },
  clusterId: "cluster-a",
  alert: { signalName: "HighErrorRate", severity: "warning", signalType: "prometheus", signalLabels: { team: "platform" } },
  firingTime: observedAt,
  overallPhase: "Analyzing",
  phaseProgress: { processing_start_time: observedAt },
  conditions: [{ type: "Progressing", status: "True", reason: "Active" }],
  completionStatus: {},
  operatorAudit: { lastModifiedBy: "operator-a", lastModifiedAt: observedAt },
  auditRecorded: { actingUsers: ["operator-a"], truncated: false },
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
  workspace: { sessionName: "is-rr-1", phase: "Active", createdAt: observedAt },
  provenance: { source: "remediation-request", observedAt },
};

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => { resolve = r; });
  return { promise, resolve };
}

function service(overrides: {
  list?: Promise<InvestigationListRead>;
  caseRead?: (id: string) => Promise<InvestigationCaseRead>;
  workspace?: (id: string) => Promise<InvestigationWorkspaceRead>;
} = {}): InvestigationsReadService {
  return {
    readList: () => overrides.list ?? Promise.resolve(readyList),
    readCase: overrides.caseRead ?? (() => Promise.resolve(readyCase)),
    readWorkspace: overrides.workspace ?? (() => Promise.resolve(verifiedWorkspace)),
  };
}

describe("UT-CONSOLE-171-110: live list presentation", () => {
  it("renders ready rows with alert summaries, provenance and loaded-count honesty", async () => {
    render(<InvestigationsPage route={listRoute} navigate={() => undefined} readInvestigations={service()} />);
    expect(await screen.findByText("Loaded cases: 2")).toBeVisible();
    expect(screen.getByText(/Source: remediation-request · Observed: 2026-12-04T12:00:00Z/)).toBeVisible();
    expect(screen.getByText(/not a total; no paging total exists/)).toBeVisible();
    const row = screen.getByRole("row", { name: /rr-1/ });
    expect(within(row).getByText(/HighErrorRate/)).toBeVisible();
    expect(within(row).getByText("Deployment/api-server")).toBeVisible();
    // An absent phase surfaces as an explicit marker, never a blank cell.
    expect(within(screen.getByRole("row", { name: /rr-2/ })).getByText("Not yet recorded")).toBeVisible();
    expect(screen.queryByRole("button", { name: /Load more/ })).not.toBeInTheDocument();
  });

  it("navigates to the exact case route from a row action", async () => {
    const navigate = vi.fn();
    render(<InvestigationsPage route={listRoute} navigate={navigate} readInvestigations={service()} />);
    fireEvent.click(await screen.findByRole("button", { name: "Open case rr-1" }));
    expect(navigate).toHaveBeenCalledWith("/investigations/case/rr-1");
  });

  it("appends continuation pages through the cursor only and never invents a total", async () => {
    const pageOne: InvestigationListRead = { ...readyList, hasMore: true, nextCursor: "v1:3" };
    const pageTwo: InvestigationListRead = {
      status: "ready",
      rows: [{ id: "rr-3", name: "rr-3", namespace: "", alert: { signalName: "Later" } }],
      provenance: { source: "remediation-request", observedAt },
      hasMore: false,
    };
    let call = 0;
    const paged: InvestigationsReadService = {
      readList: (request) => {
        call += 1;
        if (request?.cursor === "v1:3") return Promise.resolve(pageTwo);
        return Promise.resolve(pageOne);
      },
      readCase: () => Promise.resolve(readyCase),
      readWorkspace: () => Promise.resolve(verifiedWorkspace),
    };
    render(<InvestigationsPage route={listRoute} navigate={() => undefined} readInvestigations={paged} />);
    expect(await screen.findByText("Loaded cases: 2")).toBeVisible();
    expect(screen.getByText(/More cases may exist/)).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Load more cases" }));
    expect(await screen.findByText("Loaded cases: 3")).toBeVisible();
    expect(call).toBe(2);
    expect(screen.queryByRole("button", { name: "Load more cases" })).not.toBeInTheDocument();
  });

  it("keeps loaded rows and names the failure when a continuation fails", async () => {
    const pageOne: InvestigationListRead = { ...readyList, hasMore: true, nextCursor: "v1:3" };
    const paged: InvestigationsReadService = {
      readList: (request) => (request?.cursor ? Promise.resolve({ status: "unavailable", message: "continuation failed" }) : Promise.resolve(pageOne)),
      readCase: () => Promise.resolve(readyCase),
      readWorkspace: () => Promise.resolve(verifiedWorkspace),
    };
    render(<InvestigationsPage route={listRoute} navigate={() => undefined} readInvestigations={paged} />);
    expect(await screen.findByText("Loaded cases: 2")).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Load more cases" }));
    expect(await screen.findByText("continuation failed")).toBeVisible();
    expect(screen.getByText("Loaded cases: 2")).toBeVisible();
    expect(screen.getByRole("button", { name: "Load more cases" })).toBeVisible();
  });

  it("never clobbers a newer route's state with a late continuation", async () => {
    const pageOne: InvestigationListRead = { ...readyList, hasMore: true, nextCursor: "v1:3" };
    const continuation = deferred<InvestigationListRead>();
    const paged: InvestigationsReadService = {
      readList: (request) => (request?.cursor ? continuation.promise : Promise.resolve(pageOne)),
      readCase: () => Promise.resolve(readyCase),
      readWorkspace: () => Promise.resolve(verifiedWorkspace),
    };
    const { rerender } = render(<InvestigationsPage route={listRoute} navigate={() => undefined} readInvestigations={paged} />);
    expect(await screen.findByText("Loaded cases: 2")).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Load more cases" }));
    // Route change to a case while the continuation is in flight.
    rerender(<InvestigationsPage route={caseRoute("rr-1")} navigate={() => undefined} readInvestigations={paged} />);
    expect(await screen.findByText("RR ID: rr-1")).toBeVisible();
    // The late continuation resolves inside an awaited act so the commit is
    // flushed before asserting it was ignored.
    await act(async () => {
      continuation.resolve({ status: "ready", rows: [{ id: "rr-3", name: "rr-3", namespace: "", alert: { signalName: "Later" } }], provenance: { source: "remediation-request", observedAt }, hasMore: false });
    });
    expect(screen.getByText("RR ID: rr-1")).toBeVisible();
    expect(screen.queryByText("rr-3")).not.toBeInTheDocument();
  });

  it("never appends stale rows over a revalidate refetch", async () => {
    const pageOne: InvestigationListRead = { ...readyList, hasMore: true, nextCursor: "v1:3" };
    const continuation = deferred<InvestigationListRead>();
    // A DATA-BEARING fresh page: the appended stale row would render if the
    // continuation guard failed (the empty-page variant cannot catch this).
    const fresh: InvestigationListRead = {
      status: "ready",
      rows: [{ id: "rr-fresh", name: "rr-fresh", namespace: "", alert: { signalName: "Fresh" } }],
      provenance: { source: "remediation-request", observedAt },
      hasMore: false,
    };
    let call = 0;
    const reads: Promise<InvestigationListRead>[] = [Promise.resolve(pageOne), Promise.resolve(fresh)];
    const paged: InvestigationsReadService = {
      readList: (request) => {
        if (request?.cursor) return continuation.promise;
        return reads[call++] ?? Promise.resolve(fresh);
      },
      readCase: () => Promise.resolve(readyCase),
      readWorkspace: () => Promise.resolve(verifiedWorkspace),
    };
    render(<InvestigationsPage route={listRoute} navigate={() => undefined} readInvestigations={paged} />);
    expect(await screen.findByText("Loaded cases: 2")).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Load more cases" }));
    // A revalidate refetch replaces the first page while the continuation is
    // in flight; the late continuation must not re-append the old rows.
    notifyAuthLifecycleChanged();
    expect(await screen.findByText("rr-fresh")).toBeVisible();
    await act(async () => {
      continuation.resolve({ status: "ready", rows: [{ id: "rr-stale", name: "rr-stale", namespace: "", alert: { signalName: "x" } }], provenance: { source: "remediation-request", observedAt }, hasMore: false });
    });
    expect(screen.getByText("Loaded cases: 1")).toBeVisible();
    expect(screen.queryByText("rr-stale")).not.toBeInTheDocument();
    expect(screen.queryByText(/rr-1|rr-2/)).not.toBeInTheDocument();
  });

  it("renders the pending workspace relationship as loading while the case is ready", async () => {
    const pendingWorkspace = deferred<InvestigationWorkspaceRead>();
    render(<InvestigationsPage route={caseRoute("rr-1")} navigate={() => undefined} readInvestigations={service({ workspace: () => pendingWorkspace.promise })} />);
    expect(await screen.findByText("RR ID: rr-1")).toBeVisible();
    expect(screen.getByText(/Workspace relationship: loading/)).toBeVisible();
    pendingWorkspace.resolve(verifiedWorkspace);
    await screen.findByText(/Verified existing workspace: is-rr-1/);
  });

  it("renders an honest unavailable line when the workspace read rejects", async () => {
    render(<InvestigationsPage route={caseRoute("rr-1")} navigate={() => undefined} readInvestigations={service({ workspace: () => Promise.reject(new Error("transport")) })} />);
    expect(await screen.findByText(/Workspace relationship: unavailable/)).toBeVisible();
    expect(screen.queryByRole("button", { name: /Open existing workspace/ })).not.toBeInTheDocument();
  });

  it("ignores a second Load More click while a continuation is in flight", async () => {
    const pageOne: InvestigationListRead = { ...readyList, hasMore: true, nextCursor: "v1:3" };
    const continuation = deferred<InvestigationListRead>();
    let continuations = 0;
    const paged: InvestigationsReadService = {
      readList: (request) => {
        if (request?.cursor) {
          continuations += 1;
          return continuation.promise;
        }
        return Promise.resolve(pageOne);
      },
      readCase: () => Promise.resolve(readyCase),
      readWorkspace: () => Promise.resolve(verifiedWorkspace),
    };
    render(<InvestigationsPage route={listRoute} navigate={() => undefined} readInvestigations={paged} />);
    expect(await screen.findByText("Loaded cases: 2")).toBeVisible();
    const button = screen.getByRole("button", { name: "Load more cases" });
    fireEvent.click(button);
    // The in-flight continuation disables the button; a second click is a no-op.
    expect(button).toBeDisabled();
    fireEvent.click(button);
    expect(continuations).toBe(1);
    continuation.resolve({ status: "ready", rows: [{ id: "rr-3", name: "rr-3", namespace: "", alert: { signalName: "Later" } }], provenance: { source: "remediation-request", observedAt }, hasMore: false });
    expect(await screen.findByText("Loaded cases: 3")).toBeVisible();
  });

  it("replaces a loaded case with the denied state on cross-tab sign-out", async () => {
    render(<InvestigationsPage route={caseRoute("rr-1")} navigate={() => undefined} readInvestigations={service()} />);
    expect(await screen.findByText("RR ID: rr-1")).toBeVisible();
    notifyAuthLifecycleChanged("signout-started");
    expect(await screen.findByText("Investigation: Access denied")).toBeVisible();
    expect(screen.queryByText(/RR ID:/)).not.toBeInTheDocument();
  });

  it("ignores malformed cross-tab payloads without refetching", async () => {
    let reads = 0;
    const stable: InvestigationsReadService = {
      readList: () => { reads += 1; return Promise.resolve(readyList); },
      readCase: () => Promise.resolve(readyCase),
      readWorkspace: () => Promise.resolve(verifiedWorkspace),
    };
    render(<InvestigationsPage route={listRoute} navigate={() => undefined} readInvestigations={stable} />);
    expect(await screen.findByText("Loaded cases: 2")).toBeVisible();
    // A garbage storage payload surfaces as undefined: no revalidate, no refetch.
    window.dispatchEvent(new StorageEvent("storage", { key: "kubernaut-console-auth-notification", newValue: "not json" }));
    await waitFor(() => expect(screen.getByText("Loaded cases: 2")).toBeVisible());
    expect(reads).toBe(1);
  });

  it("clears loaded rows when a continuation is forbidden (AC-6)", async () => {
    const pageOne: InvestigationListRead = { ...readyList, hasMore: true, nextCursor: "v1:3" };
    const paged: InvestigationsReadService = {
      readList: (request) => (request?.cursor ? Promise.resolve({ status: "forbidden", message: "Capability not granted." }) : Promise.resolve(pageOne)),
      readCase: () => Promise.resolve(readyCase),
      readWorkspace: () => Promise.resolve(verifiedWorkspace),
    };
    render(<InvestigationsPage route={listRoute} navigate={() => undefined} readInvestigations={paged} />);
    expect(await screen.findByText("Loaded cases: 2")).toBeVisible();
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Load more cases" }));
    });
    expect(await screen.findByText("Investigation: Access denied")).toBeVisible();
    expect(screen.queryByText(/Loaded cases:|rr-1|rr-2/)).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Load more cases" })).not.toBeInTheDocument();
  });

  it("merges continuation rows by case id across page drift", async () => {
    const pageOne: InvestigationListRead = { ...readyList, hasMore: true, nextCursor: "v1:3" };
    // Page drift re-serves rr-2 from page one alongside a new row.
    const pageTwo: InvestigationListRead = {
      status: "ready",
      rows: [{ id: "rr-2", name: "rr-2", namespace: "", alert: { signalName: "DiskPressure" } }, { id: "rr-3", name: "rr-3", namespace: "", alert: { signalName: "Later" } }],
      provenance: { source: "remediation-request", observedAt },
      hasMore: false,
    };
    const paged: InvestigationsReadService = {
      readList: (request) => (request?.cursor ? Promise.resolve(pageTwo) : Promise.resolve(pageOne)),
      readCase: () => Promise.resolve(readyCase),
      readWorkspace: () => Promise.resolve(verifiedWorkspace),
    };
    render(<InvestigationsPage route={listRoute} navigate={() => undefined} readInvestigations={paged} />);
    expect(await screen.findByText("Loaded cases: 2")).toBeVisible();
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Load more cases" }));
    });
    expect(await screen.findByText("Loaded cases: 3")).toBeVisible();
    expect(screen.getAllByText("rr-2")).toHaveLength(1);
  });

  it("preserves a workspace relationship that settles before the case read", async () => {
    const caseRead = deferred<InvestigationCaseRead>();
    const delayed: InvestigationsReadService = {
      readList: () => Promise.resolve(readyList),
      readCase: () => caseRead.promise,
      readWorkspace: () => Promise.resolve(verifiedWorkspace),
    };
    render(<InvestigationsPage route={caseRoute("rr-1")} navigate={() => undefined} readInvestigations={delayed} />);
    expect(screen.getByText("Investigation: Loading")).toBeVisible();
    // The relationship settles first (stored in state, not yet rendered —
    // the case view renders only with the record); the case read settles
    // later and must not discard the settled relationship.
    await act(async () => {
      caseRead.resolve(readyCase);
    });
    expect(await screen.findByText("RR ID: rr-1")).toBeVisible();
    expect(screen.getByText(/Verified existing workspace: is-rr-1/)).toBeVisible();
    expect(screen.getByRole("button", { name: "Open existing workspace rr-1" })).toBeVisible();
  });

  it("renders the honest empty state distinct from denial and failure", async () => {
    const empty = service({ list: Promise.resolve({ status: "empty", rows: [], provenance: { source: "remediation-request", observedAt }, hasMore: false }) });
    const { rerender } = render(<InvestigationsPage route={listRoute} navigate={() => undefined} readInvestigations={empty} />);
    expect(await screen.findByText("Investigation: No results")).toBeVisible();
    rerender(<InvestigationsPage route={listRoute} navigate={() => undefined} readInvestigations={service({ list: Promise.resolve({ status: "forbidden", message: "Capability not granted." }) })} />);
    await screen.findByText("Investigation: Access denied");
    expect(screen.queryByText(/Loaded cases:/)).not.toBeInTheDocument();
    rerender(<InvestigationsPage route={listRoute} navigate={() => undefined} readInvestigations={service({ list: Promise.resolve({ status: "unavailable", message: "backend down" }) })} />);
    await screen.findByText("Investigation: Unavailable");
    expect(screen.getByRole("button", { name: "Retry Investigation" })).toBeVisible();
  });

  it("retries an unavailable read only on explicit request", async () => {
    const first = deferred<InvestigationListRead>();
    let attempt = 0;
    const reads: Promise<InvestigationListRead>[] = [first.promise, Promise.resolve(readyList)];
    const retryable: InvestigationsReadService = {
      readList: () => reads[attempt++] ?? Promise.resolve({ status: "unavailable" }),
      readCase: () => Promise.resolve(readyCase),
      readWorkspace: () => Promise.resolve(verifiedWorkspace),
    };
    first.resolve({ status: "unavailable", message: "backend down" });
    render(<InvestigationsPage route={listRoute} navigate={() => undefined} readInvestigations={retryable} />);
    const retry = await screen.findByRole("button", { name: "Retry Investigation" });
    expect(attempt).toBe(1);
    fireEvent.click(retry);
    expect(await screen.findByText("Loaded cases: 2")).toBeVisible();
    expect(attempt).toBe(2);
  });
});

describe("UT-CONSOLE-171-111: live case presentation", () => {
  it("renders the exact record with alert scope, lifecycle and attribution", async () => {
    render(<InvestigationsPage route={caseRoute("rr-1")} navigate={() => undefined} readInvestigations={service()} />);
    expect(await screen.findByText("RR ID: rr-1")).toBeVisible();
    expect(screen.getByText("Recorded lifecycle: Analyzing")).toBeVisible();
    expect(screen.getByText(/RCA target: Deployment\/api-server/)).toBeVisible();
    expect(screen.getByText("HighErrorRate")).toBeVisible();
    expect(screen.getByText("team=platform")).toBeVisible();
    expect(screen.getByText(/operator-a at 2026-12-04T12:00:00Z \(mutation attribution only\)/)).toBeVisible();
    expect(screen.getByText(/Related records: not supplied by this read/)).toBeVisible();
    expect(screen.getByText(new RegExp(INVESTIGATIONS_UPSTREAM_ISSUE))).toBeVisible();
  });

  it("renders a minimal record without inventing optional fields", async () => {
    const minimal: InvestigationCaseRead = {
      status: "ready",
      record: { ...record, operatorAudit: undefined, auditRecorded: undefined, notRecorded: ["operator_audit"], alert: { signalName: "Bare" }, target: {}, phaseProgress: {}, conditions: [], firingTime: undefined, clusterId: undefined, overallPhase: undefined },
      provenance: { source: "remediation-request", observedAt },
    };
    render(<InvestigationsPage route={caseRoute("rr-1")} navigate={() => undefined} readInvestigations={service({ caseRead: () => Promise.resolve(minimal), workspace: () => Promise.resolve({ status: "ready", outcome: "verified", workspace: { sessionName: "is-x" }, provenance: { source: "remediation-request", observedAt } }) })} />);
    expect(await screen.findByText("RR ID: rr-1")).toBeVisible();
    expect(screen.getByText("Recorded lifecycle: Not yet recorded")).toBeVisible();
    expect(screen.getByText("RCA target: Not supplied")).toBeVisible();
    expect(screen.getByText("Bare")).toBeVisible();
    expect(screen.getByText(/Verified existing workspace: is-x/)).toBeVisible();
  });

  it("renders the server's explicit not-recorded markers", async () => {
    const unrecorded: InvestigationCaseRead = {
      status: "ready",
      record: { ...record, operatorAudit: undefined, auditRecorded: undefined, notRecorded: ["operator_audit", "audit_recorded"] },
      provenance: { source: "remediation-request", observedAt },
    };
    render(<InvestigationsPage route={caseRoute("rr-1")} navigate={() => undefined} readInvestigations={service({ caseRead: () => Promise.resolve(unrecorded) })} />);
    expect(await screen.findByText("RR ID: rr-1")).toBeVisible();
    expect(screen.getByText("Mutation audit")).toBeVisible();
    expect(screen.getAllByText("Not recorded").length).toBeGreaterThanOrEqual(3);
  });

  it("withholds all data on a denied or missing direct link", async () => {
    const denied = service({ caseRead: () => Promise.resolve({ status: "forbidden", message: "Capability not granted." }) });
    const { rerender } = render(<InvestigationsPage route={caseRoute("rr-secret")} navigate={() => undefined} readInvestigations={denied} />);
    expect(await screen.findByText("Investigation: Access denied")).toBeVisible();
    expect(screen.queryByText(/RR ID:/)).not.toBeInTheDocument();
    rerender(<InvestigationsPage route={caseRoute("rr-gone")} navigate={() => undefined} readInvestigations={service({ caseRead: () => Promise.resolve({ status: "missing", message: "out of scope" }) })} />);
    await screen.findByText("Investigation: Missing or out of scope");
    expect(screen.queryByText(/RR ID:/)).not.toBeInTheDocument();
  });

  it("keeps the scoped back link to the list", async () => {
    const navigate = vi.fn();
    render(<InvestigationsPage route={caseRoute("rr-1")} navigate={navigate} readInvestigations={service()} />);
    const back = await screen.findByRole("link", { name: "Back to investigations" });
    expect(back).toHaveAttribute("href", "/investigations");
    fireEvent.click(back);
    expect(navigate).toHaveBeenCalledWith("/investigations");
    fireEvent.click(back, { ctrlKey: true });
    expect(navigate).toHaveBeenCalledTimes(1);
  });
});

describe("UT-CONSOLE-171-112: workspace relationship", () => {
  it("renders the open affordance only for a verified relationship", async () => {
    const navigate = vi.fn();
    render(<InvestigationsPage route={caseRoute("rr-1")} navigate={navigate} readInvestigations={service()} />);
    const open = await screen.findByRole("button", { name: "Open existing workspace rr-1" });
    expect(screen.getByText(/Verified existing workspace: is-rr-1/)).toBeVisible();
    fireEvent.click(open);
    expect(navigate).toHaveBeenCalledWith("/investigations/workspace/rr-1");
  });

  it("renders no affordance for unverified and missing outcomes", async () => {
    for (const outcome of ["unverified", "missing"] as const) {
      const { unmount } = render(<InvestigationsPage route={caseRoute("rr-1")} navigate={() => undefined} readInvestigations={service({ workspace: () => Promise.resolve({ status: "ready", outcome, provenance: { source: "remediation-request", observedAt } }) })} />);
      await screen.findByText(/No verified existing-workspace relationship/);
      expect(screen.queryByRole("button", { name: /Open existing workspace/ })).not.toBeInTheDocument();
      unmount();
    }
  });

  it("renders an honest unavailable line when the relationship read fails", async () => {
    render(<InvestigationsPage route={caseRoute("rr-1")} navigate={() => undefined} readInvestigations={service({ workspace: () => Promise.resolve({ status: "unavailable", message: "down" }) })} />);
    expect(await screen.findByText(/Workspace relationship: unavailable/)).toBeVisible();
    expect(screen.queryByRole("button", { name: /Open existing workspace/ })).not.toBeInTheDocument();
  });
});

describe("UT-CONSOLE-171-113: auth lifecycle fencing", () => {
  it("replaces loaded data with the denied state when sign-out starts in another tab", async () => {
    render(<InvestigationsPage route={listRoute} navigate={() => undefined} readInvestigations={service()} />);
    expect(await screen.findByText("Loaded cases: 2")).toBeVisible();
    notifyAuthLifecycleChanged("signout-started");
    expect(await screen.findByText("Investigation: Access denied")).toBeVisible();
    expect(screen.queryByText(/Loaded cases:/)).not.toBeInTheDocument();
  });

  it("refetches on a well-formed revalidate so a principal change replaces retained data", async () => {
    const first = deferred<InvestigationListRead>();
    let attempt = 0;
    const reads: Promise<InvestigationListRead>[] = [first.promise, Promise.resolve({ status: "empty", rows: [], provenance: { source: "remediation-request", observedAt }, hasMore: false })];
    const refetchable: InvestigationsReadService = {
      readList: () => reads[attempt++] ?? Promise.resolve({ status: "unavailable" }),
      readCase: () => Promise.resolve(readyCase),
      readWorkspace: () => Promise.resolve(verifiedWorkspace),
    };
    render(<InvestigationsPage route={listRoute} navigate={() => undefined} readInvestigations={refetchable} />);
    first.resolve(readyList);
    expect(await screen.findByText("Loaded cases: 2")).toBeVisible();
    notifyAuthLifecycleChanged();
    expect(await screen.findByText("Investigation: No results")).toBeVisible();
    expect(attempt).toBe(2);
  });

  it("discards a late outcome from a superseded route", async () => {
    const pending = deferred<InvestigationListRead>();
    const { rerender } = render(<InvestigationsPage route={listRoute} navigate={() => undefined} readInvestigations={service({ list: pending.promise })} />);
    rerender(<InvestigationsPage route={caseRoute("rr-1")} navigate={() => undefined} readInvestigations={service({ list: pending.promise })} />);
    pending.resolve({ status: "ready", rows: [{ id: "rr-stale", name: "rr-stale", namespace: "", alert: { signalName: "x" } }], provenance: { source: "s", observedAt } });
    await screen.findByText("RR ID: rr-1");
    expect(screen.queryByText("rr-stale")).not.toBeInTheDocument();
  });
});

describe("UT-CONSOLE-171-114: clearly-separated fallback", () => {
  it("mounts the synthetic-labeled fixture with the tracker linked, never as live", () => {
    render(<InvestigationsPage route={listRoute} navigate={() => undefined} />);
    expect(screen.getByText(/Live recorded-investigation reads are not wired in this host/)).toBeVisible();
    expect(screen.getByText("Synthetic fixture — read-only; no live investigation or chat")).toBeVisible();
    expect(document.querySelector('[data-live="true"]')).toBeNull();
    const root = document.querySelector('[data-fixture-fallback="true"]');
    expect(root).not.toBeNull();
  });

  it("maps a thrown read to the honest unavailable state (list and case)", async () => {
    const throwing: InvestigationsReadService = {
      readList: () => Promise.reject(new Error("transport")),
      readCase: () => Promise.reject(new Error("transport")),
      readWorkspace: () => Promise.resolve(verifiedWorkspace),
    };
    const { rerender } = render(<InvestigationsPage route={listRoute} navigate={() => undefined} readInvestigations={throwing} />);
    expect(await screen.findByText("The recorded-investigations read failed.")).toBeVisible();
    rerender(<InvestigationsPage route={caseRoute("rr-1")} navigate={() => undefined} readInvestigations={throwing} />);
    expect(await screen.findByText("The recorded-case read failed.")).toBeVisible();
  });
});
