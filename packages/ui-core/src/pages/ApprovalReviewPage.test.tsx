import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { ApprovalReviewPage } from "./ApprovalReviewPage";
import {
  FIXTURE_REVIEWER,
  createApprovalFixtureAdapter,
  type ApprovalActor,
  type ApprovalDecisionInput,
  type ApprovalDecisionResult,
  type ApprovalReadState,
  type ApprovalReview,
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

async function readFixtureReview(requestId: string): Promise<ApprovalReview> {
  const result = await createApprovalFixtureAdapter().read(requestId);
  if (result.status !== "ready") throw new Error(`Fixture ${requestId} was not ready.`);
  return result.data;
}

function adapterWithReview(review: ApprovalReview): ApprovalReviewAdapter {
  return createApprovalFixtureAdapter({
    reviewStates: {
      [review.id]: {
        status: "ready",
        data: review,
        observedAt: "2026-10-31T14:00:00Z",
      },
    },
  });
}

function renderReview(
  adapter: ApprovalReviewAdapter,
  requestId = "rar-demo-02",
  reviewer: ApprovalActor = FIXTURE_REVIEWER,
) {
  return render(
    <ApprovalReviewPage
      adapter={adapter}
      requestId={requestId}
      reviewer={reviewer}
      onBack={vi.fn()}
    />,
  );
}

describe("ApprovalReviewPage decision boundaries", () => {
  it("keeps the decision form ahead of supporting evidence with distinct action styles", async () => {
    renderReview(createApprovalFixtureAdapter());
    const decision = await screen.findByRole("heading", { name: "Review and decide" });
    const evidence = screen.getByRole("heading", { name: "Related recorded evidence" });
    expect(decision.compareDocumentPosition(evidence) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(screen.getByRole("button", { name: "Approve" })).toHaveClass("kn-approval-approve");
    expect(screen.getByRole("button", { name: "Reject" })).toHaveClass("kn-approval-reject");
  });

  it("does not send twice when confirmation is activated twice before a render", async () => {
    const decision = deferred<ApprovalDecisionResult>();
    const decide = vi.fn(() => decision.promise);
    const adapter = createApprovalFixtureAdapter({ decide });
    renderReview(adapter);
    await screen.findByText("Deployment/demo-operator");
    fireEvent.change(screen.getByLabelText("Decision reason"), { target: { value: "Reviewed." } });
    fireEvent.click(screen.getByRole("button", { name: "Approve" }));
    const confirm = screen.getByRole("button", { name: "Confirm Approved" });
    act(() => { fireEvent.click(confirm); fireEvent.click(confirm); });
    expect(decide).toHaveBeenCalledTimes(1);
  });

  it("does not send when the deadline passes while confirmation is open", async () => {
    let now = Date.parse("2026-10-31T14:00:00Z");
    const decide = vi.fn(async (): Promise<ApprovalDecisionResult> => ({ status: "expired", message: "Expired" }));
    const adapter = createApprovalFixtureAdapter({ now: () => now, decide });
    renderReview(adapter);
    await screen.findByText("Deployment/demo-operator");
    fireEvent.change(screen.getByLabelText("Decision reason"), { target: { value: "Reviewed." } });
    fireEvent.click(screen.getByRole("button", { name: "Approve" }));
    now = Date.parse("2026-10-31T14:14:00Z");
    fireEvent.click(screen.getByRole("button", { name: "Confirm Approved" }));
    expect(decide).not.toHaveBeenCalled();
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Approve" })).toBeDisabled();
  });

  it.each(["unknown", "stale", "forbidden", "expired", "conflict"] as const)(
    "requires an explicit current reread before another send after a %s outcome",
    async (status) => {
      const base = createApprovalFixtureAdapter();
      const read = vi.fn(base.read.bind(base));
      const decide = vi.fn(async (): Promise<ApprovalDecisionResult> => ({
        status,
        message: `Fixture ${status} outcome.`,
      }));
      const adapter: ApprovalReviewAdapter = { ...base, read, decide };

      renderReview(adapter);
      expect(await screen.findByText("Deployment/demo-operator")).toBeInTheDocument();
      fireEvent.change(screen.getByLabelText("Decision reason"), { target: { value: "Needs another review." } });
      fireEvent.click(screen.getByRole("button", { name: "Reject" }));
      fireEvent.click(await screen.findByRole("button", { name: "Confirm Rejected" }));

      await waitFor(() => expect(screen.getByTestId("approval-decision-outcome")).toHaveAttribute("data-outcome", status));
      expect(read).toHaveBeenCalledTimes(2);
      expect(screen.getByRole("button", { name: "Approve" })).toBeDisabled();
      fireEvent.click(screen.getByRole("button", { name: "Approve" }));
      expect(decide).toHaveBeenCalledTimes(1);

      fireEvent.click(screen.getByRole("button", { name: "Re-read current review" }));
      await waitFor(() => expect(read).toHaveBeenCalledTimes(3));
      expect(screen.getByRole("button", { name: "Approve" })).toBeEnabled();
    },
  );

  it("uses the reconciled current state when a failed decision is found resolved", async () => {
    const base = createApprovalFixtureAdapter();
    const pending = await base.read("rar-demo-02");
    const resolved = structuredClone(await base.read("rar-demo-02"));
    if (pending.status !== "ready" || resolved.status !== "ready") throw new Error("Fixture read was not ready.");
    resolved.data.decision = {
      status: "approved",
      decision: "Approved",
      actor: FIXTURE_REVIEWER,
      reason: "Resolved outside this preview.",
      decidedAt: "2026-10-31T14:05:00Z",
    };
    const read = vi.fn()
      .mockResolvedValueOnce(pending)
      .mockResolvedValueOnce(resolved);
    const adapter: ApprovalReviewAdapter = {
      ...base,
      read,
      decide: vi.fn(async (): Promise<ApprovalDecisionResult> => ({ status: "unknown", message: "Write outcome is unknown." })),
    };

    renderReview(adapter);
    expect(await screen.findByText("Deployment/demo-operator")).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText("Decision reason"), { target: { value: "Reviewing the current state." } });
    fireEvent.click(screen.getByRole("button", { name: "Approve" }));
    fireEvent.click(await screen.findByRole("button", { name: "Confirm Approved" }));

    expect(await screen.findByText("Approved by Morgan Lee")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Approve" })).not.toBeInTheDocument();
    expect(screen.getByTestId("approval-decision-outcome")).toHaveAttribute("data-outcome", "unknown");
  });

  it.each([
    ["request ID", { requestId: "rar-demo-03", requestUid: "rar-demo-02-uid" }],
    ["request UID", { requestId: "rar-demo-02", requestUid: "different-uid" }],
  ] as const)("does not apply an accepted receipt with a mismatched %s", async (_field, receiptIdentity) => {
    const base = createApprovalFixtureAdapter();
    const read = vi.fn(base.read.bind(base));
    const adapter: ApprovalReviewAdapter = {
      ...base,
      read,
      decide: vi.fn(async (): Promise<ApprovalDecisionResult> => ({
        status: "accepted",
        receipt: {
          ...receiptIdentity,
          decision: "Approved",
          actor: FIXTURE_REVIEWER,
          reason: "Keep this receipt scoped.",
          decidedAt: "2026-10-31T14:05:00Z",
          source: "fixture",
        },
      })),
    };

    renderReview(adapter);
    expect(await screen.findByText("Deployment/demo-operator")).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText("Decision reason"), { target: { value: "Keep this receipt scoped." } });
    fireEvent.click(screen.getByRole("button", { name: "Approve" }));
    fireEvent.click(await screen.findByRole("button", { name: "Confirm Approved" }));

    await waitFor(() => expect(screen.getByTestId("approval-decision-outcome")).toHaveAttribute("data-outcome", "unknown"));
    expect(read).toHaveBeenCalledTimes(2);
    expect(screen.queryByText("Approved by Morgan Lee")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Approve" })).toBeDisabled();
  });

  it("shows unavailable when the initial review read rejects", async () => {
    const base = createApprovalFixtureAdapter();
    const adapter: ApprovalReviewAdapter = {
      ...base,
      read: vi.fn().mockRejectedValue(new Error("read failed")),
    };

    renderReview(adapter);

    expect(await screen.findByRole("alert")).toHaveTextContent("approval request rar-demo-02 is unavailable");
  });

  it("gates blank reviewer identity, whitespace workflow references, and past deadlines", async () => {
    const blankReviewer: ApprovalActor = { displayName: "  ", principal: "  ", role: "reviewer" };
    const blankReviewerAdapter = createApprovalFixtureAdapter();
    renderReview(blankReviewerAdapter, "rar-demo-02", blankReviewer);
    expect(await screen.findByText("Deployment/demo-operator")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Approve" })).toBeDisabled();
    expect(screen.getByText(/reviewer identity is required/i)).toBeInTheDocument();
  });

  it("does not enable decisions for whitespace workflow references", async () => {
    const review = await readFixtureReview("rar-demo-02");
    review.workflow = { ...review.workflow!, id: "  ", version: "1.0.7" };
    const adapter = adapterWithReview(review);

    renderReview(adapter, review.id);
    expect(await screen.findByText(/Exact workflow ID and version are unknown/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Approve" })).toBeDisabled();
  });

  it("decides by trusted principal, not a browser-facing RAR UID (#163 name-based contract)", async () => {
    const review = await readFixtureReview("rar-demo-02");
    review.uid = "  ";
    const adapter = adapterWithReview(review);

    renderReview(adapter, review.id);
    // No UID guard and no UID-based guard message: eligibility is the
    // reviewer principal, exact workflow identity, deadline and pending state.
    expect(screen.queryByText(/server-issued RAR UID is unknown/i)).not.toBeInTheDocument();
    const approve = await screen.findByRole("button", { name: "Approve" });
    expect(approve).toBeEnabled();
  });

  it("does not enable decisions when the deadline was already past at read observation", async () => {
    const review = await readFixtureReview("rar-demo-02");
    review.deadline = "2026-10-31T13:59:00Z";
    const adapter = adapterWithReview(review);

    renderReview(adapter, review.id);
    expect(await screen.findByText(/deadline has passed/i)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Reject" })).toBeDisabled();
  });

  it("uses the adapter clock instead of the historical read observation for expiry", async () => {
    const review = await readFixtureReview("rar-demo-02");
    const adapter = createApprovalFixtureAdapter({
      reviewStates: {
        [review.id]: {
          status: "ready",
          data: review,
          observedAt: "2026-10-31T14:00:00Z",
        },
      },
      now: () => Date.parse("2026-10-31T14:14:00Z"),
    });

    renderReview(adapter, review.id);
    expect(await screen.findByText(/deadline has passed/i)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Approve" })).toBeDisabled();
  });

  it("renders supplied workflow parameters as read-only values", async () => {
    const review = await readFixtureReview("rar-demo-02");
    review.workflow = {
      ...review.workflow!,
      parameters: { memoryLimit: "768Mi", rolloutMode: "gitops" },
    };
    const adapter = adapterWithReview(review);

    renderReview(adapter, review.id);
    expect(await screen.findByText("memoryLimit")).toBeInTheDocument();
    expect(screen.getByText("768Mi")).toBeInTheDocument();
    expect(screen.getByText("rolloutMode")).toBeInTheDocument();
    expect(screen.getByText("gitops")).toBeInTheDocument();
    expect(screen.queryByRole("textbox", { name: "memoryLimit" })).not.toBeInTheDocument();
  });
});

describe("ApprovalReviewPage confidence display (#180)", () => {
  // kubernaut #2586 / console #180: a reviewer must be able to distinguish
  // RCA certainty from workflow fit before approving; unknown and zero stay
  // distinct. FedRAMP AC-3/AU-6, SOC2 CC4.1 intent.
  it("keeps a low RCA confidence visibly separate from a high workflow-selection confidence", async () => {
    renderReview(createApprovalFixtureAdapter(), "rar-demo-02");
    await screen.findByText("Deployment/demo-operator");
    const rca = screen.getByTestId("kn-approval-rca-confidence");
    const workflow = screen.getByTestId("kn-approval-workflow-confidence");
    expect(rca).toHaveTextContent("42%");
    expect(workflow).toHaveTextContent("90%");
    expect(screen.getByTestId("kn-approval-confidence-level")).toHaveTextContent("High");
    expect(screen.getByTestId("kn-approval-confidence-level")).toHaveTextContent("qualifies workflow selection");
  });

  it("shows a missing RCA confidence as unknown, not 0%, and keeps decisions available", async () => {
    renderReview(createApprovalFixtureAdapter(), "rar-demo-03");
    await screen.findByText("StatefulSet/orders-db");
    const rca = screen.getByTestId("kn-approval-rca-confidence");
    expect(rca).toHaveTextContent("Unknown");
    expect(rca).not.toHaveTextContent("0%");
    expect(screen.getByTestId("kn-approval-workflow-confidence")).toHaveTextContent("76%");
    // RCA confidence is optional: its absence alone must not gate the decision.
    expect(screen.getByRole("button", { name: "Approve" })).toBeEnabled();
  });

  it("shows an explicit zero RCA confidence as 0%, distinct from unknown", async () => {
    renderReview(createApprovalFixtureAdapter(), "rar-demo-04");
    await screen.findByText("Deployment/search-api");
    const rca = screen.getByTestId("kn-approval-rca-confidence");
    expect(rca).toHaveTextContent("0%");
    expect(rca).not.toHaveTextContent("Unknown");
    expect(screen.getByTestId("kn-approval-workflow-confidence")).toHaveTextContent("88%");
  });

  it("blocks decisions with a dedicated guard when a partial read omits the required workflow confidence", async () => {
    const base = createApprovalFixtureAdapter();
    const ready = await base.read("rar-demo-02");
    if (ready.status !== "ready") throw new Error("Fixture read was not ready.");
    const adapter = createApprovalFixtureAdapter({
      reviewStates: {
        "rar-demo-02": {
          status: "partial",
          data: ready.data,
          missingFields: ["workflowConfidence"],
          observedAt: "2026-10-31T14:00:00Z",
        },
      },
    });

    renderReview(adapter, "rar-demo-02");
    await screen.findByText("Deployment/demo-operator");
    expect(screen.getByText("Workflow-selection confidence is missing from this read.")).toBeInTheDocument();
    expect(screen.getByTestId("kn-approval-workflow-confidence")).toHaveTextContent("Unknown");
    expect(screen.getByRole("button", { name: "Approve" })).toBeDisabled();
  });

  it("does not show the workflow-confidence guard for a partial read missing an unrelated field", async () => {
    const base = createApprovalFixtureAdapter();
    const ready = await base.read("rar-demo-02");
    if (ready.status !== "ready") throw new Error("Fixture read was not ready.");
    const adapter = createApprovalFixtureAdapter({
      reviewStates: {
        "rar-demo-02": {
          status: "partial",
          data: ready.data,
          missingFields: ["relatedEvidence[0].id"],
          observedAt: "2026-10-31T14:00:00Z",
        },
      },
    });

    renderReview(adapter, "rar-demo-02");
    await screen.findByText("Deployment/demo-operator");
    expect(screen.queryByText("Workflow-selection confidence is missing from this read.")).not.toBeInTheDocument();
    // the generic partial-read guard still blocks, and the supplied workflow confidence still renders
    expect(screen.getByText(/not fresh enough for a decision/i)).toBeInTheDocument();
    expect(screen.getByTestId("kn-approval-workflow-confidence")).toHaveTextContent("90%");
    expect(screen.getByRole("button", { name: "Approve" })).toBeDisabled();
  });

  it("renders RCA confidence as unknown when a partial read marks it missing, not the retained value", async () => {
    const base = createApprovalFixtureAdapter();
    const ready = await base.read("rar-demo-02");
    if (ready.status !== "ready") throw new Error("Fixture read was not ready.");
    const adapter = createApprovalFixtureAdapter({
      reviewStates: {
        "rar-demo-02": {
          status: "partial",
          // data still retains the previously supplied 0.42 RCA confidence;
          // the partial read says the field is missing, so it must not render.
          data: ready.data,
          missingFields: ["rcaConfidence"],
          observedAt: "2026-10-31T14:00:00Z",
        },
      },
    });

    renderReview(adapter, "rar-demo-02");
    await screen.findByText("Deployment/demo-operator");
    const rca = screen.getByTestId("kn-approval-rca-confidence");
    expect(rca).toHaveTextContent("Unknown");
    expect(rca).not.toHaveTextContent("42%");
    expect(rca).toHaveAttribute("data-known", "false");
    // the supplied workflow confidence still renders; it is not marked missing
    expect(screen.getByTestId("kn-approval-workflow-confidence")).toHaveTextContent("90%");
    expect(screen.getByRole("button", { name: "Approve" })).toBeDisabled();
  });

  it("presents the recorded approval rationale on the review surface", async () => {
    renderReview(createApprovalFixtureAdapter(), "rar-demo-02");
    await screen.findByText("Deployment/demo-operator");
    expect(screen.getByTestId("kn-approval-rationale")).toHaveTextContent(/Argo CD desired-state path/);
  });
});

describe("ApprovalReviewPage scope fencing", () => {
  it("ignores a decision receipt from an earlier visit after navigating A to B to A", async () => {
    const base = createApprovalFixtureAdapter();
    const decision = deferred<ApprovalDecisionResult>();
    const adapter: ApprovalReviewAdapter = { ...base, decide: vi.fn(() => decision.promise) };
    const page = (id: string) => <ApprovalReviewPage adapter={adapter} requestId={id} reviewer={FIXTURE_REVIEWER} onBack={vi.fn()} />;
    const view = render(page("rar-demo-02"));
    await screen.findByText("Deployment/demo-operator");
    fireEvent.change(screen.getByLabelText("Decision reason"), { target: { value: "Previous visit." } });
    fireEvent.click(screen.getByRole("button", { name: "Approve" }));
    fireEvent.click(screen.getByRole("button", { name: "Confirm Approved" }));
    view.rerender(page("rar-demo-03"));
    await screen.findByText("StatefulSet/orders-db");
    view.rerender(page("rar-demo-02"));
    await screen.findByText("Deployment/demo-operator");
    await act(async () => decision.resolve({ status: "accepted", receipt: { requestId: "rar-demo-02", requestUid: "rar-demo-02-uid", decision: "Approved", actor: FIXTURE_REVIEWER, reason: "Previous visit.", decidedAt: "2026-10-31T14:05:00Z", source: "fixture" } }));
    expect(screen.queryByText("Approved by Morgan Lee")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Approve" })).toBeEnabled();
  });

  it("ignores evidence from an earlier visit after navigating A to B to A", async () => {
    const base = createApprovalFixtureAdapter();
    const evidence = deferred<ApprovalReadState<import("../lib/approval-review").ApprovalRelatedEvidence>>();
    const adapter: ApprovalReviewAdapter = { ...base, retryEvidence: vi.fn(() => evidence.promise) };
    const page = (id: string) => <ApprovalReviewPage adapter={adapter} requestId={id} reviewer={FIXTURE_REVIEWER} onBack={vi.fn()} />;
    const view = render(page("rar-demo-02"));
    await screen.findByText("Deployment/demo-operator");
    fireEvent.click(screen.getByRole("button", { name: "Retry related evidence" }));
    view.rerender(page("rar-demo-03"));
    await screen.findByText("StatefulSet/orders-db");
    view.rerender(page("rar-demo-02"));
    await screen.findByText("Deployment/demo-operator");
    await act(async () => evidence.resolve({ status: "ready", observedAt: "2026-10-31T14:00:00Z", data: { kind: "items", data: [{ id: "old", occurredAt: null, category: "fixture", summary: "Evidence from the previous visit", actor: null, redacted: false }] } }));
    expect(screen.queryByText(/Evidence from the previous visit/)).not.toBeInTheDocument();
    expect(screen.getByText("Related evidence is unavailable", { selector: "strong" })).toBeInTheDocument();
  });

  it("ignores a late initial read after the request scope changes", async () => {
    const base = createApprovalFixtureAdapter();
    const read02 = deferred<ApprovalReadState<ApprovalReview>>();
    const read03 = deferred<ApprovalReadState<ApprovalReview>>();
    const adapter: ApprovalReviewAdapter = {
      ...base,
      read: vi.fn((requestId) => requestId === "rar-demo-02" ? read02.promise : read03.promise),
    };
    const view = renderReview(adapter, "rar-demo-02");

    view.rerender(
      <ApprovalReviewPage
        adapter={adapter}
        requestId="rar-demo-03"
        reviewer={FIXTURE_REVIEWER}
        onBack={vi.fn()}
      />,
    );
    await act(async () => read03.resolve(await base.read("rar-demo-03")));
    expect(await screen.findByText("StatefulSet/orders-db")).toBeInTheDocument();
    await act(async () => read02.resolve(await base.read("rar-demo-02")));
    expect(screen.queryByText("Deployment/demo-operator")).not.toBeInTheDocument();
  });

  it("ignores a late rejected initial read after the request scope changes", async () => {
    const base = createApprovalFixtureAdapter();
    const read02 = deferred<ApprovalReadState<ApprovalReview>>();
    const read03 = deferred<ApprovalReadState<ApprovalReview>>();
    const adapter: ApprovalReviewAdapter = {
      ...base,
      read: vi.fn((requestId) => requestId === "rar-demo-02" ? read02.promise : read03.promise),
    };
    const view = renderReview(adapter, "rar-demo-02");

    view.rerender(
      <ApprovalReviewPage
        adapter={adapter}
        requestId="rar-demo-03"
        reviewer={FIXTURE_REVIEWER}
        onBack={vi.fn()}
      />,
    );
    await act(async () => read03.resolve(await base.read("rar-demo-03")));
    expect(await screen.findByText("StatefulSet/orders-db")).toBeInTheDocument();
    await act(async () => read02.reject(new Error("stale read failed")));
    expect(screen.queryByText(/stale read failed/i)).not.toBeInTheDocument();
    expect(screen.queryByText("approval request rar-demo-03 is unavailable")).not.toBeInTheDocument();
  });

  it("ignores a late decision receipt after request scope changes", async () => {
    const base = createApprovalFixtureAdapter();
    const decision = deferred<ApprovalDecisionResult>();
    const adapter: ApprovalReviewAdapter = { ...base, decide: vi.fn(() => decision.promise) };
    const view = renderReview(adapter, "rar-demo-02");

    expect(await screen.findByText("Deployment/demo-operator")).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText("Decision reason"), { target: { value: "Keep this draft scoped." } });
    fireEvent.click(screen.getByRole("button", { name: "Approve" }));
    fireEvent.click(await screen.findByRole("button", { name: "Confirm Approved" }));

    view.rerender(
      <ApprovalReviewPage
        adapter={adapter}
        requestId="rar-demo-03"
        reviewer={FIXTURE_REVIEWER}
        onBack={vi.fn()}
      />,
    );
    expect(await screen.findByText("StatefulSet/orders-db")).toBeInTheDocument();
    await act(async () => decision.resolve({
      status: "accepted",
      receipt: {
        requestId: "rar-demo-02",
        requestUid: "rar-demo-02-uid",
        decision: "Approved",
        actor: FIXTURE_REVIEWER,
        reason: "Keep this draft scoped.",
        decidedAt: "2026-10-31T14:05:00Z",
        source: "fixture",
      },
    }));
    expect(screen.queryByText("Approved by Morgan Lee")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Approve" })).toBeEnabled();
  });

  it("ignores late evidence after request scope changes", async () => {
    const base = createApprovalFixtureAdapter();
    const evidence = deferred<ApprovalReadState<import("../lib/approval-review").ApprovalRelatedEvidence>>();
    const adapter: ApprovalReviewAdapter = {
      ...base,
      retryEvidence: vi.fn(() => evidence.promise),
    };
    const view = renderReview(adapter, "rar-demo-02");

    expect(await screen.findByText("Deployment/demo-operator")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Retry related evidence" }));
    view.rerender(
      <ApprovalReviewPage
        adapter={adapter}
        requestId="rar-demo-03"
        reviewer={FIXTURE_REVIEWER}
        onBack={vi.fn()}
      />,
    );
    expect(await screen.findByText("StatefulSet/orders-db")).toBeInTheDocument();
    await act(async () => evidence.resolve({ status: "ready", data: { kind: "items", data: [] }, observedAt: "2026-10-31T14:00:00Z" }));
    expect(screen.queryByTestId("approval-evidence-evt-demo-02")).not.toBeInTheDocument();
    expect(screen.getByText(/event identifier is not supplied/i)).toBeInTheDocument();
  });

  it("does not reread when an equal reviewer object is replaced", async () => {
    const base = createApprovalFixtureAdapter();
    const read = vi.fn(base.read.bind(base));
    const adapter: ApprovalReviewAdapter = { ...base, read };
    const view = renderReview(adapter);

    expect(await screen.findByText("Deployment/demo-operator")).toBeInTheDocument();
    expect(read).toHaveBeenCalledTimes(1);
    fireEvent.change(screen.getByLabelText("Decision reason"), { target: { value: "Keep this draft." } });

    view.rerender(
      <ApprovalReviewPage
        adapter={adapter}
        requestId="rar-demo-02"
        reviewer={{ ...FIXTURE_REVIEWER }}
        onBack={vi.fn()}
      />,
    );

    expect(read).toHaveBeenCalledTimes(1);
    expect(screen.getByLabelText("Decision reason")).toHaveValue("Keep this draft.");
  });

  it("clears draft and confirmation when the reviewer scope changes", async () => {
    const adapter = createApprovalFixtureAdapter();
    const view = renderReview(adapter, "rar-demo-02");

    expect(await screen.findByText("Deployment/demo-operator")).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText("Decision reason"), { target: { value: "Reviewer-scoped draft." } });
    fireEvent.click(screen.getByRole("button", { name: "Reject" }));
    expect(await screen.findByRole("dialog")).toBeInTheDocument();

    const replacementReviewer: ApprovalActor = {
      displayName: "Taylor Smith",
      principal: "operator-b-2",
      role: "reviewer",
    };
    view.rerender(
      <ApprovalReviewPage
        adapter={adapter}
        requestId="rar-demo-02"
        reviewer={replacementReviewer}
        onBack={vi.fn()}
      />,
    );

    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    expect(screen.getByLabelText("Decision reason")).toHaveValue("");
    expect(screen.queryByText("Reviewer-scoped draft.")).not.toBeInTheDocument();
  });
});

// ────────────────────────────────────────────────────────────────────────────
// #163: live name-based contract behaviors
// ────────────────────────────────────────────────────────────────────────────

// #2783: the server-issued reviewed-content binding (kubernaut#2760). Opaque,
// forwarded verbatim; the browser never derives or inspects it.
const LIVE_REVIEW_TOKEN = `v1:${"5c".repeat(32)}`;

function liveReview(overrides: Partial<ApprovalReview> = {}): ApprovalReview {
  return {
    id: "rar-rr-1",
    requestNamespace: "kubernaut-system",
    uid: null,
    parentRequestId: "rr-1",
    target: { kind: "Deployment", name: "checkout-api", namespace: "payments" },
    source: { clusterId: "spoke-a", environment: "prometheus" },
    submitter: null,
    reviewer: null,
    createdAt: null,
    deadline: "2027-01-01T00:00:00Z",
    expired: false,
    approvalRationale: "Policy requires human approval",
    investigationSummary: "Investigated",
    workflow: { id: "wf-1", version: "1.0.0", displayName: null, rationale: null, parameters: null },
    workflowConfidence: 0.9,
    rcaConfidence: 0.4,
    confidenceLevel: "High",
    reviewedContentVersion: "live-fingerprint",
    reviewToken: LIVE_REVIEW_TOKEN,
    relatedEvidence: {
      status: "ready",
      data: {
        kind: "parent-evidence",
        state: "complete",
        missingFields: [],
        projection: {
          parentRequestId: "rr-1",
          overallPhase: "AwaitingApproval",
          target: { kind: "Deployment", name: "checkout-api", namespace: "payments" },
          source: { clusterId: "spoke-a", environment: "prometheus" },
          approvalRequiredBy: "2027-01-01T00:00:00Z",
          decision: null,
          decidedBy: null,
          decidedAt: null,
          expired: false,
        },
      },
      observedAt: "2026-12-02T00:00:00Z",
    },
    decision: { status: "pending", decision: null, actor: null, reason: null, decidedAt: null },
    ...overrides,
  };
}

function liveAdapter(options: {
  review?: ApprovalReview;
  decide?: (input: ApprovalDecisionInput) => Promise<ApprovalDecisionResult>;
  onAuthLost?: () => void;
} = {}): ApprovalReviewAdapter {
  const review = options.review ?? liveReview();
  const reviewState: ApprovalReadState<ApprovalReview> = { status: "ready", data: review, observedAt: "2026-12-02T00:00:00Z" };
  return {
    source: "live",
    now: () => Date.parse("2026-12-02T00:00:00Z"),
    onAuthLost: options.onAuthLost,
    list: async () => ({ status: "ready", data: [], observedAt: "2026-12-02T00:00:00Z" }),
    read: async () => reviewState,
    retryEvidence: async () => review.relatedEvidence,
    decide: options.decide ?? (async () => ({ status: "unknown", message: "not scripted" })),
  };
}

const LIVE_REVIEWER: ApprovalActor = { displayName: null, principal: "iss\u0000sub-op-b", role: "reviewer" };

describe("ApprovalReviewPage live contract (#163)", () => {
  it("renders no RAR UID row and decides without a browser-facing UID", async () => {
    renderReview(liveAdapter(), "rar-rr-1", LIVE_REVIEWER);
    expect(await screen.findByRole("heading", { name: "Review and decide" })).toBeInTheDocument();
    expect(screen.queryByText("RAR UID")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Approve" })).toBeEnabled();
  });

  it("decides with a null display name (principal-only reviewer identity)", async () => {
    renderReview(liveAdapter(), "rar-rr-1", LIVE_REVIEWER);
    await screen.findByRole("heading", { name: "Review and decide" });
    expect(screen.getByRole("button", { name: "Reject" })).toBeEnabled();
    expect(screen.queryByText(/non-blank reviewer identity/i)).not.toBeInTheDocument();
  });

  it("blocks decisions on the server-authoritative expired flag even with a future deadline", async () => {
    renderReview(liveAdapter({ review: liveReview({ expired: true }) }), "rar-rr-1", LIVE_REVIEWER);
    expect(await screen.findByText(/The server marks this approval as expired/i)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Approve" })).toBeDisabled();
  });

  it("keeps a no-deadline RAR decidable with a muted note (the server enforces its own deadline)", async () => {
    renderReview(liveAdapter({ review: liveReview({ deadline: null }) }), "rar-rr-1", LIVE_REVIEWER);
    await screen.findByRole("heading", { name: "Review and decide" });
    expect(screen.getByRole("note")).toHaveTextContent(/No deadline recorded; the server enforces its own deadline/i);
    expect(screen.getByRole("button", { name: "Approve" })).toBeEnabled();
  });

  it("renders live confirmation copy and never claims no live decision is submitted", async () => {
    const decide = vi.fn(async () => ({
      status: "accepted" as const,
      receipt: {
        source: "live" as const,
        requestId: "rar-rr-1",
        requestUid: null,
        decision: "Approved" as const,
        decidedBy: "op-a",
        decidedAt: "2026-12-02T00:01:00Z",
      },
    }));
    renderReview(liveAdapter({ decide }), "rar-rr-1", LIVE_REVIEWER);
    await screen.findByRole("heading", { name: "Review and decide" });
    fireEvent.change(screen.getByLabelText("Decision reason"), { target: { value: "Justified." } });
    fireEvent.click(screen.getByRole("button", { name: "Approve" }));
    expect(await screen.findByRole("dialog")).toHaveTextContent(/before this decision is recorded/i);
    expect(screen.getByText(/This submits the recorded decision/i)).toBeInTheDocument();
    expect(screen.queryByText(/No live decision is submitted/i)).not.toBeInTheDocument();
    // The confirmation ledger shows the observed read time.
    expect(screen.getByText("Reviewed at")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Confirm Approved" }));
    expect(await screen.findByText(/Approved by op-a/i)).toBeInTheDocument();
    // Live attribution renders the server record, and the reason is honest
    // about not being returned by the read.
    expect(screen.getByText(/Reason not returned by the read/i)).toBeInTheDocument();
  });

  it("forwards the review token from the review being confirmed, verbatim (#2783)", async () => {
    const decide = vi.fn(async (_input: ApprovalDecisionInput) => ({
      status: "accepted" as const,
      receipt: {
        source: "live" as const,
        requestId: "rar-rr-1",
        requestUid: null,
        decision: "Approved" as const,
        decidedBy: "op-a",
        decidedAt: "2026-12-02T00:01:00Z",
      },
    }));
    renderReview(liveAdapter({ decide }), "rar-rr-1", LIVE_REVIEWER);
    await screen.findByRole("heading", { name: "Review and decide" });
    fireEvent.change(screen.getByLabelText("Decision reason"), { target: { value: "Justified." } });
    fireEvent.click(screen.getByRole("button", { name: "Approve" }));
    fireEvent.click(screen.getByRole("button", { name: "Confirm Approved" }));
    await screen.findByText(/Approved by op-a/i);
    expect(decide).toHaveBeenCalledTimes(1);
    expect(decide.mock.calls[0][0]).toMatchObject({
      requestId: "rar-rr-1",
      decision: "Approved",
      reviewToken: LIVE_REVIEW_TOKEN,
    });
    // The browser-local display fingerprint is not the wire binding.
    expect(decide.mock.calls[0][0].reviewToken).not.toBe("live-fingerprint");
  });

  it("blocks a live decision when the read carried no review token (#2783 fail-closed)", async () => {
    const decide = vi.fn(async () => ({ status: "unknown" as const, message: "not scripted" }));
    renderReview(liveAdapter({ review: liveReview({ reviewToken: null }), decide }), "rar-rr-1", LIVE_REVIEWER);
    expect(await screen.findByText(/reviewed-content binding is missing/i)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Approve" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Reject" })).toBeDisabled();
    expect(decide).not.toHaveBeenCalled();
  });

  it("offers a re-read action when the ready live read has no review token (#2783)", async () => {
    const decide = vi.fn(async () => ({ status: "unknown" as const, message: "not scripted" }));
    let reads = 0;
    const read = vi.fn(async () => {
      reads += 1;
      // First read: no binding. Re-read: eligible binding restored.
      return { status: "ready" as const, data: liveReview({ reviewToken: reads === 1 ? null : LIVE_REVIEW_TOKEN }), observedAt: "2026-12-02T00:00:00Z" };
    });
    const adapter: ApprovalReviewAdapter = { ...liveAdapter({ review: liveReview({ reviewToken: null }), decide }), read };
    renderReview(adapter, "rar-rr-1", LIVE_REVIEWER);
    expect(await screen.findByText(/reviewed-content binding is missing/i)).toBeInTheDocument();
    // The only way forward is a re-read, offered inline next to the blocked actions.
    fireEvent.click(screen.getByRole("button", { name: "Re-read current review" }));
    await waitFor(() => {
      expect(read).toHaveBeenCalledTimes(2);
    });
    // After the re-read supplies a binding, the decision actions lift.
    await waitFor(() => {
      expect(screen.getByRole("button", { name: "Approve" })).toBeEnabled();
    });
    expect(screen.queryByRole("button", { name: "Re-read current review" })).not.toBeInTheDocument();
    expect(decide).not.toHaveBeenCalled();
  });

  it("turns a stale-review denial into a re-read outcome without replaying the decision", async () => {
    const decide = vi.fn(async () => ({
      status: "stale" as const,
      message: "The server rejected the decision because the reviewed content is stale. The request was re-read; review the current content and decide again.",
    }));
    const read = vi.fn(async () => ({ status: "ready" as const, data: liveReview(), observedAt: "2026-12-02T00:00:00Z" }));
    const adapter: ApprovalReviewAdapter = { ...liveAdapter({ decide }), read };
    renderReview(adapter, "rar-rr-1", LIVE_REVIEWER);
    await screen.findByRole("heading", { name: "Review and decide" });
    fireEvent.change(screen.getByLabelText("Decision reason"), { target: { value: "Justified." } });
    fireEvent.click(screen.getByRole("button", { name: "Approve" }));
    fireEvent.click(screen.getByRole("button", { name: "Confirm Approved" }));

    const outcome = await screen.findByTestId("approval-decision-outcome");
    expect(outcome).toHaveAttribute("data-outcome", "stale");
    expect(outcome).toHaveTextContent(/Decision rejected as stale/i);
    // The stale branch reconciles by read (fresh token), never by replay, and
    // offers an explicit re-read path instead of the generic unresolved copy.
    expect(read).toHaveBeenCalledTimes(2);
    expect(decide).toHaveBeenCalledTimes(1);
    expect(outcome).not.toHaveTextContent(/still records this request as pending/i);
    expect(await screen.findByText(/No decision retry was sent automatically/i)).toBeInTheDocument();
  });

  it("blocks a new decision after an unknown outcome until a user-initiated re-read", async () => {
    let decided = false;
    const decide = vi.fn(async () => {
      decided = true;
      return { status: "unknown" as const, message: "The decision outcome is unresolved." };
    });
    const adapter = liveAdapter({ decide });
    renderReview(adapter, "rar-rr-1", LIVE_REVIEWER);
    await screen.findByRole("heading", { name: "Review and decide" });
    fireEvent.change(screen.getByLabelText("Decision reason"), { target: { value: "Justified." } });
    fireEvent.click(screen.getByRole("button", { name: "Approve" }));
    fireEvent.click(screen.getByRole("button", { name: "Confirm Approved" }));
    expect(decided).toBe(true);
    // The automatic reconciliation reread re-renders the review but keeps the
    // decision form blocked: no replay without a user-initiated fresh read.
    expect(await screen.findByTestId("approval-decision-outcome")).toHaveAttribute("data-outcome", "unknown");
    await waitFor(() => expect(screen.getByRole("button", { name: "Approve" })).toBeDisabled());
    // The user explicitly re-reads; the fresh eligible read lifts the block.
    fireEvent.click(screen.getByRole("button", { name: "Re-read current review" }));
    await waitFor(() => expect(screen.getByRole("button", { name: "Approve" })).toBeEnabled());
  });

  it("renders an authentication-required outcome when the decision write hits an auth rejection", async () => {
    const decide = vi.fn(async () => ({
      status: "authentication-required" as const,
      message: "The decision could not be submitted because the session must be re-authenticated.",
    }));
    renderReview(liveAdapter({ decide }), "rar-rr-1", LIVE_REVIEWER);
    await screen.findByRole("heading", { name: "Review and decide" });
    fireEvent.change(screen.getByLabelText("Decision reason"), { target: { value: "Justified." } });
    fireEvent.click(screen.getByRole("button", { name: "Approve" }));
    fireEvent.click(screen.getByRole("button", { name: "Confirm Approved" }));
    const outcome = await screen.findByTestId("approval-decision-outcome");
    expect(outcome).toHaveAttribute("data-outcome", "authentication-required");
    expect(outcome).toHaveTextContent(/Sign-in required/i);
  });

  it("renders fenced read states with distinct recovery copy", async () => {
    const adapter: ApprovalReviewAdapter = {
      ...liveAdapter(),
      read: async () => ({ status: "fenced", reason: "session", message: "The approvals session was fenced." }),
    };
    renderReview(adapter, "rar-rr-1", LIVE_REVIEWER);
    expect(await screen.findByText(/fenced until the session is re-verified/i)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /Re-verify and retry/i })).toBeInTheDocument();
  });

  it("renders the parent-evidence projection in the related evidence panel", async () => {
    renderReview(liveAdapter(), "rar-rr-1", LIVE_REVIEWER);
    expect(await screen.findByTestId("approval-parent-evidence")).toBeInTheDocument();
    expect(screen.getByText("Signal source")).toBeInTheDocument();
  });
});

describe("ApprovalReviewPage live guard matrix (#163)", () => {
  it("blocks on an invalid supplied deadline with an explicit alert", async () => {
    renderReview(liveAdapter({ review: liveReview({ deadline: "not-a-date" }) }), "rar-rr-1", LIVE_REVIEWER);
    expect(await screen.findByText(/recorded approval deadline is invalid/i)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Approve" })).toBeDisabled();
  });

  it("blocks on a past supplied deadline even when the server has not expired it", async () => {
    renderReview(liveAdapter({ review: liveReview({ deadline: "2026-01-01T00:00:00Z" }) }), "rar-rr-1", LIVE_REVIEWER);
    expect(await screen.findByText(/recorded approval deadline has passed/i)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Approve" })).toBeDisabled();
  });

  it("names the disagreement when the server expiry flag contradicts a future deadline", async () => {
    renderReview(liveAdapter({ review: liveReview({ expired: true }) }), "rar-rr-1", LIVE_REVIEWER);
    expect(await screen.findByText(/server's expiry flag is authoritative/i)).toBeInTheDocument();
  });

  it("renders a decided-elsewhere review without a decision form", async () => {
    renderReview(
      liveAdapter({
        review: liveReview({
          decision: { status: "decided-elsewhere", decision: null, actor: { displayName: "op-a", principal: null, role: "reviewer" }, reason: null, decidedAt: "2026-12-02T00:00:00Z" },
        }),
      }),
      "rar-rr-1",
      LIVE_REVIEWER,
    );
    expect(await screen.findAllByText("Decided elsewhere")).not.toHaveLength(0);
    expect(screen.queryByRole("button", { name: "Approve" })).not.toBeInTheDocument();
  });

  it("renders fenced related evidence with its previous projection retained", async () => {
    const review = liveReview();
    review.relatedEvidence = {
      status: "fenced",
      reason: "session",
      message: "The approvals session was fenced.",
      previous: { kind: "parent-evidence", state: "complete", missingFields: [], projection: null },
    };
    renderReview(liveAdapter({ review }), "rar-rr-1", LIVE_REVIEWER);
    expect(await screen.findByText(/fenced until the session is re-verified/i)).toBeInTheDocument();
  });

  it("renders stale and empty evidence states without gating decisions", async () => {
    const stale = liveReview();
    stale.relatedEvidence = {
      status: "stale",
      data: { kind: "parent-evidence", state: "complete", missingFields: [], projection: null },
      observedAt: "2026-12-02T00:00:00Z",
      staleSince: "2026-12-02T01:00:00Z",
    };
    renderReview(liveAdapter({ review: stale }), "rar-rr-1", LIVE_REVIEWER);
    expect(await screen.findByText(/Evidence is stale/i)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Approve" })).toBeEnabled();
  });

  it("keeps the decision blocked while the read is not fresh enough (partial without workflow confidence)", async () => {
    const review = liveReview();
    const adapter: ApprovalReviewAdapter = {
      ...liveAdapter({ review }),
      read: async () => ({ status: "partial", data: { ...review, workflowConfidence: Number.NaN }, missingFields: ["workflowConfidence"], observedAt: "2026-12-02T00:00:00Z" }),
    };
    renderReview(adapter, "rar-rr-1", LIVE_REVIEWER);
    expect(await screen.findByText(/not fresh enough for a decision/i)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Approve" })).toBeDisabled();
  });
});

describe("ApprovalReviewPage reconcile honesty (CodeRabbit follow-up)", () => {
  it("reports the reread as pending, then completed, never claiming success while in flight or failed", async () => {
    let resolveRead: (state: ApprovalReadState<ApprovalReview>) => void = () => {};
    const review = liveReview();
    let first = true;
    const adapter: ApprovalReviewAdapter = {
      ...liveAdapter({ review }),
      read: () => {
        if (first) {
          first = false;
          return Promise.resolve({ status: "ready", data: review, observedAt: "2026-12-02T00:00:00Z" } as ApprovalReadState<ApprovalReview>);
        }
        return new Promise<ApprovalReadState<ApprovalReview>>((resolve) => { resolveRead = resolve; });
      },
      decide: async () => ({ status: "unknown" as const, message: "The decision outcome is unresolved." }),
    };
    renderReview(adapter, "rar-rr-1", LIVE_REVIEWER);
    await screen.findByRole("heading", { name: "Review and decide" });
    fireEvent.change(screen.getByLabelText("Decision reason"), { target: { value: "Justified." } });
    fireEvent.click(screen.getByRole("button", { name: "Approve" }));
    fireEvent.click(screen.getByRole("button", { name: "Confirm Approved" }));

    // While the reconciliation reread is pending: pending wording, never
    // "was re-read".
    await screen.findByTestId("approval-decision-outcome");
    await waitFor(() => expect(screen.getByText(/Re-reading the authoritative request/i)).toBeInTheDocument());
    expect(screen.queryByText(/was re-read in the same trusted scope/i)).not.toBeInTheDocument();

    // The reread completes: completed wording appears.
    await act(async () => {
      resolveRead({ status: "ready", data: review, observedAt: "2026-12-02T00:00:00Z" });
    });
    await waitFor(() => expect(screen.getByText(/was re-read in the same trusted scope/i)).toBeInTheDocument());
  });

  it("reports a failed reread as unresolved instead of claiming completed verification", async () => {
    let resolveRead: (state: ApprovalReadState<ApprovalReview>) => void = () => {};
    const review = liveReview();
    let first = true;
    const adapter: ApprovalReviewAdapter = {
      ...liveAdapter({ review }),
      read: () => first
        ? (first = false, Promise.resolve({ status: "ready", data: review, observedAt: "2026-12-02T00:00:00Z" } as ApprovalReadState<ApprovalReview>))
        : new Promise<ApprovalReadState<ApprovalReview>>((resolve) => { resolveRead = resolve; }),
      decide: async () => ({ status: "unknown" as const, message: "The decision outcome is unresolved." }),
    };
    renderReview(adapter, "rar-rr-1", LIVE_REVIEWER);
    await screen.findByRole("heading", { name: "Review and decide" });
    fireEvent.change(screen.getByLabelText("Decision reason"), { target: { value: "Justified." } });
    fireEvent.click(screen.getByRole("button", { name: "Approve" }));
    fireEvent.click(screen.getByRole("button", { name: "Confirm Approved" }));
    await screen.findByTestId("approval-decision-outcome");
    await act(async () => {
      resolveRead({ status: "unavailable", message: "backend unreachable" });
    });
    await waitFor(() => expect(screen.getByText(/could not be re-read; the outcome remains unresolved/i)).toBeInTheDocument());
    expect(screen.queryByText(/was re-read in the same trusted scope/i)).not.toBeInTheDocument();
  });
});
