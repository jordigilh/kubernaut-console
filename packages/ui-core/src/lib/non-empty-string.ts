/**
 * #402: non-empty-string extraction (never shadow the built-in type name).
 * TRIM-gated (gate round: a whitespace-only string is as empty as "" —
 * the same predicate isCompleteBridgePair enforces for bridge ids; a
 * padded envelope message falls to the next precedence instead of
 * rendering as content). Shared by the transcript adapter and the
 * problem-detail precedence.
 * SIBLING NOTE (gate round): the family's audit-adapter keeps its own
 * `const string` helper (the plan-of-record pins that family pattern);
 * consolidating it here is #424-class family debt, out of this PR's diff.
 */
export const nonEmptyString = (value: unknown): string | undefined =>
  typeof value === "string" && value.trim().length > 0 ? value : undefined;
