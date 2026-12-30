// #113 / kubernaut#2751: console-side read adapter for the workflow catalog
// REST contract (merged upstream as kubernaut#2752):
//   GET /api/v1/console/workflows            -> { state, observedAt, completeness, nextCursor?, items[] }
//   GET /api/v1/console/workflows/{id}       -> { state, observedAt, workflow{} }
//
// Wire field names live only here, so an upstream contract delta is a
// one-file remap. The adapter fails closed: any response that does not match
// the expected shape maps to an honest unavailable state, never to partial
// or synthesized records. No scores are computed; the action type is a
// supplied record, not a derived verdict. The createWorkflowsRead factory
// adds the host auth seam (Bearer token or oauth2-proxy header omission)
// and one deadline across token acquisition and the read.

import { createConsoleApiClient, consoleApiGet, type ConsoleGetPath } from "./rest-client/client";
import { validRouteParameter } from "./routes";

export interface WorkflowActionType {
  name: string;
  description?: string;
}

/** Canonical publication/lifecycle labels from the RemediationWorkflow CRD (a label, not health). */
export const WORKFLOW_STATUS_VALUES = ["Active", "Invalid", "Pending", "Deprecated", "Archived", "Disabled", "Superseded"] as const;
export type WorkflowStatus = (typeof WORKFLOW_STATUS_VALUES)[number];

/** One workflow version record, exactly as the contract supplies it (stored-only; absent = omitted). */
export interface WorkflowRecord {
  /** status.workflowId — deterministic content-hash UUID. */
  id: string;
  /** spec.version — exact semver. */
  version: string;
  name: string;
  description?: string;
  applicability?: string;
  /** Stored inverse of applicability, when the CR supplies it. */
  whenNotToUse?: string;
  preconditions?: string;
  /** spec.actionType — exactly one per workflow. */
  actionType?: WorkflowActionType;
  status?: WorkflowStatus;
  /** metadata.creationTimestamp — immutable per id (content change = new id); displayed verbatim. */
  createdAt?: string;
  /** status.registeredAt — registration provenance. */
  registeredAt?: string;
}

export interface WorkflowReadProvenance {
  source: string;
  observedAt?: string;
  completeness?: string;
}

export type WorkflowListResult =
  | { status: "ready" | "partial" | "empty"; provenance: WorkflowReadProvenance; records: readonly WorkflowRecord[] }
  | { status: "forbidden" | "missing" | "unavailable"; message?: string };

export type WorkflowDetailResult =
  | { status: "ready"; provenance: WorkflowReadProvenance; record: WorkflowRecord }
  | { status: "forbidden" | "missing" | "unavailable"; message?: string };

/** Read-only catalog access; the page never mutates anything. */
export interface WorkflowsReadAdapter {
  list(): Promise<WorkflowListResult>;
  /**
   * Resolve one workflow by its exact content-hash id. The id is 1:1 with the
   * version under the content-hash identity model (maintainer decision,
   * 2026-12-02: clean deployments, no back-compat surface), so the version is
   * read from the record, not supplied by the caller. Unknown id = missing,
   * never latest/first-record.
   */
  get(workflowId: string): Promise<WorkflowDetailResult>;
}

interface ListEnvelope {
  state?: unknown;
  observedAt?: unknown;
  completeness?: unknown;
  nextCursor?: unknown;
  items?: unknown;
}
interface DetailEnvelope {
  state?: unknown;
  observedAt?: unknown;
  completeness?: unknown;
  workflow?: unknown;
}

const PROVENANCE_SOURCE = "Kubernaut workflow catalog read";
const CONTRACT_MISMATCH = "The workflow catalog response did not match the expected contract.";

function isRecord(value: unknown): value is WorkflowRecord {
  if (typeof value !== "object" || value === null) return false;
  const record = value as Record<string, unknown>;
  // #337 identity gate: an id that cannot compose a workflows.detail route
  // segment ("." / ".." — the values formatConsoleRoute throws on) fails the
  // row closed; sanitizeRecord's null maps to the whole-read unavailable
  // state (list and detail), never a silent row drop. Exact-match on the raw
  // id, mirroring executions-read's wireRow and the audit event gate.
  return typeof record.id === "string" && validRouteParameter(record.id)
    && typeof record.version === "string" && record.version !== ""
    && typeof record.name === "string" && record.name !== "";
}

function sanitizeActionType(value: unknown): WorkflowActionType | null | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "object") return null;
  const actionType = value as Record<string, unknown>;
  if (typeof actionType.name !== "string" || actionType.name === "") return null;
  if (actionType.description !== undefined && typeof actionType.description !== "string") return null;
  return { name: actionType.name, ...(actionType.description !== undefined ? { description: actionType.description as string } : {}) };
}

/** Whitelist projection: only known contract fields survive; anything malformed fails the whole response. */
function sanitizeRecord(value: unknown): WorkflowRecord | null {
  if (!isRecord(value)) return null;
  const raw = value as unknown as Record<string, unknown>;
  // Required fields come from the narrowed record; optional fields project
  // through the whitelist below.
  const record: WorkflowRecord = { id: value.id, version: value.version, name: value.name };
  for (const field of ["description", "applicability", "whenNotToUse", "preconditions", "createdAt", "registeredAt"] as const) {
    if (raw[field] === undefined || raw[field] === null) continue;
    if (typeof raw[field] !== "string") return null;
    record[field] = raw[field];
  }
  if (raw.status !== undefined && raw.status !== null) {
    if (typeof raw.status !== "string" || !(WORKFLOW_STATUS_VALUES as readonly string[]).includes(raw.status)) return null;
    record.status = raw.status as WorkflowStatus;
  }
  const actionType = sanitizeActionType(raw.actionType);
  if (actionType === null) return null;
  if (actionType !== undefined) record.actionType = actionType;
  return record;
}

function provenance(envelope: ListEnvelope | DetailEnvelope): WorkflowReadProvenance {
  const source = PROVENANCE_SOURCE;
  const observedAt = typeof envelope.observedAt === "string" ? envelope.observedAt : undefined;
  const completeness = typeof envelope.completeness === "string" ? envelope.completeness : undefined;
  return { source, ...(observedAt !== undefined ? { observedAt } : {}), ...(completeness !== undefined ? { completeness } : {}) };
}

/** Map an HTTP failure to the honest read state; the console never retries or broadens automatically. */
function errorResult(status: number, kind: "list" | "detail"): WorkflowListResult & WorkflowDetailResult {
  if (status === 401 || status === 403) return { status: "forbidden", message: `The workflow catalog read was denied (HTTP ${status}).` };
  // A malformed detail reference (bad/absent version) is an invalid reference:
  // missing. A 400 on the list route is a bad request against the read itself
  // (kubernaut#2752 rejects invalid paging params with RFC 7807), which is an
  // unavailable read, not a missing record.
  if (status === 404 || (status === 400 && kind === "detail")) return { status: "missing", message: status === 400 ? "The requested workflow reference is not valid." : "No workflow version matches the requested reference." };
  if (status === 429) return { status: "unavailable", message: "The workflow catalog read is rate limited; try again later." };
  return { status: "unavailable", message: `The workflow catalog read is not available (HTTP ${status || "network failure"}).` };
}

interface HttpWorkflowsReadAdapterOptions {
  fetchImpl?: typeof fetch;
  /**
   * Origin (or reverse-proxy path) prefix for the generated workflow-catalog
   * routes. Option semantics CHANGED with the generated-client migration
   * (console#313): the value is now a PREFIX, optionally ending in the
   * canonical route path itself — "" (default) and "/proxy" route the
   * canonical paths; "/api/v1/console/workflows" (the historical default
   * form) and "/proxy/api/v1/console/workflows" are also accepted and their
   * canonical suffix is recognized. A base with any OTHER suffix is treated
   * as an origin prefix followed by the canonical routes; the old verbatim
   * "baseUrl IS the list URL" semantics no longer exist, so a host that
   * served the catalog at a custom non-canonical path must now front it
   * with a proxy that maps the canonical routes.
   */
  baseUrl?: string;
  /** Extra headers merged with the fixed Accept/credentials pair (host auth-seam injection point); the fixed headers always win. */
  headers?: Record<string, string>;
  /** Per-read deadline (default 10s); a read aborted past it fails closed as an honest timeout, not a network failure. Previously undefined meant unbounded — since the generated-client migration every read is bounded (the client consumes non-ok bodies before status mapping). */
  timeoutMs?: number;
}

const WORKFLOWS_TIMEOUT_MESSAGE = "The workflow catalog read timed out.";
const WORKFLOWS_TIMEOUT_ERROR = new Error(WORKFLOWS_TIMEOUT_MESSAGE);

/**
 * One GET with a per-read deadline. The timedOut flag distinguishes a
 * deadline abort (honest timeout message) from any other throw (network
 * failure), mirroring the #112 clusters read discipline. The send closure is
 * the generated-client transport (DD-API-001): it owns the URL (a generated
 * path literal from the pinned OAS) and returns the raw Response without
 * consuming the body.
 */
async function fetchJson(
  send: (options: { headers: Record<string, string>; credentials: RequestCredentials; signal: AbortSignal }) => Promise<Response>,
  headers: Record<string, string> | undefined,
  timeoutMs: number | undefined,
): Promise<{ ok: true; body: unknown } | { ok: false; status: number; timedOut?: boolean; invalidBody?: boolean }> {
  const controller = new AbortController();
  const budget = timeoutMs === undefined ? undefined : Math.max(1, timeoutMs);
  let timeoutId: ReturnType<typeof setTimeout> | undefined;
  let timedOut = false;
  const deadline = budget === undefined ? undefined : new Promise<never>((_, reject) => {
    timeoutId = setTimeout(() => {
      timedOut = true;
      controller.abort();
      reject(WORKFLOWS_TIMEOUT_ERROR);
    }, budget);
  });
  try {
    let response: Response;
    try {
      // The fixed contract headers win over any injected header: the auth
      // seam can add Authorization but never replace Accept/credentials.
      const options = {
        headers: { ...headers, Accept: "application/json" },
        credentials: "same-origin" as RequestCredentials,
        signal: controller.signal,
      };
      // The losing promise gets a noop catch so a late rejection after the
      // deadline wins can never surface as unhandled (#424 sibling sweep —
      // the canonical form is family-wide, not site-scoped). In the
      // no-deadline branch the same promise is awaited directly (handled).
      const sendPromise = send(options);
      sendPromise.catch(() => undefined);
      response = await (deadline ? Promise.race([sendPromise, deadline]) : sendPromise);
    } catch {
      return { ok: false, status: 0, timedOut };
    }
    if (!response.ok) return { ok: false, status: response.status };
    try {
      // The losing promise gets a noop catch (#424 sibling sweep).
      const jsonPromise = response.json();
      jsonPromise.catch(() => undefined);
      const body = await (deadline ? Promise.race([jsonPromise, deadline]) : jsonPromise);
      return { ok: true, body };
    } catch {
      if (timedOut) return { ok: false, status: response.status, timedOut };
      // A 200 body that is not valid JSON is an invalid response, not a
      // "HTTP 200" failure of the read itself.
      return { ok: false, status: response.status, invalidBody: true };
    }
  } finally {
    if (timeoutId !== undefined) clearTimeout(timeoutId);
  }
}

/** Canonical generated route literals (DD-API-001, pinned OAS contract). */
const WORKFLOWS_LIST_PATH = "/api/v1/console/workflows" satisfies ConsoleGetPath;
const WORKFLOWS_DETAIL_PATH = "/api/v1/console/workflows/{workflowId}" satisfies ConsoleGetPath;
/** The canonical base is the list route literal itself. */
const WORKFLOWS_CANONICAL_BASE: string = WORKFLOWS_LIST_PATH;

/**
 * Resolve the origin prefix for the generated client from the adapter's
 * baseUrl option. The historical option carried the full list URL (the
 * canonical path, or a proxy-prefixed variant of it); the generated client
 * needs the origin part, since the route lives in the generated path
 * literal. A baseUrl exactly equal to (or ending with) the canonical path
 * contributes its prefix; a non-canonical base is treated as an origin
 * prefix followed by the canonical route (the only form that can route
 * detail reads at all — the old verbatim semantics could not express a
 * detail URL for such bases).
 */
function workflowsOriginPrefix(baseUrl: string): string {
  // Normalize trailing slashes BEFORE the canonical-suffix checks: a
  // "/proxy/api/v1/console/workflows/" must lose its suffix, not half-apply
  // the normalization.
  const base = baseUrl.replace(/\/+$/, "");
  if (base === WORKFLOWS_CANONICAL_BASE || base.endsWith(WORKFLOWS_CANONICAL_BASE)) {
    return base.slice(0, base.length - WORKFLOWS_CANONICAL_BASE.length);
  }
  return base;
}

/**
 * The raw same-origin HTTP adapter for the #2751 contract. Host-facing
 * escape hatch (#252): a host that wants the HTTP read without
 * createWorkflowsRead's token-acquisition deadline wraps this itself; the
 * WorkflowsPage never defaults to it (absent read ⇒ not-live-ready).
 */
export function createHttpWorkflowsReadAdapter(options?: HttpWorkflowsReadAdapterOptions): WorkflowsReadAdapter {
  const fetchImpl = options?.fetchImpl ?? ((input, init) => fetch(input, init));
  const baseUrl = options?.baseUrl ?? "/api/v1/console/workflows";
  const headers = options?.headers;
  // Finite by default since the generated-client migration: the client
  // consumes non-ok response bodies before the adapter sees the status, so
  // a "no deadline" call would wait open-endedly on a stalled body. The
  // factory wrapper passes its own remaining budget, which wins when set.
  const timeoutMs = options?.timeoutMs ?? DEFAULT_WORKFLOWS_TIMEOUT_MS;
  // Generated client (DD-API-001) over the pinned spec: list and detail are
  // generated literals (the detail id is encoded by the client's path
  // serializer). The client never consumes a 200 body — fetchJson keeps its
  // own raced, invalid-body-sensitive read.
  const client = createConsoleApiClient({ fetchImpl, baseUrl: workflowsOriginPrefix(baseUrl) });
  /** A deadline abort is an honest timeout; a non-JSON 200 is an invalid response; anything else keeps the typed error mapping. */
  const failed = (result: { ok: false; status: number; timedOut?: boolean; invalidBody?: boolean }, kind: "list" | "detail") => {
    if (result.timedOut) return { status: "unavailable" as const, message: WORKFLOWS_TIMEOUT_MESSAGE };
    if (result.invalidBody) return { status: "unavailable" as const, message: "The workflow catalog read returned an invalid response." };
    return errorResult(result.status, kind);
  };
  return {
    async list() {
      const result = await fetchJson(
        (options2) => consoleApiGet(client, WORKFLOWS_LIST_PATH, options2).then((read) => read.response),
        headers,
        timeoutMs,
      );
      if (!result.ok) return failed(result, "list");
      const envelope = result.body as ListEnvelope;
      if (typeof envelope !== "object" || envelope === null || !Array.isArray(envelope.items)) {
        return { status: "unavailable", message: CONTRACT_MISMATCH };
      }
      // nextCursor is present exactly when more records remain beyond the
      // response budget (kubernaut#2752). A present-but-malformed cursor is a
      // contract mismatch, never silently ignored; a well-formed cursor means
      // the loaded page is a truncated view of the catalog — the honest
      // partial read state, independent of provenance.completeness.
      let truncated = false;
      if (envelope.nextCursor !== undefined && envelope.nextCursor !== null) {
        if (typeof envelope.nextCursor !== "string" || envelope.nextCursor === "") {
          return { status: "unavailable", message: CONTRACT_MISMATCH };
        }
        truncated = true;
      }
      const records: WorkflowRecord[] = [];
      for (const entry of envelope.items) {
        const record = sanitizeRecord(entry);
        if (record === null) return { status: "unavailable", message: CONTRACT_MISMATCH };
        records.push(record);
      }
      // Upstream never emits a cursor on an empty page (NextCursor is set
      // only when end < len(items) with offset < end, kubernaut#2752), but
      // the schema does not forbid it; if it ever happens, the truncation
      // signal survives — a partial read of an empty loaded slice, never a
      // plain empty that hides remaining records.
      if (records.length === 0 && !truncated) return { status: "empty", provenance: provenance(envelope), records };
      // The wire never emits state "partial" on a 200; partial completeness is
      // carried in provenance.completeness (kubernaut#2752), and a bounded
      // page with more records remaining carries nextCursor. All three
      // signals map to the honest partial read state.
      const partial = envelope.state === "partial" || envelope.completeness === "partial" || truncated;
      return { status: partial ? "partial" : "ready", provenance: provenance(envelope), records };
    },
    async get(workflowId) {
      const result = await fetchJson(
        (options2) =>
          consoleApiGet(client, WORKFLOWS_DETAIL_PATH, {
            ...options2,
            params: { path: { workflowId } },
          }).then((read) => read.response),
        headers,
        timeoutMs,
      );
      if (!result.ok) return failed(result, "detail");
      const envelope = result.body as DetailEnvelope;
      const record = sanitizeRecord(envelope?.workflow);
      // A malformed envelope is a contract mismatch (unavailable), never a
      // missing record; only a valid record for a different id is missing.
      if (record === null) {
        return { status: "unavailable", message: CONTRACT_MISMATCH };
      }
      if (record.id !== workflowId) {
        return { status: "missing", message: "No workflow matches the requested reference." };
      }
      return { status: "ready", provenance: provenance(envelope), record };
    },
  };
}

export interface WorkflowsReadFactoryOptions {
  /** Host auth boundary; an empty token omits the Authorization header. */
  getToken?: () => Promise<string> | string;
  fetchImpl?: typeof fetch;
  baseUrl?: string;
  /** Total budget across token acquisition and the read; default 10s. */
  timeoutMs?: number;
}

const DEFAULT_WORKFLOWS_TIMEOUT_MS = 10_000;

/**
 * Host wiring factory for the #113 Workflows catalog page: wraps the #2751
 * contract adapter with the host auth seam (Bearer token when the deployment
 * uses one; oauth2-proxy mode injects headers instead) and one deadline
 * across token acquisition and the read, and returns a referentially stable
 * reader suitable for WorkflowsPage's read prop. A deployment that does not
 * serve the endpoint yields the honest unavailable state — never a fixture
 * fallback.
 */
export function createWorkflowsRead({ getToken, fetchImpl = globalThis.fetch.bind(globalThis), baseUrl = "/api/v1/console/workflows", timeoutMs }: WorkflowsReadFactoryOptions = {}): WorkflowsReadAdapter {
  const budget = Math.max(1, timeoutMs ?? DEFAULT_WORKFLOWS_TIMEOUT_MS);
  // One deadline across token acquisition and the delegated read: a pending
  // token provider must leave the page unavailable, not loading. Elapsed
  // time, not only the timer flag, governs — a token that settles (or
  // rejects) around the deadline, or a synchronous overrun past it, still
  // fails closed without fetching.
  const readWithSeam = async (kind: "list" | "detail", workflowId?: string): Promise<WorkflowListResult | WorkflowDetailResult> => {
    const startedAt = Date.now();
    const overdue = () => Date.now() - startedAt >= budget;
    let timeoutId: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<null>((resolve) => {
      timeoutId = setTimeout(() => resolve(null), budget);
    });
    try {
      let token = "";
      if (getToken) {
        let acquired: string | null;
        try {
          // The losing promise gets a noop catch (#424 sibling sweep).
          const tokenPromise = Promise.resolve(getToken());
          tokenPromise.catch(() => undefined);
          acquired = await Promise.race([tokenPromise, deadline]);
        } catch {
          // Token acquisition sits inside the fail-closed boundary: a
          // rejecting provider never escapes the read as an unhandled
          // rejection. A rejection at or past the deadline is a timeout,
          // not an auth failure.
          if (overdue()) {
            return { status: "unavailable", message: WORKFLOWS_TIMEOUT_MESSAGE };
          }
          return { status: "forbidden", message: "Authentication is required for the workflow catalog read." };
        }
        if (acquired === null || overdue()) {
          return { status: "unavailable", message: WORKFLOWS_TIMEOUT_MESSAGE };
        }
        token = acquired;
      }
      if (overdue()) {
        return { status: "unavailable", message: WORKFLOWS_TIMEOUT_MESSAGE };
      }
      const authHeaders: Record<string, string> = {};
      if (token) authHeaders.Authorization = `Bearer ${token}`;
      const remaining = Math.max(1, budget - (Date.now() - startedAt));
      const adapter = createHttpWorkflowsReadAdapter({ fetchImpl, baseUrl, headers: authHeaders, timeoutMs: remaining });
      return kind === "list" ? adapter.list() : adapter.get(workflowId!);
    } finally {
      if (timeoutId !== undefined) clearTimeout(timeoutId);
    }
  };
  return {
    list: async () => readWithSeam("list") as Promise<WorkflowListResult>,
    get: (workflowId) => readWithSeam("detail", workflowId) as Promise<WorkflowDetailResult>,
  };
}
