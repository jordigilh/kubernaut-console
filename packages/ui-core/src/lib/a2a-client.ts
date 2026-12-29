import type { A2AEvent, JsonRpcRequest, JsonRpcResponse } from "./a2a-types";
import { readSSEStream, postForSSE, type SSEFetchError } from "./sse-reader";
import { isRecord } from "./type-guards";
import { isValidBackendIncarnation } from "./backend-contract";
import { isAuthenticationRejectionMessage, isAuthenticationRejectionStatus } from "../providers/auth";
import { asNullableString, WIRE_ERROR_FALLBACK } from "./wire-string";

// kubernaut-console#90 (F-12): every SSE frame was treated as a valid
// JsonRpcResponse via a bare type assertion. A frame that is valid JSON but
// has neither `.error` nor `.result` (a malformed envelope) previously fell
// through both checks below and silently returned "continue" forever --
// invisible to the caller, with the stream just hanging until idle timeout.
export function isJsonRpcResponse(data: unknown): data is JsonRpcResponse {
  if (!isRecord(data)) return false;
  if (data.jsonrpc !== "2.0") return false;
  return "error" in data || "result" in data;
}

export type FetchFn = (url: string, init?: RequestInit) => Promise<Response>;

export interface StreamOptions {
  baseUrl?: string;
  token?: string;
  /** Custom fetch function (e.g. consoleFetch for OCP console plugins) */
  fetchFn?: FetchFn;
  onEvent: (event: A2AEvent) => void;
  onError: (error: Error) => void;
  /** Active auth rejection: fence the lifecycle instead of treating it as transport loss. */
  onAuthenticationRequired?: () => void;
  onComplete: () => void;
  onConnectionLost?: () => void;
  onReconnecting?: (attempt: number) => void;
  /**
   * Fired when the stream dropped *after* the server had already started
   * executing this request (a read-time network error or idle timeout, not
   * a server-attested "safe to retry" signal) -- see readSSEStream's
   * "disconnected" doc comment for the full mechanism (kubernaut#2096
   * follow-up, 2026-08-11). Unlike onConnectionLost, this is terminal for
   * the current stream attempt: the same request is deliberately NOT
   * resubmitted, since the server has no way to deduplicate it against the
   * still-possibly-running original (no collision detection is keyed off
   * contextId anywhere in the a2a-go/ADK stack, only off a per-call TaskID
   * this client never sets). Callers should tell the user the investigation
   * may still be running rather than silently starting a second one.
   */
  onStreamInterrupted?: () => void;
  /** Returns false after the authenticated page lifecycle is replaced. */
  isCurrent?: () => boolean;
  requireBackendIncarnation?: boolean;
  onBackendIncarnation?: (incarnation: string | null) => void;
  signal?: AbortSignal;
  maxRetries?: number;
  idleTimeoutMs?: number;
  /** Delay before the first retry attempt (ms). Useful after aborting a previous stream to give the server time to detect the disconnect. Default: 500 */
  preRetryDelayMs?: number;
  /** See `SSEReaderOptions.maxBufferBytes` (kubernaut-console#93). Default: 1 MiB. */
  maxBufferBytes?: number;
}

let requestCounter = 0;

export function buildStreamRequest(
  text: string,
  contextId?: string
): JsonRpcRequest {
  requestCounter++;
  return {
    jsonrpc: "2.0",
    id: `stream-${requestCounter}`,
    method: "message/stream",
    params: {
      message: {
        messageId: `msg-${requestCounter}`,
        ...(contextId ? { contextId } : {}),
        role: "user",
        parts: [{ kind: "text", text }],
      },
    },
  };
}

// NOTE: `sleep` (exponential-backoff helper) was removed with the dead
// retry block in streamA2A below (maxRetries hard-locked to 0 per the
// #2096 no-retry decision).

export async function streamA2A(
  request: JsonRpcRequest,
  options: StreamOptions
): Promise<void> {
  // message/stream can start an investigation even if its response is lost.
  // No current server contract proves that resubmitting this POST is safe.
  const maxRetries = 0;

  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    if (options.signal?.aborted || !(options.isCurrent?.() ?? true)) return;

    // NOTE: with maxRetries hard-locked to 0, the reconnect/backoff block
    // that used to live here (attempt > 0: onReconnecting, exponential
    // backoff, post-backoff staleness guard) is unreachable by design and
    // was removed as dead code during the 2026-11-28 coverage restoration;
    // the #2096 no-retry decision above is the authority. If retries are
    // ever re-enabled, restore that block together with its tests.

    const result = await attemptStream(request, options);

    if (result === "stale" || !(options.isCurrent?.() ?? true)) return;

    if (result === "complete") {
      options.onComplete();
      return;
    }
    if (result === "aborted") return;
    if (result === "auth_required") return;
    if (result === "fatal") {
      return;
    }
    if (result === "disconnected") {
      options.onStreamInterrupted?.();
      return;
    }
    if (result === "retryable") {
      if (options.onStreamInterrupted) options.onStreamInterrupted();
      else options.onError(new Error("The investigation may still be running; check its status before resending."));
      return;
    }
    if (result === "buffer_overflow") {
      // kubernaut-console#93 (F-15): a non-terminating/oversized SSE
      // response is not transient -- retrying would just repeat the same
      // failure against a broken or hostile upstream, so this fails
      // immediately instead of falling through to the retry loop.
      options.onError(new Error("Received an oversized response from the server; connection terminated."));
      return;
    }
    options.onConnectionLost?.();
  }

  options.onError(new Error("Connection lost after maximum retries"));
}

type StreamResult = "complete" | "aborted" | "auth_required" | "stale" | "fatal" | "retryable" | "disconnected" | "buffer_overflow";

function handleAuthenticationRejection(options: StreamOptions, message: string): "auth_required" | "fatal" {
  if (options.onAuthenticationRequired) {
    options.onAuthenticationRequired();
    return "auth_required";
  }
  options.onError(new Error(message));
  return "fatal";
}

async function attemptStream(
  request: JsonRpcRequest,
  options: StreamOptions
): Promise<StreamResult> {
  if (!(options.isCurrent?.() ?? true)) return "stale";
  const url = `${options.baseUrl || ""}/a2a/invoke`;

  const fetchResult = await postForSSE(url, request, {
    signal: options.signal,
    token: options.token,
    fetchFn: options.fetchFn,
  });

  if (!(options.isCurrent?.() ?? true)) return "stale";

  if (typeof fetchResult === "string") {
    // User cancellation is an intentional local teardown, not evidence that
    // the backend lifecycle is unavailable or has changed. Do not fence the
    // authenticated UI when the stop control aborts this request.
    if (fetchResult !== "aborted" && options.requireBackendIncarnation) {
      options.onBackendIncarnation?.(null);
    }
    return fetchResult;
  }
  if ("kind" in fetchResult && (fetchResult as SSEFetchError).kind === "fatal") {
    const httpErr = fetchResult as SSEFetchError;
    if (isAuthenticationRejectionStatus(httpErr.status)) {
      return handleAuthenticationRejection(options, `HTTP ${httpErr.status}: ${httpErr.statusText}`);
    }
    if (options.requireBackendIncarnation) options.onBackendIncarnation?.(null);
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
  if (incarnation && isValidBackendIncarnation(incarnation)) {
    options.onBackendIncarnation?.(incarnation);
  }
  if (!(options.isCurrent?.() ?? true)) return "stale";
  const streamResult = await readSSEStream(
    response.body!,
    (parsed) => {
      if (!(options.isCurrent?.() ?? true)) return "stale";
      if (!isJsonRpcResponse(parsed)) {
        console.error("[a2a] SSE frame failed JSON-RPC envelope validation (neither error nor result)", parsed);
        options.onError(new Error("Received a malformed response from the server."));
        return "fatal";
      }
      const rpc = parsed;
      if (rpc.error) {
        // #497: the whole error frame is untrusted wire payload — the
        // envelope validator checks presence, not types, so BOTH the
        // message and the data.error detail abstain through
        // asNullableString (never template-coercing into the probe
        // strings or the surfaced Error).
        const msg = asNullableString(rpc.error.message) ?? "";
        const errRecord = rpc.error as Record<string, unknown>;
        const data = isRecord(errRecord.data) ? errRecord.data : undefined;
        const detail = asNullableString(data?.error) ?? "";
        if (isAuthenticationRejectionMessage(`${msg} ${detail}`)) {
          return handleAuthenticationRejection(options, msg || detail || "Authentication required");
        }
        const isTransient = /execution.*in progress|task.*in progress/i.test(`${msg} ${detail}`);
        if (isTransient) {
          return "retryable";
        }
        options.onError(new Error(msg || WIRE_ERROR_FALLBACK));
        return "fatal";
      }
      if (rpc.result) {
        options.onEvent(rpc.result);
      }
      return "continue";
    },
    { signal: options.signal, idleTimeoutMs: options.idleTimeoutMs ?? 300_000, maxBufferBytes: options.maxBufferBytes },
  );

  return streamResult as StreamResult;
}
