// Console-side adapter for the kubernaut#2750 fleet-registry read contract.
//
// The OpenAPI spec (api/apifrontend/openapi/apifrontend-v1.yaml on the
// kubernaut PR #2753) is the single source of truth; this module maps its
// snake_case wire shape onto the console's registry model and its typed
// fail-closed error states onto the console read states, 1:1:
//   envelope success -> ready, empty -> successful-empty, partial -> partial,
//   stale -> stale (data-bearing), and a 200 body carrying a non-success
//   projection state (unavailable/forbidden/not_found) maps to that state
//   with data withheld; 403 forbidden -> forbidden, 404 not_found -> missing
//   (no fallback), 503 unavailable -> unavailable, 401 -> forbidden (the
//   auth-provider seam owns re-auth), 400 on detail -> missing. Detail
//   carries the record nested under `cluster`.
//
// The wire shape is validated strictly: a malformed or unexpected body fails
// closed as unavailable, never as ready-with-partial-data. Duplicate cluster
// identities are passed through and withheld by the registry view's identity
// checks. No health/provider/version/nodes/last-seen fields exist in this
// contract and none are synthesized here.

import type { FetchFn } from "../providers/config";
import type { ScopeCluster, ScopeFixtureData } from "./scope-fixtures";
import type { ReadStatus } from "./foundation";
import { createConsoleApiClient, consoleApiGet, type ConsoleGetPath } from "./rest-client/client";
import { validRouteParameter } from "./routes";
import { isValidRFC3339Timestamp } from "../lib/rfc3339";

export const CLUSTERS_LIST_PATH = "/api/v1/console/clusters";

// Generated path literals (DD-API-001): both must exist verbatim in the
// pinned OAS contract; a renamed upstream route fails the build here.
const LIST_PATH = CLUSTERS_LIST_PATH satisfies ConsoleGetPath;
const CLUSTERS_DETAIL_PATH = "/api/v1/console/clusters/{clusterID}" satisfies ConsoleGetPath;

export type FleetClustersRequest = { kind: "list" } | { kind: "detail"; clusterId: string };

export interface ClustersReadOutcome {
  status: ReadStatus;
  message?: string;
  /** Present for ready/empty; the registry view withholds it otherwise. */
  data?: ScopeFixtureData;
}

const DEFAULT_CLUSTERS_TIMEOUT_MS = 10_000;

// #439 fold: this file's shape-only RFC3339_PATTERN folds onto the canonical
// isValidRFC3339Timestamp (lib/rfc3339.ts). Acceptance flips, all fail-closed
// and probed 2026-12-23 (Node 26/V8): hour 24 (parse finite, rolled to next
// midnight pre-fold), minute/second 60 incl. leap seconds, out-of-range
// offsets (±24:00, +00:60, +25:00) and impossible calendars (2026-02-30,
// non-leap Feb 29 — the native parse silently rolled them pre-fold). The
// permissive-but-real forms (space separator, lowercase t/z, -00:00) stay
// accepted — the family-wide disposition in rfc3339.ts's header.

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function wireCluster(item: unknown, source: string): ScopeCluster | null {
  if (!isRecord(item)) return null;
  const id = item.cluster_id;
  const classification = item.classification;
  // #337 identity gate: a served cluster id that cannot compose a
  // clusters.detail route segment ("." / ".." — the values formatConsoleRoute
  // throws on, reached through clustersRouteFor on the detail button) fails
  // the row closed, mirroring executions-read's wireRow; the callers map the
  // null to the whole-read unavailable state, never a silent row drop.
  if (typeof id !== "string" || id.trim() === "" || !validRouteParameter(id)) return null;
  // classification is nullable by contract; null stays absent, never coerced.
  if (classification !== null && classification !== undefined && typeof classification !== "string") return null;
  return { id, sourceScope: source, classification: classification ?? undefined };
}

function errorState(body: unknown): { state?: string; message?: string } {
  if (!isRecord(body)) return {};
  return {
    state: typeof body.state === "string" ? body.state : undefined,
    message: typeof body.message === "string" ? body.message : undefined,
  };
}

interface ParsedEnvelope {
  state: ConsoleWireState;
  source: string;
  observedAt: string;
  completeness: string;
  /** Items array when present; the list schema leaves it optional. */
  items: unknown[] | undefined;
  body: Record<string, unknown>;
}

/** Server-emitted projection states (OpenAPI ConsoleReadState). */
type ConsoleWireState = "success" | "empty" | "partial" | "stale" | "unavailable" | "forbidden" | "not_found";

const WIRE_STATES: readonly ConsoleWireState[] = ["success", "empty", "partial", "stale", "unavailable", "forbidden", "not_found"];

function isConsoleWireState(value: string): value is ConsoleWireState {
  return WIRE_STATES.includes(value as ConsoleWireState);
}

function parseEnvelope(body: unknown): ParsedEnvelope | null {
  if (!isRecord(body)) return null;
  if (typeof body.state !== "string" || !isConsoleWireState(body.state)) return null;
  if (typeof body.source !== "string" || body.source.trim() === "") return null;
  if (typeof body.observed_at !== "string" || !isValidRFC3339Timestamp(body.observed_at)) return null;
  // The schema carries complete|partial; the registry snapshot is
  // all-or-nothing (an unsynced registry fails closed rather than being
  // served as partial). Anything else is invalid.
  if (body.completeness !== "complete" && body.completeness !== "partial") return null;
  // The envelope's topology must be fleet: the typed backend response is the
  // authoritative topology signal in live mode, so a success body claiming a
  // non-fleet topology is invalid, not rendered.
  if (body.topology !== "fleet") return null;
  // A present-but-non-array items value is invalid (not an omitted field);
  // omitted is legal because the list schema leaves items optional.
  let items: unknown[] | undefined;
  if (body.items !== undefined) {
    if (!Array.isArray(body.items)) return null;
    items = body.items;
  }
  // freshness {state, as_of} is deliberately not validated or surfaced: no
  // screen contract displays it in the first cut and the read state already
  // carries observed_at provenance.
  return { state: body.state, source: body.source, observedAt: body.observed_at, completeness: body.completeness, items, body };
}

function toData(source: string, observedAt: string, completeness: string, clusters: readonly ScopeCluster[]): ScopeFixtureData {
  return { sourceScope: source, source, observedAt, completeness, clusters, resources: [], attention: [] };
}

function outcome(status: ReadStatus, message?: string, data?: ScopeFixtureData): ClustersReadOutcome {
  return { status, message, data };
}

/**
 * Read the fleet-cluster registry through the frozen #2750 contract. The
 * caller supplies the fetch function (the host wraps its own auth seam);
 * this adapter never retries, caches, or falls back — a failed read is an
 * honest fail-closed read state.
 */
export async function readFleetClusters(
  request: FleetClustersRequest,
  options: { fetchFn?: FetchFn; timeoutMs?: number } = {},
): Promise<ClustersReadOutcome> {
  const controller = new AbortController();
  const timeoutMs = Math.max(1, options.timeoutMs ?? DEFAULT_CLUSTERS_TIMEOUT_MS);
  let timeoutId: ReturnType<typeof setTimeout> | undefined;
  let timedOut = false;
  const timeoutError = new Error("Fleet registry read timed out");
  const deadline = new Promise<never>((_, reject) => {
    timeoutId = setTimeout(() => {
      timedOut = true;
      controller.abort();
      reject(timeoutError);
    }, timeoutMs);
  });
  // Generated client (DD-API-001) over the pinned spec: the list and detail
  // routes are generated literals with a typed path parameter (the detail
  // clusterId is encoded by the client's path serializer); the whole call is
  // raced against the deadline and the 200 body is validated strictly below.
  const client = createConsoleApiClient({ fetchImpl: options.fetchFn });
  try {
    let read: { response: Response; errorBody: unknown };
    try {
      // The losing promise gets a noop catch so a late rejection after the
      // (rejecting) deadline wins can never surface as unhandled (#424
      // race hygiene; the same guard the json race carries below).
      const requestPromise =
        request.kind === "list"
          ? consoleApiGet(client, LIST_PATH, {
              headers: { Accept: "application/json" },
              credentials: "same-origin",
              cache: "no-store",
              signal: controller.signal,
            })
          : consoleApiGet(client, CLUSTERS_DETAIL_PATH, {
              params: { path: { clusterID: request.clusterId } },
              headers: { Accept: "application/json" },
              credentials: "same-origin",
              cache: "no-store",
              signal: controller.signal,
            });
      requestPromise.catch(() => undefined);
      read = await Promise.race([requestPromise, deadline]);
    } catch {
      return outcome("unavailable", timedOut ? "Fleet registry read timed out." : "Fleet registry read failed.");
    }
    const { response, errorBody } = read;

    if (response.status === 401) {
      return outcome("forbidden", "Authentication required.");
    }
    if (response.status === 403) {
      return outcome("forbidden", errorState(errorBody).message ?? "Access denied.");
    }
    if (response.status === 404) {
      if (request.kind === "detail") {
        return outcome("missing", errorState(errorBody).message ?? "Cluster not found or out of scope.");
      }
      return outcome("unavailable", "The console fleet-registry read is not available.");
    }
    if (response.status === 400) {
      if (request.kind === "detail") return outcome("missing", "Invalid cluster reference.");
      return outcome("unavailable", "The fleet-registry read rejected the request.");
    }
    if (response.status === 503) {
      return outcome("unavailable", errorState(errorBody).message ?? "Fleet registry unavailable.");
    }
    if (response.status !== 200) {
      return outcome("unavailable", `Fleet registry read returned HTTP ${response.status}.`);
    }

    // The losing promise gets a noop catch (#424 race hygiene); the
    // `.catch(() => null)` on the race maps its rejections — the
    // deadline's (a body-read timeout) or an early json failure — to the
    // null → invalid-response arm below, where the timedOut ternary keeps
    // a timeout honest (#432; mirrors the policy-context sibling).
    const jsonPromise = response.json();
    jsonPromise.catch(() => undefined);
    const body: unknown = await Promise.race([jsonPromise, deadline]).catch(() => null);
    const envelope = parseEnvelope(body);
    if (envelope === null) {
      // A body read that crosses the deadline reports the honest timeout,
      // not a generic invalid-response message (#432).
      return outcome(
        "unavailable",
        timedOut ? "Fleet registry read timed out." : "Fleet registry read returned an invalid response.",
      );
    }
    const invalid = outcome("unavailable", "Fleet registry read returned an invalid response.");

    // A 200 body may carry a non-success projection state (the shared
    // ConsoleReadState vocabulary); map it directly and withhold data.
    const stateOnly: Partial<Record<ConsoleWireState, ReadStatus>> = {
      unavailable: "unavailable",
      forbidden: "forbidden",
      not_found: "missing",
    };
    const stateOnlyStatus = stateOnly[envelope.state];
    if (stateOnlyStatus !== undefined) {
      return outcome(stateOnlyStatus, `Fleet registry read returned ${envelope.state.replace("_", " ")}.`);
    }

    let clusters: ScopeCluster[] | undefined;
    if (envelope.items !== undefined) {
      clusters = [];
      for (const item of envelope.items) {
        const cluster = wireCluster(item, envelope.source);
        if (cluster === null) return invalid;
        clusters.push(cluster);
      }
    }

    if (request.kind === "detail") {
      // Detail carries the record nested under `cluster`
      // (ConsoleClusterDetail); a success state without exactly one record
      // fails closed as missing, never as a list or another record.
      // Degraded reads keep their honest states, matching the list branch.
      const record = isRecord(envelope.body.cluster) ? wireCluster(envelope.body.cluster, envelope.source) : null;
      if (envelope.state === "empty" || record === null) {
        return outcome("missing", "Cluster not found or out of scope.");
      }
      const detailStatus: ReadStatus = envelope.state === "partial" ? "partial" : envelope.state === "stale" ? "stale" : "ready";
      return outcome(detailStatus, undefined, toData(envelope.source, envelope.observedAt, envelope.completeness, [record]));
    }

    if (envelope.state === "empty" || clusters === undefined || clusters.length === 0) {
      // A list never fabricates totals or partial data: an empty state is the
      // honest successful-empty, and the list schema leaves `items` optional
      // so its absence reads as an empty page. An "empty" label contradicting
      // a non-empty payload is an ambiguous body and fails closed rather
      // than trusting the label over the records.
      if (envelope.state === "empty" && clusters !== undefined && clusters.length > 0) {
        return invalid;
      }
      return outcome("empty", undefined, toData(envelope.source, envelope.observedAt, envelope.completeness, []));
    }
    // The registry view's identity checks withhold duplicate ids; the read
    // itself never deduplicates into a confident answer. partial/stale keep
    // their honest data-bearing states.
    const status: ReadStatus = envelope.state === "partial" ? "partial" : envelope.state === "stale" ? "stale" : "ready";
    return outcome(status, undefined, toData(envelope.source, envelope.observedAt, envelope.completeness, clusters));
  } finally {
    if (timeoutId !== undefined) clearTimeout(timeoutId);
  }
}

/** Placeholder data used while a live read is pending or has failed closed. */
export const emptyClustersReadData: ScopeFixtureData = {
  sourceScope: "fleet-cluster-registry-read", source: "", observedAt: undefined, completeness: "",
  clusters: [], resources: [], attention: [],
};

export interface ClustersReadFactoryOptions {
  /** Host auth boundary; an empty token omits the Authorization header. */
  getToken?: () => Promise<string> | string;
  fetchImpl?: FetchFn;
  baseUrl?: string;
  /** Total budget across token acquisition and the read; default 10s. */
  timeoutMs?: number;
}

/**
 * Host wiring factory for the #112 Clusters page: wraps readFleetClusters
 * with the host auth seam (Bearer token when the deployment uses one;
 * oauth2-proxy mode injects headers instead) and returns a referentially
 * stable reader suitable for ClustersPage's readClusters prop. Until the
 * upstream endpoint deploys, reads fail closed to an honest unavailable
 * state — never a fixture fallback.
 */
export function createClustersRead({ getToken, fetchImpl = globalThis.fetch.bind(globalThis), baseUrl = "", timeoutMs }: ClustersReadFactoryOptions = {}): (request: FleetClustersRequest) => Promise<ClustersReadOutcome> {
  const budget = Math.max(1, timeoutMs ?? DEFAULT_CLUSTERS_TIMEOUT_MS);
  return async (request) => {
    // One deadline across token acquisition and the delegated read: a
    // pending token provider must leave the page unavailable, not loading.
    // Elapsed time, not only the timer flag, governs — a token that settles
    // (or rejects) around the deadline, or a synchronous overrun past it,
    // still fails closed without fetching.
    const startedAt = Date.now();
    const overdue = () => Date.now() - startedAt >= budget;
    let timeoutId: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<null>((resolve) => {
      timeoutId = setTimeout(() => resolve(null), budget);
    });
    try {
      let token = "";
      if (getToken) {
        let acquired: string | null;
        try {
          // The losing promise gets a noop catch (#424 race hygiene).
          const tokenPromise = Promise.resolve(getToken());
          tokenPromise.catch(() => undefined);
          acquired = await Promise.race([tokenPromise, deadline]);
        } catch {
          // Token acquisition sits inside the fail-closed boundary: a
          // rejecting provider never escapes the read as an unhandled
          // rejection. A rejection at or past the deadline is a timeout,
          // not an auth failure.
          if (overdue()) {
            return outcome("unavailable", "Fleet registry read timed out.");
          }
          return outcome("forbidden", "Authentication is required for the fleet-registry read.");
        }
        if (acquired === null || overdue()) {
          return outcome("unavailable", "Fleet registry read timed out.");
        }
        token = acquired;
      }
      if (overdue()) {
        return outcome("unavailable", "Fleet registry read timed out.");
      }
      const authHeaders: Record<string, string> = {};
      if (token) authHeaders.Authorization = `Bearer ${token}`;
      const remaining = Math.max(1, budget - (Date.now() - startedAt));
      return readFleetClusters(request, {
        fetchFn: (path, init) => fetchImpl(`${baseUrl}${path}`, {
          ...(init as RequestInit),
          headers: { ...((init as RequestInit | undefined)?.headers as Record<string, string>), ...authHeaders },
        }),
        timeoutMs: remaining,
      });
    } finally {
      if (timeoutId !== undefined) clearTimeout(timeoutId);
    }
  };
}
