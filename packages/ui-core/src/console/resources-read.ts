// Console-side adapter for the kubernaut#2584 managed-resource inventory read
// contract (merged upstream; see #172 and the #164 dependency).
//
// The OpenAPI spec (api/apifrontend/openapi/apifrontend-v1.yaml on kubernaut
// main) is the single source of truth; this module maps its snake_case wire
// shape onto typed console records and its fail-closed error semantics onto
// the console read states. Differences from the clusters (#2750) contract are
// deliberate and verified against the spec:
//   - the list envelope has no `source` member: provenance is
//     observed_at/freshness/completeness from the wire only, never a
//     synthesized server source;
//   - the detail 200 body is a bare ManagedResource record (no envelope, no
//     observed_at/freshness), so detail validates the record shape strictly
//     and renders no read-time provenance;
//   - `cluster_id` is optional on every request (DD-AF-022 v2, #263 /
//     kubernaut#2796): absent or empty addresses the hub cluster, which has
//     no name and no token. The caller (the page) owns the topology gate
//     and never defaults an absent cluster to a named one — local mode
//     omits the parameter entirely rather than sending `cluster_id=local`.
//
// The wire shape is validated strictly: a malformed or unexpected body fails
// closed as unavailable, never as ready-with-partial-data. The client never
// special-cases non-local clusters — the server owns 403 forbidden (non-local
// namespace-list SAR denial) and state-only unavailable (FMC unconfigured).
// This adapter never retries, caches, or falls back.

import type { FetchFn } from "../providers/config";
import type { ReadStatus } from "./foundation";
import { createConsoleApiClient, consoleApiGet, type ConsoleGetPath, type ConsoleGetQuery } from "./rest-client/client";
import { validRouteParameter } from "./routes";
import { isValidRFC3339Timestamp } from "../lib/rfc3339";

export const MANAGED_RESOURCES_PATH = "/api/v1/console/inventory/managed-resources";

// Generated path literals (DD-API-001): both must exist verbatim in the
// pinned OAS contract; a renamed upstream route fails the build here.
const LIST_PATH = MANAGED_RESOURCES_PATH satisfies ConsoleGetPath;
const DETAIL_PATH = "/api/v1/console/inventory/managed-resources/{resourceID}" satisfies ConsoleGetPath;

/** Server-emitted projection states (OpenAPI ConsoleReadState). */
type ConsoleWireState = "success" | "empty" | "partial" | "stale" | "unavailable" | "forbidden" | "not_found";

const WIRE_STATES: readonly ConsoleWireState[] = ["success", "empty", "partial", "stale", "unavailable", "forbidden", "not_found"];

const SCOPE_LABEL_VALUES = ["true", "false", "absent", "invalid"] as const;
const SCOPE_SOURCES = ["resource-label", "namespace-label", "none", "unavailable"] as const;

export interface ManagedScopeRecord {
  included: boolean;
  resourceLabel: string;
  namespaceLabel: string;
  source: string;
  clusterScoped: boolean;
}

export interface ManagedResourceRecord {
  id: string;
  /** Fleet cluster name; undefined on hub-served records (the hub has no name — #263 / DD-AF-022 v2). */
  clusterId: string | undefined;
  group: string;
  version: string;
  kind: string;
  namespace: string | undefined;
  name: string;
  scope: ManagedScopeRecord;
}

export type ResourcesRequest =
  | { kind: "list"; clusterId?: string; cursor?: string; limit?: number }
  | { kind: "detail"; clusterId?: string; resourceId: string };

export interface ResourcesListData {
  kind: "list";
  resources: readonly ManagedResourceRecord[];
  observedAt: string;
  freshness: { state: string; asOf: string };
  completeness: string;
}

export type ResourcesReadData = ResourcesListData | { kind: "detail"; record: ManagedResourceRecord };

export interface ResourcesReadOutcome {
  status: ReadStatus;
  message?: string;
  /** Present for list ready/empty/partial/stale and detail ready. */
  data?: ResourcesReadData;
  /** Forward continuation token from a list page; the only paging mechanism. */
  nextCursor?: string;
}

const DEFAULT_RESOURCES_TIMEOUT_MS = 10_000;
const MAX_LIMIT = 100;

// #439 fold: this file's shape-only RFC3339_PATTERN folds onto the canonical
// isValidRFC3339Timestamp (lib/rfc3339.ts). Acceptance flips, all fail-closed
// and probed 2026-12-23 (Node 26/V8): hour 24, minute/second 60 incl. leap
// seconds, out-of-range offsets and impossible calendars (the native parse
// silently rolled them pre-fold). The permissive-but-real forms (space
// separator, lowercase t/z, -00:00) stay accepted — the family-wide
// disposition in rfc3339.ts's header.

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function errorState(body: unknown): { state?: string; message?: string } {
  if (!isRecord(body)) return {};
  return {
    state: typeof body.state === "string" ? body.state : undefined,
    message: typeof body.message === "string" ? body.message : undefined,
  };
}

function optionalString(value: unknown): string | undefined {
  return typeof value === "string" && value !== "" ? value : undefined;
}

function wireScope(value: unknown): ManagedScopeRecord | null {
  if (!isRecord(value)) return null;
  const { included, resource_label, namespace_label, source, cluster_scoped } = value;
  if (typeof included !== "boolean") return null;
  if (typeof resource_label !== "string" || !SCOPE_LABEL_VALUES.includes(resource_label as (typeof SCOPE_LABEL_VALUES)[number])) return null;
  if (typeof namespace_label !== "string" || !SCOPE_LABEL_VALUES.includes(namespace_label as (typeof SCOPE_LABEL_VALUES)[number])) return null;
  if (typeof source !== "string" || !SCOPE_SOURCES.includes(source as (typeof SCOPE_SOURCES)[number])) return null;
  if (typeof cluster_scoped !== "boolean") return null;
  return { included, resourceLabel: resource_label, namespaceLabel: namespace_label, source, clusterScoped: cluster_scoped };
}

/**
 * Strict wire parser for the ManagedResource schema, shared with the
 * policy-scope adapter (PolicyScopeItem embeds the same schema). Returns null
 * for any malformed shape; callers fail closed.
 *
 * #263 / DD-AF-022 v2 (verified against merged kubernaut main, #2796): the
 * field is required on the wire, but hub-served records carry an empty
 * `cluster_id` — the hub has no name. An empty value maps to
 * `clusterId: undefined` (hub record); a non-empty value is a fleet cluster
 * name. An absent or non-string value is not this contract and fails closed.
 *
 * #337 identity gate: a served id that cannot compose its own detail route
 * segment ("." / ".." — the values formatConsoleRoute throws on) fails the
 * row closed, mirroring executions-read's wireRow; the list/detail callers
 * map the null to the whole-read unavailable state, never a silent row drop.
 * Exact-match on the raw id (the formatter's own test): a padded " .."
 * encodes to one literal segment, round-trips, and stays addressable.
 */
export function wireResource(item: unknown): ManagedResourceRecord | null {
  if (!isRecord(item)) return null;
  const { id, cluster_id, group, version, kind, name, namespace, scope } = item;
  if (typeof id !== "string" || id.trim() === "" || !validRouteParameter(id)) return null;
  if (typeof cluster_id !== "string") return null;
  const clusterId = cluster_id.trim() === "" ? undefined : cluster_id;
  if (typeof group !== "string" || typeof version !== "string" || typeof kind !== "string" || typeof name !== "string") return null;
  if (namespace !== undefined && typeof namespace !== "string") return null;
  const parsedScope = wireScope(scope);
  if (parsedScope === null) return null;
  return { id, clusterId, group, version, kind, namespace: optionalString(namespace), name, scope: parsedScope };
}

function wireFreshness(value: unknown): { state: string; asOf: string } | null {
  if (!isRecord(value)) return null;
  const { state, as_of } = value;
  if (typeof state !== "string" || (state !== "fresh" && state !== "stale")) return null;
  if (typeof as_of !== "string" || !isValidRFC3339Timestamp(as_of)) return null;
  return { state, asOf: as_of };
}

interface ParsedListEnvelope {
  state: ConsoleWireState;
  observedAt: string;
  freshness: { state: string; asOf: string };
  completeness: string;
  items: unknown[] | undefined;
  nextCursor: string | undefined;
}

function parseListEnvelope(body: unknown): ParsedListEnvelope | null {
  if (!isRecord(body)) return null;
  if (typeof body.state !== "string" || !WIRE_STATES.includes(body.state as ConsoleWireState)) return null;
  if (typeof body.observed_at !== "string" || !isValidRFC3339Timestamp(body.observed_at)) return null;
  const freshness = wireFreshness(body.freshness);
  if (freshness === null) return null;
  if (body.completeness !== "complete" && body.completeness !== "partial") return null;
  // Present-but-non-array items is an invalid body (not an omitted field);
  // omitted is legal because the list schema leaves items optional.
  let items: unknown[] | undefined;
  if (body.items !== undefined) {
    if (!Array.isArray(body.items)) return null;
    items = body.items;
  }
  if (body.next_cursor !== undefined && typeof body.next_cursor !== "string") return null;
  return { state: body.state as ConsoleWireState, observedAt: body.observed_at, freshness, completeness: body.completeness, items, nextCursor: optionalString(body.next_cursor) };
}

function outcome(status: ReadStatus, message?: string, data?: ResourcesReadData, nextCursor?: string): ResourcesReadOutcome {
  return { status, message, data, nextCursor };
}

/** Generated, schema-typed query record (SI-10): absent keys stay absent. */
function listQueryRecord(request: { clusterId?: string; cursor?: string; limit?: number }): ConsoleGetQuery<typeof LIST_PATH> {
  const query: ConsoleGetQuery<typeof LIST_PATH> = {};
  // Absent or empty clusterId is the hub (DD-AF-022 v2): the parameter is
  // omitted entirely, never sent as an empty value — the ratifiied D2
  // contract makes a supplied-but-empty value a 400.
  if (request.clusterId !== undefined && request.clusterId !== "") query.cluster_id = request.clusterId;
  if (request.cursor !== undefined) query.cursor = request.cursor;
  if (request.limit !== undefined) query.limit = Math.min(Math.max(1, request.limit), MAX_LIMIT);
  return query;
}

/**
 * Read the managed-resource inventory through the #2584/#263 contract. The
 * caller supplies the fetch function (the host wraps its own auth seam) and
 * either a non-empty clusterId (fleet routing) or none at all (the hub) —
 * this adapter never defaults one. It never retries, caches, or falls back;
 * a failed read is an honest fail-closed read state.
 */
export async function readManagedResources(
  request: ResourcesRequest,
  options: { fetchFn?: FetchFn; timeoutMs?: number } = {},
): Promise<ResourcesReadOutcome> {
  // A present-but-blank clusterId (e.g. whitespace) is neither a valid fleet
  // selection nor the honest hub omission: it fails closed rather than being
  // silently rerouted to the hub.
  if (request.clusterId !== undefined && request.clusterId !== "" && request.clusterId.trim() === "") {
    return outcome("missing", "A cluster context is required for the managed-resource read.");
  }
  const listQuery = listQueryRecord(request);
  // Detail carries only the fleet routing key — generated-typed against the
  // DETAIL route's own (narrower) query surface, so a cursor/limit can never
  // reach a detail URL by type error.
  const detailQuery: ConsoleGetQuery<typeof DETAIL_PATH> = {};
  if (request.clusterId !== undefined && request.clusterId !== "") detailQuery.cluster_id = request.clusterId;
  const controller = new AbortController();
  const timeoutMs = Math.max(1, options.timeoutMs ?? DEFAULT_RESOURCES_TIMEOUT_MS);
  let timeoutId: ReturnType<typeof setTimeout> | undefined;
  let timedOut = false;
  const timeoutError = new Error("Managed-resource read timed out");
  const deadline = new Promise<never>((_, reject) => {
    timeoutId = setTimeout(() => {
      timedOut = true;
      controller.abort();
      reject(timeoutError);
    }, timeoutMs);
  });
  // Generated client (DD-API-001) over the pinned spec; the whole call is
  // raced against the deadline and the 200 body is validated strictly below.
  const client = createConsoleApiClient({ fetchImpl: options.fetchFn });
  try {
    let read: { response: Response; errorBody: unknown };
    try {
      // The losing promise gets a noop catch so a late rejection after the
      // (rejecting) deadline wins can never surface as unhandled (#424
      // sibling sweep — the canonical form is family-wide, not site-scoped).
      const requestPromise =
        request.kind === "list"
          ? consoleApiGet(client, LIST_PATH, {
              params: Object.keys(listQuery).length > 0 ? { query: listQuery } : undefined,
              headers: { Accept: "application/json" },
              credentials: "same-origin",
              cache: "no-store",
              signal: controller.signal,
            })
          : consoleApiGet(client, DETAIL_PATH, {
              params: {
                path: { resourceID: request.resourceId },
                ...(Object.keys(detailQuery).length > 0 ? { query: detailQuery } : {}),
              },
              headers: { Accept: "application/json" },
              credentials: "same-origin",
              cache: "no-store",
              signal: controller.signal,
            });
      requestPromise.catch(() => undefined);
      read = await Promise.race([requestPromise, deadline]);
    } catch {
      return outcome("unavailable", timedOut ? "Managed-resource read timed out." : "Managed-resource read failed.");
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
        return outcome("missing", errorState(errorBody).message ?? "Resource not found or out of scope.");
      }
      return outcome("unavailable", "The managed-resource read is not available.");
    }
    if (response.status === 400) {
      if (request.kind === "detail") return outcome("missing", "Invalid resource reference.");
      return outcome("unavailable", "The managed-resource read rejected the request.");
    }
    if (response.status === 503) {
      return outcome("unavailable", errorState(errorBody).message ?? "Managed-resource read unavailable.");
    }
    if (response.status !== 200) {
      return outcome("unavailable", `Managed-resource read returned HTTP ${response.status}.`);
    }

    // The losing promise gets a noop catch (#424 sibling sweep); the
    // `.catch(() => null)` on the race maps its rejections — the
    // deadline's (a body-read timeout) or an early json failure — to the
    // null → invalid-response arms below, where the timedOut ternary keeps
    // a timeout honest (#434; mirrors the #432 clusters-read fix and the
    // policy-context sibling).
    const jsonPromise = response.json();
    jsonPromise.catch(() => undefined);
    const body: unknown = await Promise.race([jsonPromise, deadline]).catch(() => null);

    if (request.kind === "detail") {
      // The detail 200 body is a bare ManagedResource record — no envelope,
      // no observed_at/freshness. An envelope-shaped body is invalid.
      const record = wireResource(body);
      if (record === null) {
        // A body read that crosses the deadline reports the honest timeout,
        // not a generic invalid-response message (#434).
        return outcome(
          "unavailable",
          timedOut ? "Managed-resource read timed out." : "Managed-resource read returned an invalid response.",
        );
      }
      return outcome("ready", undefined, { kind: "detail", record });
    }

    const envelope = parseListEnvelope(body);
    if (envelope === null) {
      // Same honesty as the detail arm (#434).
      return outcome(
        "unavailable",
        timedOut ? "Managed-resource read timed out." : "Managed-resource read returned an invalid response.",
      );
    }
    const invalid = outcome("unavailable", "Managed-resource read returned an invalid response.");

    // A 200 body may carry a non-success projection state (the shared
    // ConsoleReadState vocabulary); map it directly and withhold data.
    const stateOnly: Partial<Record<ConsoleWireState, ReadStatus>> = {
      unavailable: "unavailable",
      forbidden: "forbidden",
      not_found: "missing",
    };
    const stateOnlyStatus = stateOnly[envelope.state];
    if (stateOnlyStatus !== undefined) {
      return outcome(stateOnlyStatus, `Managed-resource read returned ${envelope.state.replace("_", " ")}.`);
    }

    let resources: ManagedResourceRecord[] | undefined;
    if (envelope.items !== undefined) {
      resources = [];
      for (const item of envelope.items) {
        const resource = wireResource(item);
        if (resource === null) return invalid;
        resources.push(resource);
      }
    }

    if (envelope.state === "empty" || resources === undefined || resources.length === 0) {
      // An empty state is the honest successful-empty; an omitted items array
      // reads as an empty page. An "empty" label contradicting a non-empty
      // payload is an ambiguous body and fails closed rather than trusting
      // the label over the records. A partial/stale page with no items keeps
      // its honest data-incomplete label instead of downgrading to empty.
      if (envelope.state === "empty" && resources !== undefined && resources.length > 0) {
        return invalid;
      }
      const status: ReadStatus = envelope.state === "partial" ? "partial" : envelope.state === "stale" ? "stale" : "empty";
      return outcome(status, undefined, { kind: "list", resources: [], observedAt: envelope.observedAt, freshness: envelope.freshness, completeness: envelope.completeness });
    }
    // partial/stale keep their honest data-bearing states.
    const status: ReadStatus = envelope.state === "partial" ? "partial" : envelope.state === "stale" ? "stale" : "ready";
    return outcome(status, undefined, { kind: "list", resources, observedAt: envelope.observedAt, freshness: envelope.freshness, completeness: envelope.completeness }, envelope.nextCursor);
  } finally {
    if (timeoutId !== undefined) clearTimeout(timeoutId);
  }
}

export interface ResourcesReadFactoryOptions {
  /** Host auth boundary; an empty token omits the Authorization header. */
  getToken?: () => Promise<string> | string;
  fetchImpl?: FetchFn;
  baseUrl?: string;
  /** Total budget across token acquisition and the read; default 10s. */
  timeoutMs?: number;
}

/**
 * Host wiring factory for the #172 Managed Resources page: wraps
 * readManagedResources with the host auth seam (Bearer token when the
 * deployment uses one; oauth2-proxy mode injects headers instead) and returns
 * a referentially stable reader. Until the upstream endpoint deploys, reads
 * fail closed to an honest unavailable state — never a fixture fallback.
 */
export function createManagedResourcesRead({ getToken, fetchImpl = globalThis.fetch.bind(globalThis), baseUrl = "", timeoutMs }: ResourcesReadFactoryOptions = {}): (request: ResourcesRequest) => Promise<ResourcesReadOutcome> {
  const budget = Math.max(1, timeoutMs ?? DEFAULT_RESOURCES_TIMEOUT_MS);
  return async (request) => {
    // One deadline across token acquisition and the delegated read, matching
    // the clusters factory: a pending token provider leaves the page
    // unavailable, not loading; a rejecting provider stays inside the
    // fail-closed boundary.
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
          // The losing promise gets a noop catch (#424 sibling sweep).
          const tokenPromise = Promise.resolve(getToken());
          tokenPromise.catch(() => undefined);
          acquired = await Promise.race([tokenPromise, deadline]);
        } catch {
          if (overdue()) {
            return outcome("unavailable", "Managed-resource read timed out.");
          }
          return outcome("forbidden", "Authentication is required for the managed-resource read.");
        }
        if (acquired === null || overdue()) {
          return outcome("unavailable", "Managed-resource read timed out.");
        }
        token = acquired;
      }
      if (overdue()) {
        return outcome("unavailable", "Managed-resource read timed out.");
      }
      const authHeaders: Record<string, string> = {};
      if (token) authHeaders.Authorization = `Bearer ${token}`;
      const remaining = Math.max(1, budget - (Date.now() - startedAt));
      return readManagedResources(request, {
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
