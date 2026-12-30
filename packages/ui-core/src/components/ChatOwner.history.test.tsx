import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import React from "react";
import * as Chat from "./ChatContainer";
import { GlobalIdentityChip } from "./GlobalIdentityChip";
import { AuthContext } from "../providers/auth";
import { makeChipAuth } from "./banner-chip-test-support";
import { followupFetchStub } from "./followup-test-support";
import { buildStreamRequest, streamA2A } from "../lib/a2a-client";
import { subscribeRRStatus } from "../lib/a2a-status-client";
import { callMcpTool } from "../lib/mcp-client";
import { deriveChatHistoryKeys, hasChatHistoryTombstone, CHAT_HISTORY_TOMBSTONE_KEY, type ChatHistoryScope } from "../lib/chat-history-store";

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

import { notifyAuthLifecycleChanged } from "../lib/auth-notifications";
import { jsonResponse, settleResync, expectedReadUrl, seedRawSnapshot, installScrollStubs, restoreScrollStubs, transcriptRouteStub } from "../lib/resync-test-utils";
import { TRANSCRIPT_API_VERSION, TRANSCRIPT_KIND, TAIL_DEFAULT } from "../console/session-transcript-read";

/** The contract-clean zero-delta page (gate round: the body was duplicated
 * verbatim between the stub and its consumer cells). The envelope consts
 * come from the adapter's pinned definitions — no hand-built literal
 * strings that could drift from the contract. */
const zeroDeltaPage = (sessionId: string): Record<string, unknown> => ({
  apiVersion: TRANSCRIPT_API_VERSION,
  kind: TRANSCRIPT_KIND,
  state: "empty",
  session_id: sessionId,
  completeness: "complete",
  events: [],
});

const ScopedOwner = Chat.ScopedChatOwnerProvider;
const CONVERSATION = "44444444-4444-4444-8444-444444444444";
const SCOPE_A: ChatHistoryScope = { source: "https://af-a.example", principal: "issuer\u0000jane", session: "sess-a" };
const SCOPE_B: ChatHistoryScope = { source: "https://af-a.example", principal: "issuer\u0000john", session: "sess-b" };

interface SeedInput {
  messages?: unknown[];
  draft?: string;
  phase?: string | null;
  interruptedAtSave?: boolean;
  conversationId?: string;
  savedAt?: number;
}

async function seedSnapshot(scope: ChatHistoryScope, input: SeedInput = {}) {
  // Delegates to the shared seeder core (gate finding: the suites'
  // near-copy seeders invited drift). The suite's default message fixture
  // stays HERE — the core's default is an empty transcript.
  const snapshot = await seedRawSnapshot(scope, input.conversationId ?? CONVERSATION, {
    savedAt: input.savedAt,
    messages: input.messages ?? [
      { id: "m1", role: "user", text: "Investigate the alert", timestamp: 1 },
      { id: "m2", role: "agent", text: "Investigation summary", timestamp: 2, rrId: "fixture/rr-1", phase: "decision" },
    ],
    draft: input.draft,
    phase: input.phase,
    interruptedAtSave: input.interruptedAtSave,
  });
  return { snapshot };
}

beforeEach(() => {
  sessionStorage.clear();
  localStorage.clear();
  vi.mocked(buildStreamRequest).mockClear();
  vi.mocked(streamA2A).mockReset().mockImplementation(() => new Promise(() => {}));
  vi.mocked(subscribeRRStatus).mockReset().mockImplementation(() => new Promise(() => {}));
  vi.mocked(callMcpTool).mockReset();
  installScrollStubs();
  // #402 sibling sweep (gate finding): EVERY restored snapshot in this
  // suite now triggers the resync read — a default stub keeps the
  // un-stubbed cells deterministic. The stub serves a CONTRACT-CLEAN
  // zero-delta page (empty + complete + no events): one read, applied
  // outcome, no notes — the least-invasive deterministic shape (a
  // state-only 200 body is a contract violation the adapter rejects).
  // Cells that override their fetch (IT-167-001) pin their own outcomes.
  // Route-scoped, id-echoing (gate rounds: the hardcoded id changed cells'
  // outcome class; answering every URL masked stray requests). The shared
  // stub (transcriptRouteStub) decodes the requested session id and echoes
  // it; anything else 404s visibly. The ECHO match is pinned INDIRECTLY in
  // the default-stub cells: a mismatched echo fails the read into the
  // unavailable note, and those cells assert NO notes (the zero-delta
  // applied outcome is reachable only with a matching echo).
  vi.stubGlobal("fetch", vi.fn(transcriptRouteStub((id) => jsonResponse(zeroDeltaPage(id)))));
});

afterEach(() => {
  // cleanup() FIRST (OCR round, #447 review — sibling sweep of the
  // abandonment finding): vi.unstubAllGlobals() restored the REAL fetch
  // while components were still mounted; an effect-cleanup path touching
  // fetch during the unmount could reach the real transport. Unmount
  // first, then restore mocks/globals, then the scroll stubs (CI round:
  // restoring the scroll stubs before cleanup left a window where a late
  // passive effect called the now-deleted scrollTo on jsdom's stubless
  // prototype: "el.scrollTo is not a function" in IT-167-012 on the slower
  // runner).
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  restoreScrollStubs();
});

function submit(text: string) {
  const input = screen.getByRole("textbox", { name: /type your message/i });
  fireEvent.change(input, { target: { value: text } });
  fireEvent.keyDown(input, { key: "Enter", code: "Enter" });
}

// FedRAMP AC-12/SC-28; OWASP ASVS 4.0.3 V3.3/V5.1/V8.3: reload restores only
// validated, scope-partitioned content and performs NO replay activity —
// the #402 amendment adds exactly ONE bounded resync read, never a resend,
// RR status stream, or MCP call.
it("UT-CONSOLE-406-064 [CR #5]: a restored decided approval renders status-NEUTRAL marker copy", async () => {
  // Restore strips approvalResolution (D7 RESTORE_REJECTED) while the
  // marker survives, so pending-inferring copy ("Approval required …
  // Review and decide") misstated DECIDED approvals after reload. The
  // no-resolution branch is historical fact only; the action surface is
  // the side card (ADR-014 rule 6).
  await seedSnapshot(SCOPE_A, {
    messages: [
      { id: "m1", role: "user", text: "Investigate the alert", timestamp: 1 },
      {
        id: "approval-rar-restored",
        role: "agent",
        text: "",
        timestamp: 2,
        rrId: "fixture/rr-1",
        phase: "decision",
        approvalRef: { ref: "rar-restored-decided", source: "live-rar" },
      },
    ],
  });
  render(<ScopedOwner scope={SCOPE_A}><Chat.ChatPresenter /></ScopedOwner>);
  await waitFor(() => expect(screen.getByTestId("approval-ref-marker")).toBeInTheDocument());
  expect(screen.getByText("Approval requested")).toBeInTheDocument();
  expect(screen.getByText(/An approval was requested on this decision/)).toBeInTheDocument();
  expect(screen.getByText("rar-restored-decided")).toBeInTheDocument();
  expect(screen.queryByText(/Review and decide/)).not.toBeInTheDocument();
  expect(screen.queryByTestId("approval-ref-resolution")).not.toBeInTheDocument();
});

it("IT-CONSOLE-167-001: scoped restore renders messages and draft; the only network activity is the ONE bounded resync read", async () => {
  const keys = await seedSnapshot(SCOPE_A, { draft: "unsent draft text", interruptedAtSave: true });
  // Stubbed transport pins the one-read bound the title claims (gate finding:
  // the title asserted a bound the body never checked). The shared,
  // route-anchored helper (gate round: this local override answered EVERY
  // URL with a page, masking stray requests). The stub echoes the
  // REQUESTED id (gate round: the hardcoded CONVERSATION would have passed
  // for a wrong-session read).
  const fetchMock = vi.fn(transcriptRouteStub((id) => jsonResponse(zeroDeltaPage(id))));
  vi.stubGlobal("fetch", fetchMock);
  render(<ScopedOwner scope={SCOPE_A}><Chat.ChatPresenter /></ScopedOwner>);
  await waitFor(() => expect(screen.getByText("Investigate the alert")).toBeInTheDocument());
  expect(screen.getByText("Investigation summary")).toBeInTheDocument();
  expect(screen.getByRole("textbox", { name: /type your message/i })).toHaveValue("unsent draft text");
  expect(screen.getByText(/Restored from this browser/i)).toBeInTheDocument();
  // #402 (CodeRabbit): the stream-only-gaps sentence rides the COMMON
  // restored notice — the catch-up read reconstructs the text timeline,
  // but the investigation/verification-step indicators are stream-only.
  // Pinned here (a zero-delta restored read cell) because a zero-delta
  // read renders NO outcome note: this notice is the only surface that
  // states the gap. The SETTLE comes first (OCR round: the sentence is
  // conditional on the read SETTLING into the applied outcome — asserting
  // before the flush races it).
  await settleResync();
  expect(screen.getByText(/investigation and verification-step indicators are only available on the live stream/i)).toBeInTheDocument();
  expect(screen.getByText(/live connection was interrupted/i)).toBeInTheDocument();
  expect(streamA2A).not.toHaveBeenCalled();
  expect(subscribeRRStatus).not.toHaveBeenCalled();
  expect(callMcpTool).not.toHaveBeenCalled();
  // The ONE bounded resync read — full session URL via the shared helper,
  // asserted after a settle flush so a second in-flight read cannot slip
  // past the count (gate finding: prefix matching cannot catch a wrong
  // session id either).
  await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
  await settleResync();
  expect(fetchMock).toHaveBeenCalledTimes(1);
  const readUrl = fetchMock.mock.calls[0]![0] as string;
  expect(readUrl.startsWith(expectedReadUrl(CONVERSATION) + "?")).toBe(true);
  // The query is pinned (gate round: a bare prefix accepts any query); the
  // default tail from the adapter's pinned constant, not a literal.
  expect(readUrl).toMatch(new RegExp(`[?&]tail=${TAIL_DEFAULT}(&|$)`));

  // #402 amendment (owner-ratified plan docs/tests/402 §2 D2): restoration
  // performs ONE bounded catch-up read (the resync) — still no replay, no
  // resend, no RR status stream. The suite's default fetch stub serves a
  // contract-clean ZERO-DELTA page (empty + complete + no events), so every
  // restored cell in this suite runs a deterministic one-read applied
  // outcome; THIS cell overrides with its own stub to pin the one-read
  // bound, and merged-transcript cells live in ChatOwner.resync.test.tsx
  // with full pages.
  // Legacy #170 keys untouched.
  expect(localStorage.getItem("kubernaut-console-show-raw-thinking")).toBeNull();
  // Round 15 A1 (review 6374708954): the drawer lives under the v2 drawer
  // prefix — invisible to the merge-base console's v1 sweep predicate.
  expect(keys.snapshot.startsWith("kubernaut-console-history-v2:")).toBe(true);
});

// FedRAMP IA-2; ASVS V3.1: isolation by verified scope, never another owner's data.
it("IT-CONSOLE-167-002: a snapshot for a different scope never restores", async () => {
  await seedSnapshot(SCOPE_B, { draft: "other principal's draft" });
  render(<ScopedOwner scope={SCOPE_A}><Chat.ChatPresenter /></ScopedOwner>);
  await waitFor(() => expect(screen.getByRole("textbox", { name: /type your message/i })).toBeInTheDocument());
  await act(async () => { await Promise.resolve(); });
  expect(screen.queryByText("Investigate the alert")).not.toBeInTheDocument();
  expect(screen.getByRole("textbox", { name: /type your message/i })).toHaveValue("");
  expect(screen.queryByText(/Restored from this browser/i)).not.toBeInTheDocument();
});

// FedRAMP AC-12; ASVS V3.3/V11.1: cached content is not live-driver recovery;
// only an explicit send re-establishes the live stream.
it("IT-CONSOLE-167-003: restored rrIds stay presentation-only until a live event re-references them", async () => {
  await seedSnapshot(SCOPE_A);
  render(<ScopedOwner scope={SCOPE_A}><Chat.ChatPresenter /></ScopedOwner>);
  await waitFor(() => expect(screen.getByText("Investigation summary")).toBeInTheDocument());
  // Restored rrId must not drive the status stream or approval fetch (D10).
  expect(subscribeRRStatus).not.toHaveBeenCalled();
  expect(callMcpTool).not.toHaveBeenCalled();

  let stream: Parameters<typeof streamA2A>[1] | undefined;
  vi.mocked(streamA2A).mockImplementation((_req, options) => { stream = options; return new Promise(() => {}); });
  vi.mocked(subscribeRRStatus).mockImplementation((_rr, options) => { void options; return new Promise(() => {}); });

  submit("What is the status?");
  await waitFor(() => expect(streamA2A).toHaveBeenCalledOnce());
  expect(screen.queryByText(/Restored from this browser/i)).not.toBeInTheDocument();
  // The live stream re-references the restored rrId: provenance turns live.
  act(() => stream!.onEvent({ kind: "status-update", taskId: "t", contextId: CONVERSATION,
    status: { state: "working", message: { role: "agent", parts: [] } }, metadata: { rr_id: "fixture/rr-1", phase: "Investigating" } }));
  await waitFor(() => expect(subscribeRRStatus).toHaveBeenCalledWith("fixture/rr-1", expect.anything()));
});

// FedRAMP SC-28; ASVS V8.3: bounded retention includes the unsent draft.
it("IT-CONSOLE-167-004: the draft is persisted debounced and flushed on pagehide", async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  try {
    const keys = await seedSnapshot(SCOPE_A, { messages: [{ id: "m1", role: "user", text: "Investigate", timestamp: 1 }] });
    const { unmount } = render(<ScopedOwner scope={SCOPE_A}><Chat.ChatPresenter /></ScopedOwner>);
    await waitFor(() => expect(screen.getByText("Investigate")).toBeInTheDocument());
    const input = screen.getByRole("textbox", { name: /type your message/i });
    fireEvent.change(input, { target: { value: "draft being typed" } });
    // Not yet persisted inside the debounce window.
    const beforeDebounce = JSON.parse(String(localStorage.getItem(keys.snapshot))) as { draft: string };
    expect(beforeDebounce.draft).not.toBe("draft being typed");
    await act(async () => { await vi.advanceTimersByTimeAsync(400); });
    const persisted = JSON.parse(String(localStorage.getItem(keys.snapshot)));
    expect(persisted.draft).toBe("draft being typed");
    // A later edit flushed synchronously by pagehide (before the debounce fires).
    fireEvent.change(input, { target: { value: "final draft before close" } });
    act(() => { window.dispatchEvent(new Event("pagehide")); });
    expect(JSON.parse(String(localStorage.getItem(keys.snapshot))).draft).toBe("final draft before close");
    unmount();
  } finally {
    vi.useRealTimers();
  }
});

// Round 16 R16-9 (CodeRabbit re-review): a successful New conversation on
// a RESTORED pane resets the restored marker — the empty conversation is
// not reported as restored, and the restored notices disappear while the
// live-RR guard (restored rrIds) stays inert until re-observed.
// CodeRabbit 4962342091 (round-1, vs 36757bc): the fixture seeds a
// NONEMPTY draft so the probe cannot pass vacuously — with no draft, the
// empty transcript hides the draft-restored notice even if the marker
// stays set. The draft SURVIVES the clear (pinned by
// IT-CONSOLE-170-004); the marker reset is proven by asserting the kept
// draft renders WITHOUT the restored notice.
it("IT-CONSOLE-167-016: New conversation on a restored pane clears the restored marker", async () => {
  const keys = await seedSnapshot(SCOPE_A, { draft: "kept draft before clear" });
  render(<ScopedOwner scope={SCOPE_A}><Chat.ChatPresenter /></ScopedOwner>);
  await waitFor(() => expect(screen.getByText("Investigation summary")).toBeInTheDocument());
  expect(screen.getAllByText(/Restored from this browser/i).length).toBeGreaterThan(0);

  fireEvent.click(screen.getByRole("button", { name: "New conversation" }));
  fireEvent.click(screen.getByRole("button", { name: "Clear history" }));
  await waitFor(() => expect(localStorage.getItem(keys.snapshot)).toBeNull());

  // The fresh conversation is NOT restored: no restored notice, no
  // read-only gating (the restored banner is gone). The unsent draft
  // survives the clear (IT-CONSOLE-170-004) — and renders WITHOUT the
  // "Draft restored" marker: if the marker stayed set, this notice would
  // show next to the kept draft.
  await waitFor(() => expect(screen.queryAllByText(/Restored from this browser/i)).toHaveLength(0));
  expect(screen.queryByText(/live connection was interrupted/i)).not.toBeInTheDocument();
  // The kept draft proves the notices are absent because the MARKER reset,
  // not because there is nothing to annotate.
  expect(screen.getByRole("textbox", { name: /type your message/i })).toHaveValue("kept draft before clear");
  // The live-RR guard keeps a restored rrId inert: no operational controls
  // render for it (no Cancel) until a live observation.
  expect(screen.queryByRole("button", { name: /cancel investigation/i })).not.toBeInTheDocument();
});

// ASVS V3.3: session termination deletes the snapshot; the tombstone fences
// the pagehide flush from re-persisting it mid-sign-out.
it("IT-CONSOLE-167-005: new conversation drops the snapshot; sign-out sweeps and tombstones", async () => {
  const keys = await seedSnapshot(SCOPE_A);
  render(
    <AuthContext.Provider value={makeChipAuth()}>
      <ScopedOwner scope={SCOPE_A}><GlobalIdentityChip /><Chat.ChatPresenter /></ScopedOwner>
    </AuthContext.Provider>,
  );
  await waitFor(() => expect(screen.getByText("Investigation summary")).toBeInTheDocument());

  fireEvent.click(screen.getByRole("button", { name: "New conversation" }));
  fireEvent.click(screen.getByRole("button", { name: "Clear history" }));
  await waitFor(() => expect(localStorage.getItem(keys.snapshot)).toBeNull());

  // Re-seed and sign out: sweep + tombstone before navigation.
  await seedSnapshot(SCOPE_A);
  fireEvent.click(screen.getByRole("link", { name: /sign out as/i }));
  await waitFor(() => expect(localStorage.getItem(keys.snapshot)).toBeNull());
  expect(hasChatHistoryTombstone(localStorage, keys.snapshot)).toBe(true);
  expect(localStorage.getItem(CHAT_HISTORY_TOMBSTONE_KEY)).not.toBeNull();
  expect(vi.mocked(notifyAuthLifecycleChanged)).toHaveBeenCalledWith("signout-started");
});

// SA-11: StrictMode's simulated cleanup must not kill persistence.
it("IT-CONSOLE-167-006: StrictMode double-mount hydrates once and keeps saving", async () => {
  const keys = await seedSnapshot(SCOPE_A, { messages: [{ id: "m1", role: "user", text: "Investigate once", timestamp: 1 }] });
  let stream: Parameters<typeof streamA2A>[1] | undefined;
  vi.mocked(streamA2A).mockImplementation((_req, options) => { stream = options; return new Promise(() => {}); });
  render(
    <React.StrictMode>
      <ScopedOwner scope={SCOPE_A}><Chat.ChatPresenter /></ScopedOwner>
    </React.StrictMode>,
  );
  await waitFor(() => expect(screen.getAllByText("Investigate once")).toHaveLength(1));
  submit("Follow-up after remount");
  await waitFor(() => expect(streamA2A).toHaveBeenCalledOnce());
  // While streaming the snapshot intentionally keeps the last settled state.
  await act(async () => { stream!.onComplete(); });
  await waitFor(() => {
    const persisted = JSON.parse(String(localStorage.getItem(keys.snapshot)));
    expect(persisted.messages).toHaveLength(3); // restored + user + agent placeholder
    expect(persisted.draft).toBe("");
  });
});

// FedRAMP CM-6/SI-10; ASVS V5.1: tampered decision-critical content never renders.
it("IT-CONSOLE-167-007: tampered snapshots fail closed and render nothing", async () => {
  const derived = await deriveChatHistoryKeys(SCOPE_A, CONVERSATION);
  if (!derived) throw new Error("key derivation unavailable in test environment");
  const { snapshot: snapshotKey } = derived;
  localStorage.setItem(snapshotKey, JSON.stringify({
    version: 1, conversationId: CONVERSATION, savedAt: Date.now(),
    messages: [{ id: "evil", role: "agent", text: "tampered", timestamp: "not-a-number" }],
    draft: "", phase: null, interruptedAtSave: false,
  }));
  render(<ScopedOwner scope={SCOPE_A}><Chat.ChatPresenter /></ScopedOwner>);
  await waitFor(() => expect(screen.getByRole("textbox", { name: /type your message/i })).toBeInTheDocument());
  await act(async () => { await Promise.resolve(); });
  expect(screen.queryByText("tampered")).not.toBeInTheDocument();
  // Round 15 M5 (review 6374708954): a snapshot load() would reject now
  // fails DISCOVERY's loadable-shape check, so no store ever binds it — the
  // drawer renders nothing and is left at rest until TTL (deletion stays
  // load-scoped: only a BOUND drawer is rejected-and-deleted). Not replaced
  // by an empty snapshot either.
  const remaining = JSON.parse(String(localStorage.getItem(snapshotKey))) as { messages: unknown[] };
  expect(remaining.messages).toEqual([{ id: "evil", role: "agent", text: "tampered", timestamp: "not-a-number" }]);
});

// D7 handler guards: operational commands are refused while restored, even
// if a tampered snapshot smuggled actionable-looking content into state.
// CodeRabbit round 4: also exercise the post-send state — a send that
// observes no live RR id lifts read-only but must not make the restored
// rrId operationally actionable.
it("IT-CONSOLE-167-008: operational handlers refuse in the restored state and stay inert after a send without a live RR", async () => {
  await seedSnapshot(SCOPE_A);
  render(<ScopedOwner scope={SCOPE_A}><Chat.ChatPresenter /></ScopedOwner>);
  await waitFor(() => expect(screen.getByText("Investigation summary")).toBeInTheDocument());
  // Restored rrId must not drive the status stream or approval fetch (D10).
  expect(subscribeRRStatus).not.toHaveBeenCalled();
  expect(callMcpTool).not.toHaveBeenCalled();
  // The restored conversation has an rrId, so Cancel would be the live control.
  expect(screen.queryByRole("button", { name: /cancel investigation/i })).not.toBeInTheDocument();
  // A tampered approval card must never render from a restored snapshot.
  expect(screen.queryByText(/approval required/i)).not.toBeInTheDocument();

  // Send WITHOUT emitting a live RR id: read-only lifts, but the restored
  // rrId still cannot drive an operational command (provenance gating).
  submit("Status question without a live RR");
  await waitFor(() => expect(streamA2A).toHaveBeenCalledOnce());
  expect(screen.queryByRole("button", { name: /cancel investigation/i })).not.toBeInTheDocument();
  expect(callMcpTool).not.toHaveBeenCalled();
});

// ASVS V5.1: tampered decision-critical content is rejected at restore.
it("IT-CONSOLE-167-009: tampered approvalRequest payload never becomes actionable", async () => {
  const derived = await deriveChatHistoryKeys(SCOPE_A, CONVERSATION);
  if (!derived) throw new Error("key derivation unavailable");
  localStorage.setItem(derived.snapshot, JSON.stringify({
    version: 1, conversationId: CONVERSATION, savedAt: Date.now(),
    messages: [{ id: "evil", role: "agent", text: "looks fine", timestamp: 1, approvalRequest: { name: "attacker-rar", confidence: 1, confidenceLevel: "High", reason: "r", requiredBy: "soon" } }],
    draft: "", phase: null, interruptedAtSave: false,
  }));
  render(<ScopedOwner scope={SCOPE_A}><Chat.ChatPresenter /></ScopedOwner>);
  await waitFor(() => expect(screen.getByRole("textbox", { name: /type your message/i })).toBeInTheDocument());
  await act(async () => { await Promise.resolve(); });
  expect(screen.queryByText("looks fine")).not.toBeInTheDocument();
  // Round 16 R16-15: the decision-field rejection runs at DISCOVERY now —
  // no store ever binds this drawer, so it renders nothing and stays at
  // rest until TTL (deletion is load-scoped: only a BOUND drawer is
  // rejected-and-deleted). Never rendered, never actionable either way.
  const remaining = JSON.parse(String(localStorage.getItem(derived.snapshot))) as { messages: { id: string }[] };
  expect(remaining.messages).toEqual([{ id: "evil", role: "agent", text: "looks fine", timestamp: 1, approvalRequest: expect.any(Object) }]);
});

// The approval reference marker is DURABLE transcript content — it
// survives restore (validated, inert, candidate-only), while NO action
// surface resurrects from the snapshot (AC-6/ASVS V4.1: presentation
// visibility is never authorization; the side card renders only from a
// live verified read).
it("IT-CONSOLE-406-003: a restored transcript renders the approval reference marker — never an action surface", async () => {
  const derived = await deriveChatHistoryKeys(SCOPE_A, CONVERSATION);
  if (!derived) throw new Error("key derivation unavailable");
  localStorage.setItem(derived.snapshot, JSON.stringify({
    version: 1, conversationId: CONVERSATION, savedAt: Date.now(),
    messages: [
      { id: "user-1", role: "user", text: "investigate checkout", timestamp: 1 },
      { id: "marker-1", role: "agent", text: "", timestamp: 2, rrId: "rr-restored-1", approvalRef: { ref: "rar-restored", source: "live-rar" } },
    ],
    draft: "", phase: "decision", interruptedAtSave: false,
  }));
  render(<ScopedOwner scope={SCOPE_A}><Chat.ChatPresenter /></ScopedOwner>);
  await waitFor(() => expect(screen.getByTestId("approval-ref-marker")).toBeInTheDocument());
  expect(screen.getByText("rar-restored")).toBeInTheDocument();
  // No action surface of any kind resurrects from the snapshot: the side
  // card renders only from a live verified read, and no approval MCP call
  // is dispatched for restored content.
  expect(screen.queryByTestId("approval-side-card")).not.toBeInTheDocument();
  expect(screen.queryByRole("button", { name: /approve/i })).not.toBeInTheDocument();
  expect(screen.queryByRole("button", { name: /decline/i })).not.toBeInTheDocument();
  expect(callMcpTool).not.toHaveBeenCalled();
});

// Round-2 review finding: owners without history (page-memory, degraded
// storage, hosts without authSession) must never show restored notices or
// block actions — read-only applies only to actually-restored conversations.
it("IT-CONSOLE-167-010: an owner with no restored history is not read-only and shows no draft notice", async () => {
  render(<Chat.PageLifetimeChatOwnerProvider><Chat.ChatPresenter /></Chat.PageLifetimeChatOwnerProvider>);
  const input = screen.getByRole("textbox", { name: /type your message/i });
  fireEvent.change(input, { target: { value: "just typing" } });
  await act(async () => { await Promise.resolve(); });
  expect(screen.queryByText(/restored from this browser/i)).not.toBeInTheDocument();
  expect(screen.queryByText(/history storage unavailable/i)).not.toBeInTheDocument();
  submit("Send without restore");
  await waitFor(() => expect(streamA2A).toHaveBeenCalledOnce());
});

// CodeRabbit review: a suggestion send (handleSuggest) is an explicit send
// and must also end the restored read-only state.
it("IT-CONSOLE-167-011: a WelcomeState suggestion clears restored read-only mode", async () => {
  await seedSnapshot(SCOPE_A, { messages: [], draft: "restored draft" });
  render(<ScopedOwner scope={SCOPE_A}><Chat.ChatPresenter /></ScopedOwner>);
  await waitFor(() => expect(screen.getByRole("textbox", { name: /type your message/i })).toHaveValue("restored draft"));
  const suggestion = screen.getByRole("button", { name: /list active alerts/i });
  fireEvent.click(suggestion);
  await waitFor(() => expect(streamA2A).toHaveBeenCalledOnce());
  expect(screen.queryByText(/restored from this browser/i)).not.toBeInTheDocument();
});

// CodeRabbit review (liveRrIdVersion): a restored rrId that becomes
// live-observed must have its one-shot terminal reset re-enabled even when
// the message-list rrId does not change.
it("IT-CONSOLE-167-012: live re-reference of a restored rrId re-enables the terminal reset exactly once (#397 boundary)", async () => {
  await seedSnapshot(SCOPE_A);
  let stream: Parameters<typeof streamA2A>[1] | undefined;
  vi.mocked(streamA2A).mockImplementation((_req, options) => { stream = options; return new Promise(() => {}); });
  let status: Parameters<typeof subscribeRRStatus>[1] | undefined;
  vi.mocked(subscribeRRStatus).mockImplementation((_rr, options) => { status = options; return new Promise(() => {}); });
  // #397: the terminal composer drives the follow-up session — stub the
  // global fetch so its MCP wire is observable and off the network.
  // Grounded round-7 (F4): the shared followupFetchStub. The stub is
  // DELIBERATELY unscoped (gate round: it serves the MCP JSON-RPC wire,
  // not the transcript route — a stray transcript read through it gets a
  // non-envelope MCP response, fails the adapter closed, and the cell's
  // note assertions fail VISIBLY; it is not a masked stray).
  const followupStub = followupFetchStub({ sessionId: "sess-fu", answer: { rr_id: "fixture/rr-1", answer: "as of terminal" } });
  vi.stubGlobal("fetch", followupStub.fetchMock);
  const followupRequests = followupStub.requests;
  render(<ScopedOwner scope={SCOPE_A}><Chat.ChatPresenter /></ScopedOwner>);
  await waitFor(() => expect(screen.getByText("Investigation summary")).toBeInTheDocument());

  submit("Continue the investigation");
  await waitFor(() => expect(streamA2A).toHaveBeenCalledOnce());
  // The live stream re-references the restored rrId.
  act(() => stream!.onEvent({ kind: "status-update", taskId: "t", contextId: CONVERSATION,
    status: { state: "working", message: { role: "agent", parts: [] } }, metadata: { rr_id: "fixture/rr-1", phase: "Investigating" } }));
  await waitFor(() => expect(subscribeRRStatus).toHaveBeenCalledWith("fixture/rr-1", expect.anything()));

  // Terminal phase fires the one-shot reset (deferred context recorded +
  // context rotated) — only possible because the restored id left the Set.
  // CodeRabbit PR #407: assert the reset DIRECTLY (one context rotation
  // after the first terminal; none after the second — the
  // sessionResetRef guard), not merely via follow-up initialization,
  // which is independent of the reset.
  // r5008586449: baseline the counter BEFORE the terminal event so the
  // once-ness is exact, not merely positive.
  // OCR a73749e5: capture the baseline IMMEDIATELY before the act so
  // unrelated randomUUID calls (React keys etc.) between captures cannot
  // inflate the delta — the assertions are act-block-relative.
  const randomUUID = vi.spyOn(crypto, "randomUUID");
  const rotationsBeforeTerminal = randomUUID.mock.calls.length;
  // #420 (medium): the A2A baseline is captured BEFORE the terminal act so
  // growth inside the act is visible — the terminal reset never dispatches
  // A2A (#397 supersession), so the count must not grow off this baseline.
  // Direct expect (no waitFor): the former toBeGreaterThanOrEqual(1) was
  // vacuous (the initial submit already made the count 1) and waitFor
  // would return on the first instant the count matches.
  const a2aBeforeTerminal = vi.mocked(buildStreamRequest).mock.calls.length;
  act(() => status!.onTerminal!("Completed"));
  expect(vi.mocked(buildStreamRequest).mock.calls.length).toBe(a2aBeforeTerminal);
  await act(async () => {}); // settle async microtasks before the captures below
  const rotationsAfterFirstTerminal = randomUUID.mock.calls.length;
  expect(rotationsAfterFirstTerminal).toBe(rotationsBeforeTerminal + 1);
  const a2aAfterReset = vi.mocked(buildStreamRequest).mock.calls.length;

  // #397 supersession: the post-terminal send routes to the follow-up
  // session (zero A2A growth). The once-ness of the reset is observable
  // through the follow-up path: a SECOND terminal event cannot re-fire the
  // reset body (sessionResetRef guard), so the pane's follow-up session
  // receives exactly one initialize sequence.
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 600)); }); // send throttle
  submit("Follow-up after terminal");
  await waitFor(() => expect(followupRequests.filter((r) => r.body.method === "tools/call")).toHaveLength(1));
  expect(vi.mocked(buildStreamRequest).mock.calls.length).toBe(a2aAfterReset);

  // r5008586449: the second onTerminal alone does not re-run the reset
  // effect's deps — a REAL status update (new metadata) must precede the
  // guard check so the once-ness is exercised, not vacuously passed.
  const beforeSecond = randomUUID.mock.calls.length;
  act(() => status!.onPhaseChange!("Completed", { target: "fixture-target", note: "second-update" }));
  act(() => status!.onTerminal!("Completed"));
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 600)); });
  // The one-shot guard: the status updates fire NO additional rotation
  // (relative to the re-captured baseline).
  expect(randomUUID.mock.calls.length).toBe(beforeSecond);
  submit("Second follow-up");
  await waitFor(() => expect(followupRequests.filter((r) => r.body.method === "tools/call")).toHaveLength(2));
  // Exactly ONE initialize for the pane's follow-up session across both
  // sends — the reset body fired once, so the session was never re-armed.
  expect(followupRequests.filter((r) => r.body.method === "initialize")).toHaveLength(1);
  expect(vi.mocked(buildStreamRequest).mock.calls.length).toBe(a2aAfterReset);
  randomUUID.mockRestore();
});

// CodeRabbit round-3 follow-up: a restored id AT Number.MAX_SAFE_INTEGER is
// itself "safe", but ++ saturates immediately after it — new ids must switch
// to a collision-free namespace instead of colliding.
// IT-CONSOLE-167-013: a MAX_SAFE_INTEGER restored id does not cause duplicate new ids
it("IT-CONSOLE-167-013: a MAX_SAFE_INTEGER restored id does not cause duplicate new ids", async () => {
  let stream: Parameters<typeof streamA2A>[1] | undefined;
  vi.mocked(streamA2A).mockImplementation((_req, options) => { stream = options; return new Promise(() => {}); });
  const keys = await seedSnapshot(SCOPE_A, {
    messages: [{ id: `msg-${Number.MAX_SAFE_INTEGER}`, role: "user", text: "boundary", timestamp: 1 }],
  });
  render(<ScopedOwner scope={SCOPE_A}><Chat.ChatPresenter /></ScopedOwner>);
  await waitFor(() => expect(screen.getByText("boundary")).toBeInTheDocument());
  submit("Message after the boundary");
  await waitFor(() => expect(streamA2A).toHaveBeenCalledOnce());
  // Settle the stream so the snapshot persists, then assert DISTINCT ids in
  // the persisted messages (CodeRabbit round 4: the text-count assertion
  // could pass with duplicate ids).
  act(() => stream!.onComplete());
  await waitFor(() => {
    const persisted = JSON.parse(String(localStorage.getItem(keys.snapshot))) as { messages: { id: string }[] };
    expect(persisted.messages).toHaveLength(3);
    const ids = new Set(persisted.messages.map((m) => m.id));
    expect(ids.size).toBe(3);
    expect(ids.has(`msg-${Number.MAX_SAFE_INTEGER}`)).toBe(true);
  });
});

// CodeRabbit round-3 follow-up (UZnn): the one-shot terminal reset must not
// fire for the NEWLY selected RR using the PREVIOUS RR's stale terminal
// state during the transition commit.
// IT-CONSOLE-167-014 — RE-PINNED (#397 owner decision 2026-12-21): the
// original scenario (a second investigation from the SAME pane after the
// first went terminal) is now reachable only through the New conversation
// button — the terminal composer drives kubernaut_followup_query and never
// sends A2A (ADR-014 rule 11). The re-pin holds the invariant against that
// live path: New conversation rotates to a fresh context (no silent
// reattach, the ADR-008 #43/#44 lesson), RR B's terminal arms follow-up
// mode bound to B's own rr_id, and A's stale terminal state never bleeds
// into B's session class. The original composer-path fixture is retired
// with the legacy chat window (plan §12.6).
it("IT-CONSOLE-167-014 (re-pinned): same-pane RR succession via New conversation — fresh context, B's terminal arms B's follow-up, no cross-RR bleed", async () => {
  await seedSnapshot(SCOPE_A);
  let stream: Parameters<typeof streamA2A>[1] | undefined;
  vi.mocked(streamA2A).mockImplementation((_req, options) => { stream = options; return new Promise(() => {}); });
  let status: Parameters<typeof subscribeRRStatus>[1] | undefined;
  vi.mocked(subscribeRRStatus).mockImplementation((_rr, options) => { status = options; return new Promise(() => {}); });
  // Grounded round-7 (F4): the shared followupFetchStub (scope B session).
  const followupStub = followupFetchStub({ sessionId: "sess-fu-b", answer: { rr_id: "fixture/rr-2", answer: "as of B terminal" } });
  vi.stubGlobal("fetch", followupStub.fetchMock);
  const followupRequests = followupStub.requests;
  render(<ScopedOwner scope={SCOPE_A}><Chat.ChatPresenter /></ScopedOwner>);
  await waitFor(() => expect(screen.getByText("Investigation summary")).toBeInTheDocument());

  // Live-observe RR A and drive it terminal (A's one-shot reset fires).
  submit("First investigation");
  await waitFor(() => expect(streamA2A).toHaveBeenCalledOnce());
  act(() => stream!.onEvent({ kind: "status-update", taskId: "t", contextId: CONVERSATION,
    status: { state: "working", message: { role: "agent", parts: [] } }, metadata: { rr_id: "fixture/rr-1", phase: "Investigating" } }));
  await waitFor(() => expect(subscribeRRStatus).toHaveBeenCalledWith("fixture/rr-1", expect.anything()));
  act(() => status!.onTerminal!("Completed"));
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 600)); });

  // New conversation: the pane rotates to a FRESH context (no silent
  // reattach to A's session — the clearConversation seam is mandatory).
  fireEvent.click(screen.getByRole("button", { name: "New conversation" }));
  fireEvent.click(screen.getByRole("button", { name: "Clear history" }));
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 600)); }); // send throttle

  submit("Second investigation for RR B");
  await waitFor(() => expect(vi.mocked(buildStreamRequest).mock.calls.length).toBe(2));
  const contextAfterClear = vi.mocked(buildStreamRequest).mock.calls[1][1];
  expect(contextAfterClear).toBeTruthy();
  expect(contextAfterClear).not.toBe(CONVERSATION);
  // A's stale terminal state must not bleed: the A2A request carries no
  // deferred-context prefix from A's terminal reset.
  expect(vi.mocked(buildStreamRequest).mock.calls[1][0]).not.toContain("fixture/rr-1");

  // RR B goes live and terminal: B's terminal arms follow-up mode bound to
  // B's own rr_id (the initialize _meta carries rr-2, never rr-1), and no
  // follow-up session was ever created for A on this pane.
  act(() => stream!.onEvent({ kind: "status-update", taskId: "t2", contextId: CONVERSATION,
    status: { state: "working", message: { role: "agent", parts: [] } }, metadata: { rr_id: "fixture/rr-2", phase: "Investigating" } }));
  await waitFor(() => expect(subscribeRRStatus).toHaveBeenCalledWith("fixture/rr-2", expect.anything()));
  act(() => status!.onTerminal!("Completed"));
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 600)); });
  submit("Follow-up after B terminal");
  await waitFor(() => expect(followupRequests.filter((r) => r.body.method === "tools/call")).toHaveLength(1));
  const init = followupRequests.find((r) => r.body.method === "initialize");
  expect((init?.body as { params?: { _meta?: { kubernaut_followup_context?: { rr_id?: string } } } } | undefined)?.params?._meta?.kubernaut_followup_context?.rr_id).toBe("fixture/rr-2");
});
