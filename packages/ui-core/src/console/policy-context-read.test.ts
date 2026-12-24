// Business-level tests for the #173 policy-context read adapter
// (kubernaut#2772/DD-AF-021 contract, GET /api/v1/console/policies/context).
//
// Control objectives: strict input validation of the server projection
// (OWASP ASVS 5.4 — a malformed or foreign envelope never renders), honest
// fail-closed state mapping for every error contract (AC-6 deny-by-default,
// 401/403 forbidden, 400/503 unavailable), least-privilege request shape
// (bare GET, no query parameters, same-origin, no-store — no tokens in the
// URL), and the frozen invariants: engines exactly two with one of each
// type, threshold only on AIAnalysis, SignalProcessing's explicit empty
// evaluations, capped Rego disclosure, bounded evaluation lists.

import { describe, expect, it, vi } from "vitest";
import { AuthenticationUnavailableError } from "../providers/auth";
import { createPolicyContextRead, POLICY_CONTEXT_PATH, readPolicyContext, type PolicyContextData } from "./policy-context-read";
import type { FetchFn } from "../providers/config";

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

const RFC3339 = "2026-12-05T12:00:00Z";
const REVISION = `sha256:${"a".repeat(64)}`;

function engine(type: "aiAnalysis" | "signalProcessing", overrides: Record<string, unknown> = {}): Record<string, unknown> {
  const base: Record<string, unknown> = {
    type,
    configMapName: "kubernaut-policies",
    configMapKey: type === "aiAnalysis" ? "approval.rego" : "policy.rego",
    revision: REVISION,
    revisionSource: "configMap-content",
    updatedAt: RFC3339,
    updatedAtSource: "managedFields",
    health: { status: "healthy", source: "status.approval", observedAt: RFC3339 },
    source: "package main\n",
    sourceTruncated: false,
    recentEvaluations: type === "aiAnalysis"
      ? [{ source: "AIAnalysis", observedAt: RFC3339, policyHash: REVISION, matchedRules: ["allow"], decision: "auto-execute", caseId: "rr-demo-01", caseLink: "/api/v1/console/audit/lifecycle?correlation_id=rr-demo-01" }]
      : [],
  };
  if (type === "aiAnalysis") base.threshold = { value: 0.8, source: "runtime-config", kind: "rego-approval" };
  return { ...base, ...overrides };
}

function page(engines: Record<string, unknown>[], overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    apiVersion: "console.kubernaut.ai/v1",
    kind: "PolicyContext",
    state: "success",
    source: "policy-configmaps",
    observedAt: RFC3339,
    freshness: { state: "fresh", as_of: RFC3339 },
    completeness: "complete",
    engines,
    ...overrides,
  };
}

function fetchReturning(responses: Response[]): FetchFn {
  let index = 0;
  return vi.fn(() => {
    const response = responses[index];
    index += 1;
    return Promise.resolve(response ?? jsonResponse(500, {}));
  }) as unknown as FetchFn;
}

describe("UT-CONSOLE-173-PC-READ: policy-context read adapter", () => {
  it("issues a bare parameterless GET to the frozen path with no-store and same-origin credentials", async () => {
    const fetchFn = fetchReturning([jsonResponse(200, page([engine("aiAnalysis"), engine("signalProcessing")]))]);
    const outcome = await readPolicyContext({ fetchFn });
    expect(outcome.status).toBe("ready");
    const [url, init] = (fetchFn as unknown as ReturnType<typeof vi.fn>).mock.calls[0] as [string, RequestInit];
    expect(url).toBe(POLICY_CONTEXT_PATH);
    expect(url).not.toContain("?");
    expect(init.method).toBe("GET");
    expect(init.cache).toBe("no-store");
    expect(init.credentials).toBe("same-origin");
  });

  it("parses a complete two-engine projection with provenance", async () => {
    const fetchFn = fetchReturning([jsonResponse(200, page([engine("aiAnalysis"), engine("signalProcessing")]))]);
    const outcome = await readPolicyContext({ fetchFn });
    expect(outcome.status).toBe("ready");
    const data = outcome.data as PolicyContextData;
    expect(data.engines).toHaveLength(2);
    const ai = data.engines.find((e) => e.type === "aiAnalysis");
    const sp = data.engines.find((e) => e.type === "signalProcessing");
    expect(ai?.threshold).toEqual({ value: 0.8, source: "runtime-config", kind: "rego-approval" });
    expect(ai?.recentEvaluations[0].caseId).toBe("rr-demo-01");
    expect(sp?.threshold).toBeUndefined();
    expect(sp?.recentEvaluations).toEqual([]);
    expect(data.freshness).toEqual({ state: "fresh", asOf: RFC3339 });
    expect(data.completeness).toBe("complete");
  });

  it("maps partial and stale projection states honestly", async () => {
    for (const state of ["partial", "stale"] as const) {
      const fetchFn = fetchReturning([jsonResponse(200, page([engine("aiAnalysis"), engine("signalProcessing")], { state }))]);
      const outcome = await readPolicyContext({ fetchFn });
      expect(outcome.status).toBe(state);
      expect(outcome.data).toBeDefined();
    }
  });

  it("withholds data for state-only unavailable, forbidden and not_found pages", async () => {
    for (const [state, expected] of [["unavailable", "unavailable"], ["forbidden", "forbidden"], ["not_found", "missing"]] as const) {
      const fetchFn = fetchReturning([jsonResponse(200, page([engine("aiAnalysis"), engine("signalProcessing")], { state }))]);
      const outcome = await readPolicyContext({ fetchFn });
      expect(outcome.status).toBe(expected);
      expect(outcome.data).toBeUndefined();
    }
  });

  it("keeps an empty state empty without inventing engines", async () => {
    const fetchFn = fetchReturning([jsonResponse(200, page([engine("aiAnalysis"), engine("signalProcessing")], { state: "empty" }))]);
    const outcome = await readPolicyContext({ fetchFn });
    expect(outcome.status).toBe("empty");
    expect(outcome.data).toBeUndefined();
  });

  it("maps HTTP 401 and 403 to forbidden with the envelope message when supplied", async () => {
    expect((await readPolicyContext({ fetchFn: fetchReturning([jsonResponse(401, { type: "about:blank", title: "Unauthorized", status: 401 })]) })).status).toBe("forbidden");
    const denied = await readPolicyContext({ fetchFn: fetchReturning([jsonResponse(403, { state: "forbidden", message: "capability denied" })]) });
    expect(denied.status).toBe("forbidden");
    expect(denied.message).toBe("capability denied");
    const deniedDefault = await readPolicyContext({ fetchFn: fetchReturning([jsonResponse(403, "not json")]) });
    expect(deniedDefault.status).toBe("forbidden");
    expect(deniedDefault.message).toBe("Access denied.");
  });

  it("maps HTTP 400, 503 and unexpected statuses to unavailable without retry", async () => {
    const fetchFn = fetchReturning([jsonResponse(400, { title: "bad" }), jsonResponse(503, { state: "unavailable", message: "source down" }), jsonResponse(500, {})]);
    const badRequest = await readPolicyContext({ fetchFn });
    expect(badRequest.status).toBe("unavailable");
    const serviceDown = await readPolicyContext({ fetchFn });
    expect(serviceDown.status).toBe("unavailable");
    expect(serviceDown.message).toBe("source down");
    const unexpected = await readPolicyContext({ fetchFn });
    expect(unexpected.status).toBe("unavailable");
    expect(unexpected.message).toBe("Policy-context read returned HTTP 500.");
    expect((fetchFn as unknown as ReturnType<typeof vi.fn>)).toHaveBeenCalledTimes(3);
  });

  it("fails closed on transport errors and timeouts", async () => {
    const failing: FetchFn = () => Promise.reject(new Error("network down"));
    expect((await readPolicyContext({ fetchFn: failing })).status).toBe("unavailable");
    const hanging: FetchFn = () => new Promise(() => { /* never resolves */ });
    const outcome = await readPolicyContext({ fetchFn: hanging, timeoutMs: 5 });
    expect(outcome.status).toBe("unavailable");
    expect(outcome.message).toBe("Policy-context read timed out.");
  });

  const invalidBodies: [string, unknown][] = [
    ["non-object body", "nope"],
    ["wrong apiVersion", page([engine("aiAnalysis"), engine("signalProcessing")], { apiVersion: "other/v1" })],
    ["wrong kind", page([engine("aiAnalysis"), engine("signalProcessing")], { kind: "PolicyScopeList" })],
    ["wrong source", page([engine("aiAnalysis"), engine("signalProcessing")], { source: "elsewhere" })],
    ["unknown state", page([engine("aiAnalysis"), engine("signalProcessing")], { state: "weird" })],
    ["malformed observedAt", page([engine("aiAnalysis"), engine("signalProcessing")], { observedAt: "yesterday" })],
    ["missing freshness", page([engine("aiAnalysis"), engine("signalProcessing")], { freshness: undefined })],
    ["bad freshness state", page([engine("aiAnalysis"), engine("signalProcessing")], { freshness: { state: "meh", as_of: RFC3339 } })],
    ["bad completeness", page([engine("aiAnalysis"), engine("signalProcessing")], { completeness: "total" })],
    ["one engine", page([engine("aiAnalysis")])],
    ["three engines", page([engine("aiAnalysis"), engine("signalProcessing"), engine("aiAnalysis", { configMapName: "x" })])],
    ["duplicate engine types", page([engine("aiAnalysis"), engine("aiAnalysis", { configMapName: "x" })])],
    ["threshold on signalProcessing", page([engine("aiAnalysis"), engine("signalProcessing", { threshold: { value: 0.5, source: "runtime-config", kind: "rego-approval" } })])],
    ["threshold out of range", page([engine("aiAnalysis", { threshold: { value: 1.5, source: "runtime-config", kind: "rego-approval" } }), engine("signalProcessing")])],
    ["threshold wrong source", page([engine("aiAnalysis", { threshold: { value: 0.5, source: "env", kind: "rego-approval" } }), engine("signalProcessing")])],
    ["bare-hex revision", page([engine("aiAnalysis", { revision: "a".repeat(64) }), engine("signalProcessing")])],
    ["wrong revisionSource", page([engine("aiAnalysis", { revisionSource: "git" }), engine("signalProcessing")])],
    ["lone updatedAt", page([engine("aiAnalysis", { updatedAtSource: undefined }), engine("signalProcessing")])],
    ["bad updatedAtSource", page([engine("aiAnalysis", { updatedAtSource: "git" }), engine("signalProcessing")])],
    ["bad health status", page([engine("aiAnalysis", { health: { status: "broken", source: "x" } }), engine("signalProcessing")])],
    ["missing health observedAt validity", page([engine("aiAnalysis", { health: { status: "unknown", source: "not-recorded", observedAt: "nope" } }), engine("signalProcessing")])],
    ["oversized health source", page([engine("aiAnalysis", { health: { status: "healthy", source: "x".repeat(129) } }), engine("signalProcessing")])],
    ["oversized rego source", page([engine("aiAnalysis", { source: "x".repeat(64 * 1024 + 1) }), engine("signalProcessing")])],
    ["non-boolean sourceTruncated", page([engine("aiAnalysis", { sourceTruncated: "yes" }), engine("signalProcessing")])],
    ["signalProcessing with evaluations", page([engine("aiAnalysis"), engine("signalProcessing", { recentEvaluations: [{ source: "SignalProcessing", observedAt: RFC3339 }] })])],
    ["too many evaluations", page([engine("aiAnalysis", { recentEvaluations: Array.from({ length: 21 }, () => ({ source: "AIAnalysis", observedAt: RFC3339 })) }), engine("signalProcessing")])],
    ["evaluation wrong source", page([engine("aiAnalysis", { recentEvaluations: [{ source: "Other", observedAt: RFC3339 }] }), engine("signalProcessing")])],
    ["evaluation malformed observedAt", page([engine("aiAnalysis", { recentEvaluations: [{ source: "AIAnalysis", observedAt: "now" }] }), engine("signalProcessing")])],
    ["evaluation oversize caseId", page([engine("aiAnalysis", { recentEvaluations: [{ source: "AIAnalysis", observedAt: RFC3339, caseId: "x".repeat(254) }] }), engine("signalProcessing")])],
    ["evaluation non-string caseLink", page([engine("aiAnalysis", { recentEvaluations: [{ source: "AIAnalysis", observedAt: RFC3339, caseLink: 7 }] }), engine("signalProcessing")])],
    ["evaluation too many matched rules", page([engine("aiAnalysis", { recentEvaluations: [{ source: "AIAnalysis", observedAt: RFC3339, matchedRules: Array.from({ length: 17 }, () => "r") }] }), engine("signalProcessing")])],
    ["evaluation oversize matched rule", page([engine("aiAnalysis", { recentEvaluations: [{ source: "AIAnalysis", observedAt: RFC3339, matchedRules: ["x".repeat(129)] }] }), engine("signalProcessing")])],
  ];

  it.each(invalidBodies)("fails closed as unavailable on %s", async (_name, body) => {
    const outcome = await readPolicyContext({ fetchFn: fetchReturning([jsonResponse(200, body)]) });
    expect(outcome.status).toBe("unavailable");
    expect(outcome.data).toBeUndefined();
  });

  it("fails closed on a non-JSON 200 body", async () => {
    const fetchFn: FetchFn = () => Promise.resolve(new Response("not json", { status: 200 }));
    expect((await readPolicyContext({ fetchFn })).status).toBe("unavailable");
  });
});

describe("UT-CONSOLE-173-PC-FACTORY: policy-context host factory", () => {
  // A Response body can be consumed only once, so every test fresh Response
  // must come from a factory; a shared instance makes the suite order-dependent.
  const success = () => jsonResponse(200, page([engine("aiAnalysis"), engine("signalProcessing")]));

  it("attaches the bearer token from the host seam and preserves the parameterless path", async () => {
    const fetchFn = fetchReturning([success()]);
    const read = createPolicyContextRead({ getToken: () => "token-1", fetchImpl: fetchFn });
    const outcome = await read();
    expect(outcome.status).toBe("ready");
    const [url, init] = (fetchFn as unknown as ReturnType<typeof vi.fn>).mock.calls[0] as [string, RequestInit];
    expect(url).toBe(POLICY_CONTEXT_PATH);
    expect((init.headers as Record<string, string>).Authorization).toBe("Bearer token-1");
  });

  it("omits the Authorization header for an empty token", async () => {
    const fetchFn = fetchReturning([success()]);
    const read = createPolicyContextRead({ getToken: () => "", fetchImpl: fetchFn });
    await read();
    const [, init] = (fetchFn as unknown as ReturnType<typeof vi.fn>).mock.calls[0] as [string, RequestInit];
    expect((init.headers as Record<string, string>).Authorization).toBeUndefined();
  });

  it("maps a rejected token acquisition to forbidden, not unavailable", async () => {
    const read = createPolicyContextRead({ getToken: () => Promise.reject(new Error("auth required")), fetchImpl: fetchReturning([success()]) });
    const outcome = await read();
    expect(outcome.status).toBe("forbidden");
  });

  it("maps an authentication dependency failure to unavailable, not forbidden", async () => {
    const read = createPolicyContextRead({ getToken: () => Promise.reject(new AuthenticationUnavailableError("down")), fetchImpl: fetchReturning([success()]) });
    const outcome = await read();
    expect(outcome.status).toBe("unavailable");
    expect(outcome.message).toBe("Authentication is temporarily unavailable for the policy-context read.");
  });

  it("maps a hanging token acquisition to unavailable within the budget", async () => {
    const read = createPolicyContextRead({ getToken: () => new Promise<string>(() => { /* never */ }), fetchImpl: fetchReturning([success()]), timeoutMs: 5 });
    const outcome = await read();
    expect(outcome.status).toBe("unavailable");
    expect(outcome.message).toBe("Policy-context read timed out.");
  });

  it("prefixes the configured baseUrl", async () => {
    const fetchFn = fetchReturning([success()]);
    const read = createPolicyContextRead({ fetchImpl: fetchFn, baseUrl: "https://af.example" });
    await read();
    const [url] = (fetchFn as unknown as ReturnType<typeof vi.fn>).mock.calls[0] as [string, RequestInit];
    expect(url).toBe(`https://af.example${POLICY_CONTEXT_PATH}`);
  });
});

describe("UT-CONSOLE-234-HARDEN: policy-context adapter hardening (PR #246 over #243)", () => {
  const successPage = () => page([engine("aiAnalysis"), engine("signalProcessing")]);

  it("rejects impossible calendar dates and clock values in every timestamp field", async () => {
    // The whole-string pathological case plus one targeted violation per
    // field: the syntax pattern alone accepts all of these.
    const impossible = "2026-02-30T25:70:80+99:99";
    const cases: Array<Record<string, unknown>> = [
      { observedAt: impossible },
      { freshness: { state: "fresh", as_of: "2027-02-29T00:00:00Z" } }, // non-leap Feb 29
      { engines: [engine("aiAnalysis", { updatedAt: "2026-04-31T00:00:00Z" }), engine("signalProcessing")] },
      { engines: [engine("aiAnalysis", { health: { status: "healthy", source: "s", observedAt: "2026-01-01T24:00:00Z" } }), engine("signalProcessing")] },
      { engines: [engine("aiAnalysis", { updatedAt: "2026-01-01T00:60:00Z" }), engine("signalProcessing")] },
      { engines: [engine("aiAnalysis", { updatedAt: "2026-01-01T00:00:61Z" }), engine("signalProcessing")] },
      { engines: [engine("aiAnalysis", { updatedAt: "2026-01-01T00:00:00+24:00" }), engine("signalProcessing")] },
      { engines: [engine("aiAnalysis", { updatedAt: "2026-01-01T00:00:00+00:60" }), engine("signalProcessing")] },
      { engines: [engine("aiAnalysis", { recentEvaluations: [{ source: "AIAnalysis", observedAt: "2026-13-01T00:00:00Z" }] }), engine("signalProcessing")] },
    ];
    for (const overrides of cases) {
      const fetchFn = fetchReturning([jsonResponse(200, { ...successPage(), ...overrides })]);
      const outcome = await readPolicyContext({ fetchFn });
      expect(outcome.status).toBe("unavailable");
      expect(outcome.data).toBeUndefined();
    }
  });

  it("accepts the lenient-but-real timestamp forms: leap-year Feb 29, lowercase and space separator", async () => {
    // #439: this cell previously pinned the LEAP SECOND (:60) as accepted —
    // the #234 lenience the fold removes. The canonical isValidRFC3339Timestamp
    // rejects second > 59 (unrepresentable via Date.parse — rfc3339.ts header);
    // the leap-second rejection now lives in UT-CONSOLE-439-PC below. The
    // leap-year Feb 29, lowercase t/z and space-separator acceptances stay.
    const fetchFn = fetchReturning([jsonResponse(200, page([engine("aiAnalysis", { updatedAt: "2028-02-29t23:59:59z" }), engine("signalProcessing")], { observedAt: "2026-12-05 12:00:00Z" }))]);
    const outcome = await readPolicyContext({ fetchFn });
    expect(outcome.status).toBe("ready");
  });

  it("believes a server-declared state-only 200 body instead of degrading it to an invalid response", async () => {
    // A state-only body without observedAt/freshness/completeness/engines:
    // identity consts and the state enum still gate the dispatch.
    const stateOnly = (state: string) => ({ apiVersion: "console.kubernaut.ai/v1", kind: "PolicyContext", source: "policy-configmaps", state });
    for (const [state, expected] of [["forbidden", "forbidden"], ["unavailable", "unavailable"], ["not_found", "missing"]] as const) {
      const fetchFn = fetchReturning([jsonResponse(200, stateOnly(state))]);
      const outcome = await readPolicyContext({ fetchFn });
      expect(outcome.status).toBe(expected);
      expect(outcome.data).toBeUndefined();
    }
    // A foreign envelope never reaches the dispatch.
    const foreign = fetchReturning([jsonResponse(200, { ...stateOnly("forbidden"), source: "somewhere-else" })]);
    expect((await readPolicyContext({ fetchFn: foreign })).status).toBe("unavailable");
    // `empty` keeps the full-envelope path: the frozen single-200 schema
    // requires engines[2], so an empty page without the envelope is not
    // this contract.
    const emptyNoEnvelope = fetchReturning([jsonResponse(200, stateOnly("empty"))]);
    expect((await readPolicyContext({ fetchFn: emptyNoEnvelope })).status).toBe("unavailable");
    const emptyFull = fetchReturning([jsonResponse(200, { ...successPage(), state: "empty" })]);
    expect((await readPolicyContext({ fetchFn: emptyFull })).status).toBe("empty");
  });

  it("rejects a caseLink that is not a uri-reference (spaces or control characters)", async () => {
    for (const caseLink of ["has space", "con\ttrol", "nl\nchar"]) {
      const fetchFn = fetchReturning([jsonResponse(200, page([engine("aiAnalysis", { recentEvaluations: [{ source: "AIAnalysis", observedAt: RFC3339, caseLink }] }), engine("signalProcessing")]))]);
      const outcome = await readPolicyContext({ fetchFn });
      expect(outcome.status).toBe("unavailable");
      expect(outcome.data).toBeUndefined();
    }
  });

  it("reports the honest timeout when the deadline fires during the 200-body read", async () => {
    // A response whose JSON body never arrives: the deadline wins the race
    // and the outcome must say so rather than "invalid response".
    const hangingBody = { status: 200, json: () => new Promise<unknown>(() => { /* never */ }) } as unknown as Response;
    const fetchFn = vi.fn(() => Promise.resolve(hangingBody)) as unknown as FetchFn;
    const outcome = await readPolicyContext({ fetchFn, timeoutMs: 5 });
    expect(outcome.status).toBe("unavailable");
    expect(outcome.message).toBe("Policy-context read timed out.");
  });
});

// #439 — UT-CONSOLE-439-PC: the policy-context family folds its private
// isValidTimestamp (the #234 hardening: shape + calendar + clock + offset,
// second==60 KEPT as leap-second lenience, no finite-parse half) onto the
// canonical isValidRFC3339Timestamp. Control objectives: validated provenance
// timestamps (FedRAMP AU-2/AU-3), input validation at the adapter gate
// (SI-10, OWASP ASVS V5.1), and fail-closed withholding on every rejection
// class (AC-6). The fold's ONE acceptance flip is the leap-second
// lenience: the canonical rejects second > 59 — unrepresentable via Date.parse
// (rfc3339.ts header disposition). Every other #234-hardened class is parity.
describe("UT-CONSOLE-439-PC: the leap-second lenience folds onto the canonical RFC3339 predicate", () => {
  it("rejects second-60 values at every timestamp seam (the #234 lenience flips; AU-2/AU-3)", async () => {
    // The leap second at the canonical minute, the ordinary-minute :60, and
    // each at a second seam — all accepted pre-fold (second > 60 check).
    const bodies = [
      page([engine("aiAnalysis"), engine("signalProcessing")], { observedAt: "1990-12-31T23:59:60Z" }),
      page([engine("aiAnalysis"), engine("signalProcessing")], { observedAt: "2026-12-14T10:00:60Z" }),
      page([engine("aiAnalysis", { updatedAt: "2028-02-29t23:59:60z" }), engine("signalProcessing")]),
      page([engine("aiAnalysis", { health: { status: "healthy", source: "s", observedAt: "2026-12-14T10:00:60Z" } }), engine("signalProcessing")]),
      page([engine("aiAnalysis"), engine("signalProcessing")], { freshness: { state: "fresh", as_of: "1990-12-31T23:59:60Z" } }),
      page([engine("aiAnalysis", { recentEvaluations: [{ source: "AIAnalysis", observedAt: "2026-12-14T10:00:60Z" }] }), engine("signalProcessing")]),
    ];
    for (const body of bodies) {
      const fetchFn = fetchReturning([jsonResponse(200, body)]);
      const outcome = await readPolicyContext({ fetchFn });
      expect(outcome.status).toBe("unavailable");
      expect(outcome.data).toBeUndefined();
    }
  });

  it("parity: the #234-hardened classes stay rejected after the fold (hour 24, offset boundaries, impossible calendars)", async () => {
    // The fold must add no regression on the #234 hardening: these were
    // rejected by isValidTimestamp and are rejected identically by the
    // canonical predicate (pinned by UT-CONSOLE-234-HARDEN above; re-pinned
    // here at the fold's own seams).
    const hardened = [
      "2026-01-01T24:00:00Z", // hour 24
      "2026-01-01T00:60:00Z", // minute 60
      "2026-01-01T00:00:61Z", // second 61
      "2026-01-01T00:00:00+24:00", // offset boundary
      "2026-01-01T00:00:00+00:60",
      "2026-01-01T00:00:00+25:00",
      "2026-02-30T00:00:00Z", // impossible calendar
      "2027-02-29T00:00:00Z", // non-leap Feb 29
    ];
    for (const observedAt of hardened) {
      const fetchFn = fetchReturning([jsonResponse(200, page([engine("aiAnalysis"), engine("signalProcessing")], { observedAt }))]);
      const outcome = await readPolicyContext({ fetchFn });
      expect(outcome.status).toBe("unavailable");
      expect(outcome.data).toBeUndefined();
    }
  });

  it("parity: the documented leniences the fold must preserve (year 0000, -00:00, permissive forms)", async () => {
    // #234's docstring (deleted in #439 along with its private validator)
    // accepted ISO 1 BCE and the unknown-local-offset; the canonical accepts
    // both (probed: parse FINITE; engine footnote in the #439 plan §2.2).
    const accepted = ["0000-01-01T00:00:00Z", "2026-12-05T12:00:00-00:00", "2028-02-29T00:00:00Z", "2026-12-05 12:00:00Z", "2026-12-05t23:59:59z"];
    for (const observedAt of accepted) {
      const fetchFn = fetchReturning([jsonResponse(200, page([engine("aiAnalysis"), engine("signalProcessing")], { observedAt }))]);
      const outcome = await readPolicyContext({ fetchFn });
      expect(outcome.status).toBe("ready");
    }
  });

  it("parity: the comma fraction stays rejected (family-wide decision, rfc3339.ts header)", async () => {
    const fetchFn = fetchReturning([jsonResponse(200, page([engine("aiAnalysis"), engine("signalProcessing")], { observedAt: "2026-12-14T10:00:00,123Z" }))]);
    const outcome = await readPolicyContext({ fetchFn });
    expect(outcome.status).toBe("unavailable");
  });
});
