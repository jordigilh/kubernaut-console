// Console-side adapter for the kubernaut#2772 policy-context read contract
// (DD-AF-021, merged as kubernaut#2775; GET /api/v1/console/policies/context).
//
// The OpenAPI spec (api/apifrontend/openapi/apifrontend-v1.yaml on kubernaut
// main) is the single source of truth. PolicyContextPage is camelCase
// (apiVersion, kind=PolicyContext, source=policy-configmaps) with exactly two
// engines (aiAnalysis, signalProcessing); each envelope is validated strictly
// against its own shape and a mismatch fails closed as unavailable.
//
// The route is GET-only and accepts no query parameters: any parameter is a
// 400 server-side. This adapter never appends parameters and never retries,
// caches, or falls back. Visibility is persona-scoped by the
// kubernaut_read_policy_context capability, not per-user (DD-AF-021 accepted
// risk until kubernaut#2600); the screen copy owns that honesty, not this
// adapter.

import type { FetchFn } from "../providers/config";
import { AuthenticationUnavailableError } from "../providers/auth";
import type { ReadStatus } from "./foundation";
import { createConsoleApiClient, consoleApiGet, type ConsoleGetPath } from "./rest-client/client";

export const POLICY_CONTEXT_PATH = "/api/v1/console/policies/context";

// Compile-time pin: the exported path literal must exist verbatim in the
// generated OAS contract (oas/apifrontend-v1.yaml); a renamed upstream route
// fails the build here, not at runtime.
const PATH = POLICY_CONTEXT_PATH satisfies ConsoleGetPath;

/** Server-emitted projection states (OpenAPI ConsoleReadState). */
type ConsoleWireState = "success" | "empty" | "partial" | "stale" | "unavailable" | "forbidden" | "not_found";

const WIRE_STATES: readonly ConsoleWireState[] = ["success", "empty", "partial", "stale", "unavailable", "forbidden", "not_found"];

const ENGINE_TYPES = ["aiAnalysis", "signalProcessing"] as const;
const REVISION_PATTERN = /^sha256:[0-9a-f]{64}$/;
const UPDATED_AT_SOURCES = ["managedFields", "creationTimestamp"] as const;
const HEALTH_STATUSES = ["healthy", "degraded", "unknown"] as const;
const EVALUATION_SOURCES = ["AIAnalysis", "SignalProcessing"] as const;
const MAX_RECENT_EVALUATIONS = 20;
const MAX_MATCHED_RULES = 16;
const MAX_MATCHED_RULE_LENGTH = 128;
const MAX_HEALTH_SOURCE_LENGTH = 128;
const MAX_CASE_ID_LENGTH = 253;
/** Frozen disclosure cap: Rego source text is capped at 64 KiB per engine. */
const MAX_SOURCE_LENGTH = 64 * 1024;

export interface PolicyContextThresholdRecord {
  value: number;
  source: string;
  kind: string;
}

export interface PolicyEngineHealthRecord {
  status: string;
  source: string;
  observedAt: string | undefined;
}

export interface PolicyContextEvaluationRecord {
  source: string;
  observedAt: string;
  policyHash: string | undefined;
  matchedRules: readonly string[];
  decision: string | undefined;
  caseId: string | undefined;
  caseLink: string | undefined;
}

export interface PolicyEngineContextRecord {
  type: string;
  configMapName: string;
  configMapKey: string;
  revision: string;
  revisionSource: string;
  updatedAt: string | undefined;
  updatedAtSource: string | undefined;
  threshold: PolicyContextThresholdRecord | undefined;
  health: PolicyEngineHealthRecord;
  /** Read-only Rego source text, already capped server-side (64 KiB). */
  source: string;
  sourceTruncated: boolean;
  recentEvaluations: readonly PolicyContextEvaluationRecord[];
}

export interface PolicyContextData {
  engines: readonly PolicyEngineContextRecord[];
  observedAt: string;
  freshness: { state: string; asOf: string };
  completeness: string;
}

export interface PolicyContextReadOutcome {
  status: ReadStatus;
  message?: string;
  data?: PolicyContextData;
}

const DEFAULT_POLICY_CONTEXT_TIMEOUT_MS = 10_000;

/** RFC 3339 date-time, lenient on case and optional fractional seconds. */
const RFC3339_PATTERN = /^\d{4}-\d{2}-\d{2}[Tt ]\d{2}:\d{2}:\d{2}(\.\d+)?([Zz]|[+-]\d{2}:\d{2})$/;

/**
 * RFC 3339 timestamp with semantic calendar/clock validation: the syntax
 * pattern above stays lenient (space separator, lowercase t/z — the
 * repo-wide adapter convention), and this check rejects values the pattern
 * alone would accept but no real timestamp can carry: impossible calendar
 * dates (February 30, April 31, February 29 outside leap years), hours
 * above 23, minutes above 59, seconds above 60 (60 is kept for RFC 3339
 * leap seconds, at any minute — a bounded lenience), and timezone offsets
 * with hours above 23 or minutes above 59. Year 0000 (ISO 8601 1 BCE) and
 * the -00:00 unknown-local-offset are accepted. Native Date parsing is not
 * used: it normalizes impossible dates instead of rejecting them.
 */
function isValidTimestamp(value: string): boolean {
  if (!RFC3339_PATTERN.test(value)) return false;
  const year = Number(value.slice(0, 4));
  const month = Number(value.slice(5, 7));
  const day = Number(value.slice(8, 10));
  const hour = Number(value.slice(11, 13));
  const minute = Number(value.slice(14, 16));
  const second = Number(value.slice(17, 19));
  if (month < 1 || month > 12) return false;
  const leap = (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
  const daysInMonth = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  if (day < 1 || day > daysInMonth[month - 1]) return false;
  if (hour > 23 || minute > 59 || second > 60) return false;
  const tail = value.slice(-6);
  if (tail.startsWith("+") || tail.startsWith("-")) {
    const offsetHour = Number(tail.slice(1, 3));
    const offsetMinute = Number(tail.slice(4, 6));
    if (offsetHour > 23 || offsetMinute > 59) return false;
  }
  return true;
}

/** A uri-reference cannot contain spaces or control characters (RFC 3986). */
function isUriReferenceShape(value: string): boolean {
  for (const character of value) {
    const code = character.charCodeAt(0);
    if (code <= 0x20 || code === 0x7f) return false;
  }
  return true;
}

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

function wireThreshold(value: unknown): PolicyContextThresholdRecord | null {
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

function wireHealth(value: unknown): PolicyEngineHealthRecord | null {
  if (!isRecord(value)) return null;
  const { status, source, observedAt } = value;
  if (typeof status !== "string" || !HEALTH_STATUSES.includes(status as (typeof HEALTH_STATUSES)[number])) return null;
  if (typeof source !== "string" || source === "" || source.length > MAX_HEALTH_SOURCE_LENGTH) return null;
  if (observedAt !== undefined && (typeof observedAt !== "string" || !isValidTimestamp(observedAt))) return null;
  return { status, source, observedAt: optionalString(observedAt) };
}

function wireEvaluation(value: unknown): PolicyContextEvaluationRecord | null {
  if (!isRecord(value)) return null;
  const { source, observedAt, policyHash, matchedRules, decision, caseId, caseLink } = value;
  if (typeof source !== "string" || !EVALUATION_SOURCES.includes(source as (typeof EVALUATION_SOURCES)[number])) return null;
  if (typeof observedAt !== "string" || !isValidTimestamp(observedAt)) return null;
  if (policyHash !== undefined && typeof policyHash !== "string") return null;
  if (decision !== undefined && typeof decision !== "string") return null;
  if (caseId !== undefined && (typeof caseId !== "string" || caseId.length > MAX_CASE_ID_LENGTH)) return null;
  // caseLink is a uri-reference on the wire: a value containing spaces or
  // control characters is not this contract and fails closed.
  if (caseLink !== undefined && (typeof caseLink !== "string" || !isUriReferenceShape(caseLink))) return null;
  if (matchedRules !== undefined) {
    if (!Array.isArray(matchedRules) || matchedRules.length > MAX_MATCHED_RULES) return null;
    for (const rule of matchedRules) {
      if (typeof rule !== "string" || rule.length > MAX_MATCHED_RULE_LENGTH) return null;
    }
  }
  return {
    source,
    observedAt,
    policyHash: optionalString(policyHash),
    matchedRules: (matchedRules as string[] | undefined) ?? [],
    decision: optionalString(decision),
    caseId: optionalString(caseId),
    caseLink: optionalString(caseLink),
  };
}

function wireEngine(value: unknown): PolicyEngineContextRecord | null {
  if (!isRecord(value)) return null;
  const { type, configMapName, configMapKey, revision, revisionSource, updatedAt, updatedAtSource, threshold, health, source, sourceTruncated, recentEvaluations } = value;
  if (typeof type !== "string" || !ENGINE_TYPES.includes(type as (typeof ENGINE_TYPES)[number])) return null;
  if (typeof configMapName !== "string" || configMapName.trim() === "") return null;
  if (typeof configMapKey !== "string" || configMapKey.trim() === "") return null;
  if (typeof revision !== "string" || !REVISION_PATTERN.test(revision)) return null;
  if (revisionSource !== "configMap-content") return null;
  // updatedAt and updatedAtSource come as a pair (both present or both
  // absent); a lone member is not this contract.
  let parsedUpdatedAt: string | undefined;
  let parsedUpdatedAtSource: string | undefined;
  if (updatedAt !== undefined || updatedAtSource !== undefined) {
    if (typeof updatedAt !== "string" || !isValidTimestamp(updatedAt)) return null;
    if (typeof updatedAtSource !== "string" || !UPDATED_AT_SOURCES.includes(updatedAtSource as (typeof UPDATED_AT_SOURCES)[number])) return null;
    parsedUpdatedAt = updatedAt;
    parsedUpdatedAtSource = updatedAtSource;
  }
  // The threshold is an AIAnalysis-only member: present on signalProcessing
  // is not this contract.
  let parsedThreshold: PolicyContextThresholdRecord | undefined;
  if (threshold !== undefined) {
    if (type !== "aiAnalysis") return null;
    const wired = wireThreshold(threshold);
    if (wired === null) return null;
    parsedThreshold = wired;
  }
  const parsedHealth = wireHealth(health);
  if (parsedHealth === null) return null;
  if (typeof source !== "string" || source.length > MAX_SOURCE_LENGTH) return null;
  if (typeof sourceTruncated !== "boolean") return null;
  if (!Array.isArray(recentEvaluations) || recentEvaluations.length > MAX_RECENT_EVALUATIONS) return null;
  const evaluations: PolicyContextEvaluationRecord[] = [];
  for (const item of recentEvaluations) {
    const evaluation = wireEvaluation(item);
    if (evaluation === null) return null;
    evaluations.push(evaluation);
  }
  // SignalProcessing always serves an explicit empty array; a non-empty SP
  // list is not this contract.
  if (type === "signalProcessing" && evaluations.length > 0) return null;
  return { type, configMapName, configMapKey, revision, revisionSource, updatedAt: parsedUpdatedAt, updatedAtSource: parsedUpdatedAtSource, threshold: parsedThreshold, health: parsedHealth, source, sourceTruncated, recentEvaluations: evaluations };
}

function wireFreshness(value: unknown): { state: string; asOf: string } | null {
  if (!isRecord(value)) return null;
  const { state, as_of } = value;
  if (typeof state !== "string" || (state !== "fresh" && state !== "stale")) return null;
  if (typeof as_of !== "string" || !isValidTimestamp(as_of)) return null;
  return { state, asOf: as_of };
}

function outcome(status: ReadStatus, message?: string, data?: PolicyContextData): PolicyContextReadOutcome {
  return { status, message, data };
}

const INVALID = "Policy-context read returned an invalid response.";

/**
 * Read the two-engine policy-context projection through the frozen #2772
 * contract. The caller supplies the fetch function (the host wraps its own
 * auth seam); the request is a bare GET with no query parameters. This
 * adapter never retries, caches, or falls back; a failed read is an honest
 * fail-closed read state.
 */
export async function readPolicyContext(
  options: { fetchFn?: FetchFn; timeoutMs?: number } = {},
): Promise<PolicyContextReadOutcome> {
  const controller = new AbortController();
  const timeoutMs = Math.max(1, options.timeoutMs ?? DEFAULT_POLICY_CONTEXT_TIMEOUT_MS);
  let timeoutId: ReturnType<typeof setTimeout> | undefined;
  let timedOut = false;
  const timeoutError = new Error("Policy-context read timed out");
  const deadline = new Promise<never>((_, reject) => {
    timeoutId = setTimeout(() => {
      timedOut = true;
      controller.abort();
      reject(timeoutError);
    }, timeoutMs);
  });
  // Generated client (DD-API-001): the request goes through openapi-fetch
  // over the pinned spec. The whole call — transport plus any client-side
  // error-body read — is raced against the deadline, and a 200 body is read
  // and validated strictly below; the client never consumes it.
  const client = createConsoleApiClient({ fetchImpl: options.fetchFn });
  try {
    let read: { response: Response; errorBody: unknown };
    try {
      // The losing promise gets a noop catch so a late rejection after the
      // (rejecting) deadline wins can never surface as unhandled (#424
      // sibling sweep — the canonical form is family-wide, not site-scoped).
      const requestPromise = consoleApiGet(client, PATH, {
        headers: { Accept: "application/json" },
        credentials: "same-origin",
        cache: "no-store",
        signal: controller.signal,
      });
      requestPromise.catch(() => undefined);
      read = await Promise.race([requestPromise, deadline]);
    } catch {
      return outcome("unavailable", timedOut ? "Policy-context read timed out." : "Policy-context read failed.");
    }
    const { response, errorBody } = read;
    const errorStateFrom = (): { state?: string; message?: string } => errorState(errorBody);

    if (response.status === 401) {
      return outcome("forbidden", "Authentication required.");
    }
    if (response.status === 403) {
      // An error body read that crosses the deadline reports the honest
      // timeout, not a generic denial message.
      if (timedOut) return outcome("unavailable", "Policy-context read timed out.");
      return outcome("forbidden", errorStateFrom().message ?? "Access denied.");
    }
    if (response.status === 400) {
      // The adapter sends no query parameters; a 400 means the request left
      // this contract. Fail closed without retrying.
      return outcome("unavailable", "The policy-context read rejected the request.");
    }
    if (response.status === 503) {
      if (timedOut) return outcome("unavailable", "Policy-context read timed out.");
      return outcome("unavailable", errorStateFrom().message ?? "Policy-context read unavailable.");
    }
    if (response.status !== 200) {
      return outcome("unavailable", `Policy-context read returned HTTP ${response.status}.`);
    }

    // The losing promise gets a noop catch (#424 sibling sweep); the
    // `.catch(() => null)` on the race maps ANY of its rejections — the
    // deadline's (a body-read timeout) or an early json failure — to null
    // (pre-existing behavior, non-goals freeze; the timedOut arm below
    // keeps the honest timeout message).
    const jsonPromise = response.json();
    jsonPromise.catch(() => undefined);
    const body: unknown = await Promise.race([jsonPromise, deadline]).catch(() => null);
    if (!isRecord(body)) {
      // A body read that crosses the deadline reports the honest timeout,
      // not a generic invalid-response message.
      return outcome("unavailable", timedOut ? "Policy-context read timed out." : INVALID);
    }
    // camelCase envelope with pinned apiVersion/kind/source consts; anything
    // else is not this contract and fails closed.
    if (body.apiVersion !== "console.kubernaut.ai/v1" || body.kind !== "PolicyContext" || body.source !== "policy-configmaps") {
      return outcome("unavailable", INVALID);
    }
    if (typeof body.state !== "string" || !WIRE_STATES.includes(body.state as ConsoleWireState)) {
      return outcome("unavailable", INVALID);
    }
    // A 200 body may carry a server-declared non-success projection state;
    // map it directly and withhold data. The dispatch intentionally precedes
    // the success-only metadata (observedAt/freshness/completeness/engines):
    // a server that declares forbidden/unavailable/not_found is believed
    // about its own state rather than degraded to a generic invalid
    // response. `empty` keeps the full-envelope path below — the frozen
    // single-200 schema requires engines[2], so an empty page still carries
    // the complete envelope and withholds data rather than inventing engines.
    const stateOnly: Partial<Record<ConsoleWireState, ReadStatus>> = {
      unavailable: "unavailable",
      forbidden: "forbidden",
      not_found: "missing",
    };
    const stateOnlyStatus = stateOnly[body.state as ConsoleWireState];
    if (stateOnlyStatus !== undefined) {
      return outcome(stateOnlyStatus, `Policy-context read returned ${(body.state as string).replace("_", " ")}.`);
    }
    if (typeof body.observedAt !== "string" || !isValidTimestamp(body.observedAt)) {
      return outcome("unavailable", INVALID);
    }
    const freshness = wireFreshness(body.freshness);
    if (freshness === null) {
      return outcome("unavailable", INVALID);
    }
    if (body.completeness !== "complete" && body.completeness !== "partial") {
      return outcome("unavailable", INVALID);
    }
    if (!Array.isArray(body.engines) || body.engines.length !== 2) {
      return outcome("unavailable", INVALID);
    }
    const engines: PolicyEngineContextRecord[] = [];
    for (const item of body.engines) {
      const engine = wireEngine(item);
      if (engine === null) return outcome("unavailable", INVALID);
      engines.push(engine);
    }
    // Exactly one engine of each type; duplicates are not this contract.
    const types = engines.map((engine) => engine.type);
    if (types.filter((type) => type === "aiAnalysis").length !== 1 || types.filter((type) => type === "signalProcessing").length !== 1) {
      return outcome("unavailable", INVALID);
    }

    if (body.state === "empty") {
      // The contract requires engines[2], so an empty page cannot honestly
      // carry data; keep the server's empty label without inventing engines.
      return outcome("empty", "Policy-context read returned empty.");
    }
    const status: ReadStatus = body.state === "partial" ? "partial" : body.state === "stale" ? "stale" : "ready";
    return outcome(status, undefined, { engines, observedAt: body.observedAt, freshness, completeness: body.completeness });
  } finally {
    if (timeoutId !== undefined) clearTimeout(timeoutId);
  }
}

export interface PolicyContextReadFactoryOptions {
  /** Host auth boundary; an empty token omits the Authorization header. */
  getToken?: () => Promise<string> | string;
  fetchImpl?: FetchFn;
  baseUrl?: string;
  /** Total budget across token acquisition and the read; default 10s. */
  timeoutMs?: number;
}

/**
 * Host wiring factory for the #173 policy-context screen: wraps
 * readPolicyContext with the host auth seam and returns a referentially
 * stable reader. Where the endpoint or capability is absent, reads fail
 * closed to an honest unavailable/forbidden state — never a fixture
 * fallback.
 */
export function createPolicyContextRead({ getToken, fetchImpl = globalThis.fetch.bind(globalThis), baseUrl = "", timeoutMs }: PolicyContextReadFactoryOptions = {}): () => Promise<PolicyContextReadOutcome> {
  const budget = Math.max(1, timeoutMs ?? DEFAULT_POLICY_CONTEXT_TIMEOUT_MS);
  return async () => {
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
        } catch (error) {
          if (overdue()) {
            return outcome("unavailable", "Policy-context read timed out.");
          }
          // A temporarily unavailable auth dependency is not a denial: the
          // read stays honestly unavailable (retryable), not forbidden.
          if (error instanceof AuthenticationUnavailableError) {
            return outcome("unavailable", "Authentication is temporarily unavailable for the policy-context read.");
          }
          return outcome("forbidden", "Authentication is required for the policy-context read.");
        }
        if (acquired === null || overdue()) {
          return outcome("unavailable", "Policy-context read timed out.");
        }
        token = acquired;
      }
      if (overdue()) {
        return outcome("unavailable", "Policy-context read timed out.");
      }
      const authHeaders: Record<string, string> = {};
      if (token) authHeaders.Authorization = `Bearer ${token}`;
      const remaining = Math.max(1, budget - (Date.now() - startedAt));
      return readPolicyContext({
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
