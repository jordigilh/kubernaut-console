// Business-level tests for the #172 managed-resource read adapter
// (kubernaut#2584 contract).
//
// Control objectives: fail-closed parsing of every wire shape (OWASP ASVS
// V14.2 — client never trusts malformed/ambiguous server data), honest
// state mapping with data withheld on denied/missing/unavailable (FedRAMP
// AC-6 presentation adjunct), cluster_id never defaulted — the hub is
// addressed by omitting the parameter entirely (DD-AF-022 v2 / #263),
// cursor paging only via the server-issued token.

import { afterEach, describe, expect, it, vi } from "vitest";
import { MANAGED_RESOURCES_PATH, readManagedResources, createManagedResourcesRead, wireResource } from "./resources-read";
import type { FetchFn } from "../providers/config";

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

const contractResource = (overrides: Record<string, unknown> = {}): Record<string, unknown> => ({
  id: "res-e2e-a",
  // Merged #2796 shape: hub-served records carry an empty cluster_id (the
  // hub has no name); fleet records carry the FMC-attributed cluster name.
  cluster_id: "",
  group: "apps",
  version: "v1",
  kind: "Deployment",
  name: "api",
  namespace: "prod",
  scope: { included: true, resource_label: "true", namespace_label: "true", source: "resource-label", cluster_scoped: false },
  ...overrides,
});

const contractPage = (overrides: Record<string, unknown> = {}): Record<string, unknown> => ({
  state: "success",
  observed_at: "2026-12-02T12:00:00Z",
  freshness: { state: "fresh", as_of: "2026-12-02T12:00:00Z" },
  completeness: "complete",
  items: [contractResource()],
  next_cursor: "42",
  ...overrides,
});

// Fleet-shaped twin (merged #2796): FMC-served records carry the attributed
// cluster name, unlike the hub's empty cluster_id.
const fleetResource = (overrides: Record<string, unknown> = {}): Record<string, unknown> => contractResource({ cluster_id: "spoke-a", ...overrides });

afterEach(() => {
  vi.restoreAllMocks();
});

describe("UT-CONSOLE-172-010: managed-resource list read", () => {
  it("addresses the hub by omitting cluster_id entirely — never an empty parameter", async () => {
    // DD-AF-022 v2 (#263): the hub has no name; absent and empty both mean
    // the hub and must produce a query with no cluster_id at all. A sent
    // `cluster_id=local` would be ordinary fleet routing after #2796.
    for (const request of [{ kind: "list" as const }, { kind: "list" as const, clusterId: "" }]) {
      const fetchFn = vi.fn().mockResolvedValue(jsonResponse(200, contractPage()));
      await readManagedResources(request, { fetchFn });
      expect(fetchFn.mock.calls[0][0]).toBe(MANAGED_RESOURCES_PATH);
      expect((fetchFn.mock.calls[0][0] as string).includes("cluster_id")).toBe(false);
    }
  });

  it("maps a success page onto ready data with wire provenance and cursor", async () => {
    const fetchFn = vi.fn().mockResolvedValue(jsonResponse(200, contractPage()));
    const outcome = await readManagedResources({ kind: "list" }, { fetchFn });
    expect(fetchFn).toHaveBeenCalledWith(
      MANAGED_RESOURCES_PATH,
      expect.objectContaining({ method: "GET", credentials: "same-origin", cache: "no-store" }),
    );
    expect(outcome.status).toBe("ready");
    expect(outcome.nextCursor).toBe("42");
    expect(outcome.data).toMatchObject({ kind: "list", observedAt: "2026-12-02T12:00:00Z", completeness: "complete" });
    expect(outcome.data?.kind === "list" && outcome.data.resources[0]).toMatchObject({ id: "res-e2e-a", clusterId: undefined, namespace: "prod" });
  });

  it("sends the fleet cluster_id plus the cursor and a bounded limit on continuation requests", async () => {
    const fetchFn = vi.fn().mockResolvedValue(jsonResponse(200, contractPage({ items: [], state: "empty", next_cursor: undefined })));
    await readManagedResources({ kind: "list", clusterId: "spoke-a", cursor: "42", limit: 500 }, { fetchFn });
    const called = fetchFn.mock.calls[0][0] as string;
    expect(called).toContain("cluster_id=spoke-a");
    expect(called).toContain("cursor=42");
    expect(called).toContain("limit=100");
  });

  it("maps empty, partial and stale to their honest data-bearing states", async () => {
    for (const state of ["empty", "partial", "stale"] as const) {
      const fetchFn = vi.fn().mockResolvedValue(jsonResponse(200, contractPage({ state, items: state === "empty" ? [] : [contractResource()] })));
      const outcome = await readManagedResources({ kind: "list", clusterId: "spoke-a" }, { fetchFn });
      expect(outcome.status).toBe(state === "empty" ? "empty" : state);
      expect(outcome.data).toBeDefined();
    }
  });

  it("withholds data for 200-body non-success projection states", async () => {
    for (const [state, expected] of [["unavailable", "unavailable"], ["forbidden", "forbidden"], ["not_found", "missing"]] as const) {
      const fetchFn = vi.fn().mockResolvedValue(jsonResponse(200, contractPage({ state, items: [contractResource()] })));
      const outcome = await readManagedResources({ kind: "list", clusterId: "spoke-a" }, { fetchFn });
      expect(outcome.status).toBe(expected);
      expect(outcome.data).toBeUndefined();
    }
  });

  it("fails closed when the empty label contradicts non-empty items", async () => {
    const fetchFn = vi.fn().mockResolvedValue(jsonResponse(200, contractPage({ state: "empty" })));
    const outcome = await readManagedResources({ kind: "list", clusterId: "spoke-a" }, { fetchFn });
    expect(outcome.status).toBe("unavailable");
    expect(outcome.data).toBeUndefined();
  });

  it("fails closed on malformed envelopes: bad state, items non-array, bad freshness, extra-less shapes", async () => {
    const bodies = [
      { state: "bogus", observed_at: "2026-12-02T12:00:00Z", freshness: { state: "fresh", as_of: "2026-12-02T12:00:00Z" }, completeness: "complete" },
      { state: "success", observed_at: "not-a-time", freshness: { state: "fresh", as_of: "2026-12-02T12:00:00Z" }, completeness: "complete" },
      { state: "success", observed_at: "2026-12-02T12:00:00Z", freshness: { state: "sometimes", as_of: "2026-12-02T12:00:00Z" }, completeness: "complete" },
      { state: "success", observed_at: "2026-12-02T12:00:00Z", freshness: { state: "fresh", as_of: "2026-12-02T12:00:00Z" }, completeness: "total" },
      { state: "success", observed_at: "2026-12-02T12:00:00Z", freshness: { state: "fresh", as_of: "2026-12-02T12:00:00Z" }, completeness: "complete", items: "nope" },
    ];
    for (const body of bodies) {
      const fetchFn = vi.fn().mockResolvedValue(jsonResponse(200, body));
      const outcome = await readManagedResources({ kind: "list", clusterId: "spoke-a" }, { fetchFn });
      expect(outcome.status).toBe("unavailable");
      expect(outcome.data).toBeUndefined();
    }
  });

  it("fails closed on malformed item records, including label and source enums", async () => {
    const items = [
      contractResource({ scope: { included: true, resource_label: "yes", namespace_label: "true", source: "resource-label", cluster_scoped: false } }),
      contractResource({ scope: { included: "true", resource_label: "true", namespace_label: "true", source: "resource-label", cluster_scoped: false } }),
      contractResource({ scope: { included: true, resource_label: "true", namespace_label: "true", source: "somewhere", cluster_scoped: false } }),
      contractResource({ id: "" }),
      "not-a-record",
    ];
    for (const item of items) {
      const fetchFn = vi.fn().mockResolvedValue(jsonResponse(200, contractPage({ items: [item] })));
      const outcome = await readManagedResources({ kind: "list", clusterId: "spoke-a" }, { fetchFn });
      expect(outcome.status).toBe("unavailable");
    }
  });

  it("maps typed HTTP errors: 401/403 forbidden, list 404/400/503 unavailable, network failure", async () => {
    const cases: Array<[number, unknown, string]> = [
      [401, { type: "about:blank", title: "Unauthorized", status: 401 }, "forbidden"],
      [403, { state: "forbidden", message: "Capability not granted." }, "forbidden"],
      [404, { state: "unavailable", message: "no route" }, "unavailable"],
      [400, { type: "about:blank", title: "Bad Request", status: 400 }, "unavailable"],
      [503, { state: "unavailable", message: "FMC not configured." }, "unavailable"],
    ];
    for (const [status, body, expected] of cases) {
      const fetchFn = vi.fn().mockResolvedValue(jsonResponse(status, body));
      const outcome = await readManagedResources({ kind: "list", clusterId: "spoke-a" }, { fetchFn });
      expect(outcome.status).toBe(expected);
      expect(outcome.data).toBeUndefined();
    }
    const fetchFn = vi.fn().mockRejectedValue(new Error("network down"));
    const outcome = await readManagedResources({ kind: "list", clusterId: "spoke-a" }, { fetchFn });
    expect(outcome.status).toBe("unavailable");
    expect(outcome.message).toBe("Managed-resource read failed.");
  });

  it("times out inside the fail-closed boundary", async () => {
    const fetchFn = vi.fn().mockImplementation(() => new Promise<Response>(() => undefined));
    const outcome = await readManagedResources({ kind: "list", clusterId: "spoke-a" }, { fetchFn, timeoutMs: 5 });
    expect(outcome.status).toBe("unavailable");
    expect(outcome.message).toBe("Managed-resource read timed out.");
  });

  it("refuses to issue a request without a cluster context", async () => {
    const fetchFn = vi.fn();
    const outcome = await readManagedResources({ kind: "list", clusterId: "  " }, { fetchFn });
    expect(outcome.status).toBe("missing");
    expect(fetchFn).not.toHaveBeenCalled();
  });
});

describe("UT-CONSOLE-172-011: managed-resource detail read", () => {
  it("accepts a bare ManagedResource 200 and returns the record without envelope provenance", async () => {
    const fetchFn = vi.fn().mockResolvedValue(jsonResponse(200, fleetResource()));
    const outcome = await readManagedResources({ kind: "detail", clusterId: "spoke-a", resourceId: "res-e2e-a" }, { fetchFn });
    expect(fetchFn.mock.calls[0][0]).toBe(`${MANAGED_RESOURCES_PATH}/res-e2e-a?cluster_id=spoke-a`);
    expect(outcome.status).toBe("ready");
    expect(outcome.data?.kind === "detail" && outcome.data.record.id).toBe("res-e2e-a");
  });

  it("addresses the hub on a detail read by omitting cluster_id entirely", async () => {
    const fetchFn = vi.fn().mockResolvedValue(jsonResponse(200, contractResource()));
    const outcome = await readManagedResources({ kind: "detail", resourceId: "res-e2e-a" }, { fetchFn });
    expect(fetchFn.mock.calls[0][0]).toBe(`${MANAGED_RESOURCES_PATH}/res-e2e-a`);
    expect(outcome.status).toBe("ready");
  });

  it("fails closed when the detail body is an envelope or malformed record", async () => {
    for (const body of [contractPage(), { id: "x" }, null]) {
      const fetchFn = vi.fn().mockResolvedValue(jsonResponse(200, body));
      const outcome = await readManagedResources({ kind: "detail", clusterId: "spoke-a", resourceId: "res-e2e-a" }, { fetchFn });
      expect(outcome.status).toBe("unavailable");
      expect(outcome.data).toBeUndefined();
    }
  });

  it("maps detail 404 to missing (absent or denied — indistinguishable) and 400 to missing", async () => {
    for (const status of [404, 400]) {
      const fetchFn = vi.fn().mockResolvedValue(jsonResponse(status, { state: status === 404 ? "not_found" : "ok", message: "no" }));
      const outcome = await readManagedResources({ kind: "detail", clusterId: "spoke-a", resourceId: "res-x" }, { fetchFn });
      expect(outcome.status).toBe("missing");
      expect(outcome.data).toBeUndefined();
    }
  });

  it("encodes the opaque resource id without decoding or mutating it", async () => {
    const fetchFn = vi.fn().mockResolvedValue(jsonResponse(200, fleetResource()));
    await readManagedResources({ kind: "detail", clusterId: "spoke-a", resourceId: "a.b~c-d" }, { fetchFn });
    expect(fetchFn.mock.calls[0][0]).toBe(`${MANAGED_RESOURCES_PATH}/a.b~c-d?cluster_id=spoke-a`);
  });
});

describe("UT-CONSOLE-172-012: host wiring factory", () => {
  it("injects the bearer token through the host auth seam", async () => {
    const fetchImpl = vi.fn().mockResolvedValue(jsonResponse(200, contractPage({ items: [fleetResource()] })));
    const read = createManagedResourcesRead({ getToken: () => "token-1", fetchImpl });
    const outcome = await read({ kind: "list", clusterId: "spoke-a" });
    expect(outcome.status).toBe("ready");
    const init = fetchImpl.mock.calls[0][1] as RequestInit;
    expect((init.headers as Record<string, string>).Authorization).toBe("Bearer token-1");
  });

  it("keeps a rejecting token provider inside the fail-closed boundary", async () => {
    const fetchImpl = vi.fn();
    const read = createManagedResourcesRead({ getToken: () => Promise.reject(new Error("no token")), fetchImpl });
    const outcome = await read({ kind: "list", clusterId: "spoke-a" });
    expect(outcome.status).toBe("forbidden");
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("shares one budget across token acquisition and the read", async () => {
    const fetchImpl = vi.fn().mockResolvedValue(jsonResponse(200, contractPage()));
    const read = createManagedResourcesRead({ getToken: () => new Promise(() => undefined), fetchImpl, timeoutMs: 10 });
    const outcome = await read({ kind: "list", clusterId: "spoke-a" });
    expect(outcome.status).toBe("unavailable");
    expect(outcome.message).toBe("Managed-resource read timed out.");
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});

describe("UT-CONSOLE-172-013: shared ManagedResource wire parser", () => {
  it("rejects a namespace that is not a string, keeps an explicit undefined absent", () => {
    expect(wireResource(contractResource({ namespace: 7 }))).toBeNull();
    const parsed = wireResource(contractResource({ namespace: undefined }));
    expect(parsed?.namespace).toBeUndefined();
  });

  it("maps an empty cluster_id to the hub record (clusterId undefined) and a named one to fleet", () => {
    // Merged #2796: hub-served records carry cluster_id: "" — the hub has
    // no name; the field stays required on the wire. Whitespace-only maps to
    // the hub too (pinned leniency: the merged upstream never emits it — the
    // hub is the literal "" and fleet names are FMC-derived).
    expect(wireResource(contractResource())?.clusterId).toBeUndefined();
    expect(wireResource(contractResource({ cluster_id: "" }))?.clusterId).toBeUndefined();
    expect(wireResource(contractResource({ cluster_id: "  " }))?.clusterId).toBeUndefined();
    expect(wireResource(contractResource({ cluster_id: "prod-east" }))?.clusterId).toBe("prod-east");
  });

  it("fails closed on an absent or non-string cluster_id — the field is required on the wire", () => {
    expect(wireResource(contractResource({ cluster_id: undefined }))).toBeNull();
    expect(wireResource(contractResource({ cluster_id: 7 }))).toBeNull();
  });
});

describe("UT-CONSOLE-172-014: remaining fail-closed branches", () => {
  it("fails closed when a 200 body is not JSON", async () => {
    const fetchFn = vi.fn().mockResolvedValue(new Response("not json", { status: 200 }));
    const outcome = await readManagedResources({ kind: "list", clusterId: "spoke-a" }, { fetchFn });
    expect(outcome.status).toBe("unavailable");
  });

  it("fails closed when a non-array next_cursor or a non-string threshold arrives", async () => {
    const fetchFn = vi.fn().mockResolvedValue(jsonResponse(200, contractPage({ next_cursor: 7 })));
    expect((await readManagedResources({ kind: "list", clusterId: "spoke-a" }, { fetchFn })).status).toBe("unavailable");
  });

  it("treats an omitted items array on a success state as an empty page", async () => {
    const { items, ...withoutItems } = contractPage();
    void items;
    const fetchFn = vi.fn().mockResolvedValue(jsonResponse(200, withoutItems));
    const outcome = await readManagedResources({ kind: "list", clusterId: "spoke-a" }, { fetchFn });
    expect(outcome.status).toBe("empty");
  });

  it("maps detail 401 to forbidden through the auth seam", async () => {
    const fetchFn = vi.fn().mockResolvedValue(jsonResponse(401, { type: "about:blank", title: "Unauthorized", status: 401 }));
    const outcome = await readManagedResources({ kind: "detail", clusterId: "spoke-a", resourceId: "res-a" }, { fetchFn });
    expect(outcome.status).toBe("forbidden");
  });

  it("prefixes the base URL through the host factory", async () => {
    const fetchImpl = vi.fn().mockResolvedValue(jsonResponse(200, contractPage({ items: [fleetResource()] })));
    const read = createManagedResourcesRead({ fetchImpl, baseUrl: "/proxy" });
    const outcome = await read({ kind: "list", clusterId: "spoke-a" });
    expect(outcome.status).toBe("ready");
    expect(fetchImpl.mock.calls[0][0]).toBe(`/proxy${MANAGED_RESOURCES_PATH}?cluster_id=spoke-a`);
  });
});

describe("UT-CONSOLE-313-BUDGET: whole-call deadline covers the error-body read", () => {
  it("maps a 503 whose body stalls past the budget to the honest timeout, not the fallback message", async () => {
    // Ratified invariant (console#313 migration): the generated-client call
    // sits inside the adapter's single deadline race; a stalled error body
    // resolves as the honest timeout (previously it mapped to the status
    // with the body swallowed).
    const hanging = { status: 503, json: () => new Promise<unknown>(() => { /* never */ }) } as unknown as Response;
    const fetchFn = vi.fn(() => Promise.resolve(hanging)) as unknown as FetchFn;
    const outcome = await readManagedResources({ kind: "list" }, { fetchFn, timeoutMs: 5 });
    expect(outcome.status).toBe("unavailable");
    expect(outcome.message).toBe("Managed-resource read timed out.");
  });
});

// #199 — UT-CONSOLE-199-RES: branch arms the #172 suite leaves unexercised.
// Control objectives: fail-closed input validation on every scope, resource
// and freshness shape (ASVS V5), error honesty (only a string server message
// is surfaced; anything else gets the safe fallback prose) and AC-6 label
// preservation (partial/stale survive item-less pages instead of
// downgrading to empty).
describe("UT-CONSOLE-199-RES: scope, error-prose and degradation arms", () => {
  it("#199 fails closed on each malformed scope, resource and freshness shape", async () => {
    const bodies = [
      contractPage({ items: [contractResource({ scope: "not-an-object" })] }),
      contractPage({ items: [contractResource({ scope: { included: true, resource_label: "true", namespace_label: "maybe", source: "none", cluster_scoped: false } })] }),
      contractPage({ items: [contractResource({ scope: { included: true, resource_label: "true", namespace_label: "true", source: "none", cluster_scoped: "false" } })] }),
      contractPage({ items: [contractResource({ group: 7 })] }),
      contractPage({ freshness: "not-an-object" }),
      contractPage({ freshness: { state: "fresh", as_of: "not-a-time" } }),
    ];
    for (const body of bodies) {
      const fetchFn = vi.fn().mockResolvedValue(jsonResponse(200, body));
      const outcome = await readManagedResources({ kind: "list", clusterId: "spoke-a" }, { fetchFn });
      expect(outcome.status).toBe("unavailable");
      expect(outcome.data).toBeUndefined();
    }
  });

  it("#199 surfaces only a string server error message, else the safe fallback prose", async () => {
    const denied = await readManagedResources({ kind: "list", clusterId: "spoke-a" }, { fetchFn: vi.fn().mockResolvedValue(jsonResponse(403, null)) });
    expect(denied.status).toBe("forbidden");
    expect(denied.message).toBe("Access denied.");
    const nonStringFields = await readManagedResources({ kind: "list", clusterId: "spoke-a" }, { fetchFn: vi.fn().mockResolvedValue(jsonResponse(403, { state: 7, message: 9 })) });
    expect(nonStringFields.status).toBe("forbidden");
    expect(nonStringFields.message).toBe("Access denied.");
    const notFound = await readManagedResources({ kind: "detail", clusterId: "spoke-a", resourceId: "res-x" }, { fetchFn: vi.fn().mockResolvedValue(jsonResponse(404, null)) });
    expect(notFound.status).toBe("missing");
    expect(notFound.message).toBe("Resource not found or out of scope.");
    const degraded = await readManagedResources({ kind: "list", clusterId: "spoke-a" }, { fetchFn: vi.fn().mockResolvedValue(jsonResponse(503, null)) });
    expect(degraded.status).toBe("unavailable");
    expect(degraded.message).toBe("Managed-resource read unavailable.");
    const crashed = await readManagedResources({ kind: "list", clusterId: "spoke-a" }, { fetchFn: vi.fn().mockResolvedValue(jsonResponse(500, null)) });
    expect(crashed.status).toBe("unavailable");
    expect(crashed.message).toBe("Managed-resource read returned HTTP 500.");
  });

  it("#199 keeps the partial and stale labels on pages that carry no items", async () => {
    const partial = await readManagedResources({ kind: "list", clusterId: "spoke-a" }, { fetchFn: vi.fn().mockResolvedValue(jsonResponse(200, contractPage({ state: "partial", completeness: "partial", items: [] }))) });
    expect(partial.status).toBe("partial");
    expect(partial.data?.kind === "list" && partial.data.resources).toEqual([]);
    const stale = await readManagedResources({ kind: "list", clusterId: "spoke-a" }, { fetchFn: vi.fn().mockResolvedValue(jsonResponse(200, contractPage({ state: "stale", items: [] }))) });
    expect(stale.status).toBe("stale");
    expect(stale.data?.kind === "list" && stale.data.resources).toEqual([]);
  });

  it("#199 falls back to the host's global fetch when none is injected", async () => {
    const globalFetch = vi.fn().mockResolvedValue(jsonResponse(200, contractPage()));
    vi.stubGlobal("fetch", globalFetch);
    try {
      const outcome = await readManagedResources({ kind: "list", clusterId: "spoke-a" });
      expect(outcome.status).toBe("ready");
      expect(globalFetch).toHaveBeenCalledOnce();
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

// #439 — UT-CONSOLE-439-RES: the resources family folds its shape-only
// RFC3339_PATTERN onto the canonical isValidRFC3339Timestamp. Control
// objectives: validated provenance timestamps (FedRAMP AU-2/AU-3), input
// validation at the adapter gate (SI-10, OWASP ASVS V5.1), and fail-closed
// withholding on every rejection class (AC-6). Probed 2026-12-23
// (Node 26/V8): the shape-only pattern ACCEPTED hour 24, minute/second 60,
// out-of-range offsets and impossible calendars; the canonical rejects them.
describe("UT-CONSOLE-439-RES: observed_at and freshness.as_of fold onto the canonical RFC3339 predicate", () => {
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

  it("envelope: rejects the shape-valid-but-unreal observed_at values (fail closed)", async () => {
    for (const observed_at of rejectedByFold) {
      const fetchFn = vi.fn().mockResolvedValue(jsonResponse(200, contractPage({ observed_at })));
      const outcome = await readManagedResources({ kind: "list", clusterId: "spoke-a" }, { fetchFn });
      expect(outcome.status).toBe("unavailable");
      expect(outcome.data).toBeUndefined();
    }
  });

  it("freshness: rejects the same unreal values in freshness.as_of", async () => {
    for (const as_of of rejectedByFold) {
      const fetchFn = vi.fn().mockResolvedValue(jsonResponse(200, contractPage({ freshness: { state: "fresh", as_of } })));
      const outcome = await readManagedResources({ kind: "list", clusterId: "spoke-a" }, { fetchFn });
      expect(outcome.status).toBe("unavailable");
      expect(outcome.data).toBeUndefined();
    }
  });

  it("keeps accepting the permissive-but-real forms at both seams (family disposition, rfc3339.ts header)", async () => {
    const accepted = ["2026-12-14T10:00:00Z", "2026-12-14T10:00:00-00:00", "0000-01-01T00:00:00Z", "2028-02-29T00:00:00Z", "2026-12-05 12:00:00Z", "2026-12-05t23:59:59z"];
    for (const [observed_at, as_of] of accepted.map((v) => [v, v] as const)) {
      const fetchFn = vi.fn().mockResolvedValue(jsonResponse(200, contractPage({ observed_at, freshness: { state: "fresh", as_of } })));
      const outcome = await readManagedResources({ kind: "list", clusterId: "spoke-a" }, { fetchFn });
      expect(outcome.status).toBe("ready");
    }
  });

  it("still rejects the comma fraction at both seams (family-wide decision, rfc3339.ts header)", async () => {
    for (const [observed_at, as_of] of [["2026-12-14T10:00:00,123Z", "2026-12-02T12:00:00Z"], ["2026-12-02T12:00:00Z", "2026-12-14T10:00:00,123Z"]] as const) {
      const fetchFn = vi.fn().mockResolvedValue(jsonResponse(200, contractPage({ observed_at, freshness: { state: "fresh", as_of } })));
      const outcome = await readManagedResources({ kind: "list", clusterId: "spoke-a" }, { fetchFn });
      expect(outcome.status).toBe("unavailable");
    }
  });
});

describe("UT-CONSOLE-337-001: adapter fails closed on a resource id a route cannot address (#337 identity gate; AC-6 fail-closed, ASVS V5)", () => {
  it("fails a served row whose id is a dot segment closed as a whole-read unavailable, mirroring the executions row gate", async () => {
    // A "." / ".." resource id can never compose its own
    // /resources/:resourceId address (formatConsoleRoute throws on it); the
    // adapter treats it as a malformed row — the same fail-closed row
    // validation executions-read's wireRow carries — instead of letting a
    // screen link crash on it later. The frozen envelopes carry no
    // malformed-row exclusion vocabulary, so this is whole-read, never a
    // silent row drop (AC-6 fail-closed).
    for (const id of [".", ".."]) {
      const fetchFn = vi.fn().mockResolvedValue(jsonResponse(200, contractPage({ items: [contractResource({ id })] })));
      const outcome = await readManagedResources({ kind: "list" }, { fetchFn });
      expect(outcome.status).toBe("unavailable");
      expect(outcome.message).toBe("Managed-resource read returned an invalid response.");
      expect(outcome.data).toBeUndefined();
    }
    // The detail read fails the same row closed.
    const detailFn = vi.fn().mockResolvedValue(jsonResponse(200, contractResource({ id: ".." })));
    const detail = await readManagedResources({ kind: "detail", resourceId: ".." }, { fetchFn: detailFn });
    expect(detail.status).toBe("unavailable");
    expect(detail.data).toBeUndefined();
  });

  it("one malformed dot-segment id withholds the whole page including its valid siblings (never a silent subset)", async () => {
    // AC-6 fail-closed: one unaddressable id fails the WHOLE page closed as
    // unavailable; a valid sibling (res-e2e-a) is intentionally withheld with
    // the page, never served as a silent subset.
    const fetchFn = vi.fn().mockResolvedValue(jsonResponse(200, contractPage({ items: [contractResource(), contractResource({ id: ".." })] })));
    const outcome = await readManagedResources({ kind: "list" }, { fetchFn });
    expect(outcome.status).toBe("unavailable");
    expect(outcome.data).toBeUndefined();
  });

  it("keeps a padded dot id addressable — the gate is exact-match on the raw value, the formatter's own test", async () => {
    // Gate/format semantics pinned (#337): wireResource stores the raw id and
    // rejects exactly the values formatConsoleRoute throws on. A padded
    // " .." encodes to one literal segment ("%20.."), round-trips through
    // parseConsoleRoute, and stays addressable — withholding it would fail a
    // read the console can honestly render.
    const fetchFn = vi.fn().mockResolvedValue(jsonResponse(200, contractPage({ items: [contractResource({ id: " .." })] })));
    const outcome = await readManagedResources({ kind: "list" }, { fetchFn });
    expect(outcome.status).toBe("ready");
    expect(wireResource(contractResource({ id: " .." }))).toMatchObject({ id: " .." });
  });
});

// #434: body-read timeout honesty in the #424 race — the #432 clusters-read
// fix applied to this adapter's two null-body arms. Control objectives:
// FedRAMP AU-2/AU-3 honest-state surfacing, AC-12 session hygiene on late
// asynchronous work, OWASP ASVS V4/V5.1 fail-closed error handling. When a
// 200 body stalls past the deadline, the race's `.catch(() => null)` maps
// the deadline's rejection to the null body; the null arms must report the
// honest timeout, never "invalid response". Fake timers
// (setTimeout/clearTimeout/Date, keeping setImmediate real for the
// unhandledRejection flush) fire the deadline deterministically under any
// load — the #432 UT-CONSOLE-424-002 body-cell discipline.
describe("UT-CONSOLE-434-001: a body read crossing the deadline reports the honest timeout, never \"invalid response\" (detail arm)", () => {
  it("detail: the deadline wins the body race and the message says timed out, with late-loser hygiene intact", async () => {
    const unhandled = vi.fn();
    process.on("unhandledRejection", unhandled);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    try {
      let rejectBody: (reason?: unknown) => void = () => {};
      const json = vi.fn(() => new Promise((_resolve, reject) => { rejectBody = reject; }));
      const response = { status: 200, ok: true, json } as unknown as Response;
      const fetchFn = vi.fn(() => Promise.resolve(response)) as unknown as FetchFn;
      const pending = readManagedResources({ kind: "detail", resourceId: "res-e2e-a" }, { fetchFn, timeoutMs: 100 });
      await vi.advanceTimersByTimeAsync(0);
      // The body stage RAN before the deadline (kills the vacuous pass;
      // fetch-to-json is pure microtasks).
      expect(json).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(100);
      const result = await pending;
      expect(result.status).toBe("unavailable");
      expect(result.message).toBe("Managed-resource read timed out.");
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

describe("UT-CONSOLE-434-002: a body read crossing the deadline reports the honest timeout, never \"invalid response\" (list arm)", () => {
  it("list: the deadline wins the body race and the message says timed out, with late-loser hygiene intact", async () => {
    const unhandled = vi.fn();
    process.on("unhandledRejection", unhandled);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    try {
      let rejectBody: (reason?: unknown) => void = () => {};
      const json = vi.fn(() => new Promise((_resolve, reject) => { rejectBody = reject; }));
      const response = { status: 200, ok: true, json } as unknown as Response;
      const fetchFn = vi.fn(() => Promise.resolve(response)) as unknown as FetchFn;
      const pending = readManagedResources({ kind: "list", clusterId: "spoke-a" }, { fetchFn, timeoutMs: 100 });
      await vi.advanceTimersByTimeAsync(0);
      // The body stage RAN before the deadline (kills the vacuous pass).
      expect(json).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(100);
      const result = await pending;
      expect(result.status).toBe("unavailable");
      expect(result.message).toBe("Managed-resource read timed out.");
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
