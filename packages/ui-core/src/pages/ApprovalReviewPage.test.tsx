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
  type ApprovalRarEvidenceEvent,
  type ApprovalRarEvidencePage,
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

// ---------------------------------------------------------------------------
// kubernaut#2761 RAR-scoped review-evidence panel (A27). The adapter method
// is mocked with contract-shaped synthetic pages; the mapper itself is
// covered in approval-live.test.ts. Business cases: no-gating invariant,
// AU-6 truncation/partial honesty, honest continuation (dedupe, keep-rows).
// ---------------------------------------------------------------------------

function rarEvent(id: string, overrides: Partial<ApprovalRarEvidenceEvent> = {}): ApprovalRarEvidenceEvent {
  return {
    id,
    version: 3,
    time: "2026-12-01T10:00:00Z",
    phase: "Approval",
    category: "decision",
    type: "approval.recorded",
    action: "approve",
    outcome: "success",
    actor: { kind: "human", name: "op-a" },
    actingUser: "op-a",
    initiator: "op-a",
    reviewer: "op-b",
    reason: "Recorded justification",
    policyRef: "policy/require-human-approval",
    resource: "Deployment/checkout-api",
    severity: "info",
    clusterId: "spoke-a",
    namespace: "payments",
    legalHold: false,
    retentionDays: 90,
    ...overrides,
  };
}

function rarPage(events: readonly ApprovalRarEvidenceEvent[], overrides: Partial<ApprovalRarEvidencePage> = {}): ApprovalRarEvidencePage {
  return {
    kind: "rar-evidence",
    rarName: "rar-demo-02",
    correlationId: "corr-1",
    caseId: "case-1",
    completeness: "complete",
    truncated: false,
    hasMore: false,
    nextCursor: null,
    total: events.length,
    events,
    ...overrides,
  };
}

function adapterWithRarEvidence(script: Array<Promise<ApprovalReadState<ApprovalRarEvidencePage>>>) {
  const base = createApprovalFixtureAdapter();
  const readRarEvidence = vi.fn(() => {
    const next = script.shift();
    if (!next) return Promise.resolve({ status: "unavailable", message: "No scripted page." } as ApprovalReadState<ApprovalRarEvidencePage>);
    return next;
  });
  const adapter: ApprovalReviewAdapter = { ...base, readRarEvidence };
  return { adapter, readRarEvidence };
}

const RAR_HEADING = "Recorded review evidence (RAR audit trail)";

describe("ApprovalReviewPage RAR evidence panel (kubernaut#2761)", () => {
  it("renders no RAR evidence panel when the adapter does not speak the evidence-read contract (fixture)", async () => {
    renderReview(createApprovalFixtureAdapter());
    await screen.findByText("Deployment/demo-operator");
    expect(screen.queryByRole("heading", { name: RAR_HEADING })).not.toBeInTheDocument();
  });

  it("renders recorded events with attribution as recorded (AU-3), never asserted client-side", async () => {
    const { adapter } = adapterWithRarEvidence([
      Promise.resolve({ status: "ready", data: rarPage([rarEvent("evt-1"), rarEvent("evt-2", { actor: { kind: "service", name: "kagent" } })]), observedAt: "2026-12-01T10:05:00Z" }),
    ]);
    renderReview(adapter, "rar-demo-02");
    expect(await screen.findByTestId("rar-evidence-evt-1")).toBeInTheDocument();
    expect(screen.getByTestId("rar-evidence-evt-2")).toBeInTheDocument();
    expect(screen.getByText(/recorded as human/)).toBeInTheDocument();
    expect(screen.getByText(/recorded as service/)).toBeInTheDocument();
    expect(screen.getByTestId("rar-evidence-total")).toHaveTextContent("Point-in-time count for this page: 2.");
  });

  it("keeps Approve and Reject available when the evidence read is forbidden (no-gating invariant, AC-6)", async () => {
    const { adapter } = adapterWithRarEvidence([
      Promise.resolve({ status: "forbidden", message: "permission denied: remediation-approver grant required" }),
    ]);
    renderReview(adapter, "rar-demo-02");
    const error = await screen.findByTestId("rar-evidence-error");
    expect(error).toHaveTextContent("Review evidence is not authorized");
    expect(error).toHaveTextContent("Approve and Reject remain available");
    expect(screen.getByRole("button", { name: "Approve" })).toBeEnabled();
    expect(screen.getByRole("button", { name: "Reject" })).toBeEnabled();
  });

  it("renders the not-recorded state distinctly and recovers on explicit retry", async () => {
    const { adapter, readRarEvidence } = adapterWithRarEvidence([
      Promise.resolve({ status: "missing", message: "The server does not record review evidence for this approval request." }),
      Promise.resolve({ status: "ready", data: rarPage([rarEvent("evt-1")]), observedAt: "2026-12-01T10:05:00Z" }),
    ]);
    renderReview(adapter, "rar-demo-02");
    const error = await screen.findByTestId("rar-evidence-error");
    expect(error).toHaveTextContent("Review evidence is not recorded for this request");
    fireEvent.click(screen.getByRole("button", { name: "Retry review evidence" }));
    expect(await screen.findByTestId("rar-evidence-evt-1")).toBeInTheDocument();
    expect(readRarEvidence).toHaveBeenCalledTimes(2);
  });

  it("renders an empty first page as its own honest state, not a failure", async () => {
    const { adapter } = adapterWithRarEvidence([
      Promise.resolve({ status: "empty", observedAt: "2026-12-01T10:05:00Z" }),
    ]);
    renderReview(adapter, "rar-demo-02");
    const empty = await screen.findByTestId("rar-evidence-empty");
    expect(empty).toHaveTextContent("No review evidence was returned for this request.");
    expect(empty).toHaveTextContent("does not disable either decision");
  });

  it("surfaces a byte-trimmed page as a distinct honest note (AU-6, frozen F1)", async () => {
    const { adapter } = adapterWithRarEvidence([
      Promise.resolve({
        status: "partial",
        data: rarPage([rarEvent("evt-1")], { truncated: true, hasMore: true, nextCursor: "20", completeness: "partial", total: 40 }),
        missingFields: ["rarEvidence.truncated (page trimmed server-side to fit the output cap)"],
        observedAt: "2026-12-01T10:05:00Z",
        message: "This evidence page was trimmed server-side to fit the tool-output cap.",
      }),
    ]);
    renderReview(adapter, "rar-demo-02");
    expect(await screen.findByTestId("rar-evidence-truncated")).toHaveTextContent("trimmed server-side");
    expect(screen.getByTestId("rar-evidence-partial")).toBeInTheDocument();
    expect(screen.getByTestId("rar-evidence-load-more")).toBeInTheDocument();
  });

  it("appends continuation pages deduped by event id and forwards the server cursor verbatim", async () => {
    const { adapter, readRarEvidence } = adapterWithRarEvidence([
      Promise.resolve({ status: "ready", data: rarPage([rarEvent("evt-1"), rarEvent("evt-2")], { hasMore: true, nextCursor: "25", total: 40 }), observedAt: "2026-12-01T10:05:00Z" }),
      Promise.resolve({ status: "ready", data: rarPage([rarEvent("evt-2"), rarEvent("evt-3")], { hasMore: false, nextCursor: null, total: 3 }), observedAt: "2026-12-01T10:06:00Z" }),
    ]);
    renderReview(adapter, "rar-demo-02");
    fireEvent.click(await screen.findByTestId("rar-evidence-load-more"));
    expect(await screen.findByTestId("rar-evidence-evt-3")).toBeInTheDocument();
    // evt-2 was re-served across pages: deduped, no duplicate row.
    expect(screen.getAllByTestId("rar-evidence-evt-2")).toHaveLength(1);
    expect(screen.queryByTestId("rar-evidence-load-more")).not.toBeInTheDocument();
    expect(readRarEvidence).toHaveBeenLastCalledWith("rar-demo-02", "25");
  });

  it("keeps loaded rows and names the failure when a continuation fails, without gating decisions", async () => {
    const { adapter } = adapterWithRarEvidence([
      Promise.resolve({ status: "ready", data: rarPage([rarEvent("evt-1")], { hasMore: true, nextCursor: "25", total: 40 }), observedAt: "2026-12-01T10:05:00Z" }),
      Promise.resolve({ status: "unavailable", message: "The RAR evidence could not be read." }),
    ]);
    renderReview(adapter, "rar-demo-02");
    fireEvent.click(await screen.findByTestId("rar-evidence-load-more"));
    const note = await screen.findByTestId("rar-evidence-continuation-note");
    expect(note).toHaveTextContent("The RAR evidence could not be read.");
    // Loaded rows stay; the failure never replaces them with an error-only view.
    expect(screen.getByTestId("rar-evidence-evt-1")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Approve" })).toBeEnabled();
  });

  it("names a mid-pagination replacement (not_found) without blending page sets (frozen contract)", async () => {
    const { adapter } = adapterWithRarEvidence([
      Promise.resolve({ status: "ready", data: rarPage([rarEvent("evt-1")], { hasMore: true, nextCursor: "25", total: 40 }), observedAt: "2026-12-01T10:05:00Z" }),
      Promise.resolve({ status: "missing", message: "The server does not record review evidence for this approval request." }),
    ]);
    renderReview(adapter, "rar-demo-02");
    fireEvent.click(await screen.findByTestId("rar-evidence-load-more"));
    const note = await screen.findByTestId("rar-evidence-continuation-note");
    expect(note).toHaveTextContent("no longer resolves");
    expect(note).toHaveTextContent("loaded rows remain");
    expect(screen.getByTestId("rar-evidence-evt-1")).toBeInTheDocument();
    expect(screen.queryByTestId("rar-evidence-load-more")).not.toBeInTheDocument();
  });

  it("treats an empty continuation as the end of paging, keeping loaded rows", async () => {
    const { adapter } = adapterWithRarEvidence([
      Promise.resolve({ status: "ready", data: rarPage([rarEvent("evt-1")], { hasMore: true, nextCursor: "25", total: 40 }), observedAt: "2026-12-01T10:05:00Z" }),
      Promise.resolve({ status: "empty", observedAt: "2026-12-01T10:06:00Z" }),
    ]);
    renderReview(adapter, "rar-demo-02");
    fireEvent.click(await screen.findByTestId("rar-evidence-load-more"));
    const note = await screen.findByTestId("rar-evidence-continuation-note");
    expect(note).toHaveTextContent("No further review evidence was recorded");
    expect(screen.getByTestId("rar-evidence-evt-1")).toBeInTheDocument();
    expect(screen.queryByTestId("rar-evidence-load-more")).not.toBeInTheDocument();
  });

  it("drops a second Load-more click while a continuation is in flight (in-flight guard)", async () => {
    const continuation = deferred<ApprovalReadState<ApprovalRarEvidencePage>>();
    const { adapter, readRarEvidence } = adapterWithRarEvidence([
      Promise.resolve({ status: "ready", data: rarPage([rarEvent("evt-1")], { hasMore: true, nextCursor: "25", total: 40 }), observedAt: "2026-12-01T10:05:00Z" }),
      continuation.promise,
    ]);
    renderReview(adapter, "rar-demo-02");
    const loadMore = await screen.findByTestId("rar-evidence-load-more");
    fireEvent.click(loadMore);
    fireEvent.click(loadMore);
    expect(readRarEvidence).toHaveBeenCalledTimes(2); // first page + exactly one continuation
    await act(async () => {
      continuation.resolve({ status: "empty", observedAt: "2026-12-01T10:06:00Z" });
    });
    expect(screen.getByTestId("rar-evidence-evt-1")).toBeInTheDocument();
  });
});

describe("ApprovalReviewPage RAR evidence fail-closed paths", () => {
  it("maps a rejected first read to the honest unavailable state without gating decisions (AC-6)", async () => {
    const base = createApprovalFixtureAdapter();
    const adapter: ApprovalReviewAdapter = {
      ...base,
      readRarEvidence: () => Promise.reject(new TypeError("Failed to fetch")),
    };
    renderReview(adapter, "rar-demo-02");
    const error = await screen.findByTestId("rar-evidence-error");
    expect(error).toHaveTextContent("Review evidence is unavailable");
    expect(error).toHaveTextContent("The RAR evidence could not be read.");
    expect(screen.getByRole("button", { name: "Approve" })).toBeEnabled();
  });

  it("renders a fenced read with its distinct title and re-verify copy", async () => {
    const base = createApprovalFixtureAdapter();
    const adapter: ApprovalReviewAdapter = {
      ...base,
      readRarEvidence: () => Promise.resolve({ status: "fenced" as const, reason: "session", message: "The approvals session was fenced before this read completed." }),
    };
    renderReview(adapter, "rar-demo-02");
    const error = await screen.findByTestId("rar-evidence-error");
    expect(error).toHaveTextContent("Review evidence is fenced until the session is re-verified");
    expect(screen.getByRole("button", { name: "Re-verify and retry review evidence" })).toBeInTheDocument();
  });

  it("keeps loaded rows and names the failure when the continuation itself rejects", async () => {
    const base = createApprovalFixtureAdapter();
    let call = 0;
    const adapter: ApprovalReviewAdapter = {
      ...base,
      readRarEvidence: (_requestId: string, _cursor?: string) => {
        call += 1;
        if (call === 1) return Promise.resolve({ status: "ready" as const, data: rarPage([rarEvent("evt-1")], { hasMore: true, nextCursor: "25", total: 40 }), observedAt: "2026-12-01T10:05:00Z" });
        return Promise.reject(new TypeError("Failed to fetch"));
      },
    };
    renderReview(adapter, "rar-demo-02");
    fireEvent.click(await screen.findByTestId("rar-evidence-load-more"));
    const note = await screen.findByTestId("rar-evidence-continuation-note");
    expect(note).toHaveTextContent("The evidence continuation read failed.");
    expect(screen.getByTestId("rar-evidence-evt-1")).toBeInTheDocument();
  });

  it("recovers through retry after a rejected first read", async () => {
    const base = createApprovalFixtureAdapter();
    let call = 0;
    const adapter: ApprovalReviewAdapter = {
      ...base,
      readRarEvidence: () => {
        call += 1;
        if (call === 1) return Promise.reject(new TypeError("Failed to fetch"));
        return Promise.resolve({ status: "ready" as const, data: rarPage([rarEvent("evt-1")]), observedAt: "2026-12-01T10:05:00Z" });
      },
    };
    renderReview(adapter, "rar-demo-02");
    await screen.findByTestId("rar-evidence-error");
    fireEvent.click(screen.getByRole("button", { name: "Retry review evidence" }));
    expect(await screen.findByTestId("rar-evidence-evt-1")).toBeInTheDocument();
  });

  it("renders not-supplied event fields as not-supplied, never blank or inferred", async () => {
    const sparse = rarEvent("evt-sparse", {
      version: null, time: null, phase: null, category: null, type: null, action: null, outcome: null,
      actor: null, actingUser: null, initiator: null, reviewer: null, reason: null, policyRef: null,
      resource: null, severity: null, clusterId: null, namespace: null, legalHold: null, retentionDays: null,
    });
    const base = createApprovalFixtureAdapter();
    const adapter: ApprovalReviewAdapter = {
      ...base,
      readRarEvidence: () => Promise.resolve({ status: "ready" as const, data: rarPage([sparse]), observedAt: "2026-12-01T10:05:00Z" }),
    };
    renderReview(adapter, "rar-demo-02");
    const row = await screen.findByTestId("rar-evidence-evt-sparse");
    expect(row).toHaveTextContent("Uncategorized");
    expect(row).toHaveTextContent("Actor not recorded");
    expect(row).toHaveTextContent("Not supplied by this read");
  });

  it("renders a stale read with its observation time", async () => {
    const base = createApprovalFixtureAdapter();
    const adapter: ApprovalReviewAdapter = {
      ...base,
      readRarEvidence: () => Promise.resolve({ status: "stale" as const, data: rarPage([rarEvent("evt-1")]), observedAt: "2026-12-01T10:05:00Z", staleSince: "2026-12-01T10:10:00Z" }),
    };
    renderReview(adapter, "rar-demo-02");
    expect(await screen.findByText(/Review evidence is stale/)).toBeInTheDocument();
  });
});

describe("ApprovalReviewPage RAR evidence re-read and post-decision refresh", () => {
  it("keeps accumulated rows across a same-instance refresh (no silent collapse)", async () => {
    let call = 0;
    const base = createApprovalFixtureAdapter();
    const adapter: ApprovalReviewAdapter = {
      ...base,
      readRarEvidence: () => {
        call += 1;
        // The post-decision refresh re-serves the same page plus the
        // decision event: the merge must dedupe, not append or collapse.
        if (call === 1) return Promise.resolve({ status: "ready" as const, data: rarPage([rarEvent("evt-1")], { hasMore: true, nextCursor: "25", total: 40 }), observedAt: "2026-12-01T10:05:00Z" });
        return Promise.resolve({ status: "ready" as const, data: rarPage([rarEvent("evt-1"), rarEvent("evt-2")], { hasMore: true, nextCursor: "50", total: 40 }), observedAt: "2026-12-01T10:20:00Z" });
      },
    };
    renderReview(adapter, "rar-demo-02");
    expect(await screen.findByTestId("rar-evidence-evt-1")).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText("Decision reason"), { target: { value: "Reviewed." } });
    fireEvent.click(screen.getByRole("button", { name: "Approve" }));
    fireEvent.click(screen.getByRole("button", { name: "Confirm Approved" }));
    expect(await screen.findByTestId("rar-evidence-evt-2")).toBeInTheDocument();
    // Same instance, re-served event: exactly one row after the refresh.
    expect(screen.getAllByTestId("rar-evidence-evt-1")).toHaveLength(1);
    // Continuation state survives the refresh (best-effort point-in-time paging).
    expect(screen.getByTestId("rar-evidence-load-more")).toBeInTheDocument();
    expect(call).toBe(2);
  });

  it("keeps loaded rows and names the failure when a same-instance refresh fails", async () => {
    let call = 0;
    const base = createApprovalFixtureAdapter();
    const adapter: ApprovalReviewAdapter = {
      ...base,
      readRarEvidence: () => {
        call += 1;
        if (call === 1) return Promise.resolve({ status: "ready" as const, data: rarPage([rarEvent("evt-1")]), observedAt: "2026-12-01T10:05:00Z" });
        return Promise.resolve({ status: "unavailable" as const, message: "The RAR evidence could not be re-read." });
      },
    };
    renderReview(adapter, "rar-demo-02");
    expect(await screen.findByTestId("rar-evidence-evt-1")).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText("Decision reason"), { target: { value: "Reviewed." } });
    fireEvent.click(screen.getByRole("button", { name: "Approve" }));
    fireEvent.click(screen.getByRole("button", { name: "Confirm Approved" }));
    const note = await screen.findByTestId("rar-evidence-continuation-note");
    expect(note).toHaveTextContent("The RAR evidence could not be re-read.");
    expect(screen.getByTestId("rar-evidence-evt-1")).toBeInTheDocument();
  });

  it("refreshes the audit trail once after a decision is recorded, keeping loaded rows", async () => {
    let call = 0;
    const base = createApprovalFixtureAdapter();
    const adapter: ApprovalReviewAdapter = {
      ...base,
      readRarEvidence: () => {
        call += 1;
        if (call === 1) return Promise.resolve({ status: "ready" as const, data: rarPage([rarEvent("evt-1")]), observedAt: "2026-12-01T10:05:00Z" });
        return Promise.resolve({
          status: "ready" as const,
          data: rarPage([rarEvent("evt-1"), rarEvent("evt-decision", { category: "decision", action: "approve", actor: { kind: "human", name: "operator-b" } })]),
          observedAt: "2026-12-01T10:20:00Z",
        });
      },
    };
    renderReview(adapter, "rar-demo-02");
    expect(await screen.findByTestId("rar-evidence-evt-1")).toBeInTheDocument();
    expect(screen.queryByTestId("rar-evidence-evt-decision")).not.toBeInTheDocument();
    fireEvent.change(screen.getByLabelText("Decision reason"), { target: { value: "Reviewed." } });
    fireEvent.click(screen.getByRole("button", { name: "Approve" }));
    fireEvent.click(screen.getByRole("button", { name: "Confirm Approved" }));
    expect(await screen.findByTestId("rar-evidence-evt-decision")).toBeInTheDocument();
    // Loaded rows survive the post-decision refresh.
    expect(screen.getAllByTestId("rar-evidence-evt-1")).toHaveLength(1);
    expect(call).toBe(2);
  });
});

describe("ApprovalReviewPage RAR evidence CodeRabbit round-1 fixes", () => {
  it("offers Load-more on a byte-trimmed final page and forwards its cursor (frozen F1)", async () => {
    let call = 0;
    const base = createApprovalFixtureAdapter();
    const adapter: ApprovalReviewAdapter = {
      ...base,
      readRarEvidence: (_requestId: string, cursor?: string) => {
        call += 1;
        if (call === 1) {
          return Promise.resolve({
            status: "partial" as const,
            data: rarPage([rarEvent("evt-1")], { truncated: true, hasMore: false, nextCursor: "20", total: 40 }),
            missingFields: ["rarEvidence.truncated (page trimmed server-side to fit the output cap)"],
            observedAt: "2026-12-01T10:05:00Z",
            message: "This evidence page was trimmed server-side to fit the tool-output cap.",
          });
        }
        expect(cursor).toBe("20");
        return Promise.resolve({ status: "ready" as const, data: rarPage([rarEvent("evt-1"), rarEvent("evt-2")], { total: 40 }), observedAt: "2026-12-01T10:06:00Z" });
      },
    };
    renderReview(adapter, "rar-demo-02");
    expect(await screen.findByTestId("rar-evidence-truncated")).toBeInTheDocument();
    // has_more is false, but the trimmed page's cursor keeps the dropped
    // events reachable: Load-more is offered.
    fireEvent.click(screen.getByTestId("rar-evidence-load-more"));
    expect(await screen.findByTestId("rar-evidence-evt-2")).toBeInTheDocument();
    expect(screen.getAllByTestId("rar-evidence-evt-1")).toHaveLength(1);
  });

  it("retains a prior page's exclusion loss across a clean continuation (AU-6)", async () => {
    let call = 0;
    const base = createApprovalFixtureAdapter();
    const adapter: ApprovalReviewAdapter = {
      ...base,
      readRarEvidence: (_requestId: string, cursor?: string) => {
        call += 1;
        if (call === 1) {
          return Promise.resolve({
            status: "partial" as const,
            data: rarPage([rarEvent("evt-1")], { hasMore: true, nextCursor: "25", total: 40 }),
            missingFields: ["rarEvidence.events (2 malformed events were excluded)"],
            observedAt: "2026-12-01T10:05:00Z",
            message: "2 evidence events were excluded because the row did not match the recorded shape.",
          });
        }
        expect(cursor).toBe("25");
        // A clean continuation: no new loss, but the prior page's exclusion
        // must not silently vanish while the accumulated list stays short.
        return Promise.resolve({ status: "ready" as const, data: rarPage([rarEvent("evt-2")], { total: 40 }), observedAt: "2026-12-01T10:06:00Z" });
      },
    };
    renderReview(adapter, "rar-demo-02");
    expect(await screen.findByTestId("rar-evidence-evt-1")).toBeInTheDocument();
    fireEvent.click(screen.getByTestId("rar-evidence-load-more"));
    expect(await screen.findByTestId("rar-evidence-evt-2")).toBeInTheDocument();
    expect(screen.getByTestId("rar-evidence-losses")).toHaveTextContent("2 malformed events were excluded");
    // The current page is clean: its own partial note is gone, only the
    // accumulated loss note remains.
    expect(screen.queryByTestId("rar-evidence-partial")).not.toBeInTheDocument();
  });

  it("exposes an explicit retry after a failed refresh, keeping rows through repeated failures", async () => {
    let call = 0;
    const base = createApprovalFixtureAdapter();
    const adapter: ApprovalReviewAdapter = {
      ...base,
      readRarEvidence: () => {
        call += 1;
        if (call === 1) return Promise.resolve({ status: "ready" as const, data: rarPage([rarEvent("evt-1")]), observedAt: "2026-12-01T10:05:00Z" });
        if (call === 2) return Promise.resolve({ status: "unavailable" as const, message: "The RAR evidence could not be re-read." });
        return Promise.resolve({ status: "unavailable" as const, message: "Still unavailable." });
      },
    };
    renderReview(adapter, "rar-demo-02");
    expect(await screen.findByTestId("rar-evidence-evt-1")).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText("Decision reason"), { target: { value: "Reviewed." } });
    fireEvent.click(screen.getByRole("button", { name: "Approve" }));
    fireEvent.click(screen.getByRole("button", { name: "Confirm Approved" }));
    // The refresh failed but the data panel now carries an explicit retry.
    expect(await screen.findByTestId("rar-evidence-continuation-note")).toHaveTextContent("could not be re-read");
    expect(screen.getByTestId("rar-evidence-evt-1")).toBeInTheDocument();
    fireEvent.click(screen.getByTestId("rar-evidence-retry"));
    // A second failure still keeps the rows (the retry never swapped the
    // read to a loading-only state) and names the new failure.
    await waitFor(() => expect(screen.getByTestId("rar-evidence-continuation-note")).toHaveTextContent("Still unavailable."));
    expect(screen.getByTestId("rar-evidence-evt-1")).toBeInTheDocument();
  });
});

describe("ApprovalReviewPage RAR evidence CodeRabbit round-2 fixes", () => {
  it("retains a continuation's exclusion loss across a clean same-instance refresh (AU-6)", async () => {
    let call = 0;
    const base = createApprovalFixtureAdapter();
    const adapter: ApprovalReviewAdapter = {
      ...base,
      readRarEvidence: (_requestId: string, cursor?: string) => {
        call += 1;
        if (call === 1) {
          return Promise.resolve({ status: "ready" as const, data: rarPage([rarEvent("evt-1")], { hasMore: true, nextCursor: "25", total: 40 }), observedAt: "2026-12-01T10:05:00Z" });
        }
        if (call === 2) {
          expect(cursor).toBe("25");
          // Page 2 excludes an event: the loss is named.
          return Promise.resolve({
            status: "partial" as const,
            data: rarPage([rarEvent("evt-2")], { hasMore: false, nextCursor: null, total: 40 }),
            missingFields: ["rarEvidence.events (1 malformed event was excluded)"],
            observedAt: "2026-12-01T10:06:00Z",
            message: "1 evidence event was excluded because the row did not match the recorded shape.",
          });
        }
        // Post-decision refresh: a clean page 1 only. The page-2 rows stay
        // loaded, so the page-2 exclusion loss must stay named.
        return Promise.resolve({ status: "ready" as const, data: rarPage([rarEvent("evt-1")], { hasMore: true, nextCursor: "25", total: 40 }), observedAt: "2026-12-01T10:20:00Z" });
      },
    };
    renderReview(adapter, "rar-demo-02");
    expect(await screen.findByTestId("rar-evidence-evt-1")).toBeInTheDocument();
    fireEvent.click(screen.getByTestId("rar-evidence-load-more"));
    expect(await screen.findByTestId("rar-evidence-evt-2")).toBeInTheDocument();
    // Complete the decision: the refresh fires on the decision key change.
    fireEvent.change(screen.getByLabelText("Decision reason"), { target: { value: "Reviewed." } });
    fireEvent.click(screen.getByRole("button", { name: "Approve" }));
    fireEvent.click(screen.getByRole("button", { name: "Confirm Approved" }));
    await waitFor(() => expect(call).toBe(3));
    // The page-2 row remains loaded and its exclusion loss remains named.
    expect(screen.getByTestId("rar-evidence-evt-2")).toBeInTheDocument();
    expect(screen.getByTestId("rar-evidence-losses")).toHaveTextContent("1 malformed event was excluded");
    // The refreshed page is clean: no current-page partial note.
    expect(screen.queryByTestId("rar-evidence-partial")).not.toBeInTheDocument();
  });

  it("renders every current-page loss the message does not name (truncated page with no cursor)", async () => {
    const base = createApprovalFixtureAdapter();
    const adapter: ApprovalReviewAdapter = {
      ...base,
      readRarEvidence: () => Promise.resolve({
        status: "partial" as const,
        data: rarPage([rarEvent("evt-1")], { truncated: true, hasMore: false, nextCursor: null, total: 40 }),
        missingFields: [
          "rarEvidence.truncated (page trimmed server-side to fit the output cap)",
          "rarEvidence.nextCursor (absent while more evidence exists)",
        ],
        observedAt: "2026-12-01T10:05:00Z",
        message: "This evidence page was trimmed server-side to fit the tool-output cap; the oldest events on this page were dropped.",
      }),
    };
    renderReview(adapter, "rar-demo-02");
    const note = await screen.findByTestId("rar-evidence-partial");
    // Both the trim message and the unnamed missing-cursor loss render.
    expect(note).toHaveTextContent("trimmed server-side to fit the tool-output cap");
    expect(note).toHaveTextContent("rarEvidence.nextCursor (absent while more evidence exists)");
    // The current-page losses are displayed in the partial note, so the
    // accumulated-losses note must not repeat them.
    expect(screen.queryByTestId("rar-evidence-losses")).not.toBeInTheDocument();
  });
});

describe("ApprovalReviewPage RAR evidence no-progress guard (contract v1.0.1 §3)", () => {
  it("treats a no-progress page (next_cursor unchanged) as a terminal read failure, never an empty page or a loop", async () => {
    const calls: Array<string | undefined> = [];
    const base = createApprovalFixtureAdapter();
    const adapter: ApprovalReviewAdapter = {
      ...base,
      readRarEvidence: (_requestId: string, cursor?: string) => {
        calls.push(cursor);
        if (calls.length === 1) {
          return Promise.resolve({ status: "ready" as const, data: rarPage([rarEvent("evt-1")], { hasMore: true, nextCursor: "25", total: 40 }), observedAt: "2026-12-01T10:05:00Z" });
        }
        if (calls.length === 2) {
          // Zero events served while has_more=true: the uniform cursor rule
          // yields next_cursor === the called offset (no progress).
          return Promise.resolve({ status: "partial" as const, data: rarPage([], { hasMore: true, nextCursor: "25", total: 40, completeness: "partial" }), missingFields: [], observedAt: "2026-12-01T10:06:00Z" });
        }
        // Retry re-reads from offset 0: the first-page read (no cursor).
        return Promise.resolve({ status: "ready" as const, data: rarPage([rarEvent("evt-1"), rarEvent("evt-2")], { hasMore: false, nextCursor: null, total: 40 }), observedAt: "2026-12-01T10:20:00Z" });
      },
    };
    renderReview(adapter, "rar-demo-02");
    expect(await screen.findByTestId("rar-evidence-evt-1")).toBeInTheDocument();
    fireEvent.click(screen.getByTestId("rar-evidence-load-more"));
    // Honest terminal failure: rows kept, failure named, not an empty page.
    const note = await screen.findByTestId("rar-evidence-continuation-note");
    expect(note).toHaveTextContent("made no progress");
    expect(note).toHaveTextContent("retry re-reads the evidence from the beginning");
    expect(screen.getByTestId("rar-evidence-evt-1")).toBeInTheDocument();
    // Never treated as the normal end of paging.
    expect(note).not.toHaveTextContent("No further review evidence was recorded");
    // Loop guard: pagination ended — no further request of the same cursor.
    expect(screen.queryByTestId("rar-evidence-load-more")).not.toBeInTheDocument();
    expect(calls.filter((c) => c === "25")).toHaveLength(1);
    // An explicit retry from offset 0 is offered and recovers.
    fireEvent.click(screen.getByTestId("rar-evidence-retry"));
    expect(await screen.findByTestId("rar-evidence-evt-2")).toBeInTheDocument();
    expect(calls[2]).toBeUndefined();
  });

  it("keeps a progressing page with zero new rows outside the guard (short page, compensated cursor)", async () => {
    let call = 0;
    const base = createApprovalFixtureAdapter();
    const adapter: ApprovalReviewAdapter = {
      ...base,
      readRarEvidence: (_requestId: string, cursor?: string) => {
        call += 1;
        expect(cursor).toBe(call === 1 ? undefined : "25");
        if (call === 1) return Promise.resolve({ status: "ready" as const, data: rarPage([rarEvent("evt-1")], { hasMore: true, nextCursor: "25", total: 40 }), observedAt: "2026-12-01T10:05:00Z" });
        // Only already-loaded (deduped) events, but the cursor advances:
        // progress is real, this is NOT the no-progress failure.
        return Promise.resolve({ status: "ready" as const, data: rarPage([rarEvent("evt-1")], { hasMore: false, nextCursor: null, total: 40 }), observedAt: "2026-12-01T10:06:00Z" });
      },
    };
    renderReview(adapter, "rar-demo-02");
    expect(await screen.findByTestId("rar-evidence-evt-1")).toBeInTheDocument();
    fireEvent.click(screen.getByTestId("rar-evidence-load-more"));
    await waitFor(() => expect(call).toBe(2));
    expect(screen.getAllByTestId("rar-evidence-evt-1")).toHaveLength(1);
    expect(screen.queryByTestId("rar-evidence-continuation-note")).not.toBeInTheDocument();
  });
});

describe("ApprovalReviewPage RAR evidence no-progress guard loss retention", () => {
  it("still accumulates a partial no-progress page's own named losses", async () => {
    let call = 0;
    const base = createApprovalFixtureAdapter();
    const adapter: ApprovalReviewAdapter = {
      ...base,
      readRarEvidence: (_requestId: string, cursor?: string) => {
        call += 1;
        if (call === 1) {
          return Promise.resolve({ status: "ready" as const, data: rarPage([rarEvent("evt-1")], { hasMore: true, nextCursor: "25", total: 40 }), observedAt: "2026-12-01T10:05:00Z" });
        }
        // No-progress page that also carries its own named loss.
        return Promise.resolve({
          status: "partial" as const,
          data: rarPage([], { hasMore: true, nextCursor: cursor, total: 40 }),
          missingFields: ["rarEvidence.paging.total (point-in-time count absent)"],
          observedAt: "2026-12-01T10:06:00Z",
        });
      },
    };
    renderReview(adapter, "rar-demo-02");
    expect(await screen.findByTestId("rar-evidence-evt-1")).toBeInTheDocument();
    fireEvent.click(screen.getByTestId("rar-evidence-load-more"));
    await screen.findByTestId("rar-evidence-continuation-note");
    // Terminal failure named AND the page's own loss accumulated.
    expect(screen.getByTestId("rar-evidence-losses")).toHaveTextContent("point-in-time count absent");
    expect(screen.getByTestId("rar-evidence-evt-1")).toBeInTheDocument();
    expect(screen.queryByTestId("rar-evidence-load-more")).not.toBeInTheDocument();
  });
});

describe("ApprovalReviewPage RAR evidence CodeRabbit round-3 fixes", () => {
  it("offers retry for a non-continuable first page (has_more without a cursor), keeping rows through a failed retry", async () => {
    let call = 0;
    const base = createApprovalFixtureAdapter();
    const adapter: ApprovalReviewAdapter = {
      ...base,
      readRarEvidence: () => {
        call += 1;
        if (call === 1) {
          // First page: more evidence exists, no usable cursor (dead end).
          return Promise.resolve({
            status: "partial" as const,
            data: rarPage([rarEvent("evt-1")], { hasMore: true, nextCursor: null, total: 40 }),
            missingFields: ["rarEvidence.nextCursor (absent while more evidence exists)"],
            observedAt: "2026-12-01T10:05:00Z",
            message: "The server reports more evidence exists but did not supply a continuation cursor, so no further pages can be loaded.",
          });
        }
        return Promise.resolve({ status: "unavailable" as const, message: "The RAR evidence could not be re-read." });
      },
    };
    renderReview(adapter, "rar-demo-02");
    expect(await screen.findByTestId("rar-evidence-evt-1")).toBeInTheDocument();
    // No cursor: no Load-more, but the retry affordance is explicit.
    expect(screen.queryByTestId("rar-evidence-load-more")).not.toBeInTheDocument();
    const note = screen.getByTestId("rar-evidence-continuation-note");
    expect(note).toHaveTextContent("Pagination cannot continue from this page");
    fireEvent.click(screen.getByTestId("rar-evidence-retry"));
    // A failed retry keeps the rows and names the failure.
    await waitFor(() => expect(screen.getByTestId("rar-evidence-continuation-note")).toHaveTextContent("could not be re-read"));
    expect(screen.getByTestId("rar-evidence-evt-1")).toBeInTheDocument();
  });

  it("keeps valid-cursor pages loadable without a retry button", async () => {
    const base = createApprovalFixtureAdapter();
    const adapter: ApprovalReviewAdapter = {
      ...base,
      readRarEvidence: () => Promise.resolve({
        status: "partial" as const,
        data: rarPage([rarEvent("evt-1")], { truncated: true, hasMore: false, nextCursor: "20", total: 40 }),
        missingFields: ["rarEvidence.truncated (page trimmed server-side to fit the output cap)"],
        observedAt: "2026-12-01T10:05:00Z",
        message: "This evidence page was trimmed server-side to fit the tool-output cap.",
      }),
    };
    renderReview(adapter, "rar-demo-02");
    expect(await screen.findByTestId("rar-evidence-load-more")).toBeInTheDocument();
    expect(screen.queryByTestId("rar-evidence-retry")).not.toBeInTheDocument();
    expect(screen.queryByTestId("rar-evidence-continuation-note")).not.toBeInTheDocument();
  });

  it("sets the note when a continuation page dead-ends, and clears it on a later clean re-read", async () => {
    let call = 0;
    const base = createApprovalFixtureAdapter();
    const adapter: ApprovalReviewAdapter = {
      ...base,
      readRarEvidence: (_requestId: string, cursor?: string) => {
        call += 1;
        if (call === 1) return Promise.resolve({ status: "ready" as const, data: rarPage([rarEvent("evt-1")], { hasMore: true, nextCursor: "25", total: 40 }), observedAt: "2026-12-01T10:05:00Z" });
        if (call === 2) {
          expect(cursor).toBe("25");
          // Continuation page itself dead-ends: more evidence, no cursor.
          return Promise.resolve({ status: "ready" as const, data: rarPage([rarEvent("evt-2")], { hasMore: true, nextCursor: null, total: 40 }), observedAt: "2026-12-01T10:06:00Z" });
        }
        // A successful re-read yields a continuable page: the note must
        // clear and Load-more must return.
        return Promise.resolve({ status: "ready" as const, data: rarPage([rarEvent("evt-1"), rarEvent("evt-3")], { hasMore: true, nextCursor: "10", total: 40 }), observedAt: "2026-12-01T10:20:00Z" });
      },
    };
    renderReview(adapter, "rar-demo-02");
    expect(await screen.findByTestId("rar-evidence-evt-1")).toBeInTheDocument();
    fireEvent.click(screen.getByTestId("rar-evidence-load-more"));
    // The dead-ended continuation sets the note via the continuation branch.
    expect(await screen.findByTestId("rar-evidence-evt-2")).toBeInTheDocument();
    expect(screen.getByTestId("rar-evidence-continuation-note")).toHaveTextContent("Pagination cannot continue from this page");
    expect(screen.queryByTestId("rar-evidence-load-more")).not.toBeInTheDocument();
    // A successful retry with a continuable page clears the note (the seed
    // replaces the message from the fresh page) and re-offers paging.
    fireEvent.click(screen.getByTestId("rar-evidence-retry"));
    expect(await screen.findByTestId("rar-evidence-evt-3")).toBeInTheDocument();
    expect(screen.queryByTestId("rar-evidence-continuation-note")).not.toBeInTheDocument();
    expect(screen.getByTestId("rar-evidence-load-more")).toBeInTheDocument();
  });
});
