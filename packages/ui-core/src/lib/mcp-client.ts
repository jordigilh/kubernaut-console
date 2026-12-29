import { isValidBackendIncarnation } from "./backend-contract";
import { isAuthenticationRejectionStatus } from "../providers/auth";

export interface McpResult {
  result?: unknown;
  error?: { code: number; message: string };
  authenticationRequired?: boolean;
  stale?: boolean;
}

// AF's checkRBAC (pkg/apifrontend/handler/mcp_bridge.go) prefixes every
// RBAC/authorization denial with this exact string — the only wire-level
// signal that distinguishes "not allowed" from other tool-call failures
// (validation errors, timeouts, etc.), which all share the same generic
// isError/-32000 shape. See kubernaut-console#57.
const PERMISSION_DENIED_PREFIX = "permission denied";
// AF's structured MCP authentication rejection code. Tool-result text is not
// trusted as an authentication signal because backend tools can legitimately
// return messages containing words such as "unauthorized".
const MCP_AUTHENTICATION_REJECTION_CODE = -32002;
const STALE_MESSAGE = "MCP request belongs to an inactive console lifecycle";

export function isPermissionDeniedError(error: McpResult["error"] | undefined): boolean {
  return error?.message?.startsWith(PERMISSION_DENIED_PREFIX) ?? false;
}

export function isStaleMcpResult(result: McpResult): boolean {
  return result.stale === true;
}

/**
 * #416 c5a561 sweep: the -1 messages that QUOTE untrusted wire body text
 * (malformed-envelope and 2xx parse-failure shapes, both authored here).
 * Substring-marker classifiers downstream must not match markers found in
 * these messages' embedded text — a poisoned body must not convert an
 * unknown outcome into a definitive classification (mirrors
 * ChatContainer.tsx's bindingDenial -1 discipline). Fixed-string -1s
 * (client-internal fences, size limits) are authored, not quoted, and stay
 * matchable.
 */
export function isBodyQuotingMcpError(error: { code: number; message: string }): boolean {
  return error.code === -1
    && (error.message.startsWith("Malformed MCP response (") || error.message.startsWith("MCP response: "));
}

function isMcpAuthenticationRejection(error: { code: number; message: string }): boolean {
  return error.code === MCP_AUTHENTICATION_REJECTION_CODE;
}

/**
 * #397 (OCR round-2): the typed session-class rejections that persistently
 * block the follow-up composer (owner decision 2026-12-21, corpus-grounded).
 * Shared so the client and the pane match on one list.
 */
export const FOLLOWUP_BLOCKING_REJECTIONS = ["followup_unavailable", "not_terminal", "missing_rr_id"] as const;

/**
 * OCR round-4: ONE matcher for the blocking set — the exact-code or
 * prose-prefix decision lives next to the list it matches, so the pane and
 * any future sibling cannot diverge on the rejected shape. Boundary is any
 * non-identifier delimiter (colon, space, punctuation, end-of-string):
 * "not_terminal: session ended" blocks; "not_terminalized" does not.
 */
// Grounded round-7 (F10): the compiled pattern lives at module scope next
// to the list it matches — allocation-free per call (it runs on every
// follow-up rejection surfaced by the pane).
const FOLLOWUP_BLOCKING_RE = new RegExp(`^(?:${FOLLOWUP_BLOCKING_REJECTIONS.join("|")})(?![\\w])`);

export function isFollowupBlockingRejection(message: string): boolean {
  return FOLLOWUP_BLOCKING_RE.test(message);
}

/**
 * Unauthenticated typed gate, unified across the 2xx structured-code path
 * (-32002) and the non-2xx typed-body path (HTTP 400 whose body message is
 * `unauthenticated`). Both are wire-level signals written by AF's handlers,
 * never tool-result text (which is not trusted as an auth signal).
 */
export function isUnauthenticatedTypedGate(error: McpResult["error"] | undefined, status?: number): boolean {
  if (!error) return false;
  if (error.code === MCP_AUTHENTICATION_REJECTION_CODE) return true;
  // Grounded round-5: the prose-prefix arm is 4xx-only — a 5xx body whose
  // text happens to start with "unauthenticated" is a transient
  // server/proxy artifact and must never fence the lifecycle permanently.
  // The structured -32002 code arm above stays status-blind: it is a
  // wire-level signal AF wrote deliberately, not ambient text.
  if (status !== undefined && status >= 500) return false;
  return error.message === "unauthenticated"
    || error.message.startsWith("unauthenticated:")
    || error.message.startsWith("unauthenticated ");
}

// #397 (kubernaut#2884, mcp_followup.go:717-776): the follow-up class's
// typed reuse rejection. A second follow-up initialize for the same
// (principal, rr_id) while one is active is rejected with JSON-RPC error
// code -32600 whose message CARRIES the existing session id so the client
// can adopt it; the in-flight variant ("...is initializing; retry
// shortly") carries no id and must never adopt. The pattern is anchored to
// the server's exact phrasing (post-implementation review,
// async-lifecycle finding 6): a bare "(session X)" parenthetical on an
// unrelated -32600 must never trigger adoption.
const FOLLOWUP_REUSE_REJECTION_CODE = -32600;
// Grounded round-8: ANCHORED — the phrasing must START the message
// (optionally behind a "Label: " prefix); a -32600 that merely CONTAINS
// the phrase (a proxy-wrapped or unrelated error quoting it) must never
// trigger adoption.
const FOLLOWUP_REUSE_SESSION_PATTERN = /^(?:[^:]{1,80}: )?a follow-up session already exists for this remediation \(session ([^)]+)\)/;

/** Parse the carried session id from a follow-up reuse rejection; null when the rejection carries none. */
export function parseFollowupReuseRejection(error: McpResult["error"] | undefined): { sessionId: string } | null {
  if (!error || error.code !== FOLLOWUP_REUSE_REJECTION_CODE) return null;
  const match = FOLLOWUP_REUSE_SESSION_PATTERN.exec(error.message ?? "");
  return match ? { sessionId: match[1] } : null;
}

/**
 * kubernaut#2884 config: mcp.followup.maxQuestionBytes (default 8192). The
 * console enforces the same budget client-side (UTF-8 BYTES, not UTF-16
 * length — multi-byte content must not pass locally and fail server-side,
 * SI-10); the server re-validates.
 */
export const FOLLOWUP_MAX_QUESTION_BYTES = 8192;

/**
 * Grounded round-7 (F13): the transport's body reads are size-limited like
 * the scoped client's MAX_SCOPED_RESPONSE_BYTES — an oversized body
 * resolves to the caller's honest fallback rather than buffering unbounded
 * bytes. Shared by the non-ok read, the success-path read, and the scoped
 * no-reader fallback.
 */
export const MAX_MCP_BODY_BYTES = 2 * 1024 * 1024;

/**
 * Bounded body read: refuses DECLARED-oversized bodies up front via
 * content-length (covers every environment, including bodies without a
 * readable stream), then streams and throws past the limit while reading
 * (cancelling the stream so a hostile body stops consuming the socket).
 * Environments without a readable body (jsdom's Response, consumed
 * bodies) fall back to text() — bounded there only by the content-length
 * precheck; the incremental cap requires a readable stream.
 */
export async function boundedBodyText(response: Response, limit: number = MAX_MCP_BODY_BYTES): Promise<string> {
  const declaredLength = Number(response.headers.get("content-length"));
  if (Number.isFinite(declaredLength) && declaredLength > limit) {
    // Grounded round-11 (CR4): cancel the body — the caller's cleanup
    // removes the abort listener in finally, so an unread slow body must
    // not keep consuming the socket after this throw.
    void response.body?.cancel?.().catch(() => { /* best-effort */ });
    throw new Error(`MCP response exceeds the ${limit}-byte read bound`);
  }
  const reader = response.body?.getReader?.();
  if (!reader) return response.text();
  const decoder = new TextDecoder();
  const chunks: string[] = [];
  let received = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    received += value.byteLength;
    if (received > limit) {
      void reader.cancel().catch(() => { /* best-effort */ });
      throw new Error(`MCP response exceeds the ${limit}-byte read bound`);
    }
    chunks.push(decoder.decode(value, { stream: true }));
  }
  chunks.push(decoder.decode());
  return chunks.join("");
}

/** kubernaut_followup_query's typed result (af_followup.go FollowupQueryResult). */
export interface FollowupQueryResult {
  answer?: string;
  refused?: boolean;
  refusalReason?: string;
  asOfTerminal?: string;
}

/**
 * Parse the kubernaut_followup_query tools/call result. The typed struct
 * arrives as the JSON text content; an answer that is neither an answer nor
 * a refusal is malformed (the server rejects empty answers) and returns
 * undefined so the caller renders the honest failure, never a fabricated
 * empty answer.
 */
export function parseFollowupQueryResult(result: unknown): FollowupQueryResult | undefined {
  let candidate: unknown = result;
  if (candidate !== null && typeof candidate === "object" && Array.isArray((candidate as { content?: unknown }).content)) {
    const text = (candidate as { content: Array<{ type?: unknown; text?: unknown }> }).content
      .filter((item) => item !== null && typeof item === "object" && (item as { type?: unknown }).type === "text")
      .map((item) => (item as { text?: unknown }).text)
      .find((value): value is string => typeof value === "string");
    if (text === undefined) return undefined;
    try {
      candidate = JSON.parse(text);
    } catch {
      return undefined;
    }
  }
  if (candidate === null || typeof candidate !== "object" || Array.isArray(candidate)) return undefined;
  const value = candidate as Record<string, unknown>;
  // Grounded round-9: a wrong-typed `refused` (e.g. "yes") must fail closed
  // to malformed — silently coercing it to not-refused would lose a refusal
  // and fabricate an unanswered exchange (SI-10).
  if (value.refused !== undefined && typeof value.refused !== "boolean") return undefined;
  const refused = value.refused === true;
  const answer = typeof value.answer === "string" && value.answer.length > 0 ? value.answer : undefined;
  // #480 (#415 §1 ruling): refusal_reason "" is a preserved record anomaly,
  // not absence — presence and emptiness are separate; the render names "".
  const refusalReason = typeof value.refusal_reason === "string" ? value.refusal_reason : undefined;
  const asOfTerminal = typeof value.as_of_terminal === "string" && value.as_of_terminal.length > 0 ? value.as_of_terminal : undefined;
  if (!refused && answer === undefined) return undefined;
  return { answer, refused, refusalReason, asOfTerminal };
}

/**
 * #397: a non-2xx response whose body carries a well-formed JSON-RPC error
 * envelope surfaces its typed error member — the follow-up class writes
 * typed initialize rejections (followup_unavailable, not_terminal,
 * missing_rr_id, unauthenticated, sar_denied, and the -32600 reuse
 * rejection carrying the existing session id) directly into the HTTP-400
 * body, because the go-sdk has no initialize hook (mcp_followup.go:764-
 * 776). Anything else keeps the generic HTTP error. Shared by McpClient
 * and createScopedMcpClient (enforcement parity).
 */
export async function nonOkMcpResult(response: Response, limit: number = MAX_MCP_BODY_BYTES): Promise<McpResult> {
  const fallback: McpResult = { error: { code: response.status, message: `HTTP ${response.status}: ${response.statusText}` } };
  let text: string;
  try {
    // Grounded round-7 (F13): bounded — an oversized error body hits the
    // fallback instead of buffering unbounded bytes.
    text = await boundedBodyText(response, limit);
  } catch {
    return fallback;
  }
  if (!text) return fallback;
  try {
    const body = JSON.parse(text) as unknown;
    if (body !== null && typeof body === "object" && !Array.isArray(body)) {
      const record = body as { error?: unknown; result?: unknown };
      // CodeRabbit PR #407 round 2/3 (r5008587959): any non-2xx body
      // carrying a non-null result is an unknown outcome (-1), mirroring
      // the 4981715904 malformed-envelope rule — never the HTTP-status
      // fallback, whose 4xx code the approval path treats as
      // pre-execution, releasing the decision latch on a possibly-recorded
      // action. The message names the ACTUAL shape: both members non-null
      // is contradictory; a result with error null/absent is a result on a
      // failed status — distinct defects, never mislabeled.
      if (record.result !== undefined && record.result !== null) {
        const contradictory = record.error !== undefined && record.error !== null;
        return {
          error: {
            code: -1,
            message: contradictory
              ? `Malformed MCP response (result and error members both present): ${text.slice(0, 120)}`
              : `Malformed MCP response (result member on a non-2xx response): ${text.slice(0, 120)}`,
          },
        };
      }
      const error = record.error;
      if (error !== undefined && error !== null && typeof error === "object"
        && typeof (error as { code?: unknown }).code === "number"
        && typeof (error as { message?: unknown }).message === "string") {
        return { error: error as { code: number; message: string } };
      }
    }
  } catch {
    // Not JSON — the generic HTTP error is the honest fallback.
  }
  return fallback;
}

/**
 * Grounded round-5: the shared non-ok tail — one ordering across McpClient
 * and createScopedMcpClient (stale fence → unauthenticated gate → 404-expiry
 * normalization; see McpClient.normalizeNonOkResult for the recorded
 * contract). The fences are injectable: McpClient contributes its lifecycle
 * currency check and authenticationRejection; the scoped client contributes
 * its epoch fence and its authenticationRequired surfacing.
 */
export function normalizeNonOkMcpResult(
  response: Response,
  parsed: McpResult,
  fences: {
    stale(): McpResult | undefined;
    authenticationRequired(error: { code: number; message: string }): McpResult;
  },
): McpResult {
  const stale = fences.stale();
  if (stale) return stale;
  if (response.status === 401 || isUnauthenticatedTypedGate(parsed.error, response.status)) {
    const gateError = parsed.error ?? { code: response.status, message: `HTTP ${response.status}: ${response.statusText}` };
    return fences.authenticationRequired(gateError);
  }
  // #416 c5a561 (owner ruling 2026-12-25): the -1 unknown outcome survives
  // the 404 rewrite — a 4xx code is what the approval path treats as
  // pre-execution (4981715904), so a malformed/unclassifiable body must
  // never masquerade as the expiry signal. The carve-out is value-keyed:
  // a typed wire-body -1 also keeps -1 (plan §3).
  if (response.status === 404 && parsed.error?.code !== 404 && parsed.error?.code !== -1) {
    return { error: { code: 404, message: parsed.error?.message ?? `HTTP 404: ${response.statusText}` } };
  }
  return parsed;
}

export interface McpLifecycle {
  generation: number;
  isCurrent(): boolean;
}

export interface McpClientOptions {
  baseUrl?: string;
  getToken?: () => Promise<string>;
  fetchFn?: (url: string, init?: RequestInit) => Promise<Response>;
  lifecycle?: McpLifecycle;
  client?: McpClient;
  requireBackendIncarnation?: boolean;
  onBackendIncarnation?: (incarnation: string | null) => void;
  /** Active auth rejection: fence the lifecycle and never replay the request. */
  onAuthenticationRequired?: () => void;
  /**
   * #397 (kubernaut#2884): initialize-time _meta — the follow-up session
   * class is selected here ({ kubernaut_session_type: "followup",
   * kubernaut_followup_context: { rr_id } }). Absent on ordinary sessions;
   * the class is fixed at initialize and never re-negotiated.
   */
  initializeMeta?: Record<string, unknown>;
}

function staleResult(): McpResult {
  return { stale: true, error: { code: -2, message: STALE_MESSAGE } };
}

function parseSSEResponse(text: string): unknown {
  const lines = text.split("\n");
  for (const line of lines) {
    const trimmed = line.trim();
    if (trimmed.startsWith("data:")) {
      const jsonStr = trimmed.slice(5).trim();
      if (jsonStr) return JSON.parse(jsonStr);
    }
  }
  return JSON.parse(text);
}

interface RequestSignal {
  signal: AbortSignal;
  cleanup(): void;
}

export class McpClient {
  private requestId = 0;
  private sessionInitialized = false;
  private initializingPromise: Promise<McpResult | null> | null = null;
  private mcpSessionId: string | null = null;
  private backendIncarnation: string | undefined;
  private disposed = false;
  // #397 (owner decision 2026-12-21, corpus-grounded): an ADOPTED session
  // (adoptSession after the -32600 reuse rejection) may be shared with
  // another tab — dispose() suppresses the eager DELETE for it (the idle
  // timeout remains the backstop, per the #358 rationale's own text) so
  // closing this pane never kills another tab's follow-up session.
  // Grounded round-10: the marker is scoped to the ADOPTED SESSION ID, not
  // the client lifetime — a client that OWNS a session (fresh initialize
  // after a 404 reset) and later adopts a shared id must not have its
  // OWNED session's DELETE suppressed; the owned id's DELETE fires on
  // adoption so it never leaks to the idle timeout.
  private adoptedSessionId: string | null = null;
  // Grounded round-5: bumped by adoptSession — severs a pre-adoption
  // initialize round at its next checkpoint (see ensureInitialized).
  private initEpoch = 0;
  private readonly lifecycleAbort = new AbortController();

  constructor(private readonly options: McpClientOptions = {}) {}

  private isCurrent(): boolean {
    return !this.disposed && (this.options.lifecycle?.isCurrent() ?? true);
  }

  private nextId(): number {
    return ++this.requestId;
  }

  /**
   * #397 (OCR round-2 high fb3cc491): the per-send AbortController's
   * signal from the follow-up branch is threaded here so a superseding
   * send or cancelStream actually cancels the IN-FLIGHT wire request,
   * not merely discards its result.
   */
  private makeRequestSignal(externalSignal?: AbortSignal): RequestSignal {
    const controller = new AbortController();
    // Grounded round-7 (F1): ONE named handler serves the timeout, the
    // external-signal listener, and the lifecycle listener — the previous
    // externalAbort duplicate of abort could drift from it.
    const abort = () => controller.abort();
    const timeout = setTimeout(abort, 30_000);
    if (externalSignal?.aborted) controller.abort();
    else if (externalSignal) externalSignal.addEventListener("abort", abort, { once: true });
    this.lifecycleAbort.signal.addEventListener("abort", abort, { once: true });
    return {
      signal: controller.signal,
      cleanup: () => {
        clearTimeout(timeout);
        this.lifecycleAbort.signal.removeEventListener("abort", abort);
        externalSignal?.removeEventListener("abort", abort);
      },
    };
  }

  private async headers(): Promise<Record<string, string> | null> {
    if (!this.isCurrent()) return null;
    const headers: Record<string, string> = { "Content-Type": "application/json" };
    if (this.options.getToken) {
      try {
        const token = await this.options.getToken();
        if (!this.isCurrent()) return null;
        // ProxyAuthProvider deliberately returns an empty token. Never emit
        // an empty or browser-held bearer credential in that mode.
        if (token) headers.Authorization = `Bearer ${token}`;
      } catch {
        // The server-owned cookie path remains usable without a browser token.
      }
    }
    if (this.mcpSessionId) headers["Mcp-Session-Id"] = this.mcpSessionId;
    return headers;
  }

  private authenticationRejection(error: { code: number; message: string }): McpResult {
    if (this.options.onAuthenticationRequired) {
      this.options.onAuthenticationRequired();
      if (!this.isCurrent()) return staleResult();
    }
    return { authenticationRequired: true, error };
  }

  private responseAuthenticationRejection(response: Response): McpResult | null {
    if (!isAuthenticationRejectionStatus(response.status)) return null;
    return this.authenticationRejection({
      code: response.status,
      message: `HTTP ${response.status}: ${response.statusText}`,
    });
  }

  private observeResponse(response: Response, requestEpoch = this.initEpoch): boolean {
    if (!this.isCurrent()) return false;
    // Grounded round-11 (CR5, CodeRabbit major): the REQUEST-EPOCH fence —
    // a response whose request was dispatched BEFORE the last adoption
    // (adoptSession bumps initEpoch) is stale WHOLE: rejecting only its
    // header would still let it mutate backendIncarnation and feed a stale
    // body to a severed round. Only a pre-adoption round can carry a stale
    // epoch (callTool serializes behind initializingPromise), so
    // whole-response rejection cannot break a legitimate flow.
    if (requestEpoch !== this.initEpoch) return false;
    const incarnation = response.headers.get("x-kubernaut-backend-incarnation");
    if (this.options.requireBackendIncarnation && (!incarnation || !isValidBackendIncarnation(incarnation))) {
      this.options.onBackendIncarnation?.(null);
      return false;
    }
    if (incarnation && isValidBackendIncarnation(incarnation)) {
      if (this.backendIncarnation && this.backendIncarnation !== incarnation) {
        this.options.onBackendIncarnation?.(incarnation);
        return false;
      }
      this.backendIncarnation = incarnation;
      this.options.onBackendIncarnation?.(incarnation);
    }
    const sessionHeader = response.headers.get("mcp-session-id");
    if (sessionHeader) {
      // CodeRabbit PR #407: a NEWLY LEARNED session (a fresh initialize
      // after a 404 cleared an adopted one) is OWNED, not adopted — its
      // disposal DELETE must fire. The marker survives only while the held
      // id IS the adopted one.
      // OCR round-4 (adoptSession vs in-flight initialize): adoptSession
      // severs initializingPromise, but a pre-adoption initialize round
      // can still be in flight; its late header must not un-adopt nor
      // rebind the client away from the adopted session. While `adopted`
      // holds, a DIFFERING header can only belong to that stale round —
      // the adopted id wins. A 404 reset clears `adopted` first, so a
      // genuine fresh initialize still lands normally.
      // Grounded round-8: while the HELD id is the adopted one, a DIFFERING
      // header can only belong to the stale pre-adoption round — keep the
      // adopted id. Otherwise a differing header learns a NEWLY OWNED
      // session (a fresh initialize after a 404 reset).
      if (this.adoptedSessionId !== null && this.mcpSessionId === this.adoptedSessionId && sessionHeader !== this.mcpSessionId) return true;
      this.mcpSessionId = sessionHeader;
    }
    return true;
  }

  /**
   * #397: shared non-2xx typed-error surfacing (see nonOkMcpResult).
   *
   * Grounded round-5: ONE non-ok tail shared by McpClient and the scoped
   * client. Ordering is the recorded contract (plan §12.4):
   * 1. stale fence — currency rechecked AFTER the body read (r5008585038:
   *    a stale lifecycle never surfaces a typed error).
   * 2. unauthenticated gate — BEFORE the 404 rewrite: a typed auth body on
   *    a 404 fences the lifecycle (the stronger, honest fence) instead of
   *    being masked by the expiry normalization. The status === 401 clause
   *    is REACHABLE ONLY on the scoped client, which has no
   *    responseAuthenticationRejection pre-check; McpClient pre-empts
   *    401/403 via isAuthenticationRejectionStatus on both paths before
   *    this tail runs (verified grounded round-5).
   * 3. 404-expiry normalization (5de7f164): HTTP 404 IS the session-expiry
   *    signal; a typed body code must not mask the 404-keyed reset; the
   *    typed body message survives.
   */
  private normalizeNonOkResult(response: Response, parsed: McpResult): McpResult {
    return normalizeNonOkMcpResult(response, parsed, {
      stale: () => (this.isCurrent() ? undefined : staleResult()),
      authenticationRequired: (error) => this.authenticationRejection(error),
    });
  }

  private async sendMcpRequest(method: string, params?: Record<string, unknown>, externalSignal?: AbortSignal): Promise<McpResult> {
    if (!this.isCurrent()) return staleResult();
    // Grounded round-11 (CR5): the request's epoch — observeResponse fences
    // stale (pre-adoption) responses against it.
    const requestEpoch = this.initEpoch;
    const id = this.nextId();
    const headers = await this.headers();
    if (!headers || !this.isCurrent()) return staleResult();
    const requestSignal = this.makeRequestSignal(externalSignal);
    let response: Response;
    try {
      response = await (this.options.fetchFn ?? fetch)(`${this.options.baseUrl || ""}/mcp`, {
        method: "POST",
        headers,
        body: JSON.stringify({ jsonrpc: "2.0", id, method, ...(params ? { params } : {}) }),
        signal: requestSignal.signal,
      });
    } catch (err) {
      requestSignal.cleanup();
      if (!this.isCurrent()) return staleResult();
      return { error: { code: -1, message: (err as Error).message } };
    }
    try {
      if (!this.isCurrent()) return staleResult();
      const responseAuthError = this.responseAuthenticationRejection(response);
      if (responseAuthError) return responseAuthError;
      if (!this.observeResponse(response, requestEpoch)) return staleResult();
      if (!response.ok) {
        // CodeRabbit PR #407: `return await` keeps the finally's request
        // protection (timeout + lifecycle-abort listener) active while the
        // error body is read — a plain `return` ran cleanup before the
        // body read completed, stalling every later call behind
        // initializingPromise on a hung error body.
        const parsed = await nonOkMcpResult(response);
        // OCR round-4: the non-ok tail (stale fence -> unauthenticated
        // gate -> 404-expiry normalization — see normalizeNonOkMcpResult
        // for the recorded order: the auth gate deliberately runs BEFORE
        // the 404 rewrite) is ONE helper shared by the request and
        // notification paths.
        return this.normalizeNonOkResult(response, parsed);
      }
      let text: string;
      try {
        // Grounded round-7 (F13): the SUCCESS-path read is bounded too —
        // every body read in this transport is size-limited.
        text = await boundedBodyText(response);
      } catch (err) {
        if (!this.isCurrent()) return staleResult();
        return { error: { code: -1, message: (err as Error).message } };
      }
      if (!this.isCurrent()) return staleResult();
      let body: { error?: { code: number; message: string }; result?: unknown };
      try {
        body = parseSSEResponse(text) as typeof body;
      } catch {
        return { error: { code: -1, message: text ? `MCP response: ${text.slice(0, 200)}` : "Invalid JSON response from MCP endpoint" } };
      }
      if (!this.isCurrent()) return staleResult();
      // CodeRabbit 4981715904 (PR #385): a malformed post-dispatch
      // envelope must normalize to the unknown-outcome error (-1) — it
      // must never REJECT the caller (the owner's finally clears the
      // pending guard and the card's latch releases on a possibly-recorded
      // decision) and never masquerade as a success. The validation below
      // is the wire-contract check the ChatContainer whitelist relies on:
      // body.error (when present) always carries a numeric code and a
      // string message; a well-formed tools/call result is an object. It
      // applies to initialize responses too (fail-closed: a spec-violating
      // bridge never gets a session). NOTE: no blanket catch here — after
      // this validation every dereference below is safe, so the only
      // remaining throws are WIRED-CALLBACK failures
      // (onAuthenticationRequired / onBackendIncarnation), which must
      // PROPAGATE: they are wiring bugs the card's rejection handler
      // surfaces (4981715904: "preserve the intended release for wiring
      // failures").
      const malformed = (detail: string) => ({
        error: { code: -1, message: `Malformed MCP response (${detail}): ${text.slice(0, 120)}` },
      });
      if (body === null || typeof body !== "object" || Array.isArray(body)) {
        return malformed("not an object envelope");
      }
      if (body.error !== undefined && body.error !== null) {
        // "error": null is the common Go/JSON-RPC success serialization —
        // treat it as absent, not malformed.
        if (typeof body.error !== "object" || typeof body.error.code !== "number" || typeof body.error.message !== "string") {
          return malformed("invalid error member");
        }
        // 4982606535: an envelope carrying BOTH a result and a non-null
        // error is contradictory — it cannot establish whether the tool
        // executed, so it normalizes to the unknown outcome instead of
        // letting a whitelist code release the card. ("result": null
        // alongside a real error is the Go error serialization — tolerated
        // like error: null on the success side.)
        if (body.result !== undefined && body.result !== null) {
          return malformed("result and error members both present");
        }
        if (isMcpAuthenticationRejection(body.error)) {
          return this.authenticationRejection(body.error);
        }
        return { error: body.error };
      }
      // 4982606538: an ARRAY result is never a valid tools/call or
      // initialize result — it must not masquerade as success.
      if (body.result === undefined || body.result === null || typeof body.result !== "object") {
        return malformed("no result member");
      }
      if (Array.isArray(body.result)) {
        return malformed("array result member");
      }
      const isError = (body.result as Record<string, unknown>).isError;
      // 4982606553: isError must be absent or Boolean — a truthy
      // non-boolean ("false" as a string) must not enter the error wrap
      // and hand a permission-denied prefix to the release whitelist.
      if (isError !== undefined && typeof isError !== "boolean") {
        return malformed("non-boolean isError member");
      }
      if (isError === true) {
        // 4981715904 follow-up (r4982044419): validate each content item's
        // text BEFORE any coercion — String() on an object whose
        // toString is null THROWS, which rejected the caller and released
        // the card's latch on a possibly-recorded approve. An item that
        // DECLARES a text must carry a string (anything else is a
        // malformed envelope → unknown-outcome -1); items WITHOUT a text
        // property are legal non-text AnnotatedContent members
        // (image/audio/resource per the MCP spec) and are skipped.
        const content = (body.result as { content?: unknown }).content;
        let msg = "";
        if (Array.isArray(content)) {
          const parts: string[] = [];
          for (const c of content) {
            if (typeof c !== "object" || c === null) {
              return malformed("invalid isError content item");
            }
            const text = (c as { text?: unknown }).text;
            if (text === undefined) continue;
            if (typeof text !== "string") {
              return malformed("invalid isError content item");
            }
            if (text) parts.push(text);
          }
          msg = parts.join("; ");
        }
        return { error: { code: -32000, message: msg || "Tool call failed" } };
      }
      return { result: body.result };
    } finally {
      // Keep the timeout and lifecycle-abort listener active until the response
      // body has been consumed. Fetch may resolve before response.text().
      requestSignal.cleanup();
    }
  }

  /**
   * OCR round-2 d621fcad: cleanup consolidated into ONE try/finally — the
   * manual per-return cleanups were fragile (a missed early return would
   * leak the timeout/listener). r5008691593 still holds: the finally runs
   * only after the read settles, so a stalled body keeps protection until
   * dispose aborts it.
   */
  private async sendMcpNotification(method: string): Promise<McpResult> {
    if (!this.isCurrent()) return staleResult();
    const requestEpoch = this.initEpoch;
    const headers = await this.headers();
    if (!headers || !this.isCurrent()) return staleResult();
    const requestSignal = this.makeRequestSignal();
    try {
      const response = await (this.options.fetchFn ?? fetch)(`${this.options.baseUrl || ""}/mcp`, {
        method: "POST",
        headers,
        body: JSON.stringify({ jsonrpc: "2.0", method }),
        signal: requestSignal.signal,
      });
      if (!this.isCurrent()) return staleResult();
      const responseAuthError = this.responseAuthenticationRejection(response);
      if (responseAuthError) return responseAuthError;
      if (!this.observeResponse(response, requestEpoch)) return staleResult();
      if (!response.ok) {
        // r5008585038: protection stays active through the body read (the
        // finally below runs only after it settles); currency re-checked
        // after the read. 404/unauthenticated parity with the request path
        // (OCR round-2 ee34ded0/525ae529).
        const parsed = await nonOkMcpResult(response);
        // OCR round-4: the non-ok tail (stale fence -> unauthenticated
        // gate -> 404-expiry normalization — see normalizeNonOkMcpResult
        // for the recorded order: the auth gate deliberately runs BEFORE
        // the 404 rewrite) is ONE helper shared by the request and
        // notification paths.
        return this.normalizeNonOkResult(response, parsed);
      }
      return { result: null };
    } catch (err) {
      if (!this.isCurrent()) return staleResult();
      return { error: { code: -1, message: (err as Error).message } };
    } finally {
      requestSignal.cleanup();
    }
  }

  private async ensureInitialized(): Promise<McpResult | null> {
    if (!this.isCurrent()) return staleResult();
    if (this.sessionInitialized) return null;
    if (this.initializingPromise) return this.initializingPromise;
    // Grounded round-5: the adoption epoch severs a PRE-adoption initialize
    // round — adoptSession bumps it, so the in-flight IIFE aborts before
    // sending notifications/initialized (which would fire against the
    // ADOPTED session id, since headers() reads mcpSessionId at send time)
    // and before re-asserting sessionInitialized over the adoption.
    const epoch = this.initEpoch;
    // Grounded round-7 (F9): retire() nulls the shared field ONLY while it
    // still refers to THIS round's promise — every checkpoint uses it, so a
    // late (severed or errored) round can never clobber a NEWER round's
    // promise (the adopt → 404-reset → round-B interleaving).
    const retire = (result: McpResult | null): McpResult | null => {
      if (this.initializingPromise === promise) this.initializingPromise = null;
      return result;
    };
    // `const` is safe: the IIFE's synchronous prefix suspends at its first
    // await before any retire() call, so the closure's capture of `promise`
    // is always initialized by the time it runs.
    const promise: Promise<McpResult | null> = (async () => {
      const initResult = await this.sendMcpRequest("initialize", {
        protocolVersion: "2025-03-26",
        capabilities: {},
        clientInfo: { name: "kubernaut-console", version: "1.0.0" },
        // #397: the session class rides initialize params._meta — the
        // go-sdk's typed InitializeParams drops unknown top-level fields,
        // so _meta is the only field that survives (shared.go:572).
        ...(this.options.initializeMeta ? { _meta: this.options.initializeMeta } : {}),
      });
      if (initResult.error || initResult.stale) return retire(initResult);
      if (this.initEpoch !== epoch) return retire(staleResult());
      const notifyResult = await this.sendMcpNotification("notifications/initialized");
      if (notifyResult.error || notifyResult.stale) return retire(notifyResult);
      await new Promise((resolve) => setTimeout(resolve, 300));
      if (this.initEpoch !== epoch || !this.isCurrent()) return retire(staleResult());
      this.sessionInitialized = true;
      return retire(null);
    })();
    this.initializingPromise = promise;
    return promise;
  }

  /**
   * #397 (kubernaut#2884 owner decision 1): adopt an existing follow-up
   * session by the id carried in the server's -32600 typed reuse
   * rejection. The adopted session was already initialized by its creator,
   * so initialize/notifications/initialized are never re-sent — subsequent
   * requests carry the id via the Mcp-Session-Id header. Disposal semantics
   * are identical per class (ADR-014 §7).
   */
  adoptSession(sessionId: string): void {
    // OCR round-2 8b7c066: guard against wiring bugs — adopting onto a
    // disposed or lifecycle-dead client would resurrect a dead session.
    if (this.disposed || !this.isCurrent()) return;
    // Grounded round-10: a previously OWNED session (not adopted) must not
    // leak — its eager DELETE fires HERE, before the adoption replaces it
    // (the same best-effort, fire-and-forget shape as dispose; the idle
    // timeout remains the backstop on failure).
    const previousId = this.mcpSessionId;
    if (previousId !== null && previousId !== sessionId && this.adoptedSessionId !== previousId) {
      const baseUrl = this.options.baseUrl || "";
      const fetchFn = this.options.fetchFn ?? fetch;
      try {
        void fetchFn(`${baseUrl}/mcp`, {
          method: "DELETE",
          credentials: "same-origin",
          headers: { "Mcp-Session-Id": previousId },
          keepalive: true,
        }).catch(() => { /* best-effort; idle timeout covers */ });
      } catch { /* best-effort; idle timeout covers */ }
    }
    this.mcpSessionId = sessionId;
    this.sessionInitialized = true;
    // Grounded round-5: bump the adoption epoch — a PRE-adoption initialize
    // round still in flight is severed at its next checkpoint (see
    // ensureInitialized), so its notifications/initialized can never fire
    // against the adopted session id.
    this.initEpoch += 1;
    // OCR round-4: severing the promise makes NEW callers skip the
    // initialize round; a PRE-adoption round still in flight lands its
    // header through the observeResponse guard above, which keeps the
    // adopted id.
    this.initializingPromise = null;
    this.adoptedSessionId = sessionId;
  }

  /**
   * #397 (OCR round-2 fb3cc491): `options.signal` is the per-send abort
   * controller from the follow-up branch — a superseding send or
   * cancelStream aborts it and the in-flight WIRE request, not just its
   * result.
   */
  async callTool(toolName: string, args: Record<string, string>, options?: { signal?: AbortSignal }): Promise<McpResult> {
    const initError = await this.ensureInitialized();
    if (initError) return initError;
    const result = await this.sendMcpRequest("tools/call", { name: toolName, arguments: args }, options?.signal);
    // An expired/invalid session is observable to the caller. Clear only this
    // lifecycle's local session; never reinitialize and replay the tool call.
    // #416 c5a561 sweep: the MESSAGE arm never fires on a body-quoting -1 —
    // the malformed-envelope message embeds untrusted body text, and a
    // poisoned marker must not convert an unknown outcome into a session
    // reset (see isBodyQuotingMcpError).
    if ((result.error !== undefined && !isBodyQuotingMcpError(result.error) && result.error.message.includes("invalid during session initialization"))
      || result.error?.code === 404) {
      this.sessionInitialized = false;
      this.initializingPromise = null;
      this.mcpSessionId = null;
      // OCR round-2 926f9f5: the 404-reset also clears the adopted marker —
      // a fresh initialize afterwards is OWNED and its DELETE must fire.
      this.adoptedSessionId = null;
    }
    return result;
  }

  dispose(): void {
    if (this.disposed) return;
    // #358 (ADR-014 §7, review finding 6): eager AF session cleanup on pane
    // close — a best-effort, fire-and-forget DELETE /mcp with the held
    // Mcp-Session-Id so AF sessions are reclaimed immediately instead of
    // leaking until SessionIdleTimeout. Only a CURRENT lifecycle sends (a
    // sign-out/sid-rotation teardown must never issue a stale-identity
    // request, M-7); failure is non-fatal and the idle timeout remains the
    // backstop. No bearer token is attached: disposal cannot await
    // getToken, and the oauth2-proxy cookie path (same-origin credentials)
    // carries the request in bearer-less deployments.
    const lifecycleCurrent = this.options.lifecycle?.isCurrent() ?? true;
    const sessionId = this.mcpSessionId;
    const baseUrl = this.options.baseUrl || "";
    const fetchFn = this.options.fetchFn ?? fetch;
    // #397 (owner decision 2026-12-21): an ADOPTED session may be shared
    // with another tab (adopt-and-continue after the -32600 reuse
    // rejection) — this pane closing must not kill it; the server's idle
    // timeout remains the backstop (the #358 rationale's own text).
    if (sessionId && lifecycleCurrent && this.adoptedSessionId !== sessionId) {
      try {
        void fetchFn(`${baseUrl}/mcp`, {
          method: "DELETE",
          credentials: "same-origin",
          headers: { "Mcp-Session-Id": sessionId },
          keepalive: true,
        }).catch(() => { /* best-effort; idle timeout covers */ });
      } catch { /* best-effort; idle timeout covers */ }
    }
    this.disposed = true;
    this.lifecycleAbort.abort();
    this.sessionInitialized = false;
    this.initializingPromise = null;
    this.mcpSessionId = null;
    this.backendIncarnation = undefined;
  }
}

/**
 * Compatibility entry point for callers that do not need a persistent MCP
 * session. Production chat code passes an explicit client in options; this
 * function never creates or mutates module-global session state.
 */
export function callMcpTool(
  toolName: string,
  args: Record<string, string>,
  options: McpClientOptions = {},
): Promise<McpResult> {
  return (options.client ?? new McpClient(options)).callTool(toolName, args);
}

/** @deprecated module-global reset is intentionally gone; dispose the client instance instead. */
export function _resetSession(): void {
  // Kept as a source-compatible no-op for older test harnesses. There is no
  // shared session to reset.
}
