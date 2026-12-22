import { nonEmptyString } from "./non-empty-string";

/**
 * #402: the shared message precedence for HTTP error bodies — envelope
 * message, ProblemDetail detail, title, then the caller's fallback (gate
 * round: the chain was duplicated within the transcript adapter).
 */
export function problemDetailMessage(errorBody: unknown, fallback: string): string {
  const body = errorBody as { message?: unknown; detail?: unknown; title?: unknown } | undefined;
  return nonEmptyString(body?.message) ?? nonEmptyString(body?.detail) ?? nonEmptyString(body?.title) ?? fallback;
}
