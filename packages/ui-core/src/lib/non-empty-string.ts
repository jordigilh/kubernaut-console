/**
 * #402: non-empty-string extraction (never shadow the built-in type name).
 * TRIM-gated (gate round: a whitespace-only string is as empty as "" —
 * the same predicate isCompleteBridgePair enforces for bridge ids; a
 * padded envelope message falls to the next precedence instead of
 * rendering as content). DELIBERATE (gate round): a PASSING value is
 * returned UNTRIMMED — the gate tests emptiness, it does not mutate the
 * payload; callers render the original bytes (trimming here would
 * silently alter persisted/echoed content).
 * SIBLING NOTE (#429, delivered): the family's audit-adapter's private
 * non-trim-gated `string` helper folded onto THIS predicate — a
 * whitespace-only string is now as empty as "" there too, the family-wide
 * decision this file's own trim gate defined (each call-site flip
 * RED-pinned by UT-CONSOLE-429-AUD-101).
 */
export const nonEmptyString = (value: unknown): string | undefined =>
  typeof value === "string" && value.trim().length > 0 ? value : undefined;
