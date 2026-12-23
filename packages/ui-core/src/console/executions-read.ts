// Console-side adapter for the executions read family (issue #319, first
// candidate of the post-#315 adapter unfreeze; upstream kubernaut#2763/#2825).
//
// All three reads go through the generated-client seam (DD-API-001,
// console#313) over the pinned OAS contract:
//   GET /api/v1/console/executions                                  — paged list
//   GET /api/v1/console/executions/{executionID}                    — typed record
//   GET /api/v1/console/executions/{executionID}/verification       — verification read
//
// Honesty rules (mirroring investigations-read.ts / clusters-read.ts):
// - The list is a loaded page with a conservative has_more — never a total;
//   the opaque server-issued cursor is passed through, never synthesized,
//   and a page answering a cursor with the same cursor fails closed (an
//   issued continuation must always advance past the served page).
// - Strict envelope validation: the wire shape (state, source
//   "workflow-execution", observed_at, completeness pairing with state,
//   required freshness block) is validated strictly; a malformed or
//   unexpected body fails closed as unavailable, never as
//   ready-with-partial-data.
// - Exact-identity binding: a detail body whose echoed execution.id (or the
//   verification envelope's execution_id) does not equal the request fails
//   closed — the echoed identity as missing, any other malformed shape as
//   unavailable. No substitution, no latest/first-record resolution.
// - SI-10: query keys are absent unless the caller supplies them; an absent
//   workflowId filter stays absent, and a supplied-but-empty value is never
//   sent (the server rejects it with 400 per the ratified D2 contract — the
//   adapter drops a whitespace-only filter before the wire, never forwards
//   an empty string).
// - AU-3: the server's safe envelope message surfaces with the honest
//   fail-closed state; a non-ok body is surfacing-only, never parsed as
//   data.
// - Deadline honesty: one total budget spans token acquisition, transport
//   and the success-body parse; a token, transport, error-body or body-parse
//   that stalls past it resolves as the honest timeout. The deadline
//   sentinel is a Symbol so no body value can collide with it.
// - The per-route limit is ratified 1..500 with server default 100; the
//   echoed paging.limit is validated against that range (an echo outside it
//   is a contract violation, never silently accepted).
// - No retry, no cache, no fixture fallback inside this adapter.
//
// Delivered contract note (kubernaut#2833, delivered at pin 008641737, now at pin 44c62c813): the audit-sourced
// execution-HISTORY family has now landed upstream and ships as its own
// adapter (execution-history-read.ts, #381). Two contract deltas remain
// load-bearing:
// (1) this adapter's envelope validation hard-rejects any source other
// than "workflow-execution", so a history page (source
// "workflow-execution-history") can never validate against this reader,
// and this adapter's rows can never render as history — the two row
// families stay separately qualified by construction;
// (2) this family's provenance is observed-now: observed_at is the K8s
// observation time, and even a stale READ state (kept for qualified backends per the
// shared ConsoleReadState vocabulary) is current-observation staleness —
// never the history family's time-of-reconstruction provenance. The
// difference is a contract statement, not an incidental detail. The two
// adapters share nothing at runtime beyond the projection field
// validators; since #386 the history adapter also reuses this file's
// ExecutionEffectiveness TYPE (the same wire shape validates both
// families — see its docstring), which is type-only sharing.

import { createConsoleApiClient, consoleApiGet, type ConsoleGetPath } from "./rest-client/client";
import { AuthenticationUnavailableError } from "../providers/auth";
import type { FetchFn } from "../providers/config";
import type { ReadStatus } from "./foundation";

export const EXECUTIONS_LIST_PATH = "/api/v1/console/executions";

// Generated path literals (DD-API-001): all three must exist verbatim in the
// pinned OAS contract; a renamed upstream route fails the build here.
const LIST_PATH = EXECUTIONS_LIST_PATH satisfies ConsoleGetPath;
const DETAIL_PATH = "/api/v1/console/executions/{executionID}" satisfies ConsoleGetPath;
const VERIFICATION_PATH = "/api/v1/console/executions/{executionID}/verification" satisfies ConsoleGetPath;

/** Server-emitted projection states (OpenAPI ConsoleReadState). */
type ConsoleWireState = "success" | "empty" | "partial" | "stale" | "unavailable" | "forbidden" | "not_found";
const WIRE_STATES: readonly ConsoleWireState[] = ["success", "empty", "partial", "stale", "unavailable", "forbidden", "not_found"];

/** Recorded lifecycle phases (the WorkflowExecution CRD phase vocabulary). */
const PHASES: readonly string[] = ["Pending", "Running", "Cancelling", "Completed", "Failed", "Cancelled"];

/** Sanitized structured-failure classification reasons (DD-CONTRACT-001 v1.3). */
const FAILURE_REASONS: readonly string[] = ["OOMKilled", "DeadlineExceeded", "Forbidden", "ResourceExhausted", "ConfigurationError", "ImagePullBackOff", "TaskFailed", "UnsupportedEngine", "Unknown", "Deduplicated"];

/** EA-recorded verification lifecycle phases and assessment reasons. */
const VERIFICATION_PHASES: readonly string[] = ["Pending", "WaitingForPropagation", "Stabilizing", "Assessing", "Cancelling", "Completed", "Failed", "Cancelled"];
const ASSESSMENT_REASONS: readonly string[] = ["Full", "Partial", "NoExecution", "MetricsTimedOut", "Expired", "SpecDrift", "AlertDecayTimeout", "Unrecoverable"];

/** RR-recorded application outcomes (separately qualified, never merged). */
const APPLICATION_OUTCOMES: readonly string[] = ["Remediated", "NoActionRequired", "ManualReviewRequired", "VerificationTimedOut", "Inconclusive", "DryRun"];

/** RFC 3339 date-time, lenient on case and optional fractional seconds. */
const RFC3339_PATTERN = /^\d{4}-\d{2}-\d{2}[Tt ]\d{2}:\d{2}:\d{2}(\.\d+)?([Zz]|[+-]\d{2}:\d{2})$/;

/** Server-issued continuation tokens (pinned OAS pattern, v1:<offset>). */
const CURSOR_PATTERN = /^v1:[1-9][0-9]*$/;

/** WorkflowExecution names are RFC 1123 DNS subdomains (max 253 chars).
 * Deliberately tighter than the OAS path-param pattern (^[a-z0-9._-]+$):
 * the CRD's DNS-subdomain name grammar is the authoritative identity — a
 * reference matching the OAS pattern but not the CRD grammar (e.g. with
 * '_' or a leading '-') cannot resolve and fails closed as missing. */
const EXECUTION_ID_PATTERN = /^[a-z0-9]([-a-z0-9]*[a-z0-9])?(\.[a-z0-9]([-a-z0-9]*[a-z0-9])?)*$/;
const EXECUTION_ID_MAX_LENGTH = 253;

/** Ratified per-route limit: 1..500, server default 100 (issue-2825). */
const LIMIT_MIN = 1;
const LIMIT_MAX = 500;

/** Pinned contract bounds on identity strings (maxLength in the OAS spec):
 * the OAS execution-id bound applies to served row ids, request references
 * and the verification envelope echo alike. */
const NAMESPACE_MAX_LENGTH = 63;
const CORRELATION_ID_MAX_LENGTH = 253;

/** A non-empty string within its pinned contract bound; longer fails closed. */
function boundedString(value: unknown, maxLength: number): string | undefined {
  return typeof value === "string" && value.length > 0 && value.length <= maxLength ? value : undefined;
}

/** Deadline sentinel: a Symbol cannot collide with any body or token value. */
const TIMEOUT = Symbol("executions-read-deadline");

/** True for a well-formed execution reference; bare dot segments are excluded. */
export function validExecutionReference(id: string): boolean {
  return EXECUTION_ID_PATTERN.test(id) && id.length <= EXECUTION_ID_MAX_LENGTH && id !== "." && id !== "..";
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function asString(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

/** A present-but-NON-STRING value in a declared optional string field is a
 * contract violation and fails the body closed — never a silent drop. An
 * empty string stays a present string (the caller decides what an empty
 * recorded value means). */
function strictOptionalString(value: unknown): string | undefined | null {
  if (value === undefined) return undefined;
  if (typeof value !== "string") return null;
  return value;
}

/** RFC 3339 validation beyond layout: the calendar date and time-of-day
 * must be real. Spec-compliant engines (V8/JSC/modern SpiderMonkey)
 * already return NaN for ISO-format overflow dates, so the explicit
 * month/day checks below are defense-in-depth for determinism and legacy
 * engines — they must not rely on Date.parse's legacy-format rollover
 * behavior. Valid values pass through verbatim. */
function isValidRfc3339(value: string): boolean {
  if (!RFC3339_PATTERN.test(value)) return false;
  const year = Number(value.slice(0, 4));
  const month = Number(value.slice(5, 7));
  const day = Number(value.slice(8, 10));
  // Explicit bounds: month 1..12 and day >= 1 (the pattern pins two
  // digits but not their range), then the month's real day count with
  // leap-year handling — 2026-02-30 and 2026-04-31 are not moments,
  // 2028-02-29 is.
  if (month < 1 || month > 12 || day < 1) return false;
  const leap = (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
  const daysInMonth = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][month - 1];
  if (day > daysInMonth) return false;
  const normalized = value.replace(" ", "T").replace("t", "T").replace("z", "Z");
  return !Number.isNaN(Date.parse(normalized));
}

function asDate(value: unknown): string | undefined {
  return typeof value === "string" && isValidRfc3339(value) ? value : undefined;
}

/** A present-but-malformed optional date invalidates the body (fail closed). */
function validOptionalDate(value: unknown): boolean {
  return value === undefined || asDate(value) !== undefined;
}

/** Immutable recorded workflow snapshot reference (Spec.WorkflowRef).
 * Identity only — no execution bundle, configuration, parameters or credentials. */
export interface ExecutionWorkflowRef {
  /** Catalog content-hash id recorded at selection time. */
  workflowId: string;
  workflowName: string;
  actionType: string;
  version: string;
}

/** Recorded target identity of the execution. */
export interface ExecutionTarget {
  /** Canonical target resource identity, recorded verbatim at creation. */
  resource: string;
  /** Recorded execution cluster; an EMPTY string means the local hub cluster. */
  clusterId?: string;
}

/** Sanitized structured failure projection (never raw logs or free text). */
export interface ExecutionFailure {
  reason: string;
  failedTask?: string;
  failedStep?: string;
  /** true = the workflow ran and failed; false = pre-execution failure. */
  wasExecutionFailure: boolean;
}

/** One sanitized execution-history list row, exactly as served. */
export interface ExecutionRow {
  id: string;
  /** Schema-required (may be empty). */
  namespace: string;
  workflow: ExecutionWorkflowRef;
  target: ExecutionTarget;
  /** Canonical CRD phase; absent = not yet recorded. */
  phase?: string;
  /** Parent RemediationRequest name recorded at creation. */
  correlationId?: string;
  createdAt?: string;
  startedAt?: string;
  completedAt?: string;
}

/** The exact typed execution record (detail read). */
export interface ExecutionRecord extends ExecutionRow {
  /** Recorded execution duration (Go duration string), verbatim. */
  duration?: string;
  failure?: ExecutionFailure;
}

export interface ExecutionListRead {
  status: ReadStatus;
  message?: string;
  /** Present for ready/partial/stale/empty; withheld otherwise (AC-6). */
  rows?: readonly ExecutionRow[];
  provenance?: { source: string; observedAt: string };
  /** Effective page-size echo validated against the ratified 1..500 range. */
  limit?: number;
  /** Page continuation; present only when has_more is true. */
  nextCursor?: string;
  hasMore?: boolean;
}

export interface ExecutionRead {
  status: ReadStatus;
  message?: string;
  record?: ExecutionRecord;
  provenance?: { source: string; observedAt: string };
}

/** One independently supplied assessment component; score only, no total. */
export interface ExecutionComponentScore {
  assessed: boolean;
  /** Absent when the component was not assessed or the recorded value is
   * outside the published 0-1 range (assessed but unrepresentable). */
  score?: number;
}

/** Recorded spec-hash comparison data, exposed verbatim; drift is never computed. */
export interface ExecutionHashComponent {
  computed: boolean;
  postRemediationSpecHash?: string;
  currentSpecHash?: string;
}

export interface ExecutionVerificationLifecycle {
  phase: string;
  assessmentReason?: string;
  completedAt?: string;
  validityDeadline?: string;
}

export interface ExecutionApplication {
  overallPhase?: string;
  outcome?: string;
}

export interface ExecutionAssessment {
  assessmentReason?: string;
  components: {
    health: ExecutionComponentScore;
    hash: ExecutionHashComponent;
    alert: ExecutionComponentScore;
    metrics: ExecutionComponentScore;
  };
}

/** Separately qualified DS effectiveness state. On the LIVE verification
 * read this is the per-correlation DS projection; on a HISTORY
 * reconstruction (#2842 wire, adopted at pin 44c62c813) it is the
 * row-qualified score riding the DS reconstruction row — the same wire
 * shape validates both families (type-only sharing; no runtime sharing). */
export interface ExecutionEffectiveness {
  /** Explicit null when DS has no component scores (a recorded 0 on SpecDrift). */
  score: number | null;
  assessmentStatus?: string;
  computedAt?: string;
}

export interface VerificationTargetRef {
  kind?: string;
  name?: string;
  namespace?: string;
  apiVersion?: string;
}

/** Separately qualified verification/outcome projection; the lifecycle,
 * application, assessment and effectiveness states are independently
 * sourced and never merged into one status or aggregated into a total. */
export interface ExecutionVerificationRecord {
  executionId: string;
  correlationId: string;
  lifecycle: ExecutionVerificationLifecycle;
  application: ExecutionApplication;
  assessment: ExecutionAssessment;
  effectiveness?: ExecutionEffectiveness;
  /** Independently supplied signal (alert resolution) state. */
  signal: ExecutionComponentScore;
  /** Independently supplied recovery (health) state. */
  recovery: ExecutionComponentScore;
  signalTarget?: VerificationTargetRef;
  remediationTarget?: VerificationTargetRef;
}

export interface ExecutionVerificationRead {
  status: ReadStatus;
  message?: string;
  verification?: ExecutionVerificationRecord;
  /** Explicit absence markers for degraded-optional dimensions (e.g.
   * effectiveness in a nil-DS deployment); rendered explicitly, never hidden. */
  missingFields?: readonly string[];
  provenance?: { source: string; observedAt: string };
}

export interface ExecutionsReadFactoryOptions {
  /** Host auth boundary; an empty token omits the Authorization header. */
  getToken?: () => Promise<string> | string;
  fetchImpl?: FetchFn;
  baseUrl?: string;
  /** Total budget across token acquisition and the read; default 10s. */
  timeoutMs?: number;
}

const DEFAULT_EXECUTIONS_TIMEOUT_MS = 10_000;

interface ParsedEnvelope {
  state: ConsoleWireState;
  message?: string;
  observedAt: string;
  body: Record<string, unknown>;
}

/** Common envelope fields; strict on the source const and observed_at. The
 * freshness block is required on the list/detail envelopes (observed-now
 * direct K8s reads) and validated when present; the verification envelope
 * does not carry it. */
function parseEnvelope(body: unknown, requireFreshness: boolean): ParsedEnvelope | null {
  if (!isRecord(body)) return null;
  if (typeof body.state !== "string" || !WIRE_STATES.includes(body.state as ConsoleWireState)) return null;
  if (body.source !== "workflow-execution") return null;
  if (typeof body.observed_at !== "string" || !isValidRfc3339(body.observed_at)) return null;
  if (requireFreshness) {
    if (
      !isRecord(body.freshness)
      || typeof body.freshness.state !== "string"
      || (body.freshness.state !== "fresh" && body.freshness.state !== "stale")
      || typeof body.freshness.as_of !== "string"
      || !isValidRfc3339(body.freshness.as_of)
    ) {
      return null;
    }
  }
  const message = typeof body.message === "string" && body.message.length > 0 ? body.message : undefined;
  return { state: body.state as ConsoleWireState, message, observedAt: body.observed_at, body };
}

/** Only the data-free projection states map directly; anything else needs its record. */
function stateOnly(state: ConsoleWireState): ReadStatus | null {
  const map: Partial<Record<ConsoleWireState, ReadStatus>> = {
    unavailable: "unavailable",
    forbidden: "forbidden",
    not_found: "missing",
  };
  return map[state] ?? null;
}

/** Data-bearing status for a success/empty/partial/stale state. */
function dataStatus(state: ConsoleWireState): ReadStatus {
  return state === "partial" ? "partial" : state === "stale" ? "stale" : "ready";
}

function workflowRef(value: unknown): ExecutionWorkflowRef | null {
  if (!isRecord(value)) return null;
  if (
    // workflow_id is the only ref field with a pinned minLength: 1 — an
    // empty served catalog id is a contract violation, never a blank chip.
    typeof value.workflow_id !== "string"
    || value.workflow_id.length === 0
    || typeof value.workflow_name !== "string"
    || typeof value.action_type !== "string"
    || typeof value.version !== "string"
  ) {
    return null;
  }
  return {
    workflowId: value.workflow_id,
    workflowName: value.workflow_name,
    actionType: value.action_type,
    version: value.version,
  };
}

function readTarget(value: unknown): ExecutionTarget | null {
  if (!isRecord(value)) return null;
  if (typeof value.resource !== "string" || value.resource.trim() === "") return null;
  const target: ExecutionTarget = { resource: value.resource };
  // cluster_id is optional; an EMPTY string is meaningful (the local hub
  // cluster) and passes through verbatim; a present non-string fails closed.
  if (value.cluster_id !== undefined) {
    if (typeof value.cluster_id !== "string") return null;
    target.clusterId = value.cluster_id;
  }
  return target;
}

/** Optional CRD phase: absent stays absent (not yet recorded); a present
 * non-enum value fails closed, never renders. */
function optionalPhase(value: unknown): string | undefined | null {
  if (value === undefined) return undefined;
  if (typeof value !== "string" || !PHASES.includes(value)) return null;
  return value;
}

/** Common row/record projection fields, validated strictly. Optional
 * strings without contract empty-semantics (unlike target.cluster_id,
 * whose empty string means the local hub) project as present-non-empty
 * only: a served empty string reads as not recorded, a present non-string
 * fails closed via the type check. */
type RowBase = Omit<ExecutionRow, "id" | "namespace" | "workflow" | "target">;
function baseRow(value: Record<string, unknown>): RowBase | null {
  const phase = optionalPhase(value.phase);
  if (phase === null) return null;
  // correlation_id is bounded by the pinned contract (maxLength 253).
  const correlationId = asString(value.correlation_id);
  if (value.correlation_id !== undefined && (typeof value.correlation_id !== "string" || value.correlation_id.length > CORRELATION_ID_MAX_LENGTH)) return null;
  if (!validOptionalDate(value.created_at) || !validOptionalDate(value.started_at) || !validOptionalDate(value.completed_at)) return null;
  const createdAt = asDate(value.created_at);
  const startedAt = asDate(value.started_at);
  const completedAt = asDate(value.completed_at);
  const row: RowBase = {};
  if (phase !== undefined) row.phase = phase;
  if (correlationId !== undefined) row.correlationId = correlationId;
  if (createdAt !== undefined) row.createdAt = createdAt;
  if (startedAt !== undefined) row.startedAt = startedAt;
  if (completedAt !== undefined) row.completedAt = completedAt;
  return row;
}

function wireRow(item: unknown): ExecutionRow | null {
  if (!isRecord(item)) return null;
  // id is the row identity: required non-empty within the pinned bound.
  const id = boundedString(item.id, EXECUTION_ID_MAX_LENGTH);
  if (id === undefined) return null;
  // A served id that cannot address a detail route ("." and ".." are
  // normalized away by the browser or rejected by the route formatter)
  // would render an Open affordance that throws — fail closed instead.
  if (id === "." || id === "..") return null;
  // namespace is schema-required (a present string; empty is legal) within
  // the pinned 63-character bound.
  if (typeof item.namespace !== "string" || item.namespace.length > NAMESPACE_MAX_LENGTH) return null;
  const workflow = workflowRef(item.workflow);
  const target = readTarget(item.target);
  const base = baseRow(item);
  if (workflow === null || target === null || base === null) return null;
  return { id, namespace: item.namespace, workflow, target, ...base };
}

function wireRecord(value: unknown, requestedId: string): ExecutionRecord | null {
  if (!isRecord(value)) return null;
  // Exact-identity binding: the resolved execution must equal the request.
  if (typeof value.id !== "string" || value.id !== requestedId) return null;
  if (typeof value.namespace !== "string" || value.namespace.length > NAMESPACE_MAX_LENGTH) return null;
  const workflow = workflowRef(value.workflow);
  const target = readTarget(value.target);
  const base = baseRow(value);
  if (workflow === null || target === null || base === null) return null;
  const record: ExecutionRecord = { id: value.id, namespace: value.namespace, workflow, target, ...base };
  if (value.duration !== undefined) {
    if (typeof value.duration !== "string" || value.duration.length === 0) return null;
    record.duration = value.duration;
  }
  if (value.failure !== undefined) {
    if (!isRecord(value.failure)) return null;
    if (typeof value.failure.reason !== "string" || !FAILURE_REASONS.includes(value.failure.reason)) return null;
    if (typeof value.failure.was_execution_failure !== "boolean") return null;
    const failure: ExecutionFailure = {
      reason: value.failure.reason,
      wasExecutionFailure: value.failure.was_execution_failure,
    };
    const failedTask = strictOptionalString(value.failure.failed_task);
    if (failedTask === null) return null;
    if (failedTask !== undefined && failedTask.length > 0) failure.failedTask = failedTask;
    const failedStep = strictOptionalString(value.failure.failed_step);
    if (failedStep === null) return null;
    if (failedStep !== undefined && failedStep.length > 0) failure.failedStep = failedStep;
    record.failure = failure;
  }
  return record;
}

function componentScore(value: unknown): ExecutionComponentScore | null {
  if (!isRecord(value)) return null;
  if (typeof value.assessed !== "boolean") return null;
  const score: ExecutionComponentScore = { assessed: value.assessed };
  if (value.score !== undefined) {
    // The wire omits the score when the component was not assessed OR when
    // the recorded value is outside the published 0-1 range: a score
    // carried on a NOT-ASSESSED component, or outside the range, is a
    // contract violation — never clamped, never rendered.
    if (!value.assessed) return null;
    if (typeof value.score !== "number" || !Number.isFinite(value.score) || value.score < 0 || value.score > 1) return null;
    score.score = value.score;
  }
  return score;
}

function hashComponent(value: unknown): ExecutionHashComponent | null {
  if (!isRecord(value)) return null;
  if (typeof value.computed !== "boolean") return null;
  const hash: ExecutionHashComponent = { computed: value.computed };
  // Exposed verbatim per the contract; the schema requires ONLY computed —
  // both hash fields may be absent (the common `computed: false` body). A
  // present non-string fails closed, a present empty hash reads as not
  // recorded, an absent field stays absent.
  const post = strictOptionalString(value.post_remediation_spec_hash);
  if (post === null) return null;
  if (post !== undefined && post.length > 0) hash.postRemediationSpecHash = post;
  const current = strictOptionalString(value.current_spec_hash);
  if (current === null) return null;
  if (current !== undefined && current.length > 0) hash.currentSpecHash = current;
  return hash;
}

function optionalEnum(value: unknown, allowed: readonly string[]): string | undefined | null {
  if (value === undefined) return undefined;
  if (typeof value !== "string" || !allowed.includes(value)) return null;
  return value;
}

function verificationTargetRef(value: unknown): VerificationTargetRef | null {
  if (!isRecord(value)) return null;
  const ref: VerificationTargetRef = {};
  for (const [wireKey, key] of [["kind", "kind"], ["name", "name"], ["namespace", "namespace"], ["api_version", "apiVersion"]] as const) {
    const field = strictOptionalString(value[wireKey]);
    // A present non-string fails closed; a present empty string reads as
    // not recorded for these sanitized display fields.
    if (field === null) return null;
    if (field !== undefined && field.length > 0) ref[key] = field;
  }
  return ref;
}

function wireVerification(value: unknown, requestedId: string): ExecutionVerificationRecord | null {
  if (!isRecord(value)) return null;
  // Exact-identity binding on the record's execution id, within the bound.
  if (typeof value.execution_id !== "string" || value.execution_id !== requestedId) return null;
  // correlation_id is schema-required (a present string; EMPTY is legal —
  // the spec carries no minLength here, unlike execution_id) within the
  // pinned bound.
  const correlationId =
    typeof value.correlation_id === "string" && value.correlation_id.length <= CORRELATION_ID_MAX_LENGTH
      ? value.correlation_id
      : undefined;
  if (correlationId === undefined) return null;
  if (!isRecord(value.lifecycle)) return null;
  const lifecyclePhase = value.lifecycle.phase;
  if (typeof lifecyclePhase !== "string" || !VERIFICATION_PHASES.includes(lifecyclePhase)) return null;
  const assessmentReason = optionalEnum(value.lifecycle.assessment_reason, ASSESSMENT_REASONS);
  if (assessmentReason === null) return null;
  if (!validOptionalDate(value.lifecycle.completed_at) || !validOptionalDate(value.lifecycle.validity_deadline)) return null;
  if (!isRecord(value.application)) return null;
  const application: ExecutionApplication = {};
  {
    // Present non-string fails closed; a present EMPTY string reads as not
    // recorded — the same rule as every sibling optional string (the spec
    // pins no minLength here).
    const overallPhase = strictOptionalString(value.application.overall_phase);
    if (overallPhase === null) return null;
    if (overallPhase !== undefined && overallPhase.length > 0) application.overallPhase = overallPhase;
  }
  const outcome = optionalEnum(value.application.outcome, APPLICATION_OUTCOMES);
  if (outcome === null) return null;
  if (outcome !== undefined) application.outcome = outcome;
  if (!isRecord(value.assessment)) return null;
  const assessmentReason2 = optionalEnum(value.assessment.assessment_reason, ASSESSMENT_REASONS);
  if (assessmentReason2 === null) return null;
  if (!isRecord(value.assessment.components)) return null;
  const health = componentScore(value.assessment.components.health);
  const alert = componentScore(value.assessment.components.alert);
  const metrics = componentScore(value.assessment.components.metrics);
  const hash = hashComponent(value.assessment.components.hash);
  if (health === null || alert === null || metrics === null || hash === null) return null;
  const signal = componentScore(value.signal);
  const recovery = componentScore(value.recovery);
  if (signal === null || recovery === null) return null;
  const record: ExecutionVerificationRecord = {
    executionId: value.execution_id,
    correlationId,
    lifecycle: {
      phase: lifecyclePhase,
      ...(assessmentReason !== undefined ? { assessmentReason } : {}),
      ...(value.lifecycle.completed_at !== undefined ? { completedAt: value.lifecycle.completed_at as string } : {}),
      ...(value.lifecycle.validity_deadline !== undefined ? { validityDeadline: value.lifecycle.validity_deadline as string } : {}),
    },
    application,
    assessment: {
      ...(assessmentReason2 !== undefined ? { assessmentReason: assessmentReason2 } : {}),
      components: { health, hash, alert, metrics },
    },
    signal,
    recovery,
  };
  if (value.effectiveness !== undefined) {
    if (!isRecord(value.effectiveness)) return null;
    // score is required and nullable (explicit null = DS has no component
    // scores); a present non-number non-null value fails closed.
    if (typeof value.effectiveness.score !== "number" && value.effectiveness.score !== null) return null;
    if (typeof value.effectiveness.score === "number" && (!Number.isFinite(value.effectiveness.score) || value.effectiveness.score < 0 || value.effectiveness.score > 1)) {
      return null;
    }
    const effectiveness: ExecutionEffectiveness = { score: value.effectiveness.score };
    const assessmentStatus = strictOptionalString(value.effectiveness.assessment_status);
    if (assessmentStatus === null) return null;
    if (assessmentStatus !== undefined && assessmentStatus.length > 0) effectiveness.assessmentStatus = assessmentStatus;
    if (!validOptionalDate(value.effectiveness.computed_at)) return null;
    const computedAt = asDate(value.effectiveness.computed_at);
    if (computedAt !== undefined) effectiveness.computedAt = computedAt;
    record.effectiveness = effectiveness;
  }
  if (value.signal_target !== undefined) {
    const signalTarget = verificationTargetRef(value.signal_target);
    if (signalTarget === null) return null;
    record.signalTarget = signalTarget;
  }
  if (value.remediation_target !== undefined) {
    const remediationTarget = verificationTargetRef(value.remediation_target);
    if (remediationTarget === null) return null;
    record.remediationTarget = remediationTarget;
  }
  return record;
}

/** Completeness pairs with state per the contract; anything else is invalid. */
function completenessMatches(envelope: ParsedEnvelope): boolean {
  const completeness = envelope.body.completeness;
  if (envelope.state === "partial") return completeness === "partial";
  return completeness === "complete";
}

/**
 * Read the executions family through the pinned kubernaut contract. The
 * caller supplies the fetch function (the host wraps its own auth seam);
 * this adapter never retries, caches, or falls back — a failed read is an
 * honest fail-closed read state.
 */
export function createExecutionsRead(options: ExecutionsReadFactoryOptions = {}) {
  const getToken = options.getToken;
  const client = createConsoleApiClient({ fetchImpl: options.fetchImpl ?? globalThis.fetch.bind(globalThis), baseUrl: options.baseUrl ?? "" });
  const budget = Math.max(1, options.timeoutMs ?? DEFAULT_EXECUTIONS_TIMEOUT_MS);

  /** Discriminated generated-route request: each route reaches its own fully typed call. */
  type ExecutionsRoute =
    | { route: "list"; workflowId?: string; cursor?: string }
    | { route: "detail"; executionId: string }
    | { route: "verification"; executionId: string };

  async function send(request: ExecutionsRoute): Promise<{ ok: boolean; status: number; body: unknown } | typeof TIMEOUT> {
    const startedAt = Date.now();
    let token = "";
    if (getToken) {
      let tokenTimeoutId: ReturnType<typeof setTimeout> | undefined;
      try {
        // The losing promise gets a noop catch (#424 race hygiene).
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
      } catch (error) {
        // A typed temporary dependency failure (the auth seam is briefly
        // unreachable) is the honest unavailable — with a message that
        // names the local auth dependency, never a fabricated server
        // status. Every other rejection is the honest forbidden with its
        // own distinct message: a token-provider failure is not "access
        // denied" and must not read as one. In both cases no request
        // issues and the message routes through the adapters' normal
        // serverMessage surfacing (AU-3).
        if (error instanceof AuthenticationUnavailableError) {
          return { ok: false, status: 503, body: { state: "unavailable", message: "Authentication is temporarily unavailable." } };
        }
        return { ok: false, status: 401, body: { state: "forbidden", message: "Authentication is required for the executions read." } };
      } finally {
        // The race timer is released on EVERY exit — a promptly acquired
        // token, a racing timeout (TIMEOUT return), a rejecting provider
        // and the overdue check alike — so no pending timer stacks per
        // read.
        if (tokenTimeoutId !== undefined) clearTimeout(tokenTimeoutId);
      }
    }
    // Race the transport AND the body parse against the deadline: an
    // injected dependency that ignores the abort signal, or a response
    // whose headers arrive but whose body stalls, still resolves the read
    // as the honest timeout. The generated client never consumes an ok
    // body (parseAs "stream"); non-ok bodies arrive pre-parsed via errorBody.
    const controller = new AbortController();
    const remaining = Math.max(1, budget - (Date.now() - startedAt));
    let timeoutId: ReturnType<typeof setTimeout> | undefined;
    const deadlineId = { timedOut: false };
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
      // Each route reaches its own fully typed generated call — required
      // path parameters are enforced by the seam's conditional arity.
      const issued =
        request.route === "list"
          ? consoleApiGet(client, LIST_PATH, {
              // SI-10: a query key is present on the wire only when the
              // caller supplied a value; an absent filter stays absent.
              params: request.workflowId !== undefined || request.cursor !== undefined
                ? {
                    query: {
                      ...(request.workflowId !== undefined ? { workflowId: request.workflowId } : {}),
                      ...(request.cursor !== undefined ? { cursor: request.cursor } : {}),
                    },
                  }
                : undefined,
              headers,
              credentials: "same-origin",
              cache: "no-store",
              signal: controller.signal,
            })
          : request.route === "detail"
            ? consoleApiGet(client, DETAIL_PATH, {
                params: { path: { executionID: request.executionId } },
                headers,
                credentials: "same-origin",
                cache: "no-store",
                signal: controller.signal,
              })
            : consoleApiGet(client, VERIFICATION_PATH, {
                params: { path: { executionID: request.executionId } },
                headers,
                credentials: "same-origin",
                cache: "no-store",
                signal: controller.signal,
              });
      // The losing promise gets a noop catch (#424 race hygiene).
      issued.catch(() => undefined);
      const read = await Promise.race([issued, deadline]);
      // Elapsed time, not only the timer flag, governs: a response can win
      // the race at or past the deadline instant (the timer callback may be
      // delayed behind sync work) — a late result is still the honest
      // timeout, never accepted. Timer cleanup stays in finally; the guard
      // only checks the clock (the clusters-read discipline).
      if (read === TIMEOUT || Date.now() - startedAt >= budget) return TIMEOUT;
      const { response, errorBody } = read;
      let body: unknown = undefined;
      if (response.ok) {
        try {
          // The losing promise gets a noop catch (#424 race hygiene).
          const jsonPromise = response.json();
          jsonPromise.catch(() => undefined);
          body = await Promise.race([jsonPromise, deadline]);
        } catch {
          // A failed body read past the deadline is the timeout, not an
          // invalid response — the budget already expired.
          if (deadlineId.timedOut || Date.now() - startedAt >= budget) return TIMEOUT;
          body = undefined;
        }
      } else {
        body = errorBody;
      }
      if (body === TIMEOUT || Date.now() - startedAt >= budget) return TIMEOUT;
      return { ok: response.ok, status: response.status, body };
    } catch {
      if (deadlineId.timedOut) return TIMEOUT;
      return { ok: false, status: 0, body: undefined };
    } finally {
      if (timeoutId !== undefined) clearTimeout(timeoutId);
    }
  }

  /** Surfaces the server's safe ConsoleStateEnvelope message when present (AU-3). */
  function serverMessage(body: unknown): string | undefined {
    return isRecord(body) && typeof body.message === "string" && body.message.length > 0 ? body.message : undefined;
  }

  /** 400 maps list→unavailable (a bad request against the read itself) and
   * detail/verification→missing (an invalid reference). */
  function mapHttp(status: number, detail: boolean): ReadStatus | "unhandled" {
    if (status === 401 || status === 403) return "forbidden";
    if (status === 404) return detail ? "missing" : "unavailable";
    if (status === 400) return detail ? "missing" : "unavailable";
    return "unhandled";
  }

  async function readList(request: { workflowId?: string; cursor?: string } = {}): Promise<ExecutionListRead> {
    // SI-10: a whitespace-only filter is absent, never a supplied-but-empty
    // key (the server rejects those with 400 per the ratified D2 contract).
    const workflowId = request.workflowId !== undefined ? request.workflowId.trim() : undefined;
    const filteredWorkflowId = workflowId !== undefined && workflowId.length > 0 ? workflowId : undefined;
    const issued: ExecutionsRoute = { route: "list", ...(filteredWorkflowId !== undefined ? { workflowId: filteredWorkflowId } : {}), ...(request.cursor !== undefined ? { cursor: request.cursor } : {}) };
    const response = await send(issued);
    if (response === TIMEOUT) return { status: "unavailable", message: "The execution-history read timed out." };
    if (!response.ok) {
      const mapped = mapHttp(response.status, false);
      if (mapped !== "unhandled") return { status: mapped, message: serverMessage(response.body) };
      return { status: "unavailable", message: serverMessage(response.body) ?? `The execution-history read returned HTTP ${response.status}.` };
    }
    const envelope = parseEnvelope(response.body, true);
    if (envelope === null) return { status: "unavailable", message: "The execution-history read returned an invalid response." };
    const stateOnlyStatus = stateOnly(envelope.state);
    if (stateOnlyStatus !== null) return { status: stateOnlyStatus, message: envelope.message };
    // The list operation's population scoping gives success a SECOND legal
    // completeness pairing: unfiltered, when no record can be projected,
    // the pinned contract answers state success with completeness partial
    // — an incomplete read, never a fabricated confirmed-empty. state
    // partial pairs with partial; empty asserts a confirmed-empty first
    // page (complete). Any other pairing is invalid.
    const invalidList = { status: "unavailable" as const, message: "The execution-history read returned an invalid response." };
    const completeness = envelope.body.completeness;
    if (envelope.state === "partial" && completeness !== "partial") return invalidList;
    if (envelope.state === "empty" && completeness !== "complete") return invalidList;
    if ((envelope.state === "success" || envelope.state === "stale") && completeness !== "complete" && completeness !== "partial") return invalidList;
    const body = envelope.body;
    if (!Array.isArray(body.executions) || !isRecord(body.paging)) {
      return { status: "unavailable", message: "The execution-history read returned an invalid response." };
    }
    const rows: ExecutionRow[] = [];
    for (const item of body.executions) {
      const row = wireRow(item);
      if (row === null) return { status: "unavailable", message: "The execution-history read returned an invalid response." };
      // Filtered-population integrity (first and continuation pages alike):
      // with a workflowId filter, the pinned contract scopes the population
      // to records matching the exact id — a served row outside that scope
      // is a contract violation, never rendered under the scoped heading.
      if (filteredWorkflowId !== undefined && row.workflow.workflowId !== filteredWorkflowId) {
        return { status: "unavailable", message: "The execution-history read returned an invalid response." };
      }
      rows.push(row);
    }
    const paging = body.paging;
    // limit is a pinned integer (1..500; the ratified per-route range — the
    // server default 100 when omitted): a non-integer echo fails closed.
    if (typeof paging.has_more !== "boolean" || typeof paging.limit !== "number" || !Number.isInteger(paging.limit) || paging.limit < LIMIT_MIN || paging.limit > LIMIT_MAX) {
      return { status: "unavailable", message: "The execution-history read returned an invalid response." };
    }
    let nextCursor: string | undefined;
    if (paging.next_cursor !== undefined) {
      // Continuations are server-issued v1:<offset> tokens (pinned OAS
      // pattern); any other shape is a contract violation, never surfaced
      // as a continuation the page would round-trip.
      if (typeof paging.next_cursor !== "string" || !CURSOR_PATTERN.test(paging.next_cursor)) {
        return { status: "unavailable", message: "The execution-history read returned an invalid response." };
      }
      nextCursor = paging.next_cursor;
    }
    // An issued continuation always advances past the served page: a page
    // answering a cursor with the same cursor would loop forever, and the
    // pinned v1:<offset> format makes backward tokens observable — a
    // continuation that moves backwards cannot be issued by a conforming
    // server, so it fails closed (the token itself is never rewritten).
    if (request.cursor !== undefined && nextCursor === request.cursor) {
      return { status: "unavailable", message: "The execution-history read returned an invalid response." };
    }
    if (request.cursor !== undefined && nextCursor !== undefined) {
      const requestedOffset = Number(request.cursor.slice(3));
      const nextOffset = Number(nextCursor.slice(3));
      if (!(nextOffset > requestedOffset)) {
        return { status: "unavailable", message: "The execution-history read returned an invalid response." };
      }
    }
    if (envelope.state === "empty" && rows.length > 0) return { status: "unavailable", message: "The execution-history read returned an invalid response." };
    // A confirmed-empty first page (offset 0, no skipped records, per the
    // operation contract) cannot honestly claim more pages exist, and an
    // empty state answering a CURSOR is page drift (state success per the
    // contract) — never a re-confirmed empty continuation.
    if (envelope.state === "empty" && paging.has_more) return { status: "unavailable", message: "The execution-history read returned an invalid response." };
    if (envelope.state === "empty" && request.cursor !== undefined) return { status: "unavailable", message: "The execution-history read returned an invalid response." };
    if (envelope.state === "empty") {
      return { status: "empty", rows, provenance: { source: "workflow-execution", observedAt: envelope.observedAt }, limit: paging.limit, hasMore: false };
    }
    return {
      // A partial-loaded page (either its own state or the completeness
      // pairing above) reads as partial: an incomplete read, never a
      // confirmed empty total.
      status: completeness === "partial" ? "partial" : dataStatus(envelope.state),
      rows,
      message: envelope.message,
      provenance: { source: "workflow-execution", observedAt: envelope.observedAt },
      limit: paging.limit,
      // has_more is CONSERVATIVE (true whenever the page is full and
      // further-row existence is unknown); the schema does not tie a
      // continuation token to it. A conservative has_more without a
      // cursor keeps the honest data and the more-may-exist note on the
      // page (no Load More affordance can render — there is no token to
      // pass), rather than withholding a legitimately served page or
      // synthesizing a continuation the server did not issue.
      nextCursor: paging.has_more ? nextCursor : undefined,
      hasMore: paging.has_more,
    };
  }

  async function readExecution(executionId: string): Promise<ExecutionRead> {
    // The reference is validated AS DECODED — never rewritten first. A
    // padded id (` we-abc-123`, e.g. from /executions/%20we-abc-123) is
    // malformed, not silently resolved to a different execution (the OAS
    // path pattern permits no whitespace). NOTE: this deliberately
    // diverges from investigations-read.ts:579, which still trims rr_id.
    const id = executionId;
    if (!id || !validExecutionReference(id)) {
      return { status: "missing", message: "The requested execution reference is malformed." };
    }
    const response = await send({ route: "detail", executionId: id });
    if (response === TIMEOUT) return { status: "unavailable", message: "The execution read timed out." };
    if (!response.ok) {
      const mapped = mapHttp(response.status, true);
      if (mapped !== "unhandled") return { status: mapped, message: serverMessage(response.body) };
      return { status: "unavailable", message: serverMessage(response.body) ?? `The execution read returned HTTP ${response.status}.` };
    }
    const envelope = parseEnvelope(response.body, true);
    if (envelope === null) return { status: "unavailable", message: "The execution read returned an invalid response." };
    const stateOnlyStatus = stateOnly(envelope.state);
    if (stateOnlyStatus !== null) return { status: stateOnlyStatus, message: envelope.message };
    if (!completenessMatches(envelope)) return { status: "unavailable", message: "The execution read returned an invalid response." };
    // Classification order (exact-identity binding, per the module doc):
    // (1) the echoed id must be a string — a non-string or absent id is a
    // malformed shape and fails closed as unavailable, never a missing
    // record; (2) the record's shape (namespace, workflow ref, target,
    // row fields) validates INDEPENDENTLY of the request id — via the
    // same wireRecord used for projection, bound against the record's own
    // echoed id — so a malformed body cannot hide behind an id mismatch;
    // (3) only a shape-VALID record carrying a different id is the honest
    // missing (no substitution); the equality check carries the request
    // binding.
    const recordBody = envelope.body.execution;
    if (!isRecord(recordBody) || typeof recordBody.id !== "string") {
      return { status: "unavailable", message: "The execution read returned an invalid response." };
    }
    const shaped = wireRecord(recordBody, recordBody.id);
    if (shaped === null) return { status: "unavailable", message: "The execution read returned an invalid response." };
    if (recordBody.id !== id) {
      return { status: "missing", message: "The requested execution does not exist or is out of scope." };
    }
    return { status: dataStatus(envelope.state), record: shaped, message: envelope.message, provenance: { source: "workflow-execution", observedAt: envelope.observedAt } };
  }

  async function readVerification(executionId: string): Promise<ExecutionVerificationRead> {
    // As decoded, never rewritten (same rule as the detail read).
    const id = executionId;
    if (!id || !validExecutionReference(id)) {
      return { status: "missing", message: "The requested execution reference is malformed." };
    }
    const response = await send({ route: "verification", executionId: id });
    if (response === TIMEOUT) return { status: "unavailable", message: "The verification read timed out." };
    if (!response.ok) {
      const mapped = mapHttp(response.status, true);
      if (mapped !== "unhandled") return { status: mapped, message: serverMessage(response.body) };
      return { status: "unavailable", message: serverMessage(response.body) ?? `The verification read returned HTTP ${response.status}.` };
    }
    const envelope = parseEnvelope(response.body, false);
    if (envelope === null) return { status: "unavailable", message: "The verification read returned an invalid response." };
    const stateOnlyStatus = stateOnly(envelope.state);
    if (stateOnlyStatus !== null) return { status: stateOnlyStatus, message: envelope.message };
    if (!completenessMatches(envelope)) return { status: "unavailable", message: "The verification read returned an invalid response." };
    const body = envelope.body;
    // Exact-identity binding: the envelope must echo the requested id
    // (non-empty, within the pinned bound).
    if (typeof body.execution_id !== "string" || body.execution_id.length === 0 || body.execution_id.length > EXECUTION_ID_MAX_LENGTH) {
      return { status: "unavailable", message: "The verification read returned an invalid response." };
    }
    if (body.execution_id !== id) return { status: "missing", message: "The requested execution does not exist or is out of scope." };
    const record = wireVerification(body.verification, id);
    if (record === null) return { status: "unavailable", message: "The verification read returned an invalid response." };
    // Explicit absence markers (e.g. effectiveness in a nil-DS deployment)
    // render explicitly on the screen; they pass through verbatim.
    let missingFields: string[] | undefined;
    if (body.missing_fields !== undefined) {
      if (!Array.isArray(body.missing_fields)) return { status: "unavailable", message: "The verification read returned an invalid response." };
      for (const marker of body.missing_fields) {
        if (typeof marker !== "string") return { status: "unavailable", message: "The verification read returned an invalid response." };
      }
      missingFields = body.missing_fields;
    }
    const result: ExecutionVerificationRead = {
      status: dataStatus(envelope.state),
      verification: record,
      provenance: { source: "workflow-execution", observedAt: envelope.observedAt },
    };
    if (missingFields !== undefined) result.missingFields = missingFields;
    if (envelope.message !== undefined) result.message = envelope.message;
    return result;
  }

  return { readList, readExecution, readVerification };
}

/** Host wiring: the adapter's reads as the pages' read service. */
export interface ExecutionsReadService {
  /** Referentially stable live reads; a changed identity refetches. */
  readList: (request?: { workflowId?: string; cursor?: string }) => Promise<ExecutionListRead>;
  readExecution: (executionId: string) => Promise<ExecutionRead>;
  readVerification: (executionId: string) => Promise<ExecutionVerificationRead>;
}

export function createExecutionsReadService(options: ExecutionsReadFactoryOptions): ExecutionsReadService {
  const read = createExecutionsRead(options);
  return { readList: read.readList, readExecution: read.readExecution, readVerification: read.readVerification };
}
