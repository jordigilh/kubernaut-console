/**
 * #402: non-empty-string extraction (the family's `string` helper renamed —
 * never shadow the built-in type name). Shared by the transcript adapter
 * and the problem-detail precedence.
 */
export const nonEmptyString = (value: unknown): string | undefined =>
  typeof value === "string" && value.length > 0 ? value : undefined;
