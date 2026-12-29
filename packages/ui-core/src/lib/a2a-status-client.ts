import { readSSEStream, postForSSE, type SSEFetchError } from "./sse-reader";
import { isValidBackendIncarnation } from "./backend-contract";
import { isRecord } from "./type-guards";
import { isAuthenticationRejectionMessage, isAuthenticationRejectionStatus } from "../providers/auth";
import { asNullableString, WIRE_ERROR_FALLBACK } from "./wire-string";

export type RRPhase =
  | "Pending" | "Processing" | "Analyzing" | "Investigating"
  | "AwaitingApproval" | "Executing" | "Verifying"
  | "Blocked" | "Completed" | "Failed" | "TimedOut" | "Cancelled" | "Skipped";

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

export interface StatusSubscribeRequest {
  jsonrpc: "2.0";
  id: string;
  method: "status/subscribe";
  params: { rr_id: string };
}

let requestCounter = 0;

export function buildStatusSubscribeRequest(rrId: string): StatusSubscribeRequest {
  return {
    jsonrpc: "2.0",
    id: `status-${++requestCounter}`,
    method: "status/subscribe",
    params: { rr_id: rrId },
  };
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
  const streamResult = await readSSEStream(
    response.body!,
    (parsed) => {
      if (!(options.isCurrent?.() ?? true)) return "stale";
      // A scalar/null JSON frame is not this contract — SKIP it silently,
      // matching the unknown-frame default below (the status stream is a
      // long-lived subscription; one bad frame never kills the
      // connection). The streamA2A sibling FATALS on malformed envelopes
      // — its single-response contract; this one deliberately differs.
      if (!isRecord(parsed)) return "continue";
      if (parsed.error) {
        // #497: the WHOLE error envelope at this choke point, not just the
        // field a finding named: message, code, and the nested data.error
        // detail are untrusted wire payload; the cast types say so, the
        // guards enforce it. A non-finite or non-numeric code abstains to
        // undefined (never misrouting not_found, never surfacing NaN or a
        // coerced object). The detail feeds the auth probe with a
        // separator, exactly as the streamA2A sibling spells it.
        const err = parsed.error as { code: unknown; message: unknown; data?: unknown };
        const msg = asNullableString(err.message) ?? "";
        const code = typeof err.code === "number" && Number.isFinite(err.code) ? err.code : undefined;
        const data = isRecord(err.data) ? err.data : undefined;
        const detail = asNullableString(data?.error) ?? "";
        if (isAuthenticationRejectionMessage(`${msg} ${detail}`)) {
          // The match can come from EITHER msg or the detail — mirror the
          // streamA2A twin's fallback chain so the surfaced error is never
          // empty.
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

      if (parsed.method === "status/closing" && parsed.params) {
        // #497 hazard sweep: the closing params are the same untrusted
        // payload family — reason abstains to "" (the callback's string
        // contract), a non-boolean reconnect abstains to false (complete,
        // never a bogus retry).
        const params = parsed.params as { reason: unknown; reconnect: unknown };
        options.onClosing?.(asNullableString(params.reason) ?? "");
        if (params.reconnect === true) return "retryable";
        return "complete";
      }

      if (parsed.method === "status/update" && parsed.params) {
        const params = parsed.params as { phase: unknown; final?: unknown; metadata: unknown };
        // kubernaut-console#90 (F-12): `phase` was cast straight to RRPhase
        // with no runtime check -- a missing/non-string phase (e.g. server
        // sends `phase: null`) would propagate to onPhaseChange unchecked.
        // Deliberately permissive on *unrecognized-but-string* values
        // (UT-CONSOLE-STATUS-021 relies on forward-compat: a new phase name
        // the client doesn't know about yet must still flow through), so
        // this only rejects the genuinely malformed case: not a string.
        if (typeof params.phase !== "string" || params.phase.length === 0) {
          console.error("[a2a] status/update payload has a missing/invalid phase field", parsed.params);
          options.onError(new Error("Received a malformed status update from the server."));
          return "fatal";
        }
        const phase = params.phase as RRPhase;
        // #497 hazard sweep completion: metadata is part of the same
        // untrusted params envelope — a non-object (arrays included; the
        // shared isRecord accepts them, and an array must not masquerade
        // as the record every consumer reads) abstains to the empty record.
        options.onPhaseChange(phase, isRecord(params.metadata) && !Array.isArray(params.metadata) ? params.metadata : {});

        if (params.final === true || TERMINAL_PHASES.has(phase)) {
          options.onTerminal?.(phase);
          return "terminal";
        }
      }

      return "continue";
    },
    { signal: options.signal, idleTimeoutMs: options.idleTimeoutMs ?? STATUS_STREAM_IDLE_TIMEOUT_MS, maxBufferBytes: options.maxBufferBytes },
  );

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
