// Live adapter for the kubernaut#2903 session-transcript catch-up read
// (frozen contract; OpenAPI spec api/apifrontend/openapi/apifrontend-v1.yaml
// at the pinned commit is the single source of truth — vendored at
// packages/ui-core/oas/apifrontend-v1.yaml, pin.json records the pinned
// kubernaut commit (currently the #2908 prose-amendment pin)).
//
// GET /api/v1/console/sessions/{sessionID}/events?after&tail
// — read-only (AU-9), same-origin through the console reverse proxy, Bearer
// token when the host supplies one (oauth2-proxy mode injects headers
// instead). The adapter maps the typed, sanitized SessionTranscriptPage onto
// the #402 resync seam and fails closed on every ambiguity (#402 plan §4):
// a malformed body, an unknown state, an inconsistent state/completeness
// pairing, or a structurally invalid event never becomes transcript content,
// and a 404 that is not the contract's state-only JSON is reported as
// unavailable rather than "session not found".
//
// Query COMPOSITION per the PINNED spec (#2952, kubernaut#2950): the
// inclusive after floor applies FIRST, then the cursor bound (events
// strictly below the cursor event's stored position), then tail selects
// the most recent N bound-passing events — a floor-qualifying event can
// no longer be dropped by the tail window unreported. message_id is
// stable across reads (dropped-head offset counting); pages that split a
// tie group are still marked truncated, and a truncated page walks older
// pages with `cursor` set to the page's oldest message_id. The console's
// merge logic is composition-agnostic; the WIRE order of the keys is the
// generated client's detail.
//
// The 503 outcome carries mayRetryWithSmallerTail: true — a HEURISTIC, not a
// contract fact (the envelope cannot discriminate response-budget rejection
// from an unwired source or a fail-closed authorization check), so the
// orchestrator may attempt at most one bounded smaller-tail retry (plan D1).

import { createConsoleApiClient, consoleApiGet, type ConsoleGetPath, type ConsoleGetQuery } from "./rest-client/client";
import { nonEmptyString } from "../lib/non-empty-string";
import { problemDetailMessage } from "../lib/problem-detail";
import { isValidRFC3339Timestamp, normalizeRFC3339 } from "../lib/rfc3339";

// Generated path literal (DD-API-001): must exist verbatim in the pinned OAS
// contract (oas/apifrontend-v1.yaml).
export const SESSION_EVENTS_PATH = "/api/v1/console/sessions/{sessionID}/events" satisfies ConsoleGetPath;

/** One sanitized transcript event; payload stays opaque (unknown kind ⇒ text rendering). */
export interface SessionTranscriptEvent {
  /** Opaque deterministic composite (spec: never parsed, never substituted). */
  messageId: string;
  /** The invocation (turn) this event belongs to. */
  invocationId: string;
  author: string;
   /** The event's time EXACTLY as received — validated by the FULL
    * predicate (shape + finite parse + calendar; the family's permissive
    * forms — space separator, lowercase z — accepted). The dedupe/stitch
    * identity is never rebuilt client-side. */
  time: string;
  /** Parsed epoch ms — orderability validation plus the stitch ordering input (time ascending, messageId tie-break). */
  timeMs: number;
  /** Open kind string; documented values message/reasoning/tool_call/tool_result/decision. */
  kind: string;
  /** Always-present degraded text rendering. */
  text: string;
  /** Typed payload per kind; rendered structurally where recognized, text otherwise. */
  payload?: unknown;
}

export type SessionTranscriptReadStatus =
  | "ready"
  | "empty"
  | "partial"
  | "stale"
  | "unavailable"
  | "forbidden"
  | "missing";

export interface SessionTranscriptRead {
  status: SessionTranscriptReadStatus;
  /** Honest note text; accompanies every non-ready state. */
  message?: string;
  /** Present on ready (and partial/stale when events survive validation). */
  events?: SessionTranscriptEvent[];
  /** Present on ready (and partial/stale if ever emitted) — drives the incomplete-history note when truncated. */
  completeness?: "complete" | "truncated";
  /** Echoed session ID for the orchestrator's exact-key verification. */
  sessionId?: string;
  /**
   * Heuristic (never a contract fact): true only on HTTP 503. The orchestrator
   * may retry once with a smaller tail, then must render the honest note.
   */
  mayRetryWithSmallerTail?: boolean;
}

export interface SessionTranscriptAdapter {
  /** One bounded as-of read for an exact session ID; `cursor` walks older
   * pages below a previously served page (kubernaut#2952). */
  read(sessionId: string, options?: { after?: string; tail?: number; cursor?: string; signal?: AbortSignal }): Promise<SessionTranscriptRead>;
}

export interface SessionTranscriptAdapterOptions {
  /** Host auth boundary. The Authorization header is OMITTED when the
   * token is empty, non-string, or carries characters outside printable
   * non-space ASCII (the sanitizer's rejected shapes — see the
   * acquisition site). */
  getToken?: () => Promise<string> | string;
  fetchImpl?: typeof fetch;
  /** Default "" — same-origin reverse proxy path. */
  baseUrl?: string;
  /**
   * Total budget for one read, default 10s. Bounded since the generated
   * client consumes non-ok bodies before the adapter sees the status: a
   * stalled body must resolve as an honest timeout, never an open-ended
   * wait (the whole-stack budget invariant the other adapters keep).
   */
  timeoutMs?: number;
}

/** Snake-case contract page (SessionTranscriptPage). */
interface ApiSessionTranscriptPage {
  /** Spec-required envelope consts — validated, not just trusted (hygiene round finding 1). */
  apiVersion?: unknown;
  kind?: unknown;
  state?: unknown; session_id?: unknown; completeness?: unknown;
  events?: unknown;
}

/** Snake_case contract event (SessionEvent). */
interface ApiSessionEvent {
  message_id?: unknown; invocation_id?: unknown; author?: unknown; time?: unknown;
  kind?: unknown; text?: unknown; payload?: unknown;
}

// Frozen-contract state vocabulary (kubernaut#2903, ConsoleReadState /
// SessionTranscriptPage). 200 pages carry success | empty; partial | stale are
// documented never-emitted for this read and map to the incomplete-note
// statuses rather than success; the envelope-only states arrive with their
// HTTP status (401/403 forbidden, 404 not_found, 503 unavailable). The WIRE
// label not_found maps to the INTERNAL "missing" status below — the literal
// string "missing" is NOT a wire state (unlike the audit-lifecycle family)
// and fails closed as unknown (gate round: the previous prose read as if the
// mapping itself were absent).
// Null-prototype map (gate round: a plain object literal lets a body with
// state "__proto__" resolve to Object.prototype through the prototype
// chain — a truthy non-status that sailed past the undefined check).
const STATE_MAP: Readonly<Record<string, SessionTranscriptReadStatus>> = Object.assign(Object.create(null) as Record<string, SessionTranscriptReadStatus>, {
  success: "ready",
  empty: "empty",
  partial: "partial",
  stale: "stale",
  unavailable: "unavailable",
  forbidden: "forbidden",
  not_found: "missing",
});

function unavailable(message: string, mayRetryWithSmallerTail = false): SessionTranscriptRead {
  return mayRetryWithSmallerTail ? { status: "unavailable", message, mayRetryWithSmallerTail: true } : { status: "unavailable", message };
}

/** #402: the transport-race failure state — abort or unreachable, each with
 * its own honest message (never a nested ternary; the timeout class is
 * carried by the call site's belt-and-braces timedOut check, gate round). */
function transportStateMessage(outerAborted: boolean): string {
  if (outerAborted) return ABORTED_MESSAGE;
  // NO timedOut arm in the HELPER (gate round): the transport sentinel's
  // call site carries the timeout classification as belt-and-braces
  // (see the TRANSPORT_FAILURE branch — a redundant guard there is
  // cheaper than a misclassified timeout); reaching this return means the
  // failure is genuinely a transport failure.
  return TRANSPORT_UNREACHABLE_MESSAGE;
}

/**
 * Map one contract event; throws on a structurally invalid event. The
 * #402 plan's D5 third case — the ONLY per-event failure mode — is structural
 * invalidity: a missing required field, an unparseable/unorderable time, or a
 * duplicate message_id within one response (only reachable by contract
 * violation, which is exactly why it fails the whole read visibly rather
 * than dedupes). An unknown-but-valid message_id is NOT a failure: it is the
 * new content the read exists to fetch.
 */
function mapEvent(api: ApiSessionEvent, seenMessageIds: Set<string>): SessionTranscriptEvent {
  const messageId = nonEmptyString(api.message_id);
  const invocationId = nonEmptyString(api.invocation_id);
  const time = nonEmptyString(api.time);
  // author/kind accept EMPTY strings and any case (spec: type string,
  // required — no minLength, no pattern; the upstream records authors as
  // free-form): an empty kind renders opaquely (D7), an empty author maps
  // to the agent role — the projection's role is presentational. The
  // IDENTITY fields are strict, each by its own authority (gate round: the
  // prose wrongly claimed the spec was silent on both): message_id carries
  // minLength: 1 in the PINNED spec (an empty id is a contract violation,
  // full stop); invocation_id has no minLength, and the plan of record
  // (D5) pins IT strict because an empty id is unkeyable — it cannot
  // dedupe, merge, order, or stamp — a fail-the-whole-read violation in
  // spirit, the same class the adapter applies to duplicate ids. The trim
  // gate (nonEmptyString) is the DELIBERATE stricter layer for BOTH:
  // minLength counts characters, so a whitespace-only id passes the spec —
  // it is as unkeyable as an empty one. time is the RFC3339 shape plus
  // finite parse (gate rounds).
  const author = typeof api.author === "string" ? api.author : undefined;
  const kind = typeof api.kind === "string" ? api.kind : undefined;
  if (!messageId || !invocationId || !time || author === undefined || kind === undefined) throw new Error("malformed event");
  if (typeof api.text !== "string") throw new Error("malformed event");
  // Cross-seam consistency (gate HIGH): the FULL RFC3339 predicate the
  // store validates with (CodeRabbit: shape alone let a NORMALIZABLE
  // impossibility — 2026-02-30, which the native parse rolls to March 2 —
  // through with a wrong timeMs; the calendar check rejects it here, not
  // at persistence). The predicate includes the FINITE-PARSE half — the
  // parse below cannot yield NaN.
  if (!isValidRFC3339Timestamp(time)) throw new Error("malformed event");
  // The timeMs parses the NORMALIZED value (OCR round, #447 review): the
  // predicate's finite-parse half runs on normalizeRFC3339(time) — parsing
  // the raw string here would reintroduce the engine-dependence the
  // predicate's header disclaims (a permissive form the predicate ADMITTED
  // could yield NaN on an engine whose native parse rejects it). The
  // predicate guarantees the normalized parse is finite.
  const timeMs = Date.parse(normalizeRFC3339(time));
  if (seenMessageIds.has(messageId)) throw new Error("malformed event");
  seenMessageIds.add(messageId);
  return {
    messageId,
    invocationId,
    author,
    time,
    timeMs,
    kind,
    text: api.text,
    payload: api.payload,
  };
}

function mapPage(body: ApiSessionTranscriptPage): SessionTranscriptRead {
  // Envelope-consts validation comes FIRST (gate round: the unknown-state
  // check previously ran before it, so a version-drifted envelope carrying
  // an unknown state misreported as an unknown state — the page's
  // IDENTITY is settled before its contents are consulted). The
  // spec-required apiVersion/kind consts pin the read's identity on every
  // 200 body — a version-drifted envelope fails closed before any
  // downstream shape is consulted. The state-only branch sits AFTER this
  // check by design: it answers "which honest state-only label" for a body
  // whose envelope IS current but whose state arrives on a 200 (never per
  // the contract — defensive breadth; see the waiver).
  if (nonEmptyString(body.apiVersion) !== TRANSCRIPT_API_VERSION || nonEmptyString(body.kind) !== TRANSCRIPT_KIND) {
    return unavailable("The session transcript read returned an unknown envelope.");
  }
  const state = nonEmptyString(body.state);
  const status = state !== undefined ? STATE_MAP[state] : undefined;
  if (status === undefined) return unavailable("The session transcript read returned an unknown state.");
  // State-only statuses on a 200 body are a CONTRACT VIOLATION (they arrive
  // on 403/404/503, never inline): rejected closed with the honest
  // unavailable state — no defensive state mapping (gate finding, fixed
  // in-scope: the branch was unreachable for genuine envelopes).
  if (status === "forbidden" || status === "unavailable" || status === "missing") {
    return unavailable("The session transcript read returned a state-only label on a transcript page.");
  }
  // partial | stale: documented never-emitted for this read; if emitted
  // anyway they map to the incomplete-note statuses, never silently to
  // success (plan D7 / round-1 finding 6). Events still validate when present.
  const completeness = nonEmptyString(body.completeness);
  if (completeness !== "complete" && completeness !== "truncated") {
    return unavailable("The session transcript read returned an invalid completeness.");
  }
  // The echo field is validated BEFORE every branch that consumes it
  // (gate HIGH: the empty branch read a non-null-asserted sessionId that
  // the guard below had not yet checked — a session_id-less empty page
  // produced an echo-less result).
  const sessionId = nonEmptyString(body.session_id);
  if (!sessionId) return unavailable(MALFORMED_PAGE_MESSAGE);
  // The #402 plan's malformed-page discrimination — the PAIRING checks run
  // BEFORE per-event validation (gate round: a page that was BOTH
  // pairing-invalid AND carried a malformed event misreported the cheaper
  // per-event cause; the structural verdict owns the page first). The
  // contract allows success-with-events and
  // empty-with-zero-events-after-the-floor. Any other state/event-count
  // pairing — including empty + truncated (nothing satisfying the floor was
  // cut, so the pairing is inconsistent) — is a malformed page and fails
  // the whole read closed. Pairing symmetry: partial/stale + truncated is
  // as inconsistent — the never-emitted paged states have no truncation
  // semantics; complete is their only coherent completeness.
  // TYPE-NARROWED once (gate HIGH: the previous `eventsAreArray` boolean
  // could not narrow `body.events` (typed unknown) — the `.length`/`.map`
  // accesses below rode on manual reasoning, not the type system).
  const rawEvents: unknown = body.events;
  if (status === "empty") {
    // The frozen schema (SessionTranscriptPage, additionalProperties: false)
    // carries NO message field — a conforming empty page can never supply
    // one, so the pinned default text is the only honest rendering (gate
    // round: reading body.message here was an out-of-contract field access).
    if (Array.isArray(rawEvents) && rawEvents.length === 0 && completeness === "complete") return { status: "empty", sessionId, message: EMPTY_RESULT_MESSAGE };
    return unavailable(MALFORMED_PAGE_MESSAGE);
  }
  if ((status === "partial" || status === "stale") && completeness === "truncated") {
    return unavailable(MALFORMED_PAGE_MESSAGE);
  }
  if (!Array.isArray(rawEvents) || rawEvents.length === 0) return unavailable(MALFORMED_PAGE_MESSAGE);
  const seenMessageIds = new Set<string>();
  let events: SessionTranscriptEvent[];
  try {
    events = rawEvents.map((event) => mapEvent(event as ApiSessionEvent, seenMessageIds));
  } catch (error) {
    // Logged (gate round: the same diagnostics discipline the mapping and
    // transport catches carry — the thrown cause must not be discarded).
    console.error("[session-transcript-read] event mapping failed:", error);
    return unavailable("The session transcript read returned a malformed event.");
  }
  return { status, sessionId, completeness, events, message: status === "ready" ? undefined : INCOMPLETE_PAGE_MESSAGE };
}

/** Distinguish the contract's state-only 404 envelope from an undeployed endpoint. */
function mapNotFound(body: unknown): SessionTranscriptRead {
  // Frozen contract: the ConsoleStateEnvelope carries state + message (and
  // request_id) — NO apiVersion/kind (those are SessionTranscriptPage, the
  // 200 schema). The envelope's state IS the discriminator (gate critical:
  // requiring the 200-schema consts here made every contract-conformant
  // 404 unmatchable).
  const page = body as { state?: unknown; message?: unknown } | undefined;
  if (nonEmptyString(page?.state) === "not_found") {
    return { status: "missing", message: nonEmptyString(page?.message) ?? MISSING_FALLBACK_MESSAGE };
  }
  // NOTE: the ConsoleStateEnvelope carries only state/message/request_id —
  // the problemDetailMessage precedence does not apply here (404s are
  // envelope-shaped, not problem+json; gate round, dispositioned).
  return unavailable(UNDEPLOYED_ENDPOINT_MESSAGE);
}

/** #402: the spec-required envelope consts, hoisted for mapPage (mapNotFound
 * matches the ConsoleStateEnvelope by state alone — it has no consts), and
 * exported for the test fixtures so no suite hand-builds them by literal
 * string (gate round: the ChatOwner suites each carried verbatim copies
 * that could drift from the pinned contract). */
export const TRANSCRIPT_API_VERSION = "console.kubernaut.ai/v1";
export const TRANSCRIPT_KIND = "SessionTranscriptList";
/** Default bound for one session transcript read (mirror of the other
 * adapters). Exported for the budget-clamp cell (gate round: its
 * hand-built 1/9_999 split duplicated the pinned default — a default
 * change would silently break the cell's arithmetic). */
export const DEFAULT_TRANSCRIPT_TIMEOUT_MS = 10_000;
/** #402: the forbidden fallback shared by the 403 handler and mapPage (gate finding: the duplication invited drift). Exported so no test hand-builds the user-facing string. */
export const FORBIDDEN_FALLBACK_MESSAGE = "The wired capability source does not include session transcript read access.";
/** #402: the deadline message used by every timeout exit (transportStateMessage and the race checks). Exported so no test hand-builds the user-facing string. */
export const TIMED_OUT_MESSAGE = "The session transcript read timed out.";
/** #402: the abort message shared by the race exits (transportStateMessage + the guarded json path). Exported so no test hand-builds the user-facing string. */
export const ABORTED_MESSAGE = "The session transcript read was aborted.";
/** #402: the 404 envelope's pinned fallback (mapNotFound; mapPage's
 * state-only labels are rejected as contract violations since the
 * in-scope fix) — exported so no test hand-builds the user-facing string
 * (gate round: the suite's rationale for every other pinned value). */
export const MISSING_FALLBACK_MESSAGE = "No session resolves for this session ID in scope.";
/** #402: the zero-delta empty result's pinned message — exported likewise. */
export const EMPTY_RESULT_MESSAGE = "No new events since the last viewed message.";

/** #402: the auth-required fallback used by the 401 handler and the token-race catch. Exported so no test hand-builds the user-facing string. */
export const AUTH_REQUIRED_MESSAGE = "Authentication is required for the session transcript read.";
/** #402: the generic unavailable message used by the 503 handler's fallback
 * (the resync hook's unavailable-note default is its OWN constant in useChat
 * — this one never crosses the seam; gate round: the prose misattributed
 * it). Exported so no test hand-builds the user-facing string (OCR round). */
export const UNAVAILABLE_MESSAGE = "The session transcript read is unavailable.";
/** #402: the generic non-ok fallback — the HTTP status interpolates (OCR round: the file's own constant-hoisting convention applied). */
export const genericUnavailableMessage = (status: number): string => `The session transcript read is unavailable (HTTP ${status}).`;
/** #402: the transport-failure message (OCR round: hoisted per the file's convention). */
export const TRANSPORT_UNREACHABLE_MESSAGE = "The session transcript read could not be reached.";
/** #402: the undeployed-endpoint message (OCR round: hoisted per the file's convention). */
export const UNDEPLOYED_ENDPOINT_MESSAGE = "The session transcript read is not available in this deployment.";
/** #402: the non-JSON response message (OCR round: hoisted per the file's convention). */
export const NON_JSON_MESSAGE = "The session transcript read returned a non-JSON response.";
/** #402: the mapping-failure message (OCR round: hoisted per the file's convention). */
export const MAPPING_FAILURE_MESSAGE = "The session transcript read failed while mapping the response.";
/** #402: the malformed-page message shared by mapPage's rejection paths (gate finding: four verbatim copies). Exported so no test hand-builds the user-facing string (OCR round: the suite's own constant-pinning rationale applied to the last holdout). */
export const MALFORMED_PAGE_MESSAGE = "The session transcript read returned a malformed page.";
/** #402: the contract's tail window and default, named (gate finding: bare magic numbers). */
export const TAIL_MIN = 1;
export const TAIL_MAX = 500;
export const TAIL_DEFAULT = 200;
/** #402: the never-emitted partial/stale pages' honest label (the withheld-events disposition). */
const INCOMPLETE_PAGE_MESSAGE = "The session transcript read returned an incomplete page.";

export function createSessionTranscriptAdapter({ getToken, fetchImpl = globalThis.fetch.bind(globalThis), baseUrl = "", timeoutMs }: SessionTranscriptAdapterOptions = {}): SessionTranscriptAdapter {
  const client = createConsoleApiClient({ fetchImpl, baseUrl });
  // NaN-safe budget: a NaN/Infinity OR non-positive timeoutMs degrades to
  // the default — never a 1ms or immediate-fire deadline (gate finding:
  // Math.max(1, 0) produced a 1ms budget, not the default).
  // SIBLING NOTE (gate round): the family's sibling adapters keep their
  // own budget clamps (audit-adapter et al., pre-existing code, out of
  // this PR's diff); hoisting this to a shared helper is #424-class
  // family debt — THIS adapter's clamp is the one new code imports.
  const budget = typeof timeoutMs === "number" && Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : DEFAULT_TRANSCRIPT_TIMEOUT_MS;
  return {
    async read(sessionId, options = {}) {
      // Generated, schema-typed query surface (SI-10). COMPOSITION per the
      // PINNED spec (3aeb1a76b): the inclusive after floor applies first,
      // then tail selects the most recent N floor-passing events. The WIRE
      // order of the two keys is the generated client's detail.
      const tail = options?.tail !== undefined && Number.isInteger(options.tail) && options.tail >= TAIL_MIN && options.tail <= TAIL_MAX ? options.tail : TAIL_DEFAULT;
      // Only UNDEFINED after/cursor omit their params (gate finding: the
      // falsy check silently dropped an empty string — the server rejects
      // an empty value with an honest 400 rather than the client inventing
      // a different query). The cursor composes after-floor → cursor bound
      // → tail per the #2952 pin; the WIRE order of the keys is the
      // generated client's detail.
      const query: ConsoleGetQuery<typeof SESSION_EVENTS_PATH> =
        options?.after !== undefined && options?.cursor !== undefined ? { after: options.after, tail, cursor: options.cursor }
        : options?.after !== undefined ? { after: options.after, tail }
        : options?.cursor !== undefined ? { tail, cursor: options.cursor }
        : { tail };
      // One deadline across token acquisition, the whole generated-client
      // call (transport plus the client's non-ok body consumption) AND the
      // success-body read: a stalled token provider, a stalled error body or
      // a stalled 200 body all resolve as the honest timeout — the total
      // budget the timeoutMs option promises. The caller's abort signal is
      // forwarded to the transport.
      const controller = new AbortController();
      const signal = options?.signal;
      // The honest abort state: an outer abort (caller rotation/sign-out)
      // reports aborted; only the deadline reports timed out — the two
      // states are distinct and conflating them misreports the caller's own
      // cancellation as a server problem (gate finding).
      let outerAborted = false;
      let onAbortReject: (() => void) | undefined;
      const onOuterAbort = () => { outerAborted = true; controller.abort(); };
      if (signal) {
        if (signal.aborted) {
          // The SAME honest aborted state as every other abort point (gate
          // round: a bespoke near-duplicate message added no caller value).
          return unavailable(ABORTED_MESSAGE);
        }
        signal.addEventListener("abort", onOuterAbort, { once: true });
      }
      let timeoutId: ReturnType<typeof setTimeout> | undefined;
      let timedOut = false;
      // Unique deadline sentinel: a token is an arbitrary string, so the
      // race must never confuse a literal token value with deadline
      // completion (a getToken() that resolves to the string "timeout" is a
      // Bearer token, not the deadline firing). TRANSPORT_FAILURE plays the
      // same role for the read race's rejection path.
      const TIMEBOX = Symbol("session-transcript-deadline");
      const TRANSPORT_FAILURE = Symbol("session-transcript-transport-failure");
      const deadline = new Promise<typeof TIMEBOX>((resolve) => {
        timeoutId = setTimeout(() => {
          timedOut = true;
          controller.abort();
          resolve(TIMEBOX);
        }, budget);
      });
      try {
        const headers: Record<string, string> = { Accept: "application/json" };
        // Token acquisition sits inside the fail-closed boundary: a rejecting
        // provider never escapes read() as an unhandled rejection (kept as
        // the honest forbidden state), and a stalling one falls to the
        // deadline rather than hanging the read.
        let token = "";
        if (getToken) {
          try {
            // The losing promise gets a noop catch so a late rejection after
            // the deadline wins can never surface as unhandled (the same
            // guard the json and read races carry — the class swept whole).
            const tokenPromise = Promise.resolve(getToken());
            tokenPromise.catch(() => undefined);
            // An outer abort REJECTS the token race immediately (gate
            // finding: without this, an abort during token acquisition waits
            // for the token promise or the deadline). The listener removes
            // itself in the adapter's finally block (gate finding: a
            // never-aborted read must not leak a listener onto the caller's
            // signal).
            let tokenAbortReject: (() => void) | undefined;
            const abortPromise = new Promise<never>((_, reject) => {
              if (signal) {
                // Sets outerAborted so the catch reports the honest
                // aborted state (gate round: the narrow window where the
                // rejection landed before the flag).
                tokenAbortReject = () => { outerAborted = true; reject(new Error("aborted")); };
                signal.addEventListener("abort", tokenAbortReject, { once: true });
              }
            });
            abortPromise.catch(() => undefined);
            onAbortReject = tokenAbortReject;
            const acquired = await Promise.race([tokenPromise, abortPromise, deadline]);
            // The deadline WINNING this race is the ONLY timeout condition
            // here (gate round: the `|| timedOut` disjunct was unreachable —
            // every earlier race includes the same deadline and returns on
            // its win, and NO macrotask boundary exists between race start
            // and this check for the timer to fire in; a fired deadline
            // always wins the race it fires during).
            if (acquired === TIMEBOX) {
              return unavailable(TIMED_OUT_MESSAGE);
            }
            // A non-string truthy value (a host-provider defect) is
            // coerced to nothing — the header is omitted rather than
            // serializing an object into Authorization (gate round). A
            // string that is not ENTIRELY printable non-space ASCII
            // (gate round: CR/LF was only the worst of the class — fetch
            // rejects other illegal header values, e.g. controls, DEL,
            // non-ASCII; anything outside [\x21-\x7E] is omitted, never
            // smuggled and never thrown).
            // SIBLING NOTE (gate round): the family's sibling adapters keep
            // their own token handling (audit-adapter et al., pre-existing
            // code, out of this PR's diff); hoisting this sanitizer to a
            // shared lib helper is #424-class family debt — THIS one is the
            // canonical form new code imports.
            token = typeof acquired === "string" && /^[\x21-\x7E]+$/.test(acquired) ? acquired : "";
          } catch {
            if (outerAborted) return unavailable(ABORTED_MESSAGE);
            if (timedOut) return unavailable(TIMED_OUT_MESSAGE);
            return { status: "forbidden", message: AUTH_REQUIRED_MESSAGE };
          }
        }
        if (token) headers.Authorization = `Bearer ${token}`;
        // The read race: a TRANSPORT rejection (network unreachable, DNS
        // failure, connection reset) is DISTINCT from the deadline and from
        // an outer abort — each maps to its own honest state (the sentinel
        // replaces the earlier value-erasing catch, gate finding).
        const raceResult = await Promise.race([
          consoleApiGet(client, SESSION_EVENTS_PATH, {
            // NOT encoded here (gate HIGH): openapi-fetch 0.17's
            // defaultPathSerializer already encodeURIComponent's
            // simple-style path params — encoding at the call site would
            // DOUBLE-encode (an id with '/' would land as %252F). The
            // server decodes the segment before echoing session_id, so the
            // echo check is unaffected either way.
            params: { path: { sessionID: sessionId }, query },
            headers,
            credentials: "same-origin",
            signal: controller.signal,
          // The generated client rejects only on transport-class failures
          // by construction; any other rejection is a client defect surfaced
          // as the honest unreachable state either way. The failure IS
          // logged (gate round: the sentinel erased the cause — the same
          // diagnostics discipline the mapping catch carries; the abort
          // class is expected noise and stays silent).
          }).catch((error: unknown): typeof TRANSPORT_FAILURE => {
            if (!controller.signal.aborted) console.error("[session-transcript-read] transport failure:", error);
            return TRANSPORT_FAILURE;
          }),
          deadline,
        ]);
        if (raceResult === TRANSPORT_FAILURE) {
          // Belt-and-braces timeout classification (OCR rounds): the
          // invariant says a TRANSPORT_FAILURE here implies timedOut is
          // false (the deadline's synchronous resolve always wins a race it
          // fires during; no macrotask boundary lets the timer fire between
          // the race and this check) — but a MISCLASSIFIED timeout is a
          // worse failure than a redundant guard. transportStateMessage's
          // own comment names this call site as the arm's home; the non-ok
          // abort guard above makes the same trade.
          return unavailable(timedOut ? TIMED_OUT_MESSAGE : transportStateMessage(outerAborted));
        }
        if (raceResult === TIMEBOX) {
          // The deadline won this race — the ONLY timeout condition here
          // (gate round: the `|| timedOut` disjunct was removed at both
          // sibling sites and here for the same invariant — every race in
          // this read includes the deadline, so a fired deadline always
          // wins the race it fires during, and no macrotask boundary exists
          // between race start and this check for the timer to fire in).
          return unavailable(TIMED_OUT_MESSAGE);
        }
        const { response, errorBody } = raceResult;
        // An outer abort during non-ok error-body consumption reports the
        // honest aborted state. BELT-AND-BRACES (OCR round): the window is
        // unreachable by the same invariant that removed the || timedOut
        // disjuncts — no macrotask boundary exists between the race
        // resolution and this check for the abort listener to fire in (an
        // abort BEFORE the race resolves surfaces through the transport
        // rejection instead). KEPT anyway: an abort MISREPORTED as a
        // 404/503 state is a worse failure than a dead guard — the same
        // trade the TRANSPORT_FAILURE branch makes below.
        if (outerAborted && response.status !== 200) return unavailable(ABORTED_MESSAGE);
        if (response.status === 404) return mapNotFound(errorBody);
        // The envelope's own message wins when present, then the
        // ProblemDetail detail/title per the pinned spec, then the honest
        // fallback — the precedence problemDetailMessage implements
        // (message → detail → title → fallback; gate round: the prose
        // misnamed the order).
        if (response.status === 403) return { status: "forbidden", message: problemDetailMessage(errorBody, FORBIDDEN_FALLBACK_MESSAGE) };
        if (response.status === 401) return { status: "forbidden", message: problemDetailMessage(errorBody, AUTH_REQUIRED_MESSAGE) };
        if (response.status === 400) {
          const detail = problemDetailMessage(errorBody, "");
          return unavailable(detail ? `The session transcript read rejected the request: ${detail}` : "The session transcript read rejected the request.");
        }
        // 503 is ambiguous (source unwired, authorization fail-closed, or
        // response budget): the heuristic flag is the most the wire
        // justifies, and the orchestrator's one bounded smaller-tail retry
        // is the honest maximum (plan D1). The envelope's message wins via
        // the shared precedence (parity with 401/403).
        if (response.status === 503) return unavailable(problemDetailMessage(errorBody, UNAVAILABLE_MESSAGE), true);
        if (!response.ok) return unavailable(genericUnavailableMessage(response.status));
        // The success-body read stays inside the deadline: a 200 whose
        // body stalls resolves as the honest timeout, never an open-ended
        // wait. The GUARD WRAPS THE PROMISE THE RACE HOLDS (gate HIGH: a
        // detached `.catch()` guards a DERIVED promise — the original still
        // rejects the race). A parse error therefore RESOLVES as undefined
        // (the honest non-JSON state below), never throws into the
        // catch-all, never surfaces unhandled. A GENUINE parse failure is
        // LOGGED (gate round: the catch collapsed every rejection to
        // undefined and discarded the cause — the abort/timeout classes
        // are expected noise and stay silent; the diagnostics discipline
        // the other catches carry).
        const guardedJson: Promise<unknown> = response.json().catch((error: unknown) => {
          if (!outerAborted && !timedOut) console.error("[session-transcript-read] body parse failed:", error);
          return undefined;
        });
        const body: unknown = await Promise.race([guardedJson, deadline]);
        // The deadline WINNING this race is the ONLY timeout condition here
        // (gate round: the `|| timedOut` disjunct was unreachable — the
        // same invariant as the token race: every earlier race includes the
        // deadline and returns on its win, and no macrotask boundary exists
        // for the timer to fire in before this race starts).
        if (body === TIMEBOX) {
          // The deadline won this race: timed out, not aborted — an outer
          // abort without the deadline surfaces through the json rejection
          // above.
          return unavailable(TIMED_OUT_MESSAGE);
        }
        if (body === undefined) {
          // The json promise REJECTED (a parse error or an abort-induced
          // rejection) — the honest state per cause, never an unknown-state
          // misreport: an outer abort reports aborted; a DEADLINE-INDUCED
          // abort reports timeout (gate round: the race can settle here
          // first when the abort's rejection microtask beats the deadline
          // promise's resolution — timedOut is already true, so the check
          // is cheap belt-and-braces, not dead); a genuine parse error
          // reports non-JSON.
          if (outerAborted) return unavailable(ABORTED_MESSAGE);
          if (timedOut) return unavailable(TIMED_OUT_MESSAGE);
          return unavailable(NON_JSON_MESSAGE);
        }
        if (outerAborted) {
          // An outer abort landed while the body was resolving (gate
          // round: the json resolved before the rejection could surface)
          // — the honest aborted state, never a half-processed page.
          return unavailable(ABORTED_MESSAGE);
        }
        if (body === null || typeof body !== "object" || Array.isArray(body)) {
          // A 200 body of literal JSON null, a non-object scalar, or a JSON
          // ARRAY (typeof [] === "object" — gate round: arrays passed the
          // guard and misrouted) is valid JSON but not a SessionTranscriptPage
          // — the malformed-page state. NOT dead: mapPage would throw on
          // body.state access, hitting the catch-all — this branch names it.
          return unavailable(MALFORMED_PAGE_MESSAGE);
        }
        return mapPage(body as ApiSessionTranscriptPage);
      } catch (error) {
        // The catch-all is logged (gate round: a future regression inside
        // mapPage/mapEvent would otherwise surface only as a generic
        // unavailable, discarding all diagnostics — the same discipline as
        // the orchestrator's catch). A GENUINE mapping failure is reported
        // as its own honest state (gate round: transportStateMessage here
        // misreported mapping regressions as transport failures); the
        // abort/timeout states keep their precedence when THEY are the
        // cause (a thrown error alongside them is incidental).
        console.error("[session-transcript-read] page mapping failed:", error);
        if (outerAborted) return unavailable(ABORTED_MESSAGE);
        if (timedOut) return unavailable(TIMED_OUT_MESSAGE);
        return unavailable(MAPPING_FAILURE_MESSAGE);
      } finally {
        if (timeoutId !== undefined) clearTimeout(timeoutId);
        if (signal) {
          signal.removeEventListener("abort", onOuterAbort);
          if (onAbortReject) signal.removeEventListener("abort", onAbortReject);
        }
      }
    },
  };
}
