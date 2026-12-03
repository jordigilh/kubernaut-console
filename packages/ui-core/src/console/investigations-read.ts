// Console-side live adapter for the recorded-investigation reads of #171.
//
// The lane-resolved kubernaut exposes two typed MCP reads — no console REST
// read exists for investigations (upstream kubernaut#2757 tracks the missing
// surfaces):
//   kubernaut_list_remediations: rows {id, namespace, name, phase, kind,
//     target} + count. No paging metadata, no provenance, no alert scope.
//   kubernaut_get_remediation: {id, namespace, name, phase, kind, target};
//   the declared `detail` field is never populated upstream.
//
// Honesty rules (implementation-readiness.md, investigation-stage-4-matrix):
// - The list is a loaded page, never a total; the wire `count` is not
//   trusted or displayed.
// - `phase` is a free server string (upstream Go enum with omitempty, so ""
//   is a legitimate not-yet-reconciled value). Unrecognized-but-string
//   phases render verbatim as server-authoritative data; only structural
//   malformation (missing/non-string id, non-string phase, non-string
//   namespace/kind/target) excludes a row, yielding `partial` with the loss
//   named.
// - Alert scope, lifecycle history, attribution and related records are NOT
//   supplied by these reads. They are never inferred from `target` or joined
//   browser-side; the screens render explicit not-supplied markers.
// - Verified wire markers are the only strings matched: `permission
//   denied:` (checkRBAC), `not found:` (ToUserFriendlyError). `-32002` is a
//   console-internal convention (mcp-client.ts), kept as defensive parity;
//   HTTP 401 is the verified upstream authentication-rejection signal.
// - A 10s deadline maps a hung transport to `unavailable` (timed out).
// - No retry, no cache, no fixture fallback inside this adapter.

import type { McpResult } from "../lib/mcp-client";
import { isPermissionDeniedError } from "../lib/mcp-client";
import type { ReadStatus } from "./foundation";

/** Narrow transport seam the host wires to a scoped MCP client. */
export type InvestigationsLiveCall = (name: string, args: Record<string, string>) => Promise<McpResult>;

/** Upstream tracking for the reads these screens still lack. */
export const INVESTIGATIONS_UPSTREAM_ISSUE = "kubernaut#2757";

export interface InvestigationsReadOptions {
  call: InvestigationsLiveCall;
  /** Fired on authentication-rejection observations so the host can fence the session. */
  onAuthLost?: () => void;
  /** Budget across a single read; default 10s. */
  timeoutMs?: number;
}

/** A recorded remediation-request row exactly as the server supplied it. */
export interface InvestigationCaseRow {
  id: string;
  /** Server-injected controller namespace (ADR-057); identity context, never target scope. */
  namespace: string | null;
  /** Verbatim server phase string; "" means not yet reconciled. */
  phase: string;
  targetKind: string | null;
  targetName: string | null;
}

export interface InvestigationsReadProvenance {
  source: string;
  observedAt: string;
}

export interface InvestigationsListRead {
  status: ReadStatus;
  message?: string;
  /** Present for ready/partial/stale/empty; withheld otherwise. */
  rows?: readonly InvestigationCaseRow[];
  provenance?: InvestigationsReadProvenance;
}

export interface InvestigationCaseRead {
  status: ReadStatus;
  message?: string;
  record?: InvestigationCaseRow;
  provenance?: InvestigationsReadProvenance;
}

const DEFAULT_INVESTIGATIONS_TIMEOUT_MS = 10_000;
const PERMISSION_DENIED_OBSERVATION = "permission denied";
const NOT_FOUND_PREFIX = "not found";
const MCP_AUTHENTICATION_REJECTION_CODE = -32002;
/** Console-internal fence markers from scoped-mcp-client.ts. */
const FENCE_SESSION_MARKERS = [
  "MCP client invalidated",
  "MCP session superseded",
  "MCP authorization unavailable",
  "invalid during session initialization",
  "Invalid or uncorrelated MCP response",
] as const;
const FENCE_TRANSPORT_MARKER = "exceeds the configured size limit";

type WireError = { code: number; message: string };

const LIST_TOOL = "kubernaut_list_remediations";
const CASE_TOOL = "kubernaut_get_remediation";
const READ_SOURCE = "kubernaut_list_remediations / kubernaut_get_remediation (recorded investigation read)";

function isErrorResult(result: McpResult): result is { error: WireError } & McpResult {
  return Boolean(result.error && typeof result.error.code === "number" && typeof result.error.message === "string");
}

function isAuthRejection(error: WireError): boolean {
  return error.code === 401 || error.code === MCP_AUTHENTICATION_REJECTION_CODE;
}

function isFenceSession(error: WireError): boolean {
  return FENCE_SESSION_MARKERS.some((marker) => error.message.includes(marker));
}

function isFenceTransport(error: WireError): boolean {
  return error.message.includes(FENCE_TRANSPORT_MARKER);
}

/** Authentication-rejection observation: classify and notify the host (host latches). */
function observeAuthLoss(error: WireError, onAuthLost?: () => void): void {
  if (isAuthRejection(error)) onAuthLost?.();
}

type ReadErrorClassification =
  | { status: "forbidden"; message: string }
  | { status: "missing"; message: string }
  | { status: "unavailable"; message: string };

function classifyReadError(error: WireError, onAuthLost?: () => void): ReadErrorClassification {
  if (isPermissionDeniedError(error) || error.message.toLowerCase().startsWith(PERMISSION_DENIED_OBSERVATION)) {
    return { status: "forbidden", message: error.message };
  }
  if (isAuthRejection(error)) {
    observeAuthLoss(error, onAuthLost);
    return { status: "forbidden", message: "Authentication is required for investigation reads." };
  }
  if (error.message.toLowerCase().startsWith(NOT_FOUND_PREFIX)) {
    return { status: "missing", message: "The requested recorded case does not exist or is out of scope." };
  }
  if (isFenceTransport(error)) {
    return { status: "unavailable", message: "The investigations transport was fenced before this read completed." };
  }
  if (isFenceSession(error)) {
    return { status: "unavailable", message: "The investigations session was fenced before this read completed." };
  }
  return { status: "unavailable", message: error.message };
}

/** Extracts the structured tool payload from a JSON-RPC tools/call result. */
function extractToolPayload(result: McpResult): Record<string, unknown> | null {
  if (result.error || !result.result) return null;
  const raw = result.result as { content?: Array<{ type?: string; text?: string }> } | Record<string, unknown>;
  if (raw && typeof raw === "object" && Array.isArray((raw as { content?: unknown }).content)) {
    const entries = (raw as { content: Array<unknown> }).content;
    // Each content entry is validated before its fields are read: a null or
    // non-object entry is skipped, never a thrown TypeError that would turn
    // an invalid response into a rejected read instead of a fail-closed one.
    for (const entry of entries) {
      if (entry === null || typeof entry !== "object") continue;
      const record = entry as { type?: unknown; text?: unknown };
      if (record.type !== "text" || typeof record.text !== "string" || !record.text) continue;
      try {
        const parsed = JSON.parse(record.text) as unknown;
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed as Record<string, unknown>;
      } catch {
        return null;
      }
    }
    return null;
  }
  if (raw && typeof raw === "object") return raw as Record<string, unknown>;
  return null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function asNullableString(value: unknown): string | null {
  return typeof value === "string" ? (value.length > 0 ? value : null) : null;
}

/** Maps a wire row; returns null only for structural malformation. */
function wireRow(item: unknown): InvestigationCaseRow | null {
  if (!isRecord(item)) return null;
  const id = item.id;
  if (typeof id !== "string" || id.trim() === "") return null;
  // An absent phase key is a legitimate not-yet-reconciled record (upstream
  // OverallPhase is omitempty on the CRD and the summary DTO may omit it);
  // it renders as the explicit "Not yet recorded" marker. A present
  // non-string phase is structural malformation. An unrecognized-but-string
  // phase renders verbatim as server-authoritative data.
  const phase = item.phase === undefined ? "" : item.phase;
  if (typeof phase !== "string") return null;
  if (item.namespace !== undefined && item.namespace !== null && typeof item.namespace !== "string") return null;
  if (item.kind !== undefined && item.kind !== null && typeof item.kind !== "string") return null;
  if (item.target !== undefined && item.target !== null && typeof item.target !== "string") return null;
  return {
    id,
    namespace: asNullableString(item.namespace),
    phase,
    targetKind: asNullableString(item.kind),
    targetName: asNullableString(item.target),
  };
}

function outcome<T extends InvestigationsListRead | InvestigationCaseRead>(read: T): T {
  return read;
}

/** Race one read against the deadline; a hung transport fails closed. */
async function withDeadline<T>(work: Promise<T>, timeoutMs: number, onTimeout: () => T): Promise<T> {
  let timedOut = false;
  let timeoutId: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<T>((resolve) => {
    timeoutId = setTimeout(() => {
      timedOut = true;
      resolve(onTimeout());
    }, timeoutMs);
  });
  try {
    return await Promise.race([work, deadline]);
  } finally {
    if (timeoutId !== undefined) clearTimeout(timeoutId);
    // A settled-but-discarded work promise must not reject unhandled.
    if (timedOut) void work.catch(() => undefined);
  }
}

/**
 * Live adapter over the two landed kubernaut investigation reads. The caller
 * supplies the MCP call seam (host wires a scoped client); every failure maps
 * to an honest read state and never to fixture data.
 */
export function createInvestigationsRead(options: InvestigationsReadOptions) {
  const call = options.call;
  const onAuthLost = options.onAuthLost;
  const timeoutMs = Math.max(1, options.timeoutMs ?? DEFAULT_INVESTIGATIONS_TIMEOUT_MS);

  const provenance = (): InvestigationsReadProvenance => ({
    source: READ_SOURCE,
    observedAt: new Date().toISOString(),
  });

  async function readList(): Promise<InvestigationsListRead> {
    return withDeadline(
      (async () => {
        let result: McpResult;
        try {
          result = await call(LIST_TOOL, {});
        } catch {
          return outcome<InvestigationsListRead>({ status: "unavailable", message: "The recorded-investigations read failed." });
        }
        if (isErrorResult(result)) {
          const classified = classifyReadError(result.error, onAuthLost);
          return outcome<InvestigationsListRead>(classified);
        }
        const payload = extractToolPayload(result);
        if (payload === null || !Array.isArray(payload.remediations)) {
          return outcome<InvestigationsListRead>({ status: "unavailable", message: "The recorded-investigations read returned an invalid response." });
        }
        const rows: InvestigationCaseRow[] = [];
        let excluded = 0;
        for (const item of payload.remediations) {
          const row = wireRow(item);
          if (row === null) {
            excluded += 1;
            continue;
          }
          rows.push(row);
        }
        // The wire `count` is server-derived and includes structurally
        // malformed rows; the loaded count is the rendered rows only.
        if (excluded > 0) {
          return outcome<InvestigationsListRead>({
            status: "partial",
            rows,
            message: `${excluded} ${excluded === 1 ? "case was" : "cases were"} excluded because the server row was structurally invalid.`,
            provenance: provenance(),
          });
        }
        if (rows.length === 0) {
          return outcome<InvestigationsListRead>({ status: "empty", rows, provenance: provenance() });
        }
        return outcome<InvestigationsListRead>({ status: "ready", rows, provenance: provenance() });
      })(),
      timeoutMs,
      () => outcome<InvestigationsListRead>({ status: "unavailable", message: "The recorded-investigations read timed out." }),
    );
  }

  async function readCase(rrId: string): Promise<InvestigationCaseRead> {
    const id = rrId.trim();
    // An exact requested ID either matches or is missing; never a fallback row.
    if (!id) {
      return outcome<InvestigationCaseRead>({ status: "missing", message: "No recorded case was requested." });
    }
    return withDeadline(
      (async () => {
        let result: McpResult;
        try {
          result = await call(CASE_TOOL, { rr_id: id });
        } catch {
          return outcome<InvestigationCaseRead>({ status: "unavailable", message: "The recorded-case read failed." });
        }
        if (isErrorResult(result)) {
          const classified = classifyReadError(result.error, onAuthLost);
          return outcome<InvestigationCaseRead>(classified);
        }
        const payload = extractToolPayload(result);
        const row = payload === null ? null : wireRow(payload);
        if (row === null) {
          // A structurally invalid body fails closed as unavailable, never
          // as a confident missing.
          return outcome<InvestigationCaseRead>({ status: "unavailable", message: "The recorded-case read returned an invalid response." });
        }
        if (row.id !== id) {
          // A body that does not carry exactly the requested record fails
          // closed as missing, never as another record.
          return outcome<InvestigationCaseRead>({ status: "missing", message: "The requested recorded case does not exist or is out of scope." });
        }
        return outcome<InvestigationCaseRead>({ status: "ready", record: row, provenance: provenance() });
      })(),
      timeoutMs,
      () => outcome<InvestigationCaseRead>({ status: "unavailable", message: "The recorded-case read timed out." }),
    );
  }

  return { readList, readCase };
}

/** Host wiring: the adapter's reads as the page's read service. */
export function createInvestigationsReadService(options: InvestigationsReadOptions): {
  readList: () => Promise<InvestigationsListRead>;
  readCase: (rrId: string) => Promise<InvestigationCaseRead>;
} {
  const read = createInvestigationsRead(options);
  return { readList: read.readList, readCase: read.readCase };
}
