/**
 * #358 Rev 1 — investigation chat-surface HOST cells (fresh implementation,
 * #370 2026-12-18).
 *
 * CARRIED regression cells from the extraction source
 * (feat-358-multi-pane-chat@9783392, InvestigationDock.test.tsx), adapted
 * to the panel+popover architecture where the behavior is unchanged. The
 * DOCK- ids are kept for receipt lineage: these cells are the 18-round
 * review memory of the extraction, and a fresh implementation that passes
 * them is equivalent to a carried one (issue #370 acceptance gate).
 *
 * Presenter doubles: this file drives the host through the #377 presenter
 * SEAM (test doubles implementing the verified PaneChatOwnerHost contract)
 * so it runs today, before #377 merges. The owner-behavior cells that need
 * the real presenter (DOCK-012 N-pagehide abandonment, DOCK-023 pane-local
 * error boundary) live in InvestigationChatHost.presenter-wiring.test.tsx
 * and activate at the post-#377 rebase.
 *
 * Control objectives pinned per cell: FedRAMP AU-2/AU-3 (the transcript
 * drawer is the local audit record; discard/abandonment evidence stays
 * distinct), AC-12 (session termination semantics), OWASP ASVS V5.1
 * (exactly one owner vouches for a saved drawer; retained/tampered content
 * is labeled last-observed, never live), WCAG 2.1.1/4.1.3 (focus targets
 * and announcements for every surface transition).
 */
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import React, { useEffect, useReducer } from "react";
import {
  ChatSurfacePanelSeat,
  InvestigationChatHostProvider,
  useInvestigationChatHost,
} from "./InvestigationChatHost";
import type { ChatOwnerHistory, ChatSurfacePresenterComponents, PaneOwnerHandle } from "./chat-surface-presenter-seam";
import { deriveChatHistoryKeys, type ChatHistoryKeys, type ChatHistoryScope } from "../lib/chat-history-store";
import { notifyAuthLifecycleChanged } from "../lib/auth-notifications";
import type { PaneSnippet } from "../lib/investigation-pane-registry";

// ---------------------------------------------------------------------------
// Gated restore (parity with the extraction's deterministic DOCK-013/028
// construction): a session prompted while the restore is held provably
// registers BEFORE the restore commits.
// ---------------------------------------------------------------------------
const restoreGate: { hold?: Promise<void>; release?: () => void } = {};
// CodeRabbit #382 follow-up: gates deriveChatHistoryKeys so an IN-FLIGHT
// openSession can provably straddle a sign-out before its post-derivation
// fence recheck. Ungated when disarmed.
const openGate: { hold?: Promise<void>; release?: () => void } = {};
const storeCloseSpy = { count: 0 };
vi.mock("../lib/chat-history-store", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../lib/chat-history-store")>();
  return {
    ...actual,
    deriveChatHistoryScopeKeys: (scope: Parameters<typeof actual.deriveChatHistoryScopeKeys>[0]) =>
      restoreGate.hold
        ? restoreGate.hold.then(() => actual.deriveChatHistoryScopeKeys(scope))
        : actual.deriveChatHistoryScopeKeys(scope),
    deriveChatHistoryKeys: (...args: Parameters<typeof actual.deriveChatHistoryKeys>) =>
      openGate.hold
        ? openGate.hold.then(() => actual.deriveChatHistoryKeys(...args))
        : actual.deriveChatHistoryKeys(...args),
    // F3 (round 2): the unused restored store's close() is observable —
    // the skip path must actually close it, not merely intend to.
    createChatHistoryStore: (options: Parameters<typeof actual.createChatHistoryStore>[0]) => {
      const store = actual.createChatHistoryStore(options);
      const originalClose = store.close.bind(store);
      store.close = () => { storeCloseSpy.count += 1; originalClose(); };
      return store;
    },
  };
});

const CONVERSATION = "44444444-4444-4444-8444-444444444444";
const SCOPE: ChatHistoryScope = { source: "https://af-surface.example", principal: "issuer\u0000jane", session: "sess-surface" };

// ---------------------------------------------------------------------------
// Faithful presenter doubles (the #377 seam, verified against
// feat-358-d-presenter@36757bc): the owner host reports the handle on every
// state change and stays mounted regardless of `active`.
// ---------------------------------------------------------------------------
const fakeState = {
  handles: {} as Record<string, Partial<PaneOwnerHandle>>,
  histories: {} as Record<string, ChatOwnerHistory>,
  presenterMounts: {} as Record<string, number>,
  listeners: new Set<() => void>(),
};

function bump(paneId: string, partial: Partial<PaneOwnerHandle>) {
  fakeState.handles[paneId] = { ...fakeState.handles[paneId], ...partial };
  for (const listener of fakeState.listeners) listener();
}

function resetFakeState() {
  fakeState.handles = {};
  fakeState.histories = {};
  fakeState.presenterMounts = {};
  fakeState.listeners.clear();
}

const FakeOwnerHost: ChatSurfacePresenterComponents["OwnerHost"] = ({ paneId, history, active, onHandle, children }) => {
  const [, force] = useReducer((n: number) => n + 1, 0);
  useEffect(() => {
    fakeState.histories[paneId] = history as ChatOwnerHistory;
    // Mirror the real #377 owner host: a restored transcript reports its
    // restored identity/content as CACHED (D10) — presentation-only, never
    // a live observation.
    if (fakeState.handles[paneId] === undefined && history?.restored) {
      const restoredMessages = history.restored.messages;
      const lastWithRr = [...restoredMessages].reverse().find((m) => m.rrId !== undefined);
      const lastAgent = [...restoredMessages].reverse().find((m) => m.role === "agent");
      fakeState.handles[paneId] = {
        restored: true,
        rrId: lastWithRr?.rrId,
        phase: history.restored.phase,
        lastAgentText: lastAgent?.text,
        streaming: false,
      };
    }
    const listener = () => force();
    fakeState.listeners.add(listener);
    return () => { fakeState.listeners.delete(listener); };
  }, [paneId, history]);
  const handleSnapshot = fakeState.handles[paneId];
  useEffect(() => {
    onHandle(paneId, {
      phase: handleSnapshot?.phase,
      rrId: handleSnapshot?.rrId,
      streaming: handleSnapshot?.streaming ?? false,
      lastAgentText: handleSnapshot?.lastAgentText,
      restored: handleSnapshot?.restored ?? false,
      hasUserContent: (fakeState.handles[paneId] as { hasUserContent?: boolean } | undefined)?.hasUserContent ?? false,
      abandon: () => { bump(paneId, { abandonCalls: ((fakeState.handles[paneId] as { abandonCalls?: number } | undefined)?.abandonCalls ?? 0) + 1 } as Partial<PaneOwnerHandle>); },
      // the handle's sign-out seam — the banner chip consumes it via
      // the host's PRESENTED-session projection. A bump-provided signOut
      // passes through so the latest-closure discipline is probeable (the
      // default counter closure re-creates per report, exactly like the
      // real owner's handleSignOut).
      signOut: (fakeState.handles[paneId] as { signOut?: PaneOwnerHandle["signOut"] } | undefined)?.signOut
        ?? (() => { bump(paneId, { signOutCalls: ((fakeState.handles[paneId] as { signOutCalls?: number } | undefined)?.signOutCalls ?? 0) + 1 } as Partial<PaneOwnerHandle>); }),
    });
  }, [paneId, onHandle, active, handleSnapshot]);
  return (
    <div data-fake-owner={paneId} data-active={active ? "true" : undefined}>
      {children}
    </div>
  );
};

const FakePresenter: ChatSurfacePresenterComponents["Presenter"] = () => {
  useEffect(() => {
    const pane = document.querySelector<HTMLElement>("[data-fake-owner][data-active='true']")?.getAttribute("data-fake-owner") ?? "unknown";
    fakeState.presenterMounts[pane] = (fakeState.presenterMounts[pane] ?? 0) + 1;
  }, []);
  return (
    <textarea aria-label="Type your message" data-composer="true" defaultValue="" />
  );
};

const presenter: ChatSurfacePresenterComponents = { OwnerHost: FakeOwnerHost, Presenter: FakePresenter };

// ---------------------------------------------------------------------------
// Test harness
// ---------------------------------------------------------------------------
interface ProbeApi {
  openSession: (prompt: string) => Promise<boolean>;
  closeSession: (paneId: string) => void;
  popOut: (paneId: string) => void;
  liveCount: number;
  sessions: PaneSnippet[];
  openPanel: (paneId: string) => void;
  /** the PRESENTED session's sign-out handle (null when nothing presents or the surface is fenced). */
  signOut: ((event: React.MouseEvent<HTMLAnchorElement>) => void) | null;
}

const probeRef: { api: ProbeApi | null } = { api: null };

function Probe() {
  const host = useInvestigationChatHost();
  // Assign after commit (never during render) — the probe hands the host
  // seam to the test without mutating render-scoped state.
  useEffect(() => {
    probeRef.api = host
      ? {
          openSession: host.openSession,
          closeSession: host.closeSession,
          popOut: host.popOut,
          liveCount: host.liveCount,
          sessions: host.sessions,
          openPanel: host.openPanel,
          signOut: host.signOut,
        }
      : null;
  });
  return <div data-testid="probe">{host ? `live:${host.liveCount}` : "no-host"}</div>;
}

function hostTree(props?: {
  scope?: ChatHistoryScope;
  maxSessions?: number;
  mountedRouteSessionId?: string | null;
  withSeat?: boolean;
  pendingWorkspaceOpen?: { rrId: string; token: number; status: "requested" | "armed"; armedAt?: number; ownerScope: { source: string; principal: string; session: string } | null } | null;
  onConsumeWorkspaceOpen?: (token: number) => void;
  onResetWorkspaceOpen?: (rrId: string) => void;
}) {
  return (
    <InvestigationChatHostProvider
      scope={props?.scope ?? SCOPE}
      maxSessions={props?.maxSessions ?? null}
      mountedRouteSessionId={props?.mountedRouteSessionId ?? null}
      presenter={presenter}
      pendingWorkspaceOpen={props?.pendingWorkspaceOpen ?? null}
      onConsumeWorkspaceOpen={props?.onConsumeWorkspaceOpen}
      onResetWorkspaceOpen={props?.onResetWorkspaceOpen}
    >
      <main>console screen beneath the surface</main>
      {props?.withSeat ? <ChatSurfacePanelSeat /> : null}
      <Probe />
    </InvestigationChatHostProvider>
  );
}

function renderHost(props?: {
  scope?: ChatHistoryScope;
  maxSessions?: number;
  mountedRouteSessionId?: string | null;
  withSeat?: boolean;
  pendingWorkspaceOpen?: { rrId: string; token: number; status: "requested" | "armed"; armedAt?: number; ownerScope: { source: string; principal: string; session: string } | null } | null;
  onConsumeWorkspaceOpen?: (token: number) => void;
  onResetWorkspaceOpen?: (rrId: string) => void;
}) {
  return render(
    <InvestigationChatHostProvider
      scope={props?.scope ?? SCOPE}
      maxSessions={props?.maxSessions ?? null}
      mountedRouteSessionId={props?.mountedRouteSessionId ?? null}
      presenter={presenter}
      pendingWorkspaceOpen={props?.pendingWorkspaceOpen ?? null}
      onConsumeWorkspaceOpen={props?.onConsumeWorkspaceOpen}
      onResetWorkspaceOpen={props?.onResetWorkspaceOpen}
    >
      <main>console screen beneath the surface</main>
      {props?.withSeat ? <ChatSurfacePanelSeat /> : null}
      <Probe />
    </InvestigationChatHostProvider>,
  );
}

async function openSession(prompt: string) {
  // The success path commits through React; the boolean resolves after the
  // commit flush and is only relied upon for the SYNCHRONOUS refusal path
  // (cap precheck). Success cells wait for the committed session instead.
  let opened = false;
  await act(async () => {
    opened = await probeRef.api!.openSession(prompt);
  });
  await waitFor(() => expect(probeRef.api?.sessions.length).toBeGreaterThan(0));
  return opened;
}

function sessionIdOf(index: number): string {
  const id = probeRef.api?.sessions[index]?.paneId;
  if (!id) throw new Error(`no session at index ${index}`);
  return id;
}

async function seedDrawer(scope: ChatHistoryScope = SCOPE, rrId = "fixture/rr-surface-1", savedAgo = 1000): Promise<ChatHistoryKeys> {
  const derived = await deriveChatHistoryKeys(scope, CONVERSATION);
  if (!derived) throw new Error("key derivation unavailable in test environment");
  localStorage.setItem(derived.snapshot, JSON.stringify({
    version: 1,
    conversationId: CONVERSATION,
    savedAt: Date.now() - savedAgo,
    messages: [
      { id: "m1", role: "user", text: "Investigate the crashloop", timestamp: 1 },
      { id: "m2", role: "agent", text: "Investigation summary", timestamp: 2, rrId, phase: "decision" },
    ],
    draft: "",
    phase: null,
    interruptedAtSave: false,
  }));
  return derived;
}

beforeEach(() => {
  localStorage.clear();
  storeCloseSpy.count = 0;
  resetFakeState();
  probeRef.api = null;
  Element.prototype.scrollTo = vi.fn();
  Element.prototype.scrollIntoView = vi.fn();
});

afterEach(() => {
  restoreGate.hold = undefined;
  restoreGate.release = undefined;
  openGate.hold = undefined;
  openGate.release = undefined;
});

// ---------------------------------------------------------------------------
// Carried: restore and empty state
// ---------------------------------------------------------------------------

// ADR-014 §2: the most recently saved drawer restores; D10: restored content
// is CACHED, and a restored rrId is presentation-only (no status
// observation). ASVS V5.1: retained content is labeled by who vouches.
it("IT-CONSOLE-DOCK-001: a saved drawer restores as a background session with cached provenance", async () => {
  await seedDrawer();
  renderHost();
  await waitFor(() => expect(probeRef.api?.sessions.length).toBe(1));
  expect(probeRef.api!.sessions[0].provenance).toBe("cached");
  // Restored identity, presentation-only (D10) — reported once the owner
  // host mounts and reports its handle.
  await waitFor(() => expect(probeRef.api!.sessions[0].rrId).toBe("fixture/rr-surface-1"));
  // The console beneath is still rendered — no reflow.
  expect(screen.getByText("console screen beneath the surface")).toBeInTheDocument();
  // The restored handle reports restored=true with NO live observation —
  // the presenter enforces read-only restoration at the wiring lane.
  expect(fakeState.handles[sessionIdOf(0)]?.restored).toBe(true);
});

// ADR-014 §2: no drawer → no session.
it("IT-CONSOLE-DOCK-002: with no saved drawer no session opens and the host reports prepared", async () => {
  renderHost();
  await waitFor(() => expect(document.querySelector(".kn-surface-owners")?.getAttribute("data-prepared")).toBe("true"));
  expect(probeRef.api?.sessions.length).toBe(0);
  expect(probeRef.api?.liveCount).toBe(0);
});

// ---------------------------------------------------------------------------
// Carried: close / discard protocol
// ---------------------------------------------------------------------------

// ADR-014 §3: close is NOT Stop/Cancel — the drawer is discarded AND fenced
// so the conversation cannot resurrect. AU-2/AU-3: the transcript drawer is
// an audit record; its removal is the local evidence of the discard.
it("IT-CONSOLE-DOCK-005: closing a session discards its drawer and fences it against reload", async () => {
  const drawerKey = (await seedDrawer()).snapshot;
  renderHost();
  await waitFor(() => expect(probeRef.api?.sessions.length).toBe(1));
  expect(localStorage.getItem(drawerKey)).not.toBeNull();

  act(() => probeRef.api!.closeSession(sessionIdOf(0)));
  await waitFor(() => expect(probeRef.api?.sessions.length).toBe(0));
  expect(localStorage.getItem(drawerKey)).toBeNull();
  // The abandonment gate was invoked exactly once (the handle's armed
  // path) — a missing invocation must FAIL, never pass vacuously.
  await waitFor(() => expect((fakeState.handles["pane-1"] as { abandonCalls?: number } | undefined)?.abandonCalls).toBe(1));
  // A fresh mount restores nothing.
  const first = renderHost();
  first.unmount();
  renderHost();
  await waitFor(() => expect(document.querySelector(".kn-surface-owners")?.getAttribute("data-prepared")).toBe("true"));
  await act(async () => { await Promise.resolve(); });
  expect(probeRef.api?.sessions.length).toBe(0);
});

// Round 15 A2: a fresh PEER claim keeps the drawer and the close explains
// why (the store's tri-state `skipped-peer`). ASVS V5.1.
it("IT-CONSOLE-DOCK-022: closing a session another tab owns keeps the drawer and explains why", async () => {
  const drawerKey = (await seedDrawer()).snapshot;
  renderHost();
  await waitFor(() => expect(probeRef.api?.sessions.length).toBe(1));
  // A fresh peer claim from a different browsing tab (per-claim key).
  localStorage.setItem(`kubernaut-console-history-owners-v1:${drawerKey}:peer-tab-id`, String(Date.now()));

  act(() => probeRef.api!.closeSession(sessionIdOf(0)));
  await waitFor(() => expect(probeRef.api?.sessions.length).toBe(0));
  expect(localStorage.getItem(drawerKey)).not.toBeNull();
  expect(screen.getByText(/kept in browser storage because another tab/i)).toBeInTheDocument();
});

// ---------------------------------------------------------------------------
// Carried: storage honesty
// ---------------------------------------------------------------------------

// CodeRabbit #360 finding 3: a storage ACCESS exception must never strand
// the host unprepared — fail closed for the data, open for the operator.
it("IT-CONSOLE-DOCK-017: a storage access denial leaves the host prepared and sessions openable page-memory", async () => {
  await seedDrawer();
  const original = window.localStorage;
  const throwing = new Proxy(original, {
    get(target, prop) {
      if (prop === "length" || prop === "key" || prop === "getItem" || prop === "setItem" || prop === "removeItem") {
        throw new DOMException("denied", "SecurityError");
      }
      return Reflect.get(target, prop);
    },
  });
  vi.stubGlobal("localStorage", throwing);
  try {
    renderHost();
    await waitFor(() => expect(document.querySelector(".kn-surface-owners")?.getAttribute("data-prepared")).toBe("true"));
    expect(probeRef.api?.sessions.length).toBe(0); // fail closed for the data
    await openSession("denied storage session"); // fail open for the operator
    expect(probeRef.api?.sessions.length).toBe(1);
    await waitFor(() => expect(screen.getByText(/browser storage is unavailable/i)).toBeInTheDocument());
  } finally {
    vi.unstubAllGlobals();
  }
});

it("IT-CONSOLE-DOCK-009: a storage-denied scope degrades honestly — no restore, sessions still open page-memory", async () => {
  vi.stubGlobal("crypto", {
    ...globalThis.crypto,
    subtle: undefined,
    randomUUID: globalThis.crypto.randomUUID.bind(globalThis.crypto),
  });
  try {
    renderHost();
    await waitFor(() => expect(document.querySelector(".kn-surface-owners")?.getAttribute("data-prepared")).toBe("true"));
    expect(probeRef.api?.sessions.length).toBe(0);
    await openSession("Investigate without storage");
    expect(localStorage.length).toBe(0);
  } finally {
    vi.unstubAllGlobals();
  }
});

// ---------------------------------------------------------------------------
// Carried: atomic opens and dedup
// ---------------------------------------------------------------------------

// ADR-014 §1 (review finding 3): interleaved opens stay atomic — no
// orphaned descriptors; both sessions close without throwing.
it("IT-CONSOLE-DOCK-011: two rapid opens both register atomically; both close without throwing", async () => {
  renderHost();
  await waitFor(() => expect(document.querySelector(".kn-surface-owners")?.getAttribute("data-prepared")).toBe("true"));
  await act(async () => {
    const first = probeRef.api!.openSession("first investigation");
    const second = probeRef.api!.openSession("second investigation");
    await Promise.all([first, second]);
  });
  await waitFor(() => expect(probeRef.api?.sessions.length).toBe(2));
  act(() => probeRef.api!.closeSession(sessionIdOf(0)));
  await waitFor(() => expect(probeRef.api?.sessions.length).toBe(1));
  act(() => probeRef.api!.closeSession(sessionIdOf(0)));
  await waitFor(() => expect(probeRef.api?.sessions.length).toBe(0));
});

// Review round-2 finding 1 + round 5 (r4938944050): a session opened inside
// the gated restore window survives the restore — its own newer drawer wins
// newest-wins discovery, the duplicate key is SKIPPED, and the unused
// restored store is closed (one owner per drawer).
it("IT-CONSOLE-DOCK-013: a session's own drawer is never double-owned — the restore skips the duplicate", async () => {
  const seededKey = (await seedDrawer()).snapshot;
  const drawerPrefixOf = (key: string) => key.slice(0, key.lastIndexOf(":") + 1);
  const drawerKeys = () => Array.from({ length: localStorage.length }, (_, i) => localStorage.key(i))
    .filter((k): k is string => k !== null && k.startsWith(drawerPrefixOf(seededKey)));

  restoreGate.hold = new Promise<void>((resolve) => { restoreGate.release = resolve; });
  renderHost();
  await openSession("racing session");
  expect(probeRef.api?.sessions.length).toBe(1);
  // The prompted session's OWN store saves its drawer (newest under the
  // segment) — the owner persists through this store; the double only
  // reports handles, so the save is driven explicitly here.
  const history = fakeState.histories[sessionIdOf(0)];
  act(() => {
    history!.store!.save({
      conversationId: history!.conversationId!,
      messages: [{ id: "m1", role: "user", text: "racing session", timestamp: 1 } as never],
      draft: "racing session",
      phase: undefined,
    });
  });
  await waitFor(() => expect(drawerKeys().length).toBeGreaterThanOrEqual(2));

  act(() => restoreGate.release!());
  await waitFor(() => expect(document.querySelector(".kn-surface-owners")?.getAttribute("data-prepared")).toBe("true"));
  // Still ONE session and ONE owner: the duplicate-key skip fired.
  expect(probeRef.api?.sessions.length).toBe(1);
  expect(drawerKeys().length).toBeGreaterThanOrEqual(2);
  // F3 (round 2): the unused restored store was actually CLOSED.
  await waitFor(() => expect(storeCloseSpy.count).toBeGreaterThanOrEqual(1));
  // The seeded drawer was never mounted as a second session.
  expect(probeRef.api!.sessions[0].title).toBe("racing session");
});

// Round 5 control: a DISTINCT drawer still APPENDS.
it("IT-CONSOLE-DOCK-021: a restore of a DISTINCT drawer still appends a second session", async () => {
  await seedDrawer();
  restoreGate.hold = new Promise<void>((resolve) => { restoreGate.release = resolve; });
  renderHost();
  // Empty prompt: the prompted session persists nothing, so the seeded
  // drawer remains the only saved one and the restore appends it.
  await openSession("");
  expect(probeRef.api?.sessions.length).toBe(1);
  act(() => restoreGate.release!());
  await waitFor(() => expect(probeRef.api?.sessions.length).toBe(2));
  // Distinct identities: the restored session carries the seeded rr id
  // once its owner host reports the restored handle (presentation-only).
  await waitFor(() => expect(probeRef.api!.sessions.some((s) => s.rrId === "fixture/rr-surface-1")).toBe(true));
});

// R18-5 (CodeRabbit #360 round 18, 4956070411) — the crown jewel: the
// duplicate check must match against the session's CURRENT key AND every
// key RETAINED by its store (listDiscardTargetKeys), not only the first
// retained key. A rotated session that saved drawer B' but retained
// predecessor A' must not yield a second owner for B'.
// Contruction: open a session inside the gated restore window; retarget it
// to B' with keepPredecessor (A' retained) and save B' as the newest
// drawer; discovery selects B'; the old single-target peek would return A'
// and MISS B', mounting a second owner that overwrites the saved
// transcript. ASVS V5.1 + AU-2/AU-3.
it("IT-CONSOLE-DOCK-028: a rotated session's retained predecessor never yields a second owner for its current drawer", async () => {
  const seededKey = (await seedDrawer()).snapshot;
  const drawerPrefixOf = (key: string) => key.slice(0, key.lastIndexOf(":") + 1);
  const drawerKeys = () => Array.from({ length: localStorage.length }, (_, i) => localStorage.key(i))
    .filter((k): k is string => k !== null && k.startsWith(drawerPrefixOf(seededKey)));

  restoreGate.hold = new Promise<void>((resolve) => { restoreGate.release = resolve; });
  try {
    renderHost();
    await openSession("rotating session");
    expect(probeRef.api?.sessions.length).toBe(1);
    const paneId = sessionIdOf(0);
    const history = fakeState.histories[paneId];
    expect(history?.store).toBeDefined();
    // The prompted session's OWN store saves its draft drawer A' (newest
    // so far) — the owner persists through this store.
    act(() => {
      history!.store!.save({
        conversationId: history!.conversationId!,
        messages: [{ id: "m1", role: "user", text: "rotating session", timestamp: 1 } as never],
        draft: "rotating session",
        phase: undefined,
      });
    });
    await waitFor(() => expect(drawerKeys().length).toBeGreaterThanOrEqual(2));
    const predecessorKey = drawerKeys().find((k) => k !== seededKey)!;

    // Drive the store directly (the owner layer's rotation, deterministically):
    // retarget to B' with keepPredecessor → A' is RETAINED (the deferred
    // cleanup path the rotating owner would take), then save B'.
    const rotatedConversation = "55555555-5555-4555-8555-555555555555";
    const successorKeys = await deriveChatHistoryKeys(SCOPE, rotatedConversation);
    if (!successorKeys) throw new Error("key derivation unavailable");
    act(() => {
      // R16-13: the automatic rotation defers the deletion; the deferred
      // removeCapturedSnapshot hits a FRESH PEER CLAIM on A' and RETAINS it.
      localStorage.setItem(`kubernaut-console-history-owners-v1:${predecessorKey}:peer-tab-id`, String(Date.now()));
      history!.store!.retargetKeys(successorKeys, rotatedConversation, { keepPredecessor: true });
      history!.store!.save({
        conversationId: rotatedConversation,
        messages: [{ id: "m9", role: "agent", text: "Investigating rr-surface-rot", timestamp: 9, rrId: "rr-surface-rot", phase: "investigating" } as never],
        draft: "",
        phase: undefined,
      });
    });
    act(() => {
      // The deferred cleanup runs after the successor save; the peer claim
      // makes it a lease skip → the key is retained for the next discard.
      history!.store!.removeCapturedSnapshot(predecessorKey);
    });
    const successorKey = successorKeys.snapshot;
    expect(localStorage.getItem(successorKey)).not.toBeNull();
    const successorRaw = localStorage.getItem(successorKey);

    // The store's own seams expose the rotated shape: the list view returns
    // A' AND B'; the single-target peek returns A' only (would MISS B').
    const targets = history!.store!.listDiscardTargetKeys();
    expect(targets).toContain(predecessorKey);
    expect(targets).toContain(successorKey);
    expect(history!.store!.peekDiscardTargetKey()).toBe(predecessorKey);

    // Release the restore: discovery selects B' (newest savedAt). The dedup
    // matches it against the retained/current set → SKIP, close the unused
    // restored store.
    act(() => restoreGate.release!());
    await waitFor(() => expect(document.querySelector(".kn-surface-owners")?.getAttribute("data-prepared")).toBe("true"), { timeout: 8000 });
    await act(async () => { await Promise.resolve(); });
    expect(probeRef.api?.sessions.length).toBe(1);
    // The successor drawer was never re-saved by a second owner.
    expect(localStorage.getItem(successorKey)).toBe(successorRaw);
    // F3 (round 2): the unused restored store was actually CLOSED on the
    // skip path (the scheduled flush, not a registry-identity accident).
    await waitFor(() => expect(storeCloseSpy.count).toBeGreaterThanOrEqual(1));
    // The retained predecessor stayed at rest; the seeded drawer untouched.
    expect(localStorage.getItem(predecessorKey)).not.toBeNull();
    expect(localStorage.getItem(seededKey)).not.toBeNull();
  } finally {
    restoreGate.hold = undefined;
    restoreGate.release = undefined;
  }
}, 20_000);

// ---------------------------------------------------------------------------
// Carried: provenance and heartbeat
// ---------------------------------------------------------------------------

// Round 3 (r4937342935): a live session that stops being presented keeps
// its retained content labeled CACHED (D10) until a NEW live observation.
it("IT-CONSOLE-DOCK-018: a backgrounded live session is cached until its text advances", async () => {
  const view = await openSessionOnFreshHost("first session");
  await openSession("second session");
  await waitFor(() => expect(probeRef.api?.sessions.length).toBe(2));
  const [first, second] = [sessionIdOf(0), sessionIdOf(1)];
  act(() => {
    bump(first, { rrId: "rr-surface-18", lastAgentText: "First observation", streaming: true, phase: "investigating" });
  });

  // Session A presented at its route: live provenance.
  view.rerender(hostTree({ mountedRouteSessionId: first }));
  await waitFor(() => expect(probeRef.api!.sessions.find((s) => s.paneId === first)?.provenance).toBe("live"));

  // Route moves to session B: A is backgrounded — its retained content is
  // CACHED (D10) from now on, even though it is still streaming.
  view.rerender(hostTree({ mountedRouteSessionId: second }));
  await waitFor(() => expect(probeRef.api!.sessions.find((s) => s.paneId === first)?.provenance).toBe("cached"));

  // Re-presenting A alone keeps it cached (no new observation).
  view.rerender(hostTree({ mountedRouteSessionId: first }));
  await waitFor(() => expect(probeRef.api!.sessions.find((s) => s.paneId === first)?.provenance).toBe("cached"));

  // New live content arrives → back to live provenance.
  act(() => bump(first, { lastAgentText: "Second observation" }));
  await waitFor(() => expect(probeRef.api!.sessions.find((s) => s.paneId === first)?.provenance).toBe("live"));
});

async function openSessionOnFreshHost(prompt = "provenance session") {
  const view = renderHost();
  await waitFor(() => expect(document.querySelector(".kn-surface-owners")?.getAttribute("data-prepared")).toBe("true"));
  await openSession(prompt);
  expect(probeRef.api?.sessions.length).toBe(1);
  return view;
}

// Round 15 A2: the 45s heartbeat refreshes open drawers' claims and stops
// when no sessions remain. ASVS V5.1 (an idle-open session still reads as
// a live owner to another tab's destructive close).
it("IT-CONSOLE-DOCK-026: the heartbeat refreshes open drawers' claims and stops when no sessions remain", async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  try {
    renderHost();
    await openSession("heartbeat session");
    expect(probeRef.api?.sessions.length).toBe(1);
    const ownersKey = "kubernaut-console-history-owners-v1";
    const claimKeyOf = () => {
      for (let i = 0; i < localStorage.length; i += 1) {
        const key = localStorage.key(i);
        if (key && key.startsWith(`${ownersKey}:`)) return key;
      }
      return undefined;
    };
    await waitFor(() => expect(claimKeyOf()).toBeDefined());
    const ageClaim = () => localStorage.setItem(claimKeyOf()!, String(Date.now() - 91_000));
    ageClaim();
    await act(async () => { vi.advanceTimersByTime(46_000); });
    expect(Date.now() - Number(localStorage.getItem(claimKeyOf()!))).toBeLessThan(90_000);

    act(() => probeRef.api!.closeSession(sessionIdOf(0)));
    await waitFor(() => expect(probeRef.api?.sessions.length).toBe(0));
    const planted = `${ownersKey}:gone-drawer:tab-gone`;
    localStorage.setItem(planted, String(Date.now() - 91_000));
    await act(async () => { vi.advanceTimersByTime(46_000); });
    expect(Date.now() - Number(localStorage.getItem(planted))).toBeGreaterThanOrEqual(91_000);
  } finally {
    vi.useRealTimers();
  }
}, 20_000);

// ---------------------------------------------------------------------------
// Rev 1: carried-cell-adjacent rule cells (host wiring)
// ---------------------------------------------------------------------------

// Rule 1 / panel-attach seam: the host portals the presented session's
// presenter into ChatSurfacePanelSeat when the mounted route matches.
it("IT-CONSOLE-POPOVER-001: the panel seat receives the presented presenter when the mounted route matches (panel attach seam)", async () => {
  await seedDrawer();
  const { rerender } = renderHost({ withSeat: true });
  await waitFor(() => expect(probeRef.api?.sessions.length).toBe(1));
  // The restored session has no rrId handle until the owner reports; match
  // by session id (the cutover may pass either).
  const paneId = sessionIdOf(0);
  rerender(
    <InvestigationChatHostProvider scope={SCOPE} mountedRouteSessionId={paneId} presenter={presenter}>
      <main>console screen beneath the surface</main>
      <ChatSurfacePanelSeat />
      <Probe />
    </InvestigationChatHostProvider>,
  );
  await waitFor(() => {
    const seat = document.querySelector(".kn-chat-panel-seat");
    expect(seat?.querySelector('textarea[aria-label="Type your message"]')).not.toBeNull();
  });
});

// Rule 3: navigating away from a live session pops the window; the window
// is announced, never focus-stealing.
it("IT-CONSOLE-POPOVER-005: navigating away from a live session opens the window with a polite announcement", async () => {
  const { rerender } = renderHost();
  await waitFor(() => expect(document.querySelector(".kn-surface-owners")?.getAttribute("data-prepared")).toBe("true"));
  await openSession("live session");
  const paneId = sessionIdOf(0);
  act(() => bump(paneId, { rrId: "rr-live-1", streaming: true, phase: "investigating" }));
  // Mount the route (attached), then navigate away.
  rerender(
    <InvestigationChatHostProvider scope={SCOPE} mountedRouteSessionId={paneId} presenter={presenter}>
      <main>console screen beneath the surface</main>
      <Probe />
    </InvestigationChatHostProvider>,
  );
  await waitFor(() => expect(probeRef.api).not.toBeNull());
  rerender(
    <InvestigationChatHostProvider scope={SCOPE} mountedRouteSessionId={null} presenter={presenter}>
      <main>console screen beneath the surface</main>
      <Probe />
    </InvestigationChatHostProvider>,
  );
  await waitFor(() => expect(screen.getByRole("dialog")).toBeInTheDocument());
  expect(screen.getByRole("status").textContent).toMatch(/moved to the chat window/i);
});

// Rule 4: "Return to case" is sticky; a liveness change may reclaim the
// window once per dismissal cycle (maintainer-confirmed 2026-12-18).
it("IT-CONSOLE-POPOVER-006: Return to case suppresses pop-out until liveness changes, then reclaims once", async () => {
  const view = await openSessionOnFreshHost();
  const paneId = sessionIdOf(0);
  act(() => bump(paneId, { rrId: "rr-sticky", streaming: true, phase: "investigating" }));
  act(() => probeRef.api!.popOut(paneId));
  await waitFor(() => expect(screen.getByRole("dialog")).toBeInTheDocument());
  fireEvent.click(screen.getByRole("button", { name: /return to case/i }));
  await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());

  // Suppressed: a REAL navigate-away (mount the route, then leave) does not
  // re-open the window.
  view.rerender(hostTree({ withSeat: true, mountedRouteSessionId: paneId }));
  await waitFor(() => expect(document.querySelector(".kn-chat-panel-seat")).not.toBeNull());
  view.rerender(hostTree({ withSeat: true, mountedRouteSessionId: null }));
  await act(async () => { await Promise.resolve(); });
  expect(screen.queryByRole("dialog")).not.toBeInTheDocument();

  // A NEW decision request (liveness change) reclaims the window once.
  act(() => bump(paneId, { phase: "decision" }));
  await waitFor(() => expect(screen.getByRole("dialog")).toBeInTheDocument());
  expect(screen.getByText(/needs decision/i)).toBeInTheDocument();
});

// Rule 7: exactly one presenter and one composer exist at any moment —
// panel XOR popover; and the window never hosts the mounted route.
it("IT-CONSOLE-POPOVER-009: panel XOR popover — one presenter at a time, never the mounted route", async () => {
  const view = await openSessionOnFreshHost();
  const paneId = sessionIdOf(0);
  act(() => bump(paneId, { rrId: "rr-xor", streaming: true }));
  // R7 at the host layer: while the route is mounted, a pop-out is refused
  // (never-pop-the-mounted-route) and no window appears.
  view.rerender(hostTree({ withSeat: true, mountedRouteSessionId: paneId }));
  await waitFor(() => expect(document.querySelector(".kn-chat-panel-seat textarea")).not.toBeNull());
  act(() => probeRef.api!.popOut(paneId));
  expect(screen.queryByRole("dialog")).not.toBeInTheDocument();

  // Leave the route: a manual pop-out now presents in the window.
  view.rerender(hostTree({ withSeat: true }));
  await act(async () => { await Promise.resolve(); });
  act(() => probeRef.api!.popOut(paneId));
  await waitFor(() => expect(screen.getByRole("dialog")).toBeInTheDocument());
  expect(document.querySelectorAll('textarea[aria-label="Type your message"]').length).toBe(1);

  // Mounting the session's own route re-attaches it: the window closes and
  // the presenter moves to the seat — still exactly one composer.
  view.rerender(hostTree({ withSeat: true, mountedRouteSessionId: paneId }));
  await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
  await waitFor(() => {
    const seated = document.querySelector(".kn-chat-panel-seat textarea[aria-label='Type your message']");
    expect(seated).not.toBeNull();
  });
  expect(document.querySelectorAll('textarea[aria-label="Type your message"]').length).toBe(1);
});

// Rule 8: re-attach remounts the presenter (accepted; state survives in the
// owner) and focus lands on the panel composer.
it("IT-CONSOLE-POPOVER-010: re-attach remounts the presenter and focuses the panel composer", async () => {
  const view = await openSessionOnFreshHost();
  const paneId = sessionIdOf(0);
  act(() => bump(paneId, { rrId: "rr-focus", streaming: true }));
  act(() => probeRef.api!.popOut(paneId));
  await waitFor(() => expect(screen.getByRole("dialog")).toBeInTheDocument());

  view.rerender(hostTree({ withSeat: true, mountedRouteSessionId: paneId }));
  await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
  await waitFor(() => {
    const seatComposer = document.querySelector(".kn-chat-panel-seat textarea[aria-label='Type your message']");
    expect(seatComposer).not.toBeNull();
  });
  // Rule 8: attach/Open panel → focus the panel composer.
  await waitFor(() => expect(document.activeElement?.getAttribute("aria-label")).toBe("Type your message"));
});

// Rule 10: live-count projections — the nav count counts non-terminal
// sessions; "N more live" excludes the occupant.
it("IT-CONSOLE-POPOVER-012: live counts project through the host seam and the titlebar", async () => {
  await openSessionOnFreshHost();
  await openSession("second live session");
  await waitFor(() => expect(probeRef.api?.sessions.length).toBe(2));
  const [first, second] = [sessionIdOf(0), sessionIdOf(1)];
  act(() => {
    bump(first, { rrId: "rr-a", streaming: true, phase: "investigating" });
    bump(second, { rrId: "rr-b", streaming: true, phase: "investigating" });
  });
  await waitFor(() => expect(probeRef.api?.liveCount).toBe(2));
  act(() => probeRef.api!.popOut(first));
  await waitFor(() => expect(screen.getByRole("dialog")).toBeInTheDocument());
  expect(screen.getByText("1 more live")).toBeInTheDocument();
});

// Rule 13: sign-out / close closes the window together with its session —
// no orphan window.
it("IT-CONSOLE-POPOVER-014: closing the occupying session closes the window with it", async () => {
  await openSessionOnFreshHost();
  const paneId = sessionIdOf(0);
  act(() => bump(paneId, { rrId: "rr-auth", streaming: true }));
  act(() => probeRef.api!.popOut(paneId));
  await waitFor(() => expect(screen.getByRole("dialog")).toBeInTheDocument());
  act(() => probeRef.api!.closeSession(paneId));
  await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
  expect(probeRef.api?.sessions.length).toBe(0);
});

// ADR-014 §6 (adapted entry point): the cap refusal is honest — it names
// the limit, creates no session, and the authoritative refusal recorded by
// the atomic transition still surfaces (two opens racing the empty
// registry). ASVS V5 (fail closed, explain why).
it("IT-CONSOLE-DOCK-004: a cap-blocked open shows the honest refusal and creates no session", async () => {
  renderHost({ maxSessions: 1 });
  await waitFor(() => expect(document.querySelector(".kn-surface-owners")?.getAttribute("data-prepared")).toBe("true"));
  await openSession("first pane");
  expect(probeRef.api?.sessions.length).toBe(1);

  // The precheck refuses synchronously (boolean false is reliable here).
  let refused = true;
  await act(async () => {
    refused = await probeRef.api!.openSession("second pane");
  });
  expect(refused).toBe(false);
  expect(probeRef.api?.sessions.length).toBe(1);
  expect(screen.getByRole("alert").textContent).toMatch(/session limit reached/i);
  expect(screen.getByRole("alert").textContent).toMatch(/close an investigation/i);
  // Dismissing the honest notice clears it.
  fireEvent.click(screen.getByRole("button", { name: /dismiss/i }));
  await waitFor(() => expect(screen.queryByRole("alert")).not.toBeInTheDocument());
});

// Restore landing (maintainer decision 2026-12-18, point 2): the restored
// owner seeds in the background; ONLY a restored pending-decision session
// opens the window (rule 3's liveness test — restored content is cached).
it("IT-CONSOLE-POPOVER-017: a restored decision-phase drawer opens the window; a quiet restore stays backgrounded", async () => {
  const derived = await deriveChatHistoryKeys(SCOPE, CONVERSATION);
  if (!derived) throw new Error("key derivation unavailable");
  localStorage.setItem(derived.snapshot, JSON.stringify({
    version: 1,
    conversationId: CONVERSATION,
    savedAt: Date.now() - 1000,
    messages: [{ id: "m1", role: "user", text: "Investigate", timestamp: 1 }],
    draft: "",
    phase: "decision",
    interruptedAtSave: false,
  }));
  renderHost();
  await waitFor(() => expect(probeRef.api?.sessions.length).toBe(1));
  await waitFor(() => expect(screen.getByRole("dialog")).toBeInTheDocument());
  expect(screen.getByText(/needs decision/i)).toBeInTheDocument();
  // Rule 8 / F4: the landing is ANNOUNCED, never focus-stealing — focus is
  // not moved into the window composer by a reload.
  await act(async () => { await Promise.resolve(); });
  expect(document.activeElement?.tagName).not.toBe("TEXTAREA");
  // The announcement region is the polite status that carries the landing
  // wording (the window body may carry others, so target the sr-only one).
  expect(document.querySelector('.kn-sr-only[role="status"]')?.textContent).toMatch(/restored investigation needs a decision/i);
});

// Rule 3 / F2 (round 2): a restore landing never pops the mounted route —
// the gate uses the RAW route id, because the resolved pane id is null until
// the owner reports its rrId (a restore has no owner yet).
it("IT-CONSOLE-POPOVER-038: a restore never opens the window over its own mounted route", async () => {
  const derived = await deriveChatHistoryKeys(SCOPE, CONVERSATION);
  if (!derived) throw new Error("key derivation unavailable");
  localStorage.setItem(derived.snapshot, JSON.stringify({
    version: 1,
    conversationId: CONVERSATION,
    savedAt: Date.now() - 1000,
    messages: [
      { id: "m1", role: "user", text: "Investigate", timestamp: 1 },
      { id: "m2", role: "agent", text: "Decision pending", timestamp: 2, rrId: "rr-mounted-restore", phase: "decision" },
    ],
    draft: "",
    phase: "decision",
    interruptedAtSave: false,
  }));
  renderHost({ withSeat: true, mountedRouteSessionId: "rr-mounted-restore" });
  await waitFor(() => expect(probeRef.api?.sessions.length).toBe(1));
  await act(async () => { await Promise.resolve(); await Promise.resolve(); });
  // No window over the mounted route, and no false announcement.
  expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  expect(document.querySelector('.kn-sr-only[role="status"]')?.textContent ?? "").not.toMatch(/chat window/i);
  // The session presents at the panel seat instead.
  await waitFor(() => expect(document.querySelector(".kn-chat-panel-seat textarea[aria-label='Type your message']")).not.toBeNull());
});

// Rule 5: "Open panel →" closes the window and hands navigation to the
// cutover with the session's rrId — the session is NOT closed.
it("IT-CONSOLE-POPOVER-018: Open panel closes the window and navigates with the rrId (no session close)", async () => {
  const onNavigate = vi.fn();
  const view = await openSessionOnFreshHost("panel nav");
  const paneId = sessionIdOf(0);
  act(() => bump(paneId, { rrId: "rr-panel-nav", streaming: true }));
  act(() => probeRef.api!.popOut(paneId));
  await waitFor(() => expect(screen.getByRole("dialog")).toBeInTheDocument());

  view.rerender(
    <InvestigationChatHostProvider scope={SCOPE} presenter={presenter} onNavigateToInvestigation={onNavigate}>
      <main>console screen beneath the surface</main>
      <Probe />
    </InvestigationChatHostProvider>,
  );
  await waitFor(() => expect(screen.getByRole("dialog")).toBeInTheDocument());
  fireEvent.click(screen.getAllByRole("button", { name: /open panel/i })[0]);
  await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
  expect(onNavigate).toHaveBeenCalledWith("rr-panel-nav");
  expect(probeRef.api?.sessions.length).toBe(1); // not closed
});

// Rule 7: opening ANOTHER investigation's route resolves in favor of the
// mounted route — the window closes (window-close semantics), the displaced
// session stays live and backgrounded.
it("IT-CONSOLE-POPOVER-019: mounting another route displaces the window; the displaced session stays live", async () => {
  const view = await openSessionOnFreshHost("first session");
  await openSession("second session");
  await waitFor(() => expect(probeRef.api?.sessions.length).toBe(2));
  const [first, second] = [sessionIdOf(0), sessionIdOf(1)];
  act(() => {
    bump(first, { rrId: "rr-displaced", streaming: true, phase: "investigating" });
    bump(second, { rrId: "rr-mounted", streaming: true, phase: "investigating" });
  });
  act(() => probeRef.api!.popOut(first));
  await waitFor(() => expect(screen.getByRole("dialog")).toBeInTheDocument());

  view.rerender(hostTree({ mountedRouteSessionId: second }));
  await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
  // Both sessions still exist; the live count still projects both.
  expect(probeRef.api?.sessions.length).toBe(2);
  expect(probeRef.api?.liveCount).toBe(2);
});

// M-7: sign-out wipes the principal's drawers through the owner's
// sweepOnSignOut hook (the host hands the hook to the owner; the real
// presenter invokes it at sign-out — invoked directly here).
it("IT-CONSOLE-POPOVER-020: the sign-out sweep wipes the principal's drawers", async () => {
  await openSessionOnFreshHost("sign out session");
  const paneId = sessionIdOf(0);
  const history = fakeState.histories[paneId];
  act(() => {
    history!.store!.save({
      conversationId: history!.conversationId!,
      messages: [{ id: "m1", role: "user", text: "sign out session", timestamp: 1 } as never],
      draft: "sign out session",
      phase: undefined,
    });
  });
  expect(localStorage.length).toBeGreaterThan(0);
  act(() => history!.sweepOnSignOut());
  // The drawer AND its fences are gone (mode-all namespace sweep).
  const remainingDrawers = Array.from({ length: localStorage.length }, (_, i) => localStorage.key(i))
    .filter((k): k is string => k !== null && k.includes("kubernat"));
  expect(remainingDrawers.length).toBe(0);
});

// CodeRabbit #360 round 3 (carried): two opens racing in ONE host event
// both pass the precheck against the empty registry — the AUTHORITATIVE
// refusal inside the atomic transition must still publish the notice.
it("IT-CONSOLE-DOCK-004b: a refusal recorded by the atomic transition surfaces when two opens race the cap", async () => {
  renderHost({ maxSessions: 1 });
  await waitFor(() => expect(document.querySelector(".kn-surface-owners")?.getAttribute("data-prepared")).toBe("true"));
  await act(async () => {
    await Promise.all([probeRef.api!.openSession("racing one"), probeRef.api!.openSession("racing two")]);
  });
  expect(probeRef.api?.sessions.length).toBe(1);
  await waitFor(() => expect(screen.getByRole("alert").textContent).toMatch(/session limit reached/i));
});

// M-7 on the RESTORED path: the restored owner's sign-out hook wipes the
// principal's namespace (the fence covers the open-time key).
it("IT-CONSOLE-POPOVER-021: the restored session's sign-out sweep wipes the drawer and fences it", async () => {
  const drawerKey = (await seedDrawer()).snapshot;
  renderHost();
  await waitFor(() => expect(probeRef.api?.sessions.length).toBe(1));
  const history = fakeState.histories[sessionIdOf(0)];
  expect(history?.restored).not.toBeNull();
  act(() => history!.sweepOnSignOut());
  expect(localStorage.getItem(drawerKey)).toBeNull();
});

// Review finding 3 (carried): a handle report identical to the committed
// one is a no-op — repeated identical reports never thrash the surface.
it("IT-CONSOLE-POPOVER-022: an identical handle report does not change the session projection", async () => {
  await openSessionOnFreshHost("stable session");
  const paneId = sessionIdOf(0);
  act(() => bump(paneId, { rrId: "rr-stable", streaming: false, lastAgentText: "Stable" }));
  await waitFor(() => expect(probeRef.api!.sessions[0].rrId).toBe("rr-stable"));
  const before = JSON.stringify(probeRef.api!.sessions);
  act(() => bump(paneId, { rrId: "rr-stable", streaming: false, lastAgentText: "Stable" }));
  expect(JSON.stringify(probeRef.api!.sessions)).toBe(before);
});

// D2: without a verified scope the session is page-memory — no store, no
// persistence, the owner still runs (fail-open for the operator).
it("IT-CONSOLE-POPOVER-023: a page-memory session opens without a store and persists nothing", async () => {
  render(
    <InvestigationChatHostProvider presenter={presenter}>
      <main>console screen beneath the surface</main>
      <Probe />
    </InvestigationChatHostProvider>,
  );
  await waitFor(() => expect(probeRef.api).not.toBeNull());
  await openSession("page-memory session");
  expect(probeRef.api?.sessions.length).toBe(1);
  const history = fakeState.histories[sessionIdOf(0)];
  expect(history?.store).toBeUndefined();
  expect(localStorage.length).toBe(0);
  // The heartbeat must tolerate store-less sessions (optional chain).
  await act(async () => { await Promise.resolve(); });
});

// AU-2/AU-3: a discard the browser refuses is reported honestly — never a
// silent "closed" that would resurrect on reload.
it("IT-CONSOLE-POPOVER-024: a failed discard surfaces the honest degraded notice", async () => {
  await openSessionOnFreshHost("failed discard session");
  const paneId = sessionIdOf(0);
  const history = fakeState.histories[paneId];
  act(() => {
    history!.store!.save({
      conversationId: history!.conversationId!,
      messages: [{ id: "m1", role: "user", text: "failed discard", timestamp: 1 } as never],
      draft: "",
      phase: undefined,
    });
  });
  // jsdom's Storage methods are own properties on the instance — the
  // prototype override is a no-op, so the denial is installed on the
  // instance (empirically verified: JSdomInstance returns "failed").
  const originalRemove = localStorage.removeItem.bind(localStorage);
  Object.defineProperty(localStorage, "removeItem", { configurable: true, value: () => { throw new DOMException("denied", "SecurityError"); } });
  try {
    act(() => probeRef.api!.closeSession(paneId));
    await waitFor(() => expect(probeRef.api?.sessions.length).toBe(0));
    await waitFor(() => expect(screen.getByText(/unable to discard this conversation/i)).toBeInTheDocument());
  } finally {
    Object.defineProperty(localStorage, "removeItem", { configurable: true, value: originalRemove });
  }
});

// D2 + M-7 on the page-memory path: a store-less session closes without a
// discard call and its sign-out sweep is a no-op (no keys to fence).
it("IT-CONSOLE-POPOVER-025: a page-memory session closes cleanly and its sign-out sweep is inert", async () => {
  render(
    <InvestigationChatHostProvider presenter={presenter}>
      <main>console screen beneath the surface</main>
      <Probe />
    </InvestigationChatHostProvider>,
  );
  await waitFor(() => expect(probeRef.api).not.toBeNull());
  await openSession("page-memory session");
  const paneId = sessionIdOf(0);
  const history = fakeState.histories[paneId];
  act(() => history!.sweepOnSignOut()); // no keys — no throw, no writes
  expect(localStorage.length).toBe(0);
  act(() => probeRef.api!.closeSession(paneId));
  await waitFor(() => expect(probeRef.api?.sessions.length).toBe(0));
  // Closing an unknown session is a no-op, never a throw.
  act(() => probeRef.api!.closeSession("pane-unknown"));
  expect(probeRef.api?.sessions.length).toBe(0);
});

// Restore interrupted by an unmount: the restore effect's cancellation
// branches must leave nothing half-prepared (no late state writes).
it("IT-CONSOLE-POPOVER-026: unmounting during a gated restore cancels the restore cleanly", async () => {
  await seedDrawer();
  restoreGate.hold = new Promise<void>((resolve) => { restoreGate.release = resolve; });
  const view = renderHost();
  view.unmount();
  act(() => restoreGate.release!());
  await act(async () => { await Promise.resolve(); });
  // A fresh mount still restores normally (no wedged state from the cancel).
  restoreGate.hold = undefined;
  renderHost();
  await waitFor(() => expect(probeRef.api?.sessions.length).toBe(1));
});

// Presenter seam absent (pre-#377 state): the host still opens sessions and
// renders its placeholder — dead-but-tested, never a crash. The seam-absent
// discriminator is the ABSENCE of an owner host: since #400 round 15 the
// WIRED branch also renders data-session-placeholder rows, so the placeholder
// alone no longer proves which branch rendered.
it("IT-CONSOLE-POPOVER-027: without the presenter seam sessions still open and a placeholder renders with no owner host", async () => {
  render(
    <InvestigationChatHostProvider scope={SCOPE}>
      <main>console screen beneath the surface</main>
      <Probe />
    </InvestigationChatHostProvider>,
  );
  await waitFor(() => expect(probeRef.api).not.toBeNull());
  await openSession("unwired presenter session");
  expect(probeRef.api?.sessions.length).toBe(1);
  expect(document.querySelector("[data-session-placeholder]")).not.toBeNull();
  expect(document.querySelector("[data-fake-owner]")).toBeNull();
});

// Registry-membership probe (CodeRabbit #400 round 15): the WIRED branch
// renders one sr-only placeholder per registry pane — including displaced
// panes, whose owner renders null — with data-session-rr landing once the
// handle reports the case id; the close removes it in the same commit as the
// registry close (registry + descriptors transition atomically).
// Control objectives: AC-12 (the discard's local evidence is registry
// removal, not a liveness-filtered projection).
it("IT-CONSOLE-POPOVER-074 [AC-12]: the wired host renders a registry placeholder per pane with its rrId, and close removes it", async () => {
  renderHost();
  await openSession("first pane");
  await openSession("second pane");
  await waitFor(() => expect(probeRef.api?.sessions.length).toBe(2));
  // Placeholders render ALONGSIDE the wired owner hosts (the round-15 seam
  // discriminator inverted): two panes, two rows, one wired owner tree.
  expect(document.querySelectorAll("[data-session-placeholder]").length).toBe(2);
  expect(document.querySelectorAll("[data-fake-owner]").length).toBe(2);
  // data-session-rr is absent until the handle reports the case id.
  expect(document.querySelector("[data-session-rr]")).toBeNull();
  act(() => bump(sessionIdOf(0), { rrId: "rr-probe-a" }));
  // OCR round 16: the SURVIVOR also reports an rrId BEFORE the close — the
  // removal assertion must discriminate (the closed pane's rr attribute gone
  // while the survivor's stays), not pass trivially because the only pane
  // that ever carried an rrId was the one removed.
  act(() => bump(sessionIdOf(1), { rrId: "rr-probe-b" }));
  await waitFor(() => expect(document.querySelector('[data-session-rr="rr-probe-a"]')).not.toBeNull());
  await waitFor(() => expect(document.querySelector('[data-session-rr="rr-probe-b"]')).not.toBeNull());
  // Close pane 0: its placeholder row disappears in the same commit; the
  // SURVIVOR's stays (removal + survivor identity, per the plan).
  const closedPaneId = sessionIdOf(0);
  const survivorId = sessionIdOf(1);
  act(() => probeRef.api!.closeSession(closedPaneId));
  await waitFor(() => expect(document.querySelectorAll("[data-session-placeholder]").length).toBe(1));
  expect(document.querySelector('[data-session-rr="rr-probe-a"]')).toBeNull();
  expect(document.querySelector('[data-session-rr="rr-probe-b"]')).not.toBeNull();
  expect(document.querySelector(`[data-session-placeholder="${closedPaneId}"]`)).toBeNull();
  expect(document.querySelector(`[data-session-placeholder="${survivorId}"]`)).not.toBeNull();
});

// Route resolution: an rrId matches the handle's rrId; an unknown id
// resolves to no mounted session (the window stays free to present).
it("IT-CONSOLE-POPOVER-028: the mounted route resolves by rrId and an unknown id resolves to none", async () => {
  const view = await openSessionOnFreshHost("route resolution");
  const paneId = sessionIdOf(0);
  act(() => bump(paneId, { rrId: "rr-by-handle", streaming: true }));
  view.rerender(hostTree({ withSeat: true, mountedRouteSessionId: "rr-by-handle" }));
  await waitFor(() => expect(document.querySelector(".kn-chat-panel-seat textarea[aria-label='Type your message']")).not.toBeNull());
  view.rerender(hostTree({ withSeat: true, mountedRouteSessionId: "rr-unknown" }));
  await waitFor(() => expect(document.querySelector(".kn-chat-panel-seat textarea[aria-label='Type your message']")).toBeNull());
  // The session still exists — only the mount resolution changed.
  expect(probeRef.api?.sessions.length).toBe(1);
});

// Open panel without a cutover navigation seam (onNavigateToInvestigation
// absent) must not throw — the window still closes.
it("IT-CONSOLE-POPOVER-029: Open panel without a navigation seam closes the window without throwing", async () => {
  const view = await openSessionOnFreshHost("no nav seam");
  const paneId = sessionIdOf(0);
  act(() => bump(paneId, { rrId: "rr-no-nav", streaming: true }));
  act(() => probeRef.api!.popOut(paneId));
  await waitFor(() => expect(screen.getByRole("dialog")).toBeInTheDocument());
  fireEvent.click(screen.getAllByRole("button", { name: /open panel/i })[0]);
  await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
  void view;
});

// R7 / F7: opening an investigation route that has NO registered chat
// session still wins the surface — the window closes (window-close
// semantics) instead of floating over the new investigation.
it("IT-CONSOLE-POPOVER-030: a route with no chat session displaces the window", async () => {
  const view = await openSessionOnFreshHost("displaced session");
  const paneId = sessionIdOf(0);
  act(() => bump(paneId, { rrId: "rr-occupant", streaming: true }));
  act(() => probeRef.api!.popOut(paneId));
  await waitFor(() => expect(screen.getByRole("dialog")).toBeInTheDocument());
  // Mount an investigation route with no chat session at all.
  view.rerender(hostTree({ mountedRouteSessionId: "rr-not-a-chat-session" }));
  await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
  // The displaced session is still live and backgrounded.
  expect(probeRef.api?.sessions.length).toBe(1);
});

// R13 / F13: the page-wide sign-out broadcast closes the window with its
// session — no orphan input, no orphan window.
it("IT-CONSOLE-POPOVER-031: the sign-out lifecycle broadcast closes the window", async () => {
  const view = await openSessionOnFreshHost("signout session");
  const paneId = sessionIdOf(0);
  act(() => bump(paneId, { rrId: "rr-signout", streaming: true }));
  act(() => probeRef.api!.popOut(paneId));
  await waitFor(() => expect(screen.getByRole("dialog")).toBeInTheDocument());
  act(() => notifyAuthLifecycleChanged("signout-started"));
  await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
  // F1 (round 2): the ATTACHED panel is fenced too — no orphan composer on
  // either mount after sign-out.
  view.rerender(hostTree({ withSeat: true, mountedRouteSessionId: paneId }));
  await act(async () => { await Promise.resolve(); });
  expect(document.querySelector(".kn-chat-panel-seat textarea[aria-label='Type your message']")).toBeNull();
});

// Rule 8 / F5: closing the window on a NON-investigation screen returns
// focus to the triggering control, never an unrelated composer or <body>.
it("IT-CONSOLE-POPOVER-032: window close restores focus to the triggering control when it survives", async () => {
  const view = await openSessionOnFreshHost("focus fallback");
  const paneId = sessionIdOf(0);
  act(() => bump(paneId, { rrId: "rr-focus-fallback", streaming: true }));
  act(() => probeRef.api!.popOut(paneId));
  await waitFor(() => expect(screen.getByRole("dialog")).toBeInTheDocument());
  // An EXTERNAL control holds focus when Escape closes the window — it
  // survives, so rule 8 returns focus to it (not the landmark).
  view.rerender(
    <InvestigationChatHostProvider scope={SCOPE} presenter={presenter}>
      <main>console screen beneath the surface</main>
      <button type="button">Investigation list</button>
      <Probe />
    </InvestigationChatHostProvider>,
  );
  await waitFor(() => expect(screen.getByRole("dialog")).toBeInTheDocument());
  const externalTrigger = screen.getByRole("button", { name: /investigation list/i });
  externalTrigger.focus();
  fireEvent.keyDown(document, { key: "Escape" });
  await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
  await waitFor(() => expect(document.activeElement).toBe(externalTrigger));
});

// Rule 8 / F5: with no trigger control and no panel composer, focus falls
// to the page's primary landmark — never <body>.
it("IT-CONSOLE-POPOVER-033: window close with no trigger falls back to the page landmark", async () => {
  await openSessionOnFreshHost("landmark fallback");
  const paneId = sessionIdOf(0);
  act(() => bump(paneId, { rrId: "rr-landmark", streaming: true }));
  act(() => probeRef.api!.popOut(paneId));
  await waitFor(() => expect(screen.getByRole("dialog")).toBeInTheDocument());
  // Escape closes with focus on <body> (no trigger control in the window).
  fireEvent.keyDown(document, { key: "Escape" });
  await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
  // P2 (round 4): the waitFor encodes the never-<body> guarantee; the
  // landmark keeps tabindex="-1" so the focus is not blurred back.
  await waitFor(() => expect(document.activeElement?.tagName).toBe("MAIN"));
  expect(document.querySelector("main")?.getAttribute("tabindex")).toBe("-1");
});

// Rule 10: a terminal transition drops the session from the live count.
it("IT-CONSOLE-POPOVER-034: a terminal phase transition drops the session from the live count", async () => {
  await openSessionOnFreshHost("terminal count");
  const paneId = sessionIdOf(0);
  act(() => bump(paneId, { rrId: "rr-terminal", streaming: true, phase: "investigating" }));
  await waitFor(() => expect(probeRef.api?.liveCount).toBe(1));
  act(() => bump(paneId, { phase: "complete", streaming: false }));
  await waitFor(() => expect(probeRef.api?.liveCount).toBe(0));
});

// Rule 13: a REVALIDATE lifecycle notification never closes the window —
// only a sign-out does.
it("IT-CONSOLE-POPOVER-035: a revalidate notification leaves the window open", async () => {
  await openSessionOnFreshHost("revalidate session");
  const paneId = sessionIdOf(0);
  act(() => bump(paneId, { rrId: "rr-revalidate", streaming: true }));
  act(() => probeRef.api!.popOut(paneId));
  await waitFor(() => expect(screen.getByRole("dialog")).toBeInTheDocument());
  act(() => notifyAuthLifecycleChanged());
  await act(async () => { await Promise.resolve(); });
  expect(screen.getByRole("dialog")).toBeInTheDocument();
});

// Rule 5 + #373 cutover (T7/plan v6): a case-less session has NO route —
// "Open panel" is SUPPRESSED until the rrId resolves (a pane-id navigation
// would hard-404); once resolved, the navigation carries the rrId.
it("IT-CONSOLE-POPOVER-036: Open panel is suppressed while rrId-less, then navigates by rrId once resolved", async () => {
  const onNavigate = vi.fn();
  render(
    <InvestigationChatHostProvider scope={SCOPE} presenter={presenter} onNavigateToInvestigation={onNavigate}>
      <main>console screen beneath the surface</main>
      <Probe />
    </InvestigationChatHostProvider>,
  );
  await waitFor(() => expect(probeRef.api).not.toBeNull());
  await openSession("no rr yet");
  const paneId = sessionIdOf(0);
  act(() => probeRef.api!.popOut(paneId)); // no handle rrId yet
  await waitFor(() => expect(screen.getByRole("dialog")).toBeInTheDocument());
  // Suppressed: no route to open (rule 1 — every investigation has its
  // route; a fresh conversation has none yet).
  expect(screen.queryByRole("button", { name: /open panel/i })).not.toBeInTheDocument();
  // Resolved: the control appears and navigates by the rrId (rule 5).
  act(() => bump(paneId, { rrId: "rr-open-panel" }));
  const openPanelButtons = await screen.findAllByRole("button", { name: /open panel/i });
  fireEvent.click(openPanelButtons[0]);
  await waitFor(() => expect(onNavigate).toHaveBeenCalledWith("rr-open-panel"));
});

// Restore fallback (F7): a restored drawer labels the session honestly when
// the user text is useless — BOTH shapes are pinned, because they take
// different branches of restoredLabel (blank-but-present text vs missing).
it("IT-CONSOLE-POPOVER-037: a restored drawer with BLANK user text gets the fallback label", async () => {
  const derived = await deriveChatHistoryKeys(SCOPE, CONVERSATION);
  if (!derived) throw new Error("key derivation unavailable");
  localStorage.setItem(derived.snapshot, JSON.stringify({
    version: 1,
    conversationId: CONVERSATION,
    savedAt: Date.now() - 1000,
    messages: [
      { id: "m1", role: "user", text: "   ", timestamp: 1 },
      { id: "m2", role: "agent", text: "Agent-only transcript", timestamp: 2 },
    ],
    draft: "",
    phase: null,
    interruptedAtSave: false,
  }));
  renderHost();
  await waitFor(() => expect(probeRef.api?.sessions.length).toBe(1));
  expect(probeRef.api!.sessions[0].title).toBe("Restored conversation");
});

it("IT-CONSOLE-POPOVER-037b: a restored drawer with NO user message takes the missing-message branch and gets the fallback label", async () => {
  const derived = await deriveChatHistoryKeys(SCOPE, CONVERSATION);
  if (!derived) throw new Error("key derivation unavailable");
  localStorage.setItem(derived.snapshot, JSON.stringify({
    version: 1,
    conversationId: CONVERSATION,
    savedAt: Date.now() - 1000,
    messages: [{ id: "m2", role: "agent", text: "Agent-only transcript", timestamp: 2 }],
    draft: "",
    phase: null,
    interruptedAtSave: false,
  }));
  renderHost();
  await waitFor(() => expect(probeRef.api?.sessions.length).toBe(1));
  expect(probeRef.api!.sessions[0].title).toBe("Restored conversation");
});

// CodeRabbit #382 (delta round): A live at its route -> mounting B's route
// closes the window WITHOUT the stale "moved to the chat window"
// announcement (route-mounted/route-conflict own that transition). Leaving
// to a NON-investigation screen still announces.
it("IT-CONSOLE-POPOVER-039: an investigation-to-investigation move makes no stale announcement; leaving to a plain screen does", async () => {
  const view = await openSessionOnFreshHost("session A");
  const paneA = sessionIdOf(0);
  act(() => bump(paneA, { rrId: "rr-a", streaming: true, phase: "investigating" }));
  await openSession("session B");
  await waitFor(() => expect(probeRef.api?.sessions.length).toBe(2));
  const paneB = sessionIdOf(1);
  act(() => bump(paneB, { rrId: "rr-b", streaming: true, phase: "investigating" }));

  // A is live at its route; B's route mounts: NO window, NO announcement.
  view.rerender(hostTree({ mountedRouteSessionId: paneA }));
  await act(async () => { await Promise.resolve(); });
  view.rerender(hostTree({ mountedRouteSessionId: paneB }));
  await act(async () => { await Promise.resolve(); });
  expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  expect(document.querySelector('.kn-sr-only[role="status"]')?.textContent ?? "").not.toMatch(/chat window/i);

  // Leave to a plain screen: the navigate-away path still announces.
  view.rerender(hostTree({ mountedRouteSessionId: null }));
  await waitFor(() => expect(screen.getByRole("dialog")).toBeInTheDocument());
  expect(document.querySelector('.kn-sr-only[role="status"]')?.textContent).toMatch(/moved to the chat window/i);
});

// CodeRabbit #382 (delta round): a restore REJECTED by the registry cap
// (or the dedup skip) must leave the window UNOCCUPIED — the landing fires
// only after the host admits that exact descriptor.
it("IT-CONSOLE-POPOVER-040: a cap-rejected decision restore never claims the window or blocks pop-outs", async () => {
  const derived = await deriveChatHistoryKeys(SCOPE, CONVERSATION);
  if (!derived) throw new Error("key derivation unavailable");
  localStorage.setItem(derived.snapshot, JSON.stringify({
    version: 1,
    conversationId: CONVERSATION,
    savedAt: Date.now() - 1000,
    messages: [{ id: "m1", role: "user", text: "Investigate", timestamp: 1 }],
    draft: "",
    phase: "decision",
    interruptedAtSave: false,
  }));
  restoreGate.hold = new Promise<void>((resolve) => { restoreGate.release = resolve; });
  try {
    renderHost({ maxSessions: 1 });
    // The operator opens the ONE allowed session inside the gated window.
    await openSession("cap occupant");
    expect(probeRef.api?.sessions.length).toBe(1);

    // #373 cutover (plan v6): the operator's own open now CLAIMS the window
    // (the Rev 1 list entry replaces the FAB) — close it via "Return to
    // case" (sticky dismissal) so the cell's subject stays the RESTORE's
    // claim discipline, not the operator's own action.
    await waitFor(() => expect(screen.getByRole("dialog")).toBeInTheDocument());
    fireEvent.click(screen.getByRole("button", { name: /return to case/i }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());

    // Release: the decision-phase restore is refused by the cap (registry
    // full) — the landing timer must NOT claim the window.
    act(() => restoreGate.release!());
    await waitFor(() => expect(document.querySelector(".kn-surface-owners")?.getAttribute("data-prepared")).toBe("true"));
    await act(async () => { await Promise.resolve(); await Promise.resolve(); });
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(document.querySelector('.kn-sr-only[role="status"]')?.textContent ?? "").not.toMatch(/restored investigation/i);

    // No invisible occupant: the live session pops out cleanly.
    const paneId = sessionIdOf(0);
    act(() => bump(paneId, { rrId: "rr-cap", streaming: true }));
    act(() => probeRef.api!.popOut(paneId));
    await waitFor(() => expect(screen.getByRole("dialog")).toBeInTheDocument());
  } finally {
    restoreGate.hold = undefined;
    restoreGate.release = undefined;
  }
}, 20_000);

// CodeRabbit #382 (delta round): duplicate closeSession calls in one
// handler are idempotent — one abandonment, one discard, no throw.
it("IT-CONSOLE-POPOVER-041: a double close in one handler abandons and discards exactly once", async () => {
  await openSessionOnFreshHost("double close");
  const paneId = sessionIdOf(0);
  const history = fakeState.histories[paneId];
  act(() => {
    history!.store!.save({
      conversationId: history!.conversationId!,
      messages: [{ id: "m1", role: "user", text: "double close", timestamp: 1 } as never],
      draft: "",
      phase: undefined,
    });
  });
  const snapshotKey = history!.keys!.snapshot;
  const originalClear = history!.store!.clearAndFenceCurrent.bind(history!.store!);
  let clearCalls = 0;
  history!.store!.clearAndFenceCurrent = () => { clearCalls += 1; return originalClear(); };
  let threw = false;
  act(() => {
    probeRef.api!.closeSession(paneId);
    try {
      probeRef.api!.closeSession(paneId);
    } catch {
      threw = true;
    }
  });
  expect(threw).toBe(false);
  await waitFor(() => expect(probeRef.api?.sessions.length).toBe(0));
  // Exactly ONE abandonment dispatch (the armed path).
  await waitFor(() => expect((fakeState.handles[paneId] as { abandonCalls?: number } | undefined)?.abandonCalls).toBe(1));
  // The drawer was discarded ONCE (removed and fenced — reload restores
  // nothing). Fresh-eyes: the discard itself must be single-run — a double
  // clearAndFenceCurrent surfaces a spurious degraded notice under the
  // failed/skipped tri-state and doubles store work under peer contention.
  expect(clearCalls).toBe(1);
  expect(localStorage.getItem(snapshotKey)).toBeNull();
});

// CodeRabbit #382 (delta round): sign-out INVALIDATES pending restore work
// — a derivation held across the fence admits no owner and opens no window,
// and a fenced host refuses new sessions.
it("IT-CONSOLE-POPOVER-042: a sign-out during a gated restore admits no owner, window, or new session", async () => {
  await seedDrawer();
  restoreGate.hold = new Promise<void>((resolve) => { restoreGate.release = resolve; });
  try {
    renderHost();
    await act(async () => { await Promise.resolve(); });
    // Sign-out lands while the restore's derivation is still held. The
    // broadcast delivery is asynchronous — give the listener a turn before
    // releasing the gate so the fence token is bumped first.
    act(() => notifyAuthLifecycleChanged("signout-started"));
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 20)); });
    act(() => restoreGate.release!());
    await waitFor(() => expect(document.querySelector(".kn-surface-owners")?.getAttribute("data-prepared")).toBe("true"));
    await act(async () => { await Promise.resolve(); await Promise.resolve(); });
    // No owner was admitted for the restored drawer, and no window opened.
    expect(probeRef.api?.sessions.length).toBe(0);
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(document.querySelector('.kn-sr-only[role="status"]')?.textContent ?? "").not.toMatch(/restored investigation/i);
    // The fenced surface refuses new sessions — including an open whose
    // derivation was IN FLIGHT when the sign-out landed (fresh-eyes: the
    // token, not the lagging state ref, must gate admission).
    let opened = true;
    await act(async () => { opened = await probeRef.api!.openSession("post signout"); });
    expect(opened).toBe(false);
    expect(probeRef.api?.sessions.length).toBe(0);
  } finally {
    restoreGate.hold = undefined;
    restoreGate.release = undefined;
  }
}, 20_000);

// CodeRabbit #382 follow-up (r4985316068): the fence is PROVIDER-LIFETIME.
// A scope CHANGE after sign-out starts a NEW restore whose captured token
// is the already-bumped one — token equality alone would pass and admit an
// owner on the fenced surface. The active-fence ref must gate it, and a
// decision-phase drawer under the new scope must produce NO landing or
// announcement.
const SCOPE_B: ChatHistoryScope = { source: "https://af-surface.example", principal: "issuer\u0000jane", session: "sess-surface-b" };

it("IT-CONSOLE-POPOVER-044: a NEW scope after sign-out admits no owner, window, or landing", async () => {
  const view = renderHost({ scope: SCOPE });
  await waitFor(() => expect(document.querySelector(".kn-surface-owners")?.getAttribute("data-prepared")).toBe("true"));
  await waitFor(() => expect(probeRef.api?.sessions.length).toBe(0));

  // Sign out, then seed a decision-phase drawer under the NEW scope and
  // SWAP the scope identity while the provider stays mounted. (Seeding
  // before the first mount would be swept by scope A's legitimate
  // stale-partition sweep — same principal, other session.)
  act(() => notifyAuthLifecycleChanged("signout-started"));
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 20)); });
  const derivedB = await deriveChatHistoryKeys(SCOPE_B, CONVERSATION);
  if (!derivedB) throw new Error("key derivation unavailable");
  localStorage.setItem(derivedB.snapshot, JSON.stringify({
    version: 1,
    conversationId: CONVERSATION,
    savedAt: Date.now() - 1000,
    messages: [{ id: "m1", role: "user", text: "Investigate under scope B", timestamp: 1 }],
    draft: "",
    phase: "decision",
    interruptedAtSave: false,
  }));
  view.rerender(hostTree({ scope: SCOPE_B }));
  await waitFor(() => expect(probeRef.api).not.toBeNull());
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 50)); });

  // The fenced surface admits NOTHING from the new scope: no owner, no
  // window, no landing announcement, and the host does not strand
  // unprepared.
  expect(probeRef.api?.sessions.length).toBe(0);
  expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  expect(document.querySelector('.kn-sr-only[role="status"]')?.textContent ?? "").not.toMatch(/restored investigation/i);
  expect(document.querySelector(".kn-surface-owners")?.getAttribute("data-prepared")).toBe("true");
  // The drawer itself stays at rest (the fence never deleted it — the
  // provider-lifetime fence suppresses admission, not data).
  expect(localStorage.getItem(derivedB.snapshot)).not.toBeNull();
});

// CodeRabbit #382 follow-up: an IN-FLIGHT openSession whose derivation
// straddles the sign-out must refuse admission at its post-derivation
// recheck (the token, not the lagging state ref).
it("IT-CONSOLE-POPOVER-045: an in-flight open straddling sign-out resolves refused", async () => {
  renderHost();
  await waitFor(() => expect(probeRef.api?.openSession).toBeDefined());

  // The open's derivation is held pending; sign-out lands mid-flight.
  openGate.hold = new Promise<void>((resolve) => { openGate.release = resolve; });
  let openPromise: Promise<boolean> | undefined;
  act(() => {
    openPromise = probeRef.api!.openSession("in flight");
  });
  act(() => notifyAuthLifecycleChanged("signout-started"));
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 20)); });
  act(() => openGate.release!());
  let opened = true;
  await act(async () => { opened = await openPromise!; });
  expect(opened).toBe(false);
  expect(probeRef.api?.sessions.length).toBe(0);
});

// Carried parity note: the popover is a single window — a second live
// session never opens a second one (R2 + R10).
it("IT-CONSOLE-POPOVER-015: a second pop-out does not open a second window (single-window invariant)", async () => {
  await openSessionOnFreshHost();
  await openSession("second session");
  await waitFor(() => expect(probeRef.api?.sessions.length).toBe(2));
  const [first, second] = [sessionIdOf(0), sessionIdOf(1)];
  act(() => bump(first, { streaming: true }));
  act(() => bump(second, { streaming: true }));
  act(() => probeRef.api!.popOut(first));
  await waitFor(() => expect(document.querySelectorAll('[role="dialog"]').length).toBe(1));
  act(() => probeRef.api!.popOut(second));
  await waitFor(() => expect(document.querySelectorAll('[role="dialog"]').length).toBe(1));
  // R2: exactly one window — the first occupant STAYS; the second pop-out
  // is refused (never a silent displacement).
  expect(screen.getByTestId("popover-rr").textContent).toBe(probeRef.api!.sessions.find((s) => s.paneId === first)?.rrId ?? "");
  expect(screen.getByTestId("popover-rr").textContent).not.toBe(probeRef.api!.sessions.find((s) => s.paneId === second)?.rrId ?? "second");
});

// ---------------------------------------------------------------------------
// #373 cutover (plan v6): the operator-open window policy. Control
// objectives: WCAG 4.1.3 (polite announcements, named focus targets),
// ASVS V5.1 (exactly one presenter; stale projections never seat a ghost),
// AU-2/AU-3 (close/discard evidence discipline unchanged).
// ---------------------------------------------------------------------------

// R1: the Rev 1 list entry — an operator open on a NON-investigation screen
// claims the window (the FAB's replacement).
it("IT-CONSOLE-POPOVER-046 [R1/R2]: an operator open on a non-investigation screen claims the window for the new session", async () => {
  renderHost();
  await waitFor(() => expect(document.querySelector(".kn-surface-owners")?.getAttribute("data-prepared")).toBe("true"));
  await openSession("list entry");
  await waitFor(() => expect(screen.getByRole("dialog")).toBeInTheDocument());
  expect(document.querySelectorAll('[role="dialog"]').length).toBe(1);
  expect(screen.getByRole("dialog").querySelector('textarea[aria-label="Type your message"]')).not.toBeNull();
});

// R7: a workspace open attaches at the panel seat before the owner resolves
// the case rrId — the window never opens over the mounted route.
it("IT-CONSOLE-POPOVER-047 [R7/R8]: a workspace open presents in the panel seat immediately (pendingRouteAttach); the window stays closed; the attach survives route-away and breaks on a cross-case rrId", async () => {
  const { rerender } = renderHost({ withSeat: true, mountedRouteSessionId: "rr-work-1" });
  await waitFor(() => expect(document.querySelector(".kn-surface-owners")?.getAttribute("data-prepared")).toBe("true"));
  await openSession("Investigate case rr-work-1");
  await waitFor(() => {
    const seat = document.querySelector(".kn-chat-panel-seat");
    expect(seat?.querySelector('textarea[aria-label="Type your message"]')).not.toBeNull();
  });
  expect(document.querySelector('[role="dialog"]')).toBeNull();
  // Navigating away un-presents; navigating BACK re-presents the fresh
  // session at its route (D4b: the attach record survives route-away —
  // the stay-at-route class; no Rev 1 stranding).
  rerender(
    <InvestigationChatHostProvider scope={SCOPE} mountedRouteSessionId={null} presenter={presenter}>
      <main>console screen beneath the surface</main>
      <ChatSurfacePanelSeat />
      <Probe />
    </InvestigationChatHostProvider>,
  );
  await waitFor(() => expect(document.querySelector(".kn-chat-panel-seat")?.querySelector('textarea[aria-label="Type your message"]')).toBeNull());
  rerender(
    <InvestigationChatHostProvider scope={SCOPE} mountedRouteSessionId="rr-work-1" presenter={presenter}>
      <main>console screen beneath the surface</main>
      <ChatSurfacePanelSeat />
      <Probe />
    </InvestigationChatHostProvider>,
  );
  await waitFor(() => {
    const seat = document.querySelector(".kn-chat-panel-seat");
    expect(seat?.querySelector('textarea[aria-label="Type your message"]')).not.toBeNull();
  });
  // Cross-case guard (ErrB2): the moment the owner reports an rrId for a
  // DIFFERENT case, the attach breaks — another case's transcript never
  // presents under this case's chrome.
  const paneId = sessionIdOf(0);
  act(() => bump(paneId, { rrId: "rr-OTHER-case", streaming: false }));
  await waitFor(() => expect(document.querySelector(".kn-chat-panel-seat")?.querySelector('textarea[aria-label="Type your message"]')).toBeNull());
  // And when it reports THIS route's rrId, the by-rrId resolution takes over.
  act(() => bump(paneId, { rrId: "rr-work-1" }));
  await waitFor(() => {
    const seat = document.querySelector(".kn-chat-panel-seat");
    expect(seat?.querySelector('textarea[aria-label="Type your message"]')).not.toBeNull();
  });
});

// D4b last-wins: a repeat workspace open replaces the attach record; the
// superseded EMPTY duplicate closes (no stranding, no double presentation).
it("IT-CONSOLE-POPOVER-048 [AU-2/AU-3]: a repeat workspace open supersedes — the empty duplicate closes, the new session presents", async () => {
  renderHost({ withSeat: true, mountedRouteSessionId: "rr-work-2" });
  await waitFor(() => expect(document.querySelector(".kn-surface-owners")?.getAttribute("data-prepared")).toBe("true"));
  await openSession("first open");
  const first = sessionIdOf(0);
  await openSession("second open");
  await waitFor(() => expect(probeRef.api?.sessions.length).toBe(1));
  const second = sessionIdOf(0);
  expect(second).not.toBe(first);
  await waitFor(() => {
    const seat = document.querySelector(".kn-chat-panel-seat");
    expect(seat?.querySelector('textarea[aria-label="Type your message"]')).not.toBeNull();
  });
  expect(probeRef.api?.sessions.some((s) => s.paneId === first)).toBe(false);
});

// P2 reclaim: closing the window's occupant hands the window to the oldest
// never-dismissed case-less session — announced, never focus-stealing; the
// dying session itself is never the candidate (ghost exclusion).
it("IT-CONSOLE-POPOVER-049 [WCAG 4.1.3/R10]: closing the occupant reclaims the window for the oldest case-less session, then frees it for good", async () => {
  renderHost();
  await waitFor(() => expect(document.querySelector(".kn-surface-owners")?.getAttribute("data-prepared")).toBe("true"));
  await openSession("first");
  await openSession("second");
  await waitFor(() => expect(probeRef.api?.sessions.length).toBe(2));
  const [first, second] = [sessionIdOf(0), sessionIdOf(1)];
  // The window shows the SECOND open (displacement); close it from the seam.
  act(() => probeRef.api!.closeSession(second));
  await waitFor(() => expect(screen.getByRole("dialog")).toBeInTheDocument());
  expect(screen.getByRole("status").textContent).toMatch(/moved to the chat window/i);
  // Closing the reclaim occupant frees the window for good — no more
  // candidates, no ghost.
  act(() => probeRef.api!.closeSession(first));
  await waitFor(() => expect(probeRef.api?.sessions.length).toBe(0));
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
});

// Round-6/7 MAJOR: the D4b supersede-close must fire ONLY for a PROVABLY
// empty duplicate. A session whose agent replied without a phase pill
// (lastAgentText) OR whose operator SENT a message with no answer yet
// (hasUserContent — the round-7 gap) has content — a repeat open replaces
// the SEAT but KEEPS the older session.
// Control objectives: AU-2/AU-3 (the transcript drawer is the local audit
// record — no silent discard of a conversation with content).
it("IT-CONSOLE-POPOVER-050 [AU-2/AU-3]: a superseded session WITH content survives — only an empty duplicate closes; the seat presents the NEWEST session (last-wins)", async () => {
  renderHost({ withSeat: true, mountedRouteSessionId: "rr-work-3" });
  await waitFor(() => expect(document.querySelector(".kn-surface-owners")?.getAttribute("data-prepared")).toBe("true"));
  await openSession("first open");
  const first = sessionIdOf(0);
  // Agent replied without a phase pill (round-6 shape).
  act(() => bump(first, { lastAgentText: "Investigation summary already arrived" }));
  await openSession("second open");
  await waitFor(() => expect(probeRef.api?.sessions.length).toBe(2));
  const second = sessionIdOf(1);
  expect(second).not.toBe(first);
  expect(probeRef.api?.sessions.some((s) => s.paneId === first)).toBe(true);
  // Last-wins: the seat presents the NEWEST session (round-7 NIT pin).
  await waitFor(() => expect(document.querySelector(".kn-surface-owners")?.getAttribute("data-presented")).toBe(second));
  // Round-7 MAJOR shape: the operator SENT a message with no answer yet
  // (hasUserContent, no agent text, no phase) — superseded, still kept.
  act(() => bump(second, { lastAgentText: undefined, hasUserContent: true }));
  await openSession("third open");
  await waitFor(() => expect(probeRef.api?.sessions.length).toBe(3));
  expect(probeRef.api?.sessions.some((s) => s.paneId === second)).toBe(true);
  // And the truly-empty duplicate still closes (the original D4b path).
  await openSession("fourth open");
  await waitFor(() => expect(probeRef.api?.sessions.length).toBe(3));
});

// NIT (round 6): during a sign-out fence the per-descriptor session-closed
// dispatches can transiently reclaim a dying id into the window state (the
// same-tick ctx projection is stale). INERT by construction: the render
// guard carries !surfaceFenced and the provider remount resets the state.
// This cell PINS that no window renders during the fence.
it("IT-CONSOLE-POPOVER-051 [R13]: a sign-out fence never renders the chat window, whatever the transient window state", async () => {
  await openSessionOnFreshHost();
  await openSession("second");
  await waitFor(() => expect(probeRef.api?.sessions.length).toBe(2));
  expect(screen.getByRole("dialog")).toBeInTheDocument();
  act(() => notifyAuthLifecycleChanged("signout-started"));
  await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
  // The fence is presentation-level: owners stay mounted (their own M-7
  // fence and sign-out sweep own the teardown) — no window renders during
  // or after the fence, whatever transient state the per-descriptor
  // session-closed dispatches leave.
  expect(probeRef.api?.sessions.length).toBe(2);
});

// Round-8 MAJOR: a repeat open at a route whose OLDER session already
// resolved the same rrId must present the NEWEST conversation (D4b
// last-wins post-resolution) — find-first would re-present the old one
// and strand the new session at its own route.
it("IT-CONSOLE-POPOVER-052 [D4b]: a repeat open after rrId resolution presents the NEWEST session at the route", async () => {
  const { rerender } = renderHost({ withSeat: true, mountedRouteSessionId: "rr-dup" });
  await waitFor(() => expect(document.querySelector(".kn-surface-owners")?.getAttribute("data-prepared")).toBe("true"));
  await openSession("first open");
  const first = sessionIdOf(0);
  act(() => bump(first, { rrId: "rr-dup" }));
  await waitFor(() => expect(document.querySelector(".kn-surface-owners")?.getAttribute("data-presented")).toBe(first));
  await openSession("second open");
  const second = sessionIdOf(1);
  expect(second).not.toBe(first);
  // The second session attaches while unresolved...
  await waitFor(() => expect(document.querySelector(".kn-surface-owners")?.getAttribute("data-presented")).toBe(second));
  // ...and KEEPS the seat once it resolves the SAME rrId (newest match).
  act(() => bump(second, { rrId: "rr-dup" }));
  await waitFor(() => expect(document.querySelector(".kn-surface-owners")?.getAttribute("data-presented")).toBe(second));
  rerender(
    <InvestigationChatHostProvider scope={SCOPE} mountedRouteSessionId={null} presenter={presenter}>
      <main>console screen beneath the surface</main>
      <ChatSurfacePanelSeat />
      <Probe />
    </InvestigationChatHostProvider>,
  );
  rerender(
    <InvestigationChatHostProvider scope={SCOPE} mountedRouteSessionId="rr-dup" presenter={presenter}>
      <main>console screen beneath the surface</main>
      <ChatSurfacePanelSeat />
      <Probe />
    </InvestigationChatHostProvider>,
  );
  await waitFor(() => expect(document.querySelector(".kn-surface-owners")?.getAttribute("data-presented")).toBe(second));
});

// Round-8 MAJOR: the open-time route is captured BEFORE the key-derivation
// await — an A→B navigation mid-open never attaches case A's session at
// case B's seat (the cross-case guard cannot catch a fresh session with
// no rrId).
it("IT-CONSOLE-POPOVER-053 [ErrB2/AC-6]: a mid-open route change attaches nothing at the destination route", async () => {
  openGate.hold = new Promise<void>((resolve) => { openGate.release = resolve; });
  try {
    const { rerender } = renderHost({ withSeat: true, mountedRouteSessionId: "rr-alpha" });
    await waitFor(() => expect(probeRef.api).not.toBeNull());
    let openPromise: Promise<boolean> | null = null;
    await act(async () => { openPromise = probeRef.api!.openSession("Investigate case rr-alpha"); });
    // Navigate A→B while the open derivation is held.
    rerender(
      <InvestigationChatHostProvider scope={SCOPE} mountedRouteSessionId="rr-beta" presenter={presenter}>
        <main>console screen beneath the surface</main>
        <ChatSurfacePanelSeat />
        <Probe />
      </InvestigationChatHostProvider>,
    );
    act(() => openGate.release!());
    await act(async () => { await openPromise!; });
    // The boolean is only authoritative for the SYNCHRONOUS refusal path
    // (the suite's carried semantics) — the session's commitment is what
    // the cell pins.
    await waitFor(() => expect(probeRef.api?.sessions.length).toBe(1));
    // NOTHING attaches at case B's seat: the session was opened for A.
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 20)); });
    expect(document.querySelector(".kn-chat-panel-seat")?.querySelector('textarea[aria-label="Type your message"]')).toBeNull();
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  } finally {
    openGate.hold = undefined;
    openGate.release = undefined;
  }
});

// Round-8 MINOR: the attach records are keyed by ROUTE — opening at a
// second route never strands the first route's unresolved session.
it("IT-CONSOLE-POPOVER-054 [D4b]: per-route attach records — a second route's open keeps the first route's session attachable on return", async () => {
  const { rerender } = renderHost({ withSeat: true, mountedRouteSessionId: "rr-one" });
  await waitFor(() => expect(document.querySelector(".kn-surface-owners")?.getAttribute("data-prepared")).toBe("true"));
  await openSession("first route open");
  const first = sessionIdOf(0);
  await waitFor(() => expect(document.querySelector(".kn-surface-owners")?.getAttribute("data-presented")).toBe(first));
  // Navigate to route two (session one stays at its route, un-presented).
  rerender(
    <InvestigationChatHostProvider scope={SCOPE} mountedRouteSessionId="rr-two" presenter={presenter}>
      <main>console screen beneath the surface</main>
      <ChatSurfacePanelSeat />
      <Probe />
    </InvestigationChatHostProvider>,
  );
  await openSession("second route open");
  const second = sessionIdOf(1);
  await waitFor(() => expect(document.querySelector(".kn-surface-owners")?.getAttribute("data-presented")).toBe(second));
  // Return to route one: the FIRST session still presents at its seat.
  rerender(
    <InvestigationChatHostProvider scope={SCOPE} mountedRouteSessionId="rr-one" presenter={presenter}>
      <main>console screen beneath the surface</main>
      <ChatSurfacePanelSeat />
      <Probe />
    </InvestigationChatHostProvider>,
  );
  await waitFor(() => expect(document.querySelector(".kn-surface-owners")?.getAttribute("data-presented")).toBe(first));
});

// Round-9/10 NIT: a same-tick DOUBLE open at one route — both records are
// processed in a single committed-open effect run (the derivation gate
// holds both opens until one release), and the ref mirror lags the
// loop's own setPendingRouteAttach calls. The supersede check must see
// the first record's attach via the loop-local justAttached map: BOTH
// empty predecessors close in the chain, leaving exactly the newest.
it("IT-CONSOLE-POPOVER-055 [AU-2/AU-3]: a same-tick double open supersedes each empty predecessor — exactly the newest session remains", async () => {
  renderHost({ withSeat: true, mountedRouteSessionId: "rr-same" });
  await waitFor(() => expect(document.querySelector(".kn-surface-owners")?.getAttribute("data-prepared")).toBe("true"));
  await openSession("first open");
  await waitFor(() => expect(probeRef.api?.sessions.length).toBe(1));
  // Hold BOTH derivations, then release together: both records land in
  // one commit window and one committed-open effect run.
  openGate.hold = new Promise<void>((resolve) => { openGate.release = resolve; });
  try {
    await act(async () => {
      void probeRef.api!.openSession("second open");
      void probeRef.api!.openSession("third open");
      await new Promise((resolve) => setTimeout(resolve, 10));
      openGate.release!();
      await new Promise((resolve) => setTimeout(resolve, 30));
    });
    const sessions = probeRef.api!.sessions.map((s) => s.paneId);
    // The justAttached chain supersedes each empty predecessor in
    // turn: exactly the newest session remains. Without the tracking,
    // only the FIRST committed entry closes (2 sessions remain) —
    // this assertion discriminates the fix.
    expect(sessions.length).toBe(1);
    // Last-wins: the newest session holds the seat.
    const newest = sessions[0];
    await waitFor(() => expect(document.querySelector(".kn-surface-owners")?.getAttribute("data-presented")).toBe(newest));
  } finally {
    openGate.hold = undefined;
    openGate.release = undefined;
  }
});

// CodeRabbit round-11 (Minor, verified): an explicit "Open panel →" for an
// OLDER session re-attaches THAT session even when a newer session shares
// its rrId (rule 5: the window's control presents the session the operator
// chose; newest-match stays the default for ordinary opens).
it("IT-CONSOLE-POPOVER-056 [R5]: Open panel preserves the operator's explicit session across a shared rrId", async () => {
  const { rerender } = renderHost({ withSeat: true, mountedRouteSessionId: "rr-shared" });
  await waitFor(() => expect(document.querySelector(".kn-surface-owners")?.getAttribute("data-prepared")).toBe("true"));
  await openSession("older session");
  const older = sessionIdOf(0);
  act(() => bump(older, { rrId: "rr-shared" }));
  await openSession("newer session");
  const newer = sessionIdOf(1);
  await waitFor(() => expect(probeRef.api?.sessions.length).toBe(2));
  // Leave the route (nothing presents — both fail liveForPopOut), then
  // re-attach the OLDER session through the window's seam.
  rerender(
    <InvestigationChatHostProvider scope={SCOPE} mountedRouteSessionId={null} presenter={presenter}>
      <main>console screen beneath the surface</main>
      <Probe />
    </InvestigationChatHostProvider>,
  );
  act(() => probeRef.api!.popOut(older));
  await waitFor(() => expect(screen.getByRole("dialog")).toBeInTheDocument());
  act(() => probeRef.api!.openPanel(older));
  // The route mounts: the EXPLICIT selection presents the older session,
  // not the newer newest-match.
  rerender(
    <InvestigationChatHostProvider scope={SCOPE} mountedRouteSessionId="rr-shared" presenter={presenter}>
      <main>console screen beneath the surface</main>
      <ChatSurfacePanelSeat />
      <Probe />
    </InvestigationChatHostProvider>,
  );
  await waitFor(() => expect(document.querySelector(".kn-surface-owners")?.getAttribute("data-presented")).toBe(older));
  expect(document.querySelector(".kn-surface-owners")?.getAttribute("data-presented")).not.toBe(newer);
});

// CodeRabbit round-11 (Minor, verified): a WORKSPACE open whose route left
// for a NON-INVESTIGATION screen before commit claims nothing — no seat, no
// popover (only LIST opens may claim the window).
it("IT-CONSOLE-POPOVER-057 [R7]: a mid-open navigation to a non-investigation screen claims no window", async () => {
  openGate.hold = new Promise<void>((resolve) => { openGate.release = resolve; });
  try {
    const { rerender } = renderHost({ withSeat: true, mountedRouteSessionId: "rr-gamma" });
    await waitFor(() => expect(probeRef.api).not.toBeNull());
    await act(async () => {
      void probeRef.api!.openSession("Investigate case rr-gamma");
    });
    // Navigate to a NON-INVESTIGATION screen while the derivation is held.
    rerender(
      <InvestigationChatHostProvider scope={SCOPE} mountedRouteSessionId={null} presenter={presenter}>
        <main>console screen beneath the surface</main>
        <Probe />
      </InvestigationChatHostProvider>,
    );
    act(() => openGate.release!());
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 30)); });
    await waitFor(() => expect(probeRef.api?.sessions.length).toBe(1));
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 20)); });
    // No popover over the unrelated screen; the session stays backgrounded.
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(document.querySelector('textarea[aria-label="Type your message"]')).toBeNull();
  } finally {
    openGate.hold = undefined;
    openGate.release = undefined;
  }
});

// #389 strand 3 (CodeRabbit PR#376 r4987842526, receipted to #389): an
// explicit "Open panel →" selection must NOT survive a LATER workspace open
// for the same route — the open is the operator's latest intent for that
// route. When the newer session resolves the same rrId, the NEWEST session
// presents (by-rrId newest-match), never the stale explicit selection.
// AU-2/AU-3: the panel presents the conversation the operator actually
// started last — attribution of the presented audit trail stays honest.
it("IT-CONSOLE-POPOVER-058 [AU-2/AU-3]: a later workspace open supersedes the route's earlier explicit Open panel selection", async () => {
  const { rerender } = renderHost({ withSeat: true, mountedRouteSessionId: "rr-shared" });
  await waitFor(() => expect(document.querySelector(".kn-surface-owners")?.getAttribute("data-prepared")).toBe("true"));
  // A: opened at the route, then resolves the shared rrId (presents at seat).
  await openSession("older session");
  const older = sessionIdOf(0);
  act(() => bump(older, { rrId: "rr-shared" }));
  // The operator pops A out and explicitly re-attaches it via "Open panel →"
  // (the round-11 selection — cell 056's behavior).
  rerender(
    <InvestigationChatHostProvider scope={SCOPE} mountedRouteSessionId={null} presenter={presenter}>
      <main>console screen beneath the surface</main>
      <Probe />
    </InvestigationChatHostProvider>,
  );
  act(() => probeRef.api!.popOut(older));
  await waitFor(() => expect(screen.getByRole("dialog")).toBeInTheDocument());
  // CodeRabbit #391 (Minor, deterministic clock): the selection stamp and
  // the newer open's entry stamp could land in the same millisecond, and
  // the tie-keeps-selection rule would then present `older` — a flaky
  // failure of the cell's final assertion. Pin the selection's stamp to a
  // fixed EARLY instant so the later open's entry is STRICTLY newer.
  const selectionClock = vi.spyOn(Date, "now").mockReturnValue(Date.now() - 60_000);
  act(() => probeRef.api!.openPanel(older));
  selectionClock.mockRestore();
  rerender(
    <InvestigationChatHostProvider scope={SCOPE} mountedRouteSessionId="rr-shared" presenter={presenter}>
      <main>console screen beneath the surface</main>
      <ChatSurfacePanelSeat />
      <Probe />
    </InvestigationChatHostProvider>,
  );
  await waitFor(() => expect(document.querySelector(".kn-surface-owners")?.getAttribute("data-presented")).toBe(older));
  // The operator now opens a NEW session for the same case at the same
  // workspace (the later intent). When B resolves the SAME rrId, the newest
  // session must present — not A's stale explicit selection.
  await openSession("newer session");
  const newer = sessionIdOf(1);
  await waitFor(() => expect(probeRef.api?.sessions.length).toBe(2));
  act(() => bump(newer, { rrId: "rr-shared" }));
  await waitFor(() => expect(document.querySelector(".kn-surface-owners")?.getAttribute("data-presented")).toBe(newer));
  expect(document.querySelector(".kn-surface-owners")?.getAttribute("data-presented")).not.toBe(older);
});

// #389 strand 3: the supersede guard — an "Open panel →" selection stamped
// AFTER a workspace open's ENTRY (the operator clicked it while the open was
// still uncommitted) is the operator's LATEST intent and SURVIVES the open's
// late commit (strictly-older clearing only; a same-millisecond tie keeps
// the selection). AU-2/AU-3: the presented conversation follows the
// operator's latest action, never derivation latency.
it("IT-CONSOLE-POPOVER-059 [AU-2/AU-3]: an Open panel selection stamped after an open's entry survives that open's commit", async () => {
  const { rerender } = renderHost({ withSeat: true, mountedRouteSessionId: "rr-guard" });
  await waitFor(() => expect(document.querySelector(".kn-surface-owners")?.getAttribute("data-prepared")).toBe("true"));
  try {
    await openSession("older session");
    const older = sessionIdOf(0);
    act(() => bump(older, { rrId: "rr-guard" }));
    // Start a workspace open for the same route; its derivation is HELD, so
    // the record is uncommitted (entry timestamp T1 < the openPanel click).
    openGate.hold = new Promise<void>((resolve) => { openGate.release = resolve; });
    // CodeRabbit PR#396 (inline): retain the open's promise so the release
    // leg can AWAIT the released open completing (inside act) before
    // asserting — never assert while its key derivation is still pending.
    const heldOpenPromise = probeRef.api!.openSession("Investigate case rr-guard");
    await act(async () => { await Promise.resolve(); });
    // While the open is held: leave the route, pop the older session out,
    // and click "Open panel →" for it (stamp T2 > T1), then return.
    rerender(
      <InvestigationChatHostProvider scope={SCOPE} mountedRouteSessionId={null} presenter={presenter}>
        <main>console screen beneath the surface</main>
        <Probe />
      </InvestigationChatHostProvider>,
    );
    act(() => probeRef.api!.popOut(older));
    await waitFor(() => expect(screen.getByRole("dialog")).toBeInTheDocument());
    act(() => probeRef.api!.openPanel(older));
    rerender(
      <InvestigationChatHostProvider scope={SCOPE} mountedRouteSessionId="rr-guard" presenter={presenter}>
        <main>console screen beneath the surface</main>
        <ChatSurfacePanelSeat />
        <Probe />
      </InvestigationChatHostProvider>,
    );
    // Release the held open: its committed-open attach must NOT clear the
    // NEWER explicit selection (the #394 §8 routeSelection gate — an older
    // record losing the supersede attaches nothing). The losing open's own
    // pane is a provably-empty duplicate: it SELF-CLOSES (the #394 §8
    // amendment-3 loser path — honest dedup instead of a rule-10-stranded
    // invisible session), so exactly the selected session remains and the
    // EXPLICIT selection presents — the operator's latest intent.
    await act(async () => {
      openGate.release!();
      await heldOpenPromise;
    });
    expect(probeRef.api?.sessions.length).toBe(1);
    expect(probeRef.api?.sessions[0].paneId).toBe(older);
    await waitFor(() => expect(document.querySelector(".kn-surface-owners")?.getAttribute("data-presented")).toBe(older));
  } finally {
    openGate.hold = undefined;
    openGate.release = undefined;
  }
});

// ---------------------------------------------------------------------------
// #389 strand 1: the pending workspace-open intent's provider-side
// consumption (plan §3.3 DROP/DEFER/HOLD/PROCEED). Control objectives:
// AC-12 (auto-open only on an available, authorized session), AU-2/AU-3
// (the opened conversation follows the operator's navigation).
// ---------------------------------------------------------------------------

it("IT-CONSOLE-POPOVER-060 [AC-12/AU-2/AU-3]: an armed intent at its own route opens exactly one session at the panel seat", async () => {
  const consumed: number[] = [];
  const { rerender } = renderHost({
    withSeat: true,
    mountedRouteSessionId: "rr-intent",
    pendingWorkspaceOpen: { rrId: "rr-intent", token: 1, status: "armed", armedAt: Date.now(), ownerScope: SCOPE },
    onConsumeWorkspaceOpen: (token) => { consumed.push(token); },
  });
  await waitFor(() => expect(probeRef.api?.sessions.length).toBe(1));
  // The opened session attaches at the seat (the committed-open machinery).
  await waitFor(() => expect(document.querySelector(".kn-surface-owners")?.getAttribute("data-presented")).toBe(sessionIdOf(0)));
  expect(consumed).toEqual([1]);
  // Exactly one open — the consumption ran once.
  expect(probeRef.api?.sessions.length).toBe(1);
  rerender(hostTree({ withSeat: true, mountedRouteSessionId: "rr-intent" }));
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 20)); });
  expect(probeRef.api?.sessions.length).toBe(1);
});

it("IT-CONSOLE-POPOVER-061 [AC-12]: an armed intent DROPS when a session already owns the case — never a double-open", async () => {
  const { rerender } = renderHost({ withSeat: true, mountedRouteSessionId: "rr-owned" });
  await waitFor(() => expect(document.querySelector(".kn-surface-owners")?.getAttribute("data-prepared")).toBe("true"));
  // An existing session for this case: opened at the route, then resolved.
  await openSession("Investigate case rr-owned");
  const existing = sessionIdOf(0);
  act(() => bump(existing, { rrId: "rr-owned" }));
  await waitFor(() => expect(document.querySelector(".kn-surface-owners")?.getAttribute("data-presented")).toBe(existing));
  // A later armed intent for the SAME case must DROP — the existing session
  // presents at the seat, never a double-open.
  const consumed: number[] = [];
  rerender(hostTree({
    withSeat: true,
    mountedRouteSessionId: "rr-owned",
    pendingWorkspaceOpen: { rrId: "rr-owned", token: 2, status: "armed", armedAt: Date.now(), ownerScope: SCOPE },
    onConsumeWorkspaceOpen: (token) => { consumed.push(token); },
  }));
  await waitFor(() => expect(consumed).toEqual([2]));
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 30)); });
  expect(probeRef.api?.sessions.length).toBe(1);
  expect(document.querySelector(".kn-surface-owners")?.getAttribute("data-presented")).toBe(existing);
});

it("IT-CONSOLE-POPOVER-062 [AC-12]: an armed intent DROPS when the route carries a LIVE unresolved attach", async () => {
  const consumed: number[] = [];
  const consume = (token: number) => { consumed.push(token); };
  const intent = (token: number) => ({ rrId: "rr-attach", token, status: "armed" as const, armedAt: Date.now(), ownerScope: SCOPE });
  const { rerender } = renderHost({
    withSeat: true,
    mountedRouteSessionId: "rr-attach",
    pendingWorkspaceOpen: intent(3),
    onConsumeWorkspaceOpen: consume,
  });
  // The first intent PROCEEDS — one session, attaching at the seat, still
  // rrId-unresolved (nothing has reported a handle rrId).
  await waitFor(() => expect(probeRef.api?.sessions.length).toBe(1));
  const attached = sessionIdOf(0);
  expect(consumed).toEqual([3]);
  // A second armed intent against the now-attached route must DROP — the
  // existing session presents at the seat, never a double-open.
  rerender(hostTree({
    withSeat: true,
    mountedRouteSessionId: "rr-attach",
    pendingWorkspaceOpen: intent(4),
    onConsumeWorkspaceOpen: consume,
  }));
  await waitFor(() => expect(consumed).toEqual([3, 4]));
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 30)); });
  expect(probeRef.api?.sessions.length).toBe(1);
  expect(document.querySelector(".kn-surface-owners")?.getAttribute("data-presented")).toBe(attached);
});

it("IT-CONSOLE-POPOVER-063 [AC-12]: an armed intent DEFERS on an unresolved session elsewhere, then PROCEEDS at the patience bound", async () => {
  // Phase 1: a case-less session opened route-less claims the window — its
  // handle stays rrId-unresolved forever (the case-less Q&A shape).
  const { rerender } = renderHost({ mountedRouteSessionId: null });
  await waitFor(() => expect(document.querySelector(".kn-surface-owners")?.getAttribute("data-prepared")).toBe("true"));
  await openSession("just asking a question");
  const unresolved = sessionIdOf(0);
  expect(fakeState.handles[unresolved]?.rrId ?? undefined).toBeUndefined();
  // Phase 2: arm an intent for another case whose route now mounts. The
  // unresolved handle forces DEFER; armedAt far in the past makes the
  // one-shot patience timer fire ~immediately → PROCEED opens at the seat.
  const consumed: number[] = [];
  rerender(hostTree({
    withSeat: true,
    mountedRouteSessionId: "rr-other",
    pendingWorkspaceOpen: { rrId: "rr-other", token: 6, status: "armed", armedAt: Date.now() - 60_000, ownerScope: SCOPE },
    onConsumeWorkspaceOpen: (token) => { consumed.push(token); },
  }));
  await waitFor(() => expect(consumed).toEqual([6]));
  await waitFor(() => expect(probeRef.api?.sessions.length).toBe(2));
  expect(document.querySelector(".kn-surface-owners")?.getAttribute("data-presented")).toBe(sessionIdOf(1));
});

it("IT-CONSOLE-POPOVER-064 [AC-12]: an armed intent whose route is NOT mounted HOLDS — nothing opens until arrival", async () => {
  const consumed: number[] = [];
  renderHost({
    mountedRouteSessionId: null,
    pendingWorkspaceOpen: { rrId: "rr-held", token: 7, status: "armed", armedAt: Date.now(), ownerScope: SCOPE },
    onConsumeWorkspaceOpen: (token) => { consumed.push(token); },
  });
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 30)); });
  expect(consumed).toEqual([]);
  expect(probeRef.api?.sessions.length).toBe(0);
});

it("IT-CONSOLE-POPOVER-066 [AC-12]: a DEFERRED intent whose unresolved session closes mid-defer re-evaluates the table — never silently consumed", async () => {
  // Phase 1: a case-less session opened route-less (unresolved, unattached).
  const { rerender } = renderHost({ mountedRouteSessionId: null });
  await waitFor(() => expect(document.querySelector(".kn-surface-owners")?.getAttribute("data-prepared")).toBe("true"));
  await openSession("just asking a question");
  const unresolved = sessionIdOf(0);
  // Phase 2: arm an intent at another case's route — DEFER (unresolved
  // handle exists; armedAt NOW so the 15s patience has NOT elapsed).
  const consumed: number[] = [];
  rerender(hostTree({
    withSeat: true,
    mountedRouteSessionId: "rr-middefer",
    pendingWorkspaceOpen: { rrId: "rr-middefer", token: 9, status: "armed", armedAt: Date.now(), ownerScope: SCOPE },
    onConsumeWorkspaceOpen: (token) => { consumed.push(token); },
  }));
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 20)); });
  // Still deferred: nothing consumed, nothing opened.
  expect(consumed).toEqual([]);
  expect(probeRef.api?.sessions.length).toBe(1);
  // Phase 3: the unresolved session CLOSES mid-defer — the unresolved-set
  // dep flips, the table re-evaluates, and with no DROP condition and no
  // unresolved handle left, PROCEED opens exactly one session at the seat.
  act(() => probeRef.api!.closeSession(unresolved));
  await waitFor(() => expect(consumed).toEqual([9]));
  await waitFor(() => expect(probeRef.api?.sessions.length).toBe(1));
  expect(document.querySelector(".kn-surface-owners")?.getAttribute("data-presented")).toBe(sessionIdOf(0));
});

it("IT-CONSOLE-POPOVER-065 [AU-2/AU-3]: StrictMode double-invocation opens exactly once (the token ref-claim)", async () => {
  const consumed: number[] = [];
  render(
    <React.StrictMode>
      <InvestigationChatHostProvider
        scope={SCOPE}
        mountedRouteSessionId="rr-strict"
        presenter={presenter}
        pendingWorkspaceOpen={{ rrId: "rr-strict", token: 8, status: "armed", armedAt: Date.now(), ownerScope: SCOPE }}
        onConsumeWorkspaceOpen={(token) => { consumed.push(token); }}
      >
        <main>console screen beneath the surface</main>
        <ChatSurfacePanelSeat />
        <Probe />
      </InvestigationChatHostProvider>
    </React.StrictMode>,
  );
  await waitFor(() => expect(probeRef.api?.sessions.length).toBe(1));
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 40)); });
  expect(probeRef.api?.sessions.length).toBe(1);
  expect(consumed).toEqual([8]);
});

// #394 latent-Minor fix (architecture review): a slow key derivation must
// not lose the committed-open handoff. The open's prune window starts at
// ENQUEUE (post-derivation), not at open ENTRY — an ADMITTED session whose
// derivation consumed more than the 2s descriptor-visibility window still
// attaches at the seat. Pre-fix, the entry-stamped record was dead on
// arrival whenever an unrelated descriptor commit ran the effect in the
// pre-commit window (a production-only interleaving — React batching
// closes it under this harness, so this cell is a regression PIN of the
// attach contract, not a RED-discriminating cell; the fix removes the race
// by construction). AU-2/AU-3: the panel presents the conversation the
// operator opened.
it("IT-CONSOLE-POPOVER-067 [AU-2/AU-3]: an open whose derivation exceeds the 2s window still attaches at the seat", async () => {
  const { rerender } = renderHost({ withSeat: true, mountedRouteSessionId: "rr-slow" });
  await waitFor(() => expect(document.querySelector(".kn-surface-owners")?.getAttribute("data-prepared")).toBe("true"));
  try {
    // Hold the open's key derivation; start the open (uncommitted).
    openGate.hold = new Promise<void>((resolve) => { openGate.release = resolve; });
    await act(async () => {
      void probeRef.api!.openSession("Investigate case rr-slow");
    });
    // Derivation outlasts the window: advance the clock past 2s from ENTRY.
    const entryClock = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 3_000);
    act(() => openGate.release!());
    // The descriptor admits; the committed-open effect must STILL attach the
    // record (window measured from enqueue — now ≈ entry+3000) and present
    // the new session at the seat, never drop the handoff.
    await waitFor(() => expect(probeRef.api?.sessions.length).toBe(1));
    await waitFor(() => expect(document.querySelector(".kn-surface-owners")?.getAttribute("data-presented")).toBe(sessionIdOf(0)));
    entryClock.mockRestore();
    // The route's attach entry stands (rule 3 recovery shape): a rerender at
    // the route keeps presenting the attached session.
    rerender(hostTree({ withSeat: true, mountedRouteSessionId: "rr-slow" }));
    await waitFor(() => expect(document.querySelector(".kn-surface-owners")?.getAttribute("data-presented")).toBe(sessionIdOf(0)));
  } finally {
    openGate.hold = undefined;
    openGate.release = undefined;
  }
});

// #392 CodeRabbit arch finding (r4993674295 companion): consumption binds to
// the authenticated lifecycle that REQUESTED the intent. The bridge slot
// survives a keyed provider replacement (principal/session/source swap
// without a sign-out event) — a successor owner must never consume a
// predecessor's armed intent. AC-12.
it("IT-CONSOLE-POPOVER-068 [AC-12]: an intent stamped with a DIFFERENT owner scope is consumed-and-dropped — never opened by a successor owner", async () => {
  const consumed: number[] = [];
  renderHost({
    withSeat: true,
    mountedRouteSessionId: "rr-foreign",
    pendingWorkspaceOpen: {
      rrId: "rr-foreign", token: 11, status: "armed", armedAt: Date.now(),
      // Stamped by a DIFFERENT owner (the predecessor's scope).
      ownerScope: { source: "https://af-surface.example", principal: "issuer\u0000jane", session: "sess-surface-b" },
    },
    onConsumeWorkspaceOpen: (token) => { consumed.push(token); },
  });
  // Dropped at consumption (token claimed, intent cleared) — never opened.
  await waitFor(() => expect(consumed).toEqual([11]));
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 30)); });
  expect(probeRef.api?.sessions.length).toBe(0);
});

// #392 CodeRabbit round-2 (r4994031540): consumption waits for INITIAL
// RESTORATION. An intent armed while scope-key derivation is in flight must
// not open a fresh session before the restored same-case descriptor is
// admitted — the DROP branch then reuses the restored session (its rrId
// reports through the DEFER window). Pre-fix: two sessions for one case.
// AC-12/AU-2/AU-3.
it("IT-CONSOLE-POPOVER-069 [AC-12/AU-2/AU-3]: an intent armed during restoration waits, then reuses the restored session — exactly one session", async () => {
  const consumed: number[] = [];
  // A SAVED drawer for this case exists: restoration will admit a same-case
  // session once derivation resolves (the duplicate scenario's premise).
  await seedDrawer(SCOPE, "rr-restore");
  // Hold the INITIAL RESTORATION's scope-key derivation (restoreGate gates
  // deriveChatHistoryScopeKeys — the restore path; openSession's own key
  // derivation stays fast so a wrong early PROCEED admits immediately).
  restoreGate.hold = new Promise<void>((resolve) => { restoreGate.release = resolve; });
  const { rerender } = renderHost({
    withSeat: true,
    mountedRouteSessionId: "rr-restore",
    pendingWorkspaceOpen: { rrId: "rr-restore", token: 21, status: "armed", armedAt: Date.now(), ownerScope: SCOPE },
    onConsumeWorkspaceOpen: (token) => { consumed.push(token); },
  });
  try {
    // While derivation is held, the intent must NOT open anything.
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 30)); });
    expect(probeRef.api?.sessions.length).toBe(0);
    // Derivation resolves: restoration commits, then consumption runs and
    // DEFERs on the restored-but-unreported session (never a second open).
    act(() => restoreGate.release!());
    await waitFor(() => expect(probeRef.api?.sessions.length).toBe(1));
    // The restored session's rrId reports: the intent DROPs (the existing
    // session owns the case) — consumed, and still exactly one session.
    act(() => bump(sessionIdOf(0), { rrId: "rr-restore" }));
    await waitFor(() => expect(consumed).toEqual([21]));
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 30)); });
    expect(probeRef.api?.sessions.length).toBe(1);
    rerender(hostTree({ withSeat: true, mountedRouteSessionId: "rr-restore" }));
    expect(probeRef.api?.sessions.length).toBe(1);
  } finally {
    restoreGate.hold = undefined;
    restoreGate.release = undefined;
  }
});

// #392 CodeRabbit round-2 (r4994031548 + arch stale-approval): route
// departure DEMOTES an armed intent. A dedicated route-keyed effect calls
// onResetWorkspaceOpen for any armed intent whose rrId is not the mounted
// route — an armed verdict never survives a departure to fire on return
// before the fresh workspace read re-authorizes it. AC-12.
it("IT-CONSOLE-POPOVER-070 [AC-12]: route departure demotes the armed intent to requested — it never re-fires on arrival without re-authorization", async () => {
  const consumed: number[] = [];
  const resets: string[] = [];
  const { rerender } = renderHost({
    withSeat: true,
    mountedRouteSessionId: "rr-depart",
    pendingWorkspaceOpen: { rrId: "rr-depart", token: 22, status: "armed", armedAt: Date.now() - 60_000, ownerScope: SCOPE },
    onConsumeWorkspaceOpen: (token) => { consumed.push(token); },
    onResetWorkspaceOpen: (rrId) => { resets.push(rrId); },
  });
  // At its own route it opens (expired patience ⇒ PROCEED) — no reset.
  await waitFor(() => expect(probeRef.api?.sessions.length).toBe(1));
  expect(resets).toEqual([]);
  // A NEW intent armed at another case, then the route departs: the
  // dedicated effect demotes it the moment the route flips.
  rerender(hostTree({
    withSeat: true,
    mountedRouteSessionId: "rr-elsewhere",
    pendingWorkspaceOpen: { rrId: "rr-depart2", token: 23, status: "armed", armedAt: Date.now() - 60_000, ownerScope: SCOPE },
    onConsumeWorkspaceOpen: (token) => { consumed.push(token); },
    onResetWorkspaceOpen: (rrId) => { resets.push(rrId); },
  }));
  await waitFor(() => expect(resets).toEqual(["rr-depart2"]));
  // Demoted (requested) intents never open — even well past the old bound.
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 30)); });
  expect(probeRef.api?.sessions.length).toBe(1);
  expect(consumed).toEqual([22]);
  // Resolve the first session's rrId so it no longer blocks the return leg
  // through the DEFER branch (the unresolved-descriptor deferral).
  act(() => bump(sessionIdOf(0), { rrId: "rr-depart" }));
  // The RETURN leg (#392 round-2 synthesis row 6): the settle re-arms the
  // SAME token (fresh armedAt) once the returning operator's workspace read
  // re-authorizes it — and only then does it open: exactly one more session,
  // consumed exactly once.
  rerender(hostTree({
    withSeat: true,
    mountedRouteSessionId: "rr-depart2",
    pendingWorkspaceOpen: { rrId: "rr-depart2", token: 23, status: "armed", armedAt: Date.now(), ownerScope: SCOPE },
    onConsumeWorkspaceOpen: (token) => { consumed.push(token); },
    onResetWorkspaceOpen: (rrId) => { resets.push(rrId); },
  }));
  await waitFor(() => expect(probeRef.api?.sessions.length).toBe(2));
  await waitFor(() => expect(consumed).toEqual([22, 23]));
  expect(resets).toEqual(["rr-depart2"]);
});

// ---------------------------------------------------------------------------
// #394 §8 (Minor · reliability): reverse-order attach discards a newer pane's
// unsent draft. After the host claims a list intent, the workspace's explicit
// Open-in-panel action can attach FIRST; when the older automatic open's
// commit lands afterward, the D4b supersede loop closed the NEWER unresolved
// pane and replaced its attachment — the emptiness check protects
// sent/restored content but not a typed draft. The fix: newest-initiating-
// action-wins — the supersede closes/replaces only when the committing
// record is STRICTLY newer than the incumbent attach (recordedAt, tiebroken
// by the open's entrySeq); an OLDER record's commit attaches nothing,
// self-closes its own provably-empty pane, and leaves the newer pane's
// draft intact. (Cell ID note: the plan of record names this cell
// POPOVER-068/069; those IDs were already taken on main, so this slice uses
// the next free IDs, 071/072.)
// ---------------------------------------------------------------------------

// RED cell (plan amendment 8, entry-order shape): open A's key derivation is
// HELD at the module openGate (A consumes the held promise); open B flows
// normally (B commits, attaches at the seat); the operator types an unsent
// draft into B's composer; releasing A's held promise makes A's record
// commit LAST with the OLDER entry stamp. Pre-fix: A's commit closed B
// (empty by the guard — a typed draft is not protected) and stole the
// attach. Post-fix: B survives and presents at the seat with its draft
// intact; A self-closes as the empty duplicate. Control objectives:
// AU-2/AU-3 (the presented conversation follows the operator's latest
// action), CC6.1 (fail-closed honesty of the dedup).
it("IT-CONSOLE-POPOVER-071 [AU-2/AU-3/CC6.1]: an OLDER open committing after a newer attach loses — the newer pane keeps its unsent draft; the older empty pane self-closes", async () => {
  // Deterministic entry stamps (the 059 cell's clock pattern): A's entry
  // stamp precedes B's even on a fast machine; a same-millisecond tie falls
  // to the entrySeq tiebreak, which also orders A older.
  let clock = 1_700_000_000_000;
  const clockSpy = vi.spyOn(Date, "now").mockImplementation(() => (clock += 1));
  try {
    renderHost({ withSeat: true, mountedRouteSessionId: "rr-attach" });
    await waitFor(() => expect(document.querySelector(".kn-surface-owners")?.getAttribute("data-prepared")).toBe("true"));
    // Open A (the older automatic open): its derivation is HELD, so its
    // record stays uncommitted (entry stamp T_A, captured at entry).
    openGate.hold = new Promise<void>((resolve) => { openGate.release = resolve; });
    const aOpenPromise = probeRef.api!.openSession("Investigate case rr-attach");
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 10)); });
    // Ungate so open B flows normally (each openSession reads openGate.hold
    // at derive time — A keeps waiting on the promise it already consumed).
    // B commits FIRST and attaches at the seat: the operator's latest action
    // at this route.
    openGate.hold = undefined;
    await act(async () => {
      void probeRef.api!.openSession("Investigate case rr-attach");
      await new Promise((resolve) => setTimeout(resolve, 30));
    });
    await waitFor(() => expect(probeRef.api?.sessions.length).toBe(1));
    const b = sessionIdOf(0);
    await waitFor(() => expect(document.querySelector(".kn-surface-owners")?.getAttribute("data-presented")).toBe(b));
    // The operator types an UNSENT draft into B's composer — invisible to
    // the host's emptiness proof, exactly the content the finding says an
    // older action's late commit must not discard.
    fireEvent.change(screen.getByLabelText("Type your message"), { target: { value: "unsent draft in the newer pane" } });
    // Release A's held derivation: A's record commits LAST with the OLDER
    // stamp. Pre-fix: B closed, attach stolen. Post-fix: A loses the
    // supersede, self-closes as the empty duplicate, B keeps the seat.
    // (Clock-spy note: the mocked clock advances 1ms per Date.now() call,
    // so the 2s record-prune window measures call count here — currently
    // bounded; no polling loops call Date.now in these paths.)
    act(() => openGate.release!());
    await act(async () => { await aOpenPromise; });
    await waitFor(() => expect(probeRef.api!.sessions.map((s) => s.paneId)).toEqual([b]));
    await waitFor(() => expect(document.querySelector(".kn-surface-owners")?.getAttribute("data-presented")).toBe(b));
    // Single-composer dependency: the window is closed in this scenario, so
    // the seat's composer is the only mounted one — getByLabelText throws
    // loudly if that ever changes (a test invariant, not a product guarantee).
    expect(screen.getByLabelText("Type your message")).toHaveValue("unsent draft in the newer pane");
  } finally {
    clockSpy.mockRestore();
    openGate.hold = undefined;
    openGate.release = undefined;
  }
});

// Pinning cell (plan amendment 8): two UNGATED opens at the same route, B
// entered after A — B (the newer initiating action) closes A (older,
// provably empty) and takes the seat. Pins the owner-ratified D4b
// explicit-vs-explicit commit-order supersede under the new strictly-newer
// comparison — insurance against regressing it (the typed-draft residual
// for overlapping explicit opens stands, owner-ratified). Control
// objectives: AU-2/AU-3, CC6.1.
it("IT-CONSOLE-POPOVER-072 [AU-2/AU-3/CC6.1]: a NEWER open still supersedes an older empty attach — newest-initiating-action-wins keeps the ratified D4b shape", async () => {
  let clock = 1_700_000_100_000;
  const clockSpy = vi.spyOn(Date, "now").mockImplementation(() => (clock += 1));
  try {
    renderHost({ withSeat: true, mountedRouteSessionId: "rr-pin" });
    await waitFor(() => expect(document.querySelector(".kn-surface-owners")?.getAttribute("data-prepared")).toBe("true"));
    await openSession("first open");
    const a = sessionIdOf(0);
    await openSession("second open");
    // B (newer) supersedes A (older, provably empty): A closes, B takes the
    // seat — so exactly one session remains and it is NOT the first one.
    await waitFor(() => expect(probeRef.api?.sessions.length).toBe(1));
    const b = probeRef.api!.sessions[0].paneId;
    expect(b).not.toBe(a);
    await waitFor(() => expect(probeRef.api?.sessions.map((s) => s.paneId)).toEqual([b]));
    await waitFor(() => expect(document.querySelector(".kn-surface-owners")?.getAttribute("data-presented")).toBe(b));
  } finally {
    clockSpy.mockRestore();
  }
});

// CodeRabbit PR#396 (architecture, trivial — verified): a RETIRED attach
// entry must not veto an admitted older open. If the incumbent pane's
// removal and the older record's descriptor admission land in ONE commit,
// the cleanup effect only QUEUES deletion of the incumbent's stamp while
// the committed-open loop still reads it through the ref mirror — the
// retired stamp makes the older record a "loser", it self-closes as an
// empty duplicate, and the handoff is lost (no retry; the seat empties).
// The fix: an incumbent or selection only vetoes while its pane is LIVE
// (and, for selections, its rrId still matches the route) — a dead
// incumbent is no incumbent. Control objectives: CC6.1 (fail-closed
// honesty — the dedup never discards an admitted pane on a retired
// stamp), AU-2/AU-3 (the handoff follows the operator's actions).
it("IT-CONSOLE-POPOVER-073 [CC6.1/AU-2/AU-3]: a retired attach entry cannot veto an admitted older open — the close-and-release handoff survives", async () => {
  let clock = 1_700_000_200_000;
  const clockSpy = vi.spyOn(Date, "now").mockImplementation(() => (clock += 1));
  try {
    renderHost({ withSeat: true, mountedRouteSessionId: "rr-retired" });
    await waitFor(() => expect(document.querySelector(".kn-surface-owners")?.getAttribute("data-prepared")).toBe("true"));
    // Open A (the OLDER entry stamp): its derivation is HELD.
    openGate.hold = new Promise<void>((resolve) => { openGate.release = resolve; });
    const aOpenPromise = probeRef.api!.openSession("Investigate case rr-retired");
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 10)); });
    // Open B (NEWER): commits and attaches at the seat.
    openGate.hold = undefined;
    await act(async () => {
      void probeRef.api!.openSession("Investigate case rr-retired");
      await new Promise((resolve) => setTimeout(resolve, 30));
    });
    const b = sessionIdOf(0);
    await waitFor(() => expect(document.querySelector(".kn-surface-owners")?.getAttribute("data-presented")).toBe(b));
    // Close B and release A together: when both updates batch into ONE
    // commit, the committed-open loop reads B's RETIRED stamp (the cleanup
    // only queued its deletion). Pre-fix the stamp vetoes A, A self-closes,
    // and the handoff is lost (zero sessions, empty seat).
    await act(async () => {
      probeRef.api!.closeSession(b);
      openGate.release!();
      await aOpenPromise;
      await new Promise((resolve) => setTimeout(resolve, 30));
    });
    // Post-fix: A's admission survives the retired entry; A attaches at
    // the seat (a live successor, not a discarded duplicate).
    await waitFor(() => expect(probeRef.api?.sessions.length).toBe(1));
    const a = probeRef.api!.sessions[0].paneId;
    await waitFor(() => expect(document.querySelector(".kn-surface-owners")?.getAttribute("data-presented")).toBe(a));
  } finally {
    clockSpy.mockRestore();
    openGate.hold = undefined;
    openGate.release = undefined;
  }
});

// the host's PRESENTED-session sign-out projection — the banner
// chip's handle source in the dock topology (decision C: active pane only).
// Control objectives: FedRAMP AC-12, SC-7; OWASP ASVS V3.3.
it("IT-CONSOLE-SURFACE-403-001 [AC-12; ASVS V3.3]: the host projects the PRESENTED session's sign-out — isolated to the presenting pane, always the LATEST closure, and the fence takes the projection away", async () => {
  await openSessionOnFreshHost("sign-out projection");
  const firstPaneId = sessionIdOf(0);
  // A SECOND session claims the window (session-opened): the presented pane
  // is the newest; the first stays backgrounded with its own handle — the
  // isolation assertion below discriminates against a broadcast dispatch.
  await openSession("second session");
  await waitFor(() => expect(probeRef.api?.sessions.length).toBe(2));
  const paneId = sessionIdOf(1);
  await waitFor(() => expect(probeRef.api?.signOut).not.toBeNull());
  act(() => { probeRef.api!.signOut!({ preventDefault: () => {} } as unknown as React.MouseEvent<HTMLAnchorElement>); });
  // The click lands on the PRESENTING pane's handle only (pane isolation).
  await waitFor(() => expect((fakeState.handles[paneId] as { signOutCalls?: number }).signOutCalls).toBe(1));
  // The counter closure only writes when INVOKED, so an undefined entry
  // proves the backgrounded pane's handle never fired (broadcast dispatch
  // would leave signOutCalls: 1 here).
  expect((fakeState.handles[firstPaneId] as { signOutCalls?: number } | undefined)?.signOutCalls).toBeUndefined();
  // LATEST-closure discipline (the abandon seam's class): a re-reported
  // handle must replace the projected closure, never stay dedupe-pinned.
  // The pre-bump projection is captured first; the waitFor compares CLOSURE
  // IDENTITY (not.toBe) — a visual-change bump (rrId) forces the memo to
  // recompute.
  const preBumpProjection = probeRef.api?.signOut;
  let replacementCalls = 0;
  act(() => bump(paneId, { signOut: () => { replacementCalls += 1; }, rrId: "rr-signout-projection" } as Partial<PaneOwnerHandle>));
  await waitFor(() => expect(probeRef.api?.signOut).not.toBe(preBumpProjection));
  act(() => { probeRef.api!.signOut!({ preventDefault: () => {} } as unknown as React.MouseEvent<HTMLAnchorElement>); });
  expect((fakeState.handles[paneId] as { signOutCalls?: number }).signOutCalls).toBe(1); // the ORIGINAL counter did not advance
  await waitFor(() => expect(replacementCalls).toBe(1));
  expect((fakeState.handles[firstPaneId] as { signOutCalls?: number } | undefined)?.signOutCalls).toBeUndefined();
  // The DEDUPE path — the case the ref discipline exists for: a re-report
  // with IDENTICAL visual fields does NOT recompute the projection (the
  // memo deps are visual-only), so the SAME dispatcher object must reach
  // the LATEST closure by reading the ref at CALL time. A memo-time
  // capture would dispatch the stale replacement here.
  const postReplacementProjection = probeRef.api?.signOut;
  let dedupeReplacementCalls = 0;
  act(() => bump(paneId, { signOut: () => { dedupeReplacementCalls += 1; } } as Partial<PaneOwnerHandle>));
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
  // No visual change: the projection identity is UNCHANGED by design.
  expect(probeRef.api?.signOut).toBe(postReplacementProjection);
  act(() => { probeRef.api!.signOut!({ preventDefault: () => {} } as unknown as React.MouseEvent<HTMLAnchorElement>); });
  await waitFor(() => expect(dedupeReplacementCalls).toBe(1));
  expect((fakeState.handles[paneId] as { signOutCalls?: number }).signOutCalls).toBe(1); // still the original's count
  // A sign-out fence (surfaceFenced) must project null: after the fence the
  // chip's auth-lifecycle fallback owns the click, never a stale handle.
  act(() => notifyAuthLifecycleChanged("signout-started"));
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 20)); });
  expect(probeRef.api?.signOut).toBeNull();
});

it("IT-CONSOLE-SURFACE-403-005 [AC-12; WCAG 1.3.1/4.1.2]: a FAILED banner sign-out surfaces the PAGE-LEVEL notice — visible even with the presenter hidden — and success sets none", async () => {
  // The failure signal is preventDefault (the pane's cleanup failure or
  // the commit-gap refusal); the presenter may be hidden (collapsed
  // popover), so the host's notice — not pane-local state — carries the
  // explanation.
  await openSessionOnFreshHost("failure notice");
  const paneId = sessionIdOf(0);
  await waitFor(() => expect(probeRef.api?.signOut).not.toBeNull());
  // FAILURE arm: the pane's handle preventDefaults (storage-denied class).
  act(() => bump(paneId, { signOut: (event: { defaultPrevented?: boolean; preventDefault: () => void }) => { event.preventDefault(); event.defaultPrevented = true; }, rrId: "rr-failure-notice" } as Partial<PaneOwnerHandle>));
  const failingClick = { defaultPrevented: false, preventDefault: vi.fn(() => { failingClick.defaultPrevented = true; }) } as unknown as React.MouseEvent<HTMLAnchorElement>;
  act(() => { probeRef.api!.signOut!(failingClick); });
  await waitFor(() => expect(screen.getByText(/sign-out did not complete/i)).toBeVisible());
  // The notice is dismissible (manual reset — no auto-clear).
  const dismissed = screen.getAllByRole("button", { name: /dismiss/i }).find((button) => button.textContent === "Dismiss");
  expect(dismissed).toBeDefined();
  fireEvent.click(dismissed!);
  await waitFor(() => expect(screen.queryByText(/sign-out did not complete/i)).toBeNull());
  // SUCCESS arm: no preventDefault, no notice.
  await act(async () => { await openSession("success sets no notice"); });
  const secondPane = sessionIdOf(1);
  await waitFor(() => expect(probeRef.api?.signOut).not.toBeNull());
  const successClick = { defaultPrevented: false, preventDefault: vi.fn() } as unknown as React.MouseEvent<HTMLAnchorElement>;
  act(() => { probeRef.api!.signOut!(successClick); });
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
  expect(screen.queryByText(/sign-out did not complete/i)).toBeNull();
  expect(successClick.preventDefault).not.toHaveBeenCalled();
  expect(secondPane).toBeTruthy();
});

it("IT-CONSOLE-SURFACE-403-002 [AC-12]: with nothing presenting the projection is null — an unpresented handle never leaks to the banner", async () => {
  renderHost();
  await waitFor(() => expect(probeRef.api).not.toBeNull());
  expect(probeRef.api?.signOut).toBeNull();
});

it("IT-CONSOLE-SURFACE-403-003 [AC-12; ASVS V3.3]: before the presented session's first handle report the projection is NULL — the chip's fallback owns the click, never a silent no-op", async () => {
  // The pre-report window: presentedPaneId is non-null the moment the
  // session-open transition commits, but no owner handle exists yet. A
  // no-handle dispatcher there would swallow the click while the anchor
  // still navigates — no sweep, no tombstone, no fence. Null is the honest
  // projection: the chip's documented auth-lifecycle fallback owns it.
  let reportNow: (() => void) | null = null;
  const GatedOwnerHost: ChatSurfacePresenterComponents["OwnerHost"] = ({ paneId, active, onHandle, children }) => {
    useEffect(() => {
      if (!active) return;
      reportNow = () => onHandle(paneId, {
        phase: undefined,
        rrId: undefined,
        streaming: false,
        lastAgentText: undefined,
        restored: false,
        hasUserContent: false,
        abandon: () => {},
        signOut: () => {},
      });
      return () => { if (reportNow) reportNow = null; };
    }, [paneId, active, onHandle]);
    return <div data-fake-owner={paneId}>{children}</div>;
  };
  render(
    <InvestigationChatHostProvider presenter={{ OwnerHost: GatedOwnerHost, Presenter: () => null }}>
      <Probe />
    </InvestigationChatHostProvider>,
  );
  await act(async () => { await probeRef.api!.openSession("pre-report window"); });
  await waitFor(() => expect(probeRef.api?.sessions.length).toBeGreaterThan(0));
  expect(probeRef.api?.signOut).toBeNull();
  act(() => reportNow!());
  await waitFor(() => expect(probeRef.api?.signOut).not.toBeNull());
});

it("IT-CONSOLE-SURFACE-403-004 [AC-12; ASVS V3.3]: a click landing in the close COMMIT GAP refuses navigation — never a silent unfenced navigate", async () => {
  // The window: closeSession deletes the signOutRef entry synchronously
  // while the projection recomputes only at commit. The pre-close
  // dispatcher therefore reads a deleted entry at call time — the guard
  // must preventDefault so the anchor cannot navigate with no local sweep.
  await openSessionOnFreshHost("commit gap");
  const paneId = sessionIdOf(0);
  await waitFor(() => expect(probeRef.api?.signOut).not.toBeNull());
  const dispatcher = probeRef.api!.signOut!;
  const click = { preventDefault: vi.fn() } as unknown as React.MouseEvent<HTMLAnchorElement>;
  // act-batched, pre-commit: closeSession's state writes flush only at the
  // act boundary, so the dispatcher (inside the same batch) reads the
  // already-deleted ref entry against not-yet-committed state.
  act(() => {
    probeRef.api!.closeSession(paneId);
    dispatcher(click);
  });
  expect(click.preventDefault).toHaveBeenCalled();
  // After the commit the projection is null again — the fallback owns it.
  await waitFor(() => expect(probeRef.api?.signOut).toBeNull());
});
