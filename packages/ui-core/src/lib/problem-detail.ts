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
  const body = errorBody as { message?: unknown; detail?: unknown; title?: unknown } | undefined;
  return nonEmptyString(body?.message) ?? nonEmptyString(body?.detail) ?? nonEmptyString(body?.title) ?? fallback;
}
