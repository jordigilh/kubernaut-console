import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  FIXTURE_REVIEWER,
  createApprovalFixtureAdapter,
  formatConfidenceLevel,
  formatConfidenceScore,
  type ApprovalDecisionInput,
  type ApprovalReadState,
  type ApprovalReview,
} from "./approval-review";

describe("approval review fixture model", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-10-31T14:05:00Z"));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("keeps every read state explicit instead of collapsing failures into empty data", () => {
    const states: Array<ApprovalReadState<readonly string[]>> = [
      { status: "loading" },
      { status: "ready", data: ["rar-demo-01"], observedAt: "2026-10-31T14:00:00Z" },
      { status: "empty", observedAt: "2026-10-31T14:00:00Z" },
      { status: "partial", data: ["rar-demo-01"], missingFields: ["source.clusterId"], observedAt: "2026-10-31T14:00:00Z" },
      { status: "stale", data: ["rar-demo-01"], observedAt: "2026-10-31T12:00:00Z", staleSince: "2026-10-31T13:00:00Z" },
      { status: "unavailable", message: "The fixture read is unavailable." },
      { status: "forbidden", message: "The fixture reviewer is not authorized." },
      { status: "missing", message: "The requested fixture record was not found." },
    ];

    expect(states.map((state) => state.status)).toEqual([
      "loading",
      "ready",
      "empty",
      "partial",
      "stale",
      "unavailable",
      "forbidden",
      "missing",
    ]);
  });

  it("keeps the proposed workflow ID and version as one exact reference", async () => {
    const adapter = createApprovalFixtureAdapter();
    const result = await adapter.read("rar-demo-02");

    expect(result.status).toBe("ready");
    if (result.status !== "ready") return;

    const workflow = result.data.workflow;
    expect(workflow).not.toBeNull();
    if (!workflow) return;

    expect(workflow).toMatchObject({
      id: "wf-demo-01",
      version: "1.0.7",
    });
    expect(workflow.parameters).toBeNull();
  });

  it("models an operator B decision as Approved or Rejected without using live transport", async () => {
    const adapter = createApprovalFixtureAdapter();
    const input: ApprovalDecisionInput = {
      requestId: "rar-demo-02",
      requestUid: "rar-demo-02-uid",
      decision: "Rejected",
      reason: "The recorded evidence is insufficient for this change.",
      reviewedContentVersion: "rar-demo-02/review-v1",
      reviewToken: null,
      reviewer: FIXTURE_REVIEWER,
    };

    const result = await adapter.decide(input);

    expect(result.status).toBe("accepted");
    if (result.status !== "accepted") return;
    expect(result.receipt).toMatchObject({
      requestId: "rar-demo-02",
      requestUid: "rar-demo-02-uid",
      decision: "Rejected",
      actor: FIXTURE_REVIEWER,
      reason: input.reason,
      source: "fixture",
    });

    const review = await adapter.read(input.requestId);
    expect(review.status).toBe("ready");
    if (review.status !== "ready") return;
    expect(review.data.decision).toMatchObject({
      status: "rejected",
      decision: "Rejected",
      reason: input.reason,
    });
  });

  it("does not accept a decision after the fixture record is already resolved", async () => {
    const adapter = createApprovalFixtureAdapter();
    const input: ApprovalDecisionInput = {
      requestId: "rar-demo-01",
      requestUid: "rar-demo-01-uid",
      decision: "Approved",
      reason: "Approved after reviewing the recorded proposal.",
      reviewedContentVersion: "rar-demo-01/review-v1",
      reviewToken: null,
      reviewer: FIXTURE_REVIEWER,
    };

    await adapter.decide(input);
    const second = await adapter.decide({ ...input, decision: "Rejected" });

    expect(second.status).toBe("conflict");
  });

  it("rejects a decision bound to a different server-issued RAR UID", async () => {
    const adapter = createApprovalFixtureAdapter();
    const result = await adapter.decide({
      requestId: "rar-demo-02",
      requestUid: "rar-demo-02-other-uid",
      decision: "Approved",
      reason: "The reviewed proposal is acceptable.",
      reviewedContentVersion: "rar-demo-02/review-v1",
      reviewToken: null,
      reviewer: FIXTURE_REVIEWER,
    });

    expect(result).toEqual({
      status: "stale",
      message: "The RAR identity is stale. Re-read before deciding.",
    });
  });

  it("returns expired when a finite deadline is at or before the decision time", async () => {
    const base = createApprovalFixtureAdapter();
    const current = await base.read("rar-demo-02");
    if (current.status !== "ready") throw new Error("Fixture read was not ready.");

    const adapter = createApprovalFixtureAdapter({
      reviewStates: {
        "rar-demo-02": {
          ...current,
          data: { ...current.data, deadline: "2026-10-31T14:05:00Z" },
        },
      },
      now: () => Date.now(),
    });
    const result = await adapter.decide({
      requestId: "rar-demo-02",
      requestUid: "rar-demo-02-uid",
      decision: "Approved",
      reason: "The recorded proposal is acceptable.",
      reviewedContentVersion: "rar-demo-02/review-v1",
      reviewToken: null,
      reviewer: FIXTURE_REVIEWER,
    });

    expect(result).toEqual({
      status: "expired",
      message: "This fixture approval has expired.",
    });
    const reread = await adapter.read("rar-demo-02");
    expect(reread.status).toBe("ready");
    if (reread.status !== "ready") return;
    expect(reread.data.decision.status).toBe("pending");
  });

  it.each([
    ["missing", null],
    ["invalid", "not-a-date"],
  ] as const)("preserves fixture decision behavior for a %s deadline", async (_label, deadline) => {
    const base = createApprovalFixtureAdapter();
    const current = await base.read("rar-demo-02");
    if (current.status !== "ready") throw new Error("Fixture read was not ready.");

    const adapter = createApprovalFixtureAdapter({
      reviewStates: {
        "rar-demo-02": {
          ...current,
          data: { ...current.data, deadline },
        },
      },
    });
    const result = await adapter.decide({
      requestId: "rar-demo-02",
      requestUid: "rar-demo-02-uid",
      decision: "Approved",
      reason: "The recorded proposal is acceptable.",
      reviewedContentVersion: "rar-demo-02/review-v1",
      reviewToken: null,
      reviewer: FIXTURE_REVIEWER,
    });

    expect(result.status).toBe("accepted");
  });

  it("keeps the review model independent from chat approval types", async () => {
    const adapter = createApprovalFixtureAdapter();
    const result = await adapter.read("rar-demo-02");

    expect(result.status).toBe("ready");
    if (result.status !== "ready") return;
    const review: ApprovalReview = result.data;
    expect(review.parentRequestId).toBe("rr-demo-02");
    const submitter = review.submitter;
    expect(submitter).not.toBeNull();
    if (!submitter) return;
    expect(submitter.principal).toBe("operator-a");
    expect(review.reviewer).toBeNull();
  });

  it("returns stale when the reviewed content version no longer matches the fixture", async () => {
    const adapter = createApprovalFixtureAdapter();
    const result = await adapter.decide({
      requestId: "rar-demo-02",
      requestUid: "rar-demo-02-uid",
      decision: "Approved",
      reason: "The reviewed proposal is acceptable.",
      reviewedContentVersion: "rar-demo-02/review-v2",
      reviewToken: null,
      reviewer: FIXTURE_REVIEWER,
    });

    expect(result).toEqual({
      status: "stale",
      message: "The reviewed fixture content is stale. Re-read before deciding.",
    });
  });

  it("returns unknown when the decision reason is blank", async () => {
    const adapter = createApprovalFixtureAdapter();
    const result = await adapter.decide({
      requestId: "rar-demo-02",
      requestUid: "rar-demo-02-uid",
      decision: "Approved",
      reason: "   ",
      reviewedContentVersion: "rar-demo-02/review-v1",
      reviewToken: null,
      reviewer: FIXTURE_REVIEWER,
    });

    expect(result).toEqual({
      status: "unknown",
      message: "A decision reason is required.",
    });
  });
});

// #199: the remaining createApprovalFixtureAdapter branch arms. Every arm
// below is a fail-closed or honesty behavior the demo tier owes the operator:
// unknown records stay missing, retries never fabricate recovery, list rows
// keep the recorded status only when a reviewable record backs them, and
// configured stubs detach the demo transport verbatim (FedRAMP AC-3 intent —
// the human approver's evidence is never synthesized by the client).
describe("approval fixture adapter residual arms (#199)", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-10-31T14:05:00Z"));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("reads an unknown request id as missing with an explicit scope message", async () => {
    const adapter = createApprovalFixtureAdapter();
    const result = await adapter.read("rar-demo-does-not-exist");

    expect(result).toEqual({
      status: "missing",
      message: "Approval request rar-demo-does-not-exist was not found in the fixture scope.",
    });
  });

  it("decides an unknown request id as unknown instead of recording a fabricated decision", async () => {
    const adapter = createApprovalFixtureAdapter();
    const result = await adapter.decide({
      requestId: "rar-demo-does-not-exist",
      requestUid: null,
      decision: "Approved",
      reason: "Approved in error.",
      reviewedContentVersion: "rar-demo-does-not-exist/review-v1",
      reviewToken: null,
      reviewer: FIXTURE_REVIEWER,
    });

    expect(result).toEqual({
      status: "unknown",
      message: "The fixture review could not be read before deciding.",
    });
  });

  it("retries related evidence for an unknown request id as missing, not as empty evidence", async () => {
    const adapter = createApprovalFixtureAdapter();
    const result = await adapter.retryEvidence("rar-demo-does-not-exist");

    expect(result).toEqual({
      status: "missing",
      message: "Related evidence for rar-demo-does-not-exist was not found in the fixture scope.",
    });
  });

  it("returns a ready-evidence record unchanged on retry instead of fabricating a recovery", async () => {
    const adapter = createApprovalFixtureAdapter();

    const before = await adapter.retryEvidence("rar-demo-01");
    const after = await adapter.retryEvidence("rar-demo-01");

    expect(after.status).toBe("ready");
    expect(after).toEqual(before);
  });

  it.each([["partial", "rar-demo-03"], ["unavailable", "rar-demo-02"]] as const)(
    "retries related evidence for the %s demo record without inventing new data",
    async (_label, requestId) => {
      const adapter = createApprovalFixtureAdapter();
      const first = await adapter.retryEvidence(requestId);
      const second = await adapter.retryEvidence(requestId);

      // The partial demo record stays partial; the unavailable record only
      // recovers because the fixture demonstrably holds its evidence, and a
      // second retry observes the recovered record without duplicating work.
      expect(first.status).not.toBe("missing");
      if (requestId === "rar-demo-02") {
        expect(second.status).toBe("ready");
        if (second.status !== "ready") return;
        expect(second.data.kind).toBe("items");
      }
      expect(second).toEqual(first);
    },
  );

  it("recovers a configured-unavailable evidence record as an empty items list paired with a non-data review", async () => {
    // A request the fixture scope knows about (a configured review state)
    // but for which no evidence payload exists: recovery stays honest —
    // an explicit empty list, never an invented relationship.
    const adapter = createApprovalFixtureAdapter({
      reviewStates: {
        "rar-demo-04": { status: "unavailable", message: "The fixture review is unavailable." },
      },
      evidenceStates: {
        "rar-demo-04": { status: "unavailable", message: "Related evidence is unavailable." },
      },
    });

    const recovered = await adapter.retryEvidence("rar-demo-04");
    expect(recovered).toEqual({
      status: "ready",
      data: { kind: "items", data: [] },
      observedAt: "2026-10-31T14:00:00Z",
    });

    // A second retry observes the already-recovered record, and the
    // non-data review state stays untouched (no fabricated review).
    const second = await adapter.retryEvidence("rar-demo-04");
    expect(second).toEqual(recovered);
    const review = await adapter.read("rar-demo-04");
    expect(review).toEqual({ status: "unavailable", message: "The fixture review is unavailable." });
  });

  it("keeps the recorded list row when its review state is not reviewable data", async () => {
    const base = createApprovalFixtureAdapter();
    const defaultList = await base.list();
    if (defaultList.status !== "ready") throw new Error("Fixture list was not ready.");

    const adapter = createApprovalFixtureAdapter({
      reviewStates: {
        "rar-demo-02": { status: "unavailable", message: "The fixture read is unavailable." },
      },
    });
    const list = await adapter.list();

    expect(list.status).toBe("ready");
    if (list.status !== "ready") return;
    const overridden = list.data.find((item) => item.id === "rar-demo-02");
    const recorded = defaultList.data.find((item) => item.id === "rar-demo-02");
    expect(overridden).toEqual(recorded);
    expect(overridden?.status).toBe("pending");
    // #314: the raw fallback row also never carries a reviewer key — the
    // list read is not an attribution surface.
    expect(overridden && "reviewer" in overridden).toBe(false);
  });

  it.each(["partial", "stale"] as const)(
    "mirrors the recorded decision status for a %s review state and emits no reviewer key on the list row",
    async (status) => {
      const base = createApprovalFixtureAdapter();
      const current = await base.read("rar-demo-02");
      if (current.status !== "ready") throw new Error("Fixture read was not ready.");
      const observedAt = "2026-10-31T13:00:00Z";
      const state: ApprovalReadState<ApprovalReview> = status === "partial"
        ? { status, data: { ...current.data, decision: { ...current.data.decision, status: "rejected" } }, missingFields: ["relatedEvidence"], observedAt }
        : { status, data: { ...current.data, decision: { ...current.data.decision, status: "rejected" } }, observedAt, staleSince: "2026-10-31T13:30:00Z" };

      const adapter = createApprovalFixtureAdapter({ reviewStates: { "rar-demo-02": state } });
      const list = await adapter.list();

      expect(list.status).toBe("ready");
      if (list.status !== "ready") return;
      const item = list.data.find((entry) => entry.id === "rar-demo-02");
      expect(item?.status).toBe("rejected");
      // #314: the list row never carries a reviewer key — attribution lives
      // on the review read, and the fixture adapter now matches the live
      // contract (mapList emits no list reviewer).
      expect(item && "reviewer" in item).toBe(false);
    },
  );

  it("skips explicitly-undefined configured states and keeps the recorded fixture record", async () => {
    const base = createApprovalFixtureAdapter();
    const recorded = await base.read("rar-demo-02");
    const adapter = createApprovalFixtureAdapter({
      reviewStates: { "rar-demo-02": undefined },
      evidenceStates: { "rar-demo-01": undefined },
    });
    const review = await adapter.read("rar-demo-02");

    // A sparse configuration map never replaces the recorded record with a
    // blank one: the review stays exactly as the fixture recorded it.
    expect(review).toEqual(recorded);
  });

  it("returns a configured list state verbatim so the demo host can detach the list transport", async () => {
    const configured = { status: "unavailable", message: "The fixture list is unavailable." } as const;
    const adapter = createApprovalFixtureAdapter({ listState: configured });

    await expect(adapter.list()).resolves.toEqual(configured);
  });

  it("routes a configured decide stub verbatim so no fixture decision is recorded behind it", async () => {
    const stubbed = { status: "conflict", message: "Decided elsewhere by the demo host." } as const;
    const adapter = createApprovalFixtureAdapter({
      decide: async () => stubbed,
    });

    const result = await adapter.decide({
      requestId: "rar-demo-02",
      requestUid: "rar-demo-02-uid",
      decision: "Approved",
      reason: "Approved through the demo stub.",
      reviewedContentVersion: "rar-demo-02/review-v1",
      reviewToken: null,
      reviewer: FIXTURE_REVIEWER,
    });
    expect(result).toEqual(stubbed);

    // The stub never mutated the fixture record.
    const review = await adapter.read("rar-demo-02");
    if (review.status !== "ready") throw new Error("Fixture read was not ready.");
    expect(review.data.decision.status).toBe("pending");
  });
});

// #180 / kubernaut #2586: RCA confidence and workflow-selection confidence
// are distinct contract values. Missing RCA confidence is unknown, never 0%;
// an explicit 0 stays 0%. The browser never computes a score — formatConfidenceScore
// only rounds a backend-supplied 0–1 fraction for display. FedRAMP AC-3/AU-6
// intent: the human approver's decision evidence keeps the two signals separate.
describe("confidence score formatting (#180)", () => {
  it.each([
    ["null as unknown", null, "Unknown"],
    ["explicit zero stays 0%", 0, "0%"],
    ["fraction rounds to percent", 0.9, "90%"],
    ["low fraction rounds down", 0.42, "42%"],
    ["upper boundary", 1, "100%"],
    ["rounds 0.999 to 100%", 0.999, "100%"],
    ["negative is not a fabricated score", -0.1, "Unknown"],
    ["above 1 is not a fabricated score", 1.5, "Unknown"],
    ["NaN is not a fabricated score", Number.NaN, "Unknown"],
  ] as const)("formats %s as %s", (_label, value, expected) => {
    expect(formatConfidenceScore(value)).toBe(expected);
  });

  it("formats a blank level as unknown and a supplied level verbatim", () => {
    expect(formatConfidenceLevel(null)).toBe("Unknown");
    expect(formatConfidenceLevel("  ")).toBe("Unknown");
    expect(formatConfidenceLevel("High")).toBe("High");
  });

  it("keeps RCA and workflow confidence distinct across the fixture contract cases", async () => {
    const adapter = createApprovalFixtureAdapter();
    const cases: ReadonlyArray<[string, number, number | null, string | null]> = [
      // normal: high RCA certainty and high workflow fit recorded separately
      ["rar-demo-01", 0.94, 0.91, "High"],
      // low RCA certainty with high workflow fit — the misleading combination #180 targets
      ["rar-demo-02", 0.9, 0.42, "High"],
      // RCA confidence not supplied: unknown, not zero
      ["rar-demo-03", 0.76, null, "Medium"],
      // explicit zero RCA confidence stays zero
      ["rar-demo-04", 0.88, 0, "High"],
    ];

    for (const [requestId, workflowConfidence, rcaConfidence, confidenceLevel] of cases) {
      const result = await adapter.read(requestId);
      expect(result.status, `${requestId} should be readable`).toBe("ready");
      if (result.status !== "ready") continue;
      expect(result.data.workflowConfidence).toBe(workflowConfidence);
      expect(result.data.rcaConfidence).toBe(rcaConfidence);
      expect(result.data.confidenceLevel).toBe(confidenceLevel);
    }
  });
});
