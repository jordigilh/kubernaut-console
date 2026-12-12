// Business-level tests for the #173 policy-scope read adapter
// (kubernaut#2584 contract, camelCase PolicyScopePage envelope).
//
// Control objectives: fail-closed parsing of every wire shape (ASVS V14.2),
// honest state mapping with data withheld on denied/missing/unavailable
// (AC-6 presentation adjunct), cluster_id never defaulted — the hub is
// addressed by omitting the parameter entirely (DD-AF-022 v2 / #263),
// bounded historical evaluations, current policy kept separate from history.

import { afterEach, describe, expect, it, vi } from "vitest";
import { POLICY_SCOPE_PATH, readPolicyScope, createPolicyScopeRead } from "./policy-scope-read";
import type { FetchFn } from "../providers/config";

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

const wireResource = {
  id: "res-e2e-a",
  // Merged #2796: hub-served records carry an empty cluster_id.
  cluster_id: "",
  group: "apps",
  version: "v1",
  kind: "Deployment",
  name: "api",
  namespace: "prod",
  scope: { included: true, resource_label: "true", namespace_label: "true", source: "resource-label", cluster_scoped: false },
};

const policyMetadata = (overrides: Record<string, unknown> = {}): Record<string, unknown> => ({
  type: "aiAnalysis",
  configMapName: "kubernaut-policy",
  configMapKey: "approval.rego",
  revision: `sha256:${"0".repeat(64)}`,
  threshold: { value: 0.62, source: "runtime-config", kind: "rego-approval" },
  ...overrides,
});

const policyScopeItem = (overrides: Record<string, unknown> = {}): Record<string, unknown> => ({
  id: "scope-item-1",
  resource: wireResource,
  currentPolicies: [policyMetadata()],
  historicalEvaluations: [{ source: "AIAnalysis", observedAt: "2026-12-01T10:00:00Z", policyHash: "sha256:abc", matchedRules: ["rule.a"], decision: "manual-review" }],
  inventoryLink: "/api/v1/console/inventory/managed-resources/res-e2e-a",
  ...overrides,
});

const contractPage = (overrides: Record<string, unknown> = {}): Record<string, unknown> => ({
  apiVersion: "console.kubernaut.ai/v1",
  kind: "PolicyScopeList",
  state: "success",
  observedAt: "2026-12-02T12:00:00Z",
  freshness: { state: "fresh", as_of: "2026-12-02T12:00:00Z" },
  completeness: "complete",
  items: [policyScopeItem()],
  nextCursor: "7",
  ...overrides,
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("UT-CONSOLE-173-010: policy-scope list read", () => {
  it("addresses the hub by omitting cluster_id entirely — never an empty parameter", async () => {
    // DD-AF-022 v2 (#263): the hub has no name; absent and empty both mean
    // the hub and must produce a query with no cluster_id at all.
    for (const request of [{}, { clusterId: "" }]) {
      const fetchFn = vi.fn().mockResolvedValue(jsonResponse(200, contractPage()));
      await readPolicyScope(request, { fetchFn });
      expect(fetchFn.mock.calls[0][0]).toBe(POLICY_SCOPE_PATH);
      expect((fetchFn.mock.calls[0][0] as string).includes("cluster_id")).toBe(false);
    }
  });

  it("maps a success page onto ready data with the camelCase envelope", async () => {
    const fetchFn = vi.fn().mockResolvedValue(jsonResponse(200, contractPage()));
    const outcome = await readPolicyScope({ clusterId: "spoke-a" }, { fetchFn });
    expect(fetchFn.mock.calls[0][0]).toBe(`${POLICY_SCOPE_PATH}?cluster_id=spoke-a`);
    expect(outcome.status).toBe("ready");
    expect(outcome.nextCursor).toBe("7");
    expect(outcome.data?.observedAt).toBe("2026-12-02T12:00:00Z");
    const item = outcome.data?.items[0];
    expect(item?.currentPolicies[0]).toMatchObject({ type: "aiAnalysis", configMapKey: "approval.rego", threshold: { value: 0.62, source: "runtime-config", kind: "rego-approval" } });
    expect(item?.historicalEvaluations?.[0]).toMatchObject({ source: "AIAnalysis", matchedRules: ["rule.a"], decision: "manual-review" });
    expect(item?.inventoryLink).toContain("managed-resources/res-e2e-a");
  });

  it("maps empty/partial/stale to their honest data-bearing states and withholds data on 200-body non-success states", async () => {
    const stateCases: Array<[string, string | undefined]> = [["empty", "empty"], ["partial", "partial"], ["stale", "stale"]];
    for (const [state, expected] of stateCases) {
      const fetchFn = vi.fn().mockResolvedValue(jsonResponse(200, contractPage({ state, items: state === "empty" ? [] : [policyScopeItem()] })));
      const outcome = await readPolicyScope({ clusterId: "spoke-a" }, { fetchFn });
      expect(outcome.status).toBe(expected);
    }
    for (const [state, expected] of [["unavailable", "unavailable"], ["forbidden", "forbidden"], ["not_found", "missing"]] as const) {
      const fetchFn = vi.fn().mockResolvedValue(jsonResponse(200, contractPage({ state })));
      const outcome = await readPolicyScope({ clusterId: "spoke-a" }, { fetchFn });
      expect(outcome.status).toBe(expected);
      expect(outcome.data).toBeUndefined();
    }
  });

  it("fails closed on envelope mismatches: wrong apiVersion/kind, snake_case fields, malformed items", async () => {
    const bodies = [
      contractPage({ apiVersion: "other/v9" }),
      contractPage({ kind: "PolicyScope" }),
      { state: "success", observed_at: "2026-12-02T12:00:00Z", freshness: { state: "fresh", as_of: "2026-12-02T12:00:00Z" }, completeness: "complete" },
      contractPage({ items: "nope" }),
      contractPage({ items: [policyScopeItem({ currentPolicies: "none" })] }),
      contractPage({ items: [policyScopeItem({ currentPolicies: [policyMetadata({ revision: "not-a-hash" })] })] }),
      contractPage({ items: [policyScopeItem({ currentPolicies: [policyMetadata({ configMapKey: "other.rego" })] })] }),
      contractPage({ items: [policyScopeItem({ currentPolicies: [policyMetadata({ threshold: "0.62" })] })] }),
      contractPage({ items: [policyScopeItem({ currentPolicies: [policyMetadata({ threshold: { value: 1.5, source: "runtime-config", kind: "rego-approval" } })] })] }),
      contractPage({ items: [policyScopeItem({ currentPolicies: [policyMetadata({ threshold: { value: 0.62, source: "elsewhere", kind: "rego-approval" } })] })] }),
      contractPage({ items: [policyScopeItem({ historicalEvaluations: Array.from({ length: 21 }, () => ({ source: "AIAnalysis", observedAt: "2026-12-01T10:00:00Z" })) })] }),
      contractPage({ items: [policyScopeItem({ historicalEvaluations: [{ source: "AIAnalysis", observedAt: "2026-12-01T10:00:00Z", matchedRules: Array.from({ length: 17 }, (_, i) => `r${i}`) }] })] }),
      contractPage({ items: [policyScopeItem({ resource: { ...wireResource, scope: { included: true, resource_label: "maybe", namespace_label: "true", source: "none", cluster_scoped: false } } })] }),
      contractPage({ state: "empty", items: [policyScopeItem()] }),
    ];
    for (const body of bodies) {
      const fetchFn = vi.fn().mockResolvedValue(jsonResponse(200, body));
      const outcome = await readPolicyScope({ clusterId: "spoke-a" }, { fetchFn });
      expect(outcome.status).toBe("unavailable");
      expect(outcome.data).toBeUndefined();
    }
  });

  it("maps typed HTTP errors and network failure fail-closed, never retrying", async () => {
    const cases: Array<[number, unknown, string]> = [
      [401, { type: "about:blank", title: "Unauthorized", status: 401 }, "forbidden"],
      [403, { state: "forbidden", message: "SAR denied." }, "forbidden"],
      [400, { type: "about:blank", title: "Bad Request", status: 400 }, "unavailable"],
      [503, { state: "unavailable", message: "source down" }, "unavailable"],
      [500, { state: "unavailable" }, "unavailable"],
    ];
    for (const [status, body, expected] of cases) {
      const fetchFn = vi.fn().mockResolvedValue(jsonResponse(status, body));
      const outcome = await readPolicyScope({ clusterId: "spoke-a" }, { fetchFn });
      expect(outcome.status).toBe(expected);
    }
    const fetchFn = vi.fn().mockRejectedValue(new Error("network down"));
    const outcome = await readPolicyScope({ clusterId: "spoke-a" }, { fetchFn });
    expect(outcome.status).toBe("unavailable");
    expect(fetchFn).toHaveBeenCalledTimes(1);
  });

  it("refuses to issue a request for a present-but-blank cluster context", async () => {
    const fetchFn = vi.fn();
    const outcome = await readPolicyScope({ clusterId: "  " }, { fetchFn });
    expect(outcome.status).toBe("missing");
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it("times out inside the fail-closed boundary", async () => {
    const fetchFn = vi.fn().mockImplementation(() => new Promise<Response>(() => undefined));
    const outcome = await readPolicyScope({ clusterId: "spoke-a" }, { fetchFn, timeoutMs: 5 });
    expect(outcome.status).toBe("unavailable");
    expect(outcome.message).toBe("Policy-scope read timed out.");
  });
});

describe("UT-CONSOLE-173-011: host wiring factory", () => {
  it("injects the bearer token through the host auth seam and prefixes the base URL", async () => {
    const fetchImpl = vi.fn().mockResolvedValue(jsonResponse(200, contractPage()));
    const read = createPolicyScopeRead({ getToken: () => "token-1", fetchImpl, baseUrl: "/proxy" });
    const outcome = await read({ clusterId: "spoke-a" });
    expect(outcome.status).toBe("ready");
    expect(fetchImpl.mock.calls[0][0]).toBe(`/proxy${POLICY_SCOPE_PATH}?cluster_id=spoke-a`);
    expect(((fetchImpl.mock.calls[0][1] as RequestInit).headers as Record<string, string>).Authorization).toBe("Bearer token-1");
  });

  it("keeps a rejecting token provider inside the fail-closed boundary", async () => {
    const fetchImpl = vi.fn();
    const read = createPolicyScopeRead({ getToken: () => Promise.reject(new Error("no")), fetchImpl });
    const outcome = await read({ clusterId: "spoke-a" });
    expect(outcome.status).toBe("forbidden");
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("shares one budget across token acquisition and the read", async () => {
    const fetchImpl = vi.fn().mockResolvedValue(jsonResponse(200, contractPage()));
    const read = createPolicyScopeRead({ getToken: () => new Promise(() => undefined), fetchImpl, timeoutMs: 10 });
    const outcome = await read({ clusterId: "spoke-a" });
    expect(outcome.status).toBe("unavailable");
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});

describe("UT-CONSOLE-173-012: remaining fail-closed branches", () => {
  it("fails closed on invalid freshness and completeness values", async () => {
    const badFreshness = vi.fn().mockResolvedValue(jsonResponse(200, contractPage({ freshness: { state: "sometimes", as_of: "2026-12-02T12:00:00Z" } })));
    expect((await readPolicyScope({ clusterId: "spoke-a" }, { fetchFn: badFreshness })).status).toBe("unavailable");
    const badFreshnessTime = vi.fn().mockResolvedValue(jsonResponse(200, contractPage({ freshness: { state: "fresh", as_of: "not-a-time" } })));
    expect((await readPolicyScope({ clusterId: "spoke-a" }, { fetchFn: badFreshnessTime })).status).toBe("unavailable");
    const badCompleteness = vi.fn().mockResolvedValue(jsonResponse(200, contractPage({ completeness: "total" })));
    expect((await readPolicyScope({ clusterId: "spoke-a" }, { fetchFn: badCompleteness })).status).toBe("unavailable");
  });

  it("treats a token that settles past the deadline as a timeout, not an auth failure", async () => {
    const fetchImpl = vi.fn();
    const read = createPolicyScopeRead({
      getToken: () => new Promise<string>((resolve) => setTimeout(() => resolve("late"), 20)),
      fetchImpl,
      timeoutMs: 5,
    });
    const outcome = await read({ clusterId: "spoke-a" });
    expect(outcome.status).toBe("unavailable");
    expect(outcome.message).toBe("Policy-scope read timed out.");
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("fails closed when a 200 body is not JSON or carries a non-string nextCursor", async () => {
    const notJson = vi.fn().mockResolvedValue(new Response("nope", { status: 200 }));
    expect((await readPolicyScope({ clusterId: "spoke-a" }, { fetchFn: notJson })).status).toBe("unavailable");
    const badCursor = vi.fn().mockResolvedValue(jsonResponse(200, contractPage({ nextCursor: 7 })));
    expect((await readPolicyScope({ clusterId: "spoke-a" }, { fetchFn: badCursor })).status).toBe("unavailable");
  });

  it("treats an omitted items array on a success state as an empty page", async () => {
    const { items, ...withoutItems } = contractPage();
    void items;
    const fetchFn = vi.fn().mockResolvedValue(jsonResponse(200, withoutItems));
    const outcome = await readPolicyScope({ clusterId: "spoke-a" }, { fetchFn });
    expect(outcome.status).toBe("empty");
  });

  it("accepts an empty currentPolicies array as an honest no-metadata answer", async () => {
    const fetchFn = vi.fn().mockResolvedValue(jsonResponse(200, contractPage({ items: [policyScopeItem({ currentPolicies: [] })] })));
    const outcome = await readPolicyScope({ clusterId: "spoke-a" }, { fetchFn });
    expect(outcome.status).toBe("ready");
    expect(outcome.data?.items[0]?.currentPolicies).toEqual([]);
  });

  it("rejects a threshold object outside the contract shape, pinning the value boundaries", async () => {
    const badThreshold = vi.fn().mockResolvedValue(jsonResponse(200, contractPage({ items: [policyScopeItem({ currentPolicies: [policyMetadata({ threshold: 9 })] })] })));
    expect((await readPolicyScope({ clusterId: "spoke-a" }, { fetchFn: badThreshold })).status).toBe("unavailable");
    // value is exclusive-minimum 0 and inclusive-maximum 1.
    const zero = vi.fn().mockResolvedValue(jsonResponse(200, contractPage({ items: [policyScopeItem({ currentPolicies: [policyMetadata({ threshold: { value: 0, source: "runtime-config", kind: "rego-approval" } })] })] })));
    expect((await readPolicyScope({ clusterId: "spoke-a" }, { fetchFn: zero })).status).toBe("unavailable");
    const one = vi.fn().mockResolvedValue(jsonResponse(200, contractPage({ items: [policyScopeItem({ currentPolicies: [policyMetadata({ threshold: { value: 1, source: "runtime-config", kind: "rego-approval" } })] })] })));
    const oneOutcome = await readPolicyScope({ clusterId: "spoke-a" }, { fetchFn: one });
    expect(oneOutcome.status).toBe("ready");
    expect(oneOutcome.data?.items[0]?.currentPolicies[0]?.threshold?.value).toBe(1);
    const badSource = vi.fn().mockResolvedValue(jsonResponse(200, contractPage({ items: [policyScopeItem({ historicalEvaluations: [{ source: "Somewhere", observedAt: "2026-12-01T10:00:00Z" }] })] })));
    expect((await readPolicyScope({ clusterId: "spoke-a" }, { fetchFn: badSource })).status).toBe("unavailable");
    const longRule = vi.fn().mockResolvedValue(jsonResponse(200, contractPage({ items: [policyScopeItem({ historicalEvaluations: [{ source: "AIAnalysis", observedAt: "2026-12-01T10:00:00Z", matchedRules: ["x".repeat(129)] }] })] })));
    expect((await readPolicyScope({ clusterId: "spoke-a" }, { fetchFn: longRule })).status).toBe("unavailable");
  });
});

describe("UT-CONSOLE-313-BUDGET: whole-call deadline covers the error-body read", () => {
  it("maps a 403 whose body stalls past the budget to the honest timeout, not a denial", async () => {
    // Ratified invariant (console#313 migration): the generated-client call —
    // transport plus any client-side error-body consumption — sits inside the
    // adapter's single deadline race. Previously the error-body read was a
    // separate raced-but-swallowed step, so a stalled 403 body still mapped
    // to forbidden; the honest behavior for a body that never arrives within
    // the budget is the timeout.
    const hanging = { status: 403, json: () => new Promise<unknown>(() => { /* never */ }) } as unknown as Response;
    const fetchFn = vi.fn(() => Promise.resolve(hanging)) as unknown as FetchFn;
    const outcome = await readPolicyScope({ kind: "list" }, { fetchFn, timeoutMs: 5 });
    expect(outcome.status).toBe("unavailable");
    expect(outcome.message).toBe("Policy-scope read timed out.");
  });
});
