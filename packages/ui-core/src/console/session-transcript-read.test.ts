import { jsonResponse, expectedReadUrl } from "../lib/resync-test-utils";
import { describe, expect, it, vi } from "vitest";
import { createSessionTranscriptAdapter, TAIL_MIN, TAIL_MAX, TAIL_DEFAULT, TRANSCRIPT_API_VERSION, TRANSCRIPT_KIND, DEFAULT_TRANSCRIPT_TIMEOUT_MS, MISSING_FALLBACK_MESSAGE, EMPTY_RESULT_MESSAGE, MALFORMED_PAGE_MESSAGE, UNAVAILABLE_MESSAGE, FORBIDDEN_FALLBACK_MESSAGE, AUTH_REQUIRED_MESSAGE, genericUnavailableMessage, type SessionTranscriptRead } from "./session-transcript-read";

// UT-CONSOLE-402-01.. — the #402 plan §4 adapter cells. Control objectives
// pinned per cell. Wire shapes reproduce the vendored spec
// (oas/apifrontend-v1.yaml @ the pinned kubernaut commit — the #2952
// backward-paging pin; see packages/ui-core/oas/pin.json) — a fixture that
// hand-rolls a shape the spec contradicts is a failing cell.

const apiEvent = {
  message_id: "mid-1",
  invocation_id: "inv-1",
  author: "user",
  time: "2026-12-21T10:00:00Z",
  kind: "message",
  text: "Recorded user turn",
  payload: { approval_ref: "rar-1" },
};

const apiPage = (overrides: Record<string, unknown> = {}): Record<string, unknown> => ({
  // The adapter's pinned envelope consts (gate round: no hand-built
  // literals that could drift from the contract).
  apiVersion: TRANSCRIPT_API_VERSION,
  kind: TRANSCRIPT_KIND,
  state: "success",
  session_id: "sess-1",
  completeness: "complete",
  events: [apiEvent],
  ...overrides,
});

function adapterWith(fetchImpl: ReturnType<typeof vi.fn<(url: string, init?: RequestInit) => Promise<Response>>>, getToken?: () => string) {
  return createSessionTranscriptAdapter({ fetchImpl: fetchImpl as unknown as typeof fetch, getToken });
}

async function readWith(fetchImpl: ReturnType<typeof vi.fn<(url: string, init?: RequestInit) => Promise<Response>>>): Promise<SessionTranscriptRead> {
  const adapter = adapterWith(fetchImpl);
  return adapter.read("sess-1");
}

/** Gate round: the per-cell page-fetch mock was the same expression
 * dozens of times — one definition. Only the SIMPLE single-argument page
 * form is consolidated; cells needing a status code, a non-page body or
 * a deferred response keep their explicit mocks (documented boundary). */
const pageFetch = (page: unknown) => vi.fn(async (_url: string, _init?: RequestInit) => jsonResponse(page));

describe("UT-CONSOLE-402-001: adapter maps the frozen kubernaut#2903 contract", () => {
  it("maps a success page onto the sanitized event seam (AC-8: wire types from the generated contract only)", async () => {
    const fetchImpl = pageFetch(apiPage());
    const result = await readWith(fetchImpl);
    expect(result.status).toBe("ready");
    expect(result.completeness).toBe("complete");
    expect(result.sessionId).toBe("sess-1");
    expect(result.events?.[0]).toMatchObject({
      messageId: "mid-1",
      invocationId: "inv-1",
      author: "user",
      time: "2026-12-21T10:00:00Z",
      timeMs: Date.parse("2026-12-21T10:00:00Z"),
      kind: "message",
      text: "Recorded user turn",
    });
    expect(result.events?.[0]?.payload).toEqual({ approval_ref: "rar-1" });
  });

  it("sends both query params (SI-10: never an empty value omitted implicitly; composition is server-side)", async () => {
    const fetchImpl = pageFetch(apiPage());
    const adapter = adapterWith(fetchImpl);
    await adapter.read("sess-1", { after: "2026-12-21T09:00:00Z", tail: 100 });
    const url = fetchImpl.mock.calls[0][0] as string;
    expect(url).toMatch(/[?&]tail=100(&|$)/);
    expect(url).toMatch(/[?&]after=2026-12-21T09%3A00%3A00Z(&|$)/);
    // Both params present; the wire ORDER is the client's serialization
    // detail; the COMPOSITION is server-side per the pinned spec
    // (floor-then-tail per the amended pin) — neither is
    // pinned here.
  });

  it("UT-CONSOLE-466-001: threads the backward-paging cursor into the query — present when supplied, omitted when undefined, composing with after and tail (kubernaut#2952 pin)", async () => {
    // Named defect: a silently-dropped cursor param makes every walked page
    // re-serve the newest window — the walk never descends. Control
    // objectives: AC-6 (the cursor only ever names a served page's event).
    const fetchImpl = pageFetch(apiPage());
    const adapter = adapterWith(fetchImpl);
    await adapter.read("sess-1", { after: "2026-12-21T09:00:00Z", tail: 100, cursor: "st-0123456789abcdef0123456789abcdef" });
    const url = fetchImpl.mock.calls[0][0] as string;
    expect(url).toMatch(/[?&]cursor=st-0123456789abcdef0123456789abcdef(&|$)/);
    expect(url).toMatch(/[?&]tail=100(&|$)/);
    expect(url).toMatch(/[?&]after=2026-12-21T09%3A00%3A00Z(&|$)/);
    // Undefined omits the param (the after discipline).
    await adapter.read("sess-1", {});
    expect((fetchImpl.mock.calls[1][0] as string)).not.toContain("cursor=");
    await adapter.read("sess-1", { cursor: undefined });
    expect((fetchImpl.mock.calls[2][0] as string)).not.toContain("cursor=");
    // A supplied-but-empty value is the CALLER's choice: forwarded for the
    // server's honest 400, never silently dropped or re-invented.
    await adapter.read("sess-1", { cursor: "" });
    expect((fetchImpl.mock.calls[3][0] as string)).toMatch(/[?&]cursor=(&|$)/);
    // Reserved characters percent-encode on the wire (the after cell's
    // encoding discipline applies to every supplied param).
    await adapter.read("sess-1", { cursor: "st-abc:def" });
    expect((fetchImpl.mock.calls[4][0] as string)).toMatch(/[?&]cursor=st-abc%3Adef(&|$)/);
  });

  it("clamps an out-of-bound tail to the contract's 1-500 window with the 200 default; the window boundaries pass through; non-integers clamp too", async () => {
    const fetchImpl = pageFetch(apiPage());
    const adapter = adapterWith(fetchImpl);
    // The PINNED consts (gate round: the hardcoded literals duplicated
    // them; a window change would silently break this cell's meaning).
    const tailRe = (n: number) => new RegExp(`[?&]tail=${n}(&|$)`);
    await adapter.read("sess-1", { tail: TAIL_MAX + 1 });
    expect((fetchImpl.mock.calls[0][0] as string)).toMatch(tailRe(TAIL_DEFAULT));
    await adapter.read("sess-1", { tail: 0 });
    expect((fetchImpl.mock.calls[1][0] as string)).toMatch(tailRe(TAIL_DEFAULT));
    await adapter.read("sess-1", { tail: TAIL_MIN });
    expect((fetchImpl.mock.calls[2][0] as string)).toMatch(tailRe(TAIL_MIN));
    await adapter.read("sess-1", { tail: TAIL_MAX });
    expect((fetchImpl.mock.calls[3][0] as string)).toMatch(tailRe(TAIL_MAX));
    // Non-integer tails are not integers — the clamp falls to the default.
    await adapter.read("sess-1", { tail: 1.5 });
    expect((fetchImpl.mock.calls[4][0] as string)).toMatch(tailRe(TAIL_DEFAULT));
    await adapter.read("sess-1", { tail: Number.NaN });
    expect((fetchImpl.mock.calls[5][0] as string)).toMatch(tailRe(TAIL_DEFAULT));
    // An explicitly-undefined tail takes the documented default too.
    await adapter.read("sess-1", { tail: undefined });
    expect((fetchImpl.mock.calls[6][0] as string)).toMatch(tailRe(TAIL_DEFAULT));
    // A NEGATIVE integer clamps to the default (gate round: 0 was probed,
    // -5 was not — a sign-flipped comparison would pass 0 and fail -5).
    await adapter.read("sess-1", { tail: -5 });
    expect((fetchImpl.mock.calls[7][0] as string)).toMatch(tailRe(TAIL_DEFAULT));
  });

  it("the malformed-page guard: events not an array, or a missing session_id, fails the whole read closed (gate round — previously unprobed)", async () => {
    const noEvents = pageFetch(apiPage({ events: "not-an-array" }));
    const noEventsResult = await readWith(noEvents);
    expect(noEventsResult.status).toBe("unavailable");
    expect(noEventsResult.message).toContain(MALFORMED_PAGE_MESSAGE);
    const noSession = pageFetch(apiPage({ session_id: undefined }));
    const noSessionResult = await readWith(noSession);
    expect(noSessionResult.status).toBe("unavailable");
    expect(noSessionResult.message).toContain(MALFORMED_PAGE_MESSAGE);
    // The EMPTY-state half (gate HIGH): the guard runs BEFORE the empty
    // branch — an empty page without the echo field is malformed, never an
    // echo-less empty result.
    const emptyNoSession = pageFetch(apiPage({ state: "empty", events: [], session_id: undefined }));
    const emptyNoSessionResult = await readWith(emptyNoSession);
    expect(emptyNoSessionResult.status).toBe("unavailable");
    expect(emptyNoSessionResult.message).toContain(MALFORMED_PAGE_MESSAGE);
  });

  it("a 200 body that is a JSON ARRAY is the malformed-page state (typeof [] === 'object' — the near-miss the guard must reject)", async () => {
    const fetchImpl = vi.fn(async (_url: string, _init?: RequestInit) => jsonResponse([1, 2, 3]));
    const result = await readWith(fetchImpl);
    expect(result.status).toBe("unavailable");
    expect(result.message).toContain(MALFORMED_PAGE_MESSAGE);
  });

  it("a 200 body that is any NON-OBJECT SCALAR is the malformed-page state (OCR round, #447 review: only literal null and the array were probed — a guard narrowed to those two would pass every other cell)", async () => {
    // A JSON string, a number and a boolean: all valid JSON, none a
    // SessionTranscriptPage — the typeof-body guard must reject each.
    for (const scalar of ["not-a-page", 42, true]) {
      const fetchImpl = vi.fn(async (_url: string, _init?: RequestInit) => jsonResponse(scalar));
      const result = await readWith(fetchImpl);
      expect(result.status).toBe("unavailable");
      expect(result.message).toContain(MALFORMED_PAGE_MESSAGE);
    }
  });

  it("a 200 body of literal JSON null is the malformed-page state, never the unreachable misreport (gate round)", async () => {
    const fetchImpl = vi.fn(async (_url: string, _init?: RequestInit) => jsonResponse(null));
    const result = await readWith(fetchImpl);
    expect(result.status).toBe("unavailable");
    expect(result.message).toContain(MALFORMED_PAGE_MESSAGE);
    expect(result.message).not.toContain("could not be reached");
  });

  it("an EMPTY session id still issues the read (the spec requires a non-empty exact sessionID and the SERVER enforces it — the adapter's own echo check fails it closed; no client-side pre-validation the spec does not define)", async () => {
    const fetchImpl = pageFetch(apiPage({ session_id: "" }));
    const adapter = adapterWith(fetchImpl);
    const result = await adapter.read("");
    // The read FIRED with the empty path segment; the adapter's own
    // nonEmptyString rejects the EMPTY echo — the malformed-page state,
    // failing closed at the adapter (there is no orchestrator-level echo
    // check to defer to; the single boundary is right here).
    expect((fetchImpl.mock.calls[0][0] as string).startsWith(expectedReadUrl("") + "?")).toBe(true);
    // The ADAPTER fails the empty echo closed (the malformed-page state —
    // nonEmptyString rejects the empty session_id): the honest outcome at
    // every layer, never a silent success.
    expect(result.status).toBe("unavailable");
    expect(result.message).toContain(MALFORMED_PAGE_MESSAGE);
  });

  it("a state of __proto__ resolves to unavailable (the null-prototype map closes the prototype-chain lookup — gate HIGH)", async () => {
    const fetchImpl = pageFetch(apiPage({ state: "__proto__" }));
    const result = await readWith(fetchImpl);
    expect(result.status).toBe("unavailable");
    expect(result.message).toContain("unknown state");
  });

  it("an empty token omits the Authorization header; a non-empty token attaches it (the documented boundary, gate finding)", async () => {
    const empty = pageFetch(apiPage());
    const emptyAdapter = createSessionTranscriptAdapter({ fetchImpl: empty as unknown as typeof fetch, getToken: () => "" });
    await emptyAdapter.read("sess-1");
    expect((empty.mock.calls[0][1]?.headers as Record<string, string>).Authorization).toBeUndefined();
    const present = pageFetch(apiPage());
    const presentAdapter = createSessionTranscriptAdapter({ fetchImpl: present as unknown as typeof fetch, getToken: () => "token-1" });
    await presentAdapter.read("sess-1");
    expect((present.mock.calls[0][1]?.headers as Record<string, string>).Authorization).toBe("Bearer token-1");
    // The sanitization guards (gate round): a token carrying FORBIDDEN
    // HEADER CHARACTERS (CR/LF — injection) is OMITTED like the empty
    // token; a non-string truthy value likewise.
    const injected = pageFetch(apiPage());
    const injectedAdapter = createSessionTranscriptAdapter({ fetchImpl: injected as unknown as typeof fetch, getToken: () => "tok\r\nHost: evil" });
    await injectedAdapter.read("sess-1");
    expect((injected.mock.calls[0][1]?.headers as Record<string, string>).Authorization).toBeUndefined();
    const nonString = pageFetch(apiPage());
    const nonStringAdapter = createSessionTranscriptAdapter({ fetchImpl: nonString as unknown as typeof fetch, getToken: () => 42 as unknown as string });
    await nonStringAdapter.read("sess-1");
    expect((nonString.mock.calls[0][1]?.headers as Record<string, string>).Authorization).toBeUndefined();
    // The gate's remaining boundary shapes (gate round): SPACE and TAB are
    // inside the sanitizer's rejection class (outside [\x21-\x7E]) — a
    // leading-space token must not smuggle past.
    const spaced = pageFetch(apiPage());
    const spacedAdapter = createSessionTranscriptAdapter({ fetchImpl: spaced as unknown as typeof fetch, getToken: () => " token-1" });
    await spacedAdapter.read("sess-1");
    expect((spaced.mock.calls[0][1]?.headers as Record<string, string>).Authorization).toBeUndefined();
    const tabbed = pageFetch(apiPage());
    const tabbedAdapter = createSessionTranscriptAdapter({ fetchImpl: tabbed as unknown as typeof fetch, getToken: () => "tok\ttoken" });
    await tabbedAdapter.read("sess-1");
    expect((tabbed.mock.calls[0][1]?.headers as Record<string, string>).Authorization).toBeUndefined();
    // And the accepted boundary: a printable-ASCII token with punctuation
    // passes through verbatim.
    const punctuated = pageFetch(apiPage());
    const punctuatedAdapter = createSessionTranscriptAdapter({ fetchImpl: punctuated as unknown as typeof fetch, getToken: () => "tok.1234567890-~!$*()_+" });
    await punctuatedAdapter.read("sess-1");
    expect((punctuated.mock.calls[0][1]?.headers as Record<string, string>).Authorization).toBe("Bearer tok.1234567890-~!$*()_+");
  });

  it("composes the path segment for the exact session ID and attaches a Bearer token (AC-6)", async () => {
    const fetchImpl = pageFetch(apiPage());
    const adapter = adapterWith(fetchImpl, () => "token-1");
    await adapter.read("sess-1");
    expect((fetchImpl.mock.calls[0][0] as string).startsWith(expectedReadUrl("sess-1") + "?")).toBe(true);
    expect((fetchImpl.mock.calls[0][1]?.headers as Record<string, string>).Authorization).toBe("Bearer token-1");
    // A RESERVED-CHARACTER id is percent-encoded by openapi-fetch's path
    // serializer (gate round: every other URL assertion used the
    // unreserved "sess-1", which cannot distinguish raw substitution from
    // encoding — and after the double-encoding fix, this pins the SINGLE
    // encoding: '/' lands as %2F, never %252F).
    const reserved = pageFetch(apiPage());
    const reservedAdapter = adapterWith(reserved, () => "token-1");
    await reservedAdapter.read("sess/1 x");
    const reservedUrl = reserved.mock.calls[0][0] as string;
    expect(reservedUrl.startsWith(expectedReadUrl("sess/1 x") + "?")).toBe(true);
    expect(reservedUrl).not.toContain("%252F");
  });
});

describe("UT-CONSOLE-402-002: fail-closed state rendering — every ConsoleReadState × completeness × status has an outcome (AC-2, round-1 finding 3/6)", () => {
  it("200 empty + zero events + complete renders zero-delta, never an empty transcript stand-in", async () => {
    const fetchImpl = pageFetch(apiPage({ state: "empty", events: [] }));
    const result = await readWith(fetchImpl);
    expect(result.status).toBe("empty");
    expect(result.events).toBeUndefined();
    // The pinned message composes from the adapter's exported constant
    // (gate round: the hardcoded user-facing string duplicated it).
    expect(result.message).toBe(EMPTY_RESULT_MESSAGE);
  });

  it("partial/stale with ZERO events and complete completeness is a malformed page (gate round: the boundary was unprobed — the never-emitted states still need their event-count pairing validated)", async () => {
    for (const state of ["partial", "stale"] as const) {
      const fetchImpl = pageFetch(apiPage({ state, events: [] }));
      const result = await readWith(fetchImpl);
      expect(result.status).toBe("unavailable");
      expect(result.message).toContain(MALFORMED_PAGE_MESSAGE);
    }
  });

  it("success with zero events is a malformed page ⇒ whole-read unavailable (AC-2: never empty-but-successful)", async () => {
    const fetchImpl = pageFetch(apiPage({ events: [] }));
    const result = await readWith(fetchImpl);
    expect(result.status).toBe("unavailable");
    // The MESSAGE names the cause (gate round: status-only assertions
    // pass for any unavailable path — the message discriminates).
    expect(result.message).toContain(MALFORMED_PAGE_MESSAGE);
    // The TRUNCATED half of the zero-events boundary (gate round): a cut
    // that removed EVERY event is as malformed as a complete zero — the
    // pairing check runs before per-event validation in BOTH cases.
    const truncatedEmpty = pageFetch(apiPage({ completeness: "truncated", events: [] }));
    const truncatedEmptyResult = await readWith(truncatedEmpty);
    expect(truncatedEmptyResult.status).toBe("unavailable");
    expect(truncatedEmptyResult.message).toContain(MALFORMED_PAGE_MESSAGE);
  });

  it("empty with one event is a malformed page ⇒ whole-read unavailable", async () => {
    const fetchImpl = pageFetch(apiPage({ state: "empty" }));
    const result = await readWith(fetchImpl);
    expect(result.status).toBe("unavailable");
    expect(result.message).toContain(MALFORMED_PAGE_MESSAGE);
  });

  it("empty + truncated is an inconsistent pairing ⇒ whole-read unavailable (round-3 nit: nothing satisfying the floor was cut)", async () => {
    const fetchImpl = pageFetch(apiPage({ state: "empty", events: [], completeness: "truncated" }));
    const result = await readWith(fetchImpl);
    expect(result.status).toBe("unavailable");
    expect(result.message).toContain(MALFORMED_PAGE_MESSAGE);
  });

  it("partial/stale + truncated is the same inconsistent pairing ⇒ whole-read unavailable (pairing symmetry — gate round: unprobed)", async () => {
    // apiPage() carries one event; partial/stale states are never-emitted
    // but the adapter maps them — with completeness truncated they are as
    // inconsistent as empty + truncated (no paging semantics).
    const partialTrunc = pageFetch(apiPage({ state: "partial", completeness: "truncated" }));
    const partialTruncResult = await readWith(partialTrunc);
    expect(partialTruncResult.status).toBe("unavailable");
    expect(partialTruncResult.message).toContain(MALFORMED_PAGE_MESSAGE);
    const staleTrunc = pageFetch(apiPage({ state: "stale", completeness: "truncated" }));
    const staleTruncResult = await readWith(staleTrunc);
    expect(staleTruncResult.status).toBe("unavailable");
    expect(staleTruncResult.message).toContain(MALFORMED_PAGE_MESSAGE);
  });

  it("a 200 body with state ENTIRELY ABSENT is the unknown-state rejection (gate round: the state-present-but-invalid cell existed, the absent branch did not)", async () => {
    const fetchImpl = pageFetch({ ...apiPage(), state: undefined });
    const result = await readWith(fetchImpl);
    expect(result.status).toBe("unavailable");
    expect(result.message).toContain("unknown state");
  });

  it("completeness absent or outside {complete, truncated} ⇒ whole-read unavailable (AC-3 depends on this validation)", async () => {
    const absent = pageFetch(apiPage({ completeness: undefined }));
    const absentResult = await readWith(absent);
    expect(absentResult.status).toBe("unavailable");
    // The MESSAGE names the cause (gate round: status-only passes for any
    // unavailable path).
    expect(absentResult.message).toContain("invalid completeness");
    const invalid = pageFetch(apiPage({ completeness: "partial" }));
    const invalidResult = await readWith(invalid);
    expect(invalidResult.status).toBe("unavailable");
    expect(invalidResult.message).toContain("invalid completeness");
  });

  it("partial and stale, if emitted despite the never-emitted note, map to the incomplete statuses, never silently to success (round-1 finding 6)", async () => {
    const partial = pageFetch(apiPage({ state: "partial" }));
    const partialResult = await readWith(partial);
    expect(partialResult.status).toBe("partial");
    expect(partialResult.completeness).toBe("complete");
    // The MESSAGE carries the incomplete-page state (gate round: status and
    // completeness alone pass for any mapped shape); the ECHOED sessionId
    // is carried too (OCR round: the partial/stale mapping is a page-level
    // success — the echo check covers these statuses as well).
    expect(partialResult.message).toContain("incomplete page");
    expect(partialResult.sessionId).toBe("sess-1");
    const stale = pageFetch(apiPage({ state: "stale" }));
    const staleResult = await readWith(stale);
    expect(staleResult.status).toBe("stale");
    // BOTH never-emitted states carry their completeness (gate round: the
    // stale half of the assertion was missing).
    expect(staleResult.completeness).toBe("complete");
    expect(staleResult.message).toContain("incomplete page");
  });

  it("a CONSISTENT truncated page (ready + truncated + events) is the honest ready-with-cut (gate round: only the inconsistent pairings were probed)", async () => {
    // The adapter carries the cut through (completeness truncated, events
    // present); the ORCHESTRATOR's exact-key stitch and the truncated note
    // own the downstream semantics.
    const fetchImpl = pageFetch(apiPage({
      completeness: "truncated",
      events: [{ ...apiEvent, message_id: "mid-cut", text: "recorded turn past the window cut" }],
    }));
    const result = await readWith(fetchImpl);
    expect(result.status).toBe("ready");
    expect(result.completeness).toBe("truncated");
    expect(result.events).toHaveLength(1);
    expect(result.events![0]!.messageId).toBe("mid-cut");
  });

  it("an unknown state ⇒ unavailable (audit-adapter:162 precedent)", async () => {
    const fetchImpl = pageFetch(apiPage({ state: "loading" }));
    const result = await readWith(fetchImpl);
    expect(result.status).toBe("unavailable");
    // The MESSAGE names the cause (gate round: status-only passes for any
    // unavailable path).
    expect(result.message).toContain("unknown state");
    // The WIRE-LABEL near-miss (gate round): the INTERNAL status name
    // "missing" is NOT a wire label — a 200 page carrying it fails closed
    // as unknown exactly like any other non-contract value.
    const internalLabel = pageFetch(apiPage({ state: "missing" }));
    const internalLabelResult = await readWith(internalLabel);
    expect(internalLabelResult.status).toBe("unavailable");
    expect(internalLabelResult.message).toContain("unknown state");
  });

  it("state-only envelopes keep their honest labels: 403 forbidden, 404 not_found ⇒ missing, 503 unavailable with the heuristic retry flag (AC-2, AC-7)", async () => {
    const forbidden = vi.fn(async (_url: string, _init?: RequestInit) => jsonResponse({ type: "about:blank", title: "Forbidden", status: 403, state: "forbidden", message: "SAR denial" }, 403));
    const forbiddenResult = await readWith(forbidden);
    expect(forbiddenResult.status).toBe("forbidden");
    // The envelope's own message wins when present.
    expect(forbiddenResult.message).toBe("SAR denial");

    const missing = vi.fn(async (_url: string, _init?: RequestInit) => jsonResponse({ state: "not_found", message: "session was retained away" }, 404));
    const missingResult = await readWith(missing);
    expect(missingResult.status).toBe("missing");
    expect(missingResult.message).toBe("session was retained away");
    // The FALLBACK half of the 404 precedence (gate round): a state-only
    // not_found envelope carries the pinned fallback message.
    const missingBare = vi.fn(async (_url: string, _init?: RequestInit) => jsonResponse({ state: "not_found" }, 404));
    const missingBareResult = await readWith(missingBare);
    expect(missingBareResult.status).toBe("missing");
    expect(missingBareResult.message).toBe(MISSING_FALLBACK_MESSAGE);
    // The TRIM-GATED fallback boundary (OCR round): a whitespace-only 404
    // envelope message is as empty as an absent one — the fallback wins,
    // never a blank rendering.
    const missingBlank = vi.fn(async (_url: string, _init?: RequestInit) => jsonResponse({ state: "not_found", message: "   " }, 404));
    const missingBlankResult = await readWith(missingBlank);
    expect(missingBlankResult.status).toBe("missing");
    expect(missingBlankResult.message).toBe(MISSING_FALLBACK_MESSAGE);
    // The STATE-mismatch boundary (OCR round): a 404 envelope whose state
    // is NOT not_found is an undeployed-endpoint response, never a missing
    // session — the not_found discrimination is exact.
    const wrongState404 = vi.fn(async (_url: string, _init?: RequestInit) => jsonResponse({ state: "unavailable" }, 404));
    const wrongState404Result = await readWith(wrongState404);
    expect(wrongState404Result.status).toBe("unavailable");
    expect(wrongState404Result.message).toContain("not available in this deployment");

    const budget = vi.fn(async (_url: string, _init?: RequestInit) => jsonResponse({ type: "about:blank", title: "Service Unavailable", status: 503, state: "unavailable", message: "budget guard fired" }, 503));
    const budgetResult = await readWith(budget);
    expect(budgetResult.status).toBe("unavailable");
    expect(budgetResult.mayRetryWithSmallerTail).toBe(true);
    // The BARE fallback (OCR round): a state-only 503 envelope (no message,
    // no title) carries the pinned UNAVAILABLE_MESSAGE — composed from the
    // exported constant.
    const bare503 = vi.fn(async (_url: string, _init?: RequestInit) => jsonResponse({ state: "unavailable" }, 503));
    const bare503Result = await readWith(bare503);
    expect(bare503Result.status).toBe("unavailable");
    expect(bare503Result.message).toBe(UNAVAILABLE_MESSAGE);
    // The envelope's message is carried through (gate finding: asserted).
    expect(budgetResult.message).toBe("budget guard fired");
    // The trim gate's precedence boundary (gate round): a WHITESPACE-ONLY
    // envelope message is as empty as an absent one — the precedence falls
    // to the title (nonEmptyString is trim-gated, never a blank rendering).
    const blankMessage = vi.fn(async (_url: string, _init?: RequestInit) => jsonResponse({ type: "about:blank", title: "Service Unavailable", status: 503, state: "unavailable", message: "   " }, 503));
    const blankMessageResult = await readWith(blankMessage);
    expect(blankMessageResult.status).toBe("unavailable");
    expect(blankMessageResult.message).toBe("Service Unavailable");
  });

  it("the GENERIC non-ok fallback (gate round): any other status reports the honest unavailable with the code — never a misclassified state", async () => {
    const teapot = vi.fn(async (_url: string, _init?: RequestInit) => jsonResponse({ type: "about:blank", title: "Teapot", status: 418 }, 418));
    const teapotResult = await readWith(teapot);
    expect(teapotResult.status).toBe("unavailable");
    // Composed from the adapter's exported helper (OCR round, #447 review:
    // the hand-built literal broke the file's own "no test hand-builds the
    // user-facing string" convention every other pinned constant follows).
    expect(teapotResult.message).toBe(genericUnavailableMessage(418));
    expect(teapotResult.mayRetryWithSmallerTail).toBeFalsy();
  });

  it("a non-envelope 404 is an undeployed endpoint, not a missing session (audit-adapter:208-216 pattern)", async () => {
    const fetchImpl = vi.fn(async (_url: string, _init?: RequestInit) => jsonResponse({ type: "about:blank", title: "Not Found", status: 404, detail: "no route" }, 404));
    const result = await readWith(fetchImpl);
    expect(result.status).toBe("unavailable");
    expect(result.mayRetryWithSmallerTail).toBeUndefined();
  });

  it("401 maps to forbidden through the four-step message precedence: envelope message, ProblemDetail detail, title, then the fallback (audit-adapter:296 precedent)", async () => {
    const fromMessage = vi.fn(async (_url: string, _init?: RequestInit) => jsonResponse({ type: "about:blank", title: "Unauthorized", status: 401, state: "forbidden", message: "session expired" }, 401));
    expect((await readWith(fromMessage)).message).toBe("session expired");
    const fromDetail = vi.fn(async (_url: string, _init?: RequestInit) => jsonResponse({ type: "about:blank", title: "Unauthorized", status: 401, detail: "token rejected" }, 401));
    expect((await readWith(fromDetail)).message).toBe("token rejected");
    const fromTitle = vi.fn(async (_url: string, _init?: RequestInit) => jsonResponse({ type: "about:blank", title: "Unauthorized", status: 401 }, 401));
    expect((await readWith(fromTitle)).message).toBe("Unauthorized");
    const bare = vi.fn(async (_url: string, _init?: RequestInit) => jsonResponse({}, 401));
    const bareResult = await readWith(bare);
    expect(bareResult.status).toBe("forbidden");
    // Composed from the adapter's pinned constant (gate round: the
    // hand-built literal duplicated the user-facing string).
    expect(bareResult.message).toContain(AUTH_REQUIRED_MESSAGE);
  });

  it("the 403 handler shares the same precedence (envelope message, detail, title, then the fallback)", async () => {
    const fromDetail = vi.fn(async (_url: string, _init?: RequestInit) => jsonResponse({ type: "about:blank", title: "Forbidden", status: 403, detail: "capability revoked" }, 403));
    expect((await readWith(fromDetail)).message).toBe("capability revoked");
    // Title wins when no message/detail (gate round: the cell name claimed
    // four steps but probed one).
    const fromTitle = vi.fn(async (_url: string, _init?: RequestInit) => jsonResponse({ type: "about:blank", title: "SAR denial", status: 403 }, 403));
    expect((await readWith(fromTitle)).message).toBe("SAR denial");
    // The pinned fallback when nothing is present.
    const bare403 = vi.fn(async (_url: string, _init?: RequestInit) => jsonResponse({}, 403));
    const bare403Result = await readWith(bare403);
    expect(bare403Result.status).toBe("forbidden");
    expect(bare403Result.message).toBe(FORBIDDEN_FALLBACK_MESSAGE);
  });

  it("a 200 body carrying a state-only label is a contract violation rejected closed (the former defensive branch, fixed in-scope)", async () => {
    const fetchImpl = pageFetch(apiPage({ state: "forbidden", events: [], completeness: undefined }));
    const result = await readWith(fetchImpl);
    expect(result.status).toBe("unavailable");
    expect(result.message).toContain("state-only label");
    // The rejection set's OTHER members (gate round: only "forbidden" was
    // probed; the set is forbidden/unavailable/missing and the events
    // presence must not legitimize any of them).
    const unavailableLabel = pageFetch(apiPage({ state: "unavailable" }));
    const unavailableResult = await readWith(unavailableLabel);
    expect(unavailableResult.status).toBe("unavailable");
    expect(unavailableResult.message).toContain("state-only label");
    const missingLabel = pageFetch(apiPage({ state: "not_found" }));
    const missingResult = await readWith(missingLabel);
    expect(missingResult.status).toBe("unavailable");
    expect(missingResult.message).toContain("state-only label");
  });

  it("a 400 problem+json carries the honest rejection detail; a rejecting token provider stays a forbidden, never an unhandled rejection", async () => {
    const bad = vi.fn(async (_url: string, _init?: RequestInit) => jsonResponse({ type: "about:blank", title: "Bad Request", status: 400, detail: "duplicated query parameter" }, 400));
    const badResult = await readWith(bad);
    expect(badResult.status).toBe("unavailable");
    expect(badResult.message).toContain("duplicated query parameter");

    // Three rejection paths, each probed directly (gate finding: the
    // original cell installed a rejecting fetchImpl that never ran — the
    // sync-throwing getToken short-circuited it).
    const rejectingFetch = vi.fn(async () => Promise.reject(new Error("network gone")));
    const syncThrowAdapter = createSessionTranscriptAdapter({ fetchImpl: rejectingFetch as unknown as typeof fetch, getToken: () => { throw new Error("idp down"); } });
    expect((await syncThrowAdapter.read("sess-1")).status).toBe("forbidden");
    const asyncRejectAdapter = createSessionTranscriptAdapter({ fetchImpl: rejectingFetch as unknown as typeof fetch, getToken: async () => { throw new Error("idp down"); } });
    expect((await asyncRejectAdapter.read("sess-1")).status).toBe("forbidden");
    // The transport rejection itself is the honest unreachable state — NOT
    // a timeout and NOT an abort (the sentinel keeps the three distinct).
    const transportResult = await createSessionTranscriptAdapter({ fetchImpl: rejectingFetch as unknown as typeof fetch }).read("sess-1");
    expect(transportResult.status).toBe("unavailable");
    expect(transportResult.message).toContain("could not be reached");
    expect(transportResult.message).not.toContain("timed out");
    expect(transportResult.message).not.toContain("aborted");
  });

  it("the after param: undefined omits it, an EMPTY STRING is sent (the server's honest 400), a value is URL-encoded (gate round)", async () => {
    const fetchImpl = pageFetch(apiPage());
    const adapter = adapterWith(fetchImpl);
    await adapter.read("sess-1", {});
    expect((fetchImpl.mock.calls[0][0] as string)).not.toContain("after=");
    await adapter.read("sess-1", { after: "" });
    // The EMPTY string is SENT with an EMPTY value (gate round: the loose
    // /[?&]after=/ also matched a non-empty value; pin the empty boundary).
    expect((fetchImpl.mock.calls[1][0] as string)).toMatch(/[?&]after=(&|$)/);
    await adapter.read("sess-1", { after: "2026-12-21T09:00:00Z" });
    expect((fetchImpl.mock.calls[2][0] as string)).toMatch(/[?&]after=2026-12-21T09%3A00%3A00Z(&|$)/);
    // Encoding breadth (gate round: only ':' was pinned): space, ampersand
    // and equals must be encoded — a raw '&' would INJECT a query param.
    await adapter.read("sess-1", { after: "a b&c=d" });
    expect((fetchImpl.mock.calls[3][0] as string)).toMatch(/[?&]after=a%20b%26c%3Dd(&|$)/);
  });

  it("the token race: an outer ABORT during acquisition rejects immediately with the aborted message; a STALLED token falls to the deadline (gate round — both paths now exercised)", async () => {
    // Abort path: the token never resolves; the outer signal aborts.
    const neverToken = () => new Promise<string>(() => {});
    const fetchImpl = vi.fn(async () => jsonResponse(apiPage()));
    const adapter = createSessionTranscriptAdapter({ fetchImpl: fetchImpl as unknown as typeof fetch, getToken: neverToken });
    const controller = new AbortController();
    const pending = adapter.read("sess-1", { signal: controller.signal });
    await new Promise((r) => setTimeout(r, 0));
    controller.abort();
    const aborted = await pending;
    expect(aborted.status).toBe("unavailable");
    expect(aborted.message).toContain("aborted");

    // Deadline path: the token stalls; the budget fires the honest timeout.
    const shortAdapter = createSessionTranscriptAdapter({
      fetchImpl: fetchImpl as unknown as typeof fetch,
      getToken: neverToken,
      timeoutMs: 20,
    });
    const timedOut = await shortAdapter.read("sess-1");
    expect(timedOut.status).toBe("unavailable");
    expect(timedOut.message).toContain("timed out");
    // The transport never fired in either path.
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("the budget clamp: NaN/Infinity/zero/negative degrade to the 10s default; a finite positive value passes through (gate round)", async () => {
    vi.useFakeTimers();
    try {
      for (const bad of [Number.NaN, Number.POSITIVE_INFINITY, 0, -5]) {
        const fetchImpl = vi.fn(async (_url: string, _init?: RequestInit) => new Promise<Response>(() => {}));
        const adapter = createSessionTranscriptAdapter({ fetchImpl: fetchImpl as unknown as typeof fetch, timeoutMs: bad });
        const pending = adapter.read("sess-1");
        // At 1ms the read must STILL be pending — the OBSERVABLE outcome
        // (gate finding: timer counts are implementation details): a
        // clamped-to-1ms budget would have settled by now.
        // Pin the clamp in two steps. STEP 1 (after 1ms total): the
        // transport FIRED (fetchImpl called — a pre-read abort would have
        // skipped it) AND the read is still pending — a 1ms-clamped budget
        // would have settled (the call assertion alone proves nothing).
        // The pending-probe is a REAL race (gate HIGH: the previous
        // `Promise.race([pending.then(...), Promise.resolve("pending")])`
        // was VACUOUS — the already-resolved arm always wins the race
        // before pending's then can run, so it returned "pending" even for
        // a settled read): the microtask-scheduled arm loses ONLY if
        // pending settled first.
        // STEP 2 (the remaining default minus the elapsed 1ms): the FULL
        // default budget fires the honest timeout (gate round: the split
        // composes from the exported constant — the hand-built 1/9_999
        // arithmetic duplicated the pinned default).
        await vi.advanceTimersByTimeAsync(1);
        expect(fetchImpl).toHaveBeenCalledTimes(1);
        const after1ms = await Promise.race([
          pending.then(() => "resolved" as const),
          new Promise<"pending">((resolve) => queueMicrotask(() => resolve("pending"))),
        ]);
        expect(after1ms).toBe("pending");
        await vi.advanceTimersByTimeAsync(DEFAULT_TRANSCRIPT_TIMEOUT_MS - 1);
        const settledResult = await pending;
        expect(settledResult.status).toBe("unavailable");
        expect(settledResult.message).toContain("timed out");
      }
      const passthrough = pageFetch(apiPage());
      const adapter = createSessionTranscriptAdapter({ fetchImpl: passthrough as unknown as typeof fetch, timeoutMs: 25 });
      const result = await adapter.read("sess-1");
      expect(result.status).toBe("ready");
    } finally {
      vi.useRealTimers();
    }
  });

  it("a non-JSON success body is the honest non-JSON state — the MESSAGE pins the path, not just the status (AC-6 fail-closed)", async () => {
    const fetchImpl = vi.fn(async (_url: string, _init?: RequestInit) => new Response("<html>proxy error</html>", { status: 200, headers: { "content-type": "text/html" } }));
    const result = await readWith(fetchImpl);
    expect(result.status).toBe("unavailable");
    // The parse-error path, NOT the unknown-state or unreachable path.
    expect(result.message).toContain("non-JSON response");
    expect(result.message).not.toContain("unknown state");
    expect(result.message).not.toContain("could not be reached");
  });
});

describe("UT-CONSOLE-402-003: per-event structural validation — the D5 third case is the only per-event failure (AC-6)", () => {
  it("a duplicate message_id within one response fails the whole read visibly (only reachable by contract violation — which is why it fails rather than dedupes)", async () => {
    const fetchImpl = pageFetch(apiPage({
      events: [apiEvent, { ...apiEvent, time: "2026-12-21T10:01:00Z" }],
    }));
    const result = await readWith(fetchImpl);
    expect(result.status).toBe("unavailable");
    // The per-event failure class, not a page-level one (gate round).
    expect(result.message).toContain("malformed event");
  });

  it("a missing required field fails the whole read, never a row drop", async () => {
    const fetchImpl = pageFetch(apiPage({
      events: [{ ...apiEvent, invocation_id: undefined }],
    }));
    const result = await readWith(fetchImpl);
    expect(result.status).toBe("unavailable");
    expect(result.message).toContain("malformed event");
  });

  it("the per-event TYPE matrix: NON-STRING author/kind/text fail the whole read (gate round: only the missing-field half was probed)", async () => {
    for (const [field, value] of [["author", 42], ["kind", 42], ["text", 42]] as const) {
      const fetchImpl = pageFetch(apiPage({
        events: [{ ...apiEvent, [field]: value }],
      }));
      const typeResult = await readWith(fetchImpl);
      expect(typeResult.status).toBe("unavailable");
      expect(typeResult.message).toContain("malformed event");
    }
  });

  it("a NULL or SCALAR ELEMENT in the events array fails the whole read as a malformed event (OCR round, #447 review: dereferencing a non-object element throws into mapPage's catch — correct, but unprobed; a future refactor that type-narrows before dereferencing would silently pass)", async () => {
    for (const badElement of [null, "x"]) {
      const fetchImpl = pageFetch(apiPage({ events: [badElement] }));
      const result = await readWith(fetchImpl);
      expect(result.status).toBe("unavailable");
      expect(result.message).toContain("malformed event");
    }
  });

  it("the IDENTITY fields' trim gate (gate round): a whitespace-only message_id or invocation_id is as unkeyable as an empty one", async () => {
    // mapEvent is deliberately STRICTER than the schema here (message_id
    // carries minLength: 1 in the PINNED spec — an empty id is a contract
    // violation; invocation_id has no minLength and the D5 disposition
    // pins it strict; the trim gate is the deliberate stricter layer for
    // BOTH because minLength counts characters — a whitespace-only id
    // passes the spec but is as unkeyable as an empty one).
    for (const field of ["message_id", "invocation_id"] as const) {
      const fetchImpl = pageFetch(apiPage({
        events: [{ ...apiEvent, [field]: "   " }],
      }));
      const blankResult = await readWith(fetchImpl);
      expect(blankResult.status).toBe("unavailable");
      expect(blankResult.message).toContain("malformed event");
    }
  });

  it("an unparseable time fails the whole read (orderability is load-bearing for the seam marker)", async () => {
    const fetchImpl = pageFetch(apiPage({
      events: [{ ...apiEvent, time: "not-a-timestamp" }],
    }));
    const result = await readWith(fetchImpl);
    expect(result.status).toBe("unavailable");
    expect(result.message).toContain("malformed event");
  });

  it("RFC3339 near-misses a Date.parse ACCEPTS still fail the read (cross-seam: the adapter enforces the SAME full predicate as the store — gate round)", async () => {
    // Date.parse accepts all three; the FULL predicate rejects them. The
    // two layers can no longer disagree.
    for (const nearMiss of ["2026-12-21", "2026", "2026-12-21T10:00:00"]) {
      const fetchImpl = pageFetch(apiPage({
        events: [{ ...apiEvent, time: nearMiss }],
      }));
      const nearMissResult = await readWith(fetchImpl);
      expect(nearMissResult.status).toBe("unavailable");
      // The per-event failure class, not a page-level one (gate round).
      expect(nearMissResult.message).toContain("malformed event");
    }
    // The INVERSE near-miss (gate round, extended by CodeRabbit): values
    // the SHAPE accepts but the FULL predicate rejects — OVERFLOWING
    // calendar/clock fields AND the NORMALIZABLE impossibility (Feb 30),
    // which the native parse silently rolls to March 2: the calendar check
    // in isValidRFC3339Timestamp rejects it (leap-year aware), so the
    // adapter never reports a ready with a wrong timeMs.
    for (const impossible of ["2026-13-45T99:99:99Z", "2026-02-30T10:00:00Z", "2023-02-29T10:00:00Z", "2026-12-21T10:60:00Z", "2026-12-21T10:00:00+25:00"]) {
      const impossibleFetch = pageFetch(apiPage({
        events: [{ ...apiEvent, time: impossible }],
      }));
      const impossibleResult = await readWith(impossibleFetch);
      expect(impossibleResult.status).toBe("unavailable");
      expect(impossibleResult.message).toContain("malformed event");
    }
    // Leap-year validity (the round-trip's other edge): 2024-02-29 is a
    // REAL date and passes the FULL predicate.
    const leapFetch = pageFetch(apiPage({
      events: [{ ...apiEvent, time: "2024-02-29T10:00:00Z" }],
    }));
    const leapResult = await readWith(leapFetch);
    expect(leapResult.status).toBe("ready");
    // The family pattern's accepted permissive forms pass (probed
    // positively — the space separator and lowercase z).
    for (const accepted of ["2026-12-21 10:00:00Z", "2026-12-21T10:00:00z"]) {
      const fetchImpl = pageFetch(apiPage({
        events: [{ ...apiEvent, time: accepted }],
      }));
      const acceptedResult = await readWith(fetchImpl);
      expect(acceptedResult.status).toBe("ready");
      // The events CAME THROUGH (gate round: status-only could not tell a
      // mapping from a silent drop).
      expect(acceptedResult.events).toHaveLength(1);
      // timeMs pins the NORMALIZED instant (OCR round, #447 review): both
      // permissive forms resolve to the SAME epoch as the canonical form —
      // the fix's contract (a raw-parse regression diverges here on engines
      // whose native parse rejects the permissive forms).
      expect(acceptedResult.events![0]!.timeMs).toBe(Date.parse("2026-12-21T10:00:00Z"));
    }
  });

  it("a version-drifted envelope (wrong apiVersion/kind consts) fails the whole read closed, never a silent ready (round-2 hygiene finding 1)", async () => {
    const drifted = pageFetch(apiPage({ apiVersion: "console.kubernaut.ai/v2" }));
    const driftedResult = await readWith(drifted);
    expect(driftedResult.status).toBe("unavailable");
    // The MESSAGE names the cause (gate round): the envelope, not a state.
    expect(driftedResult.message).toContain("unknown envelope");
    const wrongKind = pageFetch(apiPage({ kind: "SomethingElse" }));
    const wrongKindResult = await readWith(wrongKind);
    expect(wrongKindResult.status).toBe("unavailable");
    expect(wrongKindResult.message).toContain("unknown envelope");
  });

  it("EMPTY-string author and kind are accepted per the schema (type string, no minLength): empty kind renders opaquely, empty author maps to the agent role", async () => {
    const fetchImpl = pageFetch(apiPage({
      events: [{ ...apiEvent, author: "", kind: "", text: "" }],
    }));
    const result = await readWith(fetchImpl);
    expect(result.status).toBe("ready");
    expect(result.events?.[0]?.author).toBe("");
    expect(result.events?.[0]?.kind).toBe("");
    expect(result.events?.[0]?.text).toBe("");
  });

  it("an unknown-but-valid message_id and kind are NOT failures — they are the new content the read exists to fetch (D5: append is the point)", async () => {
    const fetchImpl = pageFetch(apiPage({
      events: [{ ...apiEvent, message_id: "brand-new", kind: "future_kind", payload: undefined }],
    }));
    const result = await readWith(fetchImpl);
    expect(result.status).toBe("ready");
    expect(result.events?.[0]?.messageId).toBe("brand-new");
    expect(result.events?.[0]?.kind).toBe("future_kind");
    expect(result.events?.[0]?.payload).toBeUndefined();
  });
});

describe("UT-CONSOLE-402-004: one-deadline budget — a stalled success body resolves as the honest timeout; an aborted signal never starts", () => {
  it("a stalled success body resolves within the budget (whole-stack budget invariant)", async () => {
    const fetchImpl = vi.fn(async (_url: string, _init?: RequestInit) =>
      new Response(new ReadableStream({
        start(controller) {
          controller.enqueue(new TextEncoder().encode('{"state":"suc'));
          // Never closes: the body stalls.
        },
      }), { status: 200, headers: { "content-type": "application/json" } }));
    const adapter = createSessionTranscriptAdapter({ fetchImpl: fetchImpl as unknown as typeof fetch, timeoutMs: 20 });
    const result = await adapter.read("sess-1");
    expect(result.status).toBe("unavailable");
    expect(result.message).toContain("timed out");
  });

  it("an already-aborted outer signal never starts the read", async () => {
    const fetchImpl = pageFetch(apiPage());
    const adapter = adapterWith(fetchImpl);
    const controller = new AbortController();
    controller.abort();
    const result = await adapter.read("sess-1", { signal: controller.signal });
    expect(result.status).toBe("unavailable");
    expect(result.message).toContain("aborted");
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("an abort DURING the read race reports the honest aborted state (gate round: only the pre-start and token-phase aborts were probed)", async () => {
    // The transport never resolves on its own; it REJECTS on the abort
    // signal (a real transport honors init.signal — the earlier
    // never-settling mock could not surface the abort at all and the
    // probe hung to the deadline). The abort maps to the aborted state,
    // not a transport failure, not a timeout.
    const stalled = vi.fn((_url: string, init?: RequestInit) => new Promise<Response>((_, reject) => {
      init?.signal?.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")), { once: true });
    }));
    const adapter = adapterWith(stalled);
    const controller = new AbortController();
    const pending = adapter.read("sess-1", { signal: controller.signal });
    await new Promise((r) => setTimeout(r, 0));
    controller.abort();
    const result = await pending;
    expect(result.status).toBe("unavailable");
    expect(result.message).toContain("aborted");
    expect(result.message).not.toContain("timed out");
  });

  it("an abort DURING the stalled body reports the honest aborted state (gate round: the json-race abort had no probe)", async () => {
    // Headers resolve, the body stalls until the abort ERRORS the stream
    // (a real transport ties the body to the signal) — the json rejection
    // lands in the undefined-branch, which reports aborted (the deadline
    // is not involved).
    const stalledBody = vi.fn((_url: string, init?: RequestInit) =>
      Promise.resolve(new Response(new ReadableStream({
        start(streamController) {
          init?.signal?.addEventListener("abort", () => streamController.error(new DOMException("Aborted", "AbortError")), { once: true });
          streamController.enqueue(new TextEncoder().encode('{"state":"suc'));
          // Never closes: the body stalls until the abort errors it.
        },
      }), { status: 200, headers: { "content-type": "application/json" } })));
    const adapter = createSessionTranscriptAdapter({ fetchImpl: stalledBody as unknown as typeof fetch, timeoutMs: 5_000 });
    const controller = new AbortController();
    const pending = adapter.read("sess-1", { signal: controller.signal });
    await new Promise((r) => setTimeout(r, 0));
    controller.abort();
    const result = await pending;
    expect(result.status).toBe("unavailable");
    expect(result.message).toContain("aborted");
    expect(result.message).not.toContain("timed out");
  });
});
