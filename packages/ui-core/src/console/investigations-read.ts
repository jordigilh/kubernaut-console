// Console-side adapter for the kubernaut#2757 REST contract (merged as
// kubernaut PR #2763): the recorded-investigation reads of #171.
//
// The OpenAPI spec (api/apifrontend/openapi/apifrontend-v1.yaml on kubernaut
// main) is the single source of truth. Three reads, all behind
// consoleReadChain with the shared ConsoleReadState vocabulary:
//   GET /api/v1/console/remediation-cases            — paged case list
//   GET /api/v1/console/remediation-cases/{rr_id}    — typed case record
//   GET /api/v1/console/remediation-cases/{rr_id}/workspace — verified
//                                                          relationship
//
// Honesty rules (implementation-readiness.md, investigation-stage-4-matrix):
// - The list is a loaded page with a conservative has_more — never a total;
//   the opaque cursor is passed through, never synthesized or reused across
//   filter changes.
// - The case record carries the RR-spec-sourced alert scope, lifecycle and
//   mutation-only attribution; a degraded DS enrichment is partial, never
//   silently omitted; not_recorded markers render explicitly.
// - Exact-identity binding: a detail body whose echoed id (or the workspace
//   envelope's rr_id) does not equal the request fails closed as missing.
// - Unverified/missing workspace outcomes withhold all session data (AC-6).
// - The wire shape is validated strictly: a malformed or unexpected body
//   fails closed as unavailable, never as ready-with-partial-data. The
//   operator ClusterRole follow-up means installs without the capability
//   grant fail closed forbidden — the honest rendering, no workaround.
// - No retry, no cache, no fixture fallback inside this adapter.

import { createConsoleApiClient, consoleApiGet, type ConsoleGetPath } from "./rest-client/client";
import type { FetchFn } from "../providers/config";
import type { ReadStatus } from "./foundation";
import { isValidRFC3339Timestamp } from "../lib/rfc3339";

export const INVESTIGATIONS_CASES_PATH = "/api/v1/console/remediation-cases";

// Generated path literals (DD-API-001): all three must exist verbatim in the
// pinned OAS contract; a renamed upstream route fails the build here.
const CASES_LIST_PATH = INVESTIGATIONS_CASES_PATH satisfies ConsoleGetPath;
const CASES_DETAIL_PATH = "/api/v1/console/remediation-cases/{rrID}" satisfies ConsoleGetPath;
const CASES_WORKSPACE_PATH = "/api/v1/console/remediation-cases/{rrID}/workspace" satisfies ConsoleGetPath;

/** Upstream tracker for surfaces these reads still lack (related records). */
export const INVESTIGATIONS_UPSTREAM_ISSUE = "kubernaut#2565/#2589 follow-ups";

/** Server-emitted projection states (OpenAPI ConsoleReadState). */
type ConsoleWireState = "success" | "empty" | "partial" | "stale" | "unavailable" | "forbidden" | "not_found";
const WIRE_STATES: readonly ConsoleWireState[] = ["success", "empty", "partial", "stale", "unavailable", "forbidden", "not_found"];

// #439 fold: this file's shape-only RFC3339_PATTERN folds onto the canonical
// isValidRFC3339Timestamp (lib/rfc3339.ts). Acceptance flips, all fail-closed
// and probed 2026-12-23 (Node 26/V8): hour 24 (parse finite, rolled to next
// midnight pre-fold), minute/second 60 incl. leap seconds, out-of-range
// offsets and impossible calendars (the native parse silently rolled them
// pre-fold). The permissive-but-real forms (space separator, lowercase t/z,
// -00:00) stay accepted — the family-wide disposition in rfc3339.ts's header.
const CURSOR_PATTERN = /^v1:[1-9][0-9]*$/;
const RR_ID_PATTERN = /^[a-z0-9._-]+$/;
const RR_ID_MAX_LENGTH = 253;

/** True for a well-formed case reference; bare dot segments are excluded. */
export function validCaseReference(id: string): boolean {
  return RR_ID_PATTERN.test(id) && id.length <= RR_ID_MAX_LENGTH && id !== "." && id !== "..";
}
/** Canonical remediation phases (OpenAPI enum on both the summary and the lifecycle). */
const PHASES: readonly string[] = ["Pending", "Processing", "Analyzing", "AwaitingApproval", "Executing", "Verifying", "Blocked", "Cancelling", "Completed", "Failed", "TimedOut", "Skipped", "Cancelled"];

/**
 * #389 strand 1: the SERVER-vocabulary terminal predicate for the
 * REMEDIATION REQUEST lifecycle (the case read's `lifecycle.overall_phase`,
 * validated against the canonical PHASES enum). `isTerminalPhase`
 * (lib/chat-surface-state.ts) matches the lowercase CHAT-session vocabulary
 * (`complete`/`completed`/`failed`/`timed_out`/...) — `"TimedOut"` lowercased
 * is `timedout`, not `timed_out`, and `Skipped` matches nothing there.
 *
 * CodeRabbit 6432007237 (input-contract correction): do NOT feed this the
 * workspace read's `phase` — that field is the INVESTIGATION SESSION phase
 * (free text; Active/Disconnected/...), which does not establish whether the
 * RemediationRequest has finished. The RR lifecycle phase is the sole
 * terminal authority; the session phase is display-only.
 *
 * Everything else — including absent (`undefined`) — is NOT terminal (the
 * phase-unknown rule, plan §3.3): the backend answers an open attempt
 * honestly.
 */
export function isTerminalRemediationPhase(phase: string | undefined | null): boolean {
  if (typeof phase !== "string") return false;
  switch (phase.trim()) {
    case "Completed":
    case "Failed":
    case "TimedOut":
    case "Skipped":
    case "Cancelled":
      return true;
    default:
      return false;
  }
}

export interface InvestigationAlertSummary {
  signalName: string;
  severity?: string;
  signalType?: string;
}

/** One recorded remediation-case list row exactly as the server supplied it. */
export interface InvestigationCaseRow {
  id: string;
  /** Schema-required (may be empty). */
  name: string;
  namespace?: string;
  phase?: string;
  /** Composed Kind/Name target display supplied by the server. */
  target?: string;
  alert: InvestigationAlertSummary;
  startedAt?: string;
  completedAt?: string;
}

export interface InvestigationListRead {
  status: ReadStatus;
  message?: string;
  /** Present for ready/partial/stale/empty; withheld otherwise. */
  rows?: readonly InvestigationCaseRow[];
  provenance?: { source: string; observedAt: string };
  /** Page continuation; present only when has_more is true. */
  nextCursor?: string;
  hasMore?: boolean;
}

export interface InvestigationTargetScope {
  kind?: string;
  name?: string;
  namespace?: string;
  apiVersion?: string;
}

export interface InvestigationAlertScope {
  signalName: string;
  severity?: string;
  signalType?: string;
  signalSource?: string;
  signalFingerprint?: string;
  signalLabels?: Readonly<Record<string, string>>;
}

export interface InvestigationCaseRecord {
  id: string;
  namespace?: string;
  target: InvestigationTargetScope;
  clusterId?: string;
  alert: InvestigationAlertScope;
  firingTime?: string;
  receivedTime?: string;
  overallPhase?: string;
  phaseProgress: Readonly<Record<string, string>>;
  conditions: readonly { type: string; status: string; reason?: string; message?: string; lastTransitionTime?: string }[];
  startedAt?: string;
  completedAt?: string;
  completionStatus: Readonly<Record<string, string | boolean>>;
  operatorAudit?: { lastModifiedBy?: string; lastModifiedAt?: string };
  auditRecorded?: { initiator?: string; actingUsers: readonly string[]; truncated: boolean };
  notRecorded: readonly string[];
}

export interface InvestigationCaseRead {
  status: ReadStatus;
  message?: string;
  record?: InvestigationCaseRecord;
  provenance?: { source: string; observedAt: string };
}

export interface InvestigationWorkspaceRead {
  status: ReadStatus;
  message?: string;
  /** "verified" | "unverified" | "missing" — always present on a successful read. */
  outcome?: "verified" | "unverified" | "missing";
  method?: string;
  /** Present only when the outcome is verified; withheld otherwise (AC-6). */
  workspace?: { sessionName: string; phase?: string; createdAt?: string };
  provenance?: { source: string; observedAt: string };
}

export interface InvestigationsReadFactoryOptions {
  /** Host auth boundary; an empty token omits the Authorization header. */
  getToken?: () => Promise<string> | string;
  fetchImpl?: FetchFn;
  baseUrl?: string;
  /** Total budget across token acquisition and the read; default 10s. */
  timeoutMs?: number;
}

const DEFAULT_INVESTIGATIONS_TIMEOUT_MS = 10_000;

// Unique deadline sentinel (#424): a symbol can never collide with a wire
// value — a 200 body that IS the string "timeout" is an invalid response,
// never a deadline win (the executions-read TIMEOUT discipline).
const TIMEOUT = Symbol("investigations-read-deadline");

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function asString(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function asOptionalString(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function asOptionalDate(value: unknown): string | undefined {
  return typeof value === "string" && isValidRFC3339Timestamp(value) ? value : undefined;
}

/** A present-but-malformed optional date invalidates the row (fail closed). */
function validOptionalDate(value: unknown): boolean {
  return value === undefined || asOptionalDate(value) !== undefined;
}

function wireState(body: unknown): ConsoleWireState | null {
  if (!isRecord(body) || typeof body.state !== "string") return null;
  return WIRE_STATES.includes(body.state as ConsoleWireState) ? (body.state as ConsoleWireState) : null;
}

/** Common envelope fields; strict on the source const and observed_at. */
function parseEnvelope(body: unknown): { state: ConsoleWireState; message?: string; observedAt: string } | null {
  if (!isRecord(body)) return null;
  const state = wireState(body);
  if (state === null) return null;
  if (body.source !== "remediation-request") return null;
  if (typeof body.observed_at !== "string" || !isValidRFC3339Timestamp(body.observed_at)) return null;
  return { state, message: asOptionalString(body.message), observedAt: body.observed_at };
}

function stateOnly(state: ConsoleWireState): ReadStatus | null {
  const map: Partial<Record<ConsoleWireState, ReadStatus>> = {
    unavailable: "unavailable",
    forbidden: "forbidden",
    not_found: "missing",
  };
  return map[state] ?? null;
}

function alertSummary(value: unknown): InvestigationAlertSummary | null {
  if (!isRecord(value)) return null;
  // signal_name is schema-required but may be EMPTY (a target-only RR yields
  // an empty scope with provenance); only missing/non-string is malformed.
  if (typeof value.signal_name !== "string") return null;
  return {
    signalName: value.signal_name,
    severity: asOptionalString(value.severity),
    signalType: asOptionalString(value.signal_type),
  };
}

function wireRow(item: unknown): InvestigationCaseRow | null {
  if (!isRecord(item)) return null;
  const id = item.id;
  if (typeof id !== "string" || id.trim() === "") return null;
  // namespace and name are schema-required (present strings; empty is legal).
  if (typeof item.namespace !== "string" || typeof item.name !== "string") return null;
  // phase is the canonical enum; absent stays absent (the not-yet-reconciled
  // marker) but a present non-enum value fails closed, never renders.
  let phase: string | undefined;
  if (item.phase !== undefined) {
    if (typeof item.phase !== "string" || !PHASES.includes(item.phase)) return null;
    phase = item.phase;
  }
  const alert = alertSummary(item.alert);
  if (alert === null) return null;
  if (!validOptionalDate(item.started_at) || !validOptionalDate(item.completed_at)) return null;
  const row: InvestigationCaseRow = { id, name: item.name, alert, phase };
  const namespace = asOptionalString(item.namespace);
  if (namespace !== undefined) row.namespace = namespace;
  const target = asOptionalString(item.target);
  if (target !== undefined) row.target = target;
  const startedAt = asOptionalDate(item.started_at);
  if (startedAt !== undefined) row.startedAt = startedAt;
  const completedAt = asOptionalDate(item.completed_at);
  if (completedAt !== undefined) row.completedAt = completedAt;
  return row;
}

function alertScope(value: unknown): InvestigationAlertScope | null {
  if (!isRecord(value)) return null;
  // signal_name is schema-required but may be EMPTY (a target-only RR yields
  // an empty scope with provenance); only missing/non-string is malformed.
  if (typeof value.signal_name !== "string") return null;
  const scope: InvestigationAlertScope = { signalName: value.signal_name };
  const severity = asOptionalString(value.severity);
  if (severity !== undefined) scope.severity = severity;
  const signalType = asOptionalString(value.signal_type);
  if (signalType !== undefined) scope.signalType = signalType;
  const signalSource = asOptionalString(value.signal_source);
  if (signalSource !== undefined) scope.signalSource = signalSource;
  const signalFingerprint = asOptionalString(value.signal_fingerprint);
  if (signalFingerprint !== undefined) scope.signalFingerprint = signalFingerprint;
  if (value.signal_labels !== undefined) {
    if (!isRecord(value.signal_labels)) return null;
    const labels: Record<string, string> = {};
    for (const [key, labelValue] of Object.entries(value.signal_labels)) {
      if (typeof labelValue !== "string") return null;
      labels[key] = labelValue;
    }
    scope.signalLabels = labels;
  }
  return scope;
}

function targetScope(value: unknown): InvestigationTargetScope | null {
  if (!isRecord(value)) return null;
  const target: InvestigationTargetScope = {};
  const kind = asOptionalString(value.kind);
  if (kind !== undefined) target.kind = kind;
  const name = asOptionalString(value.name);
  if (name !== undefined) target.name = name;
  const namespace = asOptionalString(value.namespace);
  if (namespace !== undefined) target.namespace = namespace;
  const apiVersion = asOptionalString(value.api_version);
  if (apiVersion !== undefined) target.apiVersion = apiVersion;
  return target;
}

/** Typed completion-status projection (documented fields only, {} valid). */
function completionStatusProjection(value: Record<string, unknown>): InvestigationCaseRecord["completionStatus"] | null {
  const projection: Record<string, string | boolean> = {};
  for (const [key, fieldValue] of Object.entries(value)) {
    switch (key) {
      case "outcome":
      case "failure_phase":
      case "failure_reason":
      case "timeout_phase":
        if (typeof fieldValue !== "string") return null;
        projection[key] = fieldValue;
        break;
      case "requires_manual_review":
        if (typeof fieldValue !== "boolean") return null;
        projection[key] = fieldValue;
        break;
      default:
        // The schema allows no other field (additionalProperties: false).
        return null;
    }
  }
  return projection;
}

function wireRecord(value: unknown, requestedId: string): InvestigationCaseRecord | null {
  if (!isRecord(value)) return null;
  const id = value.id;
  // Exact-identity binding: the resolved case must equal the request.
  if (typeof id !== "string" || id !== requestedId) return null;
  // name and namespace are schema-required (present strings; empty is legal).
  if (typeof value.name !== "string" || typeof value.namespace !== "string") return null;
  const alert = alertScope(value.spec ? (value.spec as Record<string, unknown>).alert : undefined);
  const target = targetScope(value.spec ? (value.spec as Record<string, unknown>).target : undefined);
  if (!isRecord(value.spec) || alert === null || target === null) return null;
  const lifecycle = value.lifecycle;
  if (!isRecord(lifecycle)) return null;
  const progress = lifecycle.phase_progress;
  if (!isRecord(progress)) return null;
  for (const time of Object.values(progress)) {
    if (time !== undefined && (typeof time !== "string" || !isValidRFC3339Timestamp(time))) return null;
  }
  if (!Array.isArray(lifecycle.conditions)) return null;
  const conditions: { type: string; status: string; reason?: string; message?: string; lastTransitionTime?: string }[] = [];
  for (const condition of lifecycle.conditions) {
    if (!isRecord(condition) || typeof condition.type !== "string" || typeof condition.status !== "string") return null;
    conditions.push({
      type: condition.type,
      status: condition.status,
      reason: asOptionalString(condition.reason),
      message: asOptionalString(condition.message),
      lastTransitionTime: asOptionalDate(condition.last_transition_time),
    });
  }
  if (!isRecord(lifecycle.completion_status)) return null;
  if (!isRecord(value.attribution)) return null;
  // operator_audit is the schema-required key; its value may be null (the
  // explicit not-recorded marker).
  if (!("operator_audit" in value.attribution)) return null;
  // not_recorded is optional; absent means no markers. A present non-array
  // (including null) or non-string marker is malformed.
  const notRecordedWire = value.attribution.not_recorded;
  let notRecorded: string[];
  if (notRecordedWire === undefined) {
    notRecorded = [];
  } else {
    if (!Array.isArray(notRecordedWire)) return null;
    for (const marker of notRecordedWire) {
      if (typeof marker !== "string") return null;
    }
    notRecorded = notRecordedWire;
  }
  let operatorAudit: InvestigationCaseRecord["operatorAudit"];
  if (value.attribution.operator_audit !== null && value.attribution.operator_audit !== undefined) {
    if (!isRecord(value.attribution.operator_audit)) return null;
    if (!validOptionalDate(value.attribution.operator_audit.last_modified_at)) return null;
    operatorAudit = {
      lastModifiedBy: asOptionalString(value.attribution.operator_audit.last_modified_by),
      lastModifiedAt: asOptionalDate(value.attribution.operator_audit.last_modified_at),
    };
  }
  let auditRecorded: InvestigationCaseRecord["auditRecorded"];
  if (value.attribution.audit_recorded !== undefined) {
    const enrichment = value.attribution.audit_recorded;
    if (!isRecord(enrichment) || !Array.isArray(enrichment.acting_users) || typeof enrichment.truncated !== "boolean") return null;
    for (const user of enrichment.acting_users) {
      if (typeof user !== "string") return null;
    }
    auditRecorded = {
      initiator: asOptionalString(enrichment.initiator),
      actingUsers: enrichment.acting_users,
      truncated: enrichment.truncated,
    };
  }
  const spec = value.spec as Record<string, unknown>;
  const completionStatus = completionStatusProjection(lifecycle.completion_status);
  if (completionStatus === null) return null;
  const record: InvestigationCaseRecord = {
    id,
    target,
    alert,
    phaseProgress: progress as Record<string, string>,
    conditions,
    completionStatus,
    notRecorded,
  };
  const namespace = asOptionalString(value.namespace);
  if (namespace !== undefined) record.namespace = namespace;
  if (lifecycle.overall_phase !== undefined) {
    // Canonical enum, present-check first: "" or null is a present non-enum
    // value and fails closed, never a silent not-yet-recorded coercion.
    if (typeof lifecycle.overall_phase !== "string" || !PHASES.includes(lifecycle.overall_phase)) return null;
    record.overallPhase = lifecycle.overall_phase;
  }
  const clusterId = asOptionalString(spec.cluster_id);
  if (clusterId !== undefined) record.clusterId = clusterId;
  if (!validOptionalDate(spec.firing_time) || !validOptionalDate(spec.received_time)) return null;
  const firingTime = asOptionalDate(spec.firing_time);
  if (firingTime !== undefined) record.firingTime = firingTime;
  const receivedTime = asOptionalDate(spec.received_time);
  if (receivedTime !== undefined) record.receivedTime = receivedTime;
  if (!validOptionalDate(lifecycle.started_at) || !validOptionalDate(lifecycle.completed_at)) return null;
  const startedAt = asOptionalDate(lifecycle.started_at);
  if (startedAt !== undefined) record.startedAt = startedAt;
  const completedAt = asOptionalDate(lifecycle.completed_at);
  if (completedAt !== undefined) record.completedAt = completedAt;
  if (operatorAudit !== undefined) record.operatorAudit = operatorAudit;
  if (auditRecorded !== undefined) record.auditRecorded = auditRecorded;
  return record;
}

/**
 * Read the recorded-investigation reads through the frozen kubernaut#2763
 * contract. The caller supplies the fetch function (the host wraps its own
 * auth seam); this adapter never retries, caches, or falls back — a failed
 * read is an honest fail-closed read state.
 */
export function createInvestigationsRead(options: InvestigationsReadFactoryOptions = {}) {
  const getToken = options.getToken;
  const client = createConsoleApiClient({ fetchImpl: options.fetchImpl ?? globalThis.fetch.bind(globalThis), baseUrl: options.baseUrl ?? "" });
  const budget = Math.max(1, options.timeoutMs ?? DEFAULT_INVESTIGATIONS_TIMEOUT_MS);

  /** Discriminated generated-route request: each route reaches its own fully typed call. */
  type CasesRoute =
    | { route: "list"; cursor?: string }
    | { route: "detail"; rrId: string }
    | { route: "workspace"; rrId: string };

  async function send(request: CasesRoute, deadlineId: { timedOut: boolean }): Promise<{ ok: boolean; status: number; body: unknown } | typeof TIMEOUT> {
    const startedAt = Date.now();
    let token = "";
    if (getToken) {
      let tokenTimeoutId: ReturnType<typeof setTimeout> | undefined;
      try {
        // The losing promise gets a noop catch so a late rejection after
        // the deadline wins can never surface as unhandled (#424 race
        // hygiene; the same guard the transport and body races carry).
        const tokenPromise = Promise.resolve(getToken());
        tokenPromise.catch(() => undefined);
        const acquired = await Promise.race([
          tokenPromise,
          new Promise<null>((resolve) => {
            tokenTimeoutId = setTimeout(() => resolve(null), Math.max(1, budget - (Date.now() - startedAt)));
          }),
        ]);
        if (acquired === null || Date.now() - startedAt >= budget) return TIMEOUT;
        token = acquired;
      } catch {
        return { ok: false, status: 401, body: undefined };
      } finally {
        // The race timer is released on EVERY exit (the executions-read
        // discipline) so no pending timer stacks past the read.
        if (tokenTimeoutId !== undefined) clearTimeout(tokenTimeoutId);
      }
    }
    // Race the transport AND the body parse against the deadline: an
    // injected dependency that ignores the abort signal, or a response whose
    // headers arrive but whose body stalls, still resolves the read as a
    // timeout. The generated client never consumes an ok body (parseAs
    // "stream"); non-ok bodies arrive pre-parsed via errorBody.
    const controller = new AbortController();
    const remaining = Math.max(1, budget - (Date.now() - startedAt));
    let timeoutId: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<typeof TIMEOUT>((resolve) => {
      timeoutId = setTimeout(() => {
        deadlineId.timedOut = true;
        controller.abort();
        resolve(TIMEOUT);
      }, remaining);
    });
    try {
      const headers: Record<string, string> = { Accept: "application/json" };
      if (token) headers.Authorization = `Bearer ${token}`;
      // Each route reaches its own fully typed generated call — required path
      // parameters are enforced by the seam's conditional arity.
      const issued =
        request.route === "list"
          ? consoleApiGet(client, CASES_LIST_PATH, {
              params: request.cursor !== undefined ? { query: { cursor: request.cursor } } : undefined,
              headers,
              credentials: "same-origin",
              cache: "no-store",
              signal: controller.signal,
            })
          : request.route === "detail"
            ? consoleApiGet(client, CASES_DETAIL_PATH, {
                params: { path: { rrID: request.rrId } },
                headers,
                credentials: "same-origin",
                cache: "no-store",
                signal: controller.signal,
              })
            : consoleApiGet(client, CASES_WORKSPACE_PATH, {
                params: { path: { rrID: request.rrId } },
                headers,
                credentials: "same-origin",
                cache: "no-store",
                signal: controller.signal,
              });
      // The losing promise gets a noop catch (#424 race hygiene).
      issued.catch(() => undefined);
      const read = await Promise.race([issued, deadline]);
      if (read === TIMEOUT) return TIMEOUT;
      const { response, errorBody } = read;
      let body: unknown = undefined;
      if (response.ok) {
        try {
          // The losing promise gets a noop catch (#424 race hygiene).
          const jsonPromise = response.json();
          jsonPromise.catch(() => undefined);
          body = await Promise.race([jsonPromise, deadline]);
        } catch {
          body = undefined;
        }
      } else {
        body = errorBody;
      }
      if (body === TIMEOUT) return TIMEOUT;
      return { ok: response.ok, status: response.status, body };
    } catch {
      if (deadlineId.timedOut) return TIMEOUT;
      return { ok: false, status: 0, body: undefined };
    } finally {
      if (timeoutId !== undefined) clearTimeout(timeoutId);
    }
  }

  /** Surfaces the server's safe ConsoleStateEnvelope message when present. */
  function serverMessage(body: unknown): string | undefined {
    return isRecord(body) && typeof body.message === "string" && body.message.length > 0 ? body.message : undefined;
  }

  function mapHttp(status: number, body: unknown, detail: boolean): ReadStatus | "unhandled" {
    if (status === 401 || status === 403) return "forbidden";
    if (status === 404) return detail ? "missing" : "unavailable";
    if (status === 400) return detail ? "missing" : "unavailable";
    return "unhandled";
  }

  async function readList(request: { cursor?: string } = {}): Promise<InvestigationListRead> {
    const deadlineId = { timedOut: false };
    const response = await send(
      request.cursor !== undefined ? { route: "list", cursor: request.cursor } : { route: "list" },
      deadlineId,
    );
    if (response === TIMEOUT) return { status: "unavailable", message: "The recorded-investigations read timed out." };
    if (!response.ok) {
      const mapped = mapHttp(response.status, response.body, false);
      if (mapped !== "unhandled") return { status: mapped, message: serverMessage(response.body) };
      return { status: "unavailable", message: serverMessage(response.body) ?? `The recorded-investigations read returned HTTP ${response.status}.` };
    }
    const envelope = parseEnvelope(response.body);
    if (envelope === null) return { status: "unavailable", message: "The recorded-investigations read returned an invalid response." };
    const stateOnlyStatus = stateOnly(envelope.state);
    if (stateOnlyStatus !== null) return { status: stateOnlyStatus, message: envelope.message };
    const body = response.body as Record<string, unknown>;
    if (!Array.isArray(body.cases) || !isRecord(body.paging)) return { status: "unavailable", message: "The recorded-investigations read returned an invalid response." };
    const rows: InvestigationCaseRow[] = [];
    for (const item of body.cases) {
      const row = wireRow(item);
      if (row === null) return { status: "unavailable", message: "The recorded-investigations read returned an invalid response." };
      rows.push(row);
    }
    const paging = body.paging;
    if (typeof paging.has_more !== "boolean" || typeof paging.limit !== "number" || paging.limit < 1 || paging.limit > 200) {
      return { status: "unavailable", message: "The recorded-investigations read returned an invalid response." };
    }
    let nextCursor: string | undefined;
    if (paging.next_cursor !== undefined) {
      if (typeof paging.next_cursor !== "string" || !CURSOR_PATTERN.test(paging.next_cursor)) {
        return { status: "unavailable", message: "The recorded-investigations read returned an invalid response." };
      }
      nextCursor = paging.next_cursor;
    }
    // An issued continuation always advances past the served page: a page
    // answering a cursor with the same cursor would loop forever.
    if (request.cursor !== undefined && nextCursor === request.cursor) {
      return { status: "unavailable", message: "The recorded-investigations read returned an invalid response." };
    }
    // completeness pairs with state per the contract; anything else is invalid.
    const completeness = (response.body as Record<string, unknown>).completeness;
    if (envelope.state === "partial" && completeness !== "partial") return { status: "unavailable", message: "The recorded-investigations read returned an invalid response." };
    if (envelope.state !== "partial" && completeness !== "complete") return { status: "unavailable", message: "The recorded-investigations read returned an invalid response." };
    if (envelope.state === "empty" && rows.length > 0) return { status: "unavailable", message: "The recorded-investigations read returned an invalid response." };
    const status: ReadStatus = envelope.state === "partial" ? "partial" : envelope.state === "stale" ? "stale" : envelope.state === "empty" ? "empty" : "ready";
    if (envelope.state === "empty") return { status: "empty", rows, provenance: { source: "remediation-request", observedAt: envelope.observedAt }, hasMore: false };
    return {
      status,
      rows,
      message: envelope.message,
      provenance: { source: "remediation-request", observedAt: envelope.observedAt },
      nextCursor: paging.has_more ? nextCursor : undefined,
      hasMore: paging.has_more,
    };
  }

  async function readCase(rrId: string): Promise<InvestigationCaseRead> {
    const id = rrId.trim();
    if (!id || !validCaseReference(id)) {
      return { status: "missing", message: "The requested recorded case reference is malformed." };
    }
    const deadlineId = { timedOut: false };
    const response = await send({ route: "detail", rrId: id }, deadlineId);
    if (response === TIMEOUT) return { status: "unavailable", message: "The recorded-case read timed out." };
    if (!response.ok) {
      const mapped = mapHttp(response.status, response.body, true);
      if (mapped !== "unhandled") return { status: mapped, message: serverMessage(response.body) };
      return { status: "unavailable", message: serverMessage(response.body) ?? `The recorded-case read returned HTTP ${response.status}.` };
    }
    const envelope = parseEnvelope(response.body);
    if (envelope === null) return { status: "unavailable", message: "The recorded-case read returned an invalid response." };
    const stateOnlyStatus = stateOnly(envelope.state);
    if (stateOnlyStatus !== null) return { status: stateOnlyStatus, message: envelope.message };
    const body = response.body as Record<string, unknown>;
    // A structurally invalid case body fails closed as unavailable; a valid
    // body carrying a different id is the honest missing (no substitution).
    const caseBody = body.case;
    if (!isRecord(caseBody) || typeof caseBody.id !== "string") {
      return { status: "unavailable", message: "The recorded-case read returned an invalid response." };
    }
    if (caseBody.id !== id) {
      return { status: "missing", message: "The requested recorded case does not exist or is out of scope." };
    }
    const record = wireRecord(caseBody, id);
    if (record === null) {
      return { status: "unavailable", message: "The recorded-case read returned an invalid response." };
    }
    const completeness = body.completeness;
    if (envelope.state === "partial" && completeness !== "partial") return { status: "unavailable", message: "The recorded-case read returned an invalid response." };
    if (envelope.state !== "partial" && completeness !== "complete") return { status: "unavailable", message: "The recorded-case read returned an invalid response." };
    const status: ReadStatus = envelope.state === "partial" ? "partial" : envelope.state === "stale" ? "stale" : "ready";
    return { status, record, message: envelope.message, provenance: { source: "remediation-request", observedAt: envelope.observedAt } };
  }

  async function readWorkspace(rrId: string): Promise<InvestigationWorkspaceRead> {
    const id = rrId.trim();
    if (!id || !validCaseReference(id)) {
      return { status: "missing", message: "The requested recorded case reference is malformed." };
    }
    const deadlineId = { timedOut: false };
    const response = await send({ route: "workspace", rrId: id }, deadlineId);
    if (response === TIMEOUT) return { status: "unavailable", message: "The workspace-relationship read timed out." };
    if (!response.ok) {
      const mapped = mapHttp(response.status, response.body, true);
      if (mapped !== "unhandled") return { status: mapped, message: serverMessage(response.body) };
      return { status: "unavailable", message: serverMessage(response.body) ?? `The workspace-relationship read returned HTTP ${response.status}.` };
    }
    const envelope = parseEnvelope(response.body);
    if (envelope === null) return { status: "unavailable", message: "The workspace-relationship read returned an invalid response." };
    const stateOnlyStatus = stateOnly(envelope.state);
    if (stateOnlyStatus !== null) return { status: stateOnlyStatus, message: envelope.message };
    const body = response.body as Record<string, unknown>;
    // Exact-identity binding: the envelope must echo the requested rr_id.
    if (body.rr_id === undefined || typeof body.rr_id !== "string") {
      return { status: "unavailable", message: "The workspace-relationship read returned an invalid response." };
    }
    if (body.rr_id !== id) return { status: "missing", message: "The requested recorded case does not exist or is out of scope." };
    if (!isRecord(body.verification) || typeof body.verification.outcome !== "string" || typeof body.verification.method !== "string" || body.verification.method.length === 0) {
      return { status: "unavailable", message: "The workspace-relationship read returned an invalid response." };
    }
    const outcome = body.verification.outcome;
    if (outcome !== "verified" && outcome !== "unverified" && outcome !== "missing") {
      return { status: "unavailable", message: "The workspace-relationship read returned an invalid response." };
    }
    const method = body.verification.method;
    const result: InvestigationWorkspaceRead = {
      status: envelope.state === "partial" ? "partial" : envelope.state === "stale" ? "stale" : "ready",
      outcome,
      method,
      provenance: { source: "remediation-request", observedAt: envelope.observedAt },
    };
    if (outcome === "verified") {
      const workspace = body.workspace;
      if (!isRecord(workspace) || typeof workspace.session_name !== "string" || workspace.session_name.trim() === "") {
        return { status: "unavailable", message: "The workspace-relationship read returned an invalid response." };
      }
      result.workspace = {
        sessionName: workspace.session_name,
        phase: asOptionalString(workspace.phase),
        createdAt: asOptionalDate(workspace.created_at),
      };
    } else if (body.workspace !== undefined) {
      // Unverified/missing withhold all session data (AC-6); a body carrying
      // workspace data on a withheld outcome is invalid.
      return { status: "unavailable", message: "The workspace-relationship read returned an invalid response." };
    }
    return result;
  }

  return { readList, readCase, readWorkspace };
}

/**
 * The host-facing read service for the /investigations screens and the
 * Overview recorded-work tile (#171, kubernaut#2763). Declared here — next
 * to {@link createInvestigationsReadService}, whose return type it is — so
 * strict consumers of the published declarations resolve it from this
 * module (console#318).
 */
export interface InvestigationsReadService {
  /** Referentially stable live reads; a changed identity refetches. */
  readList: (request?: { cursor?: string }) => Promise<InvestigationListRead>;
  readCase: (rrId: string) => Promise<InvestigationCaseRead>;
  readWorkspace: (rrId: string) => Promise<InvestigationWorkspaceRead>;
}

/** Host wiring: the adapter's reads as the page's read service. */
export function createInvestigationsReadService(options: InvestigationsReadFactoryOptions): InvestigationsReadService {
  const read = createInvestigationsRead(options);
  return { readList: read.readList, readCase: read.readCase, readWorkspace: read.readWorkspace };
}
