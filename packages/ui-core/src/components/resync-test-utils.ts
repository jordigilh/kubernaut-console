import { act } from "@testing-library/react";

/**
 * #402 shared resync-test helpers (gate finding: the jsonResponse helper and
 * the settle-flush pattern were duplicated across ChatOwner suites — one
 * definition, imported everywhere, so the flush discipline cannot drift).
 */

export const jsonResponse = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

/** Settle flush: drains microtasks AND a macrotask so any pending resync
 * work completes before call-count assertions run. A single-instant count
 * can pass while a second read is still in flight. */
export async function settleResync(): Promise<void> {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
    await new Promise((r) => setTimeout(r, 0));
  });
}

/** The exact session-scoped read URL (prefix matching cannot catch a WRONG
 * session id — the full path is asserted). */
export const expectedReadUrl = (session: string): string => `/api/v1/console/sessions/${session}/events`;
