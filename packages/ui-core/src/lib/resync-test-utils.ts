import { act } from "@testing-library/react";
import { deriveChatHistoryKeys, type ChatHistoryScope } from "../lib/chat-history-store";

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

/** The exact session-scoped read URL. CONTRACT: consumers MUST assert with
 * `startsWith(expectedReadUrl(id) + "?")` (or an exact match) — a bare
 * `startsWith(url)` still accepts near-miss paths like `/events/extra`,
 * and `toContain` cannot catch a wrong session id (gate round). */
export const expectedReadUrl = (session: string): string => `/api/v1/console/sessions/${session}/events`;

/** #402: save-stub-restore for the Element.prototype scroll methods used by
 * the ChatOwner suites (gate round: the block was duplicated verbatim —
 * one definition; `delete` would remove the property entirely, so the
 * natives are saved and reassigned). Call installScrollStubs() in
 * beforeEach and restoreScrollStubs() in afterEach. */
let savedScrollTo: unknown;
let savedScrollIntoView: unknown;
let scrollSaved = false;
// CONTRACT: install/restore are paired by the suites' beforeEach/afterEach;
// a cell that crashes before afterEach leaves the stubs installed for the
// NEXT suite's beforeEach to re-save over (idempotent by the flag). The
// natives are never lost: the first install captured them.

export function installScrollStubs(): void {
  // Module-scoped save with an explicit flag (gate round: the undefined
  // sentinel conflated "no save yet" with a legitimately undefined native).
  if (!scrollSaved) {
    savedScrollTo = Element.prototype.scrollTo;
    savedScrollIntoView = Element.prototype.scrollIntoView;
    scrollSaved = true;
  }
  Element.prototype.scrollTo = () => undefined;
  Element.prototype.scrollIntoView = () => undefined;
}

export function restoreScrollStubs(): void {
  if (scrollSaved) {
    Element.prototype.scrollTo = savedScrollTo as () => void;
    Element.prototype.scrollIntoView = savedScrollIntoView as () => void;
    scrollSaved = false;
  }
}

/** The raw-snapshot seeder core (gate finding: the suites' near-copy
 * seedSnapshot helpers invited drift — one write path, both suites
 * delegate their defaults to it). Undefined fields are stripped so a
 * delegation's explicit undefined never overrides a default. Returns the
 * snapshot key. */
export async function seedRawSnapshot(scope: ChatHistoryScope, conversationId: string, snapshot: Record<string, unknown>): Promise<string> {
  const derived = await deriveChatHistoryKeys(scope, conversationId);
  if (!derived) throw new Error("key derivation unavailable in test environment");
  const overrides = Object.fromEntries(Object.entries(snapshot).filter(([, value]) => value !== undefined));
  localStorage.setItem(derived.snapshot, JSON.stringify({
    version: 1,
    conversationId,
    savedAt: Date.now(),
    messages: [],
    draft: "",
    phase: null,
    interruptedAtSave: false,
    ...overrides,
  }));
  return derived.snapshot;
}
