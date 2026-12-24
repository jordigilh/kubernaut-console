/**
 * #402: non-empty-string extraction (never shadow the built-in type name).
 * TRIM-gated (gate round: a whitespace-only string is as empty as "" —
 * the same predicate isCompleteBridgePair enforces for bridge ids; a
 * padded envelope message falls to the next precedence instead of
 * rendering as content). DELIBERATE (gate round): a PASSING value is
 * returned UNTRIMMED — the gate tests emptiness, it does not mutate the
 * payload; callers render the original bytes (trimming here would
 * silently alter persisted/echoed content).
 * SIBLING NOTE (gate round): the family's audit-adapter keeps its own
 * `const string` helper — which is NOT trim-gated (a semantic divergence,
 * not just a location difference; changing it is a family-wide decision
 * tracked as #424-class family debt, out of this PR's diff).
 */
export const nonEmptyString = (value: unknown): string | undefined =>
  typeof value === "string" && value.trim().length > 0 ? value : undefined;
