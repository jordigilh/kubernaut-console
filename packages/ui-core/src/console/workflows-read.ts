// #113 / kubernaut#2751: console-side read adapter for the workflow catalog
// REST contract (settled skeleton, 2026-12-01):
//   GET /api/v1/console/workflows            -> { state, observedAt, completeness, nextCursor?, items[] }
//   GET /api/v1/console/workflows/{id}?version= -> { state, observedAt, workflow{} }
//
// Wire field names live only here, so an upstream contract delta is a
// one-file remap. The adapter fails closed: any response that does not match
// the expected shape maps to an honest unavailable state, never to partial
// or synthesized records. No scores are computed; the action type is a
// supplied record, not a derived verdict.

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
  return typeof record.id === "string" && record.id !== ""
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
  const raw = value as Record<string, unknown>;
  // Required fields come from the narrowed record; optional fields project
  // through the whitelist below.
  const record: WorkflowRecord = { id: value.id, version: value.version, name: value.name };
  for (const field of ["description", "applicability", "whenNotToUse", "preconditions", "createdAt", "registeredAt"] as const) {
    if (raw[field] === undefined || raw[field] === null) continue;
    if (typeof raw[field] !== "string") return null;
    (record as Record<string, unknown>)[field] = raw[field];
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

async function fetchJson(fetchImpl: typeof fetch, url: string): Promise<{ ok: true; body: unknown } | { ok: false; status: number }> {
  try {
    const response = await fetchImpl(url, { headers: { Accept: "application/json" }, credentials: "same-origin" });
    if (!response.ok) return { ok: false, status: response.status };
    try {
      return { ok: true, body: await response.json() };
    } catch {
      return { ok: false, status: response.status };
    }
  } catch {
    return { ok: false, status: 0 };
  }
}

export function createHttpWorkflowsReadAdapter(options?: { fetchImpl?: typeof fetch; baseUrl?: string }): WorkflowsReadAdapter {
  const fetchImpl = options?.fetchImpl ?? ((input, init) => fetch(input, init));
  const baseUrl = options?.baseUrl ?? "/api/v1/console/workflows";
  return {
    async list() {
      const result = await fetchJson(fetchImpl, baseUrl);
      if (!result.ok) return errorResult(result.status, "list");
      const envelope = result.body as ListEnvelope;
      if (typeof envelope !== "object" || envelope === null || !Array.isArray(envelope.items)) {
        return { status: "unavailable", message: CONTRACT_MISMATCH };
      }
      const records: WorkflowRecord[] = [];
      for (const entry of envelope.items) {
        const record = sanitizeRecord(entry);
        if (record === null) return { status: "unavailable", message: CONTRACT_MISMATCH };
        records.push(record);
      }
      if (records.length === 0) return { status: "empty", provenance: provenance(envelope), records };
      // The wire never emits state "partial" on a 200; partial completeness is
      // carried in provenance.completeness (kubernaut#2752). Both signals map
      // to the honest partial read state.
      const partial = envelope.state === "partial" || envelope.completeness === "partial";
      return { status: partial ? "partial" : "ready", provenance: provenance(envelope), records };
    },
    async get(workflowId) {
      const url = `${baseUrl}/${encodeURIComponent(workflowId)}`;
      const result = await fetchJson(fetchImpl, url);
      if (!result.ok) return errorResult(result.status, "detail");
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
