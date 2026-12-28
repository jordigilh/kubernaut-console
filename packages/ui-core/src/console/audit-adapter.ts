// Live adapter for the kubernaut#2749 audit lifecycle read (frozen contract;
// OpenAPI spec api/apifrontend/openapi/apifrontend-v1.yaml is the single
// source of truth on the upstream PR).
//
// GET /api/v1/console/audit/lifecycle?correlation_id=<required>&limit&cursor
// — read-only (AU-9), same-origin through the console reverse proxy, Bearer
// token when the host supplies one (oauth2-proxy mode injects headers
// instead). The adapter maps the typed, redacted, allowlisted response onto
// the AuditListRead seam and fails closed on every ambiguity: a malformed
// body, an unknown state or an endpoint that is not deployed never becomes
// records, and a 404 that is not the contract's state-only JSON is reported
// as unavailable rather than "correlation not found".

import type { AuditEventRecord, AuditListRead } from "./audit-screen";
import { validRouteParameter } from "./routes";
import { createConsoleApiClient, consoleApiGet, type ConsoleGetPath, type ConsoleGetQuery } from "./rest-client/client";
// #429 fold B: the private non-trim-gated `string` helper folds onto the
// #402 canonical nonEmptyString (TRIM-gated: a whitespace-only string is as
// empty as "" — the family decision non-empty-string.ts names; passing
// values still return UNTRIMMED). Every whitespace-only input that the old
// helper recorded now fails closed or degrades honestly (RED-pinned by
// UT-CONSOLE-429-AUD-101). Control objectives: FedRAMP AU-2/AU-3, SI-10,
// ASVS V5.1.
// PROVIDER-COMPATIBILITY NOTE (CodeRabbit #449 review, Minor): this gate is
// DELIBERATELY stricter than the pinned AF schema (which permits a blank
// action/outcome); a served record violating it fails the whole page closed
// by design. The console-side guard is the lane's provider-to-Console
// compatibility check (audit-lifecycle.spec.ts's expectNonblankAuditProjection
// — asserted on the terminal page and BOTH pages of the cursor walk); the
// UPSTREAM ask it receipts: the pinned audit schema and the AF projection
// should adopt the same nonblank constraints so the two sides of the
// boundary agree by contract, not by lane enforcement.
import { nonEmptyString } from "../lib/non-empty-string";

// Generated path literal (DD-API-001): must exist verbatim in the pinned OAS
// contract (oas/apifrontend-v1.yaml).
const AUDIT_LIFECYCLE_PATH = "/api/v1/console/audit/lifecycle" satisfies ConsoleGetPath;

export interface AuditLifecycleAdapter {
  /** Read one bounded page of the lifecycle for an exact correlation ID. */
  read(correlationId: string, options?: { limit?: number; cursor?: string; signal?: AbortSignal }): Promise<AuditLifecyclePageRead>;
}

export interface AuditLifecyclePageRead extends AuditListRead {
  /** True when more pages exist (the contract marks such reads "partial"). */
  hasMore?: boolean;
  /** Opaque continuation cursor; empty/absent on the last page. */
  nextCursor?: string;
  /** Total events matching the correlation query — the drift signal across pages. */
  total?: number;
}

export interface AuditLifecycleAdapterOptions {
  /** Host auth boundary; an empty token omits the Authorization header. */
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

/** Snake_case contract event (allowlisted; no event_data or raw payload). */
interface ApiAuditEvent {
  id?: unknown; version?: unknown; time?: unknown; phase?: unknown;
  category?: unknown; type?: unknown; action?: unknown; outcome?: unknown;
  actor?: { kind?: unknown; name?: unknown };
  acting_user?: unknown; initiator?: unknown; reviewer?: unknown;
  reason?: unknown; policy_ref?: unknown; resource?: unknown;
  severity?: unknown; cluster_id?: unknown; namespace?: unknown;
  legal_hold?: unknown; retention_days?: unknown;
  // #397: the follow-up family's typed payload columns (upstream
  // kubernaut#2899 extension; absent on a pre-extension read).
  question?: unknown; answer?: unknown; context_as_of?: unknown;
  mcp_session_id?: unknown; refusal_reason?: unknown;
  bound_principal?: unknown; requested_rr_id?: unknown;
  // #438 / r5040284803: the exchange-level query↔outcome link (#2899
  // amendment; "" on lifecycle/pre-acceptance/pre-upgrade rows).
  followup_exchange_id?: unknown;
}

interface ApiAuditLifecyclePage {
  state?: unknown; correlation_id?: unknown; case_id?: unknown; message?: unknown;
  completeness?: unknown; truncated?: unknown;
  retention?: { min_retention_days?: unknown; has_legal_hold?: unknown };
  paging?: { total?: unknown; limit?: unknown; offset?: unknown; has_more?: unknown; next_cursor?: unknown };
  events?: unknown;
}

// Frozen-contract state vocabulary (kubernaut#2749, ConsoleStateEnvelope /
// AuditLifecyclePage). 200 pages carry success | empty | partial; the
// envelope-only states arrive with their HTTP status (403 forbidden, 404
// not_found, 503 unavailable). stale is retained for vocabulary compatibility
// only — the contract documents this read never emits it.
// #429 fold C: the null-prototype map (the #428-fixed __proto__
// prototype-chain defect, session-transcript-read.ts reference) — a body
// with state "__proto__" resolved to Object.prototype through the plain
// literal's prototype chain, a truthy non-status that sailed past the
// undefined check (RED-pinned by UT-CONSOLE-429-AUD-102). Vocabulary is
// deliberately NOT folded: the audit family keeps its eight wire keys,
// including `missing` (an actual wire label for this family, unlike the
// transcript family's seven).
const STATE_MAP: Readonly<Record<string, AuditListRead["status"]>> = Object.assign(Object.create(null) as Record<string, AuditListRead["status"]>, {
  success: "ready",
  empty: "empty",
  partial: "partial",
  stale: "stale",
  unavailable: "unavailable",
  forbidden: "forbidden",
  not_found: "missing",
  missing: "missing",
});

const optionalString = (value: unknown): string | undefined => (typeof value === "string" ? value : undefined);

/**
 * #397 (round-2 finding 5): the follow-up payload columns validate-and-
 * THROW on a wrong type — a deliberate delta from the silently-dropping
 * optionalString convention. A wrong-typed `answer` silently dropped would
 * fabricate a false "answer not recorded" degradation in the transcript
 * projection; the whole-page fail-closed (mapPage's catch) is the honest
 * outcome (AC-6 fail-closed, mirroring the required-field discipline).
 */
// Grounded round-10 → OCR escalation round: the #397 follow-up payload
// columns live in ONE frozen list — the fail-closed presence gate and the
// record mapping BOTH read it below, so a column added here is
// automatically both gated and mapped (no second list to drift). The
// ApiAuditEvent interface's optional fields are its wire-side mirror and
// are type-checked at build (a wire key missing there is a tsc error at
// the api[wireKey] reads). The every-column-gated probe lives in
// audit-adapter.test.ts.
// wire key → record field (the names differ on three columns). The
// single frozen list: the presence gate above and the mapping below both
// read it.
export const FOLLOWUP_PAYLOAD_COLUMNS = [
  ["question", "question"],
  ["answer", "answer"],
  ["context_as_of", "contextAsOf"],
  ["mcp_session_id", "mcpSessionId"],
  ["refusal_reason", "refusalReason"],
  ["bound_principal", "boundPrincipal"],
  ["requested_rr_id", "requestedRrId"],
  ["followup_exchange_id", "followupExchangeId"],
] as const;

function followupString(value: unknown): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "string") throw new Error("malformed followup payload");
  // OCR round-3 (medium 20/low 8): an EMPTY STRING is preserved on
  // followup-typed rows — an upstream bug writing "" answers is a record
  // anomaly the projection flags (answerEmptyOnRecord), never silently
  // dropped to "absent" (which would masquerade as version skew).
  // The empty-string ruling (docs/tests/415/IMPLEMENTATION_PLAN.md §1):
  // the projection consumes "" by name per arm — pairing treats it as
  // not-text; null/undefined stay honestly absent.
  return value;
}

/**
 * True for an event reference that composes into the /audit/events/:eventId
 * route segment. The lifecycle read carries no other event-id grammar (the
 * audit-event resolution is exact string matching), so the identity gate for
 * route composition is the formatter's own: the values formatConsoleRoute
 * throws on — "", "." and ".." — are exactly the values a route cannot
 * honestly address (the #112/#331 dot-segment crash family; #334).
 *
 * Explicit contract: mapEvent throws on a failing id and mapPage maps that
 * to the WHOLE-PAGE unavailable ("malformed event") — a row drop, never an
 * option — so one unaddressable event withholds the entire page's records
 * (AC-6 fail-closed), exactly the whole-read row validation the same
 * codebase decided for executions-read's wireRow. The paged event
 * resolution in audit-live consumes the same read and therefore propagates
 * that honest unavailable state; it can never silently skip the malformed
 * event and later report a "missing" that was really a malformed read.
 * Screens additionally gate the "Open event" link on this predicate so a
 * host-composed read cannot crash the render either.
 */
export function validAuditEventReference(id: string): boolean {
  // The route-composition identity gate, generalized as validRouteParameter
  // (#337) so every adapter row gate shares the formatter's exact throw set.
  return validRouteParameter(id);
}

function unavailable(message: string): AuditLifecyclePageRead {
  return { status: "unavailable", message };
}

/** Map one contract event onto the sanitized record; throws on a malformed event. */
function mapEvent(api: ApiAuditEvent, correlationId: string, caseId: string): AuditEventRecord {
  const id = nonEmptyString(api.id);
  const time = nonEmptyString(api.time);
  const action = nonEmptyString(api.action);
  const outcome = nonEmptyString(api.outcome);
  if (!id || !validAuditEventReference(id) || !time || !action || !outcome) throw new Error("malformed event");
  // #397 (post-implementation review, store findings 2+8): the follow-up
  // payload columns validate-and-throw ONLY on followup-typed rows —
  // unrelated events keep the silently-dropping optionalString contract.
  // The inverse also fails closed: a row carrying followup payload columns
  // WITHOUT a followup type (a redaction layer dropping the discriminator)
  // is malformed — it would silently vanish the transcript's exchanges.
  const typeText = typeof api.type === "string" ? api.type : undefined;
  // Grounded round-11 (O5): a NON-EMPTY suffix is required — the bare
  // "apifrontend.followup." (trailing dot, empty subtype) is malformed,
  // not a family member; a payload-carrying row under it fails the page
  // closed. Sibling gate: followup-transcript.ts isFollowupEvent.
  const isFollowupTyped = typeText !== undefined
    && typeText.startsWith("apifrontend.followup.")
    && typeText.length > "apifrontend.followup.".length;
  // OCR round-3 (low 8): "" IS payload — a redaction layer that BLANKS a
  // column must not bypass the fail-closed gate; only null/undefined are
  // absent.
  // Grounded round-10 → OCR escalation round: the gate reads the SAME
  // frozen COLUMNS list as the mapping below — a column added to the list
  // is gated and mapped together; the only remaining mirror is the
  // ApiAuditEvent interface, which tsc enforces at the api[wireKey] reads.
  const followupPayloadPresent = FOLLOWUP_PAYLOAD_COLUMNS
    .some(([wireKey]) => {
      const value = api[wireKey];
      if (value === undefined || value === null) return false;
      // CodeRabbit r6490775600 (architecture): the exchange id's
      // DOCUMENTED "" is the no-link encoding, not payload — the field is
      // shared-schema optional, so a non-followup row carrying "" is
      // schema-conformant and must not fail the page (ordinary audit
      // evidence must not depend on how the provider encodes an absent
      // link). A NONEMPTY link on an unrelated type keeps the
      // discriminator-dropped fail-closed shape; wrong types still throw
      // below. The CONTENT columns keep the round-3 ""-is-payload rule —
      // their blanking is a redaction anomaly, not a documented encoding.
      if (wireKey === "followup_exchange_id" && value === "") return false;
      return true;
    });
  if (followupPayloadPresent && !isFollowupTyped) throw new Error("malformed followup payload");


  // Frozen contract: actor.kind "human" ⟺ actor_type=user and actor.name IS
  // the acting user identity. acting_user is payload lineage (acting_user/
  // created_by/delegated_user) and is additionally set for service actors
  // acting on a human's behalf — it is rendered as its own attribution field
  // (AU-3), never merged into the actor identity.
  const actorKind = api.actor?.kind === "human" ? "human" : api.actor?.kind === "service" ? "service" : undefined;
  const actorName = nonEmptyString(api.actor?.name);
  if (!actorKind || !actorName) throw new Error("malformed actor");
  return {
    id,
    caseId,
    correlationId,
    version: nonEmptyString(api.version) ?? "Unknown",
    time,
    phase: optionalString(api.phase),
    category: nonEmptyString(api.category) ?? "Unknown",
    type: optionalString(api.type),
    action,
    outcome,
    actor: { kind: actorKind, name: actorName },
    actingUser: nonEmptyString(api.acting_user),
    initiator: optionalString(api.initiator),
    reviewer: optionalString(api.reviewer),
    reason: optionalString(api.reason),
    policy: optionalString(api.policy_ref),
    resource: optionalString(api.resource),
    severity: optionalString(api.severity),
    clusterId: optionalString(api.cluster_id),
    namespace: optionalString(api.namespace),
    legalHold: typeof api.legal_hold === "boolean" ? api.legal_hold : undefined,
    retentionDays: typeof api.retention_days === "number" ? api.retention_days : undefined,
    // #397 follow-up payload columns: scoped validate-and-throw (see above).
    // Grounded round-10/11 (O6): always followupString — the gate above
    // throws for ANY present value on a non-followup row, so the optional
    // arm was unreachable; the mapping names the function directly.
    // CodeRabbit r6490775600: the exchange id's DOCUMENTED "" is the
    // no-link encoding — absent on the record (never an anomaly), so a
    // shared-schema row carrying "" gains no phantom exchange-id field.
    ...Object.fromEntries(FOLLOWUP_PAYLOAD_COLUMNS.map(([wireKey, recordKey]) => {
      const value = followupString(api[wireKey]);
      return [recordKey, wireKey === "followup_exchange_id" && value === "" ? undefined : value];
    })) as Pick<AuditEventRecord, typeof FOLLOWUP_PAYLOAD_COLUMNS[number][1]>,
  };
}

function mapPage(body: ApiAuditLifecyclePage): AuditLifecyclePageRead {
  const state = nonEmptyString(body.state);
  const status = state !== undefined ? STATE_MAP[state] : undefined;
  if (status === undefined) return unavailable("The audit lifecycle read returned an unknown state.");
  // State-only outcomes (contract): no records or provenance accompany them,
  // and they must keep their honest label rather than fail shape validation.
  if (status === "forbidden" || status === "unavailable" || status === "missing") {
    return {
      status,
      message: nonEmptyString(body.message)
        ?? (status === "forbidden" ? "The wired capability source does not include audit read access."
          : status === "missing" ? "No lifecycle resolves for this correlation ID in scope."
            : "The audit lifecycle read is unavailable."),
    };
  }
  const correlationId = nonEmptyString(body.correlation_id);
  const caseId = nonEmptyString(body.case_id);
  if (!Array.isArray(body.events) || !correlationId || !caseId) return unavailable("The audit lifecycle read returned a malformed page.");
  let events: AuditEventRecord[];
  try {
    events = body.events.map((event) => mapEvent(event as ApiAuditEvent, correlationId, caseId));
  } catch {
    return unavailable("The audit lifecycle read returned a malformed event.");
  }
  const completeness = nonEmptyString(body.completeness) ?? "Unknown";
  const truncated = body.truncated === true;
  const retention = body.retention;
  const retentionText = retention && typeof retention.min_retention_days === "number"
    ? `Minimum ${retention.min_retention_days} days${retention.has_legal_hold === true ? ", legal hold" : ""}`
    : retention?.has_legal_hold === true
      ? "Legal hold"
      : "Unknown";
  const paging = body.paging;
  const pagingText = paging && typeof paging.total === "number"
    ? `${paging.total} event${paging.total === 1 ? "" : "s"} on record${paging.has_more === true ? ", more pages available" : ""}`
    : "Unknown";
  return {
    status,
    correlationId,
    lifecycle: { correlationId, caseId, events },
    completeness: truncated ? `${completeness} (truncated)` : completeness,
    retention: retentionText,
    paging: pagingText,
    hasMore: paging?.has_more === true,
    nextCursor: nonEmptyString(paging?.next_cursor),
    total: typeof paging?.total === "number" ? paging.total : undefined,
  };
}

/** Distinguish the contract's state-only 404 envelope from an undeployed endpoint. */
function mapNotFound(body: unknown): AuditLifecyclePageRead {
  // Frozen contract: the shared ConsoleStateEnvelope carries state
  // "not_found" — any other 404 body means the endpoint is not this read.
  if (nonEmptyString((body as ApiAuditLifecyclePage | undefined)?.state) === "not_found") {
    return { status: "missing", message: "No lifecycle resolves for this correlation ID in scope." };
  }
  return unavailable("The audit lifecycle read is not available in this deployment.");
}

/** Default bound for one audit lifecycle read (mirror of the other adapters). */
const DEFAULT_AUDIT_TIMEOUT_MS = 10_000;

export function createAuditLifecycleAdapter({ getToken, fetchImpl = globalThis.fetch.bind(globalThis), baseUrl = "", timeoutMs }: AuditLifecycleAdapterOptions = {}): AuditLifecycleAdapter {
  const client = createConsoleApiClient({ fetchImpl, baseUrl });
  const budget = Math.max(1, timeoutMs ?? DEFAULT_AUDIT_TIMEOUT_MS);
  return {
    async read(correlationId, options = {}) {
      // Generated, schema-typed query surface (SI-10): present keys keep the
      // contract's canonical correlation_id, limit, cursor ordering; the
      // client omits nothing and never sends an empty value.
      const limit = options?.limit !== undefined && Number.isInteger(options.limit) && options.limit >= 1 && options.limit <= 200 ? options.limit : 50;
      const query: ConsoleGetQuery<typeof AUDIT_LIFECYCLE_PATH> = { correlation_id: correlationId, limit };
      if (options?.cursor) query.cursor = options.cursor;
      // One deadline across token acquisition, the whole generated-client
      // call (transport plus the client's non-ok body consumption) AND the
      // success-body read: a stalled token provider, a stalled error body or
      // a stalled 200 body all resolve as the honest timeout — the total
      // budget the timeoutMs option promises. The caller's abort signal is
      // forwarded to the transport.
      const controller = new AbortController();
      const signal = options?.signal;
      const onOuterAbort = () => controller.abort();
      if (signal) {
        if (signal.aborted) {
          return unavailable("The audit lifecycle read was aborted before it started.");
        }
        signal.addEventListener("abort", onOuterAbort, { once: true });
      }
      let timeoutId: ReturnType<typeof setTimeout> | undefined;
      let timedOut = false;
      // Unique deadline sentinel: a token is an arbitrary string, so the
      // race must never confuse a literal token value with deadline
      // completion (a getToken() that resolves to the string "timeout" is a
      // Bearer token, not the deadline firing).
      const TIMEBOX = Symbol("audit-lifecycle-deadline");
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
            // the deadline wins can never surface as unhandled (#424 race
            // hygiene; the same guard the read and body races carry).
            const tokenPromise = Promise.resolve(getToken());
            tokenPromise.catch(() => undefined);
            const acquired = await Promise.race([tokenPromise, deadline]);
            if (acquired === TIMEBOX || timedOut) {
              return unavailable("The audit lifecycle read timed out.");
            }
            token = acquired;
          } catch {
            if (timedOut) return unavailable("The audit lifecycle read timed out.");
            return { status: "forbidden", message: "Authentication is required for the audit lifecycle read." };
          }
        }
        if (token) headers.Authorization = `Bearer ${token}`;
        // The losing promise gets a noop catch (#424 race hygiene).
        const readPromise = consoleApiGet(client, AUDIT_LIFECYCLE_PATH, {
          params: { query },
          headers,
          credentials: "same-origin",
          signal: controller.signal,
        });
        readPromise.catch(() => undefined);
        const read = await Promise.race([readPromise, deadline]);
        if (read === TIMEBOX || timedOut) {
          return unavailable("The audit lifecycle read timed out.");
        }
        const { response, errorBody } = read;
        if (response.status === 404) return mapNotFound(errorBody);
        if (response.status === 403) return { status: "forbidden", message: "The wired capability source does not include audit read access." };
        if (response.status === 401) return { status: "forbidden", message: "Authentication is required for the audit lifecycle read." };
        if (response.status === 400) {
          const problem = errorBody as { detail?: unknown; title?: unknown } | undefined;
          const detail = nonEmptyString(problem?.detail) ?? nonEmptyString(problem?.title);
          return unavailable(detail ? `The audit lifecycle read rejected the request: ${detail}` : "The audit lifecycle read rejected the request.");
        }
        if (response.status === 503 || !response.ok) return unavailable(`The audit lifecycle read is unavailable (HTTP ${response.status}).`);
        let body: unknown;
        try {
          // The success-body read stays inside the deadline: a 200 whose
          // body stalls resolves as the honest timeout, never an open-ended
          // wait; a body that arrives but is not JSON keeps the honest
          // non-JSON state. The losing promise gets a noop catch (#424 race
          // hygiene).
          const jsonPromise = response.json();
          jsonPromise.catch(() => undefined);
          body = await Promise.race([jsonPromise, deadline]);
        } catch {
          if (timedOut) return unavailable("The audit lifecycle read timed out.");
          return unavailable("The audit lifecycle read returned a non-JSON response.");
        }
        // The deadline resolves the TIMEBOX symbol. The former
        // `=== "timeout"` string check was DEAD as a deadline check
        // (correctness rode on the timedOut flag) but LIVE as a body-value
        // check: a 200 JSON body that IS the string "timeout" previously
        // matched it and reported "timed out"; with the symbol comparison
        // that body flows to mapPage and reports "unknown state" — same
        // unavailable status, honest message (receipted in plan §5; pinned
        // by the UT-CONSOLE-424-001 string-body cell).
        if (body === TIMEBOX || timedOut) {
          return unavailable("The audit lifecycle read timed out.");
        }
        return mapPage(body as ApiAuditLifecyclePage);
      } catch {
        return unavailable("The audit lifecycle read could not be reached.");
      } finally {
        if (timeoutId !== undefined) clearTimeout(timeoutId);
        if (signal) signal.removeEventListener("abort", onOuterAbort);
      }
    },
  };
}
