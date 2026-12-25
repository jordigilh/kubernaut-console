// Business-level tests for the kubernaut#2750 fleet-registry read adapter.
//
// Control objectives (presentation adjuncts; the backend enforces the real
// boundary): fail-securely on every non-success response and malformed body
// (OWASP ASVS V14.4-adjacent), least-visibility mapping (backend AC-6/SOC2
// CC6.1), and no fabricated data — an ambiguous or partial response never
// becomes ready.

import { describe, expect, it, vi } from "vitest";
import { CLUSTERS_LIST_PATH, createClustersRead, readFleetClusters } from "./clusters-read";
import type { FetchFn } from "../providers/config";

function jsonResponse(status: number, body: unknown) {
  return { status, json: async () => body };
}

function ok(body: unknown) {
  return jsonResponse(200, body);
}

const listEnvelope = {
  state: "success",
  source: "fleet-cluster-registry",
  observed_at: "2026-12-01T12:00:00Z",
  freshness: { state: "fresh", as_of: "2026-12-01T12:00:00Z" },
  completeness: "complete",
  topology: "fleet",
  items: [
    { cluster_id: "spoke-a", classification: "environment=production", missing_fields: ["provider", "kubernetes_version", "node_count", "last_seen", "health"] },
    { cluster_id: "spoke-b", classification: null, missing_fields: ["classification", "provider", "kubernetes_version", "node_count", "last_seen", "health"] },
  ],
};

const detailEnvelope = {
  state: "success",
  source: "fleet-cluster-registry",
  observed_at: "2026-12-01T12:00:00Z",
  completeness: "complete",
  topology: "fleet",
  cluster: {
    cluster_id: "spoke-a",
    classification: "environment=production",
    missing_fields: ["provider", "kubernetes_version", "node_count", "last_seen", "health"],
  },
};

describe("UT-CONSOLE-112-070: contract-conformant success mapping", () => {
  it("maps a successful list to ready with provenance and uncoerced classification", async () => {
    const fetchFn = vi.fn().mockResolvedValue(ok(listEnvelope));
    const result = await readFleetClusters({ kind: "list" }, { fetchFn });
    expect(fetchFn).toHaveBeenCalledWith(CLUSTERS_LIST_PATH, expect.objectContaining({ method: "GET" }));
    expect(result.status).toBe("ready");
    expect(result.data?.sourceScope).toBe("fleet-cluster-registry");
    expect(result.data?.source).toBe("fleet-cluster-registry");
    expect(result.data?.observedAt).toBe("2026-12-01T12:00:00Z");
    expect(result.data?.completeness).toBe("complete");
    expect(result.data?.clusters).toEqual([
      { id: "spoke-a", sourceScope: "fleet-cluster-registry", classification: "environment=production" },
      { id: "spoke-b", sourceScope: "fleet-cluster-registry", classification: undefined },
    ]);
  });

  it("maps the empty state to successful-empty, never to fabricated data", async () => {
    const fetchFn = vi.fn().mockResolvedValue(ok({ ...listEnvelope, state: "empty", items: [] }));
    const result = await readFleetClusters({ kind: "list" }, { fetchFn });
    expect(result.status).toBe("empty");
    expect(result.data?.clusters).toEqual([]);
  });

  it("maps a detail response with the record nested under cluster", async () => {
    const fetchFn = vi.fn().mockResolvedValue(ok(detailEnvelope));
    const result = await readFleetClusters({ kind: "detail", clusterId: "spoke a" }, { fetchFn });
    expect(fetchFn).toHaveBeenCalledWith(`${CLUSTERS_LIST_PATH}/spoke%20a`, expect.anything());
    expect(result.status).toBe("ready");
    expect(result.data?.clusters).toEqual([{ id: "spoke-a", sourceScope: "fleet-cluster-registry", classification: "environment=production" }]);
  });

  it("rejects a detail response whose record is not nested under cluster", async () => {
    // The spec forbids extra members on the detail schema; an items array or
    // a flat record is not the contract shape and fails closed as missing.
    const itemsOnly = await readFleetClusters({ kind: "detail", clusterId: "x" }, { fetchFn: vi.fn().mockResolvedValue(ok({ ...listEnvelope, items: [listEnvelope.items[0]] })) });
    expect(itemsOnly.status).toBe("missing");
    const flat = await readFleetClusters({ kind: "detail", clusterId: "x" }, { fetchFn: vi.fn().mockResolvedValue(ok({ ...detailEnvelope, cluster: undefined, cluster_id: "spoke-a" })) });
    expect(flat.status).toBe("missing");
  });

  it("maps data-bearing partial and stale projection states honestly", async () => {
    const partial = await readFleetClusters({ kind: "list" }, { fetchFn: vi.fn().mockResolvedValue(ok({ ...listEnvelope, state: "partial", completeness: "partial" })) });
    expect(partial.status).toBe("partial");
    expect(partial.data?.clusters).toHaveLength(2);
    const stale = await readFleetClusters({ kind: "list" }, { fetchFn: vi.fn().mockResolvedValue(ok({ ...listEnvelope, state: "stale" })) });
    expect(stale.status).toBe("stale");
    expect(stale.data?.clusters).toHaveLength(2);
    const staleDetail = await readFleetClusters({ kind: "detail", clusterId: "spoke-a" }, { fetchFn: vi.fn().mockResolvedValue(ok({ ...detailEnvelope, state: "stale" })) });
    expect(staleDetail.status).toBe("stale");
    expect(staleDetail.data?.clusters).toHaveLength(1);
  });

  it("maps a 200 body carrying a non-success projection state with data withheld", async () => {
    for (const [state, expected] of [["unavailable", "unavailable"], ["forbidden", "forbidden"], ["not_found", "missing"]] as const) {
      const body = { ...listEnvelope, state, items: undefined };
      const result = await readFleetClusters({ kind: "list" }, { fetchFn: vi.fn().mockResolvedValue(ok(body)) });
      expect(result.status).toBe(expected);
      expect(result.data).toBeUndefined();
    }
  });
});

describe("UT-CONSOLE-112-071: typed fail-closed error mapping", () => {
  it("maps 403 forbidden with its typed message", async () => {
    const fetchFn = vi.fn().mockResolvedValue(jsonResponse(403, { state: "forbidden", message: "Capability not granted.", request_id: "r-1" }));
    const result = await readFleetClusters({ kind: "list" }, { fetchFn });
    expect(result).toEqual({ status: "forbidden", message: "Capability not granted." });
  });

  it("maps 401 to forbidden while the auth-provider seam owns re-auth", async () => {
    const fetchFn = vi.fn().mockResolvedValue(jsonResponse(401, { title: "Unauthorized", status: 401 }));
    const result = await readFleetClusters({ kind: "list" }, { fetchFn });
    expect(result).toEqual({ status: "forbidden", message: "Authentication required." });
  });

  it("maps a 404 detail to missing with its typed message and no fallback", async () => {
    const fetchFn = vi.fn().mockResolvedValue(jsonResponse(404, { state: "not_found", message: "Cluster not found or out of scope.", request_id: "r-2" }));
    const result = await readFleetClusters({ kind: "detail", clusterId: "gone" }, { fetchFn });
    expect(result).toEqual({ status: "missing", message: "Cluster not found or out of scope." });
  });

  it("maps a 404 list to unavailable (the read itself is missing, not a record)", async () => {
    const fetchFn = vi.fn().mockResolvedValue(jsonResponse(404, {}));
    const result = await readFleetClusters({ kind: "list" }, { fetchFn });
    expect(result.status).toBe("unavailable");
  });

  it("maps 503 unavailable with its typed message (the fleet-only gate)", async () => {
    const fetchFn = vi.fn().mockResolvedValue(jsonResponse(503, { state: "unavailable", message: "Fleet registry not wired in this deployment.", request_id: "r-3" }));
    const result = await readFleetClusters({ kind: "list" }, { fetchFn });
    expect(result).toEqual({ status: "unavailable", message: "Fleet registry not wired in this deployment." });
  });

  it("maps 400 to missing on detail and unavailable on list", async () => {
    const detail = await readFleetClusters({ kind: "detail", clusterId: "%" }, { fetchFn: vi.fn().mockResolvedValue(jsonResponse(400, {})) });
    expect(detail).toEqual({ status: "missing", message: "Invalid cluster reference." });
    const list = await readFleetClusters({ kind: "list" }, { fetchFn: vi.fn().mockResolvedValue(jsonResponse(400, {})) });
    expect(list.status).toBe("unavailable");
  });

  it("maps unexpected statuses, network failures and timeouts to unavailable", async () => {
    const server = await readFleetClusters({ kind: "list" }, { fetchFn: vi.fn().mockResolvedValue(jsonResponse(500, {})) });
    expect(server.status).toBe("unavailable");
    const network = await readFleetClusters({ kind: "list" }, { fetchFn: vi.fn().mockRejectedValue(new Error("boom")) });
    expect(network).toEqual({ status: "unavailable", message: "Fleet registry read failed." });
    const hanging = vi.fn(() => new Promise<Response>(() => { /* never resolves; ignores the abort signal */ }));
    const timedOut = await readFleetClusters({ kind: "list" }, { fetchFn: hanging as never, timeoutMs: 5 });
    expect(timedOut).toEqual({ status: "unavailable", message: "Fleet registry read timed out." });
  });
});

describe("UT-CONSOLE-112-072: strict wire validation (no fabricated readiness)", () => {
  it("rejects malformed envelopes as unavailable", async () => {
    for (const body of [null, {}, { state: "success" }, { ...listEnvelope, observed_at: "" }, { ...listEnvelope, completeness: 3 }]) {
      const result = await readFleetClusters({ kind: "list" }, { fetchFn: vi.fn().mockResolvedValue(ok(body)) });
      expect(result).toEqual({ status: "unavailable", message: "Fleet registry read returned an invalid response." });
    }
  });

  it("fails closed on unparseable JSON bodies, success or error", async () => {
    const successBody = { status: 200, json: async () => { throw new Error("invalid JSON"); } };
    const success = await readFleetClusters({ kind: "list" }, { fetchFn: vi.fn().mockResolvedValue(successBody) });
    expect(success).toEqual({ status: "unavailable", message: "Fleet registry read returned an invalid response." });
    const errorBody = { status: 403, json: async () => { throw new Error("invalid JSON"); } };
    const forbidden = await readFleetClusters({ kind: "list" }, { fetchFn: vi.fn().mockResolvedValue(errorBody) });
    expect(forbidden).toEqual({ status: "forbidden", message: "Access denied." });
  });

  it("rejects malformed cluster records as unavailable", async () => {
    for (const items of [[{}], [{ cluster_id: "" }], [{ cluster_id: "a", classification: 7 }], ["nope"]]) {
      const result = await readFleetClusters({ kind: "list" }, { fetchFn: vi.fn().mockResolvedValue(ok({ ...listEnvelope, items })) });
      expect(result.status).toBe("unavailable");
    }
  });

  it("treats a success detail without exactly one record as missing, never a list fallback", async () => {
    const noRecord = await readFleetClusters({ kind: "detail", clusterId: "x" }, { fetchFn: vi.fn().mockResolvedValue(ok({ ...listEnvelope, items: [] })) });
    expect(noRecord.status).toBe("missing");
    const ambiguous = await readFleetClusters({ kind: "detail", clusterId: "x" }, { fetchFn: vi.fn().mockResolvedValue(ok(listEnvelope)) });
    expect(ambiguous.status).toBe("missing");
    const emptyState = await readFleetClusters({ kind: "detail", clusterId: "x" }, { fetchFn: vi.fn().mockResolvedValue(ok({ ...listEnvelope, state: "empty", items: [] })) });
    expect(emptyState.status).toBe("missing");
    const invalidInline = await readFleetClusters({ kind: "detail", clusterId: "x" }, { fetchFn: vi.fn().mockResolvedValue(ok({ state: "success", source: "fleet-cluster-registry", observed_at: "2026-12-01T12:00:00Z", completeness: "complete", topology: "fleet" })) });
    expect(invalidInline).toEqual({ status: "missing", message: "Cluster not found or out of scope." });
  });

  it("treats a success list without an items array as an empty page (items is optional), and zero items as empty", async () => {
    const { items: _items, ...withoutItems } = listEnvelope;
    const noItems = await readFleetClusters({ kind: "list" }, { fetchFn: vi.fn().mockResolvedValue(ok(withoutItems)) });
    expect(noItems.status).toBe("empty");
    const zero = await readFleetClusters({ kind: "list" }, { fetchFn: vi.fn().mockResolvedValue(ok({ ...listEnvelope, items: [] })) });
    expect(zero.status).toBe("empty");
  });

  it("fails closed on envelope contradictions and non-contract values", async () => {
    // "empty" label contradicting a non-empty payload is ambiguous.
    const contradictory = await readFleetClusters({ kind: "list" }, { fetchFn: vi.fn().mockResolvedValue(ok({ ...listEnvelope, state: "empty" })) });
    expect(contradictory.status).toBe("unavailable");
    // A success body claiming a non-fleet topology is invalid, not rendered.
    const localTopology = await readFleetClusters({ kind: "list" }, { fetchFn: vi.fn().mockResolvedValue(ok({ ...listEnvelope, topology: "local" })) });
    expect(localTopology.status).toBe("unavailable");
    // observed_at must be RFC 3339 and completeness within the schema enum.
    const badTime = await readFleetClusters({ kind: "list" }, { fetchFn: vi.fn().mockResolvedValue(ok({ ...listEnvelope, observed_at: "yesterday" })) });
    expect(badTime.status).toBe("unavailable");
    const badCompleteness = await readFleetClusters({ kind: "list" }, { fetchFn: vi.fn().mockResolvedValue(ok({ ...listEnvelope, completeness: "weird" })) });
    expect(badCompleteness.status).toBe("unavailable");
    // A present non-array items value is invalid; only omission is legal.
    const badItems = await readFleetClusters({ kind: "list" }, { fetchFn: vi.fn().mockResolvedValue(ok({ ...listEnvelope, items: "nope" })) });
    expect(badItems.status).toBe("unavailable");
  });
});

// #439 — UT-CONSOLE-439-CLU: the clusters family folds its shape-only
// RFC3339_PATTERN onto the canonical isValidRFC3339Timestamp
// (packages/ui-core/src/lib/rfc3339.ts). Control objectives: timestamps are
// validated provenance, never fabricated (FedRAMP AU-2/AU-3), information-input
// validation at the adapter gate (SI-10, OWASP ASVS V5.1), and fail-closed
// withholding on every rejection class (AC-6). Flip classes probed
// 2026-12-23 (Node 26/V8): the shape-only pattern ACCEPTED hour 24 (parse
// finite, rolls to next midnight), minute/second 60, out-of-range offsets and
// impossible calendars; the canonical rejects them — every flip is fail-closed.
describe("UT-CONSOLE-439-CLU: observed_at folds onto the canonical RFC3339 predicate", () => {
  const rejectedByFold = [
    "2026-12-14T24:00:00Z", // hour 24 — V8 parse FINITE, rolled to next midnight pre-fold
    "2026-12-14T24:00:00.5Z", // hour 24 + fraction — parse NaN pre-fold too, shape admitted it
    "2026-12-14T10:60:00Z", // minute 60
    "2026-12-14T10:00:60Z", // second 60 (ordinary minute)
    "2026-12-14T10:00:61Z", // second 61
    "1990-12-31T23:59:60Z", // leap second
    "2026-12-14T10:00:00+25:00", // out-of-range offset
    "2026-12-14T10:00:00+99:99", // offset both-fields out of range
    "2026-12-14T10:00:00+24:00", // offset boundary (probed: parse NaN)
    "2026-12-14T10:00:00-24:00",
    "2026-12-14T10:00:00+00:60",
    "2026-02-30T00:00:00Z", // impossible calendar — parse FINITE, silently rolled pre-fold
    "2026-13-01T00:00:00Z", // month 13
    "2027-02-29T00:00:00Z", // non-leap Feb 29 — parse FINITE, rolled pre-fold
  ];
  it("rejects every shape-valid-but-unreal timestamp the canonical predicate rejects", async () => {
    for (const observed_at of rejectedByFold) {
      const result = await readFleetClusters({ kind: "list" }, { fetchFn: vi.fn().mockResolvedValue(ok({ ...listEnvelope, observed_at })) });
      expect(result.status).toBe("unavailable");
      expect(result.data).toBeUndefined();
    }
  });

  it("keeps accepting the permissive-but-real forms (family disposition, rfc3339.ts header)", async () => {
    const accepted = [
      "2026-12-14T10:00:00Z",
      "2026-12-14T10:00:00-00:00", // unknown-local-offset (documented lenience)
      "0000-01-01T00:00:00Z", // ISO 1 BCE — engine footnote in the #439 plan §2.2
      "2028-02-29T00:00:00Z", // leap-year Feb 29
      "2026-12-05 12:00:00Z", // space separator
      "2026-12-05t23:59:59z", // lowercase t/z
    ];
    for (const observed_at of accepted) {
      const result = await readFleetClusters({ kind: "list" }, { fetchFn: vi.fn().mockResolvedValue(ok({ ...listEnvelope, observed_at })) });
      expect(result.status).toBe("ready");
    }
  });

  it("still rejects the comma fraction (family-wide decision, rfc3339.ts header)", async () => {
    const result = await readFleetClusters({ kind: "list" }, { fetchFn: vi.fn().mockResolvedValue(ok({ ...listEnvelope, observed_at: "2026-12-14T10:00:00,123Z" })) });
    expect(result.status).toBe("unavailable");
  });
});

describe("UT-CONSOLE-112-074: host wiring factory (createClustersRead)", () => {
  it("injects the Bearer token through the host auth seam and maps the typed response", async () => {
    const fetchImpl = vi.fn().mockResolvedValue(ok(listEnvelope));
    const read = createClustersRead({ getToken: () => "token-1", fetchImpl });
    const result = await read({ kind: "list" });
    expect(result.status).toBe("ready");
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    const [url, init] = fetchImpl.mock.calls[0];
    expect(url).toBe(CLUSTERS_LIST_PATH);
    expect((init as RequestInit).headers).toMatchObject({ Authorization: "Bearer token-1", Accept: "application/json" });
  });

  it("omits the Authorization header for an empty token (oauth2-proxy mode)", async () => {
    const fetchImpl = vi.fn().mockResolvedValue(ok(listEnvelope));
    const read = createClustersRead({ getToken: () => "", fetchImpl });
    await read({ kind: "list" });
    const [, init] = fetchImpl.mock.calls[0];
    expect((init as RequestInit).headers).not.toHaveProperty("Authorization");
  });

  it("keeps a rejecting auth provider inside the fail-closed boundary", async () => {
    const fetchImpl = vi.fn();
    const read = createClustersRead({ getToken: () => { throw new Error("no session"); }, fetchImpl });
    await expect(read({ kind: "list" })).resolves.toEqual({ status: "forbidden", message: "Authentication is required for the fleet-registry read." });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("prefixes the baseUrl and delegates the typed error mapping", async () => {
    const fetchImpl = vi.fn().mockResolvedValue(jsonResponse(403, { state: "forbidden", message: "Capability not granted." }));
    const read = createClustersRead({ fetchImpl, baseUrl: "/proxy" });
    const result = await read({ kind: "detail", clusterId: "spoke-a" });
    expect(result).toEqual({ status: "forbidden", message: "Capability not granted." });
    expect(fetchImpl.mock.calls[0][0]).toBe(`/proxy${CLUSTERS_LIST_PATH}/spoke-a`);
  });

  it("returns a referentially stable reader", () => {
    const read = createClustersRead({});
    expect(createClustersRead({})).not.toBe(read);
    expect(read).toBe(read);
  });

  it("applies one deadline across token acquisition and the read; a pending token leaves the page unavailable, not loading", async () => {
    const fetchImpl = vi.fn();
    const read = createClustersRead({
      getToken: () => new Promise<string>(() => { /* never resolves */ }),
      fetchImpl,
      timeoutMs: 30,
    });
    const result = await read({ kind: "list" });
    expect(result).toEqual({ status: "unavailable", message: "Fleet registry read timed out." });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("caps the delegated read at the remaining budget after token acquisition", async () => {
    const fetchImpl = vi.fn((_path: string, _init?: RequestInit) => new Promise<Response>(() => { /* hangs; the deadline must fire */ }));
    const read = createClustersRead({
      getToken: () => new Promise<string>((resolve) => setTimeout(() => resolve("token-1"), 40)),
      fetchImpl,
      timeoutMs: 60,
    });
    // The remaining budget after the 40ms token step is ~20ms; the hanging
    // fetch must still fail closed to unavailable, not hang forever.
    const result = await read({ kind: "list" });
    expect(result).toEqual({ status: "unavailable", message: "Fleet registry read timed out." });
  });

  it("treats a token rejection at or past the deadline as unavailable, not forbidden", async () => {
    const fetchImpl = vi.fn();
    const read = createClustersRead({
      getToken: () => new Promise<string>((_, reject) => setTimeout(() => reject(new Error("late rejection")), 50)),
      fetchImpl,
      timeoutMs: 30,
    });
    const result = await read({ kind: "list" });
    expect(result).toEqual({ status: "unavailable", message: "Fleet registry read timed out." });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("treats a synchronous token rejection past the deadline as unavailable", async () => {
    vi.useFakeTimers();
    try {
      const fetchImpl = vi.fn();
      const read = createClustersRead({
        getToken: () => {
          vi.setSystemTime(Date.now() + 500);
          return Promise.reject(new Error("overdue rejection"));
        },
        fetchImpl,
        timeoutMs: 100,
      });
      const result = await read({ kind: "list" });
      expect(result).toEqual({ status: "unavailable", message: "Fleet registry read timed out." });
      expect(fetchImpl).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not fetch when synchronous token acquisition overruns the budget", async () => {
    vi.useFakeTimers();
    try {
      const fetchImpl = vi.fn();
      const read = createClustersRead({
        // The token resolves synchronously, but the clock has already moved
        // past the budget: the elapsed check must gate the fetch even though
        // the deadline timer callback has not run.
        getToken: () => {
          vi.setSystemTime(Date.now() + 500);
          return "token-1";
        },
        fetchImpl,
        timeoutMs: 100,
      });
      const result = await read({ kind: "list" });
      expect(result).toEqual({ status: "unavailable", message: "Fleet registry read timed out." });
      expect(fetchImpl).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("UT-CONSOLE-313-BUDGET: whole-call deadline covers the error-body read", () => {
  it("maps a 404 whose body stalls past the budget to the honest timeout, not missing", async () => {
    // Ratified invariant (console#313 migration): the generated-client call
    // sits inside the adapter's single deadline race; a stalled error body
    // resolves as the honest timeout (previously it mapped to the status
    // with the body swallowed).
    const hanging = { status: 404, json: () => new Promise<unknown>(() => { /* never */ }) } as unknown as Response;
    const fetchFn = vi.fn(() => Promise.resolve(hanging)) as unknown as FetchFn;
    const outcome = await readFleetClusters({ kind: "detail", clusterId: "c-1" }, { fetchFn, timeoutMs: 5 });
    expect(outcome.status).toBe("unavailable");
    expect(outcome.message).toBe("Fleet registry read timed out.");
  });
});

describe("UT-CONSOLE-337-004: adapter fails closed on a cluster id a route cannot address (#337 identity gate; AC-6 fail-closed, ASVS V5)", () => {
  it("fails a served cluster whose id is a dot segment closed as a whole-read unavailable, mirroring the executions row gate", async () => {
    // Sweep finding (#337): the registry page composes served cluster ids
    // into clusters.detail through clustersRouteFor, so a "." / ".."
    // cluster_id would otherwise throw at the format call. The adapter row
    // gate fails it closed whole-read — never a silent row drop (AC-6);
    // the detail record fails the same row closed as the honest missing.
    for (const id of [".", ".."]) {
      const fetchFn = vi.fn().mockResolvedValue(ok({ ...listEnvelope, items: [{ cluster_id: id }] }));
      const result = await readFleetClusters({ kind: "list" }, { fetchFn });
      expect(result.status).toBe("unavailable");
      expect(result.data).toBeUndefined();
    }
    const detailFn = vi.fn().mockResolvedValue(ok({ ...detailEnvelope, cluster: { ...detailEnvelope.cluster, cluster_id: ".." } }));
    const detail = await readFleetClusters({ kind: "detail", clusterId: ".." }, { fetchFn: detailFn });
    // Pinned pre-existing cluster-detail semantics: any malformed detail
    // body (not only a dot id) maps to the honest missing — "Cluster not
    // found or out of scope." — so this arm intentionally differs from the
    // resources/workflows detail arms (unavailable). The requested
    // reference is withheld either way; the list arm carries the
    // whole-read unavailable the contract requires.
    expect(detail.status).toBe("missing");
    expect(detail.data).toBeUndefined();
  });

  it("one malformed dot-segment id withholds the whole page including its valid siblings (never a silent subset)", async () => {
    const fetchFn = vi.fn().mockResolvedValue(ok({ ...listEnvelope, items: [...listEnvelope.items, { cluster_id: ".." }] }));
    const result = await readFleetClusters({ kind: "list" }, { fetchFn });
    expect(result.status).toBe("unavailable");
    expect(result.data).toBeUndefined();
  });
});

// #424: deadline-race losing-promise hygiene. Control objectives: FedRAMP
// AU-2/AU-3 honest-state surfacing, AC-12 session hygiene on late
// asynchronous work, ASVS V4/V5.1 fail-closed error handling. When the
// deadline wins a race, the losing work promise keeps running; if it later
// REJECTS, the rejection must be absorbed by a noop catch — never surface
// as an unhandled promise rejection after the read settled (#424 defect 1).
// HONEST CELL STATUS (#424 plan §3 probe receipt): Promise.race itself
// attaches handlers to every participant, so these cells PIN the
// no-unhandled-rejection invariant rather than discriminating the noop
// catch — the catch is canonical-form belt-and-braces; they stay green
// with the catch removed, the invariant they pin does not.
describe("UT-CONSOLE-424-002: late-loser race hygiene (deadline wins, the loser rejects later)", () => {
  it("positive control: the unhandledRejection spy wiring is exercised — a deliberate unhandled rejection IS captured", async () => {
    // Without this arm the not.toHaveBeenCalled() assertions below are
    // unfalsifiable (a spy that never fires proves nothing about the
    // wiring). The deliberate rejection is absorbed by the process
    // listener before vitest's own handler sees it (probed).
    const unhandled = vi.fn();
    process.on("unhandledRejection", unhandled);
    try {
      Promise.reject(new Error("deliberate positive control"));
      await new Promise((r) => setImmediate(r));
      await new Promise((r) => setImmediate(r));
      expect(unhandled).toHaveBeenCalledTimes(1);
    } finally {
      process.off("unhandledRejection", unhandled);
    }
  });

  it("a late-rejecting token provider after a deadline win stays the honest timeout, never an unhandled rejection", async () => {
    const unhandled = vi.fn();
    process.on("unhandledRejection", unhandled);
    try {
      let rejectToken: (reason?: unknown) => void = () => {};
      const getToken = () => new Promise<string>((_, reject) => { rejectToken = reject; });
      const fetchImpl = vi.fn();
      const read = createClustersRead({ getToken, fetchImpl, timeoutMs: 5 });
      const result = await read({ kind: "list" });
      expect(result.status).toBe("unavailable");
      expect(result.message).toBe("Fleet registry read timed out.");
      expect(fetchImpl).not.toHaveBeenCalled();
      rejectToken(new Error("idp finally failed"));
      await new Promise((r) => setImmediate(r));
      expect(unhandled).not.toHaveBeenCalled();
    } finally {
      process.off("unhandledRejection", unhandled);
    }
  });

  it("a late-rejecting transport after a deadline win stays the honest timeout, never an unhandled rejection", async () => {
    // CodeRabbit timing correction (round 2): the factory's pre-fetch
    // overdue() gate can preempt fetchImpl under a real 5ms budget when
    // the process is descheduled mid-chain — fake timers
    // (setTimeout/clearTimeout/Date, keeping setImmediate real for the
    // unhandledRejection flush) make the fetch assertion deterministic
    // under any load.
    const unhandled = vi.fn();
    process.on("unhandledRejection", unhandled);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    try {
      let rejectTransport: (reason?: unknown) => void = () => {};
      const fetchImpl = vi.fn(() => new Promise((_resolve, reject) => { rejectTransport = reject; })) as unknown as typeof fetch;
      const read = createClustersRead({ fetchImpl, timeoutMs: 100 });
      const pending = read({ kind: "list" });
      await vi.advanceTimersByTimeAsync(0);
      // The transport stage RAN before the deadline (CodeRabbit round:
      // without this, the early overdue() return keeps rejectTransport a
      // no-op and the cell passes vacuously).
      expect(fetchImpl).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(100);
      const result = await pending;
      expect(result.status).toBe("unavailable");
      expect(result.message).toBe("Fleet registry read timed out.");
      rejectTransport(new Error("network finally gone"));
      await new Promise((r) => setImmediate(r));
      expect(unhandled).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
      process.off("unhandledRejection", unhandled);
    }
  });

  it("a late-rejecting success body after a deadline win fails closed, never an unhandled rejection", async () => {
    // #432: a deadline win during the body read reports the honest timeout
    // ("timed out", not "invalid response") — the #424 plan §5 named
    // residual, retired by this fix. The cell also pins the fail-closed
    // state and the loser hygiene. Fake timers (setTimeout/clearTimeout/
    // Date, keeping setImmediate real for the unhandledRejection flush)
    // keep the factory's pre-fetch overdue() gate from preempting
    // fetchImpl under load — the transport cell's round-2 correction
    // discipline (see the sibling cell above).
    const unhandled = vi.fn();
    process.on("unhandledRejection", unhandled);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    try {
      let rejectBody: (reason?: unknown) => void = () => {};
      const json = vi.fn(() => new Promise((_resolve, reject) => { rejectBody = reject; }));
      const response = { status: 200, ok: true, json } as unknown as Response;
      const fetchImpl = vi.fn(() => Promise.resolve(response)) as unknown as typeof fetch;
      const read = createClustersRead({ fetchImpl, timeoutMs: 100 });
      const pending = read({ kind: "list" });
      await vi.advanceTimersByTimeAsync(0);
      // The body stage RAN before the deadline (kills the vacuous pass;
      // fetch-to-json is pure microtasks).
      expect(json).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(100);
      const result = await pending;
      expect(result.status).toBe("unavailable");
      expect(result.message).toBe("Fleet registry read timed out.");
      rejectBody(new Error("body stream finally errored"));
      await new Promise((r) => setImmediate(r));
      expect(unhandled).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
      process.off("unhandledRejection", unhandled);
    }
  });
});
