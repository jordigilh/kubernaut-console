import type { McpClientOptions, McpResult } from "./mcp-client";
import { boundedBodyText, isBodyQuotingMcpError, normalizeNonOkMcpResult, nonOkMcpResult } from "./mcp-client";
import { parseMcpResponse, parseScopedMcpMessage, readScopedMessages, type ScopedMcpServerRequest } from "./mcp-wire";

type TransportOptions = Pick<McpClientOptions, "baseUrl"> & {
  fetchFn?: typeof fetch;
  onServerRequest?: (request: ScopedMcpServerRequest) => McpResult | Promise<McpResult>;
  /**
   * #397 (kubernaut#2884): initialize-time _meta — the follow-up session
   * class is selected here ({ kubernaut_session_type: "followup",
   * kubernaut_followup_context: { rr_id } }). Absent on ordinary sessions;
   * mirrored from McpClientOptions for parity.
   */
  initializeMeta?: Record<string, unknown>;
  /**
   * Backend-incarnation fencing, mirroring McpClient.observeResponse and
   * scoped to CLIENT-INITIATED exchanges (initialize,
   * notifications/initialized, tools/call). Server-request reply dispatches
   * never gate: they observe only when a valid header is present.
   */
  requireBackendIncarnation?: boolean;
  onBackendIncarnation?: (incarnation: string | null) => void;
  /**
   * Best-effort channel for genuine reply-dispatch transport failures (HTTP
   * non-2xx with the status preserved, fetch/timeout errors). Never fails or
   * gates the enclosing read. Fence artifacts, client aborts and pre-POST
   * configuration failures are suppressed.
   */
  onServerDispatchError?: (error: Exclude<McpResult["error"], undefined>, info: { requestId: string | number; enclosingRequestId: number }) => void;
};

/** Explicit transport mechanics only; neither mode verifies a host identity. */
export type ScopedMcpClientOptions = TransportOptions & (
  | { authMode: "proxy"; getToken?: McpClientOptions["getToken"] }
  | { authMode: "bearer"; getToken: () => Promise<string> }
);

const STOPPED = Symbol("invalidated");
const invalidated = (): McpResult => ({ error: { code: -1, message: "MCP client invalidated" } });
const superseded = (): McpResult => ({ error: { code: -1, message: "MCP session superseded" } });
const authUnavailable = (): McpResult => ({ error: { code: -1, message: "MCP authorization unavailable" } });
const invalidScopedResponse = (): McpResult => ({ error: { code: -1, message: "Invalid or uncorrelated MCP response" } });
const MAX_SCOPED_RESPONSE_BYTES = 2 * 1024 * 1024;
const MAX_SCOPED_SSE_EVENT_BYTES = 512 * 1024;
const SUPPORTED_PROTOCOL_VERSION = "2025-03-26";

type SessionCapture = { sessionAtDispatch: string | undefined };

function isExpiredSession(error: McpResult["error"]): boolean {
  // #416 c5a561 sweep: the MESSAGE arm never fires on a body-quoting -1 —
  // a poisoned marker inside quoted body text must not convert an unknown
  // outcome into a session clear (see isBodyQuotingMcpError).
  return error?.code === 404
    || (error !== undefined && !isBodyQuotingMcpError(error) && error.message.includes("invalid during session initialization") === true);
}

function isSameOriginProxyTarget(url: string): boolean {
  try {
    const location = globalThis.location;
    if (!location || (location.protocol !== "https:" && location.protocol !== "http:")) return false;
    const target = new URL(url, location.href);
    return target.protocol === location.protocol && target.origin === location.origin && !target.username && !target.password;
  } catch {
    return false;
  }
}

/**
 * Unwired source-only seam. An instance captures transport inputs, not identity.
 * Its host must choose the lifetime and fence its own callbacks. No tool is replayed.
 */
export function createScopedMcpClient(options: ScopedMcpClientOptions) {
  const baseUrl = options?.baseUrl || "";
  const url = `${baseUrl}/mcp`;
  const authMode = options?.authMode;
  // Proxy mode deliberately ignores the legacy provider's no-op getToken.
  const getToken = authMode === "bearer" ? options.getToken : undefined;
  const fetchFn = options?.fetchFn ?? globalThis.fetch.bind(globalThis);
  const onServerRequest = options?.onServerRequest;
  const requireBackendIncarnation = options?.requireBackendIncarnation === true;
  const onBackendIncarnation = options?.onBackendIncarnation;
  const onServerDispatchError = options?.onServerDispatchError;
  const validProxyTarget = authMode !== "proxy" || isSameOriginProxyTarget(url);
  const controller = new AbortController();
  let active = true;
  let requestId = 0;
  let sessionId: string | undefined;
  let initialized = false;
  let initializing: Promise<McpResult | null> | undefined;
  let sessionEpoch = 0;
  let backendIncarnation: string | undefined;

  function isValidIncarnationHeader(value: string | null): value is string {
    return typeof value === "string" && value.length > 0;
  }

  /**
   * Mirrors McpClient.observeResponse for client-initiated exchanges: a
   * missing header under requirement fails the request with a null callback;
   * a differing valid incarnation fails the request after the change
   * callback; otherwise the observation is seeded/reported and the request
   * proceeds.
   */
  function observeIncarnation(response: Response): McpResult | undefined {
    if (!onBackendIncarnation && !requireBackendIncarnation) return undefined;
    const incarnation = response.headers.get("x-kubernaut-backend-incarnation");
    if (requireBackendIncarnation && !isValidIncarnationHeader(incarnation)) {
      onBackendIncarnation?.(null);
      return { error: { code: -1, message: "Backend incarnation header is missing or invalid" } };
    }
    if (isValidIncarnationHeader(incarnation)) {
      // Reply-dispatch responses reach here too but never gate: the gate
      // above only runs for client-initiated exchanges whose callers pass
      // through send(); dispatch callers use observeIncarnationPassive.
      if (backendIncarnation !== undefined && backendIncarnation !== incarnation) {
        onBackendIncarnation?.(incarnation);
        return { error: { code: -1, message: "MCP request belongs to a superseded backend incarnation" } };
      }
      backendIncarnation = incarnation;
      onBackendIncarnation?.(incarnation);
    }
    return undefined;
  }

  /** Reply dispatches observe a valid header but never gate on it. */
  function observeIncarnationPassive(response: Response): void {
    if (!onBackendIncarnation) return;
    const incarnation = response.headers.get("x-kubernaut-backend-incarnation");
    if (isValidIncarnationHeader(incarnation)) onBackendIncarnation(incarnation);
  }

  function transportError(): McpResult | undefined {
    if ((authMode !== "proxy" && authMode !== "bearer") || (authMode === "bearer" && typeof getToken !== "function")) {
      return authUnavailable();
    }
    if (!validProxyTarget) return { error: { code: -1, message: "MCP proxy requires a same-origin target" } };
    return undefined;
  }

  function clearSession() {
    sessionId = undefined;
    initialized = false;
    initializing = undefined;
  }

  // Invalidation always takes precedence over a superseded session.
  function fenceError(epoch: number): McpResult | undefined {
    if (!active) return invalidated();
    if (epoch !== sessionEpoch) return superseded();
    return undefined;
  }

  // Resolve promptly on invalidation even when an injected dependency ignores abort.
  // Remove the listener after each wait so a long-lived client does not retain it.
  function whileActive<T>(work: Promise<T>): Promise<T | typeof STOPPED> {
    if (!active) {
      void work.catch(() => undefined);
      return Promise.resolve(STOPPED);
    }
    return new Promise((resolve, reject) => {
      const cleanup = () => controller.signal.removeEventListener("abort", onAbort);
      const onAbort = () => { cleanup(); resolve(STOPPED); };
      controller.signal.addEventListener("abort", onAbort, { once: true });
      work.then(
        (value) => { cleanup(); resolve(value); },
        (error: unknown) => { cleanup(); reject(error); },
      );
    });
  }

  async function buildHeaders(epoch: number, sentSession: string | undefined): Promise<Record<string, string> | McpResult> {
    const initialFence = fenceError(epoch);
    if (initialFence) return initialFence;
    const configError = transportError();
    if (configError) return configError;
    const headers: Record<string, string> = {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
    };
    if (getToken) {
      try {
        const token = await whileActive(Promise.resolve(getToken()));
        if (token === STOPPED) return invalidated();
        const tokenFence = fenceError(epoch);
        if (tokenFence) return tokenFence;
        if (typeof token !== "string" || !token.trim()) return authUnavailable();
        headers.Authorization = `Bearer ${token}`;
      } catch {
        const tokenFence = fenceError(epoch);
        if (tokenFence) return tokenFence;
        return authUnavailable();
      }
    }
    const dispatchFence = fenceError(epoch);
    if (dispatchFence) return dispatchFence;
    if (sentSession) headers["Mcp-Session-Id"] = sentSession;
    return headers;
  }

  async function sendServerResponse(
    request: ScopedMcpServerRequest,
    result: McpResult,
    epoch: number,
    responseSession?: string,
  ): Promise<{ genuine?: McpResult["error"] }> {
    const sentSession = responseSession ?? sessionId;
    const headers = await buildHeaders(epoch, sentSession);
    // Pre-POST configuration/token failures never occurred on the wire:
    // suppressed from the channel (the enclosing read reports its own state).
    if (!("Content-Type" in headers)) return {};
    const body = result.error
      ? { jsonrpc: "2.0", id: request.id, error: result.error }
      : { jsonrpc: "2.0", id: request.id, result: result.result === undefined ? {} : result.result };
    try {
      const response = await whileActive(fetchFn(url, {
        method: "POST",
        redirect: "error",
        credentials: authMode === "proxy" ? "same-origin" : "omit",
        headers,
        body: JSON.stringify(body),
        signal: AbortSignal.any([controller.signal, AbortSignal.timeout(30_000)]),
      }));
      if (response === STOPPED) return {};
      observeIncarnationPassive(response);
      const responseFence = fenceError(epoch);
      if (responseFence) return {};
      if (!response.ok) return { genuine: { code: response.status, message: `HTTP ${response.status}: ${response.statusText}` } };
      return {};
    } catch (error) {
      const failureFence = fenceError(epoch);
      if (failureFence) return {};
      return { genuine: { code: -1, message: error instanceof Error ? error.message : "MCP response dispatch failed" } };
    }
  }

  async function consumeResponse(response: Response, expectedId: number, epoch: number, responseSession?: string): Promise<McpResult> {
    const declaredLength = Number(response.headers.get("content-length"));
    if (Number.isFinite(declaredLength) && declaredLength > MAX_SCOPED_RESPONSE_BYTES) {
      try { await response.body?.cancel(); } catch { /* best effort */ }
      return { error: { code: -1, message: "MCP response exceeds the configured size limit" } };
    }

    const contentType = response.headers.get("content-type")?.toLowerCase() ?? "";
    const isSse = contentType.includes("text/event-stream");
    const decoder = new TextDecoder();
    const encoder = new TextEncoder();
    let totalBytes = 0;
    let buffer = "";
    let responseSeen = false;
    let pendingResponse: McpResult | undefined;

    type FrameOutcome = { kind: "response" | "failure"; value: McpResult };

    const consumeMessages = async (messages: unknown[], expectedId: number): Promise<FrameOutcome | undefined> => {
      let outcome: FrameOutcome | undefined;
      for (const message of messages) {
        const parsed = parseScopedMcpMessage(message);
        if (!parsed) return { kind: "failure", value: invalidScopedResponse() };
        if (parsed.kind === "notification") continue;
        if (parsed.kind === "request") {
          const requestFence = fenceError(epoch);
          if (requestFence) return { kind: "failure", value: requestFence };
          let requestResult: McpResult;
          try {
            if (parsed.envelope.method === "ping") {
              requestResult = { result: {} };
            } else if (onServerRequest) {
              const callbackResult = await whileActive(Promise.resolve().then(() => onServerRequest(parsed.envelope)));
              if (callbackResult === STOPPED) return { kind: "failure", value: invalidated() };
              requestResult = callbackResult;
            } else {
              requestResult = { error: { code: -32601, message: `Unsupported MCP server request: ${parsed.envelope.method}` } };
            }
          } catch (error) {
            requestResult = { error: { code: -32603, message: error instanceof Error ? error.message : "MCP server request failed" } };
          }
          const callbackFence = fenceError(epoch);
          if (callbackFence) return { kind: "failure", value: callbackFence };
          const dispatchOutcome = await sendServerResponse(parsed.envelope, requestResult, epoch, responseSession);
          // A reply-dispatch failure NEVER fails or gates the enclosing read:
          // genuine transport failures are reported on the dedicated
          // best-effort channel (correlated by both request ids); fence
          // artifacts and aborts are suppressed entirely.
          if (dispatchOutcome.genuine && onServerDispatchError) {
            onServerDispatchError(dispatchOutcome.genuine, { requestId: parsed.envelope.id, enclosingRequestId: expectedId });
          }
          continue;
        }
        if (responseSeen) return { kind: "failure", value: invalidScopedResponse() };
        if (parsed.envelope.id !== expectedId) return { kind: "failure", value: invalidScopedResponse() };
        responseSeen = true;
        outcome = { kind: "response", value: parseMcpResponse(JSON.stringify(parsed.envelope)) };
      }
      return outcome;
    };

    const consumeCompleteBody = async (text: string, expectedId: number): Promise<McpResult> => {
      const bodyFence = fenceError(epoch);
      if (bodyFence) return bodyFence;
      if (encoder.encode(text).byteLength > MAX_SCOPED_RESPONSE_BYTES) {
        return { error: { code: -1, message: "MCP response exceeds the configured size limit" } };
      }
      try {
        const outcome = await consumeMessages(readScopedMessages(text), expectedId);
        return outcome?.kind === "response" ? outcome.value : invalidScopedResponse();
      } catch {
        return invalidScopedResponse();
      }
    };

    const reader = response.body?.getReader();
    if (!reader) {
      // Grounded round-7 (F13): the no-reader fallback read is bounded by
      // boundedBodyText's content-length PRECHECK (a declared-oversized
      // body throws before any read — the incremental cap requires a
      // readable stream, unavailable on this path), and a STOPPED
      // mid-read cancels the body so it stops consuming the socket.
      const text = await whileActive(boundedBodyText(response, MAX_SCOPED_RESPONSE_BYTES).catch((err: unknown) => {
        // Grounded round-9: normalize ONLY the bound throw to the SAME
        // message the reader path emits (one failure, one message);
        // every other read error propagates verbatim.
        if (err instanceof Error && err.message.includes("read bound")) {
          throw new Error("MCP response exceeds the configured size limit");
        }
        throw err;
      }));
      if (text === STOPPED) {
        void response.body?.cancel?.().catch(() => { /* best effort */ });
        return invalidated();
      }
      return consumeCompleteBody(text, expectedId);
    }
    let streamDone = false;
    let readerCancelled = false;
    const cancelReader = async () => {
      if (streamDone || readerCancelled) return;
      readerCancelled = true;
      try { await reader.cancel(); } catch { /* best effort */ }
    };

    const parseEvent = (frame: string): unknown[] | undefined => {
      const data: string[] = [];
      for (const line of frame.split(/\r\n|\r|\n/)) {
        if (line.startsWith("data:")) data.push(line.slice(5).replace(/^ /, ""));
      }
      const payload = data.join("\n");
      if (!payload.trim()) return [];
      try {
        const parsed = JSON.parse(payload);
        return Array.isArray(parsed) ? parsed : [parsed];
      } catch {
        return undefined;
      }
    };

    const delimiter = (): { index: number; length: number } | undefined => {
      const match = buffer.match(/\r\n\r\n|\n\n|\r\r/);
      return match && match.index !== undefined ? { index: match.index, length: match[0].length } : undefined;
    };

    const consumeFrame = async (frame: string, expectedId: number): Promise<FrameOutcome | undefined> => {
      if (encoder.encode(frame).byteLength > MAX_SCOPED_SSE_EVENT_BYTES) {
        return { kind: "failure", value: { error: { code: -1, message: "MCP SSE event exceeds the configured size limit" } } };
      }
      const messages = parseEvent(frame);
      if (!messages) return { kind: "failure", value: invalidScopedResponse() };
      return consumeMessages(messages, expectedId);
    };

    try {
      while (true) {
        const next = await whileActive(reader.read());
        if (next === STOPPED) return invalidated();
        const { done, value } = next;
        if (value) {
          totalBytes += value.byteLength;
          if (totalBytes > MAX_SCOPED_RESPONSE_BYTES) {
            return { error: { code: -1, message: "MCP response exceeds the configured size limit" } };
          }
          buffer += decoder.decode(value, { stream: true });
        }

        if (isSse) {
          while (true) {
            const boundary = delimiter();
            if (!boundary) break;
            const frame = buffer.slice(0, boundary.index);
            buffer = buffer.slice(boundary.index + boundary.length);
            const outcome = await consumeFrame(frame, expectedId);
            if (outcome?.kind === "failure") return outcome.value;
            if (outcome?.kind === "response") pendingResponse = outcome.value;
          }
          if (encoder.encode(buffer).byteLength > MAX_SCOPED_SSE_EVENT_BYTES) {
            return { error: { code: -1, message: "MCP SSE event exceeds the configured size limit" } };
          }
          if (pendingResponse) {
            await cancelReader();
            return pendingResponse;
          }
        } else if (encoder.encode(buffer).byteLength > MAX_SCOPED_RESPONSE_BYTES) {
          return { error: { code: -1, message: "MCP response exceeds the configured size limit" } };
        }

        if (done) {
          streamDone = true;
          buffer += decoder.decode();
          if (isSse) {
            if (buffer.trim()) {
              const outcome = await consumeFrame(buffer, expectedId);
              if (outcome?.kind === "failure") return outcome.value;
              if (outcome?.kind === "response") return outcome.value;
            }
            return invalidScopedResponse();
          }
          const body = buffer;
          return consumeCompleteBody(body, expectedId);
        }
      }
    } finally {
      await cancelReader();
      reader.releaseLock();
    }
  }

  async function send(
    method: string,
    params?: Record<string, unknown>,
    epoch = sessionEpoch,
    capture?: SessionCapture,
  ): Promise<McpResult> {
    const initialFence = fenceError(epoch);
    if (initialFence) return initialFence;
    const configError = transportError();
    if (configError) return configError;
    const notification = method === "notifications/initialized";
    const id = notification ? undefined : ++requestId;
    const sentSession = sessionId;
    if (capture) capture.sessionAtDispatch = sentSession;
    const headers = await buildHeaders(epoch, sentSession);
    if (!("Content-Type" in headers)) return headers;

    try {
      const response = await whileActive(fetchFn(url, {
        method: "POST",
        redirect: "error",
        credentials: authMode === "proxy" ? "same-origin" : "omit",
        headers,
        body: JSON.stringify({ jsonrpc: "2.0", ...(id !== undefined ? { id } : {}), method, ...(params ? { params } : {}) }),
        signal: AbortSignal.any([controller.signal, AbortSignal.timeout(30_000)]),
      }));
      if (response === STOPPED) return invalidated();
      const responseFence = fenceError(epoch);
      if (responseFence) return responseFence;
      // Client-initiated exchange: the incarnation gate applies here.
      const incarnationError = observeIncarnation(response);
      if (incarnationError) return incarnationError;
      if (!response.ok) {
        // CodeRabbit PR #407: race the error-body parse against invalidation
        // (whileActive) — a stalled error body must not keep the call's fence
        // waiting past invalidate(); STOPPED converts to the honest
        // invalidated result.
        // Grounded round-10: this transport's OWN bound threads through —
        // one transport, one limit, never mcp-client's default.
        const parsed = (await whileActive(nonOkMcpResult(response, MAX_SCOPED_RESPONSE_BYTES))) as McpResult | typeof STOPPED;
        if (parsed === STOPPED) {
          // Grounded round-7 (F13): the invalidated read cancels the body —
          // the socket stops consuming after invalidation.
          void response.body?.cancel?.().catch(() => { /* best effort */ });
          return invalidated();
        }
        // Grounded round-5: the shared non-ok tail (normalizeNonOkMcpResult)
        // — ONE ordering across both clients: epoch fence AFTER the read
        // (525ae529 parity with r5008585038), unauthenticated gate BEFORE
        // the 404 rewrite, then 404-expiry normalization. This seam
        // contributes its epoch fence and its authenticationRequired
        // surfacing so the host can fence its own lifecycle; the 401 clause
        // is reachable HERE (no responseAuthenticationRejection pre-check)
        // and dead in McpClient, as documented at the core.
        return normalizeNonOkMcpResult(response, parsed, {
          stale: () => fenceError(epoch),
          authenticationRequired: (error) => ({ authenticationRequired: true, error }),
        });
      }

      const nextSession = response.headers.get("mcp-session-id") ?? undefined;
      if (notification) {
        if (nextSession && epoch === sessionEpoch && sessionId === sentSession) sessionId = nextSession;
        return { result: null };
      }
      const result = await consumeResponse(response, id!, epoch, nextSession);
      if (result.error) return result;
      // Do not publish a session header until its correlated body has been
      // accepted. A concurrent old response may otherwise replace the
      // current session before its own body is fenced.
      if (nextSession && epoch === sessionEpoch && sessionId === sentSession) sessionId = nextSession;
      return result;
    } catch (error) {
      const failureFence = fenceError(epoch);
      if (failureFence) return failureFence;
      return { error: { code: -1, message: error instanceof Error ? error.message : "MCP transport failed" } };
    }
  }

  function isValidInitializeResult(result: unknown): boolean {
    if (!result || typeof result !== "object" || Array.isArray(result)) return false;
    const value = result as Record<string, unknown>;
    const serverInfo = value.serverInfo;
    return value.protocolVersion === SUPPORTED_PROTOCOL_VERSION
      && Boolean(value.capabilities && typeof value.capabilities === "object" && !Array.isArray(value.capabilities))
      && Boolean(serverInfo && typeof serverInfo === "object" && !Array.isArray(serverInfo)
        && typeof (serverInfo as Record<string, unknown>).name === "string"
        && typeof (serverInfo as Record<string, unknown>).version === "string");
  }

  function ensureInitialized(): Promise<McpResult | null> {
    if (!active) return Promise.resolve(invalidated());
    if (initialized) return Promise.resolve(null);
    if (initializing) return initializing;
    // Publish the promise before injected functions can synchronously reenter.
    const work = Promise.resolve().then(async () => {
      const init = await send("initialize", {
        protocolVersion: SUPPORTED_PROTOCOL_VERSION,
        capabilities: {},
        clientInfo: { name: "kubernaut-console", version: "1.0.0" },
        // #397: the session class rides initialize params._meta (mirrored
        // from McpClient.ensureInitialized for parity).
        ...(options?.initializeMeta ? { _meta: options.initializeMeta } : {}),
      });
      if (!active) return invalidated();
      if (init.error) { sessionId = undefined; return init; }
      if (!isValidInitializeResult(init.result)) {
        sessionId = undefined;
        return { error: { code: -32602, message: "Invalid or unsupported MCP initialize result" } };
      }
      const notify = await send("notifications/initialized");
      if (!active) return invalidated();
      if (notify.error) { sessionId = undefined; return notify; }
      const wait = await whileActive(new Promise<void>((resolve) => setTimeout(resolve, 300)));
      if (wait === STOPPED || !active) return invalidated();
      initialized = true;
      return null;
    });
    initializing = work;
    void work.then(() => { if (initializing === work) initializing = undefined; });
    return work;
  }

  return {
    async call(name: string, args: Record<string, unknown>): Promise<McpResult> {
      const capturedArgs = { ...args };
      const epoch = sessionEpoch;
      const initError = await ensureInitialized();
      if (!active) return invalidated();
      if (initError) return initError;
      const initializationFence = fenceError(epoch);
      if (initializationFence) return initializationFence;
      const capture: SessionCapture = { sessionAtDispatch: undefined };
      const result = await send("tools/call", { name, arguments: capturedArgs }, epoch, capture);
      const resultFence = fenceError(epoch);
      if (resultFence) return resultFence;
      // Only an expiry from the session this request actually used may clear
      // the current session. Headers from concurrent requests are published
      // only after their correlated bodies have been accepted.
      if (epoch === sessionEpoch && sessionId === capture.sessionAtDispatch && isExpiredSession(result.error)) {
        // A later explicit call may initialize again. Never replay this action.
        sessionEpoch++;
        clearSession();
      }
      return result;
    },
    invalidate() {
      if (!active) return;
      active = false;
      clearSession();
      controller.abort();
    },
  };
}
