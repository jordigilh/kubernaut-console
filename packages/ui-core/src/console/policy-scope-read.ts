// Console-side adapter for the kubernaut#2584 policy-scope read contract
// (GET /api/v1/console/policies/scope; see #173 and the #164 dependency).
//
// The OpenAPI spec (api/apifrontend/openapi/apifrontend-v1.yaml on kubernaut
// main) is the single source of truth. Unlike the managed-resources envelope
// (snake_case), PolicyScopePage is camelCase (apiVersion, kind, observedAt,
// nextCursor) — each envelope is validated strictly against its own shape and
// a mismatch fails closed as unavailable. The envelope carries no `source`
// member: provenance is observedAt/freshness/completeness from the wire only.
//
// The client never special-cases non-local clusters: the server owns
// 403 forbidden (non-local namespace-list SAR denial) and state-only
// unavailable (non-local policy-scope listing is unsupported this release).
// `cluster_id` is optional on the request (DD-AF-022 v2, #263 /
// kubernaut#2796): absent or empty addresses the hub cluster, which has no
// name and no token; local mode omits the parameter entirely. This adapter
// never retries, caches, or falls back.

import type { FetchFn } from "../providers/config";
import type { ReadStatus } from "./foundation";
import { wireResource, type ManagedResourceRecord } from "./resources-read";
import { createConsoleApiClient, consoleApiGet, type ConsoleGetPath, type ConsoleGetQuery } from "./rest-client/client";
import { isValidRFC3339Timestamp } from "../lib/rfc3339";

export const POLICY_SCOPE_PATH = "/api/v1/console/policies/scope";

// Compile-time pin: the exported path literal must exist verbatim in the
// generated OAS contract (oas/apifrontend-v1.yaml); a renamed upstream route
// fails the build here.
const PATH = POLICY_SCOPE_PATH satisfies ConsoleGetPath;

/** Server-emitted projection states (OpenAPI ConsoleReadState). */
type ConsoleWireState = "success" | "empty" | "partial" | "stale" | "unavailable" | "forbidden" | "not_found";

const WIRE_STATES: readonly ConsoleWireState[] = ["success", "empty", "partial", "stale", "unavailable", "forbidden", "not_found"];

const POLICY_TYPES = ["aiAnalysis", "signalProcessing"] as const;
const POLICY_CONFIG_KEYS = ["approval.rego", "policy.rego"] as const;
const EVALUATION_SOURCES = ["AIAnalysis", "SignalProcessing"] as const;
const REVISION_PATTERN = /^sha256:[0-9a-f]{64}$/;
const MAX_HISTORICAL_EVALUATIONS = 20;
const MAX_MATCHED_RULES = 16;
const MAX_MATCHED_RULE_LENGTH = 128;

export interface PolicyThresholdRecord {
  value: number;
  source: string;
  kind: string;
}

export interface PolicyMetadataRecord {
  type: string;
  configMapName: string;
  configMapKey: string;
  revision: string;
  threshold: PolicyThresholdRecord | undefined;
}

export interface HistoricalEvaluationRecord {
  source: string;
  observedAt: string;
  policyHash: string | undefined;
  matchedRules: readonly string[];
  decision: string | undefined;
}

export interface PolicyScopeItemRecord {
  id: string;
  resource: ManagedResourceRecord;
  currentPolicies: readonly PolicyMetadataRecord[];
  historicalEvaluations: readonly HistoricalEvaluationRecord[] | undefined;
  inventoryLink: string;
}

export interface PolicyScopeListData {
  items: readonly PolicyScopeItemRecord[];
  observedAt: string;
  freshness: { state: string; asOf: string };
  completeness: string;
}

export interface PolicyScopeRequest {
  /** Fleet cluster selection; absent or empty addresses the hub (#263). */
  clusterId?: string;
  cursor?: string;
  limit?: number;
}

export interface PolicyScopeReadOutcome {
  status: ReadStatus;
  message?: string;
  data?: PolicyScopeListData;
  nextCursor?: string;
}

const DEFAULT_POLICY_SCOPE_TIMEOUT_MS = 10_000;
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

function wireThreshold(value: unknown): PolicyThresholdRecord | null {
  // PolicyThreshold on the wire: { value: number in (0,1], source:
  // "runtime-config", kind: "rego-approval" } — anything else is not this
  // contract and fails closed.
  if (!isRecord(value)) return null;
  const { value: thresholdValue, source, kind } = value;
  if (typeof thresholdValue !== "number" || !Number.isFinite(thresholdValue) || thresholdValue <= 0 || thresholdValue > 1) return null;
  if (source !== "runtime-config") return null;
  if (kind !== "rego-approval") return null;
  return { value: thresholdValue, source, kind };
}

function wirePolicyMetadata(value: unknown): PolicyMetadataRecord | null {
  if (!isRecord(value)) return null;
  const { type, configMapName, configMapKey, revision, threshold } = value;
  if (typeof type !== "string" || !POLICY_TYPES.includes(type as (typeof POLICY_TYPES)[number])) return null;
  if (typeof configMapName !== "string" || configMapName.trim() === "") return null;
  if (typeof configMapKey !== "string" || !POLICY_CONFIG_KEYS.includes(configMapKey as (typeof POLICY_CONFIG_KEYS)[number])) return null;
  if (typeof revision !== "string" || !REVISION_PATTERN.test(revision)) return null;
  let parsedThreshold: PolicyThresholdRecord | undefined;
  if (threshold !== undefined) {
    const wired = wireThreshold(threshold);
    if (wired === null) return null;
    parsedThreshold = wired;
  }
  return { type, configMapName, configMapKey, revision, threshold: parsedThreshold };
}

function wireHistoricalEvaluation(value: unknown): HistoricalEvaluationRecord | null {
  if (!isRecord(value)) return null;
  const { source, observedAt, policyHash, matchedRules, decision } = value;
  if (typeof source !== "string" || !EVALUATION_SOURCES.includes(source as (typeof EVALUATION_SOURCES)[number])) return null;
  if (typeof observedAt !== "string" || !isValidRFC3339Timestamp(observedAt)) return null;
  if (policyHash !== undefined && typeof policyHash !== "string") return null;
  if (decision !== undefined && typeof decision !== "string") return null;
  if (matchedRules !== undefined) {
    if (!Array.isArray(matchedRules) || matchedRules.length > MAX_MATCHED_RULES) return null;
    for (const rule of matchedRules) {
      if (typeof rule !== "string" || rule.length > MAX_MATCHED_RULE_LENGTH) return null;
    }
  }
  return { source, observedAt, policyHash: optionalString(policyHash), matchedRules: (matchedRules as string[] | undefined) ?? [], decision: optionalString(decision) };
}

function wireFreshness(value: unknown): { state: string; asOf: string } | null {
  if (!isRecord(value)) return null;
  const { state, as_of } = value;
  if (typeof state !== "string" || (state !== "fresh" && state !== "stale")) return null;
  if (typeof as_of !== "string" || !isValidRFC3339Timestamp(as_of)) return null;
  return { state, asOf: as_of };
}

function wirePolicyScopeItem(value: unknown): PolicyScopeItemRecord | null {
  if (!isRecord(value)) return null;
  const { id, resource, currentPolicies, historicalEvaluations, inventoryLink } = value;
  if (typeof id !== "string" || id.trim() === "") return null;
  const parsedResource = wireResource(resource);
  if (parsedResource === null) return null;
  // The spec puts no minItems on currentPolicies; an empty array is a valid
  // server answer (no current policy metadata) and renders honestly.
  if (!Array.isArray(currentPolicies)) return null;
  const policies: PolicyMetadataRecord[] = [];
  for (const item of currentPolicies) {
    const policy = wirePolicyMetadata(item);
    if (policy === null) return null;
    policies.push(policy);
  }
  let evaluations: HistoricalEvaluationRecord[] | undefined;
  if (historicalEvaluations !== undefined) {
    if (!Array.isArray(historicalEvaluations) || historicalEvaluations.length > MAX_HISTORICAL_EVALUATIONS) return null;
    evaluations = [];
    for (const item of historicalEvaluations) {
      const evaluation = wireHistoricalEvaluation(item);
      if (evaluation === null) return null;
      evaluations.push(evaluation);
    }
  }
  if (typeof inventoryLink !== "string" || inventoryLink.trim() === "") return null;
  return { id, resource: parsedResource, currentPolicies: policies, historicalEvaluations: evaluations, inventoryLink };
}

function outcome(status: ReadStatus, message?: string, data?: PolicyScopeListData, nextCursor?: string): PolicyScopeReadOutcome {
  return { status, message, data, nextCursor };
}

/**
 * Read the policy-scope projection through the #2584/#263 contract. The
 * caller supplies the fetch function (the host wraps its own auth seam) and
 * either a non-empty clusterId (fleet routing) or none at all (the hub) —
 * this adapter never defaults one. It never retries, caches, or falls back;
 * a failed read is an honest fail-closed read state.
 */
export async function readPolicyScope(
  request: PolicyScopeRequest,
  options: { fetchFn?: FetchFn; timeoutMs?: number } = {},
): Promise<PolicyScopeReadOutcome> {
  // A present-but-blank clusterId (e.g. whitespace) is neither a valid fleet
  // selection nor the honest hub omission: it fails closed rather than being
  // silently rerouted to the hub.
  if (request.clusterId !== undefined && request.clusterId !== "" && request.clusterId.trim() === "") {
    return outcome("missing", "A cluster context is required for the policy-scope read.");
  }
  // Generated, schema-typed query surface (SI-10): absent keys stay absent —
  // the generated client skips undefined values, and the ratified D2 contract
  // makes a supplied-but-empty value a 400. Absent or empty clusterId is the
  // hub (DD-AF-022 v2): the parameter is omitted entirely, never sent as an
  // empty value. Key order preserves the contract's canonical
  // cluster_id, cursor, limit ordering on the wire.
  const query: ConsoleGetQuery<typeof PATH> = {};
  if (request.clusterId !== undefined && request.clusterId !== "") query.cluster_id = request.clusterId;
  if (request.cursor !== undefined) query.cursor = request.cursor;
  if (request.limit !== undefined) query.limit = Math.min(Math.max(1, request.limit), MAX_LIMIT);
  const controller = new AbortController();
  const timeoutMs = Math.max(1, options.timeoutMs ?? DEFAULT_POLICY_SCOPE_TIMEOUT_MS);
  let timeoutId: ReturnType<typeof setTimeout> | undefined;
  let timedOut = false;
  const timeoutError = new Error("Policy-scope read timed out");
  const deadline = new Promise<never>((_, reject) => {
    timeoutId = setTimeout(() => {
      timedOut = true;
      controller.abort();
      reject(timeoutError);
    }, timeoutMs);
  });
  // Generated client (DD-API-001) over the pinned spec; the whole call is
  // raced against the deadline and the 200 body is read strictly below.
  const client = createConsoleApiClient({ fetchImpl: options.fetchFn });
  try {
    let read: { response: Response; errorBody: unknown };
    try {
      // The losing promise gets a noop catch so a late rejection after the
      // (rejecting) deadline wins can never surface as unhandled (#424
      // sibling sweep — the canonical form is family-wide, not site-scoped).
      const requestPromise = consoleApiGet(client, PATH, {
        params: Object.keys(query).length > 0 ? { query } : undefined,
        headers: { Accept: "application/json" },
        credentials: "same-origin",
        cache: "no-store",
        signal: controller.signal,
      });
      requestPromise.catch(() => undefined);
      read = await Promise.race([requestPromise, deadline]);
    } catch {
      return outcome("unavailable", timedOut ? "Policy-scope read timed out." : "Policy-scope read failed.");
    }
    const { response, errorBody } = read;

    if (response.status === 401) {
      return outcome("forbidden", "Authentication required.");
    }
    if (response.status === 403) {
      return outcome("forbidden", errorState(errorBody).message ?? "Access denied.");
    }
    if (response.status === 400) {
      return outcome("unavailable", "The policy-scope read rejected the request.");
    }
    if (response.status === 503) {
      return outcome("unavailable", errorState(errorBody).message ?? "Policy-scope read unavailable.");
    }
    if (response.status !== 200) {
      return outcome("unavailable", `Policy-scope read returned HTTP ${response.status}.`);
    }

    // The losing promise gets a noop catch (#424 sibling sweep); the
    // `.catch(() => null)` on the race maps its rejections — the
    // deadline's (a body-read timeout) or an early json failure — to null,
    // where the timedOut ternary keeps a timeout honest (#434; mirrors the
    // #432 clusters-read fix and the policy-context sibling).
    const jsonPromise = response.json();
    jsonPromise.catch(() => undefined);
    const body: unknown = await Promise.race([jsonPromise, deadline]).catch(() => null);
    if (!isRecord(body)) {
      // A body read that crosses the deadline reports the honest timeout,
      // not a generic invalid-response message (#434).
      return outcome(
        "unavailable",
        timedOut ? "Policy-scope read timed out." : "Policy-scope read returned an invalid response.",
      );
    }
    // camelCase envelope with pinned apiVersion/kind consts; anything else is
    // not this contract and fails closed.
    if (body.apiVersion !== "console.kubernaut.ai/v1" || body.kind !== "PolicyScopeList") {
      return outcome("unavailable", "Policy-scope read returned an invalid response.");
    }
    if (typeof body.state !== "string" || !WIRE_STATES.includes(body.state as ConsoleWireState)) {
      return outcome("unavailable", "Policy-scope read returned an invalid response.");
    }
    if (typeof body.observedAt !== "string" || !isValidRFC3339Timestamp(body.observedAt)) {
      return outcome("unavailable", "Policy-scope read returned an invalid response.");
    }
    const freshness = wireFreshness(body.freshness);
    if (freshness === null) {
      return outcome("unavailable", "Policy-scope read returned an invalid response.");
    }
    if (body.completeness !== "complete" && body.completeness !== "partial") {
      return outcome("unavailable", "Policy-scope read returned an invalid response.");
    }
    let wireItems: unknown[] | undefined;
    if (body.items !== undefined) {
      if (!Array.isArray(body.items)) return outcome("unavailable", "Policy-scope read returned an invalid response.");
      wireItems = body.items;
    }
    if (body.nextCursor !== undefined && typeof body.nextCursor !== "string") {
      return outcome("unavailable", "Policy-scope read returned an invalid response.");
    }
    const invalid = outcome("unavailable", "Policy-scope read returned an invalid response.");

    // A 200 body may carry a non-success projection state; map it directly
    // and withhold data.
    const stateOnly: Partial<Record<ConsoleWireState, ReadStatus>> = {
      unavailable: "unavailable",
      forbidden: "forbidden",
      not_found: "missing",
    };
    const stateOnlyStatus = stateOnly[body.state as ConsoleWireState];
    if (stateOnlyStatus !== undefined) {
      return outcome(stateOnlyStatus, `Policy-scope read returned ${(body.state as string).replace("_", " ")}.`);
    }

    let items: PolicyScopeItemRecord[] | undefined;
    if (wireItems !== undefined) {
      items = [];
      for (const item of wireItems) {
        const parsed = wirePolicyScopeItem(item);
        if (parsed === null) return invalid;
        items.push(parsed);
      }
    }

    if (body.state === "empty" || items === undefined || items.length === 0) {
      if (body.state === "empty" && items !== undefined && items.length > 0) {
        return invalid;
      }
      // A partial/stale page with no items keeps its honest data-incomplete
      // label instead of downgrading to empty.
      const status: ReadStatus = body.state === "partial" ? "partial" : body.state === "stale" ? "stale" : "empty";
      return outcome(status, undefined, { items: [], observedAt: body.observedAt, freshness, completeness: body.completeness });
    }
    const status: ReadStatus = body.state === "partial" ? "partial" : body.state === "stale" ? "stale" : "ready";
    return outcome(status, undefined, { items, observedAt: body.observedAt, freshness, completeness: body.completeness }, optionalString(body.nextCursor));
  } finally {
    if (timeoutId !== undefined) clearTimeout(timeoutId);
  }
}

// The PolicyScopeItem embeds the same ManagedResource wire schema as the
// managed-resources contract; the strict parser in resources-read.ts is
// reused so both adapters fail closed independently but consistently.

export interface PolicyScopeReadFactoryOptions {
  /** Host auth boundary; an empty token omits the Authorization header. */
  getToken?: () => Promise<string> | string;
  fetchImpl?: FetchFn;
  baseUrl?: string;
  /** Total budget across token acquisition and the read; default 10s. */
  timeoutMs?: number;
}

/**
 * Host wiring factory for the #173 scope-policy screen: wraps readPolicyScope
 * with the host auth seam and returns a referentially stable reader. Until
 * the upstream endpoint deploys, reads fail closed to an honest unavailable
 * state — never a fixture fallback.
 */
export function createPolicyScopeRead({ getToken, fetchImpl = globalThis.fetch.bind(globalThis), baseUrl = "", timeoutMs }: PolicyScopeReadFactoryOptions = {}): (request: PolicyScopeRequest) => Promise<PolicyScopeReadOutcome> {
  const budget = Math.max(1, timeoutMs ?? DEFAULT_POLICY_SCOPE_TIMEOUT_MS);
  return async (request) => {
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
            return outcome("unavailable", "Policy-scope read timed out.");
          }
          return outcome("forbidden", "Authentication is required for the policy-scope read.");
        }
        if (acquired === null || overdue()) {
          return outcome("unavailable", "Policy-scope read timed out.");
        }
        token = acquired;
      }
      if (overdue()) {
        return outcome("unavailable", "Policy-scope read timed out.");
      }
      const authHeaders: Record<string, string> = {};
      if (token) authHeaders.Authorization = `Bearer ${token}`;
      const remaining = Math.max(1, budget - (Date.now() - startedAt));
      return readPolicyScope(request, {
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
