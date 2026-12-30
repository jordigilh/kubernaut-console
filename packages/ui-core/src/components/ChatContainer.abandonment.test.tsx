/**
 * ChatContainer abandonment-cancellation integration tests (#340; the
 * console consumption of kubernaut#2370 / PR #2785).
 *
 * Control objectives: FedRAMP AC-12 (session termination on browser
 * abandonment), AC-6 (only the active, current-identity owner sends; sign-out
 * fences a stale sid), AU-2/AU-3 (distinct evidence per path — the
 * abandonment route's audit event is produced server-side); OWASP ASVS V3
 * (V3.3.2 termination on close; V3.2.2 no replay/resume). O02: Stop (stream),
 * Cancel investigation (RR) and abandonment cancellation remain three
 * distinct paths (#174 M-5), and M-6: after abandonment fires the restored
 * transcript presents the cancellation-request record and never attempts
 * the session_replay handback for it.
 */
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import React from "react";
import * as Chat from "./ChatContainer";
import { GlobalIdentityChip } from "./GlobalIdentityChip";
import { makeChipAuth } from "./banner-chip-test-support";
import { streamA2A } from "../lib/a2a-client";
import { subscribeRRStatus } from "../lib/a2a-status-client";
import { callMcpTool } from "../lib/mcp-client";
import { deriveChatHistoryKeys, type ChatHistoryScope } from "../lib/chat-history-store";
import { abandonmentCancelPath, ABANDONMENT_CANCEL_PREWARM_INTERVAL_MS } from "../lib/abandonment-cancel";
import { AuthContext, type AuthContextValue } from "../providers/auth";
import { expectedReadUrl, settleResync, installScrollStubs, restoreScrollStubs, seedRawSnapshot } from "../lib/resync-test-utils";
import { SESSION_EVENTS_PATH } from "../console/session-transcript-read";
/** The session-route prefix, composed ONCE from the pinned path constant
 * (gate round: two cells each derived it inline — one definition now). The
 * template segment is GUARDED (gate round: an unguarded indexOf(-1) would
 * silently slice the WHOLE path as the prefix). */
const SESSION_ID_SEGMENT = SESSION_EVENTS_PATH.indexOf("{sessionID}");
if (SESSION_ID_SEGMENT < 0) throw new Error("pinned route lost its {sessionID} template");
const SESSION_ROUTE_PREFIX = SESSION_EVENTS_PATH.slice(0, SESSION_ID_SEGMENT);

/** The one-read assertion block shared by the three restored-cell bounds
 * IT-340-018/019/021 (gate round: ten-line copies invited drift): every
 * session-scoped call must address THIS conversation's exact read URL, and
 * the EXACT bound is 1 (the restore deterministically fires one read —
 * the mock serves a malformed 200, no 503 retry; <=2 would accept zero
 * reads, which no title claims). */
function expectExactlyOneSessionRead(fetchSpy: ReturnType<typeof vi.fn>): void {
  const sessionCalls = fetchSpy.mock.calls.filter(([url]) => String(url).startsWith(SESSION_ROUTE_PREFIX));
  expect(sessionCalls.length).toBe(1);
  for (const [url] of sessionCalls as [string, RequestInit][]) {
    expect(String(url).startsWith(expectedReadUrl(CONVERSATION) + "?")).toBe(true);
  }
}

/** The cancellation-request bound shared by IT-340-019/021 (OCR round,
 * #447 review: the inline verbatim copies invited the exact drift the
 * session-read helper above was introduced to prevent). The call is
 * IDENTIFIED by its exact endpoint — exact match or query-prefixed only,
 * never a substring near-miss. */
function expectExactlyOneCancelCall(fetchSpy: ReturnType<typeof vi.fn>, rrId: string): void {
  const cancelPath = abandonmentCancelPath(rrId);
  const cancelCalls = fetchSpy.mock.calls.filter(([url]) => {
    const u = String(url);
    return u === cancelPath || u.startsWith(cancelPath + "?");
  });
  expect(cancelCalls).toHaveLength(1);
}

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

const mockStreamA2A = vi.mocked(streamA2A);
const mockSubscribeStatus = vi.mocked(subscribeRRStatus);
const mockCallMcpTool = vi.mocked(callMcpTool);

// Upstream ValidateRRID (kubernaut pkg/apifrontend/remediationcase) accepts
// only [a-z0-9._-]; production rr_ids are bare names, so the fixture mirrors
// a contract-valid id and the URL assertions can catch shape regressions.
const RR_ID = "rr-redis-oom-42";
const CONVERSATION = "44444444-4444-4444-8444-444444444444";
const SCOPE_A: ChatHistoryScope = { source: "https://af-a.example", principal: "issuer\u0000jane", session: "sess-a" };

// Module-level by design here: every cell that invalidates overrides
// `lifecycle` locally, so the shared lifecycle's vi.fn log is never
// asserted (no count-based order dependence). Single-sourced from ONE
// factory call; only the token differs from the fixture default.
const sharedAuth = makeChipAuth();
const authValue: AuthContextValue = {
  ...sharedAuth,
  provider: { ...sharedAuth.provider, getToken: async () => "live-token" },
};

/** An active (non-terminal) investigation stream that reports the RR. */
// The stream event type does not model the rr_update metadata union member
// the runtime actually delivers (upstream typing gap shared with the other
// chat harnesses); the literal is cast to the onEvent parameter type.
type StreamEvent = Parameters<NonNullable<Parameters<typeof streamA2A>[1]["onEvent"]>>[0];
function activeInvestigationStream() {
  mockStreamA2A.mockImplementation(async (_req: Parameters<typeof streamA2A>[0], opts: Parameters<typeof streamA2A>[1]) => {
    opts.onEvent?.({
      kind: "status-update",
      taskId: "t1",
      contextId: "ctx-1",
      status: { state: "working", message: { role: "agent", parts: [{ kind: "text", text: "Investigating..." }] } },
      metadata: { type: "rr_update", rr_id: RR_ID, phase: "Investigating", alert_name: "KubePodCrashLooping" },
    } as unknown as StreamEvent);
    opts.onComplete?.();
  });
}

function mockFetchSpy() {
  const fetchMock = vi.fn().mockResolvedValue(new Response("{}", { status: 200 }));
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

function submit(text: string) {
  const input = screen.getByRole("textbox", { name: /type your message/i });
  fireEvent.change(input, { target: { value: text } });
  fireEvent.keyDown(input, { key: "Enter", code: "Enter" });
}

function pagehide() {
  act(() => { window.dispatchEvent(new Event("pagehide")); });
}

// Delegates to the shared seeder core (gate round: this suite hand-rolled
// the raw write while every sibling delegates — one write path, the
// abandonment-specific field rides the overrides spread). Returns the
// DERIVED KEYS like the previous local seeder (callers use
// keys.snapshot for raw assertions).
async function seedSnapshot(scope: ChatHistoryScope, messages: unknown[], abandonmentCancelledRrIds?: string[]) {
  const derived = await deriveChatHistoryKeys(scope, CONVERSATION);
  if (!derived) throw new Error("key derivation unavailable in test environment");
  await seedRawSnapshot(scope, CONVERSATION, {
    messages,
    ...(abandonmentCancelledRrIds ? { abandonmentCancelledRrIds } : {}),
  });
  return derived;
}

beforeEach(() => {
  sessionStorage.clear();
  localStorage.clear();
  mockStreamA2A.mockReset();
  mockSubscribeStatus.mockReset().mockImplementation(() => new Promise(() => {}));
  mockCallMcpTool.mockReset();
  installScrollStubs();
});

afterEach(() => {
  // cleanup() FIRST (OCR round, #447 review): vi.unstubAllGlobals() ran
  // before it, restoring jsdom's REAL fetch while components were still
  // mounted — an effect-cleanup path touching fetch during the unmount
  // could hit the real transport (unhandled rejection / live network
  // attempt) instead of the mock. cleanup() unmounts first; the unstub and
  // the scroll-stub restore follow (CI round: restoring the scroll stubs
  // before cleanup left a window where a late passive effect called the
  // now-deleted scrollTo on jsdom's stubless prototype on the slower
  // runner).
  cleanup();
  vi.unstubAllGlobals();
  restoreScrollStubs();
});

describe("ChatContainer abandonment cancellation (#340 / kubernaut#2370)", () => {
  it("IT-CONSOLE-340-011 [AC-12, AU-2/AU-3]: pagehide with an active interactive investigation dispatches the keepalive cancellation once, on the #2370 route", async () => {
    activeInvestigationStream();
    const fetchMock = mockFetchSpy();
    render(<Chat.PageLifetimeChatOwnerProvider><Chat.ChatPresenter /></Chat.PageLifetimeChatOwnerProvider>);

    submit("investigate redis");
    await waitFor(() => expect(mockSubscribeStatus).toHaveBeenCalledWith(RR_ID, expect.anything()));

    expect(fetchMock).not.toHaveBeenCalled();
    pagehide();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe(abandonmentCancelPath(RR_ID));
    expect(init.keepalive).toBe(true);
    expect(init.method).toBe("POST");
  });

  it("IT-CONSOLE-340-011b [AC-6]: a long-armed investigation re-prewarms the bearer token on visibility→hidden, so the unload request carries a fresh credential", async () => {
    const getToken = vi.fn(async () => "token-1");
    activeInvestigationStream();
    mockFetchSpy();
    render(
      <AuthContext.Provider value={{ ...authValue, provider: { ...authValue.provider, getToken } }}>
        <Chat.PageLifetimeChatOwnerProvider><Chat.ChatPresenter /></Chat.PageLifetimeChatOwnerProvider>
      </AuthContext.Provider>,
    );

    submit("investigate redis");
    await waitFor(() => expect(mockSubscribeStatus).toHaveBeenCalledWith(RR_ID, expect.anything()));
    const prewarmsAtArm = getToken.mock.calls.length;
    expect(prewarmsAtArm).toBeGreaterThan(0);

    // The tab is hidden mid-investigation (user switched tabs for hours):
    // the prewarm refreshes so a soon-expiring token never rides the unload.
    act(() => {
      Object.defineProperty(document, "visibilityState", { configurable: true, get: () => "hidden" });
      document.dispatchEvent(new Event("visibilitychange"));
    });
    await waitFor(() => expect(getToken.mock.calls.length).toBeGreaterThan(prewarmsAtArm));
  });

  it("IT-CONSOLE-340-012 [AC-12]: no active investigation (plain Q&A) — pagehide never sends", async () => {
    mockStreamA2A.mockImplementation(async (_req: unknown, opts: { onComplete?: () => void }) => {
      opts.onComplete?.();
    });
    const fetchMock = mockFetchSpy();
    render(<Chat.PageLifetimeChatOwnerProvider><Chat.ChatPresenter /></Chat.PageLifetimeChatOwnerProvider>);

    submit("what is a pod?");
    await waitFor(() => expect(mockStreamA2A).toHaveBeenCalledOnce());

    pagehide();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("IT-CONSOLE-340-013 [AC-12]: repeated pagehide dispatches exactly one request (idempotent on unload retry), and beforeunload alone never dispatches — the leave must be a done deal", async () => {
    activeInvestigationStream();
    const fetchMock = mockFetchSpy();
    render(<Chat.PageLifetimeChatOwnerProvider><Chat.ChatPresenter /></Chat.PageLifetimeChatOwnerProvider>);

    submit("investigate redis");
    await waitFor(() => expect(mockSubscribeStatus).toHaveBeenCalledWith(RR_ID, expect.anything()));

    // beforeunload is deliberately NOT a dispatch trigger: a cancelable
    // "stay on page" dialog must never have already terminalized the
    // investigation server-side.
    act(() => { window.dispatchEvent(new Event("beforeunload")); });
    expect(fetchMock).not.toHaveBeenCalled();
    pagehide();
    pagehide();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("IT-CONSOLE-340-014 [O02/M-5, AU-2/AU-3]: explicit Cancel is its own MCP path — no abandonment request fired, and after it completes the session is terminal so abandonment stays disarmed", async () => {
    activeInvestigationStream();
    const fetchMock = mockFetchSpy();
    mockCallMcpTool.mockResolvedValue({ result: {} });
    render(<Chat.PageLifetimeChatOwnerProvider><Chat.ChatPresenter /></Chat.PageLifetimeChatOwnerProvider>);

    submit("investigate redis");
    await waitFor(() => expect(screen.getByRole("button", { name: /cancel investigation/i })).toBeInTheDocument());

    fireEvent.click(screen.getByRole("button", { name: /cancel investigation/i }));
    await waitFor(() => expect(mockCallMcpTool).toHaveBeenCalledWith("kubernaut_cancel", { rr_id: RR_ID }, expect.anything()));

    // The explicit path used the MCP bridge; the abandonment route was never touched.
    expect(fetchMock).not.toHaveBeenCalled();

    // After the explicit cancel the session is terminal (investigationCancelled).
    await waitFor(() => expect(screen.queryByRole("button", { name: /cancel investigation/i })).not.toBeInTheDocument());
    pagehide();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("IT-CONSOLE-340-015 [O02/M-5]: Stop aborts only the stream — the RR stays active, so a later pagehide still fires the abandonment cancellation", async () => {
    // A stream that stays open until Stop aborts it; the RR was already reported.
    let streamOpts: Parameters<typeof streamA2A>[1] | undefined;
    mockStreamA2A.mockImplementation((_req: Parameters<typeof streamA2A>[0], opts: Parameters<typeof streamA2A>[1]) => {
      streamOpts = opts;
      opts.onEvent?.({
        kind: "status-update",
        taskId: "t1",
        contextId: "ctx-1",
        status: { state: "working", message: { role: "agent", parts: [{ kind: "text", text: "Investigating..." }] } },
        metadata: { type: "rr_update", rr_id: RR_ID, phase: "Investigating" },
      } as unknown as StreamEvent);
      return new Promise(() => {});
    });
    const fetchMock = mockFetchSpy();
    render(<Chat.PageLifetimeChatOwnerProvider><Chat.ChatPresenter /></Chat.PageLifetimeChatOwnerProvider>);

    submit("investigate redis");
    await waitFor(() => expect(streamOpts).toBeDefined());
    await waitFor(() => expect(mockSubscribeStatus).toHaveBeenCalledWith(RR_ID, expect.anything()));

    // Stop ends the turn only (M-5): the button is the stream Stop control.
    fireEvent.click(screen.getByRole("button", { name: /stop agent response/i }));
    await waitFor(() => expect(screen.queryByRole("button", { name: /stop agent response/i })).not.toBeInTheDocument());

    pagehide();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0][0]).toBe(abandonmentCancelPath(RR_ID));
  });

  it("IT-CONSOLE-340-016 [AC-12]: an already-terminal session is a client-side no-op — pagehide sends nothing", async () => {
    activeInvestigationStream();
    mockSubscribeStatus.mockReset().mockImplementation(async (_rrId: Parameters<typeof subscribeRRStatus>[0], opts: Parameters<typeof subscribeRRStatus>[1]) => {
      opts.onPhaseChange?.("Completed", {});
      opts.onTerminal?.("Completed");
    });
    const fetchMock = mockFetchSpy();
    render(<Chat.PageLifetimeChatOwnerProvider><Chat.ChatPresenter /></Chat.PageLifetimeChatOwnerProvider>);

    submit("investigate redis");
    await waitFor(() => expect(screen.getByRole("textbox", { name: /type your message/i })).toHaveProperty("placeholder", expect.stringMatching(/^Investigation closed/)));

    pagehide();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("IT-CONSOLE-340-017 [AC-6/AC-12, M-7]: sign-out fences the abandonment send — the signing-out tab's own lifecycle invalidation means a stale sid never dispatches", async () => {
    activeInvestigationStream();
    const fetchMock = mockFetchSpy();
    let current = true;
    // Mirrors the real auth providers: invalidate() fences this tab's
    // lifecycle. handleSignOut calls it (the broadcast never echoes to the
    // signing-out tab), which is exactly the fence under test.
    const lifecycle = {
      generation: 1,
      isCurrent: () => current,
      invalidate: () => { current = false; return true; },
      observeBackendIncarnation: vi.fn(),
    };
    render(
      <AuthContext.Provider value={{ ...authValue, lifecycle }}>
        <Chat.PageLifetimeChatOwnerProvider><GlobalIdentityChip /><Chat.ChatPresenter /></Chat.PageLifetimeChatOwnerProvider>
      </AuthContext.Provider>,
    );

    submit("investigate redis");
    await waitFor(() => expect(mockSubscribeStatus).toHaveBeenCalledWith(RR_ID, expect.anything()));

    // Explicit sign-out: the operator deliberately ends the session here —
    // the abandonment path must not fire on the navigation pagehide.
    fireEvent.click(screen.getByRole("link", { name: /sign out as/i }));
    await waitFor(() => expect(current).toBe(false));
    pagehide();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("IT-CONSOLE-340-018 [M-6, ASVS V3.2.2]: after abandonment fires the cancellation-request record restores honestly — no replay activity, only the ONE bounded resync read the #402 amendment permits", async () => {
    // The snapshot records that this scope's rr_id was cancellation-
    // terminated when the previous page closed (kubernaut#2370 route).
    await seedSnapshot(SCOPE_A, [
      { id: "m1", role: "user", text: "Investigate the alert", timestamp: 1 },
      { id: "m2", role: "agent", text: "Investigation summary", timestamp: 2, rrId: RR_ID, phase: "decision" },
    ], [RR_ID]);

    const fetchMock = mockFetchSpy();
    render(<Chat.ScopedChatOwnerProvider scope={SCOPE_A}><Chat.ChatPresenter /></Chat.ScopedChatOwnerProvider>);

    await waitFor(() => expect(screen.getByText("Investigation summary")).toBeInTheDocument());
    expect(screen.getByText(/cancellation request was sent for this investigation/i)).toBeInTheDocument();
    expect(screen.getByText(/outcome is not confirmed in the browser/i)).toBeInTheDocument();

    // No handback, no status observation, no operational call: the restored
    // rrId stays presentation-only (D10) and unactionable (M-6).
    expect(mockStreamA2A).not.toHaveBeenCalled();
    expect(mockSubscribeStatus).not.toHaveBeenCalled();
    expect(mockCallMcpTool).not.toHaveBeenCalled();

    // The restored transcript offers no Cancel action: restored rrIds drive
    // no operational command (D10).
    expect(screen.queryByRole("button", { name: /cancel investigation/i })).not.toBeInTheDocument();

    // An unload of the restored read-only page must not re-send either.
    // #402 amendment: the bounded resync read (GET .../sessions/.../events —
    // up to TWO calls under the AC-7 smaller-tail retry) is the catch-up
    // read the owner-ratified plan permits on restore — it is not a
    // handback, resend or status subscription; the unload itself must still
    // add nothing. The SETTLE comes first (gate finding: filtering a
    // snapshot of mock.calls before the async read settles made late calls
    // invisible to the bound). Every session call must address THIS session
    // (startsWith, never a substring near-miss).
    await settleResync();
    expectExactlyOneSessionRead(fetchMock);
    const beforeUnload = fetchMock.mock.calls.length;
    pagehide();
    await settleResync();
    // The TOTAL count unchanged across the unload already proves the bound:
    // this cell's seeded snapshot ALREADY carries the cancellation marker,
    // so the unload's cancel is a recorded no-op — NOTHING fires on unload,
    // read or otherwise (gate round: the previous comment invented a
    // separate mock and a contributed call that do not exist here).
    // ABSOLUTE bound (CodeRabbit): the total is pinned, not just the
    // session-read class — one call in this cell's whole history (the
    // resync read), so an erroneous cancellation POST or any other
    // unexpected request fails the cell.
    expect(fetchMock.mock.calls.length).toBe(beforeUnload);
    expect(fetchMock.mock.calls.length).toBe(1);
  });

  it("IT-CONSOLE-340-019 [M-6, AC-12]: a scoped owner records the cancellation request inside the snapshot when the abandonment cancellation fires on unload", async () => {
    // Live scoped conversation: seed the snapshot so the history keys exist,
    // then drive a live investigation and close the page.
    const keys = await seedSnapshot(SCOPE_A, [{ id: "m1", role: "user", text: "Investigate", timestamp: 1 }]);
    activeInvestigationStream();
    const fetchMock = mockFetchSpy();
    render(<Chat.ScopedChatOwnerProvider scope={SCOPE_A}><Chat.ChatPresenter /></Chat.ScopedChatOwnerProvider>);

    await waitFor(() => expect(screen.getByRole("textbox", { name: /type your message/i })).toBeInTheDocument());
    submit("investigate redis");
    await waitFor(() => expect(mockSubscribeStatus).toHaveBeenCalledWith(RR_ID, expect.anything()));

    // Capture the pre-unload call set AFTER the async resync read settles.
    await settleResync();
    const beforeUnload = fetchMock.mock.calls.length;
    pagehide();
    await settleResync();
    // #402 amendment: the resync read (GET .../sessions/.../events) may have
    // fired on restore; the unload must contribute exactly ONE call — the
    // cancellation request — and nothing else. The cancellation call is
    // IDENTIFIED by its exact endpoint (gate finding: a counted-but-
    // unidentified call could be anything). All snapshots are taken AFTER
    // the settle (a pre-settle filter misses late calls). The prefix is
    // the shared module-level helper (gate round: one derivation).
    expectExactlyOneSessionRead(fetchMock);
    expectExactlyOneCancelCall(fetchMock, RR_ID);
    // The unload itself adds exactly the cancellation request — AND the
    // ABSOLUTE total is pinned (CodeRabbit): TWO calls in this cell's whole
    // history (the resync read + the cancellation), so any other request —
    // before or after the baseline — fails the cell.
    expect(fetchMock.mock.calls.length).toBe(beforeUnload + 1);
    expect(fetchMock.mock.calls.length).toBe(2);
    const stored = JSON.parse(String(localStorage.getItem(keys.snapshot))) as { abandonmentCancelledRrIds?: string[]; messages?: unknown[] };
    expect(stored.abandonmentCancelledRrIds).toContain(RR_ID);
    // The rest of the flushed snapshot is intact — the record appends to the
    // final state, it does not race or truncate it.
    expect(Array.isArray(stored.messages)).toBe(true);
  });

  it("IT-CONSOLE-340-011c [AC-6]: a FOREGROUND long-armed investigation re-prewarms on the interval — the unload request carries the refreshed credential, not the arm-time one (OCR review)", async () => {
    vi.useFakeTimers();
    try {
      // Observably-fresh tokens: each refresh acquires a NEW credential; the
      // assertion is the Authorization header the unload request actually
      // carries, never a call count.
      let tokenSeq = 0;
      const getToken = vi.fn(async () => `token-${++tokenSeq}`);
      activeInvestigationStream();
      const fetchMock = mockFetchSpy();
      render(
        <AuthContext.Provider value={{ ...authValue, provider: { ...authValue.provider, getToken } }}>
          <Chat.PageLifetimeChatOwnerProvider><Chat.ChatPresenter /></Chat.PageLifetimeChatOwnerProvider>
        </AuthContext.Provider>,
      );

      submit("investigate redis");
      await act(async () => {});
      await act(async () => { await vi.advanceTimersByTimeAsync(0); });
      const armTimeToken = `token-${tokenSeq}`;

      // Foreground tab, hours pass with no visibilitychange: the interval
      // refreshes the credential, and the pagehide dispatch carries it.
      await act(async () => { await vi.advanceTimersByTimeAsync(ABANDONMENT_CANCEL_PREWARM_INTERVAL_MS * 2 + 1_000); });
      await act(async () => { await vi.advanceTimersByTimeAsync(1_000); });
      pagehide();
      expect(fetchMock).toHaveBeenCalledTimes(1);
      const [, init] = fetchMock.mock.calls[0] as [string, RequestInit];
      const authHeader = (init.headers as Record<string, string>).Authorization;
      // Observable behavior: the dispatched request carries a credential
      // acquired AFTER arm time — the interval kept it fresh. (Not the exact
      // latest seq: the final tick's async resolution may trail the dispatch.)
      const headerSeq = Number(authHeader.replace("Bearer token-", ""));
      const armSeq = Number(armTimeToken.replace("token-", ""));
      expect(headerSeq).toBeGreaterThan(armSeq);
    } finally {
      vi.useRealTimers();
    }
  });

  it("IT-CONSOLE-340-020 [M-6, AC-12]: a restored cancellation record survives a pagehide draft-flush — the markers ride the save input end to end (OCR review)", async () => {
    // Seed a snapshot carrying the abandonment markers, restore it, then
    // fire pagehide: the flush's save input must carry the restored record
    // (the ref is seeded during render, so no post-mount effect window
    // exists — the probe pins the observable: the stored snapshot still
    // holds the markers after the unload flush).
    const keys = await seedSnapshot(SCOPE_A, [{ id: "m1", role: "user", text: "Investigate", timestamp: 1 }], ["rr-restored-1"]);
    activeInvestigationStream();
    mockFetchSpy();
    render(<Chat.ScopedChatOwnerProvider scope={SCOPE_A}><Chat.ChatPresenter /></Chat.ScopedChatOwnerProvider>);
    await waitFor(() => expect(screen.getByRole("textbox", { name: /type your message/i })).toBeInTheDocument());

    pagehide();
    const stored = JSON.parse(String(localStorage.getItem(keys.snapshot))) as { abandonmentCancelledRrIds?: string[] };
    expect(stored.abandonmentCancelledRrIds).toEqual(["rr-restored-1"]);
  });

  it("IT-CONSOLE-340-021 [M-6, AC-12]: an armed abandonment on a restored session preserves the restored markers — the dispatched rr_id appends, never replaces (OCR review)", async () => {
    // The ensureSeeded discipline: every read/write site of the marker ref
    // seeds from the validated restore first, so a handler's first write
    // can never strand the restored markers out of the saved snapshot.
    const keys = await seedSnapshot(SCOPE_A, [{ id: "m1", role: "user", text: "Investigate", timestamp: 1 }], ["rr-restored-1"]);
    activeInvestigationStream();
    const fetchMock = mockFetchSpy();
    render(<Chat.ScopedChatOwnerProvider scope={SCOPE_A}><Chat.ChatPresenter /></Chat.ScopedChatOwnerProvider>);
    await waitFor(() => expect(screen.getByRole("textbox", { name: /type your message/i })).toBeInTheDocument());

    // Re-arm a live investigation on the restored scope, then abandon it:
    // the dispatched cancellation and the restored marker must BOTH be in
    // the stored record.
    submit("investigate redis");
    await waitFor(() => expect(mockSubscribeStatus).toHaveBeenCalledWith(RR_ID, expect.anything()));
    // #402 amendment (the merge brought the resync read into this cell's
    // world): the restored snapshot fires ONE bounded catch-up read. The
    // count is PER-CLASS now, never a total — the read and the dispatched
    // cancellation each contribute exactly one, identified by their exact
    // endpoints.
    await settleResync();
    pagehide();
    await settleResync();
    expectExactlyOneCancelCall(fetchMock, RR_ID);
    // The shared helper (OCR round: the hand-rolled prefix filter bypassed
    // the per-URL expectedReadUrl pin the other cells carry).
    expectExactlyOneSessionRead(fetchMock);
    // ABSOLUTE bound (CodeRabbit): TWO calls in this cell's whole history —
    // the resync read and the dispatched cancellation, nothing else.
    expect(fetchMock.mock.calls.length).toBe(2);
    const stored = JSON.parse(String(localStorage.getItem(keys.snapshot))) as { abandonmentCancelledRrIds?: string[] };
    expect(stored.abandonmentCancelledRrIds).toEqual(expect.arrayContaining(["rr-restored-1", RR_ID]));
  });
});
