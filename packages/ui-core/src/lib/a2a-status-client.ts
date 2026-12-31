import { readSSEStream, postForSSE, type SSEFetchError } from "./sse-reader";
import { isValidBackendIncarnation } from "./backend-contract";
import { isRecord } from "./type-guards";
import { isAuthenticationRejectionMessage, isAuthenticationRejectionStatus } from "../providers/auth";
import type { components } from "../console/rest-client/apifrontend-v1.gen";
import { WIRE_ERROR_FALLBACK, normalizeWireError } from "./wire-string";

// Display vocabulary mirroring the CRD RemediationPhase enum (the OAS
// leaves phase deliberately unenumerated; the generated
// StatusUpdateParams.phase is plain string and unrecognized-but-string
// values still flow through — UT-CONSOLE-STATUS-021/027 forward compat).
export type RRPhase =
  | "Pending" | "Processing" | "Analyzing"
  | "AwaitingApproval" | "Executing" | "Verifying"
  | "Blocked" | "Cancelling" | "Completed" | "Failed" | "TimedOut" | "Cancelled" | "Skipped";

const TERMINAL_PHASES: Set<RRPhase> = new Set(["Completed", "Failed", "TimedOut", "Cancelled", "Skipped"]);

/** Match chat stream idle tolerance; Verifying can be quiet for minutes. */
export const STATUS_STREAM_IDLE_TIMEOUT_MS = 300_000;

const RR_NOT_FOUND_CODE = -32001;

export class StatusStreamError extends Error {
  code: number | undefined;
  constructor(message: string, code: number | undefined) {
    super(message);
    this.code = code;
    this.name = "StatusStreamError";
  }
}

export interface StatusSubscribeOptions {
  onPhaseChange: (phase: RRPhase, metadata: Record<string, unknown>) => void;
  onError: (error: Error | StatusStreamError) => void;
  /** Active auth rejection: fence the lifecycle instead of retrying as transport loss. */
  onAuthenticationRequired?: () => void;
  onTerminal?: (phase: RRPhase) => void;
  onNotFound?: () => void;
  onReconnecting?: (attempt: number) => void;
  onClosing?: (reason: string) => void;
  signal?: AbortSignal;
  maxRetries?: number;
  baseUrl?: string;
  token?: string;
  fetchFn?: typeof fetch;
  idleTimeoutMs?: number;
  /** See `SSEReaderOptions.maxBufferBytes` (kubernaut-console#93). Default: 1 MiB. */
  maxBufferBytes?: number;
  isCurrent?: () => boolean;
  requireBackendIncarnation?: boolean;
  onBackendIncarnation?: (incarnation: string | null) => void;
}

// Ratified wire envelope: the generated schema is the source of truth;
// hand-written shapes are retired by contract.
export type StatusSubscribeRequest = components["schemas"]["StatusSubscribeRequest"];

let requestCounter = 0;

export function buildStatusSubscribeRequest(rrId: string): StatusSubscribeRequest {
  return {
    jsonrpc: "2.0",
    id: `status-${++requestCounter}`,
    method: "status/subscribe",
    params: { rr_id: rrId },
  };
}

// Narrowing guards replace the blind `parsed.params as {…}` casts — the
// params member of an SSE payload is unvalidated JSON until it satisfies
// the ratified generated schema (params-only scope: the envelope's
// jsonrpc/id members are not checked — method routing already discriminates
// the frame, and a stray member has no consumer). A frame failing narrowing
// is skipped (never dispatched, never a trusted reconnect/terminal signal);
// a present, non-null, non-record params or a NON-STRING phase stays the
// malformed-params fatal, checked at the call site before the guard; absent
// or null params abstains, symmetric with the closing lane.
function asStatusUpdateParams(value: unknown): components["schemas"]["StatusUpdateParams"] | null {
  if (!isRecord(value)) return null;
  const { rr_id, phase, timestamp, final, metadata } = value;
  if (typeof rr_id !== "string" || rr_id.length === 0 || typeof phase !== "string" || typeof timestamp !== "string" || typeof final !== "boolean") return null;
  // Non-record metadata (null included; the shared isRecord is
  // array-tolerant, hence the Array.isArray term) ABSTAINS to absent — the
  // dispatch site's ?? {} yields the empty record, so an optional member's
  // malformation never strands a terminal frame.
  const metadataRecord = isRecord(metadata) && !Array.isArray(metadata) ? metadata : undefined;
  return { rr_id, phase, timestamp, final, ...(metadataRecord !== undefined ? { metadata: metadataRecord } : {}) };
}

function asStatusClosingParams(value: unknown): components["schemas"]["StatusClosingParams"] | null {
  if (!isRecord(value)) return null;
  const { reason, reconnect } = value;
  if (typeof reason !== "string" || typeof reconnect !== "boolean") return null;
  return { reason, reconnect };
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

type StreamResult = "complete" | "terminal" | "not_found" | "aborted" | "auth_required" | "stale" | "retryable" | "disconnected" | "fatal" | "service_unavailable" | "buffer_overflow";

function handleAuthenticationRejection(options: StatusSubscribeOptions, error: Error | StatusStreamError): "auth_required" | "fatal" {
  if (options.onAuthenticationRequired) {
    options.onAuthenticationRequired();
    return "auth_required";
  }
  options.onError(error);
  return "fatal";
}

async function attemptSubscription(
  rrId: string,
  options: StatusSubscribeOptions
): Promise<StreamResult> {
  if (!(options.isCurrent?.() ?? true)) return "stale";
  const url = `${options.baseUrl || ""}/a2a/status`;
  const request = buildStatusSubscribeRequest(rrId);

  const fetchResult = await postForSSE(url, request, {
    signal: options.signal,
    token: options.token,
    fetchFn: options.fetchFn,
  });

  if (!(options.isCurrent?.() ?? true)) return "stale";

  if (typeof fetchResult === "string") {
    // A component unmount or explicit cancellation is local teardown, not a
    // backend lifecycle failure. Preserve the authenticated UI on abort.
    if (fetchResult !== "aborted" && options.requireBackendIncarnation) {
      options.onBackendIncarnation?.(null);
    }
    return fetchResult;
  }
  if ("kind" in fetchResult && (fetchResult as SSEFetchError).kind === "fatal") {
    const httpErr = fetchResult as SSEFetchError;
    if (isAuthenticationRejectionStatus(httpErr.status)) {
      return handleAuthenticationRejection(options, new Error(`HTTP ${httpErr.status}: ${httpErr.statusText}`));
    }
    if (options.requireBackendIncarnation) options.onBackendIncarnation?.(null);
    if (httpErr.status === 404) {
      return "service_unavailable";
    }
    options.onError(new Error(`HTTP ${httpErr.status}: ${httpErr.statusText}`));
    return "fatal";
  }

  const response = fetchResult as Response;
  if (!(options.isCurrent?.() ?? true)) return "stale";
  const incarnation = response.headers.get("x-kubernaut-backend-incarnation");
  if (options.requireBackendIncarnation && (!incarnation || !isValidBackendIncarnation(incarnation))) {
    options.onBackendIncarnation?.(null);
    return "stale";
  }
  if (incarnation && isValidBackendIncarnation(incarnation)) options.onBackendIncarnation?.(incarnation);
  if (!(options.isCurrent?.() ?? true)) return "stale";
  // A recognized frame this attempt REFUSED to act on (narrowing skip,
  // empty phase, foreign rr_id). A clean EOF afterwards must not read as
  // successful completion — nothing authorized ending the stream — so the
  // attempt retries within the existing budget WITHOUT trusting the
  // refused frame. An accepted closing frame or a terminal update
  // authorizes the ending and is tracked separately below.
  let sawUnresolvedSkip = false;
  let authorizedEnd = false;
  const streamResult = await readSSEStream(
    response.body!,
    (parsed) => {
      if (!(options.isCurrent?.() ?? true)) return "stale";
      // Contract: a scalar/null frame is skipped silently — one bad
      // frame never kills a long-lived subscription (streamA2A's
      // single-response fatal contract deliberately differs).
      if (!isRecord(parsed)) return "continue";
      if (parsed.error) {
        // Contract: the error envelope is untrusted — normalizeWireError
        // abstains message/code/detail; this arm routes not_found and
        // the fallbacks.
        const { message: msg, code, detail } = normalizeWireError(parsed.error);
        if (isAuthenticationRejectionMessage(`${msg} ${detail}`)) {
          // The match can come from EITHER msg or the detail — the
          // fallback chain keeps the surfaced error non-empty.
          return handleAuthenticationRejection(
            options,
            new StatusStreamError(msg || detail || "Authentication required", code),
          );
        }
        if (code === RR_NOT_FOUND_CODE) {
          return "not_found";
        }
        options.onError(new StatusStreamError(msg || WIRE_ERROR_FALLBACK, code));
        return "fatal";
      }

      if (parsed.method === "status/closing") {
        const params = asStatusClosingParams(parsed.params);
        if (!params) {
          console.warn("[a2a] status/closing frame failed contract narrowing; skipped", parsed.params);
          sawUnresolvedSkip = true;
          return "continue";
        }
        options.onClosing?.(params.reason);
        authorizedEnd = true;
        if (params.reconnect) return "retryable";
        return "complete";
      }

      if (parsed.method === "status/update" && parsed.params !== undefined && parsed.params !== null) {
        // A present, non-null, non-record params (string, number, array) or
        // a non-string phase is genuinely malformed server output and stays
        // fatal. Absent-or-null params skips — the same abstention as the
        // closing lane, and the previous behavior for null. Any STRING
        // phase avoids the fatal path; only NON-EMPTY phases are
        // dispatched — unrecognized names flow (UT-CONSOLE-STATUS-021
        // forward compat), while the EMPTY string is the legitimate unset
        // overallPhase (the backend passes it through with no omitempty on
        // the SSE wire type, pre-first-reconcile) and is skipped below —
        // never a false-fatal on a brand-new RR.
        if (!isRecord(parsed.params) || typeof parsed.params.phase !== "string") {
          console.error("[a2a] status/update payload has a missing/invalid phase field", parsed.params);
          options.onError(new Error("Received a malformed status update from the server."));
          return "fatal";
        }
        const params = asStatusUpdateParams(parsed.params);
        if (!params) {
          console.warn("[a2a] status/update frame failed contract narrowing; skipped", parsed.params);
          sawUnresolvedSkip = true;
          return "continue";
        }
        // Ordering pin: the empty-phase skip runs BEFORE the
        // final/terminal check — phase:"" with final:true is contradictory
        // server output and is skipped whole.
        if (params.phase.length === 0) {
          sawUnresolvedSkip = true;
          return "continue";
        }
        // The OAS calls rr_id "The subscribed RemediationRequest id" — a
        // well-formed frame for a DIFFERENT RR is skipped, never applied
        // to this subscription.
        if (params.rr_id !== rrId) {
          console.warn("[a2a] status/update frame carries a foreign rr_id; skipped", params.rr_id);
          sawUnresolvedSkip = true;
          return "continue";
        }
        const phase = params.phase as RRPhase;
        // metadata is guard-normalized to a record or absent.
        options.onPhaseChange(phase, params.metadata ?? {});

        if (params.final || TERMINAL_PHASES.has(phase)) {
          options.onTerminal?.(phase);
          authorizedEnd = true;
          return "terminal";
        }
      }

      return "continue";
    },
    { signal: options.signal, idleTimeoutMs: options.idleTimeoutMs ?? STATUS_STREAM_IDLE_TIMEOUT_MS, maxBufferBytes: options.maxBufferBytes },
  );

  // EOF-recovery: a clean EOF is successful completion ONLY when no
  // recognized frame was refused mid-stream — an unresolved skip means
  // nothing authorized ending the subscription, so the attempt retries
  // within the budget (the refused frame is never trusted: its
  // reconnect/terminal do not participate). Ordinary EOF (no refused
  // frames) still completes; an accepted closing frame or terminal update
  // authorized the ending and completes/terminates as before.
  if (streamResult === "complete" && sawUnresolvedSkip && !authorizedEnd) return "retryable";
  return streamResult as StreamResult;
}

export async function subscribeRRStatus(rrId: string, options: StatusSubscribeOptions): Promise<void> {
  const maxRetries = options.maxRetries ?? 3;
  let lastNotFound = false;

  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    if (options.signal?.aborted || !(options.isCurrent?.() ?? true)) return;

    if (attempt > 0) {
      options.onReconnecting?.(attempt);
      const backoff = Math.min(1000 * Math.pow(2, attempt - 1), 8000);
      await sleep(backoff);
      if (options.signal?.aborted || !(options.isCurrent?.() ?? true)) return;
    }

    const result = await attemptSubscription(rrId, options);

    if (result === "stale" || !(options.isCurrent?.() ?? true)) return;

    if (result === "buffer_overflow") {
      // kubernaut-console#93 (F-15): a non-terminating/oversized SSE
      // response is not transient -- retrying would just repeat the same
      // failure against a broken or hostile upstream, so this fails
      // immediately instead of falling through to the retry loop.
      options.onError(new Error("Received an oversized status update from the server; connection terminated."));
      return;
    }
    if (result === "aborted" || result === "auth_required" || result === "complete" || result === "terminal" || result === "fatal") return;
    if (result === "not_found") {
      lastNotFound = true;
      continue;
    }
    if (result === "service_unavailable") {
      lastNotFound = false;
      continue;
    }
    lastNotFound = false;
  }

  if (lastNotFound) {
    options.onNotFound?.();
  } else {
    options.onError(new Error("Connection lost after maximum retries"));
  }
}
