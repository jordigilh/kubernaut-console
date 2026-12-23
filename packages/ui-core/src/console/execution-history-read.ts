// Console-side adapter for the audit-reconstructed execution-HISTORY read
// family (issue #381; upstream kubernaut #2833 / PR #2837 delivered at pin 008641737, now at pin 44c62c813).
//
// Both reads go through the generated-client seam (DD-API-001, console#313)
// over the pinned OAS contract:
//   GET /api/v1/console/execution-history                   — paged list
//   GET /api/v1/console/execution-history/{executionID}     — typed record
//
// This family is a deliberate SIBLING of the live executions read
// (executions-read.ts, #319) — never a query-param mode on it:
// - The envelope source const is `workflow-execution-history` and is
//   validated strictly; a live `workflow-execution` body (or any other
//   const) fails closed, so a history page can never render as live and a
//   live page can never render as history (the two row families stay
//   separately qualified by construction).
// - History envelopes carry NO freshness block: a reconstruction is not an
//   observed-now live read, and observed_at IS the time of reconstruction
//   (CC7.2 provenance). This adapter never requires freshness — history
//   must fail closed for the right reason, never because a live-family
//   requirement leaked in.
// - Honesty (AU-11): the effective window bounds echo verbatim
//   (ConsoleExecutionHistoryWindow), `events_truncated` marks a page built
//   from the newest retained events (never the complete in-window
//   population) and `identity_loss` marks that absence claims and
//   newest-match selections are uncertain. Both echo through to the
//   caller; no total is implied anywhere.
// - Empty semantics: `state empty` is honored ONLY on a confirmed empty
//   population — correlation mode with no audit events, or a windowed page
//   with neither identifiable nor skipped rows AND no events_truncated
//   retrieval cap. Any identity_loss signal makes absence claims uncertain
//   in EITHER mode, so an empty claim under it fails closed too. Every
//   other page is state success; an empty claim contradicting the payload,
//   a cursor, has_more, a stray continuation token, or a truncation/loss
//   signal fails closed.
// - Provenance: observed_at is the time of reconstruction; rows guarantee
//   id + completeness; missing_fields markers ("dimension: reason") pass
//   through verbatim — absent-by-design dimensions are marked, never
//   fabricated. A contradictory event chain is a per-row error with the
//   derived dimensions withheld — never best-effort.
// - The detail route resolves by exact-identity binding (the echoed
//   execution_id must equal the request, and the row must carry that same
//   id); a scan that cannot prove absence answers 404/503 and maps to the
//   honest missing/unavailable — never a substitution. A 400 (malformed
//   reference or row address) is refused INPUT and maps to unavailable on
//   both routes — never presented as confirmed absence (the live family
//   maps detail 400 to missing; that divergence is deliberate). state
//   empty is list-only: a detail envelope claiming it fails closed.
// - SI-10: the correlationId query filter is validated as a DNS-1123
//   subdomain at the adapter gate (invalid values are rejected, never
//   broadened to the windowed list); a whitespace-only filter is absent,
//   never a supplied-but-empty key. The detail route's qualified row
//   address scope params (correlationId/clusterId/namespace) are forwarded
//   EXACTLY as supplied — a deliberately supplied-but-empty value is the
//   caller's choice and the server rejects it with 400.
// - The #338-class dot-segment row gate: served row ids that cannot
//   address the detail route (".", "..", non-DNS-subdomain shapes) fail
//   the page closed, and a malformed detail reference fails closed as
//   missing without issuing a read — a reference is never rewritten.
// - Deadline honesty: one total budget spans token acquisition, transport
//   and the body-parse race (Symbol sentinel), exactly like the sibling
//   families.
// - No retry, no cache, no fixture fallback inside this adapter.

import { createConsoleApiClient, consoleApiGet, type ConsoleGetPath } from "./rest-client/client";
import { validExecutionReference, type ExecutionEffectiveness } from "./executions-read";
import { AuthenticationUnavailableError } from "../providers/auth";
import type { FetchFn } from "../providers/config";
import type { ReadStatus } from "./foundation";

export const EXECUTION_HISTORY_LIST_PATH = "/api/v1/console/execution-history";

// Generated path literals (DD-API-001): both must exist verbatim in the
// pinned OAS contract; a renamed upstream route fails the build here.
const LIST_PATH = EXECUTION_HISTORY_LIST_PATH satisfies ConsoleGetPath;
const DETAIL_PATH = "/api/v1/console/execution-history/{executionID}" satisfies ConsoleGetPath;

/** Server-emitted projection states (OpenAPI ConsoleReadState). */
type ConsoleWireState = "success" | "empty" | "partial" | "stale" | "unavailable" | "forbidden" | "not_found";
const WIRE_STATES: readonly ConsoleWireState[] = ["success", "empty", "partial", "stale", "unavailable", "forbidden", "not_found"];

/** Reconstructed lifecycle phases (the WorkflowExecution CRD phase vocabulary). */
const PHASES: readonly string[] = ["Pending", "Running", "Cancelling", "Completed", "Failed", "Cancelled"];

/** Sanitized structured-failure classification reasons (DD-CONTRACT-001 v1.3). */
const FAILURE_REASONS: readonly string[] = ["OOMKilled", "DeadlineExceeded", "Forbidden", "ResourceExhausted", "ConfigurationError", "ImagePullBackOff", "TaskFailed", "UnsupportedEngine", "Unknown", "Deduplicated"];

/** EA-recorded verification lifecycle phases and assessment reasons. */
const VERIFICATION_PHASES: readonly string[] = ["Pending", "WaitingForPropagation", "Stabilizing", "Assessing", "Cancelling", "Completed", "Failed", "Cancelled"];
const ASSESSMENT_REASONS: readonly string[] = ["Full", "Partial", "NoExecution", "MetricsTimedOut", "Expired", "SpecDrift", "AlertDecayTimeout", "Unrecoverable"];

/** RR-recorded application outcomes (separately qualified, never merged). */
const APPLICATION_OUTCOMES: readonly string[] = ["Remediated", "NoActionRequired", "ManualReviewRequired", "VerificationTimedOut", "Inconclusive", "DryRun"];

/** Row-error codes carried verbatim from the DS reconstruction. */
const ROW_ERROR_CODES: readonly string[] = ["contradictory-events"];

/** RFC 3339 date-time, lenient on case and optional fractional seconds. */
const RFC3339_PATTERN = /^\d{4}-\d{2}-\d{2}[Tt ]\d{2}:\d{2}:\d{2}(\.\d+)?([Zz]|[+-]\d{2}:\d{2})$/;

/** Opaque DS continuation tokens (pinned OAS pattern, base64url-class). */
const DS_CURSOR_PATTERN = /^[A-Za-z0-9_-]+$/;

/** The pin's bounded check on request cursors (the DS worst-case mint is ≈8328). */
const CURSOR_MAX_LENGTH = 16384;

/** One validator for BOTH cursor directions (request and echoed next_cursor):
 * a continuation the adapter would refuse to send is never offered either. */
function validDsCursor(value: string): boolean {
  return DS_CURSOR_PATTERN.test(value) && value.length <= CURSOR_MAX_LENGTH;
}

/** RemediationRequest names are RFC 1123 DNS subdomains (max 253 chars) —
 * the exact-identity reconstruction join key; invalid values are rejected
 * at this gate, never broadened to the windowed list. Exported so the
 * screens apply the SAME pattern when deciding whether a recorded address
 * can open an exact detail link (no duplicated drift). */
export const CORRELATION_ID_PATTERN = /^[a-z0-9]([-a-z0-9]*[a-z0-9])?(\.[a-z0-9]([-a-z0-9]*[a-z0-9])?)*$/;
export const CORRELATION_ID_MAX_LENGTH = 253;

/** DNS-1123 label (the detail route's namespace parameter pattern): the
 * screens share it for the exact-address gate. */
export const NAMESPACE_PATTERN = /^[a-z0-9]([-a-z0-9]*[a-z0-9])?$/;
export const NAMESPACE_MAX_LENGTH = 63;

/** Ratified per-route limit: 1..200, DS default 50. */
const LIMIT_MIN = 1;
const LIMIT_MAX = 200;

/** Pinned contract bounds (maxLength in the OAS spec). */
export const CLUSTER_ID_MAX_LENGTH = 253;
const EXECUTION_ID_MAX_LENGTH = 253;

/** Deadline sentinel: a Symbol cannot collide with any body or token value. */
const TIMEOUT = Symbol("execution-history-read-deadline");

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function asString(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

/** A present-but-NON-STRING value in a declared optional string field is a
 * contract violation and fails the body closed — never a silent drop. An
 * empty string stays a present string. */
function strictOptionalString(value: unknown): string | undefined | null {
  if (value === undefined) return undefined;
  if (typeof value !== "string") return null;
  return value;
}

/** RFC 3339 validation beyond layout: the calendar date and time-of-day
 * must be real (same defense-in-depth as executions-read), INCLUDING
 * explicit time-of-day bounds — hour < 24, minute < 60, second < 60 —
 * because spec-compliant engines may accept hour 24 (e.g. Node's
 * Date.parse reads 2026-12-14T24:00:00Z as the next midnight) and the
 * adapter returns the ORIGINAL string as provenance, never a re-parsed
 * value. */
function isValidRfc3339(value: string): boolean {
  if (!RFC3339_PATTERN.test(value)) return false;
  const year = Number(value.slice(0, 4));
  const month = Number(value.slice(5, 7));
  const day = Number(value.slice(8, 10));
  const hour = Number(value.slice(11, 13));
  const minute = Number(value.slice(14, 16));
  const second = Number(value.slice(17, 19));
  if (hour > 23 || minute > 59 || second > 59) return false;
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

function optionalEnum(value: unknown, allowed: readonly string[]): string | undefined | null {
  if (value === undefined) return undefined;
  if (typeof value !== "string" || !allowed.includes(value)) return null;
  return value;
}

/** The window bounds actually served (AU-11 window honesty), validated
 * strictly: all six required members must be well-formed, since/until are
 * optional real dates, and the `applied` flag must match the mode the
 * client requested (correlation mode applies no window). */
export interface ExecutionHistoryWindow {
  tier1Window: string;
  tier2Window: string;
  effectiveWindow: string;
  applied: boolean;
  eventsTruncated: boolean;
  identityLoss: boolean;
  since?: string;
  until?: string;
}

/** Compare two validated RFC 3339 timestamps WITHOUT discarding the
 * fractional-second remainder: Date.parse truncates to milliseconds and
 * NUMERIC addition of the fraction collapses at epoch magnitude (both
 * .000000002 and .000000001 round to the same double). The comparison is
 * therefore two-stage: the WHOLE-SECOND instants compare via Date.parse
 * (offsets normalized), and only when those are equal do the fractional
 * digits compare — as RIGHT-padded strings (the ORIGINAL fraction digits,
 * never trimmed: a regex trim of a long zero run backtracks quadratically,
 * and padding alone already makes .1 == .10 == .100...), never converted
 * to a number against the epoch. Trailing-zero fractions are value-equal
 * (.1 == .10); equal instants expressed with different offsets still
 * compare equal. */
function instantLess(a: string, b: string): boolean {
  const pattern = /^(\d{4}-\d{2}-\d{2}[Tt ]\d{2}:\d{2}:\d{2})(?:\.(\d+))?([Zz]|[+-]\d{2}:\d{2})$/;
  const matchA = pattern.exec(a);
  const matchB = pattern.exec(b);
  if (matchA === null || matchB === null) return false;
  const secondsA = Date.parse(`${matchA[1].replace(" ", "T").replace("t", "T")}${matchA[3].replace("z", "Z")}`);
  const secondsB = Date.parse(`${matchB[1].replace(" ", "T").replace("t", "T")}${matchB[3].replace("z", "Z")}`);
  if (secondsA !== secondsB) return secondsA < secondsB;
  // Linear-time compare: right-pad the ORIGINAL fractions to equal width
  // (a missing fraction pads as ""->width, equal to an all-zero fraction).
  const fractionA = matchA[2] ?? "";
  const fractionB = matchB[2] ?? "";
  const width = Math.max(fractionA.length, fractionB.length);
  return fractionA.padEnd(width, "0") < fractionB.padEnd(width, "0");
}

function wireWindow(value: unknown, correlationMode: boolean): ExecutionHistoryWindow | null {
  if (!isRecord(value)) return null;
  const tier1 = asString(value.tier1_window);
  const tier2 = asString(value.tier2_window);
  const effective = asString(value.effective_window);
  if (tier1 === undefined || tier2 === undefined || effective === undefined) return null;
  if (typeof value.applied !== "boolean") return null;
  if (typeof value.events_truncated !== "boolean") return null;
  if (typeof value.identity_loss !== "boolean") return null;
  // Mode consistency: a correlation-scoped read applies no window; a
  // windowed read must claim its window. A contradiction is a contract
  // violation, never a silently-accepted bound.
  if (value.applied === correlationMode) return null;
  if (!validOptionalDate(value.since) || !validOptionalDate(value.until)) return null;
  const since = asDate(value.since);
  const until = asDate(value.until);
  // Correlation mode carries no bounds at all (the contract omits since/
  // until there); windowed mode may omit either bound but must not echo
  // them in reverse order.
  if (!value.applied && (since !== undefined || until !== undefined)) return null;
  // Precision-preserving order check: Date.parse alone truncates to
  // milliseconds and would accept reversed sub-millisecond bounds.
  if (since !== undefined && until !== undefined && instantLess(until, since)) return null;
  const window: ExecutionHistoryWindow = {
    tier1Window: tier1,
    tier2Window: tier2,
    effectiveWindow: effective,
    applied: value.applied,
    eventsTruncated: value.events_truncated,
    identityLoss: value.identity_loss,
  };
  if (since !== undefined) window.since = since;
  if (until !== undefined) window.until = until;
  return window;
}

/** Reconstructed workflow snapshot reference; every member optional and
 * carried verbatim from the audit events — no member is fabricated. */
export interface ExecutionHistoryWorkflowRef {
  workflowId?: string;
  workflowName?: string;
  actionType?: string;
  version?: string;
}

/** Reconstructed target identity; the block is omitted (and marked) when
 * no audit event carried it. */
export interface ExecutionHistoryTarget {
  resource: string;
  clusterId?: string;
}

/** One reconstructed phase-trajectory entry, in event order. */
export interface ExecutionHistoryPhaseStep {
  phase: string;
  previousPhase?: string;
  timestamp?: string;
}

/** Sanitized reconstructed failure projection; was_execution_failure is
 * carried only when the audit event recorded it (unset = unknown). The
 * schema requires no member: a failure block may carry only the recorded
 * flag (an unclassified failure is an unknown reason, never a fabricated
 * classification). */
export interface ExecutionHistoryFailure {
  reason?: string;
  failedTask?: string;
  failedStep?: string;
  wasExecutionFailure?: boolean;
}

/** Explicit contradictory-chain error carried verbatim; the derived
 * dimensions are withheld, never back-filled. */
export interface ExecutionHistoryRowError {
  code: string;
  detail: string;
}

export interface ExecutionHistoryComponentScore {
  assessed: boolean;
  /** Absent when the component was not assessed or the recorded value is
   * outside the published 0-1 range. */
  score?: number;
}

/** Reconstructed hash-comparison evidence; current_spec_hash requires a
 * live assessment and is NEVER part of a reconstruction (it rides the
 * row's missing_fields instead). */
export interface ExecutionHistoryHash {
  preRemediationSpecHash?: string;
  postRemediationSpecHash?: string;
  hashMatch?: boolean;
}

export interface ExecutionHistoryLifecycle {
  phase?: string;
  assessmentReason?: string;
  completedAt?: string;
  validityDeadline?: string;
}

export interface ExecutionHistoryApplication {
  overallPhase?: string;
  outcome?: string;
}

export interface ExecutionHistoryAssessment {
  assessmentReason?: string;
  /** Only recorded component pairs appear; absent components are omitted. */
  components: Partial<Record<"health" | "hash" | "alert" | "metrics", ExecutionHistoryComponentScore | ExecutionHistoryHash>>;
}

/** Reconstructed signal (alert resolution) dimension; the assessed/score
 * pair is present ONLY when an alert-assessed audit event recorded it. */
export interface ExecutionHistorySignal {
  assessed?: boolean;
  score?: number;
  name?: string;
  alertResolved?: boolean;
  activeCount?: number;
}

/** Separately qualified reconstructed verification dimensions; the
 * effectiveness dimension carries the #2842 ROW-QUALIFIED score riding
 * the DS reconstruction row (cluster-qualified by construction) when the
 * DS row carried one — a withheld or absent score surfaces via the
 * per-case `effectiveness` missing_fields marker instead, never a
 * fabricated score and never aggregated into a total. */
export interface ExecutionHistoryVerification {
  lifecycle?: ExecutionHistoryLifecycle;
  application?: ExecutionHistoryApplication;
  assessment?: ExecutionHistoryAssessment;
  effectiveness?: ExecutionEffectiveness;
  signal?: ExecutionHistorySignal;
  recovery?: ExecutionHistoryComponentScore;
}

/** One sanitized audit-reconstructed execution row. */
export interface ExecutionHistoryRow {
  id: string;
  namespace?: string;
  clusterId?: string;
  correlationId?: string;
  workflow?: ExecutionHistoryWorkflowRef;
  target?: ExecutionHistoryTarget;
  phase?: string;
  phaseHistory?: readonly ExecutionHistoryPhaseStep[];
  createdAt?: string;
  startedAt?: string;
  completedAt?: string;
  /** Recorded human-readable execution duration, verbatim. */
  duration?: string;
  failure?: ExecutionHistoryFailure;
  error?: ExecutionHistoryRowError;
  verification?: ExecutionHistoryVerification;
  /** Per-dimension absence markers ("dimension: reason"), verbatim. */
  missingFields?: readonly string[];
  completeness: "complete" | "partial";
}

export interface ExecutionHistoryListRead {
  status: ReadStatus;
  message?: string;
  /** Present for ready/partial/stale/empty; withheld otherwise (AC-6). */
  rows?: readonly ExecutionHistoryRow[];
  provenance?: { source: string; observedAt: string };
  /** The effective window bounds actually served (AU-11). */
  window?: ExecutionHistoryWindow;
  /** Effective page-size echo validated against the ratified 1..200 range. */
  limit?: number;
  /** DS continuation; present only when has_more is true and the server
   * issued a token (a conservative has_more without a token stays honest
   * — no token is synthesized). */
  nextCursor?: string;
  hasMore?: boolean;
}

export interface ExecutionHistoryDetailRead {
  status: ReadStatus;
  message?: string;
  record?: ExecutionHistoryRow;
  /** Envelope-level absence markers, rendered explicitly, never hidden. */
  missingFields?: readonly string[];
  provenance?: { source: string; observedAt: string };
}

export interface ExecutionHistoryReadFactoryOptions {
  /** Host auth boundary; an empty token omits the Authorization header. */
  getToken?: () => Promise<string> | string;
  fetchImpl?: FetchFn;
  baseUrl?: string;
  /** Total budget across token acquisition and the read; default 10s. */
  timeoutMs?: number;
}

const DEFAULT_EXECUTION_HISTORY_TIMEOUT_MS = 10_000;

interface ParsedEnvelope {
  state: ConsoleWireState;
  message?: string;
  observedAt: string;
  body: Record<string, unknown>;
}

/** Common envelope fields; strict on the HISTORY source const and
 * observed_at. NO freshness block is required or consulted: a
 * reconstruction is not an observed-now live read (the deliberate
 * divergence from executions-read's parseEnvelope). */
function parseEnvelope(body: unknown): ParsedEnvelope | null {
  if (!isRecord(body)) return null;
  if (typeof body.state !== "string" || !WIRE_STATES.includes(body.state as ConsoleWireState)) return null;
  if (body.source !== "workflow-execution-history") return null;
  if (typeof body.observed_at !== "string" || !isValidRfc3339(body.observed_at)) return null;
  const message = typeof body.message === "string" && body.message.length > 0 ? body.message : undefined;
  return { state: body.state as ConsoleWireState, message, observedAt: body.observed_at, body };
}

/** Only the data-free projection states map directly; anything else needs its payload. */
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

function wireWorkflowRef(value: unknown): ExecutionHistoryWorkflowRef | null {
  if (!isRecord(value)) return null;
  const ref: ExecutionHistoryWorkflowRef = {};
  for (const [wireKey, key] of [["workflow_id", "workflowId"], ["workflow_name", "workflowName"], ["action_type", "actionType"], ["version", "version"]] as const) {
    const field = strictOptionalString(value[wireKey]);
    // Present non-string fails closed; every member is optional (verbatim).
    if (field === null) return null;
    if (field !== undefined && field.length > 0) ref[key] = field;
  }
  return ref;
}

function wireTarget(value: unknown): ExecutionHistoryTarget | null {
  if (!isRecord(value)) return null;
  // resource is required non-empty when the block is present (minLength 1).
  if (typeof value.resource !== "string" || value.resource.length === 0) return null;
  const target: ExecutionHistoryTarget = { resource: value.resource };
  const clusterId = strictOptionalString(value.cluster_id);
  if (clusterId === null) return null;
  if (clusterId !== undefined) {
    if (clusterId.length > CLUSTER_ID_MAX_LENGTH) return null;
    // An explicitly recorded EMPTY cluster id means the local hub cluster
    // (the live family's contract meaning) and is preserved verbatim;
    // only an omitted cluster_id stays absent.
    target.clusterId = clusterId;
  }
  return target;
}

function wirePhaseStep(value: unknown): ExecutionHistoryPhaseStep | null {
  if (!isRecord(value)) return null;
  if (typeof value.phase !== "string" || !PHASES.includes(value.phase)) return null;
  const step: ExecutionHistoryPhaseStep = { phase: value.phase };
  const previous = optionalEnum(value.previous_phase, PHASES);
  if (previous === null) return null;
  if (previous !== undefined) step.previousPhase = previous;
  if (!validOptionalDate(value.timestamp)) return null;
  const timestamp = asDate(value.timestamp);
  if (timestamp !== undefined) step.timestamp = timestamp;
  return step;
}

function wireFailure(value: unknown): ExecutionHistoryFailure | null {
  if (!isRecord(value)) return null;
  // reason is OPTIONAL (the schema requires no member): validate the enum
  // when present, never invent a classification for an unclassified
  // recorded failure.
  const failure: ExecutionHistoryFailure = {};
  const reason = optionalEnum(value.reason, FAILURE_REASONS);
  if (reason === null) return null;
  if (reason !== undefined) failure.reason = reason;
  const failedTask = strictOptionalString(value.failed_task);
  if (failedTask === null) return null;
  if (failedTask !== undefined && failedTask.length > 0) failure.failedTask = failedTask;
  const failedStep = strictOptionalString(value.failed_step);
  if (failedStep === null) return null;
  if (failedStep !== undefined && failedStep.length > 0) failure.failedStep = failedStep;
  // Carried only when recorded: unset is an unknown, never a fabricated
  // false — but a present non-boolean fails closed.
  if (value.was_execution_failure !== undefined) {
    if (typeof value.was_execution_failure !== "boolean") return null;
    failure.wasExecutionFailure = value.was_execution_failure;
  }
  return failure;
}

function wireRowError(value: unknown): ExecutionHistoryRowError | null {
  if (!isRecord(value)) return null;
  if (typeof value.code !== "string" || !ROW_ERROR_CODES.includes(value.code)) return null;
  if (typeof value.detail !== "string" || value.detail.length === 0) return null;
  return { code: value.code, detail: value.detail };
}

/** A recorded component pair: assessed is required; a score carried on a
 * NOT-ASSESSED component, or outside the 0-1 range, is a contract
 * violation — never clamped, never rendered. */
function wireComponentScore(value: unknown): ExecutionHistoryComponentScore | null {
  if (!isRecord(value)) return null;
  if (typeof value.assessed !== "boolean") return null;
  const score: ExecutionHistoryComponentScore = { assessed: value.assessed };
  if (value.score !== undefined) {
    if (!value.assessed) return null;
    if (typeof value.score !== "number" || !Number.isFinite(value.score) || value.score < 0 || value.score > 1) return null;
    score.score = value.score;
  }
  return score;
}

function wireHash(value: unknown): ExecutionHistoryHash | null {
  if (!isRecord(value)) return null;
  const hash: ExecutionHistoryHash = {};
  const pre = strictOptionalString(value.pre_remediation_spec_hash);
  if (pre === null) return null;
  if (pre !== undefined && pre.length > 0) hash.preRemediationSpecHash = pre;
  const post = strictOptionalString(value.post_remediation_spec_hash);
  if (post === null) return null;
  if (post !== undefined && post.length > 0) hash.postRemediationSpecHash = post;
  if (value.hash_match !== undefined) {
    if (typeof value.hash_match !== "boolean") return null;
    hash.hashMatch = value.hash_match;
  }
  return hash;
}

function wireAssessment(value: unknown): ExecutionHistoryAssessment | null {
  if (!isRecord(value)) return null;
  const assessmentReason = optionalEnum(value.assessment_reason, ASSESSMENT_REASONS);
  if (assessmentReason === null) return null;
  // components is required when the assessment block is present; only
  // recorded pairs appear — an absent component is omitted entirely,
  // never fabricated as {assessed: false}.
  if (!isRecord(value.components)) return null;
  const components: ExecutionHistoryAssessment["components"] = {};
  const health = value.components.health !== undefined ? wireComponentScore(value.components.health) : undefined;
  if (health === null) return null;
  if (health !== undefined) components.health = health;
  const alert = value.components.alert !== undefined ? wireComponentScore(value.components.alert) : undefined;
  if (alert === null) return null;
  if (alert !== undefined) components.alert = alert;
  const metrics = value.components.metrics !== undefined ? wireComponentScore(value.components.metrics) : undefined;
  if (metrics === null) return null;
  if (metrics !== undefined) components.metrics = metrics;
  const hash = value.components.hash !== undefined ? wireHash(value.components.hash) : undefined;
  if (hash === null) return null;
  if (hash !== undefined) components.hash = hash;
  const assessment: ExecutionHistoryAssessment = { components };
  if (assessmentReason !== undefined) assessment.assessmentReason = assessmentReason;
  return assessment;
}

function wireSignal(value: unknown): ExecutionHistorySignal | null {
  if (!isRecord(value)) return null;
  const signal: ExecutionHistorySignal = {};
  // The assessed/score pair appears only when an alert-assessed audit
  // event recorded it; a signal block without the pair carries no
  // assessed field at all (never a fabricated false).
  if (value.assessed !== undefined) {
    if (typeof value.assessed !== "boolean") return null;
    signal.assessed = value.assessed;
  }
  if (value.score !== undefined) {
    if (signal.assessed !== true) return null;
    if (typeof value.score !== "number" || !Number.isFinite(value.score) || value.score < 0 || value.score > 1) return null;
    signal.score = value.score;
  }
  const name = strictOptionalString(value.name);
  if (name === null) return null;
  if (name !== undefined && name.length > 0) signal.name = name;
  if (value.alert_resolved !== undefined) {
    if (typeof value.alert_resolved !== "boolean") return null;
    signal.alertResolved = value.alert_resolved;
  }
  if (value.active_count !== undefined) {
    if (typeof value.active_count !== "number" || !Number.isInteger(value.active_count)) return null;
    signal.activeCount = value.active_count;
  }
  return signal;
}

function wireVerification(value: unknown): ExecutionHistoryVerification | null {
  if (!isRecord(value)) return null;
  const verification: ExecutionHistoryVerification = {};
  if (value.lifecycle !== undefined) {
    if (!isRecord(value.lifecycle)) return null;
    const lifecycle: ExecutionHistoryLifecycle = {};
    // phase is OPTIONAL (C7, #2833): an assessment.completed event can
    // survive without the phase-transition audit — no phase is inferred.
    const phase = optionalEnum(value.lifecycle.phase, VERIFICATION_PHASES);
    if (phase === null) return null;
    if (phase !== undefined) lifecycle.phase = phase;
    const assessmentReason = optionalEnum(value.lifecycle.assessment_reason, ASSESSMENT_REASONS);
    if (assessmentReason === null) return null;
    if (assessmentReason !== undefined) lifecycle.assessmentReason = assessmentReason;
    if (!validOptionalDate(value.lifecycle.completed_at) || !validOptionalDate(value.lifecycle.validity_deadline)) return null;
    const completedAt = asDate(value.lifecycle.completed_at);
    if (completedAt !== undefined) lifecycle.completedAt = completedAt;
    const validityDeadline = asDate(value.lifecycle.validity_deadline);
    if (validityDeadline !== undefined) lifecycle.validityDeadline = validityDeadline;
    verification.lifecycle = lifecycle;
  }
  if (value.application !== undefined) {
    if (!isRecord(value.application)) return null;
    const application: ExecutionHistoryApplication = {};
    const overallPhase = strictOptionalString(value.application.overall_phase);
    if (overallPhase === null) return null;
    if (overallPhase !== undefined && overallPhase.length > 0) application.overallPhase = overallPhase;
    const outcome = optionalEnum(value.application.outcome, APPLICATION_OUTCOMES);
    if (outcome === null) return null;
    if (outcome !== undefined) application.outcome = outcome;
    verification.application = application;
  }
  if (value.assessment !== undefined) {
    const assessment = wireAssessment(value.assessment);
    if (assessment === null) return null;
    verification.assessment = assessment;
  }
  // The effectiveness dimension carries the #2842 ROW-QUALIFIED score
  // riding the DS reconstruction row when the DS row carried one
  // (cluster-qualified by construction); a withheld or absent score
  // surfaces via the per-case `effectiveness` missing_fields marker
  // instead. At the previous pin (008641737) this dimension was never
  // populated and a body claiming one failed closed — #2842 makes it
  // real wire data, so it validates like the live family's projection:
  // score is number-or-explicit-null in 0..1 (a recorded 0 on SpecDrift
  // is attribution-invalid drift data, never missing data), never
  // clamped, never fabricated.
  if (value.effectiveness !== undefined) {
    if (!isRecord(value.effectiveness)) return null;
    if (typeof value.effectiveness.score !== "number" && value.effectiveness.score !== null) return null;
    if (typeof value.effectiveness.score === "number" && (!Number.isFinite(value.effectiveness.score) || value.effectiveness.score < 0 || value.effectiveness.score > 1)) return null;
    const effectiveness: ExecutionEffectiveness = { score: value.effectiveness.score };
    const assessmentStatus = strictOptionalString(value.effectiveness.assessment_status);
    if (assessmentStatus === null) return null;
    if (assessmentStatus !== undefined && assessmentStatus.length > 0) effectiveness.assessmentStatus = assessmentStatus;
    if (!validOptionalDate(value.effectiveness.computed_at)) return null;
    const computedAt = asDate(value.effectiveness.computed_at);
    if (computedAt !== undefined) effectiveness.computedAt = computedAt;
    verification.effectiveness = effectiveness;
  }
  if (value.signal !== undefined) {
    const signal = wireSignal(value.signal);
    if (signal === null) return null;
    verification.signal = signal;
  }
  if (value.recovery !== undefined) {
    const recovery = wireComponentScore(value.recovery);
    if (recovery === null) return null;
    verification.recovery = recovery;
  }
  return verification;
}

/** Validate one reconstructed row strictly. `bound` is the id the row must
 * carry (its own id for list rows; the echoed execution_id for the detail
 * row — exact-identity binding). */
function wireRow(value: unknown, bound: string | undefined): ExecutionHistoryRow | null {
  if (!isRecord(value)) return null;
  // id is the row identity: required non-empty within the pinned bound and
  // addressable by the detail route (#338-class gate: ".", ".." and
  // non-DNS-subdomain shapes fail the page closed — they can never be
  // formatted into a detail link).
  const id = typeof value.id === "string" && value.id.length > 0 && value.id.length <= EXECUTION_ID_MAX_LENGTH ? value.id : undefined;
  if (id === undefined) return null;
  if (!validExecutionReference(id)) return null;
  if (bound !== undefined && id !== bound) return null;
  // completeness is required and pairs with the row's own honesty signals:
  // an error row is partial; a partial row must say why (markers or the
  // error); a complete row never carries an error.
  if (value.completeness !== "complete" && value.completeness !== "partial") return null;
  let missingFields: string[] | undefined;
  if (value.missing_fields !== undefined) {
    if (!Array.isArray(value.missing_fields)) return null;
    for (const marker of value.missing_fields) {
      if (typeof marker !== "string" || marker.length === 0) return null;
    }
    missingFields = value.missing_fields;
  }
  const hasError = value.error !== undefined;
  // A contradictory-chain row WITHHOLDS its derived dimensions (contract:
  // "the derived dimensions are withheld, never best-effort"): a phase or
  // phase trajectory served beside the error contradicts that — fail
  // closed. Identity and absence markers stay legal on error rows.
  if (hasError && (value.phase !== undefined || value.phase_history !== undefined)) return null;
  if (hasError && value.completeness !== "partial") return null;
  if (value.completeness === "partial" && !hasError && (missingFields === undefined || missingFields.length === 0)) return null;
  const row: ExecutionHistoryRow = { id, completeness: value.completeness };
  // namespace: optional within the pinned 63-char bound (marker rows have
  // none); a present non-string fails closed.
  if (value.namespace !== undefined) {
    if (typeof value.namespace !== "string" || value.namespace.length > NAMESPACE_MAX_LENGTH) return null;
    row.namespace = value.namespace;
  }
  if (value.cluster_id !== undefined) {
    const clusterId = strictOptionalString(value.cluster_id);
    if (clusterId === null) return null;
    if (clusterId !== undefined) {
      if (clusterId.length > CLUSTER_ID_MAX_LENGTH) return null;
      // An explicitly recorded EMPTY cluster id is the local hub cluster —
      // preserved verbatim (wireTarget's rule); only an omitted cluster_id
      // stays absent, and the two never collapse in the qualified identity.
      row.clusterId = clusterId;
    }
  }
  if (value.correlation_id !== undefined) {
    if (typeof value.correlation_id !== "string" || value.correlation_id.length > CORRELATION_ID_MAX_LENGTH) return null;
    row.correlationId = value.correlation_id;
  }
  if (value.workflow !== undefined) {
    const workflow = wireWorkflowRef(value.workflow);
    if (workflow === null) return null;
    row.workflow = workflow;
  }
  if (value.target !== undefined) {
    const target = wireTarget(value.target);
    if (target === null) return null;
    row.target = target;
  }
  const phase = optionalEnum(value.phase, PHASES);
  if (phase === null) return null;
  if (phase !== undefined) row.phase = phase;
  if (value.phase_history !== undefined) {
    if (!Array.isArray(value.phase_history)) return null;
    const steps: ExecutionHistoryPhaseStep[] = [];
    for (const step of value.phase_history) {
      const parsed = wirePhaseStep(step);
      if (parsed === null) return null;
      steps.push(parsed);
    }
    row.phaseHistory = steps;
  }
  if (!validOptionalDate(value.created_at) || !validOptionalDate(value.started_at) || !validOptionalDate(value.completed_at)) return null;
  const createdAt = asDate(value.created_at);
  if (createdAt !== undefined) row.createdAt = createdAt;
  const startedAt = asDate(value.started_at);
  if (startedAt !== undefined) row.startedAt = startedAt;
  const completedAt = asDate(value.completed_at);
  if (completedAt !== undefined) row.completedAt = completedAt;
  if (value.duration !== undefined) {
    if (typeof value.duration !== "string" || value.duration.length === 0) return null;
    row.duration = value.duration;
  }
  if (value.failure !== undefined) {
    const failure = wireFailure(value.failure);
    if (failure === null) return null;
    row.failure = failure;
  }
  if (hasError) {
    const error = wireRowError(value.error);
    if (error === null) return null;
    row.error = error;
  }
  if (value.verification !== undefined) {
    const verification = wireVerification(value.verification);
    if (verification === null) return null;
    row.verification = verification;
  }
  if (missingFields !== undefined) row.missingFields = missingFields;
  return row;
}

/** Validate the envelope-level missing_fields markers (verbatim strings). */
function envelopeMissingFields(value: unknown): readonly string[] | undefined | null {
  if (value === undefined) return undefined;
  if (!Array.isArray(value)) return null;
  for (const marker of value) {
    if (typeof marker !== "string" || marker.length === 0) return null;
  }
  return value;
}

/** History list request surface (all filters optional). Exported: the
 * adapter's returned read functions name it in their signatures, so the
 * emitted declarations must be able to reference it (TS4060). */
export interface HistoryListRequest {
  correlationId?: string;
  tier1Window?: string;
  tier2Window?: string;
  clusterId?: string;
  limit?: number;
  cursor?: string;
}

/** History detail qualified row address (forwarded EXACTLY as supplied).
 * Exported for the emitted declarations (TS4060). */
export interface HistoryDetailScope {
  correlationId?: string;
  clusterId?: string;
  namespace?: string;
}

/**
 * Read the audit-reconstructed execution-history family through the pinned
 * kubernaut contract. The caller supplies the fetch function (the host
 * wraps its own auth seam); this adapter never retries, caches, or falls
 * back — a failed read is an honest fail-closed read state.
 */
export function createExecutionHistoryRead(options: ExecutionHistoryReadFactoryOptions = {}) {
  const getToken = options.getToken;
  const client = createConsoleApiClient({ fetchImpl: options.fetchImpl ?? globalThis.fetch.bind(globalThis), baseUrl: options.baseUrl ?? "" });
  const budget = Math.max(1, options.timeoutMs ?? DEFAULT_EXECUTION_HISTORY_TIMEOUT_MS);

  /** Discriminated generated-route request. */
  type HistoryRoute =
    | { route: "list"; query: Record<string, string | number> }
    | { route: "detail"; executionId: string; query: Record<string, string> };

  async function send(request: HistoryRoute): Promise<{ ok: boolean; status: number; body: unknown } | typeof TIMEOUT> {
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
        // A rejection that arrives past the deadline is the honest timeout,
        // never a misclassified forbidden/unavailable (the elapsed-time
        // check the fulfillment paths already apply).
        if (Date.now() - startedAt >= budget) return TIMEOUT;
        // Same split as the sibling families: a typed temporary auth
        // dependency failure is the honest unavailable; every other
        // rejection is the honest forbidden. No request issues.
        if (error instanceof AuthenticationUnavailableError) {
          return { ok: false, status: 503, body: { state: "unavailable", message: "Authentication is temporarily unavailable." } };
        }
        return { ok: false, status: 401, body: { state: "forbidden", message: "Authentication is required for the reconstructed execution-history read." } };
      } finally {
        if (tokenTimeoutId !== undefined) clearTimeout(tokenTimeoutId);
      }
    }
    // Race the transport AND the body parse against the deadline.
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
              params: Object.keys(request.query).length > 0 ? { query: request.query } : undefined,
              headers,
              credentials: "same-origin",
              cache: "no-store",
              signal: controller.signal,
            })
          : consoleApiGet(client, DETAIL_PATH, {
              params: { path: { executionID: request.executionId }, ...(Object.keys(request.query).length > 0 ? { query: request.query } : {}) },
              headers,
              credentials: "same-origin",
              cache: "no-store",
              signal: controller.signal,
            });
      // The losing promise gets a noop catch (#424 race hygiene).
      issued.catch(() => undefined);
      const read = await Promise.race([issued, deadline]);
      // Elapsed time, not only the timer flag, governs: a response can win
      // the race at or past the deadline instant — a late result is still
      // the honest timeout, never accepted. Aborting the controller here
      // (before finally clears the timer) also tears down the underlying
      // transport for any body still streaming.
      if (read === TIMEOUT || Date.now() - startedAt >= budget) {
        controller.abort();
        return TIMEOUT;
      }
      const { response, errorBody } = read;
      let body: unknown = undefined;
      if (response.ok) {
        try {
          // The losing promise gets a noop catch (#424 race hygiene).
          const jsonPromise = response.json();
          jsonPromise.catch(() => undefined);
          body = await Promise.race([jsonPromise, deadline]);
        } catch {
          if (deadlineId.timedOut || Date.now() - startedAt >= budget) {
            controller.abort();
            return TIMEOUT;
          }
          body = undefined;
        }
      } else {
        body = errorBody;
      }
      if (body === TIMEOUT || Date.now() - startedAt >= budget) {
        controller.abort();
        return TIMEOUT;
      }
      return { ok: response.ok, status: response.status, body };
    } catch {
      // A transport rejection past the deadline is the honest timeout, not
      // a fabricated HTTP 0 unavailable (the elapsed-time check the
      // fulfillment paths already apply).
      if (deadlineId.timedOut || Date.now() - startedAt >= budget) return TIMEOUT;
      return { ok: false, status: 0, body: undefined };
    } finally {
      if (timeoutId !== undefined) clearTimeout(timeoutId);
    }
  }

  /** Surfaces the server's safe envelope message when present (AU-3). */
  function serverMessage(body: unknown): string | undefined {
    return isRecord(body) && typeof body.message === "string" && body.message.length > 0 ? body.message : undefined;
  }

  /** HTTP status mapping: 401/403 → forbidden; 400 → unavailable on BOTH
   * routes — a rejected request (malformed reference or row address) is
   * refused input, never evidence of absence (RA2: distinguish rejected
   * input from confirmed absence; the live family maps detail 400 →
   * missing — a documented divergence). A detail 404 is handled BEFORE
   * this mapping (envelope-confirmed absence only); a list 404 is not a
   * confirmed-empty anything and reads unavailable. */
  function mapHttp(status: number): ReadStatus | "unhandled" {
    if (status === 401 || status === 403) return "forbidden";
    if (status === 404) return "unavailable";
    if (status === 400) return "unavailable";
    return "unhandled";
  }

  /** History list request surface (all filters optional). */
  async function readHistory(request: HistoryListRequest = {}): Promise<ExecutionHistoryListRead> {
    const invalid = (message: string): ExecutionHistoryListRead => ({ status: "unavailable", message });
    // SI-10 at the adapter gate: a whitespace-only correlation filter is
    // absent (unfiltered windowed list), never a supplied-but-empty key.
    const correlationId = request.correlationId !== undefined ? request.correlationId.trim() : undefined;
    const filteredCorrelationId = correlationId !== undefined && correlationId.length > 0 ? correlationId : undefined;
    // DNS-1123 subdomain gate: an invalid value is REJECTED here, never
    // broadened to the windowed list (the exact-identity join key).
    if (filteredCorrelationId !== undefined && (!CORRELATION_ID_PATTERN.test(filteredCorrelationId) || filteredCorrelationId.length > CORRELATION_ID_MAX_LENGTH)) {
      return invalid("The reconstructed execution-history filter is malformed.");
    }
    // The opaque DS cursor is bounded and pattern-checked at the gate: a
    // malformed token never reaches the wire (the server would 400 it).
    if (request.cursor !== undefined && !validDsCursor(request.cursor)) {
      return invalid("The continuation cursor is malformed.");
    }
    // Request-side bounds mirror the response-side echoes the adapter
    // already enforces: the ratified limit range (1..200) and the pinned
    // clusterId bounds (maxLength 253 AND minLength 1 — a supplied-empty
    // filter is malformed per the pinned schema, never sent) fail closed
    // at the gate, never as a server 400. (tier windows carry no contract
    // pattern to validate — Go duration strings the server enforces
    // against tier1 < tier2, SI-10; the detail route's scope fields are
    // forwarded EXACTLY as supplied per the #313 seam rule.)
    if (request.limit !== undefined && (!Number.isInteger(request.limit) || request.limit < LIMIT_MIN || request.limit > LIMIT_MAX)) {
      return invalid("The requested page size is outside the ratified 1..200 range.");
    }
    if (request.clusterId !== undefined && (request.clusterId.length === 0 || request.clusterId.length > CLUSTER_ID_MAX_LENGTH)) {
      return invalid("The cluster filter is malformed.");
    }
    const query: Record<string, string | number> = {};
    if (filteredCorrelationId !== undefined) query.correlationId = filteredCorrelationId;
    if (request.tier1Window !== undefined) query.tier1Window = request.tier1Window;
    if (request.tier2Window !== undefined) query.tier2Window = request.tier2Window;
    if (request.clusterId !== undefined) query.clusterId = request.clusterId;
    if (request.limit !== undefined) query.limit = request.limit;
    if (request.cursor !== undefined) query.cursor = request.cursor;
    const response = await send({ route: "list", query });
    if (response === TIMEOUT) return invalid("The reconstructed execution-history read timed out.");
    if (!response.ok) {
      const mapped = mapHttp(response.status);
      if (mapped !== "unhandled") return { status: mapped, message: serverMessage(response.body) };
      return { status: "unavailable", message: serverMessage(response.body) ?? `The reconstructed execution-history read returned HTTP ${response.status}.` };
    }
    const envelope = parseEnvelope(response.body);
    if (envelope === null) return invalid("The reconstructed execution-history read returned an invalid response.");
    const stateOnlyStatus = stateOnly(envelope.state);
    if (stateOnlyStatus !== null) return { status: stateOnlyStatus, message: envelope.message };
    // Completeness pairs with state: empty asserts a confirmed-empty
    // population (complete); partial is an incomplete reconstruction;
    // success/stale pages may be either (a skipped-row page is a success
    // page with partial completeness — never a confirmed empty).
    const invalidList = invalid("The reconstructed execution-history read returned an invalid response.");
    const completeness = envelope.body.completeness;
    if (envelope.state === "partial" && completeness !== "partial") return invalidList;
    if (envelope.state === "empty" && completeness !== "complete") return invalidList;
    if ((envelope.state === "success" || envelope.state === "stale") && completeness !== "complete" && completeness !== "partial") return invalidList;
    const body = envelope.body;
    if (!Array.isArray(body.executions) || !isRecord(body.window) || !isRecord(body.paging)) return invalidList;
    const window = wireWindow(body.window, filteredCorrelationId !== undefined);
    if (window === null) return invalidList;
    const rows: ExecutionHistoryRow[] = [];
    let anyRowDegraded = false;
    for (const item of body.executions) {
      const row = wireRow(item, undefined);
      if (row === null) return invalidList;
      // Filtered-population integrity (first and continuation pages
      // alike): a served row outside a supplied identity filter is a
      // contract violation, never rendered under the scoped heading (the
      // live family's workflowId discipline, applied to every history
      // filter).
      if (filteredCorrelationId !== undefined && row.correlationId !== filteredCorrelationId) return invalidList;
      if (request.clusterId !== undefined && row.clusterId !== request.clusterId) return invalidList;
      if (row.completeness === "partial") anyRowDegraded = true;
      rows.push(row);
    }
    // Envelope completeness must degrade with its rows: a complete page
    // claiming completeness while serving a partial/error row is a
    // contract violation (the reverse is legal — skipped rows are
    // unobservable).
    if (completeness === "complete" && anyRowDegraded) return invalidList;
    const paging = body.paging;
    if (typeof paging.has_more !== "boolean" || typeof paging.limit !== "number" || !Number.isInteger(paging.limit) || paging.limit < LIMIT_MIN || paging.limit > LIMIT_MAX) {
      return invalidList;
    }
    let nextCursor: string | undefined;
    if (paging.next_cursor !== undefined) {
      // The same validator as the request side: a continuation this adapter
      // could not send is never surfaced to the caller.
      if (typeof paging.next_cursor !== "string" || !validDsCursor(paging.next_cursor)) return invalidList;
      nextCursor = paging.next_cursor;
    }
    // A continuation token paired with has_more false contradicts the
    // contract ("present when more rows exist") — never surfaced.
    if (nextCursor !== undefined && !paging.has_more) return invalidList;
    // An issued continuation never echoes the served cursor (loop).
    if (request.cursor !== undefined && nextCursor === request.cursor) return invalidList;
    // Confirmed-empty honesty: state empty is honored ONLY on a proven
    // empty population — a non-empty payload, a has_more claim or stray
    // continuation token, an empty page answering a cursor (page drift),
    // or ANY retrieval-cap / identity-evidence-loss signal (either mode:
    // both make absence claims uncertain) all fail closed (AU-11).
    if (envelope.state === "empty") {
      if (rows.length > 0) return invalidList;
      if (paging.has_more) return invalidList;
      if (request.cursor !== undefined) return invalidList;
      if (window.eventsTruncated) return invalidList;
      if (window.identityLoss) return invalidList;
      return {
        status: "empty",
        // The server's safe message (e.g. the confirmed-empty explanation)
        // surfaces with the honest empty state, like every other status.
        message: envelope.message,
        rows,
        provenance: { source: "workflow-execution-history", observedAt: envelope.observedAt },
        window,
        limit: paging.limit,
        hasMore: false,
      };
    }
    return {
      status: completeness === "partial" ? "partial" : dataStatus(envelope.state),
      message: envelope.message,
      rows,
      provenance: { source: "workflow-execution-history", observedAt: envelope.observedAt },
      window,
      limit: paging.limit,
      // has_more is required; next_cursor is optional (a conservative
      // has_more without a token keeps the honest data and the note, and
      // no continuation is synthesized).
      nextCursor: paging.has_more ? nextCursor : undefined,
      hasMore: paging.has_more,
    };
  }

  async function readHistoryExecution(executionId: string, scope: HistoryDetailScope = {}): Promise<ExecutionHistoryDetailRead> {
    // The reference is validated AS DECODED — never rewritten first; the
    // #338-class gate rejects ".", ".." and non-DNS-subdomain shapes
    // without issuing a read (%2E decodes to "." and dies here).
    const id = executionId;
    if (!id || !validExecutionReference(id)) {
      return { status: "missing", message: "The requested execution reference is malformed." };
    }
    // The qualified row address is forwarded EXACTLY as supplied: a
    // deliberately supplied-but-empty scope value is the caller's choice
    // and the server rejects it with 400 (SI-10) — never silently dropped.
    const query: Record<string, string> = {};
    if (scope.correlationId !== undefined) query.correlationId = scope.correlationId;
    if (scope.clusterId !== undefined) query.clusterId = scope.clusterId;
    if (scope.namespace !== undefined) query.namespace = scope.namespace;
    const response = await send({ route: "detail", executionId: id, query });
    if (response === TIMEOUT) return { status: "unavailable", message: "The reconstructed execution-history read timed out." };
    if (!response.ok) {
      // 404 is confirmed absence ONLY when the body is a well-formed
      // ConsoleStateEnvelope asserting it (the pinned schema requires
      // BOTH state and a string message): a proxy or older-upstream 404
      // (HTML error page, a bare state without the required message, or
      // an unrecognized shape) is NOT proof of absence and reads as
      // unavailable (RA2's three-way distinction).
      if (response.status === 404) {
        const body = response.body;
        if (isRecord(body) && body.state === "not_found" && typeof body.message === "string") {
          return { status: "missing", message: body.message as string };
        }
        return { status: "unavailable", message: serverMessage(body) ?? "An unrecognized 404 response was received; absence is not confirmed." };
      }
      const mapped = mapHttp(response.status);
      if (mapped !== "unhandled") {
        // A 400 is refused INPUT: name it as such — a deterministic
        // rejection is never an outage and retrying cannot change it.
        const message = response.status === 400
          ? serverMessage(response.body) ?? "The server rejected the reference or row address as malformed; retrying will not change this."
          : serverMessage(response.body);
        return { status: mapped, message };
      }
      return { status: "unavailable", message: serverMessage(response.body) ?? `The reconstructed execution-history read returned HTTP ${response.status}.` };
    }
    const envelope = parseEnvelope(response.body);
    if (envelope === null) return { status: "unavailable", message: "The reconstructed execution-history read returned an invalid response." };
    // state empty is a LIST-only semantic (confirmed-empty population): a
    // detail 200 answers with the exact record or a state-only projection
    // (unavailable/forbidden/not_found) — an empty detail claiming a record
    // (or even without one) is a contract violation and fails closed.
    if (envelope.state === "empty") return { status: "unavailable", message: "The reconstructed execution-history read returned an invalid response." };
    const stateOnlyStatus = stateOnly(envelope.state);
    if (stateOnlyStatus !== null) return { status: stateOnlyStatus, message: envelope.message };
    // #2757 invariant on the detail read: completeness partial appears
    // with state partial — both directions enforced.
    const completeness = envelope.body.completeness;
    const invalidDetail = { status: "unavailable" as const, message: "The reconstructed execution-history read returned an invalid response." };
    if (envelope.state === "partial" && completeness !== "partial") return invalidDetail;
    if (envelope.state !== "partial" && completeness === "partial") return invalidDetail;
    if (completeness !== "complete" && completeness !== "partial") return invalidDetail;
    const body = envelope.body;
    // Exact-identity binding, classification order per the sibling detail
    // read: (1) the echoed id must be a string (malformed shape ⇒
    // unavailable, never missing); (2) the row's shape validates
    // independently, bound to the row's own id, and must carry the echoed
    // id; (3) only a shape-VALID body echoing a different id is the
    // honest missing — no substitution.
    if (typeof body.execution_id !== "string" || body.execution_id.length === 0 || body.execution_id.length > EXECUTION_ID_MAX_LENGTH) {
      return invalidDetail;
    }
    const shaped = wireRow(body.execution, body.execution_id);
    if (shaped === null) return invalidDetail;
    // A complete envelope never carries a partial row (#2757: partial
    // completeness pairs with partial state). The reverse is legal — the
    // envelope can have missing dimensions of its own.
    if (completeness === "complete" && shaped.completeness === "partial") return invalidDetail;
    // Full qualified-address binding: every supplied scope field must match
    // the record exactly (a missing recorded field never matches a supplied
    // scope — the contract's marker-row rule). Cross-cluster namesakes are
    // the documented hazard; a mismatch is the honest missing, never a
    // substitution. Name-only resolution stands when no scope is supplied.
    const scopeMismatch =
      (scope.correlationId !== undefined && (shaped.correlationId === undefined || shaped.correlationId !== scope.correlationId))
      || (scope.clusterId !== undefined && (shaped.clusterId === undefined || shaped.clusterId !== scope.clusterId))
      || (scope.namespace !== undefined && (shaped.namespace === undefined || shaped.namespace !== scope.namespace));
    if (scopeMismatch) {
      return { status: "missing", message: "The requested execution does not exist or is out of scope." };
    }
    if (body.execution_id !== id) {
      return { status: "missing", message: "The requested execution does not exist or is out of scope." };
    }
    const missingFields = envelopeMissingFields(body.missing_fields);
    if (missingFields === null) return invalidDetail;
    const result: ExecutionHistoryDetailRead = {
      status: dataStatus(envelope.state),
      record: shaped,
      provenance: { source: "workflow-execution-history", observedAt: envelope.observedAt },
    };
    if (missingFields !== undefined) result.missingFields = missingFields;
    if (envelope.message !== undefined) result.message = envelope.message;
    return result;
  }

  return { readHistory, readHistoryExecution };
}

/** Host wiring: the adapter's reads as the pages' read service. */
export interface ExecutionHistoryReadService {
  /** Referentially stable history reads; a changed identity refetches. */
  readHistory: (request?: { correlationId?: string; tier1Window?: string; tier2Window?: string; clusterId?: string; limit?: number; cursor?: string }) => Promise<ExecutionHistoryListRead>;
  readHistoryExecution: (executionId: string, scope?: { correlationId?: string; clusterId?: string; namespace?: string }) => Promise<ExecutionHistoryDetailRead>;
}

export function createExecutionHistoryReadService(options: ExecutionHistoryReadFactoryOptions): ExecutionHistoryReadService {
  const read = createExecutionHistoryRead(options);
  return { readHistory: read.readHistory, readHistoryExecution: read.readHistoryExecution };
}
