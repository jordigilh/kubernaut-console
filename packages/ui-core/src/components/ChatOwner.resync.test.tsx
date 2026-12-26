import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import React from "react";
import * as Chat from "./ChatContainer";
import { streamA2A } from "../lib/a2a-client";
import { subscribeRRStatus } from "../lib/a2a-status-client";
import { callMcpTool } from "../lib/mcp-client";
import { deriveChatHistoryKeys, CHAT_HISTORY_MAX_MESSAGES, type ChatHistoryScope } from "../lib/chat-history-store";
import { jsonResponse, settleResync, expectedReadUrl, seedRawSnapshot, installScrollStubs, restoreScrollStubs, transcriptRouteStub } from "../lib/resync-test-utils";
import { TRANSCRIPT_API_VERSION, TRANSCRIPT_KIND, TAIL_DEFAULT, SESSION_EVENTS_PATH } from "../console/session-transcript-read";
import { RESYNC_TAIL_RETRY } from "../hooks/useChat";

// IT-CONSOLE-402-011.. — the #402 plan §4 orchestration cells. Control
// objectives: AC-6 (fail-closed), AC-12, ASVS V4. The named line-level
// defects: incremental partial persist (finding 4), the client-clock floor
// (D3), the zero-ids duplication path (round-2 N1), and the ambiguous-503
// dead end (finding 5).

vi.mock("../lib/a2a-client", async (importOriginal) => ({
  ...await importOriginal<typeof import("../lib/a2a-client")>(),
  buildStreamRequest: vi.fn((text: string, contextId?: string) => ({
    jsonrpc: "2.0" as const, id: "test", method: "message/stream", params: { message: { text, contextId } },
  })),
  streamA2A: vi.fn(),
}));
vi.mock("../lib/a2a-status-client", () => ({ subscribeRRStatus: vi.fn() }));
vi.mock("../lib/mcp-client", async (importOriginal) => ({
  ...await importOriginal<typeof import("../lib/mcp-client")>(),
  callMcpTool: vi.fn(),
}));
vi.mock("../lib/auth-notifications", () => ({
  notifyAuthLifecycleChanged: vi.fn(),
  subscribeAuthLifecycleNotifications: vi.fn(() => () => {}),
}));

const ScopedOwner = Chat.ScopedChatOwnerProvider;
const CONVERSATION = "44444444-4444-4444-8444-444444444444";
const SCOPE: ChatHistoryScope = { source: "https://af.example", principal: "issuer\u0000jane", session: "sess-a" };

interface SeedInput {
  messages?: unknown[];
  stitchingProvenance?: "bridge";
}

// Delegates to the shared seeder core (gate finding: the suites'
// near-copy seeders invited drift; the wrapper's return value is unused by
// every caller — void, not a shape nobody reads).
async function seedSnapshot(input: SeedInput = {}): Promise<void> {
  await seedRawSnapshot(SCOPE, CONVERSATION, {
    messages: input.messages ?? [
      { id: "m1", role: "user", text: "Investigate the alert", timestamp: 1 },
      { id: "m2", role: "agent", text: "Investigation summary", timestamp: 2, rrId: "fixture/rr-1", phase: "decision" },
    ],
    ...(input.stitchingProvenance ? { stitchingProvenance: input.stitchingProvenance } : {}),
  });
}

const apiEvent = (overrides: Record<string, unknown> = {}) => ({
  message_id: "mid-tail-1",
  invocation_id: "inv-1",
  author: "model",
  time: "2026-12-21T10:00:00Z",
  kind: "message",
  text: "Recorded tail turn",
  ...overrides,
});

const apiPage = (overrides: Record<string, unknown> = {}) => ({
  // The envelope consts from the adapter's pinned definitions (gate round:
  // no hand-built literal strings that could drift from the contract).
  apiVersion: TRANSCRIPT_API_VERSION,
  kind: TRANSCRIPT_KIND,
  state: "success",
  session_id: CONVERSATION,
  completeness: "complete",
  events: [apiEvent()],
  ...overrides,
});

const firstReadUrl = (): string => {
  const call = fetchMock.mock.calls[0];
  if (!call) throw new Error("no read issued");
  return call[0] as string;
};
const retryReadUrl = (): string => {
  const call = fetchMock.mock.calls[1];
  if (!call) throw new Error("no retry issued");
  return call[0] as string;
};

let fetchMock: ReturnType<typeof vi.fn<(url: string, init?: RequestInit) => Promise<Response>>>;

beforeEach(() => {
  sessionStorage.clear();
  localStorage.clear();
  // The default stream mock NEVER RESOLVES (gate round: a bare mockClear
  // kept the module factory's undefined-returning implementation — a send
  // "completed" immediately and IT-026's isStreaming premise was
  // timing-dependent). Cells override with mockImplementationOnce as needed.
  vi.mocked(streamA2A).mockReset().mockImplementation(() => new Promise(() => {}));
  vi.mocked(subscribeRRStatus).mockReset().mockImplementation(() => new Promise(() => {}));
  vi.mocked(callMcpTool).mockReset();
  installScrollStubs();
  // Route-scoped default (gate round: answering EVERY fetch with a
  // transcript page could mask stray non-transcript requests). The shared
  // stub answers the transcript route with the full apiPage() fixture,
  // ECHOING the requested session id (a wrong-session read fails the echo
  // check visibly); anything else 404s visibly. Cells override with their
  // own mockImplementation for scenario pages.
  fetchMock = vi.fn(transcriptRouteStub((id) => jsonResponse(apiPage({ session_id: id }))));
  vi.stubGlobal("fetch", fetchMock);
});

afterEach(() => {
  // cleanup() FIRST (OCR round, #447 review — sibling sweep of the
  // abandonment finding): vi.unstubAllGlobals() restored the REAL fetch
  // while components were still mounted; an effect-cleanup path touching
  // fetch during the unmount could reach the real transport. Unmount
  // first, then the unstub and mock restore, then the scroll stubs (CI
  // round: restoring the scroll stubs before cleanup left a window where
  // a late passive effect called the now-deleted scrollTo on jsdom's
  // stubless prototype on the slower runner).
  cleanup();
  vi.unstubAllGlobals();
  // Sibling parity (gate round: the history suite restores mocks here; a
  // mock leaking across cells mutates their outcome class invisibly).
  vi.restoreAllMocks();
  restoreScrollStubs();
});

it("IT-CONSOLE-402-011: a restored snapshot triggers exactly one resync read whose unknown events merge behind the seam marker (AC-1)", async () => {
  await seedSnapshot();
  render(<ScopedOwner scope={SCOPE}><Chat.ChatPresenter /></ScopedOwner>);
  await waitFor(() => expect(screen.getByText("Recorded tail turn")).toBeInTheDocument());
  expect(screen.getByText(/Recorded progress since this conversation was last viewed/i)).toBeInTheDocument();
  // Exactly one bounded read, asserted AFTER the settle flush (a
  // single-instant count can pass while a second read is in flight) and
  // against the FULL session URL (a prefix match cannot catch a wrong id).
  await settleResync();
  expect(fetchMock).toHaveBeenCalledTimes(1);
  expect(screen.getByText("Investigation summary")).toBeInTheDocument();
  const url = fetchMock.mock.calls[0]![0];
  expect(url.startsWith(expectedReadUrl(CONVERSATION) + "?")).toBe(true);
  expect(url).toMatch(new RegExp(`[?&]tail=${TAIL_DEFAULT}(&|$)`));
  // Pre-change snapshot: no client-clock floor crosses the wire (D3).
  expect(url).not.toContain("after=");
});

it("IT-CONSOLE-402-012: exact mode sends the stored server-time floor (never a client clock) and skips known keys", async () => {
  await seedSnapshot({
    stitchingProvenance: "bridge",
    messages: [
      { id: "m1", role: "user", text: "Investigate the alert", timestamp: 1, serverMessageId: "mid-1", serverTime: "2026-12-21T09:30:00Z" },
      { id: "m2", role: "agent", text: "Live-received turn", timestamp: 2, serverMessageId: "mid-2", serverTime: "2026-12-21T09:45:00Z" },
    ],
  });
  // The tail returns one KNOWN event (already stream-received — the snapshot
  // copy must win) and one unknown event. The override stays ROUTE-SCOPED
  // (gate round: a bare every-URL mock defeated the suite's own
  // visible-stray-request contract).
  fetchMock.mockImplementation(transcriptRouteStub(() => jsonResponse(apiPage({
    events: [
      apiEvent({ message_id: "mid-2", text: "tail copy must not win" }),
      apiEvent({ message_id: "mid-3", time: "2026-12-21T10:05:00Z", text: "genuinely new turn" }),
    ],
  }))));
  render(<ScopedOwner scope={SCOPE}><Chat.ChatPresenter /></ScopedOwner>);
  await waitFor(() => expect(screen.getByText("genuinely new turn")).toBeInTheDocument());
  const url = fetchMock.mock.calls[0]![0];
  // The floor is the LAST stored server time — an inclusive boundary.
  expect(url).toContain("after=2026-12-21T09%3A45%3A00Z");
  // Stream > snapshot > tail: the known key keeps its snapshot copy.
  expect(screen.getByText("Live-received turn")).toBeInTheDocument();
  expect(screen.queryByText("tail copy must not win")).not.toBeInTheDocument();
  // The seam marker's POSITION with skips (gate HIGH): the anchor is the
  // FIRST UNKNOWN projection's id — skipped events consume no id, so the
  // marker sits immediately before the FIRST APPENDED entry and AFTER the
  // snapshot's known content, never displaced to the end or before a
  // skipped slot (pinned positionally via DOM order).
  const markerEl = screen.getByText(/Recorded progress since/i);
  const knownEl = screen.getByText("Live-received turn");
  const appendedEl = screen.getByText("genuinely new turn");
  expect(markerEl.compareDocumentPosition(appendedEl) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  expect(knownEl.compareDocumentPosition(markerEl) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
});

it("IT-CONSOLE-402-013: a zero-delta read (empty page) changes nothing — idempotent, no marker, no note (AC-1)", async () => {
  await seedSnapshot();
  // Route-scoped override (gate round: a bare every-URL mock defeated the
  // suite's visible-stray-request contract); the stub echoes the requested
  // id, which matches the suite's seeded CONVERSATION.
  fetchMock.mockImplementation(transcriptRouteStub((id) => jsonResponse(apiPage({ state: "empty", events: [], completeness: "complete", session_id: id }))));
  render(<ScopedOwner scope={SCOPE}><Chat.ChatPresenter /></ScopedOwner>);
  await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
  await settleResync();
  expect(fetchMock).toHaveBeenCalledTimes(1);
  expect(screen.queryByText(/Recorded progress since/i)).not.toBeInTheDocument();
  expect(screen.queryByText("Recorded progress added")).not.toBeInTheDocument();
  expect(screen.queryByText("Recorded progress incomplete")).not.toBeInTheDocument();
  expect(screen.queryByText("Recorded progress unavailable")).not.toBeInTheDocument();
  expect(screen.getByText("Investigation summary")).toBeInTheDocument();
});

it("IT-CONSOLE-402-014: a 503-degraded read leaves the transcript byte-identical after its one bounded retry — nothing appended, composer usable (AC-2, finding 4)", async () => {
  await seedSnapshot();
  // Route-scoped override (gate round: a bare every-URL mock defeated the
  // suite's visible-stray-request contract); the transcript route answers
  // with the 503 envelope for BOTH the first read and the retry.
  fetchMock.mockImplementation(transcriptRouteStub(() => jsonResponse({ state: "unavailable", message: "budget exceeded upstream" }, 503)));
  render(<ScopedOwner scope={SCOPE}><Chat.ChatPresenter /></ScopedOwner>);
  await waitFor(() => expect(fetchMock).toHaveBeenCalled());
  // The pending mock consumed the TRANSCRIPT READ (OCR round: the
  // utils' read-URL contract — a stray request stealing it would leave the
  // actual read un-mocked and fail this pin).
  expect((fetchMock.mock.calls[0]![0] as string).startsWith(expectedReadUrl(CONVERSATION) + "?")).toBe(true);
  await settleResync();
  // The ambiguous 503 degraded to exactly ONE bounded smaller-tail retry —
  // no third read after the settle flush.
  expect(fetchMock).toHaveBeenCalledTimes(2);
  // Both reads address the SAME session (the fire-time id): full-path
  // assertions, not derived from each other (the previous form compared the
  // two calls' prefixes — tautological, both came from the same capture).
  expect(firstReadUrl().startsWith(expectedReadUrl(CONVERSATION) + "?")).toBe(true);
  expect(retryReadUrl().startsWith(expectedReadUrl(CONVERSATION) + "?")).toBe(true);
  // The FIRST read used the DEFAULT tail (gate round: only the retry's was
  // pinned — a clamp bug that shrank the first read too would pass); the
  // RETRY tail composes from the orchestrator's exported constant (gate
  // round: the hardcoded literals duplicated the pinned values).
  expect(firstReadUrl()).toMatch(new RegExp(`[?&]tail=${TAIL_DEFAULT}(&|$)`));
  expect(retryReadUrl()).toMatch(new RegExp(`[?&]tail=${RESYNC_TAIL_RETRY}(&|$)`));
  expect(retryReadUrl()).not.toMatch(new RegExp(`[?&]tail=${TAIL_DEFAULT}(&|$)`));
  expect(screen.queryByText(/Recorded progress since/i)).not.toBeInTheDocument();
  expect(screen.getByText("Investigation summary")).toBeInTheDocument();
  // AC-2: the honest note renders — never an empty-but-successful chat.
  // The note's body carries the ENVELOPE'S UNIQUE message — the default
  // text would prove nothing (gate round: the fixture's message was the
  // same string as the default fallback).
  expect(screen.getByText("Recorded progress unavailable")).toBeInTheDocument();
  expect(screen.getByText("budget exceeded upstream")).toBeInTheDocument();
  expect(screen.getByRole("textbox", { name: /type your message/i })).toBeInTheDocument();
});

it("IT-CONSOLE-402-015: a stamped snapshot with no bridge ids is rejected AT LOAD (the round-2 N1 case, closed one layer earlier by the store-review finding 4 cross-check) — nothing restores, no read fires, the composer renders", async () => {
  await seedSnapshot({
    stitchingProvenance: "bridge",
    messages: [{ id: "m1", role: "user", text: "no server times here", timestamp: 1 }],
  });
  render(<ScopedOwner scope={SCOPE}><Chat.ChatPresenter /></ScopedOwner>);
  await waitFor(() => expect(screen.getByRole("textbox", { name: /type your message/i })).toBeInTheDocument());
  await settleResync();
  // The tampered snapshot fails the loadable-shape validation: the
  // conversation restores empty, the resync never fires (no restored
  // snapshot), and the orchestrator's stamped-no-floor defense stays as the
  // unreachable-by-construction second layer per the plan.
  expect(screen.queryByText("no server times here")).not.toBeInTheDocument();
  expect(fetchMock).not.toHaveBeenCalled();
  expect(screen.queryByText(/Recorded progress/i)).not.toBeInTheDocument();
  expect(screen.getByRole("textbox", { name: /type your message/i })).toBeInTheDocument();
});

it("IT-CONSOLE-402-026: a read resolving while a stream is ACTIVE renders the send-overlap note — never an interleaved merge (the fence's direct probe)", async () => {
  await seedSnapshot();
  let resolveRead: ((r: Response) => void) | undefined;
  fetchMock.mockImplementationOnce(() => new Promise<Response>((resolve) => { resolveRead = resolve; }));
  render(<ScopedOwner scope={SCOPE}><Chat.ChatPresenter /></ScopedOwner>);
  await waitFor(() => expect(fetchMock).toHaveBeenCalled());
  // The pending mock consumed the TRANSCRIPT READ (OCR round: the
  // utils' read-URL contract — a stray request stealing it would leave the
  // actual read un-mocked and fail this pin).
  expect((fetchMock.mock.calls[0]![0] as string).startsWith(expectedReadUrl(CONVERSATION) + "?")).toBe(true);
  await waitFor(() => expect(screen.getByText("Investigation summary")).toBeInTheDocument());
  // Start a send: the never-resolving default stream mock keeps the
  // stream ACTIVE, so isStreaming is true when the read resolves — the
  // fence fires the honest note (the first send is the reconnect path for
  // a restored pane, so it is not refused).
  const input = screen.getByRole("textbox", { name: /type your message/i });
  fireEvent.change(input, { target: { value: "a message while resyncing" } });
  fireEvent.keyDown(input, { key: "Enter", code: "Enter" });
  // The stream is ACTIVE (the never-resolving default mock): the cancel
  // affordance proves isStreaming is true when the read resolves — the
  // fence's premise, pinned (gate round).
  await waitFor(() => expect(screen.getByRole("button", { name: /cancel|stop/i })).toBeInTheDocument());
  await act(async () => { resolveRead!(jsonResponse(apiPage())); });
  await settleResync();
  expect(screen.getByText("Recorded progress unavailable")).toBeInTheDocument();
  expect(screen.getByText(/could not be merged while a message was being sent/i)).toBeInTheDocument();
  // Nothing merged: no tail content, no seam marker.
  expect(screen.queryByText("Recorded tail turn")).not.toBeInTheDocument();
  expect(screen.queryByText(/Recorded progress since/i)).not.toBeInTheDocument();
});

it("IT-CONSOLE-402-016: a mid-read sign-out fences the delayed result away — no commit (D6 async-lifecycle fence)", async () => {
  await seedSnapshot();
  let resolveRead: ((r: Response) => void) | undefined;
  fetchMock.mockImplementationOnce(() => new Promise<Response>((resolve) => { resolveRead = resolve; }));
  render(<ScopedOwner scope={SCOPE}><Chat.ChatPresenter /></ScopedOwner>);
  await waitFor(() => expect(fetchMock).toHaveBeenCalled());
  // The pending mock consumed the TRANSCRIPT READ (OCR round: the
  // utils' read-URL contract — a stray request stealing it would leave the
  // actual read un-mocked and fail this pin).
  expect((fetchMock.mock.calls[0]![0] as string).startsWith(expectedReadUrl(CONVERSATION) + "?")).toBe(true);
  await waitFor(() => expect(screen.getByText("Investigation summary")).toBeInTheDocument());
  // Sign out while the read is in flight (the identity-loss fence — D8/D9
  // discipline: the tombstone sweep invalidates the lifecycle), wait for the
  // sweep to land, then resolve the stale read.
  fireEvent.click(screen.getByRole("link", { name: /sign out/i }));
  await waitFor(() => expect(screen.queryByText("Investigation summary")).not.toBeInTheDocument());
  await act(async () => { resolveRead!(jsonResponse(apiPage())); });
  // The shared settle flush: a future macrotask in the fence chain must not
  // let a broken fence pass this cell (round-2 hygiene finding 8).
  await settleResync();
  // Mutation-verified discriminating power (re-verified this gate round by
  // DISABLED-FENCE RUN): with the D6 commit fence commented out, this cell
  // FAILS at the "Recorded tail turn" DOM assertion below — the owner stays
  // mounted after sign-out and a broken fence's commit renders the tail
  // text, so the negative assertions are real, not vacuous post-sign-out
  // no-ops. (The persisted-snapshot pin further below is a SWEEP-outcome
  // sanity pin, not a second fence proof — the persist effect is separately
  // lifecycle-fenced.)
  expect(screen.queryByText("Recorded tail turn")).not.toBeInTheDocument();
  expect(screen.queryByText(/Recorded progress since/i)).not.toBeInTheDocument();
  // POSITIVE counterpart (gate round: the negative assertions alone cannot
  // tell a fenced commit from an unmounted owner — the same asymmetry
  // IT-021 was flagged for): the owner is STILL MOUNTED (the composer is
  // present) and exactly ONE read fired (the in-flight read this cell
  // resolved — a broken fence's commit renders INTO this live owner).
  expect(screen.getByRole("textbox", { name: /type your message/i })).toBeInTheDocument();
  expect(fetchMock).toHaveBeenCalledTimes(1);
  const postFence = await deriveChatHistoryKeys(SCOPE, CONVERSATION);
  if (!postFence) throw new Error("key derivation unavailable in test environment");
  const postFenceRaw = localStorage.getItem(postFence.snapshot);
  // The SWEEP-OUTCOME pin (honest scope, gate round): null here pins that
  // the same-principal sign-out sweep CLEARED this drawer — a sanity pin,
  // NOT the fence's discriminator (the persist effect is separately
  // lifecycle-fenced, so this stays null even under a broken COMMIT fence;
  // the earlier "second proof" claim was wrong). The fence's
  // discriminating proof is the DOM assertion above — mutation-verified
  // this round: with the commit fence disabled, the tail text renders and
  // this cell fails there.
  expect(postFenceRaw).toBeNull();
});

it("IT-CONSOLE-402-024: the honest notes never survive a New conversation — the reset is observable (gate finding: the reset had no test)", async () => {
  await seedSnapshot();
  // A failing read renders the unavailable note.
  fetchMock.mockImplementation(transcriptRouteStub(() => jsonResponse({ state: "unavailable", message: "budget exceeded upstream" }, 503)));
  render(<ScopedOwner scope={SCOPE}><Chat.ChatPresenter /></ScopedOwner>);
  await waitFor(() => expect(screen.getByText("Recorded progress unavailable")).toBeInTheDocument());
  // The count BEFORE the reset (gate round: capturing it only after made
  // the no-re-read pin near-vacuous — any read the reset triggered had
  // already landed before the capture).
  const readsBeforeReset = fetchMock.mock.calls.length;
  // New conversation (confirm modal flow) resets the outcome: the successor
  // conversation carries no inherited notes.
  fireEvent.click(screen.getByRole("button", { name: /new conversation/i }));
  fireEvent.click(screen.getByRole("button", { name: /clear history/i }));
  // The FULL observable reset (gate round: the note disappearing alone is
  // weak): the transcript clears and the composer renders ready.
  await waitFor(() => expect(screen.queryByText("Recorded progress unavailable")).not.toBeInTheDocument());
  await waitFor(() => expect(screen.queryByText("Investigation summary")).not.toBeInTheDocument());
  // The composer is READY and ENABLED for the fresh conversation (gate
  // round: mere presence pins nothing — the textbox renders in every cell
  // of this suite; the EMPTY-VALUE state plus a fireable send pins that
  // the reset landed on a FRESH conversation, not a stale one).
  const composer = screen.getByRole("textbox", { name: /type your message/i }) as HTMLTextAreaElement;
  expect(composer).toBeInTheDocument();
  expect(composer.value).toBe("");
  expect(composer.disabled).toBe(false);
  // No read re-fires for the fresh conversation (resyncSettledRef persists
  // by design — one read per owner mount): the fetch count captured BEFORE
  // the reset still holds after the reset AND the settle flush — the
  // successor did not inherit the retired conversation's resync.
  await settleResync();
  expect(fetchMock.mock.calls.length).toBe(readsBeforeReset);
  // resetContext (the automatic terminal rotation) resets the note through
  // the SAME single statement (useChat's rotateContext path:
  // setResyncOutcome({ kind: "none" })) as the explicit clear probed above
  // — one code line, two triggers. This cell probes the explicit-clear
  // trigger; the automatic trigger's machinery is the #397
  // terminal-followup surface (this PR's base branch) and is probed there.
});

it("the shared route stub's REJECTION branches (gate round: they had no probe): stray paths and malformed encodings 404 visibly, never a page", async () => {
  const stub = vi.fn(transcriptRouteStub(() => jsonResponse({ unexpected: true })));
  // The routes COMPOSE from the pinned path constant (gate round: the
  // hardcoded literals duplicated the contract).
  const eventsPath = SESSION_EVENTS_PATH.replace("{sessionID}", () => encodeURIComponent("sess-1"));
  // A non-transcript route 404s (the visible-stray-request contract).
  const stray = await stub("/api/v1/console/audit-events/list");
  expect(stray.status).toBe(404);
  // A near-miss under the sessions prefix (a sibling route) 404s too —
  // the ANCHORED shape only answers the exact events path.
  const sibling = await stub(eventsPath.replace("/events", "/audit"));
  expect(sibling.status).toBe(404);
  // A malformed percent-encoding 404s instead of throwing.
  const malformed = await stub(eventsPath.replace(encodeURIComponent("sess-1"), "%zz"));
  expect(malformed.status).toBe(404);
  // The exact transcript route answers with the page.
  const page = await stub(`${eventsPath}?tail=${TAIL_DEFAULT}`);
  expect(page.status).toBe(200);
  const body = await page.json() as Record<string, unknown>;
  expect(body.unexpected).toBe(true);
});

it("IT-CONSOLE-402-023: the echo-verification fence — a mismatched session_id echo fails the whole read visibly (gate round)", async () => {
  await seedSnapshot({
    stitchingProvenance: "bridge",
    messages: [
      { id: "m1", role: "user", text: "Investigate the alert", timestamp: 1, serverMessageId: "mid-1", serverTime: "2026-12-21T09:30:00Z" },
    ],
  });
  // The page is well-formed EXCEPT the echoed session_id names a different
  // session — the echo check must fail it closed.
  fetchMock.mockImplementation(transcriptRouteStub(() => jsonResponse(apiPage({ session_id: "some-other-session", events: [apiEvent({ message_id: "mid-9", text: "should never render" })] }))));
  render(<ScopedOwner scope={SCOPE}><Chat.ChatPresenter /></ScopedOwner>);
  await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
  await settleResync();
  // The count is pinned AFTER the settle flush too (gate round: a second
  // read fired during the flush would have slipped past the before-only
  // pin — the echo fence must fail the SAME single read visibly).
  expect(fetchMock).toHaveBeenCalledTimes(1);
  expect(screen.queryByText("should never render")).not.toBeInTheDocument();
  expect(screen.getByText("Recorded progress unavailable")).toBeInTheDocument();
  expect(screen.getByText(/could not be loaded/i)).toBeInTheDocument();
});

it("IT-CONSOLE-402-022: partial/stale never-emitted pages render the incomplete note and merge NOTHING (the deliberate withhold)", async () => {
  await seedSnapshot();
  fetchMock.mockImplementation(transcriptRouteStub(() => jsonResponse(apiPage({ state: "partial" }))));
  render(<ScopedOwner scope={SCOPE}><Chat.ChatPresenter /></ScopedOwner>);
  await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
  await settleResync();
  expect(screen.getByText("Recorded progress incomplete")).toBeInTheDocument();
  // Nothing merged: the snapshot content alone renders.
  expect(screen.queryByText("Recorded tail turn")).not.toBeInTheDocument();
  expect(screen.queryByText(/Recorded progress since/i)).not.toBeInTheDocument();
  expect(screen.getByText("Investigation summary")).toBeInTheDocument();
});

it("IT-CONSOLE-402-017: resynced content persists through the next snapshot save — the round-trip with the allowlist extension (D6)", async () => {
  await seedSnapshot();
  render(<ScopedOwner scope={SCOPE}><Chat.ChatPresenter /></ScopedOwner>);
  // The persist effect fires on the message change; the snapshot on disk now
  // carries the merged content, the marker, and — because the resynced
  // messages carry bridge ids — the provenance stamp (mode escalates).
  // waitFor the persisted form (gate finding: a single flush raced the save).
  const derived = await deriveChatHistoryKeys(SCOPE, CONVERSATION);
  if (!derived) throw new Error("key derivation unavailable in test environment");
  await waitFor(() => {
    // Null-guarded INSIDE the retry (gate round: the non-null assertion
    // crashed the callback before the persist effect landed, failing the
    // cell instead of retrying). The assertion throws → waitFor retries
    // until the snapshot exists AND carries the stamp.
    const raw = localStorage.getItem(derived.snapshot);
    expect(raw).not.toBeNull();
    const parsed = JSON.parse(raw!) as { stitchingProvenance?: string };
    expect(parsed.stitchingProvenance).toBe("bridge");
  });
  const raw = localStorage.getItem(derived.snapshot)!;
  const persisted = JSON.parse(raw) as { messages: Array<Record<string, unknown>>; stitchingProvenance?: string };
  expect(persisted.stitchingProvenance).toBe("bridge");
  expect(persisted.messages.some((m) => m.serverMessageId === "mid-tail-1")).toBe(true);
  expect(persisted.messages.some((m) => m.resyncMarker === true)).toBe(true);
});

it("IT-CONSOLE-402-018: truncated completeness stitches by exact key — known keys SKIP, unknown keys append keyed, the incomplete note renders (kubernaut#2908 amendment 3aeb1a76b, receipt IT-AF-2903-OWNER-007)", async () => {
  await seedSnapshot({
    stitchingProvenance: "bridge",
    messages: [
      { id: "m1", role: "user", text: "Investigate the alert", timestamp: 1, serverMessageId: "mid-1", serverTime: "2026-12-21T09:30:00Z" },
      { id: "m2", role: "agent", text: "live part one", timestamp: 2, serverMessageId: "mid-tie-0", serverTime: "2026-12-21T09:45:00Z" },
    ],
  });
  // The amendment makes a truncated page's message_id a genuine identity
  // (stable across reads with different tail sizes): mid-tie-0 here IS the
  // snapshot's live part one, not a renumbered tie-group survivor — exact
  // key skip is valid, and the visible duplication the truncated⇒unkeyed
  // append caused is the defect (pre-fix: the keysInvalid remnant appended
  // this copy).
  fetchMock.mockImplementation(transcriptRouteStub(() => jsonResponse(apiPage({ completeness: "truncated", events: [ apiEvent({ message_id: "mid-tie-0", text: "recorded copy of live part one (must skip)" }), apiEvent({ message_id: "mid-9", text: "genuinely new turn" }), ], }))));
  render(<ScopedOwner scope={SCOPE}><Chat.ChatPresenter /></ScopedOwner>);
  await waitFor(() => expect(screen.getByText("genuinely new turn")).toBeInTheDocument());
  // The known key SKIPS: the tail copy never renders; the snapshot's own
  // live copy stays (stream > snapshot > tail).
  expect(screen.queryByText("recorded copy of live part one (must skip)")).not.toBeInTheDocument();
  expect(screen.getByText("live part one")).toBeInTheDocument();
  // The truncated note still renders: the window cut events, and the floor
  // cannot recover them until backward paging exists (AU-2/AU-3 honesty).
  expect(screen.getByText("Recorded progress incomplete")).toBeInTheDocument();
  // The appended event RETAINS key + serverTime (a genuine identity under
  // the amendment; R2's floor residual is bounded by the complete-pair
  // invariant).
  const keys = await deriveChatHistoryKeys(SCOPE, CONVERSATION);
  if (!keys) throw new Error("key derivation unavailable in test environment");
  const rawPersisted = localStorage.getItem(keys.snapshot);
  expect(rawPersisted).not.toBeNull();
  const persisted = JSON.parse(rawPersisted!) as { messages: Array<{ text?: string; serverMessageId?: string; serverTime?: string }> };
  const appended = persisted.messages.find((m) => m.text === "genuinely new turn");
  expect(appended?.serverMessageId).toBe("mid-9");
  expect(appended?.serverTime).toBe("2026-12-21T10:00:00Z");
});

it("IT-CONSOLE-402-019: pre-change recorded append renders the overlap-possible note (D7, plan-amended pre-change mode)", async () => {
  await seedSnapshot();
  render(<ScopedOwner scope={SCOPE}><Chat.ChatPresenter /></ScopedOwner>);
  await waitFor(() => expect(screen.getByText("Recorded tail turn")).toBeInTheDocument());
  expect(screen.getByText("Recorded progress added")).toBeInTheDocument();
  expect(screen.getByText(/may repeat what is already shown/i)).toBeInTheDocument();
});

it("IT-CONSOLE-402-021: a mid-read New-conversation rotation fences the delayed result away — no commit into the successor (the session-id fence, sign-out's sibling)", async () => {
  await seedSnapshot();
  let resolveRead: ((r: Response) => void) | undefined;
  fetchMock.mockImplementationOnce(() => new Promise<Response>((resolve) => { resolveRead = resolve; }));
  render(<ScopedOwner scope={SCOPE}><Chat.ChatPresenter /></ScopedOwner>);
  // Wait for the READ to be in flight (gate round: unlike the sibling
  // fence cells, this cell never waited for fetchMock — the rotation could
  // complete before the read started, testing nothing).
  await waitFor(() => expect(fetchMock).toHaveBeenCalled());
  // The pending mock consumed the TRANSCRIPT READ (OCR round: the
  // utils' read-URL contract — a stray request stealing it would leave the
  // actual read un-mocked and fail this pin).
  expect((fetchMock.mock.calls[0]![0] as string).startsWith(expectedReadUrl(CONVERSATION) + "?")).toBe(true);
  await waitFor(() => expect(screen.getByText("Investigation summary")).toBeInTheDocument());
  // Rotate while the read is in flight. The New-conversation button opens
  // the confirm modal first; confirm to complete the rotation, then wait
  // for the generation bump and the session-id change to land.
  fireEvent.click(screen.getByRole("button", { name: /new conversation/i }));
  fireEvent.click(screen.getByRole("button", { name: /clear history/i }));
  await waitFor(() => expect(screen.queryByText("Investigation summary")).not.toBeInTheDocument());
  await act(async () => { resolveRead!(jsonResponse(apiPage())); });
  await settleResync();
  expect(screen.queryByText("Recorded tail turn")).not.toBeInTheDocument();
  expect(screen.queryByText(/Recorded progress/i)).not.toBeInTheDocument();
  // POSITIVE discriminators (gate round: the negative assertions alone
  // cannot tell a fenced commit from an unmounted owner): the successor
  // conversation is ALIVE and usable — the composer is present, EMPTY and
  // ENABLED — and NO read fired for it (the count stays at ONE: the
  // retired conversation's read; the successor inherits no resync).
  const composer = screen.getByRole("textbox", { name: /type your message/i }) as HTMLTextAreaElement;
  expect(composer.value).toBe("");
  expect(composer.disabled).toBe(false);
  expect(fetchMock).toHaveBeenCalledTimes(1);
});

it("IT-CONSOLE-402-020: pre-change + truncated appends KEYED, serverTime-stamped recorded content — the stamps survive the save (mode escalation + the R2 floor residual; round-2 hygiene finding 7)", async () => {
  await seedSnapshot();
  fetchMock.mockImplementation(transcriptRouteStub(() => jsonResponse(apiPage({ completeness: "truncated", events: [apiEvent({ message_id: "mid-x", text: "recorded tail past the window cut" })], }))));
  render(<ScopedOwner scope={SCOPE}><Chat.ChatPresenter /></ScopedOwner>);
  await waitFor(() => expect(screen.getByText("recorded tail past the window cut")).toBeInTheDocument());
  expect(screen.getByText("Recorded progress incomplete")).toBeInTheDocument();
  expect(screen.getByText(/Content may repeat what is already shown/i)).toBeInTheDocument();
  // Truncated appends keep their identity (the amendment's stability
  // guarantee) — pre-fix: the keysInvalid strip deleted BOTH fields, so
  // mode escalation lost the key and the next mount's floor never saw the
  // stamp.
  const keys = await deriveChatHistoryKeys(SCOPE, CONVERSATION);
  if (!keys) throw new Error("key derivation unavailable in test environment");
  const rawPersisted = localStorage.getItem(keys.snapshot);
  expect(rawPersisted).not.toBeNull();
  const persisted = JSON.parse(rawPersisted!) as { messages: Array<{ text?: string; serverMessageId?: string; serverTime?: string }> };
  const appended = persisted.messages.find((m) => m.text === "recorded tail past the window cut");
  expect(appended?.serverMessageId).toBe("mid-x");
  expect(appended?.serverTime).toBe("2026-12-21T10:00:00Z");
});

it("IT-CONSOLE-425-001: a truncated page whose keys are ALL known is zero-delta — nothing appends, no seam marker, yet the incomplete note still renders (OCR boundary probe: the all-known edge of the relaxation)", async () => {
  await seedSnapshot({
    stitchingProvenance: "bridge",
    messages: [
      { id: "m1", role: "user", text: "Investigate the alert", timestamp: 1, serverMessageId: "mid-1", serverTime: "2026-12-21T09:30:00Z" },
      { id: "m2", role: "agent", text: "live part one", timestamp: 2, serverMessageId: "mid-tie-0", serverTime: "2026-12-21T09:45:00Z" },
    ],
  });
  // The window cut EARLIER events; everything the page still carries is
  // already rendered (all keys known). The zero-delta edge of the #425
  // relaxation: truncated + all-known ⇒ exact-key skip leaves the merge
  // empty — nothing appends and no seam marker — but the truncated note
  // still renders (the cut events are the note's own; the outcome is set
  // outside the updater).
  fetchMock.mockImplementation(transcriptRouteStub(() => jsonResponse(apiPage({ completeness: "truncated", events: [ apiEvent({ message_id: "mid-1", text: "recorded copy of the user turn (must skip)" }), apiEvent({ message_id: "mid-tie-0", text: "recorded copy of live part one (must skip)" }), ], }))));
  render(<ScopedOwner scope={SCOPE}><Chat.ChatPresenter /></ScopedOwner>);
  await settleResync();
  // The snapshot's own copies stay; the tail copies never render.
  expect(screen.getByText("live part one")).toBeInTheDocument();
  expect(screen.queryByText("recorded copy of the user turn (must skip)")).not.toBeInTheDocument();
  expect(screen.queryByText("recorded copy of live part one (must skip)")).not.toBeInTheDocument();
  // Zero-delta: no seam marker labeled the boundary.
  expect(screen.queryByText(/Recorded progress since/i)).not.toBeInTheDocument();
  // The incomplete note still renders (AU-2/AU-3: the cut is stated, never
  // silently dropped).
  expect(screen.getByText("Recorded progress incomplete")).toBeInTheDocument();
});

it("IT-CONSOLE-425-002: a capped truncated append does NOT advance the saved floor — locally withheld events stay re-reachable (CodeRabbit minor, #467; pre-fix: kept stamps floored past them)", async () => {
  // Budget math: 190 stamped originals leave an append budget of 9; the
  // truncated page carries 30 unknown events, so the eviction guard
  // WITHHOLDS the oldest 21 locally. Pre-fix: the 9 kept events retained
  // their pair, advancing the saved floor past the withheld 21 — a
  // PERMANENT loss the owner-ratified R2 tradeoff never covered (it
  // covers SERVER-cut events only). Post-fix: the pair strips when the
  // guard withheld locally, so the floor stays at the originals' max and
  // the next mount's re-read reaches the withheld events again.
  const originals = Array.from({ length: CHAT_HISTORY_MAX_MESSAGES - 10 }, (_, i) => ({
    id: `m-${i}`, role: "agent" as const, text: `original entry ${i}`, timestamp: i + 1,
    serverMessageId: `mid-orig-${i}`, serverTime: `2026-12-21T09:${String(i % 60).padStart(2, "0")}:00Z`,
  }));
  await seedSnapshot({ stitchingProvenance: "bridge", messages: originals });
  const tail = Array.from({ length: 30 }, (_, i) => apiEvent({
    message_id: `mid-cap-${i}`, time: `2026-12-21T10:${String(i % 60).padStart(2, "0")}:00Z`, text: `capped tail turn ${i}`,
  }));
  fetchMock.mockImplementation(transcriptRouteStub(() => jsonResponse(apiPage({ completeness: "truncated", events: tail }))));
  render(<ScopedOwner scope={SCOPE}><Chat.ChatPresenter /></ScopedOwner>);
  // The newest kept tail content renders (the cap keeps the NEWEST 9).
  await waitFor(() => expect(screen.getByText("capped tail turn 29")).toBeInTheDocument());
  await settleResync();
  expect(screen.getByText("Recorded progress incomplete")).toBeInTheDocument();
  // Persist side: the appended entries carry NO pair (both halves —
  // pair-atomicity) and the saved floor stays at the originals' max
  // (09:59:00Z), so the withheld turns stay reachable on the next mount.
  const keys = await deriveChatHistoryKeys(SCOPE, CONVERSATION);
  if (!keys) throw new Error("key derivation unavailable in test environment");
  const rawPersisted = localStorage.getItem(keys.snapshot);
  expect(rawPersisted).not.toBeNull();
  const persisted = JSON.parse(rawPersisted!) as { messages: Array<{ text?: string; serverMessageId?: string; serverTime?: string }> };
  const appended = persisted.messages.filter((m) => (m.text ?? "").startsWith("capped tail turn"));
  expect(appended.length).toBeGreaterThan(0);
  expect(appended.every((m) => m.serverMessageId === undefined && m.serverTime === undefined)).toBe(true);
  const maxSavedTime = persisted.messages.reduce((max, m) => ((m.serverTime ?? "") > max ? m.serverTime! : max), "");
  expect(maxSavedTime).toBe("2026-12-21T09:59:00Z");
});

it("IT-CONSOLE-402-031: a send that COMPLETED during the pending read fences the merge (CodeRabbit Major: the streaming fence cannot see a finished send)", async () => {
  await seedSnapshot({
    stitchingProvenance: "bridge",
    messages: [
      { id: "m1", role: "user", text: "Investigate the alert", timestamp: 1, serverMessageId: "mid-1", serverTime: "2026-12-21T09:30:00Z" },
    ],
  });
  // The read stays pending while a send starts AND completes (the mock
  // stream finishes synchronously — isStreaming is false again by commit
  // time, and a same-conversation send bumps neither generation nor id:
  // only the send-EPOCH fence can see it).
  let resolveRead: ((r: Response) => void) | undefined;
  fetchMock.mockImplementationOnce(() => new Promise<Response>((resolve) => { resolveRead = resolve; }));
  render(<ScopedOwner scope={SCOPE}><Chat.ChatPresenter /></ScopedOwner>);
  await waitFor(() => expect(fetchMock).toHaveBeenCalled());
  // The pending mock consumed the TRANSCRIPT READ (OCR round: the
  // utils' read-URL contract — a stray request stealing it would leave the
  // actual read un-mocked and fail this pin).
  expect((fetchMock.mock.calls[0]![0] as string).startsWith(expectedReadUrl(CONVERSATION) + "?")).toBe(true);
  vi.mocked(streamA2A).mockImplementationOnce(async (_request, options) => {
    options.onComplete();
  });
  fireEvent.change(screen.getByRole("textbox", { name: /type your message/i }), { target: { value: "hello" } });
  fireEvent.click(screen.getByRole("button", { name: /send message/i }));
  await waitFor(() => expect(screen.getByText("hello")).toBeInTheDocument());
  await act(async () => { resolveRead!(jsonResponse(apiPage({ events: [apiEvent({ message_id: "mid-dup", text: "recorded user turn duplicate" })] }))); });
  await settleResync();
  // The merge is FENCED: the overlap note renders, the recorded duplicate
  // of the send's user turn never lands.
  expect(screen.getByText(/could not be merged while a message was being sent/i)).toBeInTheDocument();
  expect(screen.queryByText("recorded user turn duplicate")).not.toBeInTheDocument();
});

it("IT-CONSOLE-402-032: sub-millisecond timestamps order by FULL precision (CodeRabbit: Date.parse collapses fractions to whole ms)", async () => {
  await seedSnapshot({
    stitchingProvenance: "bridge",
    messages: [
      { id: "m1", role: "user", text: "Investigate the alert", timestamp: 1, serverMessageId: "mid-1", serverTime: "2026-12-21T09:30:00Z" },
    ],
  });
  // Two events in the SAME millisecond. The ids are ordered OPPOSITE to
  // the fractions (fresh-eyes round: with id-order matching fraction-order
  // the pre-fix messageId tie-break produced the same result and the cell
  // passed with the fraction compare REMOVED — tautological): the
  // fraction-aware compare must put .0001 first even though its id sorts
  // LAST.
  fetchMock.mockImplementation(transcriptRouteStub(() => jsonResponse(apiPage({
    events: [
      apiEvent({ message_id: "mid-a", time: "2026-12-21T10:00:00.0009Z", text: "fraction later content" }),
      apiEvent({ message_id: "mid-z", time: "2026-12-21T10:00:00.0001Z", text: "fraction earlier content" }),
    ],
  }))));
  render(<ScopedOwner scope={SCOPE}><Chat.ChatPresenter /></ScopedOwner>);
  await waitFor(() => expect(screen.getByText("fraction earlier content")).toBeInTheDocument());
  await settleResync();
  // DOM order: the .0001 event precedes the .0009 event (fraction decides,
  // not the id).
  const earlier = screen.getByText("fraction earlier content");
  const later = screen.getByText("fraction later content");
  expect(earlier.compareDocumentPosition(later) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
});

// IT-CONSOLE-402-033/034 — the EVICTION GUARD (CodeRabbit Major, #447
// review): the resync must never evict pre-existing browser-only history.
// The store's count cap keeps the newest CHAT_HISTORY_MAX_MESSAGES entries
// at save; pre-fix, a full tail (or repeated unkeyed tails) displaced the
// restored originals — unrecoverable browser-only content — while the
// withheld/re-readable server tail is the side the guard may drop.
// Control objectives: AC-12 (session hygiene — restore never destroys the
// restored record), AU-2/AU-3 (recorded evidence is never silently lost),
// ASVS V4 (fail-closed over destructive overwrite).

/** Bulk restored snapshot entries (agent messages; each id/text unique). */
const bulkRestoredMessages = (prefix: string, length: number) =>
  Array.from({ length }, (_, i) => ({ id: `${prefix}-${i}`, role: "agent" as const, text: `${prefix} entry ${i}`, timestamp: i + 1 }));

/** A complete pre-change page carrying a full-cap tail of distinct events. */
const fullTailPage = (count: number): Record<string, unknown> => ({
  apiVersion: TRANSCRIPT_API_VERSION,
  kind: TRANSCRIPT_KIND,
  state: "success",
  session_id: CONVERSATION,
  completeness: "complete",
  events: Array.from({ length: count }, (_, i) => apiEvent({
    message_id: `mid-fulltail-${i}`,
    time: `2026-12-21T${String(10 + Math.floor(i / 60) % 24).padStart(2, "0")}:${String(i % 60).padStart(2, "0")}:00Z`,
    text: `full-tail turn ${i}`,
  })),
});

it("IT-CONSOLE-402-033: a full tail never evicts the restored browser-only history — the append is capped, the oldest tail part is withheld, the truncated note renders (CodeRabbit Major)", async () => {
  const originals = bulkRestoredMessages("orig", CHAT_HISTORY_MAX_MESSAGES - 50); // 150 of 200
  await seedSnapshot({ messages: originals });
  fetchMock.mockImplementation(transcriptRouteStub((id) => jsonResponse({ ...fullTailPage(200), session_id: id })));
  render(<ScopedOwner scope={SCOPE}><Chat.ChatPresenter /></ScopedOwner>);
  // The newest tail content renders (the cap keeps the NEWEST budget).
  await waitFor(() => expect(screen.getByText("full-tail turn 199")).toBeInTheDocument());
  await settleResync();
  // The honest truncated note: the oldest tail part was withheld.
  expect(screen.getByText("Recorded progress incomplete")).toBeInTheDocument();
  // The persisted snapshot never exceeded the cap and EVERY original
  // survived the save (pre-fix: the 150 originals + marker + 200-event
  // tail left only the newest ~200 entries — the originals were evicted).
  const keys = await deriveChatHistoryKeys(SCOPE, CONVERSATION);
  if (!keys) throw new Error("key derivation unavailable in test environment");
  const persisted = JSON.parse(String(localStorage.getItem(keys.snapshot))) as { messages: Array<{ id: string }> };
  expect(persisted.messages.length).toBeLessThanOrEqual(CHAT_HISTORY_MAX_MESSAGES);
  const persistedIds = new Set(persisted.messages.map((m) => m.id));
  for (const original of originals) {
    expect(persistedIds.has(original.id)).toBe(true);
  }
});

it("IT-CONSOLE-402-034: a restored conversation already at the cap appends NOTHING — the originals stay intact, no seam marker, the truncated note renders (CodeRabbit Major)", async () => {
  const originals = bulkRestoredMessages("cap", CHAT_HISTORY_MAX_MESSAGES); // at the cap: zero budget
  await seedSnapshot({ messages: originals });
  // The default route stub serves a one-event page — the guard withholds it.
  render(<ScopedOwner scope={SCOPE}><Chat.ChatPresenter /></ScopedOwner>);
  await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
  await settleResync();
  // Nothing appended and no seam marker (pre-fix: the event + marker
  // displaced the two oldest originals at save).
  expect(screen.queryByText(/Recorded progress since/i)).not.toBeInTheDocument();
  expect(screen.queryByText("Recorded tail turn")).not.toBeInTheDocument();
  // The honest note: recorded progress could not be shown without
  // destroying the restored history.
  expect(screen.getByText("Recorded progress incomplete")).toBeInTheDocument();
  // The persisted snapshot keeps EVERY original entry.
  const keys = await deriveChatHistoryKeys(SCOPE, CONVERSATION);
  if (!keys) throw new Error("key derivation unavailable in test environment");
  const persisted = JSON.parse(String(localStorage.getItem(keys.snapshot))) as { messages: Array<{ id: string }> };
  expect(persisted.messages).toHaveLength(CHAT_HISTORY_MAX_MESSAGES);
  const persistedIds = new Set(persisted.messages.map((m) => m.id));
  for (const original of originals) {
    expect(persistedIds.has(original.id)).toBe(true);
  }
});
