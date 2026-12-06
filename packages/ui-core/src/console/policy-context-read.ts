// Console-side adapter for the kubernaut#2772 policy-context read contract
// (GET /api/v1/console/policies/context; see kubernaut-console #234 and the
// dependency chain kubernaut#2772 / kubernaut-operator#704).
//
// The frozen OpenAPI spec (api/apifrontend/openapi/apifrontend-v1.yaml on
// kubernaut main, merged as kubernaut PR #2775) is the single source of
// truth. PolicyContextPage is a camelCase envelope like PolicyScopeList, and
// additionally pins a `source: "policy-configmaps"` const. The endpoint is
// GET-only and accepts no query parameters; the two-engine projection is
// cluster-independent, so this adapter has no cluster/topology gate.
//
// The capability is `kubernaut_read_policy_context` (operator PR #705,
// console-reader v1.6) — deliberately distinct from the scope-read
// capability so scope-read holders do not silently gain Rego source
// disclosure. A denial surfaces as AF's state-only 403 envelope.
//
// The client renders the server-issued read states honestly (including
// `empty` and state-only 403/503 bodies on HTTP 200) and never retries,
// caches, synthesizes engine data, or falls back.

import type { FetchFn } from "../providers/config";
import type { ReadStatus } from "./foundation";
import { wireHistoricalEvaluation, wireThreshold, type HistoricalEvaluationRecord, type PolicyThresholdRecord } from "./policy-scope-read";

export const POLICY_CONTEXT_PATH = "/api/v1/console/policies/context";

/** Server-emitted projection states (OpenAPI ConsoleReadState). */
type ConsoleWireState = "success" | "empty" | "partial" | "stale" | "unavailable" | "forbidden" | "not_found";

const WIRE_STATES: readonly ConsoleWireState[] = ["success", "empty", "partial", "stale", "unavailable", "forbidden", "not_found"];

const POLICY_TYPES = ["aiAnalysis", "signalProcessing"] as const;
const REVISION_PATTERN = /^sha256:[0-9a-f]{64}$/;
const MAX_RECENT_EVALUATIONS = 20;
const MAX_CASE_ID_LENGTH = 253;
const MAX_HEALTH_SOURCE_LENGTH = 128;

export interface PolicyEngineHealthRecord {
  status: "healthy" | "degraded" | "unknown";
  /** Persisted field the status was derived from, or `not-recorded`. */
  source: string;
  observedAt: string | undefined;
}

/** HistoricalEvaluation in this contract additionally carries the case link. */
export interface PolicyContextEvaluationRecord extends HistoricalEvaluationRecord {
  caseId: string | undefined;
  caseLink: string | undefined;
}

export interface PolicyEngineContextRecord {
  type: (typeof POLICY_TYPES)[number];
  configMapName: string;
  configMapKey: string;
  revision: string;
  revisionSource: string;
  updatedAt: string | undefined;
  updatedAtSource: "managedFields" | "creationTimestamp" | undefined;
  threshold: PolicyThresholdRecord | undefined;
  health: PolicyEngineHealthRecord;
  /** Read-only Rego source text, capped per engine by the server. */
  source: string;
  sourceTruncated: boolean;
  recentEvaluations: readonly PolicyContextEvaluationRecord[];
}

export interface PolicyContextData {
  engines: readonly PolicyEngineContextRecord[];
  observedAt: string;
  freshness: { state: "fresh" | "stale"; asOf: string };
  completeness: "complete" | "partial";
}

export interface PolicyContextReadOutcome {
  status: ReadStatus;
  message?: string;
  data?: PolicyContextData;
}

const DEFAULT_POLICY_CONTEXT_TIMEOUT_MS = 10_000;

/** RFC 3339 date-time, lenient on case and optional fractional seconds. */
const RFC3339_PATTERN = /^\d{4}-\d{2}-\d{2}[Tt ]\d{2}:\d{2}:\d{2}(\.\d+)?([Zz]|[+-]\d{2}:\d{2})$/;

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

/** A uri-reference cannot contain spaces or control characters (RFC 3986). */
function isUriReferenceShape(value: string): boolean {
  for (const character of value) {
    const code = character.charCodeAt(0);
    if (code <= 0x20 || code === 0x7f) return false;
  }
  return true;
}

function wireRecentEvaluation(value: unknown): PolicyContextEvaluationRecord | null {
  // The shared HistoricalEvaluation parser owns the common fields; this
  // contract adds the remediation correlation (caseId) and the server-issued
  // authorized audit-lifecycle case link. An empty caseId/caseLink carries
  // no record and is treated as absent (optionalString semantics) rather
  // than invalidating the evaluation: the frozen spec sets no minLength on
  // either field, so an empty value is spec-valid. A caseLink that is not a
  // uri-reference shape (spaces or control characters) fails closed.
  const base = wireHistoricalEvaluation(value);
  if (base === null) return null;
  if (!isRecord(value)) return null;
  const { caseId, caseLink } = value;
  if (caseId !== undefined && (typeof caseId !== "string" || caseId.length > MAX_CASE_ID_LENGTH)) return null;
  if (caseLink !== undefined && (typeof caseLink !== "string" || !isUriReferenceShape(caseLink))) return null;
  return { ...base, caseId: optionalString(caseId), caseLink: optionalString(caseLink) };
}

function wireEngineHealth(value: unknown): PolicyEngineHealthRecord | null {
  if (!isRecord(value)) return null;
  const { status, source, observedAt } = value;
  if (status !== "healthy" && status !== "degraded" && status !== "unknown") return null;
  if (typeof source !== "string" || source.length > MAX_HEALTH_SOURCE_LENGTH) return null;
  if (observedAt !== undefined && (typeof observedAt !== "string" || !RFC3339_PATTERN.test(observedAt))) return null;
  return { status, source, observedAt: optionalString(observedAt) };
}

function wireEngineContext(value: unknown): PolicyEngineContextRecord | null {
  if (!isRecord(value)) return null;
  const {
    type, configMapName, configMapKey, revision, revisionSource,
    updatedAt, updatedAtSource, threshold, health, source, sourceTruncated, recentEvaluations,
  } = value;
  if (typeof type !== "string" || !POLICY_TYPES.includes(type as (typeof POLICY_TYPES)[number])) return null;
  if (typeof configMapName !== "string" || configMapName.trim() === "") return null;
  if (typeof configMapKey !== "string" || configMapKey.trim() === "") return null;
  if (typeof revision !== "string" || !REVISION_PATTERN.test(revision)) return null;
  if (revisionSource !== "configMap-content") return null;
  if (updatedAt !== undefined && (typeof updatedAt !== "string" || !RFC3339_PATTERN.test(updatedAt))) return null;
  if (updatedAtSource !== undefined && updatedAtSource !== "managedFields" && updatedAtSource !== "creationTimestamp") return null;
  let parsedThreshold: PolicyThresholdRecord | undefined;
  if (threshold !== undefined) {
    const wired = wireThreshold(threshold);
    if (wired === null) return null;
    parsedThreshold = wired;
  }
  const parsedHealth = wireEngineHealth(health);
  if (parsedHealth === null) return null;
  if (typeof source !== "string") return null;
  if (typeof sourceTruncated !== "boolean") return null;
  if (!Array.isArray(recentEvaluations) || recentEvaluations.length > MAX_RECENT_EVALUATIONS) return null;
  const evaluations: PolicyContextEvaluationRecord[] = [];
  for (const item of recentEvaluations) {
    const evaluation = wireRecentEvaluation(item);
    if (evaluation === null) return null;
    evaluations.push(evaluation);
  }
  return {
    type: type as (typeof POLICY_TYPES)[number],
    configMapName, configMapKey, revision, revisionSource,
    updatedAt: optionalString(updatedAt), updatedAtSource, threshold: parsedThreshold,
    health: parsedHealth, source, sourceTruncated, recentEvaluations: evaluations,
  };
}

function wireFreshness(value: unknown): { state: "fresh" | "stale"; asOf: string } | null {
  if (!isRecord(value)) return null;
  const { state, as_of } = value;
  if (typeof state !== "string" || (state !== "fresh" && state !== "stale")) return null;
  if (typeof as_of !== "string" || !RFC3339_PATTERN.test(as_of)) return null;
  return { state, asOf: as_of };
}

function outcome(status: ReadStatus, message?: string, data?: PolicyContextData): PolicyContextReadOutcome {
  return { status, message, data };
}

/**
 * Read the two-engine policy-context projection through the frozen #2772
 * contract. The caller supplies the fetch function (the host wraps its own
 * auth seam); the read takes no parameters — the endpoint is GET-only with
 * no query parameters and no cluster scope. This adapter never retries,
 * caches, or falls back; a failed read is an honest fail-closed read state.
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
  try {
    let response: Response;
    try {
      response = await Promise.race([
        (options.fetchFn ?? fetch)(POLICY_CONTEXT_PATH, {
          method: "GET",
          headers: { Accept: "application/json" },
          credentials: "same-origin",
          cache: "no-store",
          signal: controller.signal,
        }),
        deadline,
      ]);
    } catch {
      return outcome("unavailable", timedOut ? "Policy-context read timed out." : "Policy-context read failed.");
    }
    const readErrorBody = async (): Promise<unknown> => {
      try {
        return await Promise.race([response.json(), deadline]);
      } catch {
        return undefined;
      }
    };

    if (response.status === 401) {
      return outcome("forbidden", "Authentication required.");
    }
    if (response.status === 403) {
      const body = await readErrorBody();
      if (timedOut) return outcome("unavailable", "Policy-context read timed out.");
      return outcome("forbidden", errorState(body).message ?? "Access denied.");
    }
    if (response.status === 400) {
      return outcome("unavailable", "The policy-context read rejected the request.");
    }
    if (response.status === 503) {
      const body = await readErrorBody();
      if (timedOut) return outcome("unavailable", "Policy-context read timed out.");
      return outcome("unavailable", errorState(body).message ?? "Policy-context read unavailable.");
    }
    if (response.status !== 200) {
      return outcome("unavailable", `Policy-context read returned HTTP ${response.status}.`);
    }

    const body: unknown = await Promise.race([response.json(), deadline]).catch(() => null);
    if (!isRecord(body)) {
      return outcome("unavailable", timedOut ? "Policy-context read timed out." : "Policy-context read returned an invalid response.");
    }
    // camelCase envelope with pinned apiVersion/kind/source consts; anything
    // else is not this contract and fails closed.
    if (body.apiVersion !== "console.kubernaut.ai/v1" || body.kind !== "PolicyContext" || body.source !== "policy-configmaps") {
      return outcome("unavailable", "Policy-context read returned an invalid response.");
    }
    if (typeof body.state !== "string" || !WIRE_STATES.includes(body.state as ConsoleWireState)) {
      return outcome("unavailable", "Policy-context read returned an invalid response.");
    }
    if (typeof body.observedAt !== "string" || !RFC3339_PATTERN.test(body.observedAt)) {
      return outcome("unavailable", "Policy-context read returned an invalid response.");
    }
    const freshness = wireFreshness(body.freshness);
    if (freshness === null) {
      return outcome("unavailable", "Policy-context read returned an invalid response.");
    }
    if (body.completeness !== "complete" && body.completeness !== "partial") {
      return outcome("unavailable", "Policy-context read returned an invalid response.");
    }
    if (!Array.isArray(body.engines) || body.engines.length !== 2) {
      return outcome("unavailable", "Policy-context read returned an invalid response.");
    }
    // The projection is definitionally one AIAnalysis and one SignalProcessing
    // engine; a duplicate type is not the two-engine contract and fails closed.
    const engineTypes = body.engines.map((engine) => (isRecord(engine) ? engine.type : undefined));
    if (engineTypes.filter((type) => type === "aiAnalysis").length !== 1 || engineTypes.filter((type) => type === "signalProcessing").length !== 1) {
      return outcome("unavailable", "Policy-context read returned an invalid response.");
    }

    // A 200 body may carry a non-success projection state; map it directly
    // and withhold data.
    const stateOnly: Partial<Record<ConsoleWireState, ReadStatus>> = {
      unavailable: "unavailable",
      forbidden: "forbidden",
      not_found: "missing",
    };
    const stateOnlyStatus = stateOnly[body.state as ConsoleWireState];
    if (stateOnlyStatus !== undefined) {
      return outcome(stateOnlyStatus, `Policy-context read returned ${(body.state as string).replace("_", " ")}.`);
    }
    if (body.state === "empty") {
      // An empty-declared projection is not engine data; nothing is
      // synthesized to fill it.
      return outcome("empty", "The policy-context projection is empty.");
    }

    const engines: PolicyEngineContextRecord[] = [];
    for (const item of body.engines) {
      const engine = wireEngineContext(item);
      if (engine === null) return outcome("unavailable", "Policy-context read returned an invalid response.");
      engines.push(engine);
    }
    const status: ReadStatus = body.state === "partial" ? "partial" : body.state === "stale" ? "stale" : "ready";
    return outcome(status, undefined, { engines, observedAt: body.observedAt, freshness, completeness: body.completeness });
  } finally {
    if (timeoutId !== undefined) clearTimeout(timeoutId);
  }
}

// PolicyThreshold and HistoricalEvaluation are the same wire schemas as the
// #2584 policy-scope contract; the strict parsers in policy-scope-read.ts are
// reused so both adapters fail closed independently but consistently.

export interface PolicyContextReadFactoryOptions {
  /** Host auth boundary; an empty token omits the Authorization header. */
  getToken?: () => Promise<string> | string;
  fetchImpl?: FetchFn;
  baseUrl?: string;
  /** Total budget across token acquisition and the read; default 10s. */
  timeoutMs?: number;
}

/**
 * Host wiring factory for the #234 policy-context screen: wraps
 * readPolicyContext with the host auth seam and returns a referentially
 * stable reader. Installs without the `kubernaut_read_policy_context`
 * capability grant fail closed to an honest forbidden state — never a
 * fixture fallback.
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
          acquired = await Promise.race([Promise.resolve(getToken()), deadline]);
        } catch {
          if (overdue()) {
            return outcome("unavailable", "Policy-context read timed out.");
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
