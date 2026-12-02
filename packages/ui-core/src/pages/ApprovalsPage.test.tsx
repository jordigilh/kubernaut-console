import { act, fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { ApprovalsPage } from "./ApprovalsPage";
import {
  createApprovalFixtureAdapter,
  type ApprovalListItem,
  type ApprovalReadState,
  type ApprovalReviewAdapter,
} from "../lib/approval-review";

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((nextResolve, nextReject) => {
    resolve = nextResolve;
    reject = nextReject;
  });
  return { promise, resolve, reject };
}

function renderApprovals(adapter: ApprovalReviewAdapter, refreshToken = 0) {
  return render(<ApprovalsPage adapter={adapter} onOpenRequest={vi.fn()} refreshToken={refreshToken} />);
}

describe("ApprovalsPage read failure boundaries", () => {
  it("qualifies the visible count as loaded fixture rows when filtered", async () => {
    renderApprovals(createApprovalFixtureAdapter());
    expect(await screen.findByRole("heading", { name: "Approval requests" })).toBeInTheDocument();
    fireEvent.change(screen.getByRole("searchbox", { name: "Filter loaded fixture requests" }), { target: { value: "rar-demo-01" } });
    expect(screen.getByText(/Showing 1 of \d+ loaded requests/)).toBeInTheDocument();
    expect(screen.queryByText("rar-demo-02")).not.toBeInTheDocument();
  });

  it("shows unavailable when the approval list read rejects", async () => {
    const base = createApprovalFixtureAdapter();
    const adapter: ApprovalReviewAdapter = {
      ...base,
      list: vi.fn().mockRejectedValue(new Error("list read failed")),
    };

    renderApprovals(adapter);

    expect(await screen.findByRole("alert")).toHaveTextContent("approval requests is unavailable");
  });

  it("ignores a late rejected list read after a refresh starts a newer read", async () => {
    const base = createApprovalFixtureAdapter();
    const first = deferred<ApprovalReadState<readonly ApprovalListItem[]>>();
    const second = deferred<ApprovalReadState<readonly ApprovalListItem[]>>();
    const adapter: ApprovalReviewAdapter = {
      ...base,
      list: vi.fn()
        .mockReturnValueOnce(first.promise)
        .mockReturnValueOnce(second.promise),
    };
    const view = renderApprovals(adapter);

    view.rerender(<ApprovalsPage adapter={adapter} onOpenRequest={vi.fn()} refreshToken={1} />);
    await act(async () => second.resolve(await base.list()));
    expect(await screen.findByText("rar-demo-01")).toBeInTheDocument();
    await act(async () => first.reject(new Error("stale list failed")));

    expect(screen.queryByText(/stale list failed/i)).not.toBeInTheDocument();
    expect(screen.queryByText("approval requests is unavailable")).not.toBeInTheDocument();
  });

  it("labels decided requests with their terminal status", async () => {
    const base = createApprovalFixtureAdapter();
    const current = await base.list();
    if (current.status !== "ready") throw new Error("fixture list was not ready");
    const statuses = ["approved", "rejected", "expired", "decided-elsewhere"] as const;
    const adapter: ApprovalReviewAdapter = {
      ...base,
      list: vi.fn().mockResolvedValue({
        ...current,
        data: statuses.map((status, index) => ({
          ...current.data[index % current.data.length],
          requestId: `rar-status-${index}`,
          status,
        })),
      }),
    };

    renderApprovals(adapter);

    const filter = await screen.findByRole("combobox");
    fireEvent.change(filter, { target: { value: "all" } });

    expect((await screen.findAllByText("Approved")).length).toBeGreaterThan(0);
    expect(screen.getAllByText("Rejected").length).toBeGreaterThan(0);
    expect(screen.getAllByText("Expired").length).toBeGreaterThan(0);
    expect(screen.getAllByText("Decided elsewhere").length).toBeGreaterThan(0);
  });
});

// ────────────────────────────────────────────────────────────────────────────
// #163: live inbox rendering
// ────────────────────────────────────────────────────────────────────────────


function liveItem(overrides: Partial<import("../lib/approval-review").ApprovalListItem> = {}): import("../lib/approval-review").ApprovalListItem {
  return {
    id: "rar-live-1",
    namespace: "kubernaut-system",
    parentRequestId: "rr-live-1",
    target: { kind: null, name: null, namespace: null },
    source: { clusterId: null, environment: null },
    submitter: null,
    createdAt: null,
    deadline: "2027-01-01T00:00:00Z",
    status: "pending",
    workflowConfidence: 0.9,
    rcaConfidence: null,
    confidenceLevel: "High",
    ...overrides,
  };
}

function liveListAdapter(state: ApprovalReadState<readonly import("../lib/approval-review").ApprovalListItem[]>): import("../lib/approval-review").ApprovalReviewAdapter {
  return {
    source: "live",
    list: async () => state,
    read: async () => ({ status: "unavailable", message: "not scripted" }),
    retryEvidence: async () => ({ status: "unavailable", message: "not scripted" }),
    decide: async () => ({ status: "unknown", message: "not scripted" }),
  };
}

describe("ApprovalsPage live inbox (#163)", () => {
  it("renders list-supplied fields with honest not-supplied markers and live search", async () => {
    renderApprovals(liveListAdapter({ status: "ready", data: [liveItem()], observedAt: "2026-12-02T00:00:00Z" }));
    expect(await screen.findByRole("heading", { name: "Approval requests" })).toBeInTheDocument();
    expect(screen.getByText("rar-live-1")).toBeInTheDocument();
    expect(screen.getByText(/Namespace: kubernaut-system · Parent: rr-live-1/)).toBeInTheDocument();
    expect(screen.getByText("Live", { exact: true })).toBeInTheDocument();
    expect(screen.queryByText("Fixture data")).not.toBeInTheDocument();

    // Live search covers only DTO-supplied fields.
    const search = screen.getByRole("searchbox", { name: "Filter loaded requests" });
    fireEvent.change(search, { target: { value: "rr-live-1" } });
    expect(screen.getByText("rar-live-1")).toBeInTheDocument();
    fireEvent.change(search, { target: { value: "no-such-thing" } });
    expect(screen.getByText(/No matching requests/i)).toBeInTheDocument();
  });

  it("renders the excluded-rows message from a partial live list", async () => {
    renderApprovals(liveListAdapter({
      status: "partial",
      data: [],
      missingFields: [],
      message: "2 requests were excluded because the decision value \"Deprecated\" is unrecognized.",
      observedAt: "2026-12-02T00:00:00Z",
    }));
    expect(await screen.findByText(/2 requests were excluded/i)).toBeInTheDocument();
  });

  it("renders a fenced live list with re-verify recovery copy", async () => {
    renderApprovals(liveListAdapter({ status: "fenced", reason: "session", message: "The approvals session was fenced." }));
    expect(await screen.findByText(/fenced until the session is re-verified/i)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /Re-verify and retry/i })).toBeInTheDocument();
  });
});
