// Console-side consumption of the browser-safe abandonment cancellation
// (kubernaut#2370, delivered by kubernaut PR #2785; #340 records the M-4
// path decision of the #174 qualification plan).
//
// Upstream contract (kubernaut main, pkg/apifrontend/handler/
// console_investigationcancel.go): POST /api/v1/console/investigations/{rr_id}/cancel
// is a body-less, keepalive-compatible, same-origin route behind the normal
// console auth boundary. It needs NO MCP session header (AF owns the pooled
// KA MCP session keyed by (rr_id, username)), is idempotent, enforces the
// active driver server-side (session_active -> 403, session unchanged), maps
// no-driver not_found to an idempotent 200, and emits the same cancellation
// audit event as the explicit MCP cancel (AU-2/AU-3, AC-12).
//
// This module holds the client half: createAbandonmentCancelSender fires the
// keepalive POST from the pagehide handler (the one browser-lifecycle event
// that means actual abandonment — see useChatOwner for why beforeunload is
// deliberately not a trigger). Client-side idempotency (one dispatch per
// rr_id per page lifetime) keeps a repeated pagehide from dispatching
// twice; the server stays the authority for
// retry/idempotent semantics. The M-6 cancellation-request record (restored
// transcripts never attempt the session_replay handback for it) lives
// in the #167 chat-history store's recordAbandonmentCancelled — never here.
//
// Distinctness (O02, M-5): this path is a THIRD cancellation path. Stop
// aborts the chat stream turn only; Cancel investigation routes
// kubernaut_cancel through the MCP bridge; abandonment fires only from the
// browser lifecycle handlers against this REST route.

/** Route prefix of the #2370 browser-safe cancellation contract. */
export const ABANDONMENT_CANCEL_PATH_PREFIX = "/api/v1/console/investigations";

/**
 * Re-prewarm interval while an abandonment is armed (OCR review): a
 * foreground tab never fires visibilitychange, so an expiring-token host
 * needs a periodic refresh to keep the unload-time Bearer header fresh.
 * Short enough to outlast typical IDP token TTLs, cheap enough (an
 * in-memory getToken read for the proxy-cookie host) to run idle.
 */
export const ABANDONMENT_CANCEL_PREWARM_INTERVAL_MS = 5 * 60 * 1000;

/** The rr_id is path-escaped; the route rejects malformed ids (SI-10). */
export function abandonmentCancelPath(rrId: string): string {
  return `${ABANDONMENT_CANCEL_PATH_PREFIX}/${encodeURIComponent(rrId)}/cancel`;
}

export interface AbandonmentCancelSenderOptions {
  /** Same-origin by default; the reverse-proxy seam supplies the route. */
  baseUrl?: string;
  /** Host auth boundary; an empty token means the cookie-authenticated path. */
  getToken?: () => Promise<string> | string;
  /**
   * Host-supplied fetch seam (ConfigContext fetchFn). MUST forward
   * `keepalive: true` and `credentials` untouched: unload delivery rides on
   * the browser keeping the request alive past page teardown, so a wrapper
   * that drops or overrides those init fields silently breaks the contract.
   */
  fetchImpl?: (url: string, init?: RequestInit) => Promise<Response>;
}

/**
 * The unload-time cancellation sender. `send` is synchronous fire-and-forget:
 * the page is tearing down, so responses are not observable and delivery is
 * best-effort — KA inactivity reclamation remains the backend backstop
 * (#174 M-4 record). The Bearer token must be prewarmed via `refreshToken`
 * while the page is alive, because `getToken` may be async and the unload
 * handler cannot await.
 */
export function createAbandonmentCancelSender(options: AbandonmentCancelSenderOptions = {}) {
  const fetchImpl = options.fetchImpl ?? globalThis.fetch.bind(globalThis);
  const baseUrl = options.baseUrl ?? "";
  const sentRrIds = new Set<string>();
  let prewarmedToken = "";
  // In-flight latch (OCR review): overlapping refreshes — an interval tick
  // racing the visibilitychange re-prewarm — must never let an OLDER
  // getToken() promise resolve last and pin a stale credential; only the
  // most recently STARTED refresh owns the prewarmed-token write.
  let refreshSeq = 0;

  async function refreshToken(): Promise<void> {
    if (!options.getToken) return;
    const seq = ++refreshSeq;
    try {
      const acquired = await options.getToken();
      if (seq !== refreshSeq) return;
      // ProxyAuthProvider deliberately returns an empty token: the
      // oauth2-proxy cookie path carries the request, and no empty or
      // browser-held credential is emitted. A non-string return is a host
      // contract violation — take the cookie path rather than trust it.
      if (typeof acquired === "string") prewarmedToken = acquired;
      else prewarmedToken = "";
    } catch {
      if (seq !== refreshSeq) return;
      // Refresh failed: drop any previously prewarmed token so send() takes
      // the cookie-authenticated path instead of attaching a known-stale
      // credential (CodeRabbit final pass).
      prewarmedToken = "";
    }
  }

  /**
   * Dispatches the keepalive cancellation POST for rr_id. Returns true iff a
   * request was dispatched; a repeat call for the same rr_id is a client-side
   * no-op (server-side idempotency covers cross-page retries). A
   * synchronously-throwing fetchImpl is a failed dispatch, not a sent one:
   * the rr_id is released so an unload retry can still fire.
   */
  function send(rrId: string): boolean {
    if (!rrId || sentRrIds.has(rrId)) return false;
    sentRrIds.add(rrId);
    const headers: Record<string, string> = { Accept: "application/json" };
    if (prewarmedToken) headers.Authorization = `Bearer ${prewarmedToken}`;
    // Deliberately NO Mcp-Session-Id header and NO body: the #2370 route is
    // browser-lifecycle-safe precisely because it carries neither.
    try {
      void fetchImpl(`${baseUrl}${abandonmentCancelPath(rrId)}`, {
        method: "POST",
        headers,
        credentials: "same-origin",
        cache: "no-store",
        keepalive: true,
      }).catch(() => {
        // Best-effort unload delivery; never surface in a dying page.
      });
      return true;
    } catch {
      sentRrIds.delete(rrId);
      return false;
    }
  }

  return { send, refreshToken };
}

export type AbandonmentCancelSender = ReturnType<typeof createAbandonmentCancelSender>;
