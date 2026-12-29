/**
 * The wire family's string validator, shared by the approval read
 * adapters: a truthy non-string AND an empty string abstain to null —
 * the contract every untrusted-payload string field rests on
 * (ASVS V5.1). Domain-neutral on purpose: no approval semantics live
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
