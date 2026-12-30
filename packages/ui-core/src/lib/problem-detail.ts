import { nonEmptyString } from "./non-empty-string";

/**
 * #402: the shared message precedence for HTTP error bodies — envelope
 * message, ProblemDetail detail, title, then the caller's fallback.
 * SIBLING NOTE (gate round): the sibling adapters carry their own inline
 * chains — consolidating them here is family debt (#424-class, out of
 * this PR's diff); THIS module is where new code and the transcript
 * adapter's chains live.
 */
export function problemDetailMessage(errorBody: unknown, fallback: string): string {
  // EXPLICIT non-object guard (gate round: the bare cast silently accepted
  // null/undefined/scalars — they fell through to the fallback correctly,
  // but by accident of optional chaining rather than stated intent).
  if (errorBody === null || typeof errorBody !== "object") return fallback;
  const body = errorBody as { message?: unknown; detail?: unknown; title?: unknown };
  return nonEmptyString(body.message) ?? nonEmptyString(body.detail) ?? nonEmptyString(body.title) ?? fallback;
}
