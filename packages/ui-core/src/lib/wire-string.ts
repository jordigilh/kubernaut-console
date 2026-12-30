import { isRecord } from "./type-guards";

/**
 * The wire family's string validator, shared by the approval read
 * adapters, the A2A stream/status clients (via normalizeWireError), and
 * every untrusted-payload string field: a truthy non-string AND an empty
 * string abstain to null — the contract each consumer rests on
 * (ASVS V5.1). Domain-neutral on purpose: no domain semantics live
 * here, so any wire adapter may consume it without coupling to a domain
 * module (ensemble-2 coupling finding).
 */
export function asNullableString(value: unknown): string | null {
  if (typeof value !== "string" || value.length === 0) return null;
  return value;
}

/**
 * The wire family's standing fallback when an untrusted error-envelope
 * message abstains — shared by the A2A stream and status clients so the
 * two siblings cannot drift apart.
 */
export const WIRE_ERROR_FALLBACK = "Received an error response from the server.";

/** The abstain-normalized error envelope the stream clients' arms share. */
export interface WireErrorEnvelope {
  message: string;
  code: number | undefined;
  detail: string;
}

/**
 * Normalize an untrusted JSON-RPC error envelope: message and the nested
 * data.error detail abstain per the asNullableString contract; a
 * non-finite or non-numeric code abstains to undefined. A non-record
 * envelope abstains whole. The stream clients layer their own probes
 * (transient vs not_found) on this shared spine.
 */
export function normalizeWireError(error: unknown): WireErrorEnvelope {
  const record = isRecord(error) ? error : {};
  return {
    message: asNullableString(record.message) ?? "",
    code: typeof record.code === "number" && Number.isFinite(record.code) ? record.code : undefined,
    detail: asNullableString(isRecord(record.data) ? record.data.error : undefined) ?? "",
  };
}
