import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import React from "react";
import * as Chat from "./ChatContainer";
import { GlobalIdentityChip } from "./GlobalIdentityChip";
import { AuthContext } from "../providers/auth";
import { makeChipAuth } from "./banner-chip-test-support";
import { streamA2A } from "../lib/a2a-client";
import { subscribeRRStatus } from "../lib/a2a-status-client";
import { callMcpTool } from "../lib/mcp-client";
import { deriveChatHistoryKeys, CHAT_HISTORY_MAX_BYTES, CHAT_HISTORY_MAX_MESSAGES, CAPPED_GAP_FLOOR_UNBOUNDED, type ChatHistoryScope } from "../lib/chat-history-store";
import { jsonResponse, settleResync, expectedReadUrl, seedRawSnapshot, installScrollStubs, restoreScrollStubs, transcriptRouteStub } from "../lib/resync-test-utils";
import { CONVERSATION_ID_SLOT } from "../lib/page-chat-session";
import { TRANSCRIPT_API_VERSION, TRANSCRIPT_KIND, TAIL_DEFAULT, SESSION_EVENTS_PATH } from "../console/session-transcript-read";
import { RESYNC_TAIL_RETRY, RESYNC_WALK_MAX_PAGES } from "../hooks/useChat";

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

/** The raw stored object; fails visibly when the save has not landed. */
async function readRawPersistedSnapshot(): Promise<Record<string, unknown>> {
  const keys = await deriveChatHistoryKeys(SCOPE, CONVERSATION);
  if (!keys) throw new Error("key derivation unavailable in test environment");
  const raw = localStorage.getItem(keys.snapshot);
  expect(raw).not.toBeNull();
  return JSON.parse(raw!) as Record<string, unknown>;
}

/** The projected message view over the raw stored object. */
async function readPersistedSnapshot(): Promise<{ messages: Array<{ id?: string; text?: string; serverMessageId?: string; serverTime?: string }> }> {
  return (await readRawPersistedSnapshot()) as { messages: Array<{ id?: string; text?: string; serverMessageId?: string; serverTime?: string }> };
}

/** Monotonic RFC3339 timestamps: HH:MM:SS advancing i seconds from the hour, unique across any count. */
const monotonicTime = (i: number, hour = 9): string =>
  `2026-12-21T${String(hour).padStart(2, "0")}:${String(Math.floor(i / 60)).padStart(2, "0")}:${String(i % 60).padStart(2, "0")}Z`;

/** Seed the given count of stamped originals plus an unknown truncated tail; originals' max time is the saved floor. */
async function seedCappedTailScenario(originalsCount: number, tailLength: number, prefix = "capped"): Promise<void> {
  const originals = Array.from({ length: originalsCount }, (_, i) => ({
    id: `m-${i}`, role: "agent" as const, text: `original entry ${i}`, timestamp: i + 1,
    serverMessageId: `mid-orig-${i}`, serverTime: monotonicTime(i),
  }));
  await seedSnapshot({ stitchingProvenance: "bridge", messages: originals });
  const tail = Array.from({ length: tailLength }, (_, i) => apiEvent({
    message_id: `mid-${prefix}-${i}`, time: monotonicTime(i, 10), text: `${prefix} tail turn ${i}`,
  }));
  fetchMock.mockImplementation(transcriptRouteStub(() => jsonResponse(apiPage({ completeness: "truncated", events: tail }))));
}

/** The pre-change variant: an UNSTAMPED snapshot (no bridge stamp) — no exact-mode floor exists. */
async function seedCappedTailScenarioPreChange(originalsCount: number, tailLength: number, prefix = "capped"): Promise<void> {
  const originals = Array.from({ length: originalsCount }, (_, i) => ({
    id: `m-${i}`, role: "agent" as const, text: `original entry ${i}`, timestamp: i + 1,
  }));
  await seedSnapshot({ messages: originals });
  const tail = Array.from({ length: tailLength }, (_, i) => apiEvent({
    message_id: `mid-${prefix}-${i}`, time: monotonicTime(i, 10), text: `${prefix} tail turn ${i}`,
  }));
  fetchMock.mockImplementation(transcriptRouteStub(() => jsonResponse(apiPage({ completeness: "truncated", events: tail }))));
}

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
  const auth = makeChipAuth();
  render(
    <AuthContext.Provider value={auth}>
      <ScopedOwner scope={SCOPE}><GlobalIdentityChip /><Chat.ChatPresenter /></ScopedOwner>
    </AuthContext.Provider>,
  );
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
  // The lifecycle leg of the fence is EXERCISED on this cell's OWN fixture
  // (makeChipAuth's invalidate flips isCurrent — a no-op seam would leave
  // this false): the sweep path invalidates this tab's lifecycle.
  expect(auth.lifecycle!.isCurrent()).toBe(false);
  await waitFor(() => expect(screen.queryByText("Investigation summary")).not.toBeInTheDocument());
  await act(async () => { resolveRead!(jsonResponse(apiPage())); });
  // The shared settle flush: a future macrotask in the fence chain must not
  // let a broken fence pass this cell (round-2 hygiene finding 8).
  await settleResync();
  // The D6 commit fence's discriminator: with the fence commented out,
  // this cell FAILS at the "Recorded tail turn" DOM assertion below — the
  // owner stays
  // mounted after sign-out and a broken fence's commit renders the tail
  // text, so the negative assertions are real, not vacuous post-sign-out
  // no-ops. (The persisted-snapshot pin further below is a SWEEP-outcome
  // sanity pin, not a second fence proof — the persist effect is separately
  // fenced.)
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
  // mid-tie-0 is the snapshot's live part one under the amendment's stable
  // ids — the known key skips; only the unknown key appends.
  fetchMock.mockImplementation(transcriptRouteStub(() => jsonResponse(apiPage({ completeness: "truncated", events: [ apiEvent({ message_id: "mid-tie-0", text: "recorded copy of live part one (must skip)" }), apiEvent({ message_id: "mid-9", text: "genuinely new turn" }), ], }))));
  render(<ScopedOwner scope={SCOPE}><Chat.ChatPresenter /></ScopedOwner>);
  await waitFor(() => expect(screen.getByText("genuinely new turn")).toBeInTheDocument());
  expect(screen.queryByText("recorded copy of live part one (must skip)")).not.toBeInTheDocument();
  expect(screen.getByText("live part one")).toBeInTheDocument();
  expect(screen.getByText("Recorded progress incomplete")).toBeInTheDocument();
  await settleResync();
  const persisted = await readPersistedSnapshot();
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
  // Truncated appends keep their identity through the save.
  await settleResync();
  const persisted = await readPersistedSnapshot();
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
  // All keys known: exact-key skip empties the merge — nothing appends, no
  // seam marker — but the outcome is set outside the updater, so the
  // truncated note still renders.
  fetchMock.mockImplementation(transcriptRouteStub(() => jsonResponse(apiPage({ completeness: "truncated", events: [ apiEvent({ message_id: "mid-1", text: "recorded copy of the user turn (must skip)" }), apiEvent({ message_id: "mid-tie-0", text: "recorded copy of live part one (must skip)" }), ], }))));
  render(<ScopedOwner scope={SCOPE}><Chat.ChatPresenter /></ScopedOwner>);
  await settleResync();
  expect(screen.getByText("live part one")).toBeInTheDocument();
  expect(screen.queryByText("recorded copy of the user turn (must skip)")).not.toBeInTheDocument();
  expect(screen.queryByText("recorded copy of live part one (must skip)")).not.toBeInTheDocument();
  // Zero-delta: no seam marker labeled the boundary (pinned on the
  // persisted form — a wording change to the marker text cannot pass the
  // cell vacuously); the note still renders.
  expect(screen.queryByText(/Recorded progress since/i)).not.toBeInTheDocument();
  const persisted001 = await readRawPersistedSnapshot();
  expect((persisted001.messages as Array<{ resyncMarker?: boolean }>).some((m) => m.resyncMarker === true)).toBe(false);
  // The zero-delta walk-failure sets NO sticky marker — nothing
  // merged, nothing was buried, so there is no permanent gap to note; the
  // per-mount truncated outcome renders instead (IT-CONSOLE-466-003d's
  // companion arm: the appended condition of the marker gate).
  expect(persisted001.historyIncomplete).toBeUndefined();
  expect(screen.getByText("Recorded progress incomplete")).toBeInTheDocument();
});

it("IT-CONSOLE-425-002: a capped truncated append keeps the saved floor at the restored max — the withheld events stay re-FETCHABLE (CodeRabbit minor, #467)", async () => {
  // appendBudget 9 vs a 30-event tail: the guard withholds 21 locally, so
  // the kept events' pair strips and the saved floor stays at the
  // originals' max — the withheld turns are re-fetched every mount
  // (rendering needs budget; IT-425-004 pins the bound).
  await seedCappedTailScenario(CHAT_HISTORY_MAX_MESSAGES - 10, 30);
  render(<ScopedOwner scope={SCOPE}><Chat.ChatPresenter /></ScopedOwner>);
  await waitFor(() => expect(screen.getByText("capped tail turn 29")).toBeInTheDocument());
  await settleResync();
  expect(screen.getByText("Recorded progress incomplete")).toBeInTheDocument();
  const persisted = await readPersistedSnapshot();
  const appendedTexts = new Set(persisted.messages.map((m) => m.text).filter((t): t is string => (t ?? "").startsWith("capped tail turn")));
  expect(appendedTexts).toEqual(new Set(Array.from({ length: 9 }, (_, i) => `capped tail turn ${21 + i}`)));
  expect(persisted.messages.filter((m) => (m.text ?? "").startsWith("original entry")).length).toBe(CHAT_HISTORY_MAX_MESSAGES - 10);
  const appended = persisted.messages.filter((m) => (m.text ?? "").startsWith("capped tail turn"));
  expect(appended.every((m) => m.serverMessageId === undefined && m.serverTime === undefined)).toBe(true);
  const maxSavedTime = persisted.messages.reduce((max, m) => ((m.serverTime ?? "") > max ? m.serverTime! : max), "");
  expect(maxSavedTime).toBe(monotonicTime(CHAT_HISTORY_MAX_MESSAGES - 11));
});

it("IT-CONSOLE-425-003: the strip's exact boundary — unknown.length === appendBudget withholds NOTHING, the appends RETAIN their pair and advance the floor", async () => {
  // 191 originals leave appendBudget 8; the tail carries EXACTLY 8 —
  // nothing withheld, so the pair survives (a >= regression would strip
  // here and freeze the floor below still-reachable events).
  await seedCappedTailScenario(CHAT_HISTORY_MAX_MESSAGES - 9, 8, "boundary");
  render(<ScopedOwner scope={SCOPE}><Chat.ChatPresenter /></ScopedOwner>);
  await waitFor(() => expect(screen.getByText("boundary tail turn 7")).toBeInTheDocument());
  await settleResync();
  const persisted = await readPersistedSnapshot();
  const appendedTexts = new Set(persisted.messages.map((m) => m.text).filter((t): t is string => (t ?? "").startsWith("boundary tail turn")));
  expect(appendedTexts).toEqual(new Set(Array.from({ length: 8 }, (_, i) => `boundary tail turn ${i}`)));
  const appended = persisted.messages.filter((m) => (m.text ?? "").startsWith("boundary tail turn"));
  expect(appended.every((m) => m.serverMessageId !== undefined && m.serverTime !== undefined)).toBe(true);
  const maxSavedTime = persisted.messages.reduce((max, m) => ((m.serverTime ?? "") > max ? m.serverTime! : max), "");
  expect(maxSavedTime).toBe(monotonicTime(7, 10));
});

it("IT-CONSOLE-425-004: the fetch-only bound — a full snapshot re-FETCHES the withheld events every mount but renders none of them", async () => {
  // After the capped merge the snapshot sits at the count cap: zero
  // budget on every later mount, so the withheld events are re-fetched
  // from the preserved floor but never render; the note is the bound and
  // the kept set does not duplicate.
  await seedCappedTailScenario(CHAT_HISTORY_MAX_MESSAGES - 10, 30);
  const first = render(<ScopedOwner scope={SCOPE}><Chat.ChatPresenter /></ScopedOwner>);
  await waitFor(() => expect(screen.getByText("capped tail turn 29")).toBeInTheDocument());
  await settleResync();
  first.unmount();
  render(<ScopedOwner scope={SCOPE}><Chat.ChatPresenter /></ScopedOwner>);
  await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
  await settleResync();
  expect(retryReadUrl()).toContain(encodeURIComponent(monotonicTime(CHAT_HISTORY_MAX_MESSAGES - 11)));
  expect(screen.getByText("capped tail turn 29")).toBeInTheDocument();
  expect(screen.queryByText("capped tail turn 20")).not.toBeInTheDocument();
  expect(screen.getByText("Recorded progress incomplete")).toBeInTheDocument();
  const persisted = await readPersistedSnapshot();
  expect(persisted.messages.filter((m) => (m.text ?? "").startsWith("capped tail turn"))).toHaveLength(9);
});

it("IT-CONSOLE-425-007: the incomplete note survives remounts — a truncated merge persists the gap marker; an all-known complete read never clears it (CodeRabbit inline, #467)", async () => {
  // Mount 1: a truncated page appends an unknown event — the merge lands,
  // the note renders, and the save carries historyIncomplete.
  await seedSnapshot({
    stitchingProvenance: "bridge",
    messages: [
      { id: "m1", role: "user", text: "Investigate the alert", timestamp: 1, serverMessageId: "mid-1", serverTime: "2026-12-21T09:30:00Z" },
    ],
  });
  fetchMock.mockImplementation(transcriptRouteStub(() => jsonResponse(apiPage({ completeness: "truncated", events: [apiEvent({ message_id: "mid-gap", text: "genuinely new turn" })] }))));
  const first = render(<ScopedOwner scope={SCOPE}><Chat.ChatPresenter /></ScopedOwner>);
  await waitFor(() => expect(screen.getByText("genuinely new turn")).toBeInTheDocument());
  await settleResync();
  expect(screen.getByText("Recorded progress incomplete")).toBeInTheDocument();
  expect((await readRawPersistedSnapshot()).historyIncomplete).toBe(true);
  first.unmount();
  // Mount 2: the floor advanced past the cut; the read returns ONLY the
  // already-known event as COMPLETE — the honest zero-delta "applied"
  // outcome — yet the note STILL renders from the persisted marker.
  // Mount 1's fetches are cleared first: mount 1 issues TWO reads of its
  // own under the backward walk (the truncated page walks once, the stub
  // re-serves it, the no-progress guard fails the walk), so the REMOUNT's
  // read is pinned by a RELATIVE count, not the accumulated total.
  fetchMock.mockClear();
  fetchMock.mockImplementation(transcriptRouteStub(() => jsonResponse(apiPage({ completeness: "complete", events: [apiEvent({ message_id: "mid-gap", text: "genuinely new turn" })] }))));
  render(<ScopedOwner scope={SCOPE}><Chat.ChatPresenter /></ScopedOwner>);
  await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
  await settleResync();
  expect(screen.getByText("genuinely new turn")).toBeInTheDocument();
  expect(screen.getByText("Recorded progress incomplete")).toBeInTheDocument();
});

it("IT-CONSOLE-425-008: the explicit clear drops the gap marker — the successor conversation renders no incomplete note (the automatic rotation carries it; its machinery is the #397 surface)", async () => {
  // A truncated merge sets the marker; the New-conversation clear DISCARDS
  // the transcript, so the marker retires with it — the successor renders
  // no note. The AUTOMATIC rotation instead retains the transcript and
  // carries the marker through the rekey (useChat's resetContext path);
  // its trigger machinery is the terminal-followup surface, probed
  // there (the reset-cell convention).
  await seedSnapshot({
    stitchingProvenance: "bridge",
    messages: [
      { id: "m1", role: "user", text: "Investigate the alert", timestamp: 1, serverMessageId: "mid-1", serverTime: "2026-12-21T09:30:00Z" },
    ],
  });
  fetchMock.mockImplementation(transcriptRouteStub(() => jsonResponse(apiPage({ completeness: "truncated", events: [apiEvent({ message_id: "mid-gap", text: "genuinely new turn" })] }))));
  render(<ScopedOwner scope={SCOPE}><Chat.ChatPresenter /></ScopedOwner>);
  await waitFor(() => expect(screen.getByText("genuinely new turn")).toBeInTheDocument());
  await settleResync();
  expect(screen.getByText("Recorded progress incomplete")).toBeInTheDocument();
  // The explicit clear: New conversation → clear history.
  fireEvent.click(screen.getByRole("button", { name: /new conversation/i }));
  fireEvent.click(screen.getByRole("button", { name: /clear history/i }));
  await waitFor(() => expect(screen.queryByText("Recorded progress incomplete")).not.toBeInTheDocument());
  await settleResync();
  // The explicit clear DISCARDS the drawer — the CONVERSATION-keyed
  // snapshot is gone, the marker with it.
  expect(localStorage.getItem((await deriveChatHistoryKeys(SCOPE, CONVERSATION))!.snapshot)).toBeNull();
});

it("IT-CONSOLE-425-009: the strip's off-by-one boundary — budget+1 withholds EXACTLY ONE event and strips ALL kept pairs (the >-vs->= companion probe)", async () => {
  // 191 originals leave appendBudget 8; the tail carries 9 — ONE over: the
  // guard withholds exactly the oldest, and ALL kept events strip their
  // pair (the strip is all-or-nothing, never per-event).
  await seedCappedTailScenario(CHAT_HISTORY_MAX_MESSAGES - 9, 9, "offby");
  render(<ScopedOwner scope={SCOPE}><Chat.ChatPresenter /></ScopedOwner>);
  await waitFor(() => expect(screen.getByText("offby tail turn 8")).toBeInTheDocument());
  await settleResync();
  expect(screen.getByText("Recorded progress incomplete")).toBeInTheDocument();
  const persisted = await readPersistedSnapshot();
  const appendedTexts = new Set(persisted.messages.map((m) => m.text).filter((t): t is string => (t ?? "").startsWith("offby tail turn")));
  expect(appendedTexts).toEqual(new Set(Array.from({ length: 8 }, (_, i) => `offby tail turn ${1 + i}`)));
  const appended = persisted.messages.filter((m) => (m.text ?? "").startsWith("offby tail turn"));
  expect(appended.every((m) => m.serverMessageId === undefined && m.serverTime === undefined)).toBe(true);
  const maxSavedTime = persisted.messages.reduce((max, m) => ((m.serverTime ?? "") > max ? m.serverTime! : max), "");
  expect(maxSavedTime).toBe(monotonicTime(CHAT_HISTORY_MAX_MESSAGES - 10));
});

it("IT-CONSOLE-425-010: the marker's defining distinction — a COMPLETE page with a capped tail never PERSISTS the marker (the recoverable gap); the remount's note renders from its own outcome", async () => {
  // The contract's discriminator: the sticky marker exists ONLY for
  // permanent gaps. A complete page whose tail the guard capped is
  // re-fetchable (the strip keeps the floor), so no marker persists —
  // the remount's note (should one render) comes from its OWN outcome,
  // never the persisted field. The builder seeds the snapshot; its
  // truncated-page mock is deliberately overridden below — this cell
  // serves its own COMPLETE page.
  await seedCappedTailScenario(CHAT_HISTORY_MAX_MESSAGES - 10, 30, "recover");
  fetchMock.mockImplementation(transcriptRouteStub(() => jsonResponse(apiPage({ completeness: "complete", events: Array.from({ length: 30 }, (_, i) => apiEvent({ message_id: `mid-recover-${i}`, time: monotonicTime(i, 10), text: `recover tail turn ${i}` })) }))));
  const first = render(<ScopedOwner scope={SCOPE}><Chat.ChatPresenter /></ScopedOwner>);
  await waitFor(() => expect(screen.getByText("recover tail turn 29")).toBeInTheDocument());
  await settleResync();
  expect(screen.getByText("Recorded progress incomplete")).toBeInTheDocument();
  // Non-vacuous absence: the merge APPENDED nine events, so the saved
  // snapshot differs from the seed — the field's absence is the post-merge
  // save's, not the seed's.
  const saved010 = await readRawPersistedSnapshot();
  expect((saved010.messages as unknown[]).length).toBeGreaterThan(CHAT_HISTORY_MAX_MESSAGES - 10);
  expect(saved010.historyIncomplete).toBeUndefined();
  first.unmount();
  render(<ScopedOwner scope={SCOPE}><Chat.ChatPresenter /></ScopedOwner>);
  await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
  await settleResync();
  // The re-fetch re-caps (the snapshot sits at the count cap), so the
  // truncated note STILL renders — from the OUTCOME, the honest
  // still-not-shown signal. The marker's absence is the raw-snapshot
  // assertion above: the gap is recoverable, never persisted.
  expect(screen.getByText("Recorded progress incomplete")).toBeInTheDocument();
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
// The store's count cap bounds the save to CHAT_HISTORY_MAX_MESSAGES
// entries; pre-fix, a full tail (or repeated unkeyed tails) displaced the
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
  const persisted = await readPersistedSnapshot();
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
  const persisted = await readPersistedSnapshot();
  expect(persisted.messages).toHaveLength(CHAT_HISTORY_MAX_MESSAGES);
  const persistedIds = new Set(persisted.messages.map((m) => m.id));
  for (const original of originals) {
    expect(persistedIds.has(original.id)).toBe(true);
  }
});

// ─── the backward walk ────────────────────────────────────────────────────────
// Control objectives: AU-2/AU-3 (audit-trail fidelity of recovered history),
// AC-6 (exact-key stitching in either completeness), SOC2 CC6.1 (honest
// rendering of unavailable history). Option A: a
// failed walk's retained stamps bury the un-walked remainder below the next
// mount's floor; the marker is the honest standing note.

/** A transcript server sequenced by CURSOR-READ COUNT since the last
 * mockClear: the first read answers pages[0]; the Nth cursor read answers
 * pages[N]. An over-fetch past the provided pages increments
 * walkServerOverfetch and throws (the adapter maps the throw to a
 * transport failure, so the throw alone cannot fail a cell — cells assert
 * walkServerOverfetch === 0 to catch a cap-ignoring regression loudly,
 * alongside the exact per-run cursor-call count). */
let walkServerOverfetch = 0;
const walkServer = (pages: Array<(url: string) => Response | Promise<Response>>) =>
  transcriptRouteStub((_id, url) => {
    const isCursorRead = /[?&]cursor=/.test(url);
    const index = fetchMock.mock.calls.filter(([u]) => /[?&]cursor=/.test(String(u))).length;
    const page = isCursorRead ? pages[index] : pages[0]!;
    if (!page) {
      walkServerOverfetch += 1;
      throw new Error(`walkServer over-fetch: cursor read #${index + 1} with only ${pages.length} pages stubbed`);
    }
    return page(url);
  });

const seedBridge = (count: number) => seedSnapshot({
  stitchingProvenance: "bridge",
  messages: Array.from({ length: count }, (_, i) => ({
    id: `m-${i}`, role: "user" as const, text: `restored turn ${i}`, timestamp: i + 1,
    serverMessageId: `mid-orig-${i}`, serverTime: monotonicTime(i),
  })),
});

it("IT-CONSOLE-466-001: the walk descends by the page's FIRST WIRE EVENT (not the time sort) and a fully-recovered window renders NO note (kubernaut#2952)", async () => {
  // Named defects: (a) the un-walked cut renders as permanently incomplete;
  // (b) a time-sorted cursor stalls the walk — the top page's first wire
  // event is time-NEWER than its second, so the time sort would pick the
  // wrong descent key.
  await seedBridge(2);
  const topPage = () => jsonResponse(apiPage({
    completeness: "truncated",
    events: [
      apiEvent({ message_id: "mid-9", time: "2026-12-21T10:00:00Z", text: "top turn nine" }),
      apiEvent({ message_id: "mid-cut-1", time: "2026-12-21T09:30:00Z", text: "cut turn one" }),
    ],
  }));
  const walkedPage = () => jsonResponse(apiPage({
    completeness: "complete",
    events: [apiEvent({ message_id: "mid-cut-2", time: "2026-12-21T09:15:00Z", text: "cut turn two" })],
  }));
  fetchMock.mockImplementation(walkServer([topPage, walkedPage]));
  render(<ScopedOwner scope={SCOPE}><Chat.ChatPresenter /></ScopedOwner>);
  await waitFor(() => expect(screen.getByText("cut turn two")).toBeInTheDocument());
  await settleResync();
  // Exactly one walk page, descended by the FIRST wire event.
  expect(fetchMock).toHaveBeenCalledTimes(2);
  const walkUrl = fetchMock.mock.calls[1]![0] as string;
  expect(walkUrl).toContain("cursor=mid-9");
  expect(walkUrl).toContain(`after=${encodeURIComponent(monotonicTime(1))}`);
  expect(screen.getByText("cut turn one")).toBeInTheDocument();
  // Fully recovered: no incomplete note, no sticky marker.
  expect(screen.queryByText("Recorded progress incomplete")).not.toBeInTheDocument();
  expect((await readRawPersistedSnapshot()).historyIncomplete).toBeUndefined();
});

it("IT-CONSOLE-466-002: a mid-walk 404 not_found is the honest limit — the collected pages merge with stamps, the note renders, and the marker persists across remount (Option A)", async () => {
  await seedBridge(2);
  const topPage = () => jsonResponse(apiPage({
    completeness: "truncated",
    events: [apiEvent({ message_id: "mid-gap", text: "restart-lost tail" })],
  }));
  const notFound = () => jsonResponse({ state: "not_found", message: "gone" }, 404);
  fetchMock.mockImplementation(walkServer([topPage, notFound]));
  const first = render(<ScopedOwner scope={SCOPE}><Chat.ChatPresenter /></ScopedOwner>);
  await waitFor(() => expect(screen.getByText("restart-lost tail")).toBeInTheDocument());
  await settleResync();
  expect(screen.getByText("Recorded progress incomplete")).toBeInTheDocument();
  const persisted = await readPersistedSnapshot();
  const appended = persisted.messages.find((m) => m.text === "restart-lost tail");
  expect(appended?.serverMessageId).toBe("mid-gap"); // stamps retained (uncapped arm)
  expect((await readRawPersistedSnapshot()).historyIncomplete).toBe(true);
  first.unmount();
  // Remount: the advanced floor serves a complete zero-delta page; the note
  // STILL renders from the persisted marker (M-6 carry). The count is
  // RELATIVE (mockClear after unmount) — it pins the remount's own read,
  // not the accumulated history.
  fetchMock.mockClear();
  fetchMock.mockImplementation(transcriptRouteStub(() => jsonResponse(apiPage({ state: "empty", completeness: "complete", events: [] }))));
  render(<ScopedOwner scope={SCOPE}><Chat.ChatPresenter /></ScopedOwner>);
  await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
  await settleResync();
  expect(screen.getByText("Recorded progress incomplete")).toBeInTheDocument();
});

it("IT-CONSOLE-466-003: mid-walk failing exits — the per-page smaller-tail retry continues the walk; a failed retry sets the marker; a capped co-fire strips and sets none; a zero-delta failure sets none", async () => {
  // (a) 503 then a successful smaller-tail retry: the walk continues and the
  // retried page counts once against the cap.
  await seedBridge(2);
  const topPage = () => jsonResponse(apiPage({
    completeness: "truncated",
    events: [apiEvent({ message_id: "mid-a", text: "walked top event" })],
  }));
  const unavailable = () => jsonResponse({ state: "unavailable" }, 503);
  const retried = () => jsonResponse(apiPage({
    completeness: "complete",
    events: [apiEvent({ message_id: "mid-a-done", text: "retried completion" })],
  }));
  fetchMock.mockImplementation(walkServer([topPage, unavailable, retried]));
  const armA = render(<ScopedOwner scope={SCOPE}><Chat.ChatPresenter /></ScopedOwner>);
  await waitFor(() => expect(screen.getByText("retried completion")).toBeInTheDocument());
  await settleResync();
  expect(fetchMock).toHaveBeenCalledTimes(3);
  const retryUrl = fetchMock.mock.calls[2]![0] as string;
  expect(retryUrl).toContain("cursor=mid-a");
  expect(retryUrl).toContain(`tail=${RESYNC_TAIL_RETRY}`);
  expect(screen.queryByText("Recorded progress incomplete")).not.toBeInTheDocument();
  armA.unmount();

  // (b) A failed retry: stamps retained + the marker persisted.
  sessionStorage.clear();
  localStorage.clear();
  await seedBridge(2);
  fetchMock.mockClear();
  fetchMock.mockImplementation(walkServer([topPage, unavailable, unavailable]));
  const armB = render(<ScopedOwner scope={SCOPE}><Chat.ChatPresenter /></ScopedOwner>);
  await waitFor(() => expect(screen.getByText("walked top event")).toBeInTheDocument());
  await settleResync();
  expect(screen.getByText("Recorded progress incomplete")).toBeInTheDocument();
  expect((await readRawPersistedSnapshot()).historyIncomplete).toBe(true);
  armB.unmount();

  // (c) A capped co-fire: the R7 strip preserves the floor — NO marker.
  sessionStorage.clear();
  localStorage.clear();
  await seedCappedTailScenario(CHAT_HISTORY_MAX_MESSAGES - 10, 30, "wcap");
  const armC = render(<ScopedOwner scope={SCOPE}><Chat.ChatPresenter /></ScopedOwner>);
  await waitFor(() => expect(screen.getByText("wcap tail turn 29")).toBeInTheDocument());
  await settleResync();
  expect(screen.getByText("Recorded progress incomplete")).toBeInTheDocument();
  const cappedRaw = await readRawPersistedSnapshot();
  expect(cappedRaw.historyIncomplete).toBeUndefined();
  const cappedAppended = (cappedRaw.messages as Array<{ text?: string; serverMessageId?: string }>).filter((m) => (m.text ?? "").startsWith("wcap tail turn"));
  // The length guard first — `every` on an empty array is vacuously true,
  // so a stamp-stripping regression that dropped the appends entirely would
  // pass without it. The R7 scenario keeps exactly the budget (9).
  expect(cappedAppended).toHaveLength(9);
  expect(cappedAppended.every((m) => m.serverMessageId === undefined)).toBe(true);
  armC.unmount();

  // (d-bis) The FIRST read's 503 retry feeding a TRUNCATED result: the walk
  // seeds from the POST-RETRY page (fixture-charter graduation — the
  // composition was unpinned). Retry URL: same session, smaller tail, the
  // stored floor, no cursor; the walk's cursor derives from the post-retry
  // page's first wire event.
  sessionStorage.clear();
  localStorage.clear();
  await seedBridge(2);
  fetchMock.mockClear();
  const retriedTop = () => jsonResponse(apiPage({
    completeness: "truncated",
    events: [apiEvent({ message_id: "mid-e-top", time: "2026-12-21T09:30:00Z", text: "retry-seeded top" })],
  }));
  fetchMock.mockImplementation(transcriptRouteStub((_id, url) => {
    if (url.includes(`tail=${RESYNC_TAIL_RETRY}`)) return retriedTop();
    if (url.includes("cursor=")) return jsonResponse(apiPage({
      completeness: "complete",
      events: [apiEvent({ message_id: "mid-e-walked", time: "2026-12-21T09:20:00Z", text: "retry-seeded walked" })],
    }));
    return jsonResponse({ state: "unavailable" }, 503);
  }));
  const armDBis = render(<ScopedOwner scope={SCOPE}><Chat.ChatPresenter /></ScopedOwner>);
  await waitFor(() => expect(screen.getByText("retry-seeded walked")).toBeInTheDocument());
  await settleResync();
  // Call order: [0] the first read (tail default, no cursor — 503),
  // [1] the smaller-tail retry (no cursor — truncated), [2] the walk
  // (cursor, default tail — complete).
  const firstUrl466 = fetchMock.mock.calls[0]![0] as string;
  expect(firstUrl466).not.toContain("cursor=");
  expect(firstUrl466).toContain(`tail=${TAIL_DEFAULT}`);
  const retryUrl466 = fetchMock.mock.calls[1]![0] as string;
  expect(retryUrl466).not.toContain("cursor=");
  expect(retryUrl466).toContain(`tail=${RESYNC_TAIL_RETRY}`);
  const walkUrl466 = fetchMock.mock.calls[2]![0] as string;
  expect(walkUrl466).toContain("cursor=mid-e-top");
  expect(walkUrl466).toContain(`tail=${TAIL_DEFAULT}`);
  expect(screen.queryByText("Recorded progress incomplete")).not.toBeInTheDocument();
  const persisted466 = await readPersistedSnapshot();
  expect(persisted466.messages.find((m) => m.text === "retry-seeded top")?.serverMessageId).toBe("mid-e-top");
  expect(persisted466.messages.find((m) => m.text === "retry-seeded walked")?.serverMessageId).toBe("mid-e-walked");
  expect((await readRawPersistedSnapshot()).historyIncomplete).toBeUndefined();
  armDBis.unmount();

  // (d) A zero-delta failing walk: nothing merged, nothing buried — no
  // marker; the per-mount note renders.
  sessionStorage.clear();
  localStorage.clear();
  await seedSnapshot({
    stitchingProvenance: "bridge",
    messages: [{ id: "m1", role: "user", text: "Investigate the alert", timestamp: 1, serverMessageId: "mid-zd", serverTime: "2026-12-21T09:30:00Z" }],
  });
  fetchMock.mockImplementation(walkServer([
    () => jsonResponse(apiPage({ completeness: "truncated", events: [apiEvent({ message_id: "mid-zd", text: "known copy" })] })),
    unavailable,
    unavailable,
  ]));
  const armD = render(<ScopedOwner scope={SCOPE}><Chat.ChatPresenter /></ScopedOwner>);
  await settleResync();
  expect(screen.queryByText("known copy")).not.toBeInTheDocument();
  expect(screen.getByText("Recorded progress incomplete")).toBeInTheDocument();
  expect((await readRawPersistedSnapshot()).historyIncomplete).toBeUndefined();
  armD.unmount();
});

it("IT-CONSOLE-466-004: bounded-walk arms — the page cap stops the walk with the marker set; the no-progress guard exits instead of looping", async () => {
  // (a) The page cap: a TINY-UNKNOWN server (one new event per page, always
  // truncated — full pages would hit the budget shortcut first, the capped
  // arm). Uncapped: 25 × 1 ≤ the budget at restored=2.
  await seedBridge(2);
  walkServerOverfetch = 0; // arm-local: earlier cells' walkServers share the module-scope flag
  const tinyPages: Array<(url: string) => Response> = [() => jsonResponse(apiPage({
    completeness: "truncated",
    events: [apiEvent({ message_id: "mid-tiny-0", text: "tiny turn 0" })],
  }))];
  for (let i = 1; i < RESYNC_WALK_MAX_PAGES; i++) {
    tinyPages.push(() => jsonResponse(apiPage({
      completeness: "truncated",
      events: [apiEvent({ message_id: `mid-tiny-${i}`, text: `tiny turn ${i}`, time: monotonicTime(i) })],
    })));
  }
  fetchMock.mockImplementation(walkServer(tinyPages));
  const armA = render(<ScopedOwner scope={SCOPE}><Chat.ChatPresenter /></ScopedOwner>);
  await waitFor(() => expect(screen.getByText(`tiny turn ${RESYNC_WALK_MAX_PAGES - 1}`)).toBeInTheDocument());
  await settleResync();
  // Bounded: the first read + exactly RESYNC_WALK_MAX_PAGES - 1 walk pages
  // (this harness renders without StrictMode — one effect run per mount).
  // The exact count AND the over-fetch side channel both fail a
  // cap-ignoring regression: a cap-less walk over-fetches (flag > 0) and
  // issues more cursor calls than the bound.
  expect(walkServerOverfetch).toBe(0);
  const cursorCallsA = fetchMock.mock.calls.filter(([u]) => String(u).includes("cursor=")).length;
  expect(cursorCallsA).toBe(RESYNC_WALK_MAX_PAGES - 1);
  expect(screen.getByText("Recorded progress incomplete")).toBeInTheDocument();
  expect((await readRawPersistedSnapshot()).historyIncomplete).toBe(true);
  armA.unmount();

  // (b) The no-progress guard: a page re-serving the previous cursor's
  // event as its first ends the walk (uncapped: the marker sets).
  sessionStorage.clear();
  localStorage.clear();
  await seedBridge(2);
  const stuckPage = () => jsonResponse(apiPage({
    completeness: "truncated",
    events: [apiEvent({ message_id: "mid-stuck", text: "stuck turn" })],
  }));
  fetchMock.mockClear();
  fetchMock.mockImplementation(walkServer([stuckPage, stuckPage]));
  const armB = render(<ScopedOwner scope={SCOPE}><Chat.ChatPresenter /></ScopedOwner>);
  await waitFor(() => expect(screen.getByText("stuck turn")).toBeInTheDocument());
  await settleResync();
  // The guard fires at the no-progress candidate: exactly ONE walk page is
  // fetched before the repeat candidate ends the walk — never a loop, and
  // never a silent no-descent abort (a regression that skips the walk
  // entirely issues ZERO cursor calls and fails this exact bound).
  const cursorCallsB = fetchMock.mock.calls.filter(([u]) => String(u).includes("cursor=")).length;
  expect(cursorCallsB).toBe(1);
  expect(screen.getByText("Recorded progress incomplete")).toBeInTheDocument();
  expect((await readRawPersistedSnapshot()).historyIncomplete).toBe(true);
  armB.unmount();
});

it("IT-CONSOLE-466-005: pre-change mode — a COMPLETE walk keeps the recorded-append outcome and stamps (mode escalation); a failing walk still retains stamps and sets the marker", async () => {
  // (a) Complete walk.
  await seedSnapshot();
  fetchMock.mockImplementation(walkServer([
    () => jsonResponse(apiPage({ completeness: "truncated", events: [apiEvent({ message_id: "mid-pc-1", text: "prechange top" })] })),
    () => jsonResponse(apiPage({ completeness: "complete", events: [apiEvent({ message_id: "mid-pc-2", text: "prechange walked", time: "2026-12-21T09:00:00Z" })] })),
  ]));
  const armA = render(<ScopedOwner scope={SCOPE}><Chat.ChatPresenter /></ScopedOwner>);
  await waitFor(() => expect(screen.getByText("prechange walked")).toBeInTheDocument());
  await settleResync();
  expect(screen.getByText("Recorded progress added")).toBeInTheDocument();
  const persisted = await readPersistedSnapshot();
  const appended = persisted.messages.find((m) => m.text === "prechange walked");
  expect(appended?.serverMessageId).toBe("mid-pc-2");
  expect((await readRawPersistedSnapshot()).historyIncomplete).toBeUndefined();
  armA.unmount();

  // (b) Failing walk: stamps retained (escalation must survive) + marker.
  sessionStorage.clear();
  localStorage.clear();
  await seedSnapshot();
  fetchMock.mockClear();
  const unavailable = () => jsonResponse({ state: "unavailable" }, 503);
  fetchMock.mockImplementation(walkServer([
    () => jsonResponse(apiPage({ completeness: "truncated", events: [apiEvent({ message_id: "mid-pc-3", text: "prechange fail top" })] })),
    unavailable,
    unavailable,
  ]));
  const armB = render(<ScopedOwner scope={SCOPE}><Chat.ChatPresenter /></ScopedOwner>);
  await waitFor(() => expect(screen.getByText("prechange fail top")).toBeInTheDocument());
  await settleResync();
  const persistedB = await readPersistedSnapshot();
  const appendedB = persistedB.messages.find((m) => m.text === "prechange fail top");
  expect(appendedB?.serverMessageId).toBe("mid-pc-3");
  expect((await readRawPersistedSnapshot()).historyIncomplete).toBe(true);
  armB.unmount();
});

it("IT-CONSOLE-466-006: unmount mid-walk stops the fetch chain and commits nothing — the aborted run leaves no trace", async () => {
  await seedBridge(2);
  let releaseWalk: ((r: Response) => void) | undefined;
  fetchMock.mockImplementation(walkServer([
    () => jsonResponse(apiPage({ completeness: "truncated", events: [apiEvent({ message_id: "mid-u", text: "unmount top" })] })),
    () => new Promise<Response>((resolve) => { releaseWalk = resolve; }),
  ]));
  const mounted = render(<ScopedOwner scope={SCOPE}><Chat.ChatPresenter /></ScopedOwner>);
  await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
  mounted.unmount();
  const callsAtUnmount = fetchMock.mock.calls.length;
  // The drawer's raw snapshot BEFORE the delayed resolution — a commit
  // after this point would add the walked content to it.
  const keys006 = await deriveChatHistoryKeys(SCOPE, CONVERSATION);
  if (!keys006) throw new Error("key derivation unavailable in test environment");
  const persistedBefore = localStorage.getItem(keys006.snapshot);
  await act(async () => { releaseWalk!(jsonResponse(apiPage({ completeness: "complete", events: [apiEvent({ message_id: "mid-u2", text: "must not render" })] }))); });
  await settleResync();
  expect(fetchMock.mock.calls.length).toBe(callsAtUnmount); // no further pages
  // The commit-falsifying assertion: the drawer's raw snapshot is
  // byte-identical to its pre-resolution state — the aborted run persisted
  // NOTHING. (The raw VALUE, not JSON.stringify(localStorage) — a jsdom
  // Storage serializes to "{}" and would pass vacuously.)
  expect(localStorage.getItem(keys006.snapshot)).toBe(persistedBefore);
});

it("IT-CONSOLE-466-007: the unload flush's marker authority is the hook's SYNCHRONOUS ref, not the stored value", async () => {
  // Named defect: the flush previously OMITTED historyIncomplete,
  // so the store carried the STALE stored value — a tab closed before the
  // save effect landed would persist stamped walk appends with no marker
  // (burial without a note). The stale-stored state is simulated by writing
  // the raw snapshot WITHOUT the marker after the merge: the flush must
  // re-stamp it from the ref (the omit-carry would preserve the stale
  // absence).
  await seedBridge(2);
  const unavailable = () => jsonResponse({ state: "unavailable" }, 503);
  fetchMock.mockImplementation(walkServer([
    () => jsonResponse(apiPage({ completeness: "truncated", events: [apiEvent({ message_id: "mid-fl", text: "flush fail top" })] })),
    unavailable,
    unavailable,
  ]));
  render(<ScopedOwner scope={SCOPE}><Chat.ChatPresenter /></ScopedOwner>);
  await waitFor(() => expect(screen.getByText("flush fail top")).toBeInTheDocument());
  await settleResync();
  expect((await readRawPersistedSnapshot()).historyIncomplete).toBe(true);
  // Simulate the stale stored value (the save effect has not landed the
  // marker — the interleave window's observable).
  const keys = await deriveChatHistoryKeys(SCOPE, CONVERSATION);
  if (!keys) throw new Error("key derivation unavailable in test environment");
  const stale = JSON.parse(localStorage.getItem(keys.snapshot)!) as Record<string, unknown>;
  delete stale.historyIncomplete;
  localStorage.setItem(keys.snapshot, JSON.stringify(stale));
  expect((await readRawPersistedSnapshot()).historyIncomplete).toBeUndefined();
  // The pagehide flush writes the marker from the ref.
  fireEvent(window, new Event("pagehide"));
  await waitFor(async () => {
    expect((await readRawPersistedSnapshot()).historyIncomplete).toBe(true);
  });
  const persisted = await readPersistedSnapshot();
  const appended = persisted.messages.find((m) => m.text === "flush fail top");
  expect(appended?.serverMessageId).toBe("mid-fl"); // the stamped appends persisted
});

// ─── the trim-loss marker, the capped-gap checkpoint, and the burial gate ─────

it("IT-CONSOLE-466-008: a completed walk whose recovered content the byte trim evicts sets the sticky marker in the same mount", async () => {
  await seedBridge(2);
  const bigWalk = () => jsonResponse(apiPage({
    completeness: "truncated",
    events: Array.from({ length: 8 }, (_, i) => apiEvent({ message_id: `mid-bw-${i}`, time: monotonicTime(i, 10), text: "B".repeat(Math.floor(CHAT_HISTORY_MAX_BYTES / 3)) })),
  }));
  const walkedComplete = () => jsonResponse(apiPage({ state: "empty", completeness: "complete", events: [] }));
  fetchMock.mockImplementation(walkServer([bigWalk, walkedComplete]));
  render(<ScopedOwner scope={SCOPE}><Chat.ChatPresenter /></ScopedOwner>);
  await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2)); // the walk's completion page
  await settleResync();
  // The byte trim evicted some recovered COMPLETE pairs; the store-atomic
  // persist landed the marker in the message-change save.
  const raw8 = await readRawPersistedSnapshot();
  expect(raw8.historyIncomplete).toBe(true);
  const survivingBs = (raw8.messages as Array<{ text?: string }>).filter((m) => (m.text ?? "").startsWith("B".repeat(8)));
  expect(survivingBs.length).toBeGreaterThan(0); // the anchor survives
  expect(survivingBs.length).toBeLessThan(8); // the older pairs were evicted
  expect(screen.getByText("Recorded progress incomplete")).toBeInTheDocument(); // the note renders in-mount
}, 20000);

it("IT-CONSOLE-466-008b: the pagehide flush's trim persists the marker in its FIRST write and renders the note (the streaming window)", async () => {
  // Restored content near the byte budget; a live streamed message pushes it
  // over. The hook's save effect is DISABLED while streaming (isStreaming), so
  // the FIRST trimming save is the flush itself — the store-atomic persist is
  // the only thing that can land the marker there.
  await seedSnapshot({
    stitchingProvenance: "bridge",
    messages: [
      { id: "fl-1", role: "agent", text: "L".repeat(80_000), timestamp: 1, serverMessageId: "mid-fl-1", serverTime: "2026-12-21T09:00:00Z" },
      { id: "fl-2", role: "agent", text: "L".repeat(80_000), timestamp: 2, serverMessageId: "mid-fl-2", serverTime: "2026-12-21T09:00:01Z" },
    ],
  });
  fetchMock.mockImplementation(transcriptRouteStub(() => jsonResponse(apiPage({ state: "empty", completeness: "complete", events: [] }))));
  render(<ScopedOwner scope={SCOPE}><Chat.ChatPresenter /></ScopedOwner>);
  await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
  await settleResync();
  // Start a stream and emit a huge live message; the default never-resolving
  // completion keeps the stream ACTIVE (the save effect disabled).
  vi.mocked(streamA2A).mockImplementationOnce(async (_request, options) => {
    options.onEvent({ kind: "artifact-update", taskId: "t-fl", contextId: CONVERSATION, artifact: { artifactId: "a-fl", parts: [{ kind: "text", text: "V".repeat(150_000) }] }, lastChunk: true, append: false });
    await new Promise(() => {}); // never completes: isStreaming stays true
  });
  const input = screen.getByRole("textbox", { name: /type your message/i });
  fireEvent.change(input, { target: { value: "trigger the stream" } });
  fireEvent.keyDown(input, { key: "Enter", code: "Enter" });
  // The send consumed the draft and the streamed message rendered (the
  // stream stays ACTIVE — the never-resolving completion).
  await waitFor(() => expect((screen.getByRole("textbox", { name: /type your message/i }) as HTMLTextAreaElement).value).toBe(""));
  // The flush (the draft-debounce timer or the pagehide below — both are
  // persistSnapshot): the trimming save lands the marker in its FIRST
  // write (store-atomic) — an explicit-false input cannot suppress it.
  // The note must render in the LIVE mount regardless of which flush
  // path fired (markHistoryIncomplete synced the state, not just the
  // ref). No pre-flush absence assertion: the 250ms draft timer makes
  // the first-flush timing load-dependent.
  await waitFor(async () => {
    expect((await readRawPersistedSnapshot()).historyIncomplete).toBe(true);
  });
  fireEvent(window, new Event("pagehide"));
  await waitFor(async () => {
    expect((await readRawPersistedSnapshot()).historyIncomplete).toBe(true);
  });
  expect(screen.getByText("Recorded progress incomplete")).toBeInTheDocument();
}, 20000);

it("IT-CONSOLE-466-009: the capped-gap checkpoint — the finding's own shape: capped exit records the withheld boundary; a floor past it converts; the checkpoint retires", async () => {
  // 190 restored (floor 09:03:09), 30 unknown at 10:00 on a truncated page:
  // budget 9 withholds 21; the walk stopped TRUNCATED with un-walked pages
  // below, so the checkpoint is the CONSERVATIVE old floor (see the
  // assertion below — never the fetched withheld boundary), and NO marker
  // is set (the withheld gap stays re-fetchable at the preserved floor
  // until a stamp passes it).
  await seedCappedTailScenario(CHAT_HISTORY_MAX_MESSAGES - 10, 30, "cgap");
  const first = render(<ScopedOwner scope={SCOPE}><Chat.ChatPresenter /></ScopedOwner>);
  await waitFor(() => expect(screen.getByText("cgap tail turn 29")).toBeInTheDocument());
  await settleResync();
  const rawA = await readRawPersistedSnapshot();
  expect(rawA.historyIncomplete).toBeUndefined(); // cap-only: no sticky marker
  // The walk stopped at the budget shortcut with the page STILL TRUNCATED —
  // un-walked pages remain below — so the checkpoint is the CONSERVATIVE old
  // floor (the un-walked region's times are unknown but >= it), never the
  // fetched withheld boundary.
  expect(rawA.cappedGapFloor).toBe(monotonicTime(CHAT_HISTORY_MAX_MESSAGES - 11));
  first.unmount();
  // A later live stamp at 11:00 — past the boundary — buries the gap.
  const keys9 = await deriveChatHistoryKeys(SCOPE, CONVERSATION);
  if (!keys9) throw new Error("key derivation unavailable in test environment");
  const stamped = JSON.parse(String(localStorage.getItem(keys9.snapshot))) as { messages: Array<Record<string, unknown>> };
  stamped.messages.push({ id: "m-live-11", role: "agent", text: "live stamped turn", timestamp: 999, serverMessageId: "mid-live-11", serverTime: "2026-12-21T11:00:00Z" });
  stamped.messages.shift(); // stay at cap: an over-cap hand-push trips the #510 read-side trim marker and would mask this cell's convert discriminator
  localStorage.setItem(keys9.snapshot, JSON.stringify(stamped));
  fetchMock.mockClear();
  fetchMock.mockImplementation(transcriptRouteStub(() => jsonResponse(apiPage({ state: "empty", completeness: "complete", events: [] }))));
  render(<ScopedOwner scope={SCOPE}><Chat.ChatPresenter /></ScopedOwner>);
  await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
  await settleResync();
  const rawB = await readRawPersistedSnapshot();
  expect(rawB.historyIncomplete).toBe(true); // the buried gap converted
  expect(rawB.cappedGapFloor).toBeUndefined(); // the checkpoint retired
  expect(screen.getByText("Recorded progress incomplete")).toBeInTheDocument();
}, 20000);

it("IT-CONSOLE-466-009b: a stamp between the OLD FLOOR and the fetched boundary converts — the un-walked region's conservative bound (the named regression)", async () => {
  // The walk stops at the budget shortcut with the page still truncated:
  // un-walked pages remain below, their times unknown (>= the old floor).
  // A later stamp at 09:30 — between the old floor (09:03:09) and the
  // fetched withheld boundary (10:00:00) — may bury un-walked content
  // below it: the conservative checkpoint (the old floor) converts and
  // the marker is the honest standing note. A fetched-events-only
  // boundary would silent-loss exactly this shape.
  await seedCappedTailScenario(CHAT_HISTORY_MAX_MESSAGES - 10, 30, "insd");
  const first = render(<ScopedOwner scope={SCOPE}><Chat.ChatPresenter /></ScopedOwner>);
  await waitFor(() => expect(screen.getByText("insd tail turn 29")).toBeInTheDocument());
  await settleResync();
  expect((await readRawPersistedSnapshot()).cappedGapFloor).toBe(monotonicTime(CHAT_HISTORY_MAX_MESSAGES - 11)); // the conservative old floor
  first.unmount();
  const keys9b = await deriveChatHistoryKeys(SCOPE, CONVERSATION);
  if (!keys9b) throw new Error("key derivation unavailable in test environment");
  const stamped = JSON.parse(String(localStorage.getItem(keys9b.snapshot))) as { messages: Array<Record<string, unknown>> };
  stamped.messages.push({ id: "m-live-0930", role: "agent", text: "inside the gap stamp", timestamp: 998, serverMessageId: "mid-live-0930", serverTime: "2026-12-21T09:30:00Z" });
  stamped.messages.shift(); // stay at cap: an over-cap hand-push trips the #510 read-side trim marker and would mask this cell's convert discriminator
  localStorage.setItem(keys9b.snapshot, JSON.stringify(stamped));
  fetchMock.mockClear();
  fetchMock.mockImplementation(transcriptRouteStub(() => jsonResponse(apiPage({ state: "empty", completeness: "complete", events: [] }))));
  render(<ScopedOwner scope={SCOPE}><Chat.ChatPresenter /></ScopedOwner>);
  await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
  await settleResync();
  const rawB = await readRawPersistedSnapshot();
  expect(rawB.historyIncomplete).toBe(true); // the un-walked region may be buried: the conservative bound converts
  expect(rawB.cappedGapFloor).toBeUndefined(); // the checkpoint retired
}, 20000);

it("IT-CONSOLE-466-009e: a COMPLETED walk's capped exit keeps the EXACT fetched boundary — a stamp inside does not convert; the empty read retires the resolved gap", async () => {
  // The discriminator for the conservative rule: a COMPLETE page whose
  // unknown count exceeds the budget caps with NO un-walked remainder —
  // the checkpoint is the earliest FETCHED withheld event (10:00:00
  // exactly), so a 09:30 stamp (below every withheld event) buries
  // nothing: no convert. Only the truncated-walk shape takes the
  // conservative old-floor bound.
  await seedCappedTailScenario(CHAT_HISTORY_MAX_MESSAGES - 10, 30, "exact");
  // Serve the 30-event tail as a COMPLETE page (no walk, no un-walked
  // remainder below it).
  const exactTail = Array.from({ length: 30 }, (_, i) => apiEvent({
    message_id: `mid-exact-${i}`, time: monotonicTime(i, 10), text: `exact tail turn ${i}`,
  }));
  fetchMock.mockImplementation(transcriptRouteStub(() => jsonResponse(apiPage({ completeness: "complete", events: exactTail }))));
  const first = render(<ScopedOwner scope={SCOPE}><Chat.ChatPresenter /></ScopedOwner>);
  await waitFor(() => expect(screen.getByText("exact tail turn 29")).toBeInTheDocument());
  await settleResync();
  const rawA = await readRawPersistedSnapshot();
  expect(rawA.historyIncomplete).toBeUndefined(); // cap-only: no marker
  expect(rawA.cappedGapFloor).toBe(monotonicTime(0, 10)); // the EXACT fetched boundary
  first.unmount();
  const keys9e = await deriveChatHistoryKeys(SCOPE, CONVERSATION);
  if (!keys9e) throw new Error("key derivation unavailable in test environment");
  const stamped = JSON.parse(String(localStorage.getItem(keys9e.snapshot))) as { messages: Array<Record<string, unknown>> };
  stamped.messages.push({ id: "m-exact-0930", role: "agent", text: "exact inside stamp", timestamp: 998, serverMessageId: "mid-exact-0930", serverTime: "2026-12-21T09:30:00Z" });
  stamped.messages.shift(); // stay at cap: an over-cap hand-push trips the #510 read-side trim marker and would mask this cell's convert discriminator
  localStorage.setItem(keys9e.snapshot, JSON.stringify(stamped));
  fetchMock.mockClear();
  fetchMock.mockImplementation(transcriptRouteStub(() => jsonResponse(apiPage({ state: "empty", completeness: "complete", events: [] }))));
  const second = render(<ScopedOwner scope={SCOPE}><Chat.ChatPresenter /></ScopedOwner>);
  await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
  await settleResync();
  const rawB = await readRawPersistedSnapshot();
  expect(rawB.historyIncomplete).toBeUndefined(); // no burial: the stamp sits below every withheld event
  expect(rawB.cappedGapFloor).toBeUndefined(); // the empty COMPLETE read proves nothing exists at or after its floor — the gap resolved, the checkpoint retired
  // The retirement's consequence: with the checkpoint gone, a later live
  // stamp above the old boundary converts nothing — a sticky marker
  // requires a real burial.
  second.unmount();
  const stampedLate = JSON.parse(String(localStorage.getItem(keys9e.snapshot))) as { messages: Array<Record<string, unknown>> };
  stampedLate.messages.push({ id: "m-exact-1100", role: "agent", text: "late live stamp", timestamp: 1000, serverMessageId: "mid-exact-1100", serverTime: "2026-12-21T11:00:00Z" });
  stampedLate.messages.shift(); // stay at cap: an over-cap hand-push trips the #510 read-side trim marker and would mask this cell's convert discriminator
  localStorage.setItem(keys9e.snapshot, JSON.stringify(stampedLate));
  fetchMock.mockClear();
  fetchMock.mockImplementation(transcriptRouteStub(() => jsonResponse(apiPage({ state: "empty", completeness: "complete", events: [] }))));
  render(<ScopedOwner scope={SCOPE}><Chat.ChatPresenter /></ScopedOwner>);
  await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
  await settleResync();
  const rawC = await readRawPersistedSnapshot();
  expect(rawC.historyIncomplete).toBeUndefined(); // no conversion: the retired checkpoint leaves nothing to convert
  expect(rawC.cappedGapFloor).toBeUndefined();
}, 20000);

it("IT-CONSOLE-466-009c: a complete uncapped read at the preserved floor resolves the gap — the checkpoint retires without a marker", async () => {
  // Seed a stored checkpoint directly (the capped exit's persisted form) and
  // serve a COMPLETE page with only KNOWN events: nothing caps, the walk
  // completes — the gap is resolved and the checkpoint retires.
  await seedSnapshot({
    stitchingProvenance: "bridge",
    messages: [{ id: "m1", role: "user", text: "Investigate the alert", timestamp: 1, serverMessageId: "mid-rc", serverTime: "2026-12-21T09:30:00Z" }],
  });
  const keys9c = await deriveChatHistoryKeys(SCOPE, CONVERSATION);
  if (!keys9c) throw new Error("key derivation unavailable in test environment");
  const withCheckpoint = JSON.parse(String(localStorage.getItem(keys9c.snapshot))) as Record<string, unknown>;
  withCheckpoint.cappedGapFloor = "2026-12-21T10:00:00Z";
  localStorage.setItem(keys9c.snapshot, JSON.stringify(withCheckpoint));
  fetchMock.mockImplementation(transcriptRouteStub(() => jsonResponse(apiPage({ completeness: "complete", events: [apiEvent({ message_id: "mid-rc", text: "Investigate the alert" })] }))));
  render(<ScopedOwner scope={SCOPE}><Chat.ChatPresenter /></ScopedOwner>);
  await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
  await settleResync();
  const raw = await readRawPersistedSnapshot();
  expect(raw.cappedGapFloor).toBeUndefined(); // resolved: retired
  expect(raw.historyIncomplete).toBeUndefined(); // never a marker
}, 20000);

it("IT-CONSOLE-466-010: an all-at-floor failed walk sets no marker — the inclusive floor re-fetches them", async () => {
  await seedSnapshot({
    stitchingProvenance: "bridge",
    messages: [{ id: "m1", role: "user", text: "Investigate the alert", timestamp: 1, serverMessageId: "mid-af", serverTime: "2026-12-21T09:30:00Z" }],
  });
  const unavailable = () => jsonResponse({ state: "unavailable" }, 503);
  fetchMock.mockImplementation(walkServer([
    () => jsonResponse(apiPage({ completeness: "truncated", events: [apiEvent({ message_id: "mid-af-x", time: "2026-12-21T09:30:00Z", text: "at-floor unknown" })] })),
    unavailable,
    unavailable,
  ]));
  render(<ScopedOwner scope={SCOPE}><Chat.ChatPresenter /></ScopedOwner>);
  await waitFor(() => expect(screen.getByText("at-floor unknown")).toBeInTheDocument());
  await settleResync();
  expect(screen.getByText("Recorded progress incomplete")).toBeInTheDocument(); // the per-mount note
  expect((await readRawPersistedSnapshot()).historyIncomplete).toBeUndefined(); // no sticky marker
}, 20000);

it("IT-CONSOLE-466-011: a sub-millisecond-later unknown on a failed walk sets the marker — the fraction arm of the burial gate", async () => {
  await seedSnapshot({
    stitchingProvenance: "bridge",
    messages: [{ id: "m1", role: "user", text: "Investigate the alert", timestamp: 1, serverMessageId: "mid-ff", serverTime: "2026-12-21T09:30:00.0001Z" }],
  });
  const unavailable = () => jsonResponse({ state: "unavailable" }, 503);
  fetchMock.mockImplementation(walkServer([
    () => jsonResponse(apiPage({ completeness: "truncated", events: [apiEvent({ message_id: "mid-ff-a", time: "2026-12-21T09:30:00.0005Z", text: "fraction-later unknown" })] })),
    unavailable,
    unavailable,
  ]));
  const frac = render(<ScopedOwner scope={SCOPE}><Chat.ChatPresenter /></ScopedOwner>);
  await waitFor(() => expect(screen.getByText("fraction-later unknown")).toBeInTheDocument());
  await settleResync();
  expect((await readRawPersistedSnapshot()).historyIncomplete).toBe(true);
  frac.unmount();

  // The control: an unknown at EXACTLY the floor's full-precision instant.
  await seedSnapshot({
    stitchingProvenance: "bridge",
    messages: [{ id: "m1", role: "user", text: "Investigate the alert", timestamp: 1, serverMessageId: "mid-fe", serverTime: "2026-12-21T09:30:00.0001Z" }],
  });
  fetchMock.mockClear();
  fetchMock.mockImplementation(walkServer([
    () => jsonResponse(apiPage({ completeness: "truncated", events: [apiEvent({ message_id: "mid-fe-a", time: "2026-12-21T09:30:00.0001Z", text: "full-precision-equal unknown" })] })),
    unavailable,
    unavailable,
  ]));
  render(<ScopedOwner scope={SCOPE}><Chat.ChatPresenter /></ScopedOwner>);
  await waitFor(() => expect(screen.getByText("full-precision-equal unknown")).toBeInTheDocument());
  await settleResync();
  expect((await readRawPersistedSnapshot()).historyIncomplete).toBeUndefined(); // full-precision equal buries nothing
}, 20000);

it("IT-CONSOLE-466-012: the zero-budget mount persists the checkpoint with no message change — and the kept-append control changes nothing", async () => {
  // 200 restored: appendBudget 0, so the merge returns prev unchanged — the
  // checkpoint write fires the tick dep and persists in the SAME mount.
  await seedCappedTailScenario(CHAT_HISTORY_MAX_MESSAGES, 1, "zb");
  const first = render(<ScopedOwner scope={SCOPE}><Chat.ChatPresenter /></ScopedOwner>);
  await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
  await settleResync();
  const rawA = await readRawPersistedSnapshot();
  expect(rawA.cappedGapFloor).toBe(monotonicTime(CHAT_HISTORY_MAX_MESSAGES - 1)); // the conservative old floor (the truncated page left un-walked content below)
  expect(rawA.historyIncomplete).toBeUndefined(); // cap-only: no marker
  first.unmount();

  // The control: 150 restored keeps the append (30 ≤ budget 49) — no
  // checkpoint, no marker, the appends retain their stamps. The walk must
  // COMPLETE (a re-serving truncated stub would fail the walk and set the
  // marker honestly — a different cell's concern).
  const keepTail = Array.from({ length: 30 }, (_, i) => apiEvent({
    message_id: `mid-keep-${i}`, time: monotonicTime(i, 10), text: `keep tail turn ${i}`,
  }));
  await seedSnapshot({
    stitchingProvenance: "bridge",
    messages: Array.from({ length: 150 }, (_, i) => ({
      id: `k-${i}`, role: "agent" as const, text: `keep original ${i}`, timestamp: i + 1,
      serverMessageId: `mid-k-${i}`, serverTime: monotonicTime(i),
    })),
  });
  fetchMock.mockClear();
  fetchMock.mockImplementation(walkServer([
    () => jsonResponse(apiPage({ completeness: "truncated", events: keepTail })),
    () => jsonResponse(apiPage({ state: "empty", completeness: "complete", events: [] })),
  ]));
  render(<ScopedOwner scope={SCOPE}><Chat.ChatPresenter /></ScopedOwner>);
  await waitFor(() => expect(screen.getByText("keep tail turn 29")).toBeInTheDocument());
  await settleResync();
  const rawB = await readRawPersistedSnapshot();
  expect(rawB.cappedGapFloor).toBeUndefined();
  expect(rawB.historyIncomplete).toBeUndefined();
}, 20000);

it("IT-CONSOLE-466-013: a pre-change capped gap records the UNBOUNDED sentinel (no floor exists); the first bridge floor converts — even one below the fetched boundary", async () => {
  // Pre-change: no bridge stamp on the snapshot, so `after` is undefined —
  // and the walk stops at the budget shortcut with the page STILL
  // TRUNCATED: un-walked pages remain below, their times UNBOUNDED (no
  // floor ever filtered them). The checkpoint is the sentinel; ANY later
  // bridge floor may exclude the interval, so the first one converts.
  await seedCappedTailScenarioPreChange(CHAT_HISTORY_MAX_MESSAGES - 10, 30, "pch");
  const first = render(<ScopedOwner scope={SCOPE}><Chat.ChatPresenter /></ScopedOwner>);
  await waitFor(() => expect(screen.getByText("pch tail turn 29")).toBeInTheDocument());
  await settleResync();
  const rawA = await readRawPersistedSnapshot();
  expect(rawA.cappedGapFloor).toBe(CAPPED_GAP_FLOOR_UNBOUNDED); // the unbounded sentinel
  expect(rawA.historyIncomplete).toBeUndefined(); // cap-only: no marker
  first.unmount();
  // The named regression: a bridge stamp at 09:30 — BELOW the fetched
  // withheld boundary (10:00) — still converts: the un-walked region is
  // unbounded below, so even this floor may exclude it.
  const keys13 = await deriveChatHistoryKeys(SCOPE, CONVERSATION);
  if (!keys13) throw new Error("key derivation unavailable in test environment");
  const stamped = JSON.parse(String(localStorage.getItem(keys13.snapshot))) as { messages: Array<Record<string, unknown>>; stitchingProvenance?: string };
  stamped.messages.push({ id: "m-br-0930", role: "agent", text: "early bridge stamp", timestamp: 998, serverMessageId: "mid-br-0930", serverTime: "2026-12-21T09:30:00Z" });
  stamped.stitchingProvenance = "bridge";
  localStorage.setItem(keys13.snapshot, JSON.stringify(stamped));
  fetchMock.mockClear();
  fetchMock.mockImplementation(transcriptRouteStub(() => jsonResponse(apiPage({ state: "empty", completeness: "complete", events: [] }))));
  render(<ScopedOwner scope={SCOPE}><Chat.ChatPresenter /></ScopedOwner>);
  await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
  await settleResync();
  const rawB = await readRawPersistedSnapshot();
  expect(rawB.historyIncomplete).toBe(true); // the first bridge floor converted the unbounded gap
  expect(rawB.cappedGapFloor).toBeUndefined();
}, 20000);

it("IT-CONSOLE-466-013c: a pre-change COMPLETED walk's capped exit keeps the EXACT fetched boundary — a stamp below it does not convert; the empty read retires the resolved gap", async () => {
  // The discriminator for the sentinel: a COMPLETE page whose unknown
  // count exceeds the budget caps with NO un-walked remainder — the
  // checkpoint is the earliest FETCHED withheld event (10:00:00 exactly),
  // so a 09:30 bridge stamp (below every withheld event) buries nothing.
  await seedCappedTailScenarioPreChange(CHAT_HISTORY_MAX_MESSAGES - 10, 30, "pcx");
  const exactTail = Array.from({ length: 30 }, (_, i) => apiEvent({
    message_id: `mid-pcx-${i}`, time: monotonicTime(i, 10), text: `pcx tail turn ${i}`,
  }));
  fetchMock.mockImplementation(transcriptRouteStub(() => jsonResponse(apiPage({ completeness: "complete", events: exactTail }))));
  const first = render(<ScopedOwner scope={SCOPE}><Chat.ChatPresenter /></ScopedOwner>);
  await waitFor(() => expect(screen.getByText("pcx tail turn 29")).toBeInTheDocument());
  await settleResync();
  const rawA = await readRawPersistedSnapshot();
  expect(rawA.cappedGapFloor).toBe(monotonicTime(0, 10)); // the EXACT fetched boundary
  expect(rawA.historyIncomplete).toBeUndefined();
  first.unmount();
  const keys13c = await deriveChatHistoryKeys(SCOPE, CONVERSATION);
  if (!keys13c) throw new Error("key derivation unavailable in test environment");
  const stamped = JSON.parse(String(localStorage.getItem(keys13c.snapshot))) as { messages: Array<Record<string, unknown>>; stitchingProvenance?: string };
  stamped.messages.push({ id: "m-pcx-0930", role: "agent", text: "pcx early stamp", timestamp: 998, serverMessageId: "mid-pcx-0930", serverTime: "2026-12-21T09:30:00Z" });
  stamped.stitchingProvenance = "bridge";
  localStorage.setItem(keys13c.snapshot, JSON.stringify(stamped));
  fetchMock.mockClear();
  fetchMock.mockImplementation(transcriptRouteStub(() => jsonResponse(apiPage({ state: "empty", completeness: "complete", events: [] }))));
  render(<ScopedOwner scope={SCOPE}><Chat.ChatPresenter /></ScopedOwner>);
  await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
  await settleResync();
  const rawB = await readRawPersistedSnapshot();
  expect(rawB.historyIncomplete).toBeUndefined(); // no burial: the stamp sits below every withheld event
  expect(rawB.cappedGapFloor).toBeUndefined(); // the empty COMPLETE read proves nothing exists at or after its floor — the gap resolved, the checkpoint retired
}, 20000);

it("IT-CONSOLE-466-013b: a pre-change failed walk with unknown content sets the marker — the no-floor arm of the burial gate", async () => {
  await seedSnapshot();
  const unavailable = () => jsonResponse({ state: "unavailable" }, 503);
  fetchMock.mockImplementation(walkServer([
    () => jsonResponse(apiPage({ completeness: "truncated", events: [apiEvent({ message_id: "mid-pc-x", text: "pre-change unknown" })] })),
    unavailable,
    unavailable,
  ]));
  render(<ScopedOwner scope={SCOPE}><Chat.ChatPresenter /></ScopedOwner>);
  await waitFor(() => expect(screen.getByText("pre-change unknown")).toBeInTheDocument());
  await settleResync();
  expect((await readRawPersistedSnapshot()).historyIncomplete).toBe(true); // no floor: appended content is buried by definition
}, 20000);

it("IT-CONSOLE-466-009d: a stamp strictly INSIDE the withheld span converts — the earliest withheld event is already buried", async () => {
  // Window 10:00:00-10:00:20 withheld (190 restored, 30-event tail at
  // 10:00:00+); a later stamp at 10:00:10 passes the EARLIEST withheld
  // time — that event is no longer re-fetchable (the inclusive filter
  // stops below it), so the marker is honest even though events above the
  // stamp remain reachable (a later capped mount re-derives their
  // tracking).
  await seedCappedTailScenario(CHAT_HISTORY_MAX_MESSAGES - 10, 30, "inspan");
  const first = render(<ScopedOwner scope={SCOPE}><Chat.ChatPresenter /></ScopedOwner>);
  await waitFor(() => expect(screen.getByText("inspan tail turn 29")).toBeInTheDocument());
  await settleResync();
  expect((await readRawPersistedSnapshot()).cappedGapFloor).toBe(monotonicTime(CHAT_HISTORY_MAX_MESSAGES - 11)); // the conservative old floor (the walk stopped truncated)
  first.unmount();
  const keys9d = await deriveChatHistoryKeys(SCOPE, CONVERSATION);
  if (!keys9d) throw new Error("key derivation unavailable in test environment");
  const stamped = JSON.parse(String(localStorage.getItem(keys9d.snapshot))) as { messages: Array<Record<string, unknown>> };
  stamped.messages.push({ id: "m-inspan", role: "agent", text: "inside the span stamp", timestamp: 999, serverMessageId: "mid-inspan", serverTime: "2026-12-21T10:00:10Z" });
  stamped.messages.shift(); // stay at cap: an over-cap hand-push trips the #510 read-side trim marker and would mask this cell's convert discriminator
  localStorage.setItem(keys9d.snapshot, JSON.stringify(stamped));
  fetchMock.mockClear();
  fetchMock.mockImplementation(transcriptRouteStub(() => jsonResponse(apiPage({ state: "empty", completeness: "complete", events: [] }))));
  render(<ScopedOwner scope={SCOPE}><Chat.ChatPresenter /></ScopedOwner>);
  await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
  await settleResync();
  const rawB = await readRawPersistedSnapshot();
  expect(rawB.historyIncomplete).toBe(true); // the earliest withheld event is buried: honest marker
  expect(rawB.cappedGapFloor).toBeUndefined();
}, 20000);

it("IT-CONSOLE-466-008d: a refused flush (the snapshot write throws mid-save) sets NO marker and renders NO note — the success gate", async () => {
  // The UT-004d shape end-to-end through the FLUSH consumer: the restored
  // pairs hydrate under the cap; the streamed huge message pushes the
  // flush's save past it — the trim runs in memory (signal set), the
  // snapshot WRITE throws (quota), save returns false, and the `saved &&`
  // gate must suppress BOTH the marker sync and the visible note.
  await seedSnapshot({
    stitchingProvenance: "bridge",
    messages: [
      { id: "dg-1", role: "agent", text: "D".repeat(80_000), timestamp: 1, serverMessageId: "mid-dg-1", serverTime: "2026-12-21T09:00:00Z" },
      { id: "dg-2", role: "agent", text: "D".repeat(80_000), timestamp: 2, serverMessageId: "mid-dg-2", serverTime: "2026-12-21T09:00:01Z" },
    ],
  });
  fetchMock.mockImplementation(transcriptRouteStub(() => jsonResponse(apiPage({ state: "empty", completeness: "complete", events: [] }))));
  render(<ScopedOwner scope={SCOPE}><Chat.ChatPresenter /></ScopedOwner>);
  await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
  await settleResync();
  // The snapshot write throws from HERE (before the send): both flush
  // paths — the 250ms draft-debounce timer AND the pagehide below — hit
  // the stub. The save trims in memory but nothing reaches at rest, so
  // no marker may land and no note may render.
  const keys8d = await deriveChatHistoryKeys(SCOPE, CONVERSATION);
  if (!keys8d) throw new Error("key derivation unavailable in test environment");
  const originalSetItem = localStorage.setItem.bind(localStorage);
  const setItemSpy = vi.spyOn(localStorage, "setItem").mockImplementation((key, value) => {
    if (key === keys8d.snapshot) throw new DOMException("QuotaExceeded", "QuotaExceededError");
    originalSetItem(key, value);
  });
  vi.mocked(streamA2A).mockImplementationOnce(async (_request, options) => {
    options.onEvent({ kind: "artifact-update", taskId: "t-dg", contextId: CONVERSATION, artifact: { artifactId: "a-dg", parts: [{ kind: "text", text: "V".repeat(150_000) }] }, lastChunk: true, append: false });
    await new Promise(() => {}); // never completes: the effect stays disabled
  });
  const input = screen.getByRole("textbox", { name: /type your message/i });
  fireEvent.change(input, { target: { value: "trigger" } });
  fireEvent.keyDown(input, { key: "Enter", code: "Enter" });
  await waitFor(() => expect((screen.getByRole("textbox", { name: /type your message/i }) as HTMLTextAreaElement).value).toBe(""));
  fireEvent(window, new Event("pagehide"));
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 300)); });
  setItemSpy.mockRestore();
  expect(screen.queryByText("Recorded progress incomplete")).not.toBeInTheDocument(); // the gate suppressed the sync
  expect((await readRawPersistedSnapshot()).historyIncomplete).toBeUndefined(); // nothing at rest
}, 20000);

it("IT-CONSOLE-466-008c: a fresh owner's bridge-stamped stream trim persists the marker with NO restore — the N2 input rule end-to-end", async () => {
  // No seeded snapshot: this owner restores NOTHING (the conversation slot
  // alone is seeded — the pane mounts a live conversation with NO persisted
  // history), so the no-restore branch of the marker input rule is live.
  // The live stream STAMPS bridge pairs (metadata.message_id +
  // status.timestamp — the EventBridge contract), and three oversized
  // stamped agent turns push the transcript past the byte cap: the
  // post-stream message-change save trims a COMPLETE pair, and the
  // explicitly-set marker must persist through the no-restore branch
  // (the omit-carry would drop it — the N2 defect).
  //
  // The harness's owner provider binds its store to a GENERATED
  // conversation id while the hook's context id comes from the session
  // slot, and the written drawer is transient at test end — so the
  // discriminator captures the SAVE'S OWN OUTPUT through a setItem spy:
  // the persisted value itself must carry the marker (the store-atomic
  // persist through the no-restore branch), alongside the live note.
  sessionStorage.setItem(CONVERSATION_ID_SLOT, CONVERSATION);
  const first = render(<ScopedOwner scope={SCOPE}><Chat.ChatPresenter /></ScopedOwner>);
  await waitFor(() => expect(screen.getByRole("textbox", { name: /type your message/i })).toBeInTheDocument());
  const written: Array<{ key: string; value: string }> = [];
  const origSet = localStorage.setItem.bind(localStorage);
  const spy = vi.spyOn(localStorage, "setItem").mockImplementation((k, v) => { written.push({ key: String(k), value: String(v) }); origSet(k, v); });
  for (let i = 0; i < 3; i++) {
    vi.mocked(streamA2A).mockImplementationOnce(async (_request, options) => {
      options.onEvent({ kind: "status-update", taskId: `t-n2-${i}`, contextId: CONVERSATION, status: { state: "working", timestamp: `2026-12-21T09:3${i}:00Z`, message: { role: "agent", parts: [{ kind: "text", text: "stamped turn" }] } }, metadata: { type: "reasoning", message_id: `mid-n2-${i}` } });
      options.onEvent({ kind: "artifact-update", taskId: `t-n2-${i}`, contextId: CONVERSATION, artifact: { artifactId: `a-n2-${i}`, parts: [{ kind: "text", text: "N".repeat(100_000) }] }, lastChunk: true, append: false });
      options.onComplete();
    });
    const input = screen.getByRole("textbox", { name: /type your message/i });
    fireEvent.change(input, { target: { value: `turn ${i}` } });
    fireEvent.keyDown(input, { key: "Enter", code: "Enter" });
    await waitFor(() => expect((screen.getByRole("textbox", { name: /type your message/i }) as HTMLTextAreaElement).value).toBe(""));
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 650)); }); // the send throttle
  }
  spy.mockRestore();
  // The trimming save's OWN output carries the marker: the no-restore
  // branch persisted the explicitly-set true (an omit-carry input would
  // have written no marker — the N2 defect's observable).
  const snapshots = written.filter((w) => w.key.includes("history-v2:") && w.value.includes("messages"));
  expect(snapshots.length).toBeGreaterThan(0);
  // IDENTIFY THE TRIMMING SAVE: the trim runs INSIDE save(), so the
  // pre-trim state is never persisted — the discriminator is the first
  // snapshot that contains turn 2's stamp yet holds FEWER than all three
  // stamped ids (the trim evicted an older replayable pair; the newest
  // stamp is the protected anchor). That snapshot must be the FIRST marked
  // one (the store-atomic persist lands the marker in the trimming save's
  // own output) — "any marked snapshot" would not discriminate, because
  // every LATER marked save also misses the evicted id.
  const stampedIdsIn = (value: string) => {
    const p = JSON.parse(value) as { messages: Array<{ serverMessageId?: string }> };
    return p.messages.map((m) => m.serverMessageId ?? "").filter((id) => id.startsWith("mid-n2-"));
  };
  const idsAt = snapshots.map((w) => stampedIdsIn(w.value));
  const trimIdx = idsAt.findIndex((ids) => ids.includes("mid-n2-2") && ids.length < 3);
  expect(trimIdx).toBeGreaterThan(-1); // a trimming save exists
  const marked = snapshots.filter((w) => w.value.includes(String.raw`"historyIncomplete":true`));
  expect(marked.length).toBeGreaterThan(0);
  expect(marked[0]).toBe(snapshots[trimIdx]!); // the FIRST marked snapshot IS the trimming save
  const trimmingSave = snapshots[trimIdx]!;
  const stampedIds = idsAt[trimIdx]!;
  expect(stampedIds.length).toBeGreaterThan(0); // bridge-stamped pairs present
  expect(stampedIds.length).toBeLessThan(3); // a stamped pair was evicted (only 3 turns exist)
  // The note renders in the LIVE mount (the consumer synced ref AND state).
  expect(screen.getByText("Recorded progress incomplete")).toBeInTheDocument();
  first.unmount();
  // THE REMOUNT ARM — the EXACT captured bytes at rest under their OWN
  // drawer key: the scoped owner's discovery reopens the most recent
  // drawer and binds the store to the STORED value's conversation id, so
  // the remount loads the trimming save's bytes byte-identically — no
  // reserialization, no conversationId patching (the previous patch under
  // the slot conversation's derived key consumed derived data, and the
  // id substitution made the byte-identity claim unfalsifiable). The
  // rewrite pins the drawer deterministically: the first mount's unmount
  // may retire it between the capture and the remount.
  localStorage.setItem(trimmingSave.key, trimmingSave.value);
  expect(localStorage.getItem(trimmingSave.key)).toBe(trimmingSave.value); // byte-identity: discovery consumes the exact save output
  fetchMock.mockClear();
  fetchMock.mockImplementation(transcriptRouteStub(() => jsonResponse(apiPage({ state: "empty", completeness: "complete", events: [] }))));
  const second = render(<ScopedOwner scope={SCOPE}><Chat.ChatPresenter /></ScopedOwner>);
  await waitFor(() => expect(fetchMock).toHaveBeenCalled()); // the remount's own resync fired
  await settleResync();
  await waitFor(() => expect(screen.getByText("Recorded progress incomplete")).toBeInTheDocument()); // the note renders from the RESTORED marker
  second.unmount();
}, 20000);

it("IT-CONSOLE-466-008e: a flush from a tab that has not changed its gap state preserves a PEER's persisted protection (the dirty-omit rule)", async () => {
  // The multi-tab shape: this tab restores a snapshot with NO marker and
  // NO checkpoint (its refs equal their mount seeds); a PEER tab then
  // saves a marker and a checkpoint for the same drawer (simulated by the
  // raw write below — saves are not excluded by the drawer lease). This
  // tab's pagehide flush must NOT clear the peer's protection: the
  // unchanged-from-seed values are OMITTED (the store's carry), never
  // passed as explicit false/null.
  await seedSnapshot({
    stitchingProvenance: "bridge",
    messages: [{ id: "m1", role: "user", text: "Investigate the alert", timestamp: 1, serverMessageId: "mid-peer", serverTime: "2026-12-21T09:30:00Z" }],
  });
  fetchMock.mockImplementation(transcriptRouteStub(() => jsonResponse(apiPage({ state: "empty", completeness: "complete", events: [] }))));
  render(<ScopedOwner scope={SCOPE}><Chat.ChatPresenter /></ScopedOwner>);
  await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
  await settleResync();
  // The peer tab's save lands.
  const keys8e = await deriveChatHistoryKeys(SCOPE, CONVERSATION);
  if (!keys8e) throw new Error("key derivation unavailable in test environment");
  const peer = JSON.parse(String(localStorage.getItem(keys8e.snapshot))) as Record<string, unknown>;
  peer.historyIncomplete = true;
  peer.cappedGapFloor = "2026-12-21T10:00:00Z";
  localStorage.setItem(keys8e.snapshot, JSON.stringify(peer));
  // This tab's flush: its refs are still the seeds — the flush omits and
  // the store carries the peer's protection.
  fireEvent(window, new Event("pagehide"));
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 300)); });
  const raw = await readRawPersistedSnapshot();
  expect(raw.historyIncomplete).toBe(true); // the peer's marker survived
  expect(raw.cappedGapFloor).toBe("2026-12-21T10:00:00Z"); // the peer's checkpoint survived
}, 20000);

it("IT-CONSOLE-466-003e: a failed walk whose only unknown sits AT the floor sets no marker but ARMS the checkpoint — a later stamp converts (the no-burial sibling)", async () => {
  // The probed gap: IT-010 pins that an at-floor unknown sets no marker
  // (the inclusive floor re-fetches it), but a TRUNCATED failed walk also
  // leaves an un-walked remainder below — exposed to a later stamp's
  // burial with no marker and (pre-fix) no checkpoint. The fix arms the
  // conservative checkpoint (the old floor); the later stamp converts.
  await seedSnapshot({
    stitchingProvenance: "bridge",
    messages: [{ id: "m1", role: "user", text: "Investigate the alert", timestamp: 1, serverMessageId: "mid-af2", serverTime: "2026-12-21T09:30:00Z" }],
  });
  const unavailable = () => jsonResponse({ state: "unavailable" }, 503);
  fetchMock.mockImplementation(walkServer([
    () => jsonResponse(apiPage({ completeness: "truncated", events: [apiEvent({ message_id: "mid-af2-x", time: "2026-12-21T09:30:00Z", text: "at-floor unknown two" })] })),
    unavailable,
    unavailable,
  ]));
  const first = render(<ScopedOwner scope={SCOPE}><Chat.ChatPresenter /></ScopedOwner>);
  await waitFor(() => expect(screen.getByText("at-floor unknown two")).toBeInTheDocument());
  await settleResync();
  const rawA = await readRawPersistedSnapshot();
  expect(rawA.historyIncomplete).toBeUndefined(); // at-floor: no marker (IT-010's semantics)
  expect(rawA.cappedGapFloor).toBe("2026-12-21T09:30:00Z"); // the conservative old-floor checkpoint (the truncated walk left un-walked content)
  first.unmount();
  // A later stamp past the old floor converts — the probe's end state.
  const keys3e = await deriveChatHistoryKeys(SCOPE, CONVERSATION);
  if (!keys3e) throw new Error("key derivation unavailable in test environment");
  const stamped = JSON.parse(String(localStorage.getItem(keys3e.snapshot))) as { messages: Array<Record<string, unknown>> };
  stamped.messages.push({ id: "m-af2-late", role: "agent", text: "later stamp", timestamp: 999, serverMessageId: "mid-af2-late", serverTime: "2026-12-21T09:45:00Z" });
  localStorage.setItem(keys3e.snapshot, JSON.stringify(stamped));
  fetchMock.mockClear();
  fetchMock.mockImplementation(transcriptRouteStub(() => jsonResponse(apiPage({ state: "empty", completeness: "complete", events: [] }))));
  render(<ScopedOwner scope={SCOPE}><Chat.ChatPresenter /></ScopedOwner>);
  await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
  await settleResync();
  const rawB = await readRawPersistedSnapshot();
  expect(rawB.historyIncomplete).toBe(true); // the later stamp buried the un-walked remainder: the checkpoint converted
  expect(rawB.cappedGapFloor).toBeUndefined();
}, 20000);
