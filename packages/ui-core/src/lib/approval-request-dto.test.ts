import { describe, it, expect } from "vitest";
import { toApprovalRequest } from "./approval-request-dto";

// Control objectives: OWASP ASVS V5.1 — the
// kubernaut_get_approval_request payload is UNTRUSTED input and every
// string-bearing field that feeds a direct JSX child in ApprovalCard
// must normalize a truthy non-string to its abstain/default spelling,
// never pass it through to render ("Objects are not valid as a React
// child", #473).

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
      review_token: "tok-1",
    }, "rar-fallback");
    expect(mapped.name).toBe("rar-meta");
    expect(mapped.namespace).toBe("ns-1");
    expect(mapped.reason).toBe("Policy requires approval.");
    expect(mapped.whyApprovalRequired).toBe("Rego policy matched");
    expect(mapped.confidence).toBe(87);
    expect(mapped.confidenceLevel).toBe("High");
    expect(mapped.investigationSummary).toBe("Checked the cluster.");
    expect(mapped.reviewToken).toBe("tok-1");
  });
});
