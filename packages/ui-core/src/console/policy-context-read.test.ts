// Business-level tests for the #234 policy-context read adapter
// (kubernaut#2772 contract, camelCase PolicyContextPage envelope with a
// pinned source const and exactly two engines).
//
// Control objectives: fail-closed parsing of every wire shape (ASVS V14.2),
// honest state mapping with data withheld on denied/missing/unavailable
// (AC-6 presentation adjunct), no query parameters or cluster scope ever
// added to the GET, bounded recent evaluations with server-issued case
// links, current engine state kept separate from recorded history.

import { afterEach, describe, expect, it, vi } from "vitest";
import { POLICY_CONTEXT_PATH, readPolicyContext, createPolicyContextRead } from "./policy-context-read";

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

const engineContext = (overrides: Record<string, unknown> = {}): Record<string, unknown> => ({
  type: "aiAnalysis",
  configMapName: "kubernaut-policy",
  configMapKey: "approval.rego",
  revision: `sha256:${"0".repeat(64)}`,
  revisionSource: "configMap-content",
  updatedAt: "2026-12-01T08:00:00Z",
  updatedAtSource: "managedFields",
  threshold: { value: 0.8, source: "runtime-config", kind: "rego-approval" },
  health: { status: "healthy", source: "status.approval", observedAt: "2026-12-02T11:00:00Z" },
  source: "package kubernaut.approval\n",
  sourceTruncated: false,
  recentEvaluations: [{ source: "AIAnalysis", observedAt: "2026-12-01T10:00:00Z", policyHash: `sha256:${"0".repeat(64)}`, matchedRules: ["low-confidence"], decision: "manual-review", caseId: "rr-demo-1", caseLink: "/api/v1/console/audit/rr-demo-1" }],
  ...overrides,
});

const signalEngine = (overrides: Record<string, unknown> = {}): Record<string, unknown> => ({
  type: "signalProcessing",
  configMapName: "kubernaut-policy",
  configMapKey: "policy.rego",
  revision: `sha256:${"1".repeat(64)}`,
  revisionSource: "configMap-content",
  health: { status: "unknown", source: "not-recorded" },
  source: "package kubernaut.signalprocessing\n",
  sourceTruncated: true,
  recentEvaluations: [],
  ...overrides,
});

const contractPage = (overrides: Record<string, unknown> = {}): Record<string, unknown> => ({
  apiVersion: "console.kubernaut.ai/v1",
  kind: "PolicyContext",
  state: "success",
  source: "policy-configmaps",
  observedAt: "2026-12-02T12:00:00Z",
  freshness: { state: "fresh", as_of: "2026-12-02T12:00:00Z" },
  completeness: "complete",
  engines: [engineContext(), signalEngine()],
  ...overrides,
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("UT-CONSOLE-234-010: policy-context read", () => {
  it("maps a success page onto ready data with the camelCase envelope and pinned source const", async () => {
    const fetchFn = vi.fn().mockResolvedValue(jsonResponse(200, contractPage()));
    const outcome = await readPolicyContext({ fetchFn });
    // GET-only, no query parameters: the URL is exactly the contract path.
    expect(fetchFn.mock.calls[0][0]).toBe(POLICY_CONTEXT_PATH);
    expect((fetchFn.mock.calls[0][1] as RequestInit).method).toBe("GET");
    expect(outcome.status).toBe("ready");
    expect(outcome.data?.observedAt).toBe("2026-12-02T12:00:00Z");
    expect(outcome.data?.engines).toHaveLength(2);
    const engine = outcome.data?.engines[0];
    expect(engine).toMatchObject({ type: "aiAnalysis", configMapKey: "approval.rego", revisionSource: "configMap-content", sourceTruncated: false });
    expect(engine?.threshold).toEqual({ value: 0.8, source: "runtime-config", kind: "rego-approval" });
    expect(engine?.health).toEqual({ status: "healthy", source: "status.approval", observedAt: "2026-12-02T11:00:00Z" });
    expect(engine?.recentEvaluations[0]).toMatchObject({ caseId: "rr-demo-1", decision: "manual-review", matchedRules: ["low-confidence"] });
    expect(outcome.data?.engines[1]).toMatchObject({ type: "signalProcessing", health: { status: "unknown", source: "not-recorded" }, recentEvaluations: [] });
  });

  it("accepts the two engines in either order", async () => {
    const fetchFn = vi.fn().mockResolvedValue(jsonResponse(200, contractPage({ engines: [signalEngine(), engineContext()] })));
    const outcome = await readPolicyContext({ fetchFn });
    expect(outcome.status).toBe("ready");
    expect(outcome.data?.engines[0]?.type).toBe("signalProcessing");
    expect(outcome.data?.engines[1]?.type).toBe("aiAnalysis");
  });

  it("maps partial/stale to their honest data-bearing states and withholds data on empty and 200-body non-success states", async () => {
    for (const [state, expected] of [["partial", "partial"], ["stale", "stale"]] as const) {
      const fetchFn = vi.fn().mockResolvedValue(jsonResponse(200, contractPage({ state })));
      const outcome = await readPolicyContext({ fetchFn });
      expect(outcome.status).toBe(expected);
      expect(outcome.data).toBeDefined();
    }
    // An empty-declared projection is not engine data; nothing is synthesized.
    const empty = vi.fn().mockResolvedValue(jsonResponse(200, contractPage({ state: "empty" })));
    const emptyOutcome = await readPolicyContext({ fetchFn: empty });
    expect(emptyOutcome.status).toBe("empty");
    expect(emptyOutcome.data).toBeUndefined();
    for (const [state, expected] of [["unavailable", "unavailable"], ["forbidden", "forbidden"], ["not_found", "missing"]] as const) {
      const fetchFn = vi.fn().mockResolvedValue(jsonResponse(200, contractPage({ state })));
      const outcome = await readPolicyContext({ fetchFn });
      expect(outcome.status).toBe(expected);
      expect(outcome.data).toBeUndefined();
    }
  });

  it("fails closed on envelope mismatches: wrong apiVersion/kind/source, snake_case fields, malformed engines", async () => {
    const bodies = [
      contractPage({ apiVersion: "other/v9" }),
      contractPage({ kind: "PolicyScopeList" }),
      contractPage({ source: "something-else" }),
      { apiVersion: "console.kubernaut.ai/v1", kind: "PolicyContext", source: "policy-configmaps", state: "success", observed_at: "2026-12-02T12:00:00Z", freshness: { state: "fresh", as_of: "2026-12-02T12:00:00Z" }, completeness: "complete", engines: [] },
      contractPage({ engines: "nope" }),
      contractPage({ engines: [engineContext()] }),
      contractPage({ engines: [engineContext(), engineContext()] }),
      contractPage({ engines: [signalEngine(), signalEngine()] }),
      contractPage({ engines: [engineContext(), signalEngine({ type: "aiAnalysis", configMapKey: "approval.rego" })] }),
      contractPage({ engines: [engineContext({ revision: "not-a-hash" }), signalEngine()] }),
      contractPage({ engines: [engineContext({ revisionSource: "evaluator-memory" }), signalEngine()] }),
      contractPage({ engines: [engineContext({ type: "gateway" }), signalEngine()] }),
      contractPage({ engines: [engineContext({ configMapKey: "" }), signalEngine()] }),
      contractPage({ engines: [engineContext({ threshold: { value: 0, source: "runtime-config", kind: "rego-approval" } }), signalEngine()] }),
      contractPage({ engines: [engineContext({ health: { status: "fine", source: "status.approval" } }), signalEngine()] }),
      contractPage({ engines: [engineContext({ health: { status: "healthy", source: "x".repeat(129) } }), signalEngine()] }),
      contractPage({ engines: [engineContext({ health: { status: "healthy", source: "status.approval", observedAt: "not-a-time" } }), signalEngine()] }),
      contractPage({ engines: [engineContext({ updatedAt: "not-a-time" }), signalEngine()] }),
      contractPage({ engines: [engineContext({ updatedAtSource: "gitops" }), signalEngine()] }),
      contractPage({ engines: [engineContext({ sourceTruncated: "yes" }), signalEngine()] }),
      contractPage({ engines: [engineContext({ recentEvaluations: Array.from({ length: 21 }, () => ({ source: "AIAnalysis", observedAt: "2026-12-01T10:00:00Z" })) }), signalEngine()] }),
      contractPage({ engines: [engineContext({ recentEvaluations: [{ source: "AIAnalysis", observedAt: "2026-12-01T10:00:00Z", caseId: "x".repeat(254) }] }), signalEngine()] }),
      contractPage({ engines: [engineContext({ recentEvaluations: [{ source: "AIAnalysis", observedAt: "2026-12-01T10:00:00Z", caseLink: 7 }] }), signalEngine()] }),
      contractPage({ engines: [engineContext({ recentEvaluations: [{ source: "Elsewhere", observedAt: "2026-12-01T10:00:00Z" }] }), signalEngine()] }),
      contractPage({ freshness: { state: "sometimes", as_of: "2026-12-02T12:00:00Z" } }),
      contractPage({ completeness: "total" }),
      contractPage({ observedAt: "not-a-time" }),
    ];
    for (const body of bodies) {
      const fetchFn = vi.fn().mockResolvedValue(jsonResponse(200, body));
      const outcome = await readPolicyContext({ fetchFn });
      expect(outcome.status).toBe("unavailable");
      expect(outcome.data).toBeUndefined();
    }
  });

  it("maps typed HTTP errors and network failure fail-closed, never retrying", async () => {
    const cases: Array<[number, unknown, string]> = [
      [401, { type: "about:blank", title: "Unauthorized", status: 401 }, "forbidden"],
      [403, { state: "forbidden", message: "capability denied" }, "forbidden"],
      [400, { type: "about:blank", title: "Bad Request", status: 400 }, "unavailable"],
      [503, { state: "unavailable", message: "policy source unavailable" }, "unavailable"],
      [500, { state: "unavailable" }, "unavailable"],
      [404, { state: "unavailable" }, "unavailable"],
    ];
    for (const [status, body, expected] of cases) {
      const fetchFn = vi.fn().mockResolvedValue(jsonResponse(status, body));
      const outcome = await readPolicyContext({ fetchFn });
      expect(outcome.status).toBe(expected);
    }
    // Non-record error bodies keep the safe generic default message.
    const denied = vi.fn().mockResolvedValue(jsonResponse(403, "nope"));
    const deniedOutcome = await readPolicyContext({ fetchFn: denied });
    expect(deniedOutcome.status).toBe("forbidden");
    expect(deniedOutcome.message).toBe("Access denied.");
    const unavailable = vi.fn().mockResolvedValue(new Response("", { status: 503 }));
    const unavailableOutcome = await readPolicyContext({ fetchFn: unavailable });
    expect(unavailableOutcome.status).toBe("unavailable");
    expect(unavailableOutcome.message).toBe("Policy-context read unavailable.");
    const fetchFn = vi.fn().mockRejectedValue(new Error("network down"));
    const outcome = await readPolicyContext({ fetchFn });
    expect(outcome.status).toBe("unavailable");
    expect(fetchFn).toHaveBeenCalledTimes(1);
  });

  it("times out inside the fail-closed boundary", async () => {
    const fetchFn = vi.fn().mockImplementation(() => new Promise<Response>(() => undefined));
    const outcome = await readPolicyContext({ fetchFn, timeoutMs: 5 });
    expect(outcome.status).toBe("unavailable");
    expect(outcome.message).toBe("Policy-context read timed out.");
  });

  it("fails closed when a 200 body is not JSON", async () => {
    const notJson = vi.fn().mockResolvedValue(new Response("nope", { status: 200 }));
    expect((await readPolicyContext({ fetchFn: notJson })).status).toBe("unavailable");
  });

  it("accepts the optional engine fields as honestly absent, including an empty Rego source", async () => {
    const fetchFn = vi.fn().mockResolvedValue(jsonResponse(200, contractPage({
      engines: [engineContext({ updatedAt: undefined, updatedAtSource: undefined, threshold: undefined, source: "", recentEvaluations: [] }), signalEngine()],
    })));
    const outcome = await readPolicyContext({ fetchFn });
    expect(outcome.status).toBe("ready");
    const engine = outcome.data?.engines[0];
    expect(engine?.updatedAt).toBeUndefined();
    expect(engine?.threshold).toBeUndefined();
    expect(engine?.source).toBe("");
    expect(engine?.recentEvaluations).toEqual([]);
  });

  it("treats spec-valid empty caseId/caseLink values as absent rather than invalidating the evaluation", async () => {
    // The frozen spec sets no minLength on either field; an empty value
    // carries no record and renders as not-recorded — the read stays usable.
    const fetchFn = vi.fn().mockResolvedValue(jsonResponse(200, contractPage({
      engines: [engineContext({ recentEvaluations: [{ source: "AIAnalysis", observedAt: "2026-12-01T10:00:00Z", caseId: "", caseLink: "" }] }), signalEngine()],
    })));
    const outcome = await readPolicyContext({ fetchFn });
    expect(outcome.status).toBe("ready");
    expect(outcome.data?.engines[0]?.recentEvaluations[0]?.caseId).toBeUndefined();
    expect(outcome.data?.engines[0]?.recentEvaluations[0]?.caseLink).toBeUndefined();
  });

  it("rejects a caseLink that is not a uri-reference (spaces or control characters)", async () => {
    for (const caseLink of ["has space", "con\ttrol", "nl\nchar"]) {
      const fetchFn = vi.fn().mockResolvedValue(jsonResponse(200, contractPage({
        engines: [engineContext({ recentEvaluations: [{ source: "AIAnalysis", observedAt: "2026-12-01T10:00:00Z", caseLink }] }), signalEngine()],
      })));
      const outcome = await readPolicyContext({ fetchFn });
      expect(outcome.status).toBe("unavailable");
      expect(outcome.data).toBeUndefined();
    }
  });
});

describe("UT-CONSOLE-234-011: host wiring factory", () => {
  it("injects the bearer token through the host auth seam and prefixes the base URL", async () => {
    const fetchImpl = vi.fn().mockResolvedValue(jsonResponse(200, contractPage()));
    const read = createPolicyContextRead({ getToken: () => "token-1", fetchImpl, baseUrl: "/proxy" });
    const outcome = await read();
    expect(outcome.status).toBe("ready");
    expect(fetchImpl.mock.calls[0][0]).toBe(`/proxy${POLICY_CONTEXT_PATH}`);
    expect(((fetchImpl.mock.calls[0][1] as RequestInit).headers as Record<string, string>).Authorization).toBe("Bearer token-1");
  });

  it("omits the Authorization header when no token provider is supplied", async () => {
    const fetchImpl = vi.fn().mockResolvedValue(jsonResponse(200, contractPage()));
    const read = createPolicyContextRead({ fetchImpl });
    const outcome = await read();
    expect(outcome.status).toBe("ready");
    expect(((fetchImpl.mock.calls[0][1] as RequestInit).headers as Record<string, string>).Authorization).toBeUndefined();
  });

  it("keeps a rejecting token provider inside the fail-closed boundary", async () => {
    const fetchImpl = vi.fn();
    const read = createPolicyContextRead({ getToken: () => Promise.reject(new Error("no")), fetchImpl });
    const outcome = await read();
    expect(outcome.status).toBe("forbidden");
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("shares one budget across token acquisition and the read", async () => {
    const fetchImpl = vi.fn().mockResolvedValue(jsonResponse(200, contractPage()));
    const read = createPolicyContextRead({ getToken: () => new Promise(() => undefined), fetchImpl, timeoutMs: 10 });
    const outcome = await read();
    expect(outcome.status).toBe("unavailable");
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("treats a token that settles past the deadline as a timeout, not an auth failure", async () => {
    const fetchImpl = vi.fn();
    const read = createPolicyContextRead({
      getToken: () => new Promise<string>((resolve) => setTimeout(() => resolve("late"), 20)),
      fetchImpl,
      timeoutMs: 5,
    });
    const outcome = await read();
    expect(outcome.status).toBe("unavailable");
    expect(outcome.message).toBe("Policy-context read timed out.");
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});
