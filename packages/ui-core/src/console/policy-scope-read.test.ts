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
    const outcome = await readPolicyScope({}, { fetchFn, timeoutMs: 5 });
    expect(outcome.status).toBe("unavailable");
    expect(outcome.message).toBe("Policy-scope read timed out.");
  });
});

// #199 — UT-CONSOLE-199-SCOPE: branch arms the #173 suite leaves unexercised.
// Control objectives: fail-closed input validation on every item and
// envelope shape (ASVS V5 — no partial renders), error honesty (only a
// string server message is surfaced; anything else gets the safe fallback
// prose), AC-6 label preservation (partial/stale survive item-less pages),
// and bounded paging (the cursor is opaque, the limit clamped, neither
// synthesized).
describe("UT-CONSOLE-199-SCOPE: item, envelope and paging arms", () => {
  it("#199 fails closed on each malformed item, policy, evaluation and freshness shape", async () => {
    const evalTime = "2026-12-01T10:00:00Z";
    const bodies = [
      contractPage({ items: ["not-an-item"] }),
      contractPage({ items: [policyScopeItem({ id: "" })] }),
      contractPage({ items: [policyScopeItem({ id: 7 })] }),
      contractPage({ items: [policyScopeItem({ inventoryLink: " " })] }),
      contractPage({ items: [policyScopeItem({ currentPolicies: ["not-a-policy"] })] }),
      contractPage({ items: [policyScopeItem({ currentPolicies: [policyMetadata({ type: "other" })] })] }),
      contractPage({ items: [policyScopeItem({ currentPolicies: [policyMetadata({ type: 9 })] })] }),
      contractPage({ items: [policyScopeItem({ currentPolicies: [policyMetadata({ configMapName: " " })] })] }),
      contractPage({ items: [policyScopeItem({ currentPolicies: [policyMetadata({ threshold: { value: 0.5, source: "runtime-config", kind: "other" } })] })] }),
      contractPage({ items: [policyScopeItem({ historicalEvaluations: ["not-an-evaluation"] })] }),
      contractPage({ items: [policyScopeItem({ historicalEvaluations: [{ source: "AIAnalysis", observedAt: "not-a-time" }] })] }),
      contractPage({ items: [policyScopeItem({ historicalEvaluations: [{ source: "AIAnalysis", observedAt: evalTime, policyHash: 7 }] })] }),
      contractPage({ items: [policyScopeItem({ historicalEvaluations: [{ source: "AIAnalysis", observedAt: evalTime, decision: 7 }] })] }),
      contractPage({ items: [policyScopeItem({ historicalEvaluations: [{ source: "AIAnalysis", observedAt: evalTime, matchedRules: "denied" }] })] }),
      contractPage({ freshness: "not-an-object" }),
    ];
    for (const body of bodies) {
      const fetchFn = vi.fn().mockResolvedValue(jsonResponse(200, body));
      const outcome = await readPolicyScope({ clusterId: "spoke-a" }, { fetchFn });
      expect(outcome.status).toBe("unavailable");
      expect(outcome.data).toBeUndefined();
    }
  });

  it("#199 renders absent optionals as absent and never fabricates them", async () => {
    const fetchFn = vi.fn().mockResolvedValue(jsonResponse(200, contractPage({
      items: [
        policyScopeItem({ currentPolicies: [policyMetadata({ threshold: undefined })], historicalEvaluations: undefined }),
        policyScopeItem({
          currentPolicies: [policyMetadata()],
          historicalEvaluations: [{ source: "SignalProcessing", observedAt: "2026-12-01T10:00:00Z", policyHash: "", decision: "" }],
        }),
      ],
      nextCursor: "",
    })));
    const outcome = await readPolicyScope({ clusterId: "spoke-a" }, { fetchFn });
    expect(outcome.status).toBe("ready");
    expect(outcome.nextCursor).toBeUndefined();
    const first = outcome.data?.items[0];
    expect(first?.currentPolicies[0]?.threshold).toBeUndefined();
    expect(first?.historicalEvaluations).toBeUndefined();
    const second = outcome.data?.items[1]?.historicalEvaluations?.[0];
    expect(second?.policyHash).toBeUndefined();
    expect(second?.decision).toBeUndefined();
    expect(second?.matchedRules).toEqual([]);
  });

  it("#199 forwards the opaque cursor and clamps the page limit to the contract bounds", async () => {
    const fetchFn = vi.fn().mockResolvedValue(jsonResponse(200, contractPage()));
    await readPolicyScope({ clusterId: "spoke-a", cursor: "9", limit: 500 }, { fetchFn });
    expect(fetchFn.mock.calls[0][0]).toBe(`${POLICY_SCOPE_PATH}?cluster_id=spoke-a&cursor=9&limit=100`);
    await readPolicyScope({ clusterId: "spoke-a", limit: 0 }, { fetchFn });
    expect(fetchFn.mock.calls[1][0]).toBe(`${POLICY_SCOPE_PATH}?cluster_id=spoke-a&limit=1`);
  });

  it("#199 surfaces only a string server error message, else the safe fallback prose", async () => {
    const denied = await readPolicyScope({ clusterId: "spoke-a" }, { fetchFn: vi.fn().mockResolvedValue(jsonResponse(403, null)) });
    expect(denied.status).toBe("forbidden");
    expect(denied.message).toBe("Access denied.");
    const nonStringFields = await readPolicyScope({ clusterId: "spoke-a" }, { fetchFn: vi.fn().mockResolvedValue(jsonResponse(403, { state: 7, message: 9 })) });
    expect(nonStringFields.status).toBe("forbidden");
    expect(nonStringFields.message).toBe("Access denied.");
    const degraded = await readPolicyScope({ clusterId: "spoke-a" }, { fetchFn: vi.fn().mockResolvedValue(jsonResponse(503, null)) });
    expect(degraded.status).toBe("unavailable");
    expect(degraded.message).toBe("Policy-scope read unavailable.");
  });

  it("#199 fails closed on envelope states and observation times outside the contract", async () => {
    const bogusState = await readPolicyScope({ clusterId: "spoke-a" }, { fetchFn: vi.fn().mockResolvedValue(jsonResponse(200, contractPage({ state: "bogus" }))) });
    expect(bogusState.status).toBe("unavailable");
    const badObservedAt = await readPolicyScope({ clusterId: "spoke-a" }, { fetchFn: vi.fn().mockResolvedValue(jsonResponse(200, contractPage({ observedAt: "not-a-time" }))) });
    expect(badObservedAt.status).toBe("unavailable");
  });

  it("#199 keeps the partial and stale labels on pages that carry no items", async () => {
    const partial = await readPolicyScope({ clusterId: "spoke-a" }, { fetchFn: vi.fn().mockResolvedValue(jsonResponse(200, contractPage({ state: "partial", completeness: "partial", items: [] }))) });
    expect(partial.status).toBe("partial");
    expect(partial.data?.items).toEqual([]);
    const stale = await readPolicyScope({ clusterId: "spoke-a" }, { fetchFn: vi.fn().mockResolvedValue(jsonResponse(200, contractPage({ state: "stale", items: [] }))) });
    expect(stale.status).toBe("stale");
    expect(stale.data?.items).toEqual([]);
  });

  it("#199 omits the Authorization header without a token provider or with an empty token", async () => {
    const noProvider = vi.fn().mockResolvedValue(jsonResponse(200, contractPage()));
    const noProviderOutcome = await createPolicyScopeRead({ fetchImpl: noProvider })({ clusterId: "spoke-a" });
    expect(noProviderOutcome.status).toBe("ready");
    expect((noProvider.mock.calls[0][1] as RequestInit).headers).not.toHaveProperty("Authorization");
    const emptyToken = vi.fn().mockResolvedValue(jsonResponse(200, contractPage()));
    const emptyTokenOutcome = await createPolicyScopeRead({ getToken: () => "", fetchImpl: emptyToken })({ clusterId: "spoke-a" });
    expect(emptyTokenOutcome.status).toBe("ready");
    expect((emptyToken.mock.calls[0][1] as RequestInit).headers).not.toHaveProperty("Authorization");
  });

  it("#199 falls back to the host's global fetch when none is injected", async () => {
    const globalFetch = vi.fn().mockResolvedValue(jsonResponse(200, contractPage()));
    vi.stubGlobal("fetch", globalFetch);
    try {
      const outcome = await readPolicyScope({ clusterId: "spoke-a" });
      expect(outcome.status).toBe("ready");
      expect(globalFetch).toHaveBeenCalledOnce();
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

// #439 — UT-CONSOLE-439-SCOPE: the policy-scope family folds its shape-only
// RFC3339_PATTERN onto the canonical isValidRFC3339Timestamp. Control
// objectives: validated provenance timestamps (FedRAMP AU-2/AU-3), input
// validation at the adapter gate (SI-10, OWASP ASVS V5.1), and fail-closed
// withholding on every rejection class (AC-6). Probed 2026-12-23
// (Node 26/V8): the shape-only pattern ACCEPTED hour 24, minute/second 60,
// out-of-range offsets and impossible calendars; the canonical rejects them.
describe("UT-CONSOLE-439-SCOPE: envelope, freshness and historical-evaluation timestamps fold onto the canonical RFC3339 predicate", () => {
  const rejectedByFold = [
    "2026-12-14T24:00:00Z", // hour 24 — parse FINITE, rolled pre-fold
    "2026-12-14T24:00:00.5Z",
    "2026-12-14T10:60:00Z", // minute 60
    "2026-12-14T10:00:60Z", // second 60 (ordinary minute)
    "2026-12-14T10:00:61Z", // second 61
    "1990-12-31T23:59:60Z", // leap second
    "2026-12-14T10:00:00+25:00", // out-of-range offset
    "2026-12-14T10:00:00+99:99", // offset both-fields out of range
    "2026-12-14T10:00:00+24:00",
    "2026-12-14T10:00:00-24:00",
    "2026-12-14T10:00:00+00:60",
    "2026-02-30T00:00:00Z", // impossible calendar — parse FINITE, rolled pre-fold
    "2026-13-01T00:00:00Z",
    "2027-02-29T00:00:00Z", // non-leap Feb 29 — parse FINITE, rolled pre-fold
  ];

  it("envelope: rejects the shape-valid-but-unreal observedAt values (fail closed)", async () => {
    for (const observedAt of rejectedByFold) {
      const fetchFn = vi.fn().mockResolvedValue(jsonResponse(200, contractPage({ observedAt })));
      const outcome = await readPolicyScope({ clusterId: "spoke-a" }, { fetchFn });
      expect(outcome.status).toBe("unavailable");
      expect(outcome.data).toBeUndefined();
    }
  });

  it("freshness: rejects the same unreal values in freshness.as_of", async () => {
    for (const as_of of rejectedByFold) {
      const fetchFn = vi.fn().mockResolvedValue(jsonResponse(200, contractPage({ freshness: { state: "fresh", as_of } })));
      const outcome = await readPolicyScope({ clusterId: "spoke-a" }, { fetchFn });
      expect(outcome.status).toBe("unavailable");
      expect(outcome.data).toBeUndefined();
    }
  });

  it("historical evaluations: rejects the same unreal values in observedAt (AU-2/AU-3: not evidence)", async () => {
    for (const observedAt of rejectedByFold) {
      const fetchFn = vi.fn().mockResolvedValue(jsonResponse(200, contractPage({
        items: [policyScopeItem({ historicalEvaluations: [{ source: "AIAnalysis", observedAt, policyHash: "sha256:abc", matchedRules: ["rule.a"], decision: "manual-review" }] })],
      })));
      const outcome = await readPolicyScope({ clusterId: "spoke-a" }, { fetchFn });
      expect(outcome.status).toBe("unavailable");
      expect(outcome.data).toBeUndefined();
    }
  });

  it("keeps accepting the permissive-but-real forms at every seam (family disposition, rfc3339.ts header)", async () => {
    const accepted = ["2026-12-14T10:00:00Z", "2026-12-14T10:00:00-00:00", "0000-01-01T00:00:00Z", "2028-02-29T00:00:00Z", "2026-12-05 12:00:00Z", "2026-12-05t23:59:59z"];
    for (const value of accepted) {
      const fetchFn = vi.fn().mockResolvedValue(jsonResponse(200, contractPage({
        observedAt: value,
        freshness: { state: "fresh", as_of: value },
        items: [policyScopeItem({ historicalEvaluations: [{ source: "AIAnalysis", observedAt: value, policyHash: "sha256:abc", matchedRules: ["rule.a"], decision: "manual-review" }] })],
      })));
      const outcome = await readPolicyScope({ clusterId: "spoke-a" }, { fetchFn });
      expect(outcome.status).toBe("ready");
    }
  });

  it("still rejects the comma fraction at every seam (family-wide decision, rfc3339.ts header)", async () => {
    const good = "2026-12-02T12:00:00Z";
    const bad = "2026-12-14T10:00:00,123Z";
    const bodies = [
      contractPage({ observedAt: bad }),
      contractPage({ freshness: { state: "fresh", as_of: bad } }),
      contractPage({ items: [policyScopeItem({ historicalEvaluations: [{ source: "AIAnalysis", observedAt: bad }] })] }),
      contractPage({ observedAt: good, freshness: { state: "fresh", as_of: bad } }),
    ];
    for (const body of bodies) {
      const fetchFn = vi.fn().mockResolvedValue(jsonResponse(200, body));
      const outcome = await readPolicyScope({ clusterId: "spoke-a" }, { fetchFn });
      expect(outcome.status).toBe("unavailable");
    }
  });
});

describe("UT-CONSOLE-337-002: adapter fails closed on a resource id a route cannot address (#337 identity gate; AC-6 fail-closed, ASVS V5)", () => {
  it("fails a served item whose resource id is a dot segment closed as a whole-read unavailable, mirroring the executions row gate", async () => {
    // The scope item's inventory link composes the embedded resource id into
    // /resources/:resourceId; wireResource (re-validated per item) rejects
    // the id a route cannot address, and the list maps the null to the
    // whole-read unavailable state — never a silent row drop (AC-6).
    for (const id of [".", ".."]) {
      const fetchFn = vi.fn().mockResolvedValue(jsonResponse(200, contractPage({ items: [policyScopeItem({ resource: { ...wireResource, id } })] })));
      const outcome = await readPolicyScope({ clusterId: "spoke-a" }, { fetchFn });
      expect(outcome.status).toBe("unavailable");
      expect(outcome.message).toBe("Policy-scope read returned an invalid response.");
      expect(outcome.data).toBeUndefined();
    }
  });

  it("one malformed resource id withholds the whole page including its valid siblings (never a silent subset)", async () => {
    const fetchFn = vi.fn().mockResolvedValue(jsonResponse(200, contractPage({ items: [policyScopeItem(), policyScopeItem({ id: "scope-item-2", resource: { ...wireResource, id: ".." } })] })));
    const outcome = await readPolicyScope({ clusterId: "spoke-a" }, { fetchFn });
    expect(outcome.status).toBe("unavailable");
    expect(outcome.data).toBeUndefined();
  });

  it("keeps a dot-segment item id: it is a React key, never a route parameter", async () => {
    // Pinned decision (#337): only the embedded resource id composes a
    // route; the item's own id never reaches formatConsoleRoute, so a dot
    // item id renders honestly instead of failing the read closed.
    const fetchFn = vi.fn().mockResolvedValue(jsonResponse(200, contractPage({ items: [policyScopeItem({ id: ".." })] })));
    const outcome = await readPolicyScope({ clusterId: "spoke-a" }, { fetchFn });
    expect(outcome.status).toBe("ready");
    expect(outcome.data?.items[0]?.id).toBe("..");
  });
});

// #434: body-read timeout honesty in the #424 race — the #432 clusters-read
// fix applied to this adapter's null-body arm. Control objectives: FedRAMP
// AU-2/AU-3 honest-state surfacing, AC-12 session hygiene on late
// asynchronous work, OWASP ASVS V4/V5.1 fail-closed error handling. When a
// 200 body stalls past the deadline, the race's `.catch(() => null)` maps
// the deadline's rejection to the null body; the `!isRecord` arm must
// report the honest timeout, never "invalid response". Fake timers
// (setTimeout/clearTimeout/Date, keeping setImmediate real for the
// unhandledRejection flush) fire the deadline deterministically under any
// load — the #432 UT-CONSOLE-424-002 body-cell discipline.
describe("UT-CONSOLE-434-001: a body read crossing the deadline reports the honest timeout, never \"invalid response\"", () => {
  it("the deadline wins the body race and the message says timed out, with late-loser hygiene intact", async () => {
    const unhandled = vi.fn();
    process.on("unhandledRejection", unhandled);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    try {
      let rejectBody: (reason?: unknown) => void = () => {};
      const json = vi.fn(() => new Promise((_resolve, reject) => { rejectBody = reject; }));
      const response = { status: 200, ok: true, json } as unknown as Response;
      const fetchFn = vi.fn(() => Promise.resolve(response)) as unknown as FetchFn;
      const pending = readPolicyScope({ clusterId: "spoke-a" }, { fetchFn, timeoutMs: 100 });
      await vi.advanceTimersByTimeAsync(0);
      // The body stage RAN before the deadline (kills the vacuous pass;
      // fetch-to-json is pure microtasks).
      expect(json).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(100);
      const result = await pending;
      expect(result.status).toBe("unavailable");
      expect(result.message).toBe("Policy-scope read timed out.");
      expect(result.data).toBeUndefined();
      rejectBody(new Error("body stream finally errored"));
      await new Promise((r) => setImmediate(r));
      expect(unhandled).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
      process.off("unhandledRejection", unhandled);
    }
  });
});
