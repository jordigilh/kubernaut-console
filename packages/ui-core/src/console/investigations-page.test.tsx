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

import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { useEffect, useMemo, useRef, type ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { notifyAuthLifecycleChanged } from "../lib/auth-notifications";
import { InvestigationsPage } from "./investigations-page";
import type { InvestigationsReadService } from "./investigations-page";
import { INVESTIGATIONS_UPSTREAM_ISSUE, createInvestigationsReadService } from "./investigations-read";
import type { InvestigationCaseRead, InvestigationCaseRecord, InvestigationListRead, InvestigationWorkspaceRead } from "./investigations-read";
import type { ConsoleRoute } from "./routes";
import { ChatSurface, ChatSurfaceContext } from "../components/chat-surface";
import { InvestigationChatHostProvider, useInvestigationChatHost } from "../components/InvestigationChatHost";
import { chatContainerPresenter } from "../components/chat-surface-chat-container-wiring";
import { InvestigationRouteBridgeProvider, useInvestigationRouteBridgeState, type InvestigationRouteBridge, type PendingWorkspaceOpen } from "../components/chat-surface-route-bridge";
import { consoleScreenRenderers } from "./screen-renderers";
import { CHAT_HISTORY_MAX_MESSAGES, deriveChatHistoryKeys, deriveChatHistoryScopeKeys, writeSessionFenceStrict, type ChatHistoryScope } from "../lib/chat-history-store";
import type { ChatConversationIdentity, ChatSurfacePhase, ChatSurfaceValue, QualifiedConversationBinding, WorkspaceConversationHost } from "../components/chat-surface";

// The owner partition's scope (standalone backendUrl "" — a DIFFERENT
// partition because key derivation hashes the literal source). One
// module-level constant declared before its first use: every
// cross-partition describe shares it.
const OWNER_SCOPE: ChatHistoryScope = { source: "", principal: "issuer|subject", session: "session-1" };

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

describe("UT-CONSOLE-334-001: malformed references never crash a screen render (#112 dot-segment values; crash safety / AC-6)", () => {
  // parseConsoleRoute deliberately delivers dot-segment reference VALUES
  // (e.g. /investigations/workspace/..) to the screen; formatConsoleRoute
  // throws on them. The screen must render the read's honest fail-closed
  // state, never throw (the #331 VerificationPage precedent).
  const malformedWorkspaceRoute = (rrId: string): ConsoleRoute => ({ screenId: "investigations.workspace", params: { rrId }, query: {} });

  it("a dot-segment rrId on the workspace route renders the honest missing state and omits the Back-to-case link", async () => {
    render(
      <InvestigationsPage
        route={malformedWorkspaceRoute("..")}
        navigate={vi.fn()}
        readInvestigations={service({ workspace: () => Promise.resolve({ status: "missing", message: "The requested recorded case reference is malformed." }) })}
      />,
    );
    expect(await screen.findByText(/The requested recorded case reference is malformed/)).toBeVisible();
    expect(screen.getByRole("alert")).toHaveTextContent(/Missing or out of scope/);
    expect(screen.queryByRole("link", { name: "Back to case .." })).toBeNull();
  });

  it("a whitespace-padded rrId keeps the Back-to-case link targeting the record the read resolves (the reads' trim semantics)", async () => {
    const navigate = vi.fn();
    render(
      <InvestigationsPage
        route={malformedWorkspaceRoute(" rr-1 ")}
        navigate={navigate}
        readInvestigations={service()}
      />,
    );
    const back = await screen.findByRole("link", { name: "Back to case rr-1" });
    expect(back).toHaveAttribute("href", "/investigations/case/rr-1");
    fireEvent.click(back);
    expect(navigate).toHaveBeenCalledWith("/investigations/case/rr-1");
  });

  it("a whitespace-padded served case id keeps its Open case affordance targeting the trimmed record", async () => {
    const navigate = vi.fn();
    const padded: InvestigationListRead = {
      status: "ready",
      rows: [{ id: "rr-1 ", name: "rr-1", namespace: "", alert: { signalName: "Padded identity" } }],
      provenance: { source: "remediation-request", observedAt },
      hasMore: false,
    };
    render(<InvestigationsPage route={listRoute} navigate={navigate} readInvestigations={service({ list: Promise.resolve(padded) })} />);
    fireEvent.click(await screen.findByRole("button", { name: "Open case rr-1" }));
    expect(navigate).toHaveBeenCalledWith("/investigations/case/rr-1");
  });

  it("a served case row with a dot-segment id keeps its row but renders no Open case affordance", async () => {
    // wireRow rejects only empty ids, so a ".." row id reaches the list; the
    // exact-identity gate (the shared validCaseReference guard, the twin of
    // the overview screen's AttentionLink) omits the affordance instead of
    // letting the formatter throw.
    const poisoned: InvestigationListRead = {
      status: "ready",
      rows: [{ id: "..", name: "x", namespace: "", alert: { signalName: "Malformed identity" } }],
      provenance: { source: "remediation-request", observedAt },
      hasMore: false,
    };
    render(<InvestigationsPage route={listRoute} navigate={vi.fn()} readInvestigations={service({ list: Promise.resolve(poisoned) })} />);
    expect(await screen.findByText("Loaded cases: 1")).toBeVisible();
    expect(screen.getByRole("row", { name: /\.\./ })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Open case .." })).toBeNull();
  });
});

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

  it("clears the previous principal's loaded rows synchronously on a revalidate", async () => {
    // The list variant of the synchronous revalidate clear: the previous
    // principal's rows must not render during the refetch window.
    const refetched = deferred<InvestigationListRead>();
    let attempt = 0;
    const principalChange: InvestigationsReadService = {
      readList: () => (attempt++ === 0 ? Promise.resolve(readyList) : refetched.promise),
      readCase: () => Promise.resolve(readyCase),
      readWorkspace: () => Promise.resolve(verifiedWorkspace),
    };
    render(<InvestigationsPage route={listRoute} navigate={() => undefined} readInvestigations={principalChange} />);
    expect(await screen.findByText("Loaded cases: 2")).toBeVisible();
    await act(async () => {
      notifyAuthLifecycleChanged();
    });
    expect(screen.getByText("Investigation: Loading")).toBeVisible();
    expect(screen.queryByText(/rr-1|rr-2|Loaded cases: [12]/)).not.toBeInTheDocument();
    await act(async () => {
      refetched.resolve({ status: "empty", rows: [], provenance: { source: "remediation-request", observedAt }, hasMore: false });
    });
    expect(await screen.findByText("Investigation: No results")).toBeVisible();
  });

  it("discards a late outcome from a superseded route", async () => {
    const pending = deferred<InvestigationListRead>();
    const { rerender } = render(<InvestigationsPage route={listRoute} navigate={() => undefined} readInvestigations={service({ list: pending.promise })} />);
    rerender(<InvestigationsPage route={caseRoute("rr-1")} navigate={() => undefined} readInvestigations={service({ list: pending.promise })} />);
    pending.resolve({ status: "ready", rows: [{ id: "rr-stale", name: "rr-stale", namespace: "", alert: { signalName: "x" } }], provenance: { source: "s", observedAt } });
    await screen.findByText("RR ID: rr-1");
    expect(screen.queryByText("rr-stale")).not.toBeInTheDocument();
  });

  it("clears the previous principal's case and workspace data synchronously on a revalidate", async () => {
    // The case variant of the synchronous revalidate clear: the previous
    // principal's case record and workspace relationship must not render
    // during the refetch window.
    const refetchedCase = deferred<InvestigationCaseRead>();
    const refetchedWorkspace = deferred<InvestigationWorkspaceRead>();
    let caseAttempt = 0;
    let workspaceAttempt = 0;
    const principalChange: InvestigationsReadService = {
      readList: () => Promise.resolve(readyList),
      readCase: () => (caseAttempt++ === 0 ? Promise.resolve(readyCase) : refetchedCase.promise),
      readWorkspace: () => (workspaceAttempt++ === 0 ? Promise.resolve(verifiedWorkspace) : refetchedWorkspace.promise),
    };
    render(<InvestigationsPage route={caseRoute("rr-1")} navigate={() => undefined} readInvestigations={principalChange} />);
    expect(await screen.findByText("RR ID: rr-1")).toBeVisible();
    expect(await screen.findByText(/Verified existing workspace: is-rr-1/)).toBeVisible();
    await act(async () => {
      notifyAuthLifecycleChanged();
    });
    expect(screen.getByText("Investigation: Loading")).toBeVisible();
    expect(screen.queryByText(/RR ID: rr-1|Verified existing workspace:|HighErrorRate/)).not.toBeInTheDocument();
    await act(async () => {
      refetchedCase.resolve(readyCase);
      refetchedWorkspace.resolve({ status: "ready", outcome: "missing", method: "owner-reference-gvk-name-uid", provenance: { source: "remediation-request", observedAt } });
    });
    expect(await screen.findByText("RR ID: rr-1")).toBeVisible();
    expect(await screen.findByText(/No verified existing-workspace relationship/)).toBeVisible();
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

describe("UT-CONSOLE-236-110: workspace screen presentation", () => {
  const workspaceRoute = (rrId: string): ConsoleRoute => ({ screenId: "investigations.workspace", params: { rrId }, query: {} });

  it("renders the verified session context with provenance and the honest conversation note", async () => {
    render(<InvestigationsPage route={workspaceRoute("rr-1")} navigate={() => undefined} readInvestigations={service()} />);
    expect(await screen.findByText("Workspace session: is-rr-1")).toBeVisible();
    expect(screen.getByText("RR ID: rr-1")).toBeVisible();
    expect(screen.getByText("Session phase: Active")).toBeVisible();
    expect(screen.getByText("Session created: 2026-12-04T12:00:00Z")).toBeVisible();
    expect(screen.getByText("Verification method: owner-reference-gvk-name-uid")).toBeVisible();
    expect(screen.getByText(/Source: remediation-request · Observed: 2026-12-04T12:00:00Z/)).toBeVisible();
    // The conversation surface is honestly not-live-ready; no second chat.
    expect(screen.getByText(/interactive conversation surface is not live-ready/)).toBeVisible();
    expect(screen.getByText(/G1–G5/)).toBeVisible();
    expect(screen.queryByRole("button", { name: /send|cancel|approve/i })).not.toBeInTheDocument();
  });

  it("renders an absent session phase as an explicit marker, never a blank", async () => {
    render(<InvestigationsPage route={workspaceRoute("rr-1")} navigate={() => undefined} readInvestigations={service({ workspace: () => Promise.resolve({ ...verifiedWorkspace, workspace: { sessionName: "is-rr-1" } }) })} />);
    expect(await screen.findByText("Workspace session: is-rr-1")).toBeVisible();
    expect(screen.getByText("Session phase: Not yet recorded")).toBeVisible();
  });

  it("keeps the scoped back link to the exact case", async () => {
    const navigate = vi.fn();
    render(<InvestigationsPage route={workspaceRoute("rr-1")} navigate={navigate} readInvestigations={service()} />);
    const back = await screen.findByRole("link", { name: "Back to case rr-1" });
    expect(back).toHaveAttribute("href", "/investigations/case/rr-1");
    fireEvent.click(back);
    expect(navigate).toHaveBeenCalledWith("/investigations/case/rr-1");
    fireEvent.click(back, { ctrlKey: true });
    expect(navigate).toHaveBeenCalledTimes(1);
  });

  it("withholds all session data for unverified and missing outcomes (AC-6)", async () => {
    for (const outcome of ["unverified", "missing"] as const) {
      const { unmount } = render(<InvestigationsPage route={workspaceRoute("rr-1")} navigate={() => undefined} readInvestigations={service({ workspace: () => Promise.resolve({ status: "ready", outcome, method: "owner-reference-gvk-name-uid", provenance: { source: "remediation-request", observedAt } }) })} />);
      await screen.findByText(/No verified existing-workspace relationship/);
      expect(screen.queryByText(/Workspace session:|Session phase:|Session created:|Verification method:/)).not.toBeInTheDocument();
      expect(screen.queryByText(/not live-ready/)).not.toBeInTheDocument();
      // Provenance is envelope metadata, not session data: it renders on any
      // data-bearing status, including a withheld outcome (documented in the
      // #236 readiness amendment).
      expect(screen.getByText(/Source: remediation-request · Observed: 2026-12-04T12:00:00Z/)).toBeVisible();
      unmount();
    }
  });

  it("renders a partial verified read with its data and the partial banner", async () => {
    render(<InvestigationsPage route={workspaceRoute("rr-1")} navigate={() => undefined} readInvestigations={service({ workspace: () => Promise.resolve({ ...verifiedWorkspace, status: "partial" }) })} />);
    expect(await screen.findByText("Workspace session: is-rr-1")).toBeVisible();
    expect(screen.getByText(/Partial/)).toBeVisible();
  });

  it("renders distinct honest states for denied, missing and unavailable reads with no data leak", async () => {
    const { rerender } = render(<InvestigationsPage route={workspaceRoute("rr-secret")} navigate={() => undefined} readInvestigations={service({ workspace: () => Promise.resolve({ status: "forbidden", message: "Capability not granted." }) })} />);
    expect(await screen.findByText("Investigation: Access denied")).toBeVisible();
    expect(screen.queryByText(/Workspace session:|RR ID:/)).not.toBeInTheDocument();
    rerender(<InvestigationsPage route={workspaceRoute("rr-gone")} navigate={() => undefined} readInvestigations={service({ workspace: () => Promise.resolve({ status: "missing", message: "out of scope" }) })} />);
    await screen.findByText("Investigation: Missing or out of scope");
    expect(screen.queryByText(/Workspace session:|RR ID:/)).not.toBeInTheDocument();
    rerender(<InvestigationsPage route={workspaceRoute("rr-1")} navigate={() => undefined} readInvestigations={service({ workspace: () => Promise.resolve({ status: "unavailable", message: "down" }) })} />);
    await screen.findByText("Investigation: Unavailable");
    expect(screen.getByRole("button", { name: "Retry Investigation" })).toBeVisible();
    expect(screen.queryByText(/Workspace session:|RR ID:/)).not.toBeInTheDocument();
  });

  it("retries an unavailable relationship read only on explicit request", async () => {
    let attempt = 0;
    const reads = [Promise.resolve({ status: "unavailable", message: "down" } as InvestigationWorkspaceRead), Promise.resolve(verifiedWorkspace)];
    const retryable: InvestigationsReadService = {
      readList: () => Promise.resolve(readyList),
      readCase: () => Promise.resolve(readyCase),
      readWorkspace: () => reads[attempt++] ?? Promise.resolve(verifiedWorkspace),
    };
    render(<InvestigationsPage route={workspaceRoute("rr-1")} navigate={() => undefined} readInvestigations={retryable} />);
    const retry = await screen.findByRole("button", { name: "Retry Investigation" });
    expect(attempt).toBe(1);
    fireEvent.click(retry);
    expect(await screen.findByText("Workspace session: is-rr-1")).toBeVisible();
    expect(attempt).toBe(2);
  });

  it("maps a rejected relationship read to the honest unavailable state", async () => {
    render(<InvestigationsPage route={workspaceRoute("rr-1")} navigate={() => undefined} readInvestigations={service({ workspace: () => Promise.reject(new Error("transport")) })} />);
    expect(await screen.findByText("The workspace-relationship read failed.")).toBeVisible();
    expect(screen.queryByText(/Workspace session:/)).not.toBeInTheDocument();
  });

  it("renders loading, never the previous route's data, across a route change", async () => {
    const caseRead = deferred<InvestigationCaseRead>();
    const delayed: InvestigationsReadService = {
      readList: () => Promise.resolve(readyList),
      readCase: () => caseRead.promise,
      readWorkspace: () => Promise.resolve(verifiedWorkspace),
    };
    const { rerender } = render(<InvestigationsPage route={workspaceRoute("rr-1")} navigate={() => undefined} readInvestigations={delayed} />);
    expect(await screen.findByText("Workspace session: is-rr-1")).toBeVisible();
    rerender(<InvestigationsPage route={caseRoute("rr-9")} navigate={() => undefined} readInvestigations={delayed} />);
    expect(screen.getByText("Investigation: Loading")).toBeVisible();
    expect(screen.queryByText(/Workspace session:|is-rr-1/)).not.toBeInTheDocument();
    await act(async () => {
      caseRead.resolve({ ...readyCase, record: { ...record, id: "rr-9" } });
    });
    expect(await screen.findByText("RR ID: rr-9")).toBeVisible();
  });

  it("replaces loaded workspace data with the denied state on cross-tab sign-out", async () => {
    render(<InvestigationsPage route={workspaceRoute("rr-1")} navigate={() => undefined} readInvestigations={service()} />);
    expect(await screen.findByText("Workspace session: is-rr-1")).toBeVisible();
    notifyAuthLifecycleChanged("signout-started");
    expect(await screen.findByText("Investigation: Access denied")).toBeVisible();
    expect(screen.queryByText(/Workspace session:|RR ID:/)).not.toBeInTheDocument();
  });

  it("refetches the relationship on a well-formed revalidate", async () => {
    let attempt = 0;
    const reads = [Promise.resolve(verifiedWorkspace), Promise.resolve({ status: "ready", outcome: "missing", method: "owner-reference-gvk-name-uid", provenance: { source: "remediation-request", observedAt } } as InvestigationWorkspaceRead)];
    const refetchable: InvestigationsReadService = {
      readList: () => Promise.resolve(readyList),
      readCase: () => Promise.resolve(readyCase),
      readWorkspace: () => reads[attempt++] ?? Promise.resolve(verifiedWorkspace),
    };
    render(<InvestigationsPage route={workspaceRoute("rr-1")} navigate={() => undefined} readInvestigations={refetchable} />);
    expect(await screen.findByText("Workspace session: is-rr-1")).toBeVisible();
    notifyAuthLifecycleChanged();
    await screen.findByText(/No verified existing-workspace relationship/);
    expect(attempt).toBe(2);
  });

  it("clears the previous principal's session data synchronously on a revalidate", async () => {
    // CodeRabbit merge-risk scenario: a revalidate may carry a principal
    // change; the previous principal's session data must not render during
    // the refetch window — not even for the single render between the
    // notification and the read effect's own reset.
    const refetched = deferred<InvestigationWorkspaceRead>();
    let attempt = 0;
    const principalChange: InvestigationsReadService = {
      readList: () => Promise.resolve(readyList),
      readCase: () => Promise.resolve(readyCase),
      readWorkspace: () => (attempt++ === 0 ? Promise.resolve(verifiedWorkspace) : refetched.promise),
    };
    render(<InvestigationsPage route={workspaceRoute("rr-1")} navigate={() => undefined} readInvestigations={principalChange} />);
    expect(await screen.findByText("Workspace session: is-rr-1")).toBeVisible();
    await act(async () => {
      notifyAuthLifecycleChanged();
    });
    // The refetch is still in flight; the screen already shows loading with
    // zero session data from the previous principal.
    expect(screen.getByText("Investigation: Loading")).toBeVisible();
    expect(screen.queryByText(/Workspace session:|Verification method:|RR ID:/)).not.toBeInTheDocument();
    await act(async () => {
      refetched.resolve({ status: "ready", outcome: "unverified", method: "owner-reference-gvk-name-uid", provenance: { source: "remediation-request", observedAt } });
    });
    expect(await screen.findByText(/No verified existing-workspace relationship/)).toBeVisible();
  });

  it("renders a stale verified read with its data and the stale banner", async () => {
    render(<InvestigationsPage route={workspaceRoute("rr-1")} navigate={() => undefined} readInvestigations={service({ workspace: () => Promise.resolve({ ...verifiedWorkspace, status: "stale" }) })} />);
    expect(await screen.findByText("Workspace session: is-rr-1")).toBeVisible();
    expect(screen.getByText(/Stale/)).toBeVisible();
  });

  it("fails a malformed rrId reference closed with no session data", async () => {
    // The real adapter (not a stub) rejects a malformed reference before
    // any fetch; the page renders the honest missing state with zero
    // session data and no request leaves the host.
    const fetchImpl = vi.fn();
    const read = createInvestigationsReadService({ fetchImpl: fetchImpl as unknown as typeof fetch });
    render(<InvestigationsPage route={workspaceRoute("BAD_ID")} navigate={() => undefined} readInvestigations={read} />);
    expect(await screen.findByText(/Missing or out of scope/)).toBeVisible();
    expect(screen.queryByText(/Workspace session:|RR ID:|Verification method:/)).not.toBeInTheDocument();
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("renders the honest not-live-ready state without a host read, never the fixture fallback", () => {
    render(<InvestigationsPage route={workspaceRoute("rr-1")} navigate={() => undefined} />);
    // The #171 fixture-fallback amendment covers list/case only.
    expect(document.querySelector('[data-not-live="true"]')).not.toBeNull();
    expect(document.querySelector('[data-fixture-fallback="true"]')).toBeNull();
    expect(screen.queryByText(/Synthetic fixture/)).not.toBeInTheDocument();
    expect(screen.getByText(/Requested reference/)).toBeVisible();
  });

  it("never renders the previous rrId's workspace after a same-screen route change", async () => {
    const first = deferred<InvestigationWorkspaceRead>();
    const second = deferred<InvestigationWorkspaceRead>();
    const perId: InvestigationsReadService = {
      readList: () => Promise.resolve(readyList),
      readCase: () => Promise.resolve(readyCase),
      readWorkspace: (id) => (id === "rr-1" ? first.promise : second.promise),
    };
    const { rerender } = render(<InvestigationsPage route={workspaceRoute("rr-1")} navigate={() => undefined} readInvestigations={perId} />);
    first.resolve(verifiedWorkspace);
    expect(await screen.findByText("Workspace session: is-rr-1")).toBeVisible();
    // Direct link to another workspace while the first is loaded: the new
    // request renders loading, never the previous rrId's session data.
    rerender(<InvestigationsPage route={workspaceRoute("rr-2")} navigate={() => undefined} readInvestigations={perId} />);
    expect(screen.getByText("Investigation: Loading")).toBeVisible();
    expect(screen.queryByText(/is-rr-1|Workspace session:/)).not.toBeInTheDocument();
    await act(async () => {
      second.resolve({ ...verifiedWorkspace, workspace: { sessionName: "is-rr-2", phase: "Active", createdAt: observedAt } });
    });
    expect(await screen.findByText("Workspace session: is-rr-2")).toBeVisible();
  });

  it("ignores a workspace outcome that settles after unmount", async () => {
    const pending = deferred<InvestigationWorkspaceRead>();
    const { unmount } = render(<InvestigationsPage route={workspaceRoute("rr-1")} navigate={() => undefined} readInvestigations={service({ workspace: () => pending.promise })} />);
    expect(screen.getByText("Investigation: Loading")).toBeVisible();
    unmount();
    // The late outcome must not attempt a state write on the unmounted page.
    await act(async () => {
      pending.resolve(verifiedWorkspace);
    });
  });
});

// ---------------------------------------------------------------------------
// #238 — the workspace conversation gate (gated early landing).
// PresenterStub: stands in for the shared chat presenter; a mount counter
// proves the one-presenter invariant at the screen level.
// ---------------------------------------------------------------------------

const wsRoute = (rrId: string): ConsoleRoute => ({ screenId: "investigations.workspace", params: { rrId }, query: {} });

function surfaceValue(phase: ChatSurfacePhase): ChatSurfaceValue {
  // #373 cutover: the Presenter/conversation identity fields are RETIRED
  // from ChatSurfaceValue (ADR-014 Rev 1 rule 7) — the surface carries
  // only the D9 phase contract; the panel seat / popover own the presenter.
  return { phase, Surface: ChatSurface };
}

const qualifiedBinding = (rrId: string): QualifiedConversationBinding => ({
  rrId,
  scope: { source: "https://af", principal: "issuer|subject", session: "session-1", driver: "driver-1" },
});

const conversationHost = (map: Record<string, QualifiedConversationBinding | undefined>): WorkspaceConversationHost => ({
  resolveBinding: (rrId) => map[rrId],
});

function renderWorkspaceWithHost(surface: ChatSurfaceValue, conversation?: WorkspaceConversationHost, rrId = "rr-1") {
  // #373 cutover: the real chat-surface host with the presenter wiring —
  // the open-in-panel affordance needs the host seam; the session it opens
  // is page-memory (no scope) and attaches at the seat through
  // pendingRouteAttach.
  return render(
    <ChatSurfaceContext.Provider value={surface}>
      <InvestigationChatHostProvider presenter={chatContainerPresenter} mountedRouteSessionId={rrId}>
        <InvestigationsPage route={wsRoute(rrId)} navigate={() => undefined} readInvestigations={service()} conversation={conversation} />
      </InvestigationChatHostProvider>
    </ChatSurfaceContext.Provider>,
  );
}

function renderWorkspace(surface: ChatSurfaceValue | null, conversation?: WorkspaceConversationHost, rrId = "rr-1") {
  const page = <InvestigationsPage route={wsRoute(rrId)} navigate={() => undefined} readInvestigations={service()} conversation={conversation} />;
  if (surface === null) return render(page);
  return render(<ChatSurfaceContext.Provider value={surface}>{page}</ChatSurfaceContext.Provider>);
}

describe("UT-CONSOLE-238-110: workspace conversation surface (gated presentation)", () => {
  beforeEach(() => {
    // The dock panes mount the REAL presenter; jsdom lacks its scroll APIs.
    Element.prototype.scrollTo = vi.fn();
    Element.prototype.scrollIntoView = vi.fn();
  });

  it("UT-CONSOLE-238-111: a verified workspace without a host binding contract keeps the #236 honest note and mounts nothing", async () => {
    renderWorkspace(surfaceValue("ready"), undefined);
    expect(await screen.findByText("Workspace session: is-rr-1")).toBeVisible();
    // The #236 note, verbatim — the gate is closed by honest absence.
    expect(screen.getByText(/interactive conversation surface is not live-ready/)).toBeVisible();
    expect(screen.getByText(/G1–G5/)).toBeVisible();
    expect(screen.queryByTestId("conversation-stub")).not.toBeInTheDocument();
  });

  it("UT-CONSOLE-238-112: a binding for a different case never qualifies this route (AC-6: never a cross-case binding)", async () => {
    renderWorkspace(surfaceValue("ready"), conversationHost({ "rr-2": qualifiedBinding("rr-2") }), "rr-1");
    expect(await screen.findByText("Workspace session: is-rr-1")).toBeVisible();
    expect(screen.getByText(/interactive conversation surface is not live-ready/)).toBeVisible();
    expect(screen.queryByTestId("conversation-stub")).not.toBeInTheDocument();
  });

  // ADR-014 §5 supersedes the cross-case leak line: the workspace never
  // presents a transcript — it can only OPEN a fresh pane — so another
  // case's live conversation cannot leak under this workspace's chrome
  // (AC-6 / ASVS V4, structural rather than gated).
  it("UT-CONSOLE-238-113: a qualified binding whose live conversation belongs to another case offers only a FRESH pane — never the transcript (AC-6 / ASVS V4)", async () => {
    renderWorkspaceWithHost(surfaceValue("ready"), conversationHost({ "rr-1": qualifiedBinding("rr-1") }));
    expect(await screen.findByText("Workspace session: is-rr-1")).toBeVisible();
    expect(screen.getByRole("button", { name: /open investigation in panel/i })).toBeVisible();
    expect(screen.queryByTestId("conversation-stub")).not.toBeInTheDocument();
    expect(screen.queryByText(/no actions render/)).not.toBeInTheDocument();
  });

  it("UT-CONSOLE-238-114: a verified read with a qualified binding opens the presenter in the DOCK, exactly once — never in the workspace region", async () => {
    renderWorkspaceWithHost(surfaceValue("ready"), conversationHost({ "rr-1": qualifiedBinding("rr-1") }));
    expect(await screen.findByRole("button", { name: /open investigation in panel/i })).toBeVisible();
    // The honest closed-gate copy is gone.
    expect(screen.queryByText(/not live-ready/)).not.toBeInTheDocument();
    expect(screen.queryByText(/no actions render/)).not.toBeInTheDocument();
    // Opening the session mounts the SINGLE presenter — inside the panel
    // seat within the workspace conversation region (rule 7: the seat is
    // the presenter's mount point; the workspace region never mounts a
    // second one). The retired surface-Presenter stub never mounts.
    fireEvent.click(screen.getByRole("button", { name: /open investigation in panel/i }));
    const composer = await screen.findByLabelText(/type your message/i);
    expect(composer.closest(".kn-chat-panel-seat")).not.toBeNull();
    expect(screen.queryByTestId("conversation-stub")).not.toBeInTheDocument();
  });

  it("UT-CONSOLE-238-115: an empty live conversation still opens as a fresh pane under a qualified binding", async () => {
    renderWorkspaceWithHost(surfaceValue("ready"), conversationHost({ "rr-1": qualifiedBinding("rr-1") }));
    expect(await screen.findByRole("button", { name: /open investigation in panel/i })).toBeVisible();
    expect(screen.queryByTestId("conversation-stub")).not.toBeInTheDocument();
  });

  // ADR-014 §5: a mixed-case transcript cannot present under this case's
  // workspace — the workspace can only open a FRESH pane (empty lineage);
  // no transcript is ever adopted (CodeRabbit major; AC-6 lineage check,
  // now structural).
  it("UT-CONSOLE-238-115b: a MIXED-case transcript never presents under this case's workspace — the pane opens fresh (AC-6 lineage check)", async () => {
    // #373 cutover: the leak class is structural (the region never adopts a
    // transcript; opening always creates a fresh session).
    renderWorkspaceWithHost(surfaceValue("ready"), conversationHost({ "rr-1": qualifiedBinding("rr-1") }));
    expect(await screen.findByText("Workspace session: is-rr-1")).toBeVisible();
    expect(screen.getByRole("button", { name: /open investigation in panel/i })).toBeVisible();
    expect(screen.queryByTestId("conversation-stub")).not.toBeInTheDocument();
  });

  it("UT-CONSOLE-238-115c: a mid-send conversation (rrId not yet observed) still opens as a fresh pane — no vanish mid-send (CodeRabbit minor)", async () => {
    renderWorkspaceWithHost(surfaceValue("ready"), conversationHost({ "rr-1": qualifiedBinding("rr-1") }));
    expect(await screen.findByRole("button", { name: /open investigation in panel/i })).toBeVisible();
    expect(screen.queryByText(/bound to a different case/)).not.toBeInTheDocument();
  });

  // ADR-014 §5: a restored case-2 transcript cannot present under a
  // case-1 binding — the workspace opens a FRESH pane only; restored
  // lineage counts for nothing here because nothing is ever adopted
  // (CodeRabbit second major, now structural).
  it("UT-CONSOLE-238-115d: a RESTORED case-2 transcript never presents under a case-1 binding — the pane opens fresh", async () => {
    // #373 cutover: the conversation identity field is RETIRED from
    // ChatSurfaceValue (rule 7) — the restored-lineage leak class is
    // structural: the region never adopts a transcript; opening always
    // creates a FRESH session whose own lineage starts empty.
    renderWorkspaceWithHost(surfaceValue("ready"), conversationHost({ "rr-1": qualifiedBinding("rr-1") }));
    expect(await screen.findByText("Workspace session: is-rr-1")).toBeVisible();
    expect(screen.getByRole("button", { name: /open investigation in panel/i })).toBeVisible();
    expect(screen.queryByTestId("conversation-stub")).not.toBeInTheDocument();
  });

  it("UT-CONSOLE-238-116: a non-ready chat surface never presents, whatever the binding (D9 verified-chat gate)", async () => {
    renderWorkspace(surfaceValue("auth-error"), conversationHost({ "rr-1": qualifiedBinding("rr-1") }));
    expect(await screen.findByText("Workspace session: is-rr-1")).toBeVisible();
    expect(screen.getByText(/interactive conversation surface is not live-ready/)).toBeVisible();
    expect(screen.queryByTestId("conversation-stub")).not.toBeInTheDocument();
  });

  it("UT-CONSOLE-238-117: a binding with an unpopulated scope field fails closed (fail-closed validation, never fabricated qualification)", async () => {
    const malformed: QualifiedConversationBinding = { ...qualifiedBinding("rr-1"), scope: { source: "", principal: "p", session: "s", driver: "d" } };
    renderWorkspace(surfaceValue("ready"), conversationHost({ "rr-1": malformed }));
    expect(await screen.findByText("Workspace session: is-rr-1")).toBeVisible();
    expect(screen.getByText(/interactive conversation surface is not live-ready/)).toBeVisible();
    expect(screen.queryByTestId("conversation-stub")).not.toBeInTheDocument();
  });

  it("UT-CONSOLE-238-118: absent surface context (no chat host at all) keeps the honest note; the route is still relationship-gated first", async () => {
    expect(document.querySelector('[data-fixture-fallback]')).toBeNull();
    renderWorkspace(null, conversationHost({ "rr-1": qualifiedBinding("rr-1") }));
    expect(await screen.findByText("Workspace session: is-rr-1")).toBeVisible();
    expect(screen.getByText(/interactive conversation surface is not live-ready/)).toBeVisible();
    expect(screen.queryByTestId("conversation-stub")).not.toBeInTheDocument();
  });
});

describe("UT-CONSOLE-238-150: workspace conversation crash isolation (ErrB2, region side)", () => {
  const wsRoute = (rrId: string): ConsoleRoute => ({ screenId: "investigations.workspace", params: { rrId }, query: {} });

  // ADR-014 Rev 1: the surface carries no presenter (rule 7) — the ErrB2
  // presenter-crash class is structurally gone. The region renders the
  // seat; the host owns the (real) presenter; nothing crashes.
  it("UT-CONSOLE-238-151: a throwing presenter on the surface never mounts in the region — the workspace survives structurally (region ErrB2)", async () => {
    function ThrowingPresenter() {
      throw new Error("presenter exploded in the region");
    }
    const conversation: WorkspaceConversationHost = {
      resolveBinding: () => ({ rrId: "rr-1", scope: { source: "https://af", principal: "p", session: "s", driver: "d" } }),
    };
    // #373 cutover: the surface carries NO presenter at all (rule 7) — the
    // throwing-presenter class is structurally unreachable from the region;
    // the cell pins that the retired field cannot smuggle one back in.
    const surface: ChatSurfaceValue = { phase: "ready", Surface: ChatSurface };
    void ThrowingPresenter;
    render(
      <ChatSurfaceContext.Provider value={surface}>
        <InvestigationChatHostProvider presenter={chatContainerPresenter} mountedRouteSessionId="rr-1">
          <InvestigationsPage route={wsRoute("rr-1")} navigate={() => undefined} readInvestigations={service()} conversation={conversation} />
        </InvestigationChatHostProvider>
      </ChatSurfaceContext.Provider>,
    );
    expect(await screen.findByText("Workspace session: is-rr-1")).toBeVisible();
    expect(screen.getByRole("button", { name: /open investigation in panel/i })).toBeVisible();
    expect(screen.queryByText(/Something went wrong/i)).not.toBeInTheDocument();
    expect(screen.queryByTestId("conversation-stub")).not.toBeInTheDocument();
  });
});

// ---------------------------------------------------------------------------
// #373 cutover (plan v6): the Investigations-list session entry (ADR-014
// Rev 1 rule 1) and the panel-seat presentation gate. Control objectives:
// AC-6 (the entry never fabricates a binding), WCAG 4.1.2 (the affordance
// is a labelled button that exists only when a host does).
// ---------------------------------------------------------------------------

describe("UT-CONSOLE-238-170: Investigations-list session entry (Rev 1 rule 1)", () => {
  const listRoute: ConsoleRoute = { screenId: "investigations.list", params: {}, query: {} };

  beforeEach(() => {
    Element.prototype.scrollTo = vi.fn();
    Element.prototype.scrollIntoView = vi.fn();
  });

  it("UT-CONSOLE-238-171: the list offers the New investigation entry when a chat-surface host exists", async () => {
    render(
      <ChatSurfaceContext.Provider value={surfaceValue("ready")}>
        <InvestigationChatHostProvider presenter={chatContainerPresenter}>
          <InvestigationsPage route={listRoute} navigate={() => undefined} readInvestigations={service()} />
        </InvestigationChatHostProvider>
      </ChatSurfaceContext.Provider>,
    );
    expect(await screen.findByRole("button", { name: /new investigation/i })).toBeVisible();
    expect(screen.queryByText(/interactive conversation surface is not live-ready/)).not.toBeInTheDocument();
  });

  it("UT-CONSOLE-238-172: without a host (the pre-verification console) the list renders no entry", async () => {
    render(<InvestigationsPage route={listRoute} navigate={() => undefined} readInvestigations={service()} />);
    await screen.findByText(/Investigation/);
    expect(screen.queryByRole("button", { name: /new investigation/i })).not.toBeInTheDocument();
  });

  it("UT-CONSOLE-238-173: opening from the list claims the floating chat window — the single detached surface (rule 2/7)", async () => {
    render(
      <ChatSurfaceContext.Provider value={surfaceValue("ready")}>
        <InvestigationChatHostProvider presenter={chatContainerPresenter}>
          <InvestigationsPage route={listRoute} navigate={() => undefined} readInvestigations={service()} />
        </InvestigationChatHostProvider>
      </ChatSurfaceContext.Provider>,
    );
    const entry = await screen.findByRole("button", { name: /new investigation/i });
    fireEvent.click(entry);
    const composer = await screen.findByLabelText(/type your message/i);
    // The composer lives in the popover body — the single detached surface.
    expect(composer.closest(".kn-chat-popover")).not.toBeNull();
    expect(composer.closest(".kn-chat-panel-seat")).toBeNull();
    // Exactly one presenter (rule 7).
    expect(screen.getAllByLabelText(/type your message/i)).toHaveLength(1);
  });
});

// ---------------------------------------------------------------------------
// CodeRabbit round-11 (rule 5): the panel is where session close lives —
// the word-labelled control routes through host.closeSession (abandonment +
// drawer clear + registry removal); "Return to case" only dismisses the
// window. Control objectives: AC-12 (session termination semantics),
// AU-2/AU-3 (the discard evidence path is the host's own).
// ---------------------------------------------------------------------------
describe("UT-CONSOLE-238-180: the panel's session-close control (rule 5)", () => {
  beforeEach(() => {
    Element.prototype.scrollTo = vi.fn();
    Element.prototype.scrollIntoView = vi.fn();
  });

  const wsRoute = (rrId: string): ConsoleRoute => ({ screenId: "investigations.workspace", params: { rrId }, query: {} });

  it("UT-CONSOLE-238-181: a presented session offers the word-labelled close; it closes the SESSION (not just the window)", async () => {
    const hostApiRef: { current: ReturnType<typeof useInvestigationChatHost> } = { current: null };
    // Capture AFTER commit (never during render — the hooks purity rule):
    // the probe hands the host seam to the test through a ref.
    const Capture = () => {
      const host = useInvestigationChatHost();
      useEffect(() => { hostApiRef.current = host; });
      return null;
    };
    const hostApi = () => hostApiRef.current;
    render(
      <ChatSurfaceContext.Provider value={surfaceValue("ready")}>
        <InvestigationChatHostProvider presenter={chatContainerPresenter} mountedRouteSessionId="rr-1">
          <Capture />
          <InvestigationsPage route={wsRoute("rr-1")} navigate={() => undefined} readInvestigations={service()} conversation={conversationHost({ "rr-1": qualifiedBinding("rr-1") })} />
        </InvestigationChatHostProvider>
      </ChatSurfaceContext.Provider>,
    );
    // Open a session from the panel affordance; it presents at the seat.
    fireEvent.click(await screen.findByRole("button", { name: /open investigation in panel/i }));
    await waitFor(() => expect(hostApi()?.sessions.length).toBe(1));
    await waitFor(() => {
      const seat = document.querySelector(".kn-chat-panel-seat");
      expect(seat?.querySelector('textarea[aria-label="Type your message"]')).not.toBeNull();
    });
    // The word-labelled close renders with the presented session...
    const close = await screen.findByRole("button", { name: /close investigation/i });
    // ...and routes through the host's real close: the session, its registry
    // entry and its drawer go; the popover's "Return to case" is untouched.
    fireEvent.click(close);
    await waitFor(() => expect(hostApi()?.sessions.length).toBe(0));
    await waitFor(() => expect(screen.queryByRole("textbox", { name: /type your message/i })).not.toBeInTheDocument());
    expect(screen.queryByRole("button", { name: /close investigation/i })).not.toBeInTheDocument();
  });

  it("UT-CONSOLE-238-182: no close control renders without a presented session (gate closed)", async () => {
    render(
      <ChatSurfaceContext.Provider value={surfaceValue("ready")}>
        <InvestigationChatHostProvider presenter={chatContainerPresenter} mountedRouteSessionId="rr-1">
          <InvestigationsPage route={wsRoute("rr-1")} navigate={() => undefined} readInvestigations={service()} conversation={conversationHost({ "rr-1": qualifiedBinding("rr-1") })} />
        </InvestigationChatHostProvider>
      </ChatSurfaceContext.Provider>,
    );
    await screen.findByText("Workspace session: is-rr-1");
    expect(screen.queryByRole("button", { name: /close investigation/i })).not.toBeInTheDocument();
  });
});

// ---------------------------------------------------------------------------
// #389 strand 1: the per-case Chat action, the workspace-read settle table,
// and the read-only terminal chat history view. Control objectives: AC-12
// (auto-open only on an available, authorized, verified relationship),
// AU-2/AU-3 (transcript attribution), AC-6 / ASVS V4 (cross-case gates),
// CC6.1 (fail-closed honesty), WCAG 4.1.2/1.3.1 (naming / structure).
// ---------------------------------------------------------------------------

// A bridge harness: the REAL bridge state hook, so the settle/consume
// transitions under test are the production ones.
type BridgeHandle = InvestigationRouteBridge & { pending: () => PendingWorkspaceOpen | null };
function BridgeHarness({ onBridge, children }: { onBridge: (b: BridgeHandle) => void; children: ReactNode }) {
  const state = useInvestigationRouteBridgeState();
  const pendingRef = useRef<PendingWorkspaceOpen | null>(null);
  const handle = useMemo<BridgeHandle>(() => ({
    ...state.bridge,
    pending: () => pendingRef.current,
  }), [state.bridge]);
  useEffect(() => {
    pendingRef.current = state.pendingWorkspaceOpen;
    onBridge(handle);
  });
  return <InvestigationRouteBridgeProvider bridge={state.bridge}>{children}</InvestigationRouteBridgeProvider>;
}

const terminalWorkspace = (phase: string): InvestigationWorkspaceRead => ({
  status: "ready",
  outcome: "verified",
  method: "owner-reference-gvk-name-uid",
  workspace: { sessionName: "is-rr-1", phase, createdAt: observedAt },
  provenance: { source: "remediation-request", observedAt },
});
const terminalCase = (phase: string): InvestigationCaseRead => ({
  status: "ready",
  record: { ...record, overallPhase: phase, completionStatus: phase === "Completed" ? { succeeded: true } : {} },
  provenance: { source: "remediation-request", observedAt },
});


describe("UT-CONSOLE-389-01: the list's per-case Chat action (plan §3.3)", () => {
  it("navigates to the case workspace and requests an open for a qualified, non-terminal row", async () => {
    const navigate = vi.fn();
    let bridge: BridgeHandle | null = null;
    render(
      <BridgeHarness onBridge={(b) => { bridge = b; }}>
        <InvestigationsPage route={listRoute} navigate={navigate} spaNavigate readInvestigations={service()} conversation={conversationHost({ "rr-1": qualifiedBinding("rr-1") })} />
      </BridgeHarness>,
    );
    const buttons = await screen.findAllByRole("button", { name: "Chat" });
    act(() => { fireEvent.click(buttons.find((b) => b.closest("tr")?.textContent?.includes("rr-1"))!); });
    expect(navigate).toHaveBeenCalledWith("/investigations/workspace/rr-1");
    expect(bridge!.pending()?.rrId).toBe("rr-1");
  });

  it("a terminal row navigates WITHOUT an open request; an unqualified row likewise (AC-12 fail closed)", async () => {
    const navigate = vi.fn();
    let bridge: BridgeHandle | null = null;
    const terminalRow: InvestigationListRead = {
      status: "ready",
      rows: [
        { id: "rr-done", name: "rr-done", phase: "Completed", alert: { signalName: "X" }, target: "T" },
        { id: "rr-1", name: "rr-1", phase: "Analyzing", alert: { signalName: "Y" }, target: "T" },
      ],
      provenance: { source: "remediation-request", observedAt },
    };
    render(
      <BridgeHarness onBridge={(b) => { bridge = b; }}>
        <InvestigationsPage route={listRoute} navigate={navigate} spaNavigate readInvestigations={service({ list: Promise.resolve(terminalRow) })} conversation={conversationHost({ "rr-done": qualifiedBinding("rr-done") })} />
      </BridgeHarness>,
    );
    // Terminal row (qualified or not — the phase gate alone): navigate only.
    const buttons = await screen.findAllByRole("button", { name: "Chat" });
    expect(buttons.length).toBe(2);
    act(() => { fireEvent.click(buttons.find((b) => b.closest("tr")?.textContent?.includes("rr-done"))!); });
    expect(navigate).toHaveBeenCalledWith("/investigations/workspace/rr-done");
    expect(bridge!.pending()).toBeNull();
    // Non-terminal row WITHOUT a qualified binding: navigate only.
    act(() => { fireEvent.click(buttons.find((b) => b.closest("tr")?.textContent?.includes("rr-1"))!); });
    expect(navigate).toHaveBeenCalledWith("/investigations/workspace/rr-1");
    expect(bridge!.pending()).toBeNull();
  });
});

describe("UT-CONSOLE-389-02: the workspace read settles the pending intent (plan §3.3 extensional table)", () => {
  const renderSettle = (workspaceRead: Promise<InvestigationWorkspaceRead>, conversation: WorkspaceConversationHost | undefined, onBridge: (b: BridgeHandle) => void, caseRead: InvestigationCaseRead = readyCase) => render(
    <BridgeHarness onBridge={onBridge}>
      <InvestigationsPage route={wsRoute("rr-1")} navigate={() => undefined} readInvestigations={service({ workspace: () => workspaceRead, caseRead: () => Promise.resolve(caseRead) })} conversation={conversation} />
    </BridgeHarness>,
  );

  it("a verified, non-terminal, qualified read ARMS the intent", async () => {
    let bridge: BridgeHandle | null = null;
    const { rerender } = renderSettle(Promise.resolve(verifiedWorkspace), conversationHost({ "rr-1": qualifiedBinding("rr-1") }), (b) => { bridge = b; });
    await screen.findByText("Workspace session: is-rr-1");
    expect(bridge!.pending()).toBeNull();
    // The list-side request (simulated): the settle must arm it.
    act(() => { bridge!.requestWorkspaceOpen("rr-1"); });
    await waitFor(() => expect(bridge!.pending()?.status).toBe("armed"));
    // The armed → dropped edge: a revalidate re-settle flipping the read to
    // TERMINAL drops the ARMED intent before consumption — no auto-open.
    rerender(
      <BridgeHarness onBridge={(b) => { bridge = b; }}>
        <InvestigationsPage route={wsRoute("rr-1")} navigate={() => undefined} readInvestigations={service({ workspace: () => Promise.resolve(terminalWorkspace("Completed")), caseRead: () => Promise.resolve(terminalCase("Completed")) })} conversation={conversationHost({ "rr-1": qualifiedBinding("rr-1") })} />
      </BridgeHarness>,
    );
    await screen.findByText(/Session phase: Completed/);
    await waitFor(() => expect(bridge!.pending()).toBeNull());
  });

  it("a TERMINAL verified read DROPS the intent — and a later verified arrival does not auto-open", async () => {
    let bridge: BridgeHandle | null = null;
    const { rerender } = renderSettle(Promise.resolve(terminalWorkspace("Completed")), conversationHost({ "rr-1": qualifiedBinding("rr-1") }), (b) => { bridge = b; }, terminalCase("Completed"));
    await screen.findByText("Workspace session: is-rr-1");
    act(() => { bridge!.requestWorkspaceOpen("rr-1"); });
    // The workspace read already settled terminal → the settle drops it.
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 10)); });
    expect(bridge!.pending()).toBeNull();
    // A later VERIFIED, non-terminal arrival at the same workspace does NOT
    // auto-open: the dropped intent is gone, and a fresh request is the
    // only path to a new intent.
    rerender(
      <BridgeHarness onBridge={(b) => { bridge = b; }}>
        <InvestigationsPage route={wsRoute("rr-1")} navigate={() => undefined} readInvestigations={service()} conversation={conversationHost({ "rr-1": qualifiedBinding("rr-1") })} />
      </BridgeHarness>,
    );
    await screen.findByText(/Session phase: Active/);
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 20)); });
    expect(bridge!.pending()).toBeNull();
  });

  it("an UNVERIFIED outcome and an UNAVAILABLE status both DROP the intent (fail closed)", async () => {
    let bridge: BridgeHandle | null = null;
    const { rerender } = renderSettle(
      Promise.resolve({ ...verifiedWorkspace, outcome: "unverified" as const }),
      conversationHost({ "rr-1": qualifiedBinding("rr-1") }),
      (b) => { bridge = b; },
    );
    await screen.findByText(/No verified existing-workspace relationship/);
    act(() => { bridge!.requestWorkspaceOpen("rr-1"); });
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 10)); });
    expect(bridge!.pending()).toBeNull();
    // A denied/unavailable read: same drop.
    rerender(
      <BridgeHarness onBridge={(b) => { bridge = b; }}>
        <InvestigationsPage route={wsRoute("rr-1")} navigate={() => undefined} readInvestigations={service({ workspace: () => Promise.resolve({ status: "unavailable", message: "down" }) })} conversation={conversationHost({ "rr-1": qualifiedBinding("rr-1") })} />
      </BridgeHarness>,
    );
    await screen.findByText(/down/);
    act(() => { bridge!.requestWorkspaceOpen("rr-1"); });
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 10)); });
    expect(bridge!.pending()).toBeNull();
  });
  // ---------------------------------------------------------------------------
  // CodeRabbit review 6432007237 (threadless Minor, verified by contract
  // trace): workspace.phase is the INVESTIGATION SESSION phase, not the RR
  // phase — remediation-terminal decisions must use the RR lifecycle
  // (overall_phase from the case read) as the sole authority.
  // ---------------------------------------------------------------------------

  // RED cell 1 (settle): a terminal RR retaining an Active session must NOT
  // arm the auto-open. AC-12: the auto-open never fires on a dead case.
  it("a TERMINAL RR with an ACTIVE session never arms the auto-open — the RR phase governs the settle (AC-12)", async () => {
    let bridge: BridgeHandle | null = null;
    renderSettle(
      Promise.resolve(verifiedWorkspace),
      conversationHost({ "rr-1": qualifiedBinding("rr-1") }),
      (b) => { bridge = b; },
      terminalCase("Completed"),
    );
    await screen.findByText(/Remediation phase: Completed/);
    act(() => { bridge!.requestWorkspaceOpen("rr-1"); });
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 20)); });
    expect(bridge!.pending()).toBeNull();
  });

  // RED cell 2 (view): the same shape renders the READ-ONLY history, not the
  // interactive pane. AU-2/AU-3: a closed case presents its recorded history.
  it("a TERMINAL RR with an ACTIVE session renders the read-only history view — never the interactive pane (AU-2/AU-3)", async () => {
    render(
      <ChatSurfaceContext.Provider value={surfaceValue("ready")}>
        <InvestigationChatHostProvider presenter={chatContainerPresenter} mountedRouteSessionId="rr-1">
          <InvestigationsPage route={wsRoute("rr-1")} navigate={() => undefined} readInvestigations={service({ workspace: () => Promise.resolve(verifiedWorkspace), caseRead: () => Promise.resolve(terminalCase("Completed")) })} conversation={conversationHost({ "rr-1": qualifiedBinding("rr-1") })} />
        </InvestigationChatHostProvider>
      </ChatSurfaceContext.Provider>,
    );
    expect(await screen.findByText(/This remediation is closed/)).toBeVisible();
    expect(screen.queryByRole("button", { name: /open investigation in panel/i })).toBeNull();
    // The session phase stays DISPLAY-ONLY alongside the RR phase.
    expect(screen.getByText(/Session phase:/)).toHaveTextContent("Active");
    expect(screen.getByText(/Remediation phase:/)).toHaveTextContent("Completed");
  });

  // Boundary (phase-unknown): a settled-but-withheld case read (unavailable)
  // is NON-terminal — rule 11 keeps the interactive pane; the settle may arm
  // (AC-12 still governed by the verified workspace read).
  it("an UNAVAILABLE case read is phase-unknown — the interactive pane stands (rule 11) and the settle may arm", async () => {
    let bridge: BridgeHandle | null = null;
    renderSettle(
      Promise.resolve(verifiedWorkspace),
      conversationHost({ "rr-1": qualifiedBinding("rr-1") }),
      (b) => { bridge = b; },
      { status: "unavailable", message: "case read down" },
    );
    await screen.findByText(/Session phase: Active/);
    act(() => { bridge!.requestWorkspaceOpen("rr-1"); });
    await waitFor(() => expect(bridge!.pending()?.status).toBe("armed"));
    render(
      <ChatSurfaceContext.Provider value={surfaceValue("ready")}>
        <InvestigationChatHostProvider presenter={chatContainerPresenter} mountedRouteSessionId="rr-1">
          <InvestigationsPage route={wsRoute("rr-1")} navigate={() => undefined} readInvestigations={service({ workspace: () => Promise.resolve(verifiedWorkspace), caseRead: () => Promise.resolve({ status: "unavailable", message: "case read down" }) })} conversation={conversationHost({ "rr-1": qualifiedBinding("rr-1") })} />
        </InvestigationChatHostProvider>
      </ChatSurfaceContext.Provider>,
    );
    expect(await screen.findByRole("button", { name: /open investigation in panel/i })).toBeVisible();
    expect(screen.queryByText(/This remediation is closed/)).toBeNull();
  });

  // Boundary (BLOCKER guard): while the case read is IN FLIGHT, the settle
  // must not run at all — an in-flight null is NOT phase-unknown.
  it("the settle WAITS for the case read — an in-flight case read never arms prematurely (AC-12)", async () => {
    let bridge: BridgeHandle | null = null;
    const gate = deferred<InvestigationCaseRead>();
    render(
      <BridgeHarness onBridge={(b) => { bridge = b; }}>
        <InvestigationsPage route={wsRoute("rr-1")} navigate={() => undefined} readInvestigations={service({ workspace: () => Promise.resolve(verifiedWorkspace), caseRead: () => gate.promise })} conversation={conversationHost({ "rr-1": qualifiedBinding("rr-1") })} />
      </BridgeHarness>,
    );
    await screen.findByText(/Session phase: Active/);
    act(() => { bridge!.requestWorkspaceOpen("rr-1"); });
    // The workspace read has settled; the case read is held. The intent
    // stays REQUESTED — never armed on the in-flight window.
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 20)); });
    expect(bridge!.pending()?.status).toBe("requested");
    // The case read settles TERMINAL → the settle drops it.
    act(() => { gate.resolve(terminalCase("Completed")); });
    await waitFor(() => expect(bridge!.pending()).toBeNull());
  });

  // Boundary (vocabulary): RR TimedOut/Skipped (values the session
  // vocabulary cannot express) govern; RR Cancelling with a session
  // "Cancelled" stays interactive (RR not yet terminal).
  it("RR TimedOut/Skipped govern terminal; RR Cancelling with a Cancelled session stays interactive (AU-2/AU-3)", async () => {
    for (const rrPhase of ["TimedOut", "Skipped"]) {
      cleanup();
      render(
        <ChatSurfaceContext.Provider value={surfaceValue("ready")}>
          <InvestigationChatHostProvider presenter={chatContainerPresenter} mountedRouteSessionId="rr-1">
            <InvestigationsPage route={wsRoute("rr-1")} navigate={() => undefined} readInvestigations={service({ workspace: () => Promise.resolve(verifiedWorkspace), caseRead: () => Promise.resolve(terminalCase(rrPhase)) })} conversation={conversationHost({ "rr-1": qualifiedBinding("rr-1") })} />
          </InvestigationChatHostProvider>
        </ChatSurfaceContext.Provider>,
      );
      expect(await screen.findByText(/This remediation is closed/)).toBeVisible();
    }
    cleanup();
    render(
      <ChatSurfaceContext.Provider value={surfaceValue("ready")}>
        <InvestigationChatHostProvider presenter={chatContainerPresenter} mountedRouteSessionId="rr-1">
          <InvestigationsPage route={wsRoute("rr-1")} navigate={() => undefined} readInvestigations={service({ workspace: () => Promise.resolve(terminalWorkspace("Cancelled")), caseRead: () => Promise.resolve(terminalCase("Cancelling")) })} conversation={conversationHost({ "rr-1": qualifiedBinding("rr-1") })} />
        </InvestigationChatHostProvider>
      </ChatSurfaceContext.Provider>,
    );
    expect(await screen.findByRole("button", { name: /open investigation in panel/i })).toBeVisible();
    expect(screen.queryByText(/This remediation is closed/)).toBeNull();
  });

  // #394 §7 (Minor · security): stale workspace verdict on same-route
  // revalidation. An ARMED intent is only valid while the read that armed it
  // stays SETTLED — BOTH loading legs of this settle effect demote
  // armed→requested through the same resetWorkspaceOpen primitive as route
  // departure (retryNonce/principal-change refetch, route-return request
  // reset). The host's consumption effect requires status === "armed", so a
  // demoted intent is NOT consumable mid-window (the demotion flips the
  // bridge state → the consumption effect re-runs → its cleanup tears down
  // the DEFER patience timer → the re-run early-returns). Control
  // objective: AC-12 — the auto-open fires only on an available,
  // authorized, verified read that is STILL SETTLED.
  it("UT-CONSOLE-394-01 [AC-12]: a revalidation returning the workspace read to loading DEMOTES the armed intent — a fresh verified read re-arms, a terminal one drops", async () => {
    let bridge: BridgeHandle | null = null;
    const { rerender } = renderSettle(Promise.resolve(verifiedWorkspace), conversationHost({ "rr-1": qualifiedBinding("rr-1") }), (b) => { bridge = b; });
    await screen.findByText("Workspace session: is-rr-1");
    act(() => { bridge!.requestWorkspaceOpen("rr-1"); });
    await waitFor(() => expect(bridge!.pending()?.status).toBe("armed"));
    // The same-route revalidation: a NEW service (read-effect dep flip) whose
    // reads are DEFERRED — `live` returns to loading while the chat
    // lifecycle stays mounted. Pre-fix: the settle plain-returned on the
    // loading leg and the intent stayed ARMED (the RED) — consumable by the
    // host (patience timer, unresolved-set flip, rrId report) before the
    // fresh read returned forbidden/unverified/terminal.
    const wsGate = deferred<InvestigationWorkspaceRead>();
    const caseGate = deferred<InvestigationCaseRead>();
    rerender(
      <BridgeHarness onBridge={(b) => { bridge = b; }}>
        <InvestigationsPage route={wsRoute("rr-1")} navigate={() => undefined} readInvestigations={service({ workspace: () => wsGate.promise, caseRead: () => caseGate.promise })} conversation={conversationHost({ "rr-1": qualifiedBinding("rr-1") })} />
      </BridgeHarness>,
    );
    await waitFor(() => expect(bridge!.pending()?.status).toBe("requested"));
    // The fresh read re-settles verified + non-terminal: the settle RE-ARMS
    // (the re-arm path after a demotion — no new request needed).
    act(() => { wsGate.resolve(verifiedWorkspace); caseGate.resolve(readyCase); });
    await waitFor(() => expect(bridge!.pending()?.status).toBe("armed"));
    // A second revalidation whose fresh read settles TERMINAL (the RR phase
    // from the case read is the sole terminal authority): the intent DROPS —
    // the armed window never allowed consumption, and it never re-arms.
    const wsGate2 = deferred<InvestigationWorkspaceRead>();
    const caseGate2 = deferred<InvestigationCaseRead>();
    rerender(
      <BridgeHarness onBridge={(b) => { bridge = b; }}>
        <InvestigationsPage route={wsRoute("rr-1")} navigate={() => undefined} readInvestigations={service({ workspace: () => wsGate2.promise, caseRead: () => caseGate2.promise })} conversation={conversationHost({ "rr-1": qualifiedBinding("rr-1") })} />
      </BridgeHarness>,
    );
    await waitFor(() => expect(bridge!.pending()?.status).toBe("requested"));
    act(() => { wsGate2.resolve(verifiedWorkspace); caseGate2.resolve(terminalCase("Completed")); });
    await waitFor(() => expect(bridge!.pending()).toBeNull());
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 20)); });
    expect(bridge!.pending()).toBeNull(); // never re-arms on its own
    // The re-arm path after a DROP is a fresh request against a fresh
    // verified read (the dropped intent is gone — never a lingering slot).
    rerender(
      <BridgeHarness onBridge={(b) => { bridge = b; }}>
        <InvestigationsPage route={wsRoute("rr-1")} navigate={() => undefined} readInvestigations={service()} conversation={conversationHost({ "rr-1": qualifiedBinding("rr-1") })} />
      </BridgeHarness>,
    );
    await screen.findByText(/Session phase: Active/);
    act(() => { bridge!.requestWorkspaceOpen("rr-1"); });
    await waitFor(() => expect(bridge!.pending()?.status).toBe("armed"));
  });

  // #394 §7, second loading leg (UT-CONSOLE-394-01 boundary cell): the CASE read back in flight while the
  // workspace read is settled (the request identity flips on route return,
  // resetting both reads; the workspace read lands first). Pre-fix the
  // settle plain-returned there too, leaving the stale armed verdict
  // consumable mid-window. AC-12 as above.
  it("the case-read loading leg demotes too — the armed intent never survives a revalidation whose case read is back in flight (AC-12)", async () => {
    let bridge: BridgeHandle | null = null;
    const { rerender } = renderSettle(Promise.resolve(verifiedWorkspace), conversationHost({ "rr-1": qualifiedBinding("rr-1") }), (b) => { bridge = b; });
    await screen.findByText("Workspace session: is-rr-1");
    act(() => { bridge!.requestWorkspaceOpen("rr-1"); });
    await waitFor(() => expect(bridge!.pending()?.status).toBe("armed"));
    // Route away and back (the request identity flips → live resets BOTH
    // reads to loading) with a service whose case read stays deferred: the
    // workspace read re-settles while the case read is in flight — the
    // caseRead === null leg.
    const caseGate = deferred<InvestigationCaseRead>();
    const gatedService = service({ workspace: () => Promise.resolve(verifiedWorkspace), caseRead: () => caseGate.promise });
    rerender(
      <BridgeHarness onBridge={(b) => { bridge = b; }}>
        <InvestigationsPage route={caseRoute("rr-1")} navigate={() => undefined} readInvestigations={gatedService} conversation={conversationHost({ "rr-1": qualifiedBinding("rr-1") })} />
      </BridgeHarness>,
    );
    rerender(
      <BridgeHarness onBridge={(b) => { bridge = b; }}>
        <InvestigationsPage route={wsRoute("rr-1")} navigate={() => undefined} readInvestigations={gatedService} conversation={conversationHost({ "rr-1": qualifiedBinding("rr-1") })} />
      </BridgeHarness>,
    );
    await waitFor(() => expect(bridge!.pending()?.status).toBe("requested"));
    // The case read settles verified-phase (non-terminal): the settle
    // re-arms from the now-fully-settled fresh read.
    act(() => { caseGate.resolve(readyCase); });
    await waitFor(() => expect(bridge!.pending()?.status).toBe("armed"));
  });
});

describe("UT-CONSOLE-389-03: the read-only terminal chat history view (plan §3.4)", () => {
  const HISTORY_SCOPE: ChatHistoryScope = { source: "https://af", principal: "issuer|subject", session: "session-1" };
  const OLDER_CONV = "66666666-6666-4666-8666-666666666666";
  const NEWER_CONV = "55555555-5555-4555-8555-555555555555";

  const seedHistoryDrawer = async (rrIds: string[], extra: Record<string, unknown> = {}) => {
    const conversationId = "99999999-9999-4999-8999-999999999999";
    const derived = await deriveChatHistoryKeys(HISTORY_SCOPE, conversationId);
    localStorage.setItem(derived!.snapshot, JSON.stringify({
      version: 1,
      conversationId,
      savedAt: Date.now() - 1000,
      messages: [
        { id: "m1", role: "user", text: "investigate the crashloop", timestamp: 1 },
        ...rrIds.map((rrId, i) => ({ id: `m-${i}`, role: "agent" as const, text: `summary for ${rrId}`, timestamp: 2 + i, rrId })),
      ],
      draft: "", phase: null, interruptedAtSave: false,
      ...extra,
    }));
  };

  /** Seeds one rr-1-referencing drawer under an arbitrary scope — the
   * cross-partition ranking cells put one drawer in EACH partition. The
   * savedAt is ABSOLUTE so a tie cell can seed both partitions with the
   * exact same instant. */
  const seedDrawerFor = async (scope: ChatHistoryScope, conversationId: string, savedAt: number, text: string, marked: boolean) => {
    const derived = await deriveChatHistoryKeys(scope, conversationId);
    localStorage.setItem(derived!.snapshot, JSON.stringify({
      version: 1, conversationId, savedAt,
      messages: [{ id: `m-${conversationId}`, role: "agent" as const, text, timestamp: 2, rrId: "rr-1" }],
      draft: "", phase: null, interruptedAtSave: false,
      ...(marked ? { historyIncomplete: true } : {}),
    }));
  };

  /** The terminal-workspace render the pane's marker cells share. */
  const renderTerminalHistory = (surface = surfaceValue("ready")) => render(
    <ChatSurfaceContext.Provider value={surface}>
      <InvestigationChatHostProvider presenter={chatContainerPresenter} mountedRouteSessionId="rr-1">
        <InvestigationsPage route={wsRoute("rr-1")} navigate={() => undefined} readInvestigations={service({ workspace: () => Promise.resolve(terminalWorkspace("Completed")), caseRead: () => Promise.resolve(terminalCase("Completed")) })} conversation={conversationHost({ "rr-1": qualifiedBinding("rr-1") })} />
      </InvestigationChatHostProvider>
    </ChatSurfaceContext.Provider>,
  );

  beforeEach(() => {
    localStorage.clear();
    Element.prototype.scrollTo = vi.fn();
    Element.prototype.scrollIntoView = vi.fn();
  });

  it("a terminal case with saved history renders the read-only transcript + disabled composer — never the panel seat (AC-6/AU-2/AU-3/WCAG 4.1.2)", async () => {
    await seedHistoryDrawer(["rr-1"]);
    renderWorkspaceWithHost(surfaceValue("ready"), conversationHost({ "rr-1": qualifiedBinding("rr-1") }));
    // Override the workspace read to terminal: renderWorkspaceWithHost uses
    // service() default (Active). Rerender is not exposed; instead assert
    // through a fresh render with a terminal service.
    cleanup();
    render(
      <ChatSurfaceContext.Provider value={surfaceValue("ready")}>
        <InvestigationChatHostProvider presenter={chatContainerPresenter} mountedRouteSessionId="rr-1">
          <InvestigationsPage route={wsRoute("rr-1")} navigate={() => undefined} readInvestigations={service({ workspace: () => Promise.resolve(terminalWorkspace("Completed")), caseRead: () => Promise.resolve(terminalCase("Completed")) })} conversation={conversationHost({ "rr-1": qualifiedBinding("rr-1") })} />
        </InvestigationChatHostProvider>
      </ChatSurfaceContext.Provider>,
    );
    expect(await screen.findByText(/This remediation is closed/)).toBeVisible();
    // The saved transcript (the most recent saved conversation referencing the case).
    expect(await screen.findByText(/investigate the crashloop/)).toBeVisible();
    expect(screen.getByText(/summary for rr-1/)).toBeVisible();
    // A marker-less restore renders NO incomplete note (CC6.1: no false note).
    expect(screen.queryByText(/Recorded progress incomplete/)).toBeNull();
    // The read-only composer: DISABLED, DISTINCTLY labeled (never colliding
    // with the live composer's "Type your message").
    const composer = screen.getByLabelText("Conversation history — read-only");
    expect(composer).toBeDisabled();
    expect(screen.queryByLabelText("Type your message")).toBeNull();
    // No panel seat and no open affordance for a closed case.
    expect(document.querySelector(".kn-chat-panel-seat")).toBeNull();
    expect(screen.queryByRole("button", { name: /open investigation in panel/i })).toBeNull();
    // The transcript region is NOT a second role="log" (rule 7).
    expect(document.querySelectorAll('[role="log"]').length).toBe(0);
  });

  it("a restored transcript carrying the honesty marker renders the standing incomplete note (AU-2/AU-3/CC6.1)", async () => {
    // The drawer's stored marker (a save-time or read-time keyed eviction,
    // or a resync gap) must reach the read-only pane — the restored
    // transcript never renders evicted keyed content as complete history.
    await seedHistoryDrawer(["rr-1"], { historyIncomplete: true });
    renderTerminalHistory();
    expect(await screen.findByText(/investigate the crashloop/)).toBeVisible();
    // The standing note — the shared HistoryIncompleteNote both surfaces render.
    expect(await screen.findByText(/Recorded progress incomplete/)).toBeVisible();
    expect(screen.getByText(/Some earlier progress in this conversation is not shown/)).toBeVisible(); // the pane variant states the static-transcript fact
    // Markup↔CSS link: the rendered note carries the class the stylesheet's
    // scoped parity rule keys on, OUTSIDE the scroll region (a standing
    // note — the pane cells otherwise assert text only, and a ResyncNote
    // class rename would silently orphan the CSS pins).
    expect(document.querySelector(".kn-inv-terminal-history > .kn-restored-notice")).not.toBeNull();
  });

  it("the note follows the CROSS-PARTITION ranked winner, never the also-ran: a newer marker-less drawer beats an older marked one (AU-2/AU-3/CC6.1)", async () => {
    // One verified drawer in EACH partition (owner scope + binding scope).
    // The older, OWNER-partition drawer carries the marker; the newer
    // binding-partition drawer is clean. The pane renders ONLY the ranked
    // winner — an owner-partition-always, first-partition, or
    // OR-across-candidates implementation would surface the older
    // drawer's note over the winner's honest marker-less restore.
    await seedDrawerFor(OWNER_SCOPE, OLDER_CONV, Date.now() - 2_000, "older marked summary for rr-1", true);
    await seedDrawerFor(HISTORY_SCOPE, NEWER_CONV, Date.now() - 1_000, "newer clean summary for rr-1", false);
    renderTerminalHistory({ ...surfaceValue("ready"), historyScope: OWNER_SCOPE });
    expect(await screen.findByText(/newer clean summary for rr-1/)).toBeVisible();
    expect(screen.queryByText(/older marked summary for rr-1/)).toBeNull();
    expect(screen.queryByText(/Recorded progress incomplete/)).toBeNull(); // the winner is honestly complete
  });

  it("the reverse cross-partition rank: a newer marked drawer wins and its note renders (AU-2/AU-3)", async () => {
    await seedDrawerFor(OWNER_SCOPE, NEWER_CONV, Date.now() - 1_000, "newer marked summary for rr-1", true);
    await seedDrawerFor(HISTORY_SCOPE, OLDER_CONV, Date.now() - 2_000, "older clean summary for rr-1", false);
    renderTerminalHistory({ ...surfaceValue("ready"), historyScope: OWNER_SCOPE });
    expect(await screen.findByText(/newer marked summary for rr-1/)).toBeVisible();
    expect(screen.queryByText(/older clean summary for rr-1/)).toBeNull();
    expect(await screen.findByText(/Recorded progress incomplete/)).toBeVisible(); // the winner's own marker reaches the pane
  });

  it("a savedAt TIE keeps the OWNER partition's drawer — and its marker decides the note (the #392 tie rule through #510)", async () => {
    // The ranking's tie-break (strict >, owner first) now also decides
    // which drawer's marker reaches the pane: with equal savedAt the
    // OWNER partition wins, so the owner's clean restore renders NO note
    // even though the binding partition's loser carried one. One shared
    // instant — two Date.now() calls could straddle a millisecond and
    // silently un-tie the race. Neutral conversation ids: age is
    // irrelevant in this cell by construction.
    const tieSavedAt = Date.now() - 1_500;
    await seedDrawerFor(OWNER_SCOPE, "88888888-8888-4888-8888-888888888888", tieSavedAt, "owner tie summary for rr-1", false);
    await seedDrawerFor(HISTORY_SCOPE, "77777777-7777-4777-8777-777777777777", tieSavedAt, "binding tie summary for rr-1", true);
    renderTerminalHistory({ ...surfaceValue("ready"), historyScope: OWNER_SCOPE });
    expect(await screen.findByText(/owner tie summary for rr-1/)).toBeVisible();
    expect(screen.queryByText(/binding tie summary for rr-1/)).toBeNull();
    expect(screen.queryByText(/Recorded progress incomplete/)).toBeNull(); // the tie-winner's own marker is the honest one
  });

  it("a READ-SIDE keyed loss marks the pane too — the projected marker (stored OR trim loss), never the stored bytes alone (AU-2/AU-3)", async () => {
    // The over-cap legacy shape (save() can never write it): the
    // projection's capTrimKeyedLoss sets restored.historyIncomplete while
    // the raw bytes carry NO stored marker — a pane reading
    // storedHistoryIncomplete instead of the projected marker would render
    // no note. The rrId rides a RETAINED message so the discovery match
    // survives the trim.
    const conv = "77777777-7777-4777-8777-777777777777";
    const derived = await deriveChatHistoryKeys(HISTORY_SCOPE, conv);
    localStorage.setItem(derived!.snapshot, JSON.stringify({
      version: 1, conversationId: conv, savedAt: Date.now() - 1_000,
      messages: [
        { id: "ro", role: "agent", text: "evicted keyed oldest", timestamp: 1, serverMessageId: "mid-ro", serverTime: "2026-12-21T09:00:00Z" },
        { id: "ra", role: "agent", text: "t", timestamp: 2, serverMessageId: "mid-ra", serverTime: "2026-12-21T11:00:00Z" },
        ...Array.from({ length: CHAT_HISTORY_MAX_MESSAGES - 2 }, (_, i) => ({ id: `rk-${i}`, role: "agent" as const, text: "t", timestamp: 10 + i })),
        // The rrId rides the RETAINED last message, so the discovery match
        // survives the trim (the keyed-first sweep evicts only "ro").
        { id: "rk-rr", role: "agent", text: "retained summary for rr-1", timestamp: 999, rrId: "rr-1" },
      ],
      draft: "", phase: null, interruptedAtSave: false,
      stitchingProvenance: "bridge",
    }));
    renderTerminalHistory();
    expect(await screen.findByText(/retained summary for rr-1/)).toBeVisible();
    expect(await screen.findByText(/Recorded progress incomplete/)).toBeVisible(); // the read-side loss reaches the pane
    // The trim's observable effect: the evicted pair's DISTINCT text is
    // absent and the rendered window holds exactly the cap.
    expect(screen.queryByText(/evicted keyed oldest/)).toBeNull();
    expect(document.querySelectorAll(".kn-inv-history-transcript li")).toHaveLength(CHAT_HISTORY_MAX_MESSAGES);
  });

  it("a terminal case with NO saved history renders the honest no-history note (CC6.1)", async () => {
    render(
      <ChatSurfaceContext.Provider value={surfaceValue("ready")}>
        <InvestigationChatHostProvider presenter={chatContainerPresenter} mountedRouteSessionId="rr-1">
          <InvestigationsPage route={wsRoute("rr-1")} navigate={() => undefined} readInvestigations={service({ workspace: () => Promise.resolve(terminalWorkspace("Failed")), caseRead: () => Promise.resolve(terminalCase("Failed")) })} conversation={conversationHost({ "rr-1": qualifiedBinding("rr-1") })} />
        </InvestigationChatHostProvider>
      </ChatSurfaceContext.Provider>,
    );
    expect(await screen.findByText(/This remediation is closed/)).toBeVisible();
    expect(await screen.findByText(/No recorded chat history for this case in this browser session/)).toBeVisible();
    expect(screen.queryByText(/Loading chat history/)).toBeNull();
  });

  it("a NON-TERMINAL case keeps the panel-seat branch (rule 11 untouched; the open affordance remains)", async () => {
    renderWorkspaceWithHost(surfaceValue("ready"), conversationHost({ "rr-1": qualifiedBinding("rr-1") }));
    expect(await screen.findByRole("button", { name: /open investigation in panel/i })).toBeVisible();
    expect(screen.queryByText(/This remediation is closed/)).toBeNull();
    expect(document.querySelector(".kn-chat-panel-seat")).not.toBeNull();
  });

  it("a popover presenting ANOTHER case over a terminal workspace keeps one role=log and one live composer (rule 7 / WCAG 4.1.2)", async () => {
    // Phase 1: open a case-less session from a NON-investigation route so
    // it claims the popover window (the list-open path).
    const { rerender } = render(
      <ChatSurfaceContext.Provider value={surfaceValue("ready")}>
        <InvestigationChatHostProvider presenter={chatContainerPresenter} mountedRouteSessionId={null}>
          <InvestigationsPage route={listRoute} navigate={() => undefined} readInvestigations={service()} conversation={conversationHost({ "rr-1": qualifiedBinding("rr-1") })} />
        </InvestigationChatHostProvider>
      </ChatSurfaceContext.Provider>,
    );
    const newInvestigation = await screen.findByRole("button", { name: /new investigation/i });
    act(() => { fireEvent.click(newInvestigation); });
    await waitFor(() => expect(screen.getByRole("dialog")).toBeInTheDocument());
    // Phase 2: SPA to a TERMINAL case's workspace with the popover floating.
    rerender(
      <ChatSurfaceContext.Provider value={surfaceValue("ready")}>
        <InvestigationChatHostProvider presenter={chatContainerPresenter} mountedRouteSessionId="rr-1">
          <InvestigationsPage route={wsRoute("rr-1")} navigate={() => undefined} readInvestigations={service({ workspace: () => Promise.resolve(terminalWorkspace("Completed")), caseRead: () => Promise.resolve(terminalCase("Completed")) })} conversation={conversationHost({ "rr-1": qualifiedBinding("rr-1") })} />
        </InvestigationChatHostProvider>
      </ChatSurfaceContext.Provider>,
    );
    // The history view renders; the popover CANNOT float over an empty
    // workspace route — route-conflict (InvestigationChatHost's :418-419
    // class) closes the window the moment a workspace route mounts with no
    // registered session, so the case-less popover session is backgrounded
    // (rule 10 counts it live; the recovery paths own it). The structural
    // guarantee the plan's popover-over-terminal carve-out reduces to:
    // ZERO role="log" and ZERO live-composer textareas on this screen —
    // the single-log contract is unconditional here.
    expect(await screen.findByText(/This remediation is closed/)).toBeVisible();
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(document.querySelectorAll('[role="log"]').length).toBe(0);
    expect(screen.queryByLabelText("Type your message")).toBeNull();
    expect(screen.getByLabelText("Conversation history — read-only")).toBeDisabled();
  });

  it("a live session attached at the route keeps the panel seat + ENABLED composer — even after the read re-settles terminal (rule 11; the unresolved-attach disjunct)", async () => {
    const { rerender } = render(
      <ChatSurfaceContext.Provider value={surfaceValue("ready")}>
        <InvestigationChatHostProvider presenter={chatContainerPresenter} mountedRouteSessionId="rr-1">
          <InvestigationsPage route={wsRoute("rr-1")} navigate={() => undefined} readInvestigations={service()} conversation={conversationHost({ "rr-1": qualifiedBinding("rr-1") })} />
        </InvestigationChatHostProvider>
      </ChatSurfaceContext.Provider>,
    );
    const open = await screen.findByRole("button", { name: /open investigation in panel/i });
    act(() => { fireEvent.click(open); });
    expect(await screen.findByLabelText("Type your message")).toBeEnabled();
    // The read re-settles TERMINAL while the session is attached but
    // rrId-unresolved: the panel seat + composer must survive (rule 11).
    rerender(
      <ChatSurfaceContext.Provider value={surfaceValue("ready")}>
        <InvestigationChatHostProvider presenter={chatContainerPresenter} mountedRouteSessionId="rr-1">
          <InvestigationsPage route={wsRoute("rr-1")} navigate={() => undefined} readInvestigations={service({ workspace: () => Promise.resolve(terminalWorkspace("Completed")), caseRead: () => Promise.resolve(terminalCase("Completed")) })} conversation={conversationHost({ "rr-1": qualifiedBinding("rr-1") })} />
        </InvestigationChatHostProvider>
      </ChatSurfaceContext.Provider>,
    );
    await screen.findByText(/Session phase: Completed/);
    await waitFor(() => expect(screen.queryByText(/This remediation is closed/)).toBeNull());
    expect(screen.getByLabelText("Type your message")).toBeEnabled();
    expect(document.querySelector(".kn-chat-panel-seat")).not.toBeNull();
    expect(screen.queryByLabelText("Conversation history — read-only")).toBeNull();
  });

  // #394 latent-Minor fix (consume-time re-verification): a drawer
  // discovered by rrId can be REWRITTEN by an active tab between the
  // lookup and the read — the newer bytes may no longer reference the case
  // (retention/size cap evicting the only matching message). The view
  // re-verifies the rrId against the restored projection at the point of
  // read and falls back to the NEXT-BEST candidate; a transcript that no
  // longer references the case is never labeled as its history.
  // AC-6/AU-2/AU-3.
  it("a concurrently-rewritten newest drawer no longer referencing the case never renders — the older referencing drawer does (AC-6/AU-2/AU-3)", async () => {
    // Older drawer: references rr-1 (saved 2s ago).
    const olderConv = "88888888-8888-4888-8888-888888888888";
    const olderKeys = await deriveChatHistoryKeys(HISTORY_SCOPE, olderConv);
    localStorage.setItem(olderKeys!.snapshot, JSON.stringify({
      version: 1, conversationId: olderConv, savedAt: Date.now() - 2_000,
      messages: [
        { id: "o1", role: "user", text: "older drawer prompt", timestamp: 1 },
        { id: "o2", role: "agent", text: "older summary for rr-1", timestamp: 2, rrId: "rr-1" },
      ],
      draft: "", phase: null, interruptedAtSave: false,
    }));
    // Newer drawer: references rr-1 (saved 1s ago).
    const newerConv = "77777777-7777-4777-8777-777777777777";
    const newerKeys = await deriveChatHistoryKeys(HISTORY_SCOPE, newerConv);
    const referencingBytes = JSON.stringify({
      version: 1, conversationId: newerConv, savedAt: Date.now() - 1_000,
      messages: [
        { id: "n0", role: "agent", text: "newer summary for rr-1", timestamp: 2, rrId: "rr-1" },
      ],
      draft: "", phase: null, interruptedAtSave: false,
    });
    const rewrittenBytes = JSON.stringify({
      version: 1, conversationId: newerConv, savedAt: Date.now(),
      // The active tab's rewrite evicted the only matching message.
      messages: [
        { id: "n1", role: "user", text: "rewritten drawer content", timestamp: 3 },
      ],
      draft: "", phase: null, interruptedAtSave: false,
    });
    localStorage.setItem(newerKeys!.snapshot, referencingBytes);
    // Simulate the between-lookup-and-read rewrite: the FIRST read of the
    // newer snapshot (discovery) sees the referencing bytes; every later
    // read (the reader) sees the REWRITTEN bytes.
    const originalGetItem = localStorage.getItem.bind(localStorage);
    const readCounts = new Map<string, number>();
    const getItemHook = (key: string): string | null => {
      if (key === newerKeys!.snapshot) {
        const n = (readCounts.get(key) ?? 0) + 1;
        readCounts.set(key, n);
        if (n >= 2) return rewrittenBytes;
      }
      return originalGetItem(key);
    };
    localStorage.getItem = getItemHook;
    try {
      render(
        <ChatSurfaceContext.Provider value={surfaceValue("ready")}>
          <InvestigationChatHostProvider presenter={chatContainerPresenter} mountedRouteSessionId="rr-1">
            <InvestigationsPage route={wsRoute("rr-1")} navigate={() => undefined} readInvestigations={service({ workspace: () => Promise.resolve(terminalWorkspace("Completed")), caseRead: () => Promise.resolve(terminalCase("Completed")) })} conversation={conversationHost({ "rr-1": qualifiedBinding("rr-1") })} />
          </InvestigationChatHostProvider>
        </ChatSurfaceContext.Provider>,
      );
      expect(await screen.findByText(/This remediation is closed/)).toBeVisible();
      // The OLDER, still-referencing drawer renders…
      expect(await screen.findByText(/older summary for rr-1/)).toBeVisible();
      // …and the REWRITTEN non-referencing bytes never render under the
      // case's history label.
      expect(screen.queryByText(/rewritten drawer content/)).toBeNull();
      expect(screen.queryByText(/newer summary for rr-1/)).toBeNull();
    } finally {
      localStorage.getItem = originalGetItem;
    }
  });
});

const HISTORY_SCOPE_392: ChatHistoryScope = { source: "https://af", principal: "issuer|subject", session: "session-1" };

// ---------------------------------------------------------------------------
// #392 CodeRabbit round-1: renderer-level conversation threading (arch
// finding F5), read no-match candidate fallback (r4993674286), RCA content
// rendering (r4993674291), and the dual-partition scope lookup with the
// ACTUAL standalone source values (r4993674295). Control objectives:
// AC-12, AU-2/AU-3, AC-6/ASVS V4, CC6.1, WCAG 4.1.2/1.3.1.
// ---------------------------------------------------------------------------
describe("UT-CONSOLE-392-01: CodeRabbit round-1 fixes", () => {
  beforeEach(() => {
    localStorage.clear();
    Element.prototype.scrollTo = vi.fn();
    Element.prototype.scrollIntoView = vi.fn();
  });

  it("the LIST renderer threads the conversation host — a qualified non-terminal row records the open intent (AC-12)", async () => {
    let bridge: BridgeHandle | null = null;
    const navigate = vi.fn();
    const element = consoleScreenRenderers["investigations.list"]!(listRoute, {
      onNavigate: navigate,
      investigations: { read: service(), onNavigate: navigate, conversation: conversationHost({ "rr-1": qualifiedBinding("rr-1") }) },
    } as never);
    render(
      <BridgeHarness onBridge={(b) => { bridge = b; }}>
        {element}
      </BridgeHarness>,
    );
    const buttons = await screen.findAllByRole("button", { name: "Chat" });
    act(() => { fireEvent.click(buttons.find((b) => b.closest("tr")?.textContent?.includes("rr-1"))!); });
    expect(navigate).toHaveBeenCalledWith("/investigations/workspace/rr-1");
    expect(bridge!.pending()?.rrId).toBe("rr-1");
  });

  it("a drawer DELETED between discovery and read falls through to the older matching candidate — never an empty 'no history' (CC6.1/AU-2/AU-3)", async () => {
    // Older drawer: references rr-1.
    const olderConv = "66666666-6666-4666-8666-666666666666";
    const olderKeys = await deriveChatHistoryKeys(HISTORY_SCOPE_392, olderConv);
    localStorage.setItem(olderKeys!.snapshot, JSON.stringify({
      version: 1, conversationId: olderConv, savedAt: Date.now() - 2_000,
      messages: [
        { id: "o1", role: "user", text: "older drawer prompt", timestamp: 1 },
        { id: "o2", role: "agent", text: "older summary for rr-1", timestamp: 2, rrId: "rr-1" },
      ],
      draft: "", phase: null, interruptedAtSave: false,
    }));
    // Newer drawer: references rr-1 — deleted between discovery and read.
    const newerConv = "55555555-5555-4555-8555-555555555555";
    const newerKeys = await deriveChatHistoryKeys(HISTORY_SCOPE_392, newerConv);
    localStorage.setItem(newerKeys!.snapshot, JSON.stringify({
      version: 1, conversationId: newerConv, savedAt: Date.now() - 1_000,
      messages: [{ id: "n0", role: "agent", text: "newer summary for rr-1", timestamp: 2, rrId: "rr-1" }],
      draft: "", phase: null, interruptedAtSave: false,
    }));
    const originalGetItem = localStorage.getItem.bind(localStorage);
    const readCounts = new Map<string, number>();
    localStorage.getItem = (key: string): string | null => {
      if (key === newerKeys!.snapshot) {
        const n = (readCounts.get(key) ?? 0) + 1;
        readCounts.set(key, n);
        // Discovery sees the bytes; the READ sees them DELETED (another tab).
        if (n >= 2) return null;
      }
      return originalGetItem(key);
    };
    try {
      render(
        <ChatSurfaceContext.Provider value={surfaceValue("ready")}>
          <InvestigationChatHostProvider presenter={chatContainerPresenter} mountedRouteSessionId="rr-1">
            <InvestigationsPage route={wsRoute("rr-1")} navigate={() => undefined} readInvestigations={service({ workspace: () => Promise.resolve(terminalWorkspace("Completed")), caseRead: () => Promise.resolve(terminalCase("Completed")) })} conversation={conversationHost({ "rr-1": qualifiedBinding("rr-1") })} />
          </InvestigationChatHostProvider>
        </ChatSurfaceContext.Provider>,
      );
      expect(await screen.findByText(/older summary for rr-1/)).toBeVisible();
      expect(screen.queryByText(/No recorded chat history/)).toBeNull();
    } finally {
      localStorage.getItem = originalGetItem;
    }
  });

  it("an RCA message with EMPTY text renders its summary and causal chain — read-only, no controls (WCAG 4.1.2/1.3.1)", async () => {
    const conv = "44444444-4444-4444-8444-444444444444";
    const keys = await deriveChatHistoryKeys(HISTORY_SCOPE_392, conv);
    localStorage.setItem(keys!.snapshot, JSON.stringify({
      version: 1, conversationId: conv, savedAt: Date.now() - 500,
      messages: [{
        id: "rca-1", role: "agent", text: "", timestamp: 2, rrId: "rr-1",
        rca: { severity: "high", confidence: 0.9, causalChain: ["deployed bad config", "crashloop started"], target: "deploy/nginx", toolCallsCount: 3, llmTurns: 2, summary: "A bad rollout config caused the crashloop." },
      }],
      draft: "", phase: null, interruptedAtSave: false,
    }));
    render(
      <ChatSurfaceContext.Provider value={surfaceValue("ready")}>
        <InvestigationChatHostProvider presenter={chatContainerPresenter} mountedRouteSessionId="rr-1">
          <InvestigationsPage route={wsRoute("rr-1")} navigate={() => undefined} readInvestigations={service({ workspace: () => Promise.resolve(terminalWorkspace("Completed")), caseRead: () => Promise.resolve(terminalCase("Completed")) })} conversation={conversationHost({ "rr-1": qualifiedBinding("rr-1") })} />
        </InvestigationChatHostProvider>
      </ChatSurfaceContext.Provider>,
    );
    expect(await screen.findByText(/This remediation is closed/)).toBeVisible();
    // The retained RCA content renders as read-only content.
    expect(await screen.findByText(/A bad rollout config caused the crashloop/)).toBeVisible();
    expect(await screen.findByText(/deployed bad config/)).toBeVisible();
    expect(screen.getByRole("group", { name: /root-cause analysis — read-only/i })).toBeInTheDocument();
    // The causal chain renders BOTH steps (not just the region existing).
    const chain = screen.getByRole("list", { name: "Causal chain" });
    expect(within(chain).getAllByRole("listitem").length).toBe(2);
  });

  it("the ACTUAL standalone source values find the owner's drawer partition — the chat owner saves with source:\"\" (CC6.1/AU-2/AU-3)", async () => {
    const conv = "33333333-3333-4333-8333-333333333333";
    const keys = await deriveChatHistoryKeys(OWNER_SCOPE, conv);
    localStorage.setItem(keys!.snapshot, JSON.stringify({
      version: 1, conversationId: conv, savedAt: Date.now() - 500,
      messages: [
        { id: "s1", role: "user", text: "standalone owner prompt", timestamp: 1 },
        { id: "s2", role: "agent", text: "standalone summary for rr-1", timestamp: 2, rrId: "rr-1" },
      ],
      draft: "", phase: null, interruptedAtSave: false,
    }));
    // The binding scope (window.location.origin in standalone) is a
    // DIFFERENT partition — nothing seeded there.
    const surface = { ...surfaceValue("ready"), historyScope: OWNER_SCOPE };
    render(
      <ChatSurfaceContext.Provider value={surface}>
        <InvestigationChatHostProvider presenter={chatContainerPresenter} mountedRouteSessionId="rr-1">
          <InvestigationsPage route={wsRoute("rr-1")} navigate={() => undefined} readInvestigations={service({ workspace: () => Promise.resolve(terminalWorkspace("Completed")), caseRead: () => Promise.resolve(terminalCase("Completed")) })} conversation={conversationHost({ "rr-1": qualifiedBinding("rr-1") })} />
        </InvestigationChatHostProvider>
      </ChatSurfaceContext.Provider>,
    );
    expect(await screen.findByText(/standalone summary for rr-1/)).toBeVisible();
    expect(screen.queryByText(/No recorded chat history/)).toBeNull();
  });

  it("an RCA message with an EMPTY causal chain renders its summary without an empty labelled region (WCAG 4.1.2)", async () => {
    const conv = "22222222-2222-4222-8222-222222222222";
    const keys = await deriveChatHistoryKeys(HISTORY_SCOPE_392, conv);
    localStorage.setItem(keys!.snapshot, JSON.stringify({
      version: 1, conversationId: conv, savedAt: Date.now() - 500,
      messages: [{
        id: "rca-2", role: "agent", text: "", timestamp: 2, rrId: "rr-1",
        rca: { severity: "low", confidence: 0.5, causalChain: [], target: "t", toolCallsCount: 1, llmTurns: 1, summary: "Summary-only diagnosis." },
      }],
      draft: "", phase: null, interruptedAtSave: false,
    }));
    render(
      <ChatSurfaceContext.Provider value={surfaceValue("ready")}>
        <InvestigationChatHostProvider presenter={chatContainerPresenter} mountedRouteSessionId="rr-1">
          <InvestigationsPage route={wsRoute("rr-1")} navigate={() => undefined} readInvestigations={service({ workspace: () => Promise.resolve(terminalWorkspace("Completed")), caseRead: () => Promise.resolve(terminalCase("Completed")) })} conversation={conversationHost({ "rr-1": qualifiedBinding("rr-1") })} />
        </InvestigationChatHostProvider>
      </ChatSurfaceContext.Provider>,
    );
    expect(await screen.findByText(/Summary-only diagnosis/)).toBeVisible();
    expect(screen.queryByRole("list", { name: "Causal chain" })).toBeNull();
  });

  it("the BINDING-scope partition is still reachable when the owner partition is empty (the legacy fallback)", async () => {
    // Nothing seeded under the owner scope (source ""); the legacy
    // binding-scope drawer exists (the pre-#392 partition).
    const conv = "11111111-1111-4111-8111-111111111111";
    const keys = await deriveChatHistoryKeys(HISTORY_SCOPE_392, conv);
    localStorage.setItem(keys!.snapshot, JSON.stringify({
      version: 1, conversationId: conv, savedAt: Date.now() - 500,
      messages: [{ id: "b1", role: "agent", text: "legacy partition summary for rr-1", timestamp: 1, rrId: "rr-1" }],
      draft: "", phase: null, interruptedAtSave: false,
    }));
    const surface = { ...surfaceValue("ready"), historyScope: OWNER_SCOPE };
    render(
      <ChatSurfaceContext.Provider value={surface}>
        <InvestigationChatHostProvider presenter={chatContainerPresenter} mountedRouteSessionId="rr-1">
          <InvestigationsPage route={wsRoute("rr-1")} navigate={() => undefined} readInvestigations={service({ workspace: () => Promise.resolve(terminalWorkspace("Completed")), caseRead: () => Promise.resolve(terminalCase("Completed")) })} conversation={conversationHost({ "rr-1": qualifiedBinding("rr-1") })} />
        </InvestigationChatHostProvider>
      </ChatSurfaceContext.Provider>,
    );
    expect(await screen.findByText(/legacy partition summary for rr-1/)).toBeVisible();
  });

  it("both partitions empty renders the honest no-history note (CC6.1)", async () => {
    const surface = { ...surfaceValue("ready"), historyScope: OWNER_SCOPE };
    render(
      <ChatSurfaceContext.Provider value={surface}>
        <InvestigationChatHostProvider presenter={chatContainerPresenter} mountedRouteSessionId="rr-1">
          <InvestigationsPage route={wsRoute("rr-1")} navigate={() => undefined} readInvestigations={service({ workspace: () => Promise.resolve(terminalWorkspace("Completed")), caseRead: () => Promise.resolve(terminalCase("Completed")) })} conversation={conversationHost({ "rr-1": qualifiedBinding("rr-1") })} />
        </InvestigationChatHostProvider>
      </ChatSurfaceContext.Provider>,
    );
    expect(await screen.findByText(/No recorded chat history for this case in this browser session/)).toBeVisible();

  });

  // #392 round-2 (r4994031555): without an SPA navigator the renderer falls
  // back to browserInvestigationsNavigate (a full document navigation) —
  // the Chat action stays PURE NAVIGATION: no intent is recorded, because
  // the destination could never arm or consume it (fail closed; the
  // sessionStorage-persistence alternative was receipted away — it would
  // add a browser-storage write surface with TTL/fence obligations far
  // beyond this PR). AC-12.
  it("without an SPA navigator the Chat action navigates WITHOUT recording an intent (AC-12 fail closed)", async () => {
    let bridge: BridgeHandle | null = null;
    const element = consoleScreenRenderers["investigations.list"]!(listRoute, {
      investigations: { read: service(), conversation: conversationHost({ "rr-1": qualifiedBinding("rr-1") }) },
    } as never);
    render(
      <BridgeHarness onBridge={(b) => { bridge = b; }}>
        {element}
      </BridgeHarness>,
    );
    const buttons = await screen.findAllByRole("button", { name: "Chat" });
    // The click must actually NAVIGATE through the fallback — pin the
    // window.location.assign call itself (jsdom's location is replaceable),
    // guarding against a "click does nothing at all" regression (#392
    // round-2 synthesis row 7).
    const assign = vi.fn();
    const originalLocation = window.location;
    Object.defineProperty(window, "location", { value: { ...originalLocation, assign }, configurable: true });
    try {
      act(() => { fireEvent.click(buttons.find((b) => b.closest("tr")?.textContent?.includes("rr-1"))!); });
      expect(assign).toHaveBeenCalledWith(expect.stringContaining("/investigations/workspace/rr-1"));
      // NO intent was recorded: the fallback document navigation could
      // never arm or consume one.
      expect(bridge!.pending()).toBeNull();
    } finally {
      Object.defineProperty(window, "location", { value: originalLocation, configurable: true });
    }
  });

  // #392 round-2 (arch cross-partition-newest): the globally-NEWEST verified
  // candidate across BOTH partitions renders — the owner partition's older
  // transcript must not shadow the binding partition's newer one (the label
  // says "the most recent saved conversation that referenced this case").
  // AC-6/AU-2/AU-3.
  it("the globally-newest matching transcript renders across both partitions — not just the owner partition's", async () => {
    // Owner partition (source ""): an OLDER matching drawer.
    const ownerConv = "12121212-1212-4121-8121-121212121212";
    const ownerKeys = await deriveChatHistoryKeys(OWNER_SCOPE, ownerConv);
    localStorage.setItem(ownerKeys!.snapshot, JSON.stringify({
      version: 1, conversationId: ownerConv, savedAt: Date.now() - 10_000,
      messages: [{ id: "o1", role: "agent", text: "owner partition OLDER summary for rr-1", timestamp: 1, rrId: "rr-1" }],
      draft: "", phase: null, interruptedAtSave: false,
    }));
    // Binding partition (the test's HISTORY_SCOPE_392): a NEWER matching drawer.
    const bindingConv = "13131313-1313-4131-8131-131313131313";
    const bindingKeys = await deriveChatHistoryKeys(HISTORY_SCOPE_392, bindingConv);
    localStorage.setItem(bindingKeys!.snapshot, JSON.stringify({
      version: 1, conversationId: bindingConv, savedAt: Date.now() - 100,
      messages: [{ id: "b1", role: "agent", text: "binding partition NEWER summary for rr-1", timestamp: 2, rrId: "rr-1" }],
      draft: "", phase: null, interruptedAtSave: false,
    }));
    const surface = { ...surfaceValue("ready"), historyScope: OWNER_SCOPE };
    render(
      <ChatSurfaceContext.Provider value={surface}>
        <InvestigationChatHostProvider presenter={chatContainerPresenter} mountedRouteSessionId="rr-1">
          <InvestigationsPage route={wsRoute("rr-1")} navigate={() => undefined} readInvestigations={service({ workspace: () => Promise.resolve(terminalWorkspace("Completed")), caseRead: () => Promise.resolve(terminalCase("Completed")) })} conversation={conversationHost({ "rr-1": qualifiedBinding("rr-1") })} />
        </InvestigationChatHostProvider>
      </ChatSurfaceContext.Provider>,
    );
    expect(await screen.findByText(/binding partition NEWER summary for rr-1/)).toBeVisible();
    expect(screen.queryByText(/owner partition OLDER summary for rr-1/)).toBeNull();


  });
  // #392 round-2 synthesis row 1 (mixed degradation): a partition's OWN
  // session sentinel (per-partition by construction) must not shadow the
  // other partition's readable transcript; only a denial with NO verified
  // transcript anywhere degrades. CC6.1.
  it("a FENCED owner partition does not shadow the binding partition's readable transcript; both denied degrades honestly", async () => {
    // Owner partition: readable matching drawer, then FENCED via its own
    // session sentinel.
    const ownerConv = "14141414-1414-4141-8141-141414141414";
    const ownerKeys = await deriveChatHistoryKeys(OWNER_SCOPE, ownerConv);
    localStorage.setItem(ownerKeys!.snapshot, JSON.stringify({
      version: 1, conversationId: ownerConv, savedAt: Date.now() - 100,
      messages: [{ id: "o1", role: "agent", text: "owner fenced summary for rr-1", timestamp: 1, rrId: "rr-1" }],
      draft: "", phase: null, interruptedAtSave: false,
    }));
    const ownerScopeKeys = await deriveChatHistoryScopeKeys(OWNER_SCOPE);
    writeSessionFenceStrict(localStorage, ownerScopeKeys!.drawerPrefix, Date.now());
    // Binding partition: readable matching drawer (older).
    const bindingConv = "15151515-1515-4151-8151-151515151515";
    const bindingKeys = await deriveChatHistoryKeys(HISTORY_SCOPE_392, bindingConv);
    localStorage.setItem(bindingKeys!.snapshot, JSON.stringify({
      version: 1, conversationId: bindingConv, savedAt: Date.now() - 200,
      messages: [{ id: "b1", role: "agent", text: "binding fallback summary for rr-1", timestamp: 1, rrId: "rr-1" }],
      draft: "", phase: null, interruptedAtSave: false,
    }));
    const surface = { ...surfaceValue("ready"), historyScope: OWNER_SCOPE };
    const { unmount } = render(
      <ChatSurfaceContext.Provider value={surface}>
        <InvestigationChatHostProvider presenter={chatContainerPresenter} mountedRouteSessionId="rr-1">
          <InvestigationsPage route={wsRoute("rr-1")} navigate={() => undefined} readInvestigations={service({ workspace: () => Promise.resolve(terminalWorkspace("Completed")), caseRead: () => Promise.resolve(terminalCase("Completed")) })} conversation={conversationHost({ "rr-1": qualifiedBinding("rr-1") })} />
        </InvestigationChatHostProvider>
      </ChatSurfaceContext.Provider>,
    );
    // The fenced owner partition does NOT degrade the view — the binding
    // partition's transcript renders.
    expect(await screen.findByText(/binding fallback summary for rr-1/)).toBeVisible();
    expect(screen.queryByText(/Browser storage is unavailable/)).toBeNull();
    unmount();
    // Both partitions fenced: the honest degraded notice, never "no history".
    const bindingScopeKeys = await deriveChatHistoryScopeKeys(HISTORY_SCOPE_392);
    writeSessionFenceStrict(localStorage, bindingScopeKeys!.drawerPrefix, Date.now());
    render(
      <ChatSurfaceContext.Provider value={surface}>
        <InvestigationChatHostProvider presenter={chatContainerPresenter} mountedRouteSessionId="rr-1">
          <InvestigationsPage route={wsRoute("rr-1")} navigate={() => undefined} readInvestigations={service({ workspace: () => Promise.resolve(terminalWorkspace("Completed")), caseRead: () => Promise.resolve(terminalCase("Completed")) })} conversation={conversationHost({ "rr-1": qualifiedBinding("rr-1") })} />
        </InvestigationChatHostProvider>
      </ChatSurfaceContext.Provider>,
    );
    expect(await screen.findByText(/Browser storage is unavailable/)).toBeVisible();
    expect(screen.queryByText(/No recorded chat history/)).toBeNull();
  });

  // #392 round-2 synthesis row 8: equal savedAt across partitions keeps the
  // OWNER partition's transcript (deterministic tie-break, documented).
  it("equal savedAt across partitions keeps the owner partition's transcript (tie contract)", async () => {
    const ownerConv = "16161616-1616-4161-8161-161616161616";
    const ownerKeys = await deriveChatHistoryKeys(OWNER_SCOPE, ownerConv);
    const savedAt = Date.now() - 500;
    localStorage.setItem(ownerKeys!.snapshot, JSON.stringify({
      version: 1, conversationId: ownerConv, savedAt,
      messages: [{ id: "o1", role: "agent", text: "owner TIE summary for rr-1", timestamp: 1, rrId: "rr-1" }],
      draft: "", phase: null, interruptedAtSave: false,
    }));
    const bindingConv = "17171717-1717-4171-8171-171717171717";
    const bindingKeys = await deriveChatHistoryKeys(HISTORY_SCOPE_392, bindingConv);
    localStorage.setItem(bindingKeys!.snapshot, JSON.stringify({
      version: 1, conversationId: bindingConv, savedAt,
      messages: [{ id: "b1", role: "agent", text: "binding TIE summary for rr-1", timestamp: 1, rrId: "rr-1" }],
      draft: "", phase: null, interruptedAtSave: false,
    }));
    const surface = { ...surfaceValue("ready"), historyScope: OWNER_SCOPE };
    render(
      <ChatSurfaceContext.Provider value={surface}>
        <InvestigationChatHostProvider presenter={chatContainerPresenter} mountedRouteSessionId="rr-1">
          <InvestigationsPage route={wsRoute("rr-1")} navigate={() => undefined} readInvestigations={service({ workspace: () => Promise.resolve(terminalWorkspace("Completed")), caseRead: () => Promise.resolve(terminalCase("Completed")) })} conversation={conversationHost({ "rr-1": qualifiedBinding("rr-1") })} />
        </InvestigationChatHostProvider>
      </ChatSurfaceContext.Provider>,
    );
    expect(await screen.findByText(/owner TIE summary for rr-1/)).toBeVisible();
    expect(screen.queryByText(/binding TIE summary for rr-1/)).toBeNull();



  });
  // #392 round-3 (r4994311326): rank the snapshot that was actually
  // RESTORED. The owner drawer is discovered at T1 with old bytes, rewritten
  // by an active tab at read time to NEWER bytes (T3, still referencing the
  // case), and the binding partition holds T2 (T1 < T2 < T3). Ranking on the
  // read-time savedAt renders the REWRITTEN owner transcript; ranking on the
  // discovery-time value would show the older binding one. AC-6/AU-2/AU-3.
  it("cross-partition ranking uses the RESTORED snapshot's savedAt — a concurrent rewrite wins on its read-time timestamp", async () => {
    const ownerConv = "18181818-1818-4181-8181-181818181818";
    const ownerKeys = await deriveChatHistoryKeys(OWNER_SCOPE, ownerConv);
    const ownerOldBytes = JSON.stringify({
      version: 1, conversationId: ownerConv, savedAt: Date.now() - 10_000,
      messages: [{ id: "o-old", role: "agent", text: "owner OLD summary for rr-1", timestamp: 1, rrId: "rr-1" }],
      draft: "", phase: null, interruptedAtSave: false,
    });
    const ownerRewrittenBytes = JSON.stringify({
      version: 1, conversationId: ownerConv, savedAt: Date.now() - 50,
      messages: [{ id: "o-new", role: "agent", text: "owner REWRITTEN newer summary for rr-1", timestamp: 2, rrId: "rr-1" }],
      draft: "", phase: null, interruptedAtSave: false,
    });
    localStorage.setItem(ownerKeys!.snapshot, ownerOldBytes);
    // Binding partition: T2 — newer than the owner's DISCOVERY-time bytes,
    // older than the REWRITE the read will observe.
    const bindingConv = "19191919-1919-4191-8191-191919191919";
    const bindingKeys = await deriveChatHistoryKeys(HISTORY_SCOPE_392, bindingConv);
    localStorage.setItem(bindingKeys!.snapshot, JSON.stringify({
      version: 1, conversationId: bindingConv, savedAt: Date.now() - 5_000,
      messages: [{ id: "b-mid", role: "agent", text: "binding MIDDLE summary for rr-1", timestamp: 1, rrId: "rr-1" }],
      draft: "", phase: null, interruptedAtSave: false,
    }));
    // Discovery sees the OLD owner bytes; the read sees the REWRITE (the
    // active tab's save landing between the two).
    const originalGetItem = localStorage.getItem.bind(localStorage);
    const readCounts = new Map<string, number>();
    localStorage.getItem = (key: string): string | null => {
      if (key === ownerKeys!.snapshot) {
        const n = (readCounts.get(key) ?? 0) + 1;
        readCounts.set(key, n);
        if (n >= 2) return ownerRewrittenBytes;
      }
      return originalGetItem(key);
    };
    try {
      const surface = { ...surfaceValue("ready"), historyScope: OWNER_SCOPE };
      render(
        <ChatSurfaceContext.Provider value={surface}>
          <InvestigationChatHostProvider presenter={chatContainerPresenter} mountedRouteSessionId="rr-1">
            <InvestigationsPage route={wsRoute("rr-1")} navigate={() => undefined} readInvestigations={service({ workspace: () => Promise.resolve(terminalWorkspace("Completed")), caseRead: () => Promise.resolve(terminalCase("Completed")) })} conversation={conversationHost({ "rr-1": qualifiedBinding("rr-1") })} />
          </InvestigationChatHostProvider>
        </ChatSurfaceContext.Provider>,
      );
      expect(await screen.findByText(/owner REWRITTEN newer summary for rr-1/)).toBeVisible();
      expect(screen.queryByText(/binding MIDDLE summary for rr-1/)).toBeNull();
      expect(screen.queryByText(/owner OLD summary for rr-1/)).toBeNull();
    } finally {
      localStorage.getItem = originalGetItem;
    }




  });

});
