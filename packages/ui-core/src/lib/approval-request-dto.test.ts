import { describe, it, expect, vi } from "vitest";
import { toApprovalRequest, hasLiveDtoName } from "./approval-request-dto";
import { asNullableString } from "./wire-string";

// Control objectives: OWASP ASVS V5.1 — the
// kubernaut_get_approval_request payload is UNTRUSTED input and every
// string-bearing field that feeds a direct JSX child in ApprovalCard
// must normalize a truthy non-string to the abstain/default spelling,
// never pass it through to render ("Objects are not valid as a React
// child").

describe("toApprovalRequest (untrusted-payload normalization, #473)", () => {
  it("UT-CONSOLE-473-001 (RED): a truthy non-string investigationSummary maps to undefined — the guarded render abstains instead of throwing", () => {
    // Control objectives: ASVS V5.1 render-time input validation.
    // Pre-fix receipt: the blind cast at approval-request-dto.ts passes
    // the object through into a field typed string; ApprovalCard renders
    // it as a direct JSX child and throws.
    const camel = toApprovalRequest({ investigationSummary: { evil: 1 } }, "rar-1");
    expect(camel.investigationSummary).toBeUndefined();
    const snake = toApprovalRequest({ investigation_summary: ["not", "a", "string"] }, "rar-1");
    expect(snake.investigationSummary).toBeUndefined();
    // A valid string passes through verbatim.
    expect(toApprovalRequest({ investigationSummary: "Investigated." }, "rar-1").investigationSummary).toBe("Investigated.");
  });

  it("UT-CONSOLE-473-002: a truthy non-string whyApprovalRequired (both wire spellings) maps to undefined — the sweep sibling of the crashing field", () => {
    expect(toApprovalRequest({ whyApprovalRequired: { evil: 1 } }, "rar-1").whyApprovalRequired).toBeUndefined();
    expect(toApprovalRequest({ why_approval_required: 42 }, "rar-1").whyApprovalRequired).toBeUndefined();
    expect(toApprovalRequest({ whyApprovalRequired: "Rego policy matched" }, "rar-1").whyApprovalRequired).toBe("Rego policy matched");
  });

  it("UT-CONSOLE-473-003: a truthy non-string reason falls through to the standing default the render can always accept; a valid string passes verbatim", () => {
    expect(toApprovalRequest({ reason: { evil: 1 } }, "rar-1").reason).toBe("Workflow execution requires human approval.");
    // The camelCase fallback chain survives normalization.
    expect(toApprovalRequest({ reason: 42, whyApprovalRequired: "Rego policy matched" }, "rar-1").reason).toBe("Rego policy matched");
    expect(toApprovalRequest({ reason: "Needs a human." }, "rar-1").reason).toBe("Needs a human.");
  });

  it("UT-CONSOLE-473-004: a truthy non-string confidence_level maps to the Medium default; a valid string passes verbatim", () => {
    expect(toApprovalRequest({ confidence_level: { evil: 1 } }, "rar-1").confidenceLevel).toBe("Medium");
    expect(toApprovalRequest({ confidenceLevel: ["High"] }, "rar-1").confidenceLevel).toBe("Medium");
    expect(toApprovalRequest({ confidence_level: "High" }, "rar-1").confidenceLevel).toBe("High");
  });

  it("UT-CONSOLE-473-005 (no-regression): a well-formed payload maps unchanged — strings verbatim, defaults intact", () => {
    const mapped = toApprovalRequest({
      metadata: { name: "rar-meta", namespace: "ns-1" },
      reason: "Policy requires approval.",
      why_approval_required: "Rego policy matched",
      confidence: 87,
      confidenceLevel: "High",
      investigation_summary: "Checked the cluster.",
      evidenceCollected: ["log-1", "log-2"],
      policyEvaluation: { policyName: "prod-require-approval", matchedRules: ["rule-1"], decision: "deny" },
      requiredBy: "2027-01-01T00:00:00Z",
      review_token: "tok-1",
    }, "rar-fallback");
    expect(mapped.name).toBe("rar-meta");
    expect(mapped.namespace).toBe("ns-1");
    expect(mapped.reason).toBe("Policy requires approval.");
    expect(mapped.whyApprovalRequired).toBe("Rego policy matched");
    expect(mapped.confidence).toBe(87);
    expect(mapped.confidenceLevel).toBe("High");
    expect(mapped.investigationSummary).toBe("Checked the cluster.");
    expect(mapped.evidenceCollected).toEqual(["log-1", "log-2"]);
    expect(mapped.policyEvaluation).toEqual({ policyName: "prod-require-approval", matchedRules: ["rule-1"], decision: "deny" });
    expect(mapped.requiredBy).toBe("2027-01-01T00:00:00Z");
    expect(mapped.reviewToken).toBe("tok-1");
  });

  it("UT-CONSOLE-473-006 (sweep, evidenceCollected): a non-array abstains; non-string items drop; an all-malformed or EMPTY array abstains — every surviving item renders as a direct JSX child", () => {
    expect(toApprovalRequest({ evidenceCollected: { evil: 1 } }, "rar-1").evidenceCollected).toBeUndefined();
    expect(toApprovalRequest({ evidence_collected: "not-an-array" }, "rar-1").evidenceCollected).toBeUndefined();
    expect(toApprovalRequest({ evidenceCollected: ["log-1", { evil: 1 }, 42] }, "rar-1").evidenceCollected).toEqual(["log-1"]);
    expect(toApprovalRequest({ evidenceCollected: [{ evil: 1 }] }, "rar-1").evidenceCollected).toBeUndefined();
    // Exact-boundary: [] and an all-malformed array take the SAME abstain
    // path — a wrong implementation returning [] would fail here.
    expect(toApprovalRequest({ evidenceCollected: [] }, "rar-1").evidenceCollected).toBeUndefined();
    // Empty-string ITEMS abstain like empty scalars (the mapper's
    // convention): they drop, and an all-empty list abstains.
    expect(toApprovalRequest({ evidenceCollected: ["log-1", ""] }, "rar-1").evidenceCollected).toEqual(["log-1"]);
    expect(toApprovalRequest({ evidenceCollected: [""] }, "rar-1").evidenceCollected).toBeUndefined();
    // An empty camel array falls through to a valid snake value — the
    // mapper's established empty-string convention (plan R2a): explicit
    // "no evidence" and malformed are indistinguishable at the boundary.
    const emptyCamel = toApprovalRequest({ evidenceCollected: [], evidence_collected: ["log-1"] }, "rar-1");
    expect(emptyCamel.evidenceCollected).toEqual(["log-1"]);
    // Mixed spelling: a malformed camel value must fall through to a valid
    // snake value (normalize first, then fall through).
    const mixed = toApprovalRequest({ evidenceCollected: 42, evidence_collected: ["log-1"] }, "rar-1");
    expect(mixed.evidenceCollected).toEqual(["log-1"]);
  });

  it("UT-CONSOLE-473-007 (sweep, policyEvaluation): a shape that fails the policy-name guard abstains; matched rules keep only string items; the valid shape passes verbatim", () => {
    expect(toApprovalRequest({ policyEvaluation: { evil: 1 } }, "rar-1").policyEvaluation).toBeUndefined();
    expect(toApprovalRequest({ policy_evaluation: "not-an-object" }, "rar-1").policyEvaluation).toBeUndefined();
    expect(toApprovalRequest({ policyEvaluation: { policyName: "" } }, "rar-1").policyEvaluation).toBeUndefined();
    expect(toApprovalRequest({ policyEvaluation: { policyName: 42, matchedRules: ["r"] } }, "rar-1").policyEvaluation).toBeUndefined();
    const guarded = toApprovalRequest({ policyEvaluation: { policyName: "prod-require-approval", matchedRules: ["rule-1", 7], decision: 42 } }, "rar-1");
    expect(guarded.policyEvaluation).toEqual({ policyName: "prod-require-approval", matchedRules: ["rule-1"], decision: "" });
    // Empty-string rule items abstain like empty scalars.
    const emptyRule = toApprovalRequest({ policyEvaluation: { policyName: "p", matchedRules: [""] } }, "rar-1");
    expect(emptyRule.policyEvaluation).toEqual({ policyName: "p", matchedRules: [], decision: "" });
    // Mixed spelling inside the policy guard: a malformed camel matchedRules
    // falls through to a valid snake matched_rules.
    const mixedRules = toApprovalRequest({ policyEvaluation: { policyName: "p", matchedRules: 42, matched_rules: ["r-1"] } }, "rar-1");
    expect(mixedRules.policyEvaluation).toEqual({ policyName: "p", matchedRules: ["r-1"], decision: "" });
    // A malformed camel policy object falls through to a valid snake one.
    const mixedPolicy = toApprovalRequest({ policyEvaluation: 42, policy_evaluation: { policyName: "p", matchedRules: ["r-1"] } }, "rar-1");
    expect(mixedPolicy.policyEvaluation).toEqual({ policyName: "p", matchedRules: ["r-1"], decision: "" });
    // Object-level resolution PIN (asPolicyEvaluation's contract): a camel
    // object with a VALID policy name wins even when its rules/decision are
    // malformed — partial data preserves the section; whole-object
    // fall-through happens only when the policy NAME abstains.
    const camelWins = toApprovalRequest({
      policyEvaluation: { policyName: "p-camel", matchedRules: 42, decision: 42 },
      policy_evaluation: { policyName: "p-snake", matchedRules: ["r-snake"], decision: "Approved" },
    }, "rar-1");
    expect(camelWins.policyEvaluation).toEqual({ policyName: "p-camel", matchedRules: [], decision: "" });
  });

  it("UT-CONSOLE-473-008 (sweep, token/binding fields): truthy non-string review_token, decision, and decided_by all abstain — the token-binding path takes the missing-binding refresh, never forwards a malformed token", () => {
    // Control objectives: ASVS V5.1 — reviewToken is forwarded to
    // kubernaut_approve; a malformed shape must degrade to the abstain
    // path, never pass through.
    const mapped = toApprovalRequest({ review_token: { evil: 1 }, decision: ["Approved"], decided_by: 42 }, "rar-1");
    expect(mapped.reviewToken).toBeUndefined();
    expect(mapped.decision).toBeUndefined();
    expect(mapped.decidedBy).toBeUndefined();
    // Valid strings pass verbatim; the "Pending" spelling survives (the
    // consumer's pending branch keys on it). The DTO's canonical wire
    // spelling is snake-only — one key per value (the owner's naming
    // directive); the camel reads are
    // GONE (their acceptance was re-baselined to UT-CONSOLE-473-017).
    const valid = toApprovalRequest({ review_token: "tok-1", decision: "Pending", decided_by: "alice" }, "rar-1");
    expect(valid.reviewToken).toBe("tok-1");
    expect(valid.decision).toBe("Pending");
    expect(valid.decidedBy).toBe("alice");
    // "" is the CRD's stored "no decision" — abstains for all three.
    const empty = toApprovalRequest({ review_token: "", decision: "", decided_by: "" }, "rar-1");
    expect(empty.reviewToken).toBeUndefined();
    expect(empty.decision).toBeUndefined();
    expect(empty.decidedBy).toBeUndefined();
  });

  it("UT-CONSOLE-473-018 (the no-data guard's contract): hasLiveDtoName keys on the DTO's identity field at the mapper's own resolution levels", () => {
    // Control objectives: ASVS V5.1 (the fabricated-stub refusal).
    expect(hasLiveDtoName({ name: "rar-1" })).toBe(true);
    // metadata-only name (the mapper's first level).
    expect(hasLiveDtoName({ metadata: { name: "rar-meta" } })).toBe(true);
    // spec-nested name (data = spec ?? parsed).
    expect(hasLiveDtoName({ spec: { name: "rar-spec" } })).toBe(true);
    // The no-data shapes: empty, near-miss keys, an empty spec record
    // (spec wins the routing wholesale — its emptiness masks top-level
    // fields), and malformed names.
    expect(hasLiveDtoName({})).toBe(false);
    expect(hasLiveDtoName({ foo: 1 })).toBe(false);
    expect(hasLiveDtoName({ spec: {} })).toBe(false);
    // The masking boundary: an empty spec record WINS the routing, so a
    // top-level name is invisible — not live data (a wrong dtoNameLevels
    // that falls back to parsed on an empty spec would pass a top-level
    // name here and fail this probe).
    expect(hasLiveDtoName({ name: "top", spec: {} })).toBe(false);
    expect(hasLiveDtoName({ name: 42, metadata: { name: "" }, spec: { name: { evil: 1 } } })).toBe(false);
    // The empty-string boundary at each mapped level (asNullableString's
    // null floor — a present-but-empty name is not live identity).
    expect(hasLiveDtoName({ name: "" })).toBe(false);
    expect(hasLiveDtoName({ spec: { name: "" } })).toBe(false);
    expect(hasLiveDtoName({ metadata: { name: "" }, name: "top" })).toBe(true);
    // The mapper's precedence: a payload with BOTH metadata.name and a
    // top-level name is live (the guard only asks whether ANY level has
    // one — the mapper picks the winner).
    expect(hasLiveDtoName({ name: "top", metadata: { name: "meta" } })).toBe(true);
  });

  it("UT-CONSOLE-473-016 (the round-identity boundary): rar_uid maps once at the boundary to camelCase rarUid — absent (omitempty) and malformed spellings abstain to undefined, never a wrong-state", () => {
    // Control objectives: ASVS V5.1 (boundary normalization), AC-12/CC6.1
    // (the round identity keys the decision guard).
    // The DTO's snake spelling is the only key read THROUGH the mapper's
    // data routing (data = spec ?? parsed — a spec-nested payload reads
    // the spec-nested spelling, pinned below) — one key per value (the
    // owner's naming directive).
    expect(toApprovalRequest({ rar_uid: "uid-1" }, "rar-1").rarUid).toBe("uid-1");
    // Absent (a current backend omits the key via omitempty for a uid-less
    // RAR — and a backend predating the field never sends it): the
    // name-only fallback.
    expect(toApprovalRequest({ reason: "x" }, "rar-1").rarUid).toBeUndefined();
    // Malformed shapes normalize away — the guard never keys on garbage.
    expect(toApprovalRequest({ rar_uid: 123 }, "rar-1").rarUid).toBeUndefined();
    expect(toApprovalRequest({ rar_uid: "" }, "rar-1").rarUid).toBeUndefined();
    expect(toApprovalRequest({ rar_uid: { evil: 1 } }, "rar-1").rarUid).toBeUndefined();
    // The explicit null spelling (a JSON literal null) abstains like absent
    // — asNullableString's null floor, not just its type check.
    expect(toApprovalRequest({ rar_uid: null }, "rar-1").rarUid).toBeUndefined();
    // The camel spelling is NOT read (one key per value): a camel-only
    // payload abstains.
    expect(toApprovalRequest({ rarUid: "uid-camel" }, "rar-1").rarUid).toBeUndefined();
    // The spec-nesting boundary the mapper itself introduces (data = spec
    // ?? parsed): a spec-nested rar_uid maps like the flat spelling.
    expect(toApprovalRequest({ spec: { rar_uid: "uid-spec" } }, "rar-1").rarUid).toBe("uid-spec");
    expect(toApprovalRequest({ spec: { rar_uid: 42 } }, "rar-1").rarUid).toBeUndefined();
  });

  it("UT-CONSOLE-473-017 (the round-identity boundary): review_token and decided_by read snake ONLY — the snake+camel dual read is collapsed; a camelCase-only payload abstains", () => {
    // Control objectives: ASVS V5.1; AU-3 (decidedBy attribution comes
    // from the server's record — the snake wire spelling).
    const camelOnly = toApprovalRequest({ reviewToken: "tok-camel", decidedBy: "reviewer@acme.com" }, "rar-1");
    expect(camelOnly.reviewToken).toBeUndefined();
    expect(camelOnly.decidedBy).toBeUndefined();
    // The snake spelling maps through to the camelCase output fields.
    const snake = toApprovalRequest({ review_token: "tok-1", decided_by: "reviewer@acme.com" }, "rar-1");
    expect(snake.reviewToken).toBe("tok-1");
    expect(snake.decidedBy).toBe("reviewer@acme.com");
    // The dual-read collapse has no fall-through: a MALFORMED or EMPTY
    // snake value abstains even when a valid camel spelling sits beside it
    // (the pre-collapse mapper fell through to it).
    const mixed = toApprovalRequest({ review_token: { evil: 1 }, reviewToken: "tok-camel", decided_by: 42, decidedBy: "camel@acme.com" }, "rar-1");
    expect(mixed.reviewToken).toBeUndefined();
    expect(mixed.decidedBy).toBeUndefined();
    const emptySnake = toApprovalRequest({ review_token: "", reviewToken: "tok-camel", decided_by: "", decidedBy: "camel@acme.com" }, "rar-1");
    expect(emptySnake.reviewToken).toBeUndefined();
    expect(emptySnake.decidedBy).toBeUndefined();
    // The spec-nesting boundary applies to the whole trio (data = spec ??
    // parsed — the mapper routes every field through it). PRECEDENCE: a
    // payload carrying BOTH a spec record and top-level fields reads ONLY
    // the spec-nested spelling (spec wins the routing wholesale).
    const specNested = toApprovalRequest({ spec: { review_token: "tok-spec", decided_by: "spec@acme.com", rar_uid: "uid-spec" } }, "rar-1");
    expect(specNested.reviewToken).toBe("tok-spec");
    expect(specNested.decidedBy).toBe("spec@acme.com");
    expect(specNested.rarUid).toBe("uid-spec");
    const specWins = toApprovalRequest({ rar_uid: "top-level", review_token: "tok-top", spec: { rar_uid: "uid-spec" } }, "rar-1");
    expect(specWins.rarUid).toBe("uid-spec");
    expect(specWins.reviewToken).toBeUndefined();
    const specNoField = toApprovalRequest({ rar_uid: "top-level", spec: { reason: "spec only" } }, "rar-1");
    expect(specNoField.rarUid).toBeUndefined();
  });

  it("UT-CONSOLE-473-009 (sweep, confidence/requiredBy): a non-finite or non-number confidence takes the 0 default; a non-string, empty, or unparseable requiredBy takes the standing deadline default — the countdown never receives a NaN-parse shape", () => {
    // Fake timers pin the clock: the default-deadline assertions are
    // exact and deterministic (a slow CI runner cannot flake them).
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2027-01-01T00:00:00Z"));
    try {
      // Clock frozen: Date.now() is pinned, so the default is exact.
      const expectedDefault = new Date(Date.now() + 300_000).toISOString();
      expect(toApprovalRequest({ confidence: { evil: 1 } }, "rar-1").confidence).toBe(0);
      expect(toApprovalRequest({ confidence: "87" }, "rar-1").confidence).toBe(0);
      // A valid in-range value passes through verbatim — distinguishes
      // the guard from an always-0 implementation (0 cannot).
      expect(toApprovalRequest({ confidence: 42 }, "rar-1").confidence).toBe(42);
      // NaN/Infinity are typeof "number" but no valid confidence.
      expect(toApprovalRequest({ confidence: Number.NaN }, "rar-1").confidence).toBe(0);
      expect(toApprovalRequest({ confidence: Number.POSITIVE_INFINITY }, "rar-1").confidence).toBe(0);
      expect(toApprovalRequest({ requiredBy: { evil: 1 } }, "rar-1").requiredBy).toBe(expectedDefault);
      expect(toApprovalRequest({ requiredBy: "garbage" }, "rar-1").requiredBy).toBe(expectedDefault);
      expect(toApprovalRequest({ required_by: "" }, "rar-1").requiredBy).toBe(expectedDefault);
      expect(toApprovalRequest({ requiredBy: "2027-06-01T00:00:00Z" }, "rar-1").requiredBy).toBe("2027-06-01T00:00:00Z");
    } finally {
      vi.useRealTimers();
    }
  });

  it("UT-CONSOLE-473-011 (sweep, identity fields): truthy non-string name/namespace/remediationRequestName abstain to their fallbacks — name falls back to the RAR name, never an object into a typed string field", () => {
    const mapped = toApprovalRequest({
      metadata: { name: { evil: 1 }, namespace: 42 },
      remediationRequestRef: { name: { evil: 1 } },
      remediation_request: ["rr-1"],
    }, "rar-fallback");
    expect(mapped.name).toBe("rar-fallback");
    expect(mapped.namespace).toBeUndefined();
    expect(mapped.remediationRequestName).toBeUndefined();
    const valid = toApprovalRequest({
      metadata: { name: "rar-meta", namespace: "ns-1" },
      remediationRequestRef: { name: "rr-ref" },
    }, "rar-fallback");
    expect(valid.name).toBe("rar-meta");
    expect(valid.namespace).toBe("ns-1");
    expect(valid.remediationRequestName).toBe("rr-ref");
    expect(toApprovalRequest({ remediation_request: "rr-1" }, "rar-1").remediationRequestName).toBe("rr-1");
  });

  it("UT-CONSOLE-473-012 (sweep, recommended trio): malformed shapes abstain; the WIRE spelling ({ name, version }, no rationale) maps; valid shapes pass; malformed camel values fall through to valid snake values", () => {
    expect(toApprovalRequest({ recommendedWorkflow: { evil: 1 } }, "rar-1").recommendedWorkflow).toBeUndefined();
    expect(toApprovalRequest({ recommendedWorkflow: { name: 42, version: "1" } }, "rar-1").recommendedWorkflow).toBeUndefined();
    // Empty-string id boundary: asNullableString's empty-string floor
    // drives the abstain — a truthiness-only check would accept "" as an id.
    expect(toApprovalRequest({ recommended_workflow: { name: "", version: "1" } }, "rar-1").recommendedWorkflow).toBeUndefined();
    // The DTO family's actual id key is `name` (rar-stage-3 matrix:
    // crd_tools.go maps WorkflowID → recommended_workflow.name); a
    // well-formed live payload must NOT abstain — version/rationale map
    // to the explicit unknown spelling "".
    const wire = toApprovalRequest({ recommended_workflow: { name: "increase-container-memory", version: "1.0.7" } }, "rar-1");
    expect(wire.recommendedWorkflow).toEqual({ workflowId: "increase-container-memory", version: "1.0.7", rationale: "" });
    const noVersion = toApprovalRequest({ recommended_workflow: { name: "wf-no-version" } }, "rar-1");
    expect(noVersion.recommendedWorkflow).toEqual({ workflowId: "wf-no-version", version: "", rationale: "" });
    const camel = toApprovalRequest({ recommendedWorkflow: { workflowId: "wf-1", version: "1" } }, "rar-1");
    expect(camel.recommendedWorkflow).toEqual({ workflowId: "wf-1", version: "1", rationale: "" });
    expect(toApprovalRequest({ recommendedActions: "not-an-array" }, "rar-1").recommendedActions).toBeUndefined();
    expect(toApprovalRequest({ recommendedActions: [{ action: "run", rationale: { evil: 1 } }] }, "rar-1").recommendedActions).toBeUndefined();
    expect(toApprovalRequest({ recommendedActions: [] }, "rar-1").recommendedActions).toBeUndefined();
    expect(toApprovalRequest({ alternativesConsidered: [{ approach: 42, prosCons: "ok" }] }, "rar-1").alternativesConsidered).toBeUndefined();
    // Valid shapes pass verbatim; malformed items drop, valid items survive.
    const valid = toApprovalRequest({
      recommendedActions: [{ action: "run", rationale: "fast" }, { action: 42 }],
      alternativesConsidered: [{ approach: "patch", prosCons: "small blast radius" }],
    }, "rar-1");
    expect(valid.recommendedActions).toEqual([{ action: "run", rationale: "fast" }]);
    expect(valid.alternativesConsidered).toEqual([{ approach: "patch", prosCons: "small blast radius" }]);
    // Mixed spelling: malformed camel falls through to valid snake.
    const mixed = toApprovalRequest({ recommendedActions: 42, recommended_actions: [{ action: "run", rationale: "fast" }] }, "rar-1");
    expect(mixed.recommendedActions).toEqual([{ action: "run", rationale: "fast" }]);
  });

  it("UT-CONSOLE-473-010 (boundary, asNullableString's empty-string spelling): an empty-string investigationSummary abstains like a non-string — the validator's null floor, not just its type check", () => {
    expect(toApprovalRequest({ investigationSummary: "" }, "rar-1").investigationSummary).toBeUndefined();
    expect(toApprovalRequest({ investigation_summary: "" }, "rar-1").investigationSummary).toBeUndefined();
  });

  it("UT-CONSOLE-473-014 (boundary, the shared validator): asNullableString abstains on empty strings and non-strings, passes valid strings verbatim — the contract every mapper field now rests on", () => {
    expect(asNullableString("x")).toBe("x");
    expect(asNullableString("")).toBeNull();
    expect(asNullableString(42)).toBeNull();
    expect(asNullableString({ evil: 1 })).toBeNull();
    expect(asNullableString(null)).toBeNull();
    expect(asNullableString(undefined)).toBeNull();
  });

  it("UT-CONSOLE-473-015 (boundary, scalar sub-objects): a truthy non-record spec or metadata abstains — top-level fields are NOT silently discarded for a scalar spec", () => {
    // Pre-fix receipt: `(parsed.spec as Record)` accepted "x"; `spec ??
    // parsed` then selected the scalar and dropped every top-level field.
    const scalarSpec = toApprovalRequest({ spec: "x", name: "rar-top" }, "rar-1");
    expect(scalarSpec.name).toBe("rar-top");
    const scalarMeta = toApprovalRequest({ metadata: 42, name: "rar-top" }, "rar-1");
    expect(scalarMeta.name).toBe("rar-top");
    expect(scalarMeta.namespace).toBeUndefined();
  });
});
