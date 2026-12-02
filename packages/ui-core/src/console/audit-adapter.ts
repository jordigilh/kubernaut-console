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

export interface AuditLifecycleAdapter {
  /** Read one bounded page of the lifecycle for an exact correlation ID. */
  read(correlationId: string, options?: { limit?: number; cursor?: string; signal?: AbortSignal }): Promise<AuditLifecyclePageRead>;
}

export interface AuditLifecyclePageRead extends AuditListRead {
  /** True when more pages exist (the contract marks such reads "partial"). */
  hasMore?: boolean;
  /** Opaque continuation cursor; empty/absent on the last page. */
  nextCursor?: string;
}

export interface AuditLifecycleAdapterOptions {
  /** Host auth boundary; an empty token omits the Authorization header. */
  getToken?: () => Promise<string> | string;
  fetchImpl?: typeof fetch;
  /** Default "" — same-origin reverse proxy path. */
  baseUrl?: string;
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
}

interface ApiAuditLifecyclePage {
  state?: unknown; correlation_id?: unknown; case_id?: unknown; message?: unknown;
  completeness?: unknown; truncated?: unknown;
  retention?: { min_retention_days?: unknown; has_legal_hold?: unknown };
  paging?: { total?: unknown; limit?: unknown; offset?: unknown; has_more?: unknown; next_cursor?: unknown };
  events?: unknown;
}

const STATE_MAP: Record<string, AuditListRead["status"]> = {
  ready: "ready",
  "successful-empty": "empty",
  partial: "partial",
  stale: "stale",
  unavailable: "unavailable",
  forbidden: "forbidden",
  missing: "missing",
};

const string = (value: unknown): string | undefined => (typeof value === "string" && value.length > 0 ? value : undefined);
const optionalString = (value: unknown): string | undefined => (typeof value === "string" ? value : undefined);

function unavailable(message: string): AuditLifecyclePageRead {
  return { status: "unavailable", message };
}

/** Map one contract event onto the sanitized record; throws on a malformed event. */
function mapEvent(api: ApiAuditEvent, correlationId: string, caseId: string): AuditEventRecord {
  const id = string(api.id);
  const time = string(api.time);
  const action = string(api.action);
  const outcome = string(api.outcome);
  if (!id || !time || !action || !outcome) throw new Error("malformed event");
  // acting_user (typed payload attribution, AU-3) takes precedence; the
  // console renders it as the actor.
  const actingUser = string(api.acting_user);
  const actorKind = actingUser ? "human" : api.actor?.kind === "human" ? "human" : "service";
  const actorName = actingUser ?? string(api.actor?.name);
  if (!actorName) throw new Error("malformed actor");
  return {
    id,
    caseId,
    correlationId,
    version: string(api.version) ?? "Unknown",
    time,
    phase: optionalString(api.phase),
    category: string(api.category) ?? "Unknown",
    type: optionalString(api.type),
    action,
    outcome,
    actor: { kind: actorKind, name: actorName },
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
  };
}

function mapPage(body: ApiAuditLifecyclePage): AuditLifecyclePageRead {
  const state = string(body.state);
  const status = state !== undefined ? STATE_MAP[state] : undefined;
  if (status === undefined) return unavailable("The audit lifecycle read returned an unknown state.");
  // State-only outcomes (contract): no records or provenance accompany them,
  // and they must keep their honest label rather than fail shape validation.
  if (status === "forbidden" || status === "unavailable" || status === "missing") {
    return {
      status,
      message: string(body.message)
        ?? (status === "forbidden" ? "The wired capability source does not include audit read access."
          : status === "missing" ? "No lifecycle resolves for this correlation ID in scope."
            : "The audit lifecycle read is unavailable."),
    };
  }
  const correlationId = string(body.correlation_id);
  const caseId = string(body.case_id);
  if (!Array.isArray(body.events) || !correlationId || !caseId) return unavailable("The audit lifecycle read returned a malformed page.");
  let events: AuditEventRecord[];
  try {
    events = body.events.map((event) => mapEvent(event as ApiAuditEvent, correlationId, caseId));
  } catch {
    return unavailable("The audit lifecycle read returned a malformed event.");
  }
  const completeness = string(body.completeness) ?? "Unknown";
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
    nextCursor: string(paging?.next_cursor),
  };
}

/** Distinguish the contract's state-only 404 from an undeployed endpoint. */
async function mapNotFound(response: Response): Promise<AuditLifecyclePageRead> {
  try {
    const body = (await response.json()) as ApiAuditLifecyclePage;
    if (string(body.state) === "missing") return { status: "missing", message: "No lifecycle resolves for this correlation ID in scope." };
  } catch {
    /* not JSON — fall through */
  }
  return unavailable("The audit lifecycle read is not available in this deployment.");
}

export function createAuditLifecycleAdapter({ getToken, fetchImpl = globalThis.fetch.bind(globalThis), baseUrl = "" }: AuditLifecycleAdapterOptions = {}): AuditLifecycleAdapter {
  return {
    async read(correlationId, options = {}) {
      const query = new URLSearchParams({ correlation_id: correlationId });
      const limit = options?.limit !== undefined && Number.isInteger(options.limit) && options.limit >= 1 && options.limit <= 200 ? options.limit : 50;
      query.set("limit", String(limit));
      if (options?.cursor) query.set("cursor", options.cursor);
      const headers: Record<string, string> = { Accept: "application/json" };
      // Token acquisition sits inside the fail-closed boundary: a rejecting
      // provider never escapes read() as an unhandled rejection.
      let token = "";
      if (getToken) {
        try {
          token = await getToken();
        } catch {
          return { status: "forbidden", message: "Authentication is required for the audit lifecycle read." };
        }
      }
      if (token) headers.Authorization = `Bearer ${token}`;
      let response: Response;
      try {
        response = await fetchImpl(`${baseUrl}/api/v1/console/audit/lifecycle?${query.toString()}`, { headers, credentials: "same-origin", signal: options?.signal });
      } catch {
        return unavailable("The audit lifecycle read could not be reached.");
      }
      if (response.status === 404) return mapNotFound(response);
      if (response.status === 403) return { status: "forbidden", message: "The wired capability source does not include audit read access." };
      if (response.status === 401) return { status: "forbidden", message: "Authentication is required for the audit lifecycle read." };
      if (response.status === 400) {
        let detail: string | undefined;
        try {
          const problem = (await response.json()) as { detail?: unknown; title?: unknown };
          detail = string(problem.detail) ?? string(problem.title);
        } catch {
          /* not JSON */
        }
        return unavailable(detail ? `The audit lifecycle read rejected the request: ${detail}` : "The audit lifecycle read rejected the request.");
      }
      if (response.status === 503 || !response.ok) return unavailable(`The audit lifecycle read is unavailable (HTTP ${response.status}).`);
      let body: unknown;
      try {
        body = await response.json();
      } catch {
        return unavailable("The audit lifecycle read returned a non-JSON response.");
      }
      return mapPage(body as ApiAuditLifecyclePage);
    },
  };
}
