/**
 * #402 shared resync-TEST helpers (gate finding: the jsonResponse helper and
 * the settle-flush pattern were duplicated across ChatOwner suites — one
 * definition, imported everywhere, so the flush discipline cannot drift).
 * MODULE CONTRACT (gate round): this is TEST-SUPPORT code by name and by
 * consumers — the @testing-library/react import (for settleResync's act
 * wrapper) is the point, and NO production module may import from here.
 * SIBLING NOTE (gate rounds): the scroll stubs below are consumed by the
 * #402 suites only — the family's older suites keep their own inline
 * Element.prototype.scrollIntoView assignments (verified this round:
 * investigations-page.test.tsx, ChatOwner.memory.test.tsx,
 * ChatContainer.status-stream.test.tsx, ChatContainer.integration.test.tsx,
 * ChatContainer.followup.test.tsx, ChatContainer.auth.test.tsx,
 * ChatContainer.owner-fences.test.tsx, InvestigationChatHost.test.tsx,
 * InvestigationChatHost.presenter-wiring.test.tsx,
 * KubernautChat.composition.integration.test.tsx and
 * execution-history-page.test.tsx — all pre-existing code, out of this
 * PR's diff); consolidating them onto installScrollStubs is #424-class
 * family debt.
 */
import { act } from "@testing-library/react";
import { CHAT_HISTORY_VERSION, deriveChatHistoryKeys, type ChatHistoryScope } from "./chat-history-store";
import { SESSION_EVENTS_PATH } from "../console/session-transcript-read";


export const jsonResponse = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

/** Settle flush: drains two microtask ticks AND one macrotask so any
 * pending resync work completes before call-count assertions run. CONTRACT
 * (gate round): the depth is FIXED — it covers the adapter's
 * await-chain (token race → read race → json race, each one microtask)
 * plus one setTimeout(0) for the deadline machinery; a resync path that
 * adds another await layer needs this depth revisited, not a silent
 * extra tick at call sites. A single-instant count passes while a second
 * read is still in flight. */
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
 * and `toContain` cannot catch a wrong session id (gate round). The path
 * composes from the adapter's pinned route constant (no hand-rolled
 * duplication of the production path — gate round).
 */
export const expectedReadUrl = (session: string): string =>
  // A replacer FUNCTION (never a string replacement — gate round: the
  // string form interprets $-patterns in the session id).
  SESSION_EVENTS_PATH.replace("{sessionID}", () => encodeURIComponent(session));

/** Route-scoped transcript fetch stub (gate round: the skeleton was
 * duplicated between the history and resync suites — one definition now).
 * The factory returns the FULL Response (status codes and bodies are the
 * caller's — a 200 page or a 503 envelope alike): the transcript route
 * decodes the percent-encoded path segment and hands the RAW URL to the
 * factory (#466: walk cells discriminate pages by the cursor query);
 * ANYTHING else 404s visibly so stray requests surface in cell failures.
 * The echo is deliberately id-agnostic — wrong-session discrimination
 * lives in each cell's expectedReadUrl assertion. */
const escapeRegExp = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

export const transcriptRouteStub = (respond: (sessionId: string, url: string) => Response | Promise<Response>) =>
  async (url: string): Promise<Response> => {
    // Composed from the adapter's pinned route constant and ANCHORED
    // end-or-query (gate rounds: a bare prefix match let both sibling
    // routes under /sessions/<id>/ AND near-miss paths like
    // /events/extra answer with a transcript page, masking stray
    // requests). The shape SPLITS the constant on the raw placeholder and
    // escapes each half independently (gate round: replacing the ESCAPED
    // placeholder coupled the build to the escape function's exact
    // output); only the exact events path gets a response; anything else
    // 404s visibly.
    const [routePrefix, routeSuffix] = SESSION_EVENTS_PATH.split("{sessionID}");
    const routeShape = new RegExp(`^${escapeRegExp(routePrefix!)}([^/?]+)${escapeRegExp(routeSuffix ?? "")}(?:\\?.*)?$`);
    const match = routeShape.exec(String(url));
    if (!match?.[1]) return jsonResponse({ state: "not_found" }, 404);
    // A malformed percent-encoding (gate round: decodeURIComponent THROWS
    // on e.g. "%zz") 404s visibly instead of crashing the stub — the
    // server owns rejecting malformed paths, the stub owns not throwing.
    let sessionId: string;
    try {
      sessionId = decodeURIComponent(match[1]);
    } catch {
      return jsonResponse({ state: "not_found" }, 404);
    }
    return respond(sessionId, String(url));
  };

/** #402: save-stub-restore for the Element.prototype scroll methods used by
 * the ChatOwner suites. DISPOSITION (gate round): jsdom does not define
 * scrollTo/scrollIntoView as own properties of Element.prototype, so
 * vi.spyOn cannot attach — direct assignment with an explicit flag-guarded
 * save/restore is the ONLY workable mechanism in this environment; the
 * natives are captured once and reinstated by restoreScrollStubs. Call
 * installScrollStubs() in beforeEach and restoreScrollStubs() in afterEach.
 * NO CROSS-FILE LEAK (gate round): the module-level `scrollSaved` flag
 * cannot leak between test FILES — vitest isolates each file's module
 * registry (a fresh instance of this module per file), and every consuming
 * suite pairs install/restore in beforeEach/afterEach.
 * PAIRING CONTRACT (gate round): install ASSIGNS unconditionally (a
 * second install without an intervening restore is IDEMPOTENT — the flag
 * keeps the FIRST save, the assignment is the same noop stub); restore
 * without a prior install is a NO-OP; an UNPAIRED install (restore never
 * called) leaks the stub into the file's remaining cells — the consuming
 * suites' before/afterEach pairing is the guard, and the flag ensures the
 * natives are never captured twice or lost. */
let savedScrollTo: typeof Element.prototype.scrollTo | undefined;
let savedScrollIntoView: typeof Element.prototype.scrollIntoView | undefined;
let scrollSaved = false;

export function installScrollStubs(): void {
  if (!scrollSaved) {
    // Save ONLY own properties (gate round: re-assigning an inherited
    // non-own method at restore would shadow the prototype chain) — an
    // undefined native means the property was absent and stays absent.
    // The REAL method signatures are preserved (gate round: a `() => void`
    // cast erased them).
    savedScrollTo = Object.prototype.hasOwnProperty.call(Element.prototype, "scrollTo") ? Element.prototype.scrollTo : undefined;
    savedScrollIntoView = Object.prototype.hasOwnProperty.call(Element.prototype, "scrollIntoView") ? Element.prototype.scrollIntoView : undefined;
    scrollSaved = true;
  }
  Element.prototype.scrollTo = () => undefined;
  Element.prototype.scrollIntoView = () => undefined;
}

export function restoreScrollStubs(): void {
  if (scrollSaved) {
    // Double-casts (build strict gate): Element's prototype type does not
    // overlap Record<string, unknown>; the unknown hops state the
    // own-property delete intent (an inherited non-own method must be
    // DELETED, never re-assigned, to preserve the prototype chain).
    if (savedScrollTo !== undefined) Element.prototype.scrollTo = savedScrollTo;
    else delete (Element.prototype as unknown as Record<string, unknown>).scrollTo;
    if (savedScrollIntoView !== undefined) Element.prototype.scrollIntoView = savedScrollIntoView;
    else delete (Element.prototype as unknown as Record<string, unknown>).scrollIntoView;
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
    version: CHAT_HISTORY_VERSION,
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
