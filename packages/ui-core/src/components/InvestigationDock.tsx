import React, {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import {
  addChatHistoryFence,
  createChatHistoryStore,
  deriveChatHistoryKeys,
  deriveChatHistoryScopeKeys,
  discoverMostRecentDrawer,
  sweepExpiredChatHistory,
  sweepScopedChatHistory,
  sweepStalePartitions,
  type ChatHistoryScope,
  type RestoredChatHistory,
} from "../lib/chat-history-store";
import {
  activatePane,
  closePane,
  createPaneRegistryState,
  generateConversationId,
  minimizeActivePane,
  openPane,
  projectPaneSnippet,
  type PaneRegistryState,
  type PaneSnippet,
} from "../lib/investigation-pane-registry";
import { ChatPresenter, PaneChatOwnerHost, type ChatOwnerHistory, type PaneOwnerHandle } from "./ChatContainer";

/**
 * #358 — the investigation dock (ADR-014). `shell.investigation-dock` is a
 * NEW console surface: a bottom-anchored overlay available on every screen,
 * with ONE active chat panel, minimized dock entries, and a bottom-right
 * FAB entry point. It replaces the single-investigation page in this
 * unreleased product; there is no dual mode and no feature flag.
 *
 * Greenfield presentation (ADR-014 §0): the dock's composition is new
 * (`kn-dock-*`), composing the UNCHANGED control-bearing internals
 * (useChatOwner semantics, #167 drawer store, #340 abandonment, M-7
 * fencing). Every pane keeps its own always-mounted owner host; only the
 * active pane mounts the presenter.
 */

/** Prepared per-pane persistence + identity (ADR-014 §2: one drawer per pane). */
interface PaneDescriptor {
  paneId: string;
  label: string;
  history: ChatOwnerHistory;
}

/** Review finding 3: registry and descriptors transition atomically. */
interface DockState {
  registry: PaneRegistryState;
  descriptors: PaneDescriptor[];
}

export interface InvestigationDockProps {
  /** Verified scope (#167); absent = page-memory-only panes (D2). */
  scope?: ChatHistoryScope;
  /**
   * Presentation-only cap precondition (ADR-014 §6). The backend's per-user
   * session cap is the authority; null disables the client-side refusal and
   * the honest blocked-open message renders from the open-attempt error path.
   */
  maxPanes?: number | null;
  /** The console screens the dock overlays. */
  children?: ReactNode;
}

const PANE_MIN_VH = 24;
const PANE_MAX_VH = 75;
const PANE_DEFAULT_VH = 40;
/** Short-viewport floor (E2E-175-011, 200% zoom at 720x360): the chat's
 * usable minimum (header + composer + a sliver of transcript) is ~260px —
 * 40vh of a 360px viewport is 144px, which would clip the composer below
 * the pane. The floor respects the 75vh cap. */
const PANE_MIN_PX = 260;
/** The pane height expression shared by the pane and the FAB offset. */
const paneHeightExpr = (paneHeightVh: number) => `min(max(${paneHeightVh}vh, ${PANE_MIN_PX}px), ${PANE_MAX_VH}vh)`;
const RESIZE_STEP_VH = 5;
const DEGRADED_STORAGE_NOTICE = "Browser storage is unavailable: this conversation is not being saved and will not restore on reload.";

export function InvestigationDockProvider({ scope, maxPanes = null, children }: InvestigationDockProps) {
  // Review finding 3: ONE atomic state object — the registry transition and
  // the descriptor list can never diverge (an orphaned descriptor with no
  // registry entry would render an entry whose activate/close throws).
  const [dockState, setDockState] = useState<DockState>(() => ({
    registry: createPaneRegistryState({ maxPanes }),
    descriptors: [],
  }));
  // Latest committed state for pre-checks in async callbacks (updated in an
  // effect, never during render).
  const dockStateRef = useRef(dockState);
  useEffect(() => { dockStateRef.current = dockState; }, [dockState]);
  const registry = dockState.registry;
  const descriptors = dockState.descriptors;
  const [handles, setHandles] = useState<Record<string, PaneOwnerHandle>>({});
  const [blockedMessage, setBlockedMessage] = useState<string | null>(null);
  // CodeRabbit #360 finding 3: storage degradation is a PERSISTENT honest
  // notice, not a toast — the operator must know persistence is off.
  const [degradedNotice, setDegradedNotice] = useState<string | null>(null);
  const [initialPrepared, setInitialPrepared] = useState(!scope);
  const [paneHeightVh, setPaneHeightVh] = useState(PANE_DEFAULT_VH);
  const paneIdRef = useRef(0);
  // Roving tabindex (review round-2 finding 5): COMPONENT STATE owns the
  // strip's single tab stop; the flat target list covers each entry's main
  // button and its close affordance.
  const [roving, setRoving] = useState<{ paneId: string; sub: "main" | "close" } | null>(null);
  const focusAfterCloseRef = useRef(false);
  // CodeRabbit #360 round 3 (1169): an authoritative cap refusal recorded by
  // a state updater, flushed by an effect (updaters stay pure).
  const pendingRefusalRef = useRef<string | null>(null);
  // CodeRabbit #360 round 3 (1190): closing the LAST pane focuses the FAB
  // once the empty shell re-renders.
  const fabFocusAfterCloseRef = useRef(false);
  // CodeRabbit #360 round 3 (r4937342935 + r4938697289): openPane updaters
  // capture the panes they implicitly minimize (kept out of the updaters —
  // setState during the transition); a flush effect sets each mark once the
  // registry commits. A LIST, not a single id: two batched opens each
  // minimize a different pane, and the second must never erase the first's
  // mark (updater double-invocation only appends a duplicate, which the
  // keyed flush collapses).
  const pendingMinimizeMarksRef = useRef<string[]>([]);
  // CodeRabbit #360 round 3 (1196): panes whose retained content must stay
  // CACHED until a NEW live observation — set when a live pane is minimized,
  // cleared when the pane's handle reports new content after reactivation.
  const [staleSinceMinimize, setStaleSinceMinimize] = useState<Record<string, string>>({});
  // Mirror of handles for the minimize callback (the latest committed state
  // without re-creating the callback on every handle report).
  const handlesRef = useRef<Record<string, PaneOwnerHandle>>({});
  useEffect(() => { handlesRef.current = handles; }, [handles]);

  const reportHandle = useCallback((paneId: string, handle: PaneOwnerHandle) => {
    setHandles((prev) => {
      const current = prev[paneId];
      if (
        current &&
        current.phase === handle.phase &&
        current.rrId === handle.rrId &&
        current.streaming === handle.streaming &&
        current.lastAgentText === handle.lastAgentText &&
        current.restored === handle.restored &&
        current.abandon === handle.abandon
      ) return prev;
      return { ...prev, [paneId]: handle };
    });
  }, []);

  // ADR-014 §2 dock-restore rule: at load, the most recently saved drawer
  // reopens as the active pane; if none was saved, NO pane opens (the dock
  // row starts empty; previously-live siblings stay at rest until TTL).
  useEffect(() => {
    if (!scope) return;
    let cancelled = false;
    void (async () => {
      const scopeKeys = await deriveChatHistoryScopeKeys(scope);
      if (cancelled) return;
      if (!scopeKeys) {
        setInitialPrepared(true);
        return; // storage-denied degradation: the FAB still opens page-memory panes
      }
      try {
        sweepExpiredChatHistory(localStorage);
        sweepStalePartitions(localStorage, scopeKeys);
      } catch {
        /* best-effort mount sweeps; TTL covers */
      }
      if (cancelled) return;
      // CodeRabbit #360 finding 3: a storage ACCESS exception anywhere in
      // drawer preparation must never strand the dock unprepared — fail
      // closed for the data (no restore), fail open for the operator (the
      // FAB keeps opening page-memory panes).
      try {
        const discovered = discoverMostRecentDrawer(localStorage, scopeKeys);
        const conversationId = discovered?.conversationId ?? generateConversationId();
        const keys = discovered
          ? { ...scopeKeys, snapshot: discovered.key }
          : await deriveChatHistoryKeys(scope, conversationId);
        if (cancelled || !keys) {
          setInitialPrepared(true);
          return;
        }
        // CodeRabbit #360 round 3: NO fence clear here. A same-session fence
        // means the drawer was discarded (close) or swept — discovery skips
        // fenced keys, and the store's own load() refuses them, so clearing
        // the fence before load would resurrect a discarded conversation.
        const store = createChatHistoryStore({ keys, conversationId, onDegrade: () => { setDegradedNotice(DEGRADED_STORAGE_NOTICE); } });
        const restored = store.load();
        if (cancelled) { store.close(); return; }
        // CodeRabbit #360 round 3 (round 1 finding: seed a restored owner
        // only from a successful load): a discovered-but-rejected drawer
        // (fenced by load) opens NO pane — it was discarded by design.
        if (restored) {
          paneIdRef.current += 1;
          const paneId = `pane-${paneIdRef.current}`;
          const label = restoredLabel(restored);
          const history: ChatOwnerHistory = {
            store,
            restored,
            keys,
            conversationId,
            scope,
            degraded: false,
            sweepOnSignOut: () => {
              sweepScopedChatHistory(localStorage, { mode: "all" });
              // Fresh-eyes round 5 (conscious acceptance): the fence targets
              // the OPEN-TIME key — after a rotation the store writes the
              // successor key. The mode-all sweep above is the primary wipe;
              // this belt-and-braces fence covers the common un-rotated case.
              addChatHistoryFence(localStorage, keys.snapshot, Date.now());
            },
          };
          // Review round-2 finding 1: APPEND, never replace — a pane opened
          // via the FAB inside this async window must survive the restore
          // (replacing descriptors would unmount its owner without the
          // abandonment dispatch and erase its dock entry). Round 5: the one
          // exception is a drawer an existing pane ALREADY owns (the FAB
          // pane's own newer drawer winning newest-wins discovery) — skipped
          // below, never appended as a second owner.
          setDockState((prev) => {
            if (prev.descriptors.some((d) => d.paneId === paneId)) return prev;
            // CodeRabbit #360 round 5 (r4938944050): a FAB pane opened inside
            // the restore window may have saved its OWN newer drawer, which
            // discovery then selected — the same snapshot key an existing
            // descriptor already owns. Appending would create a second owner
            // writing one drawer (mutual overwrite). Skip instead, closing
            // the unused restored store so it never writes (idempotent under
            // updater double-invocation — the closed flag; same purity
            // posture as the pending-marks push below).
            // Round 15 M14 (review 6374708954): compare each owner's
            // CURRENT discard target — retained-aware and rotation-aware —
            // not the open-time key a rotated pane has since left behind.
            // R18-5 (CodeRabbit #360 round 18, 4956070411): the FIRST
            // retained key (peekDiscardTargetKey) is not enough — a rotated
            // pane that saved drawer B but failed to remove predecessor A
            // keeps A as its first retained key while its CURRENT key is B,
            // so the single-target peek would MISS B and mount a second
            // owner writing one drawer. The discovered key is compared
            // against the pane's CURRENT key AND EVERY key retained by its
            // history store (listDiscardTargetKeys, the #368 store seam):
            // a match on any of them skips; a DISTINCT drawer still
            // appends (DOCK-021). Page-memory panes (no store) fall back
            // to their open-time key — they never rotate.
            if (prev.descriptors.some((d) => d.history.store
              ? d.history.store.listDiscardTargetKeys().includes(keys.snapshot)
              : d.history.keys?.snapshot === keys.snapshot)) {
              store.close();
              return prev;
            }
            const result = openPane({ ...prev.registry, maxPanes }, { id: paneId, label });
            if (result.status !== "opened") return prev;
            // Round 3 (r4937342935): the restore's open implicitly minimizes
            // a FAB pane opened inside the restore window — it must get the
            // cached-until-new-content mark like an explicit minimize.
            if (prev.registry.activeId && prev.registry.activeId !== paneId) {
              pendingMinimizeMarksRef.current.push(prev.registry.activeId);
            }
            return { registry: result.state, descriptors: [...prev.descriptors, { paneId, label, history }] };
          });
        }
      } catch {
        /* Storage access denied mid-preparation: no restore, dock proceeds. */
      }
      setInitialPrepared(true);
    })();
    return () => { cancelled = true; };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- scope identity is the preparation input; maxPanes is a presentation precondition read once at restore
  }, [scope]);

  // FAB (§6): starts a NEW investigation only — no case picker, no reopen.
  // Atomic against interleaved opens (review finding 3): the registry and
  // descriptor transitions share ONE functional update, so a double-open or
  // an FAB+workspace interleave can never leave an orphaned descriptor
  // whose registry entry (and thus activate/close buttons) is missing.
  const openNewPane = useCallback(async (prompt: string): Promise<boolean> => {
    const label = prompt.trim().length > 0 ? prompt.trim() : "New investigation";
    // Review finding 4: never crash on a missing randomUUID (non-secure
    // contexts); generateConversationId falls back gracefully (D2).
    const conversationId = generateConversationId();
    // D2 fail-open for the operator, fail-closed for the data: a storage
    // denial degrades this pane to page-memory — the open is never blocked
    // by storage problems (only the registry cap refuses, §6). CodeRabbit
    // #360 finding 3: derivation succeeding is NOT storage proof — probe
    // access explicitly so a denied localStorage also lands in the honest
    // page-memory degradation path.
    let keys = scope ? await deriveChatHistoryKeys(scope, conversationId) : null;
    let storageDenied = false;
    if (keys) {
      try {
        localStorage.setItem("__kn-dock-probe__", "1");
        localStorage.removeItem("__kn-dock-probe__");
      } catch {
        keys = null;
        storageDenied = true;
      }
    }
    paneIdRef.current += 1;
    const paneId = `pane-${paneIdRef.current}`;
    // Honest-refusal pre-check against the latest committed state; the
    // authoritative re-check happens inside the atomic transition below.
    const precheck = openPane({ ...dockStateRef.current.registry, maxPanes }, { id: paneId, label });
    if (precheck.status === "blocked") {
      setBlockedMessage(precheck.message);
      return false;
    }
    const history: ChatOwnerHistory = {
      store: keys ? createChatHistoryStore({ keys, conversationId, onDegrade: () => { setDegradedNotice(DEGRADED_STORAGE_NOTICE); } }) : undefined,
      restored: null,
      keys: keys ?? undefined,
      conversationId,
      scope,
      seedDraft: prompt.trim().length > 0 ? prompt : undefined,
      degraded: !keys && Boolean(scope),
      sweepOnSignOut: () => {
        sweepScopedChatHistory(localStorage, { mode: "all" });
        // Fresh-eyes round 5 (conscious acceptance): the fence targets the
        // OPEN-TIME key — after a rotation the store writes the successor
        // key. The mode-all sweep above is the primary wipe; this
        // belt-and-braces fence covers the common un-rotated case.
        if (keys) addChatHistoryFence(localStorage, keys.snapshot, Date.now());
      },
    };
    // Review round-2 finding 2: the precheck passed, so any prior refusal
    // is stale — clear it unconditionally. The authoritative transition
    // below is atomic and idempotent per paneId.
    setBlockedMessage(null);
    if (storageDenied) setDegradedNotice(DEGRADED_STORAGE_NOTICE);
    // CodeRabbit #360 round 3: the authoritative cap check inside the
    // updater must also publish the refusal — two opens in one host event
    // both pass the precheck against the empty registry; the second's
    // silent drop left no notice. A ref + effect flush keeps the updater
    // pure (no setState-in-updater under React 19 double-invocation).
    setDockState((prev) => {
      if (prev.descriptors.some((d) => d.paneId === paneId)) return prev;
      const result = openPane({ ...prev.registry, maxPanes }, { id: paneId, label });
      if (result.status !== "opened") {
        if (result.message) pendingRefusalRef.current = result.message;
        return prev;
      }
      // Round 3 (r4937342935): the FAB's open implicitly minimizes the
      // currently active pane — record it for the mark flush below so its
      // retained snippet stays cached until NEW live content.
      if (prev.registry.activeId && prev.registry.activeId !== paneId) {
        pendingMinimizeMarksRef.current.push(prev.registry.activeId);
      }
      return { registry: result.state, descriptors: [...prev.descriptors, { paneId, label, history }] };
    });
    // Round 15 M13 (implementation review): resolve AFTER the transition
    // commits (the same setTimeout(0) cadence the composer-focus handoff
    // uses) so the caller can distinguish a refused open — the cap race
    // inside the atomic transition — from a committed pane.
    return new Promise<boolean>((resolve) => {
      setTimeout(() => {
        resolve(dockStateRef.current.descriptors.some((d) => d.paneId === paneId));
      }, 0);
    });
  }, [scope, maxPanes]);

  // Flush an authoritative refusal recorded by an updater (the double-open
  // cell): the notice must appear even though the precheck had passed.
  useEffect(() => {
    if (pendingRefusalRef.current === null) return;
    const message = pendingRefusalRef.current;
    pendingRefusalRef.current = null;
    setBlockedMessage(message);
  }, [dockState.registry]);

  // Flush the minimize-marks captured by openPane updaters (r4937342935 /
  // r4938697289): every implicitly minimized pane's content is cached from
  // now until a NEW live observation arrives after reactivation — a batched
  // double open marks BOTH minimized panes, not just the last one.
  useEffect(() => {
    if (pendingMinimizeMarksRef.current.length === 0) return;
    const minimized = pendingMinimizeMarksRef.current;
    pendingMinimizeMarksRef.current = [];
    setStaleSinceMinimize((prev) => {
      const next = { ...prev };
      for (const paneId of minimized) {
        next[paneId] = handlesRef.current[paneId]?.lastAgentText ?? "";
      }
      return next;
    });
  }, [dockState.registry]);

  const activate = useCallback((paneId: string) => {
    // Unknown pane throws like the registry contract — kept BEFORE the mark
    // below so a failed activation never queues a stale mark.
    if (!dockStateRef.current.registry.panes.some((p) => p.id === paneId)) {
      throw new Error(`activatePane: unknown pane ${paneId}`);
    }
    const outgoing = dockStateRef.current.registry.activeId;
    setDockState((prev) => ({ ...prev, registry: activatePane(prev.registry, paneId) }));
    // Round 3 (r4937342935): activating another pane minimizes the outgoing
    // active pane — same cached-until-new-content mark as an explicit
    // minimize, so reactivating it never presents retained content as live.
    if (outgoing && outgoing !== paneId) {
      setStaleSinceMinimize((prev) => ({
        ...prev,
        [outgoing]: handlesRef.current[outgoing]?.lastAgentText ?? "",
      }));
    }
  }, []);

  // Minimize keeps every owner mounted (only the presenter unmounts); focus
  // follows the minimized pane's entry (CodeRabbit #360 round 3: the pane
  // shell collapses — focus must land in the strip, never on <body>).
  const minimize = useCallback(() => {
    const active = dockStateRef.current.registry.activeId;
    setDockState((prev) => ({ ...prev, registry: minimizeActivePane(prev.registry) }));
    if (active) {
      setRoving({ paneId: active, sub: "main" });
      focusAfterCloseRef.current = true;
      // CodeRabbit #360 round 3 (1196): the retained content is cached from
      // now until a NEW live observation arrives after reactivation.
      setStaleSinceMinimize((prev) => ({ ...prev, [active]: handlesRef.current[active]?.lastAgentText ?? "" }));
    }
  }, []);

  // §3: closing a pane is NOT Stop and NOT Cancel — the pane's own
  // abandonment gate (identical to the pagehide path) dispatches the
  // keepalive cancellation, then the conversation is discarded: the CURRENT
  // drawer is cleared AND fenced in one store operation (CodeRabbit #360
  // round 3: fence what the store writes NOW — a rotated pane's original key
  // is stale) so it cannot resurrect on reload or be re-persisted by a
  // stale tab. A failed discard surfaces — never silently.
  const close = useCallback((paneId: string) => {
    handles[paneId]?.abandon();
    const descriptor = dockStateRef.current.descriptors.find((d) => d.paneId === paneId);
    if (descriptor?.history.store) {
      // Round 15 A2 (review 6374708954): the discard outcome carries the
      // operator message. `skipped-peer` = a fresh claim from another tab
      // kept the drawer. `skipped-unreadable`/`failed` = the discard could
      // not be verified or performed — the EXISTING degraded notice, never
      // the peer one (no peer is known to exist).
      const result = descriptor.history.store.clearAndFenceCurrent();
      if (result === "skipped-peer") {
        setDegradedNotice("Closed locally — kept in browser storage because another tab has this conversation open.");
      } else if (result === "skipped-unreadable" || result === "failed") {
        setDegradedNotice("Unable to discard this conversation from browser storage. It may reappear on reload.");
      }
    }
    // Focus succession (review round-2 finding 5d + round 3): the pane the
    // registry will activate next becomes the roving target once the strip
    // re-renders; with no pane left, focus the FAB (the only entry point).
    // Round 3 (r4937336265): with ALL panes minimized (activeId null) a
    // focused close of one of several panes must still select a REMAINING
    // entry — the roving default otherwise points at one and the FAB branch
    // would skip, stranding focus on <body>.
    const remaining = dockStateRef.current.descriptors.filter((d) => d.paneId !== paneId);
    const activeId = dockStateRef.current.registry.activeId;
    const successor = activeId === paneId || activeId === null
      ? (remaining.length > 0 ? remaining[remaining.length - 1].paneId : null)
      : activeId;
    if (successor) {
      setRoving({ paneId: successor, sub: "main" });
      focusAfterCloseRef.current = true;
    } else {
      setRoving(null);
      fabFocusAfterCloseRef.current = true;
    }
    setDockState((prev) => ({
      registry: closePane(prev.registry, paneId),
      descriptors: prev.descriptors.filter((d) => d.paneId !== paneId),
    }));
    setHandles((prev) => {
      if (!(paneId in prev)) return prev;
      const next = { ...prev };
      delete next[paneId];
      return next;
    });
  }, [handles]);

  // Per-pane snippets: projected from each pane's OWN handle only (isolation).
  const flatTargets = useMemo(
    () => descriptors.flatMap((descriptor) => ([
      { paneId: descriptor.paneId, sub: "main" as const },
      { paneId: descriptor.paneId, sub: "close" as const },
    ])),
    [descriptors],
  );
  const rovingTarget = roving
    ?? (registry.activeId ? { paneId: registry.activeId, sub: "main" as const } : flatTargets[0] ?? null);
  const focusRoving = useCallback((target: { paneId: string; sub: "main" | "close" }) => {
    setRoving(target);
    const button = document.querySelector<HTMLButtonElement>(`[data-pane-id="${target.paneId}"][data-sub="${target.sub}"]`);
    button?.focus();
    scrollStripEntryIntoView(button);
  }, []);
  // Closing the active pane must not strand focus on <body>: move it to the
  // successor entry once the strip re-renders (review round-2 finding 5d),
  // or to the FAB when no pane remains (CodeRabbit #360 round 3).
  useEffect(() => {
    if (focusAfterCloseRef.current) {
      focusAfterCloseRef.current = false;
      if (rovingTarget) {
        const button = document.querySelector<HTMLButtonElement>(`[data-pane-id="${rovingTarget.paneId}"][data-sub="${rovingTarget.sub}"]`);
        button?.focus();
        scrollStripEntryIntoView(button);
        return;
      }
    }
    if (fabFocusAfterCloseRef.current) {
      fabFocusAfterCloseRef.current = false;
      if (!rovingTarget) {
        document.querySelector<HTMLButtonElement>(".kn-dock-fab")?.focus();
      }
    }
  }, [rovingTarget]);
  const snippets = useMemo<PaneSnippet[]>(() => descriptors.map((descriptor) => {
    const handle = handles[descriptor.paneId];
    const active = registry.activeId === descriptor.paneId;
    // CodeRabbit #360 round 3 (1196): a pane minimized while live keeps its
    // retained content labeled CACHED until a NEW live observation arrives —
    // reactivating alone must not present retained content as live (the
    // ADR's restore-from-minimized discipline). The mark is cleared by the
    // pruning effect below the moment the pane's content advances.
    const retainedSinceMinimize = staleSinceMinimize[descriptor.paneId] !== undefined;
    return projectPaneSnippet(descriptor.paneId, {
      label: descriptor.label,
      rrId: handle?.rrId,
      phase: handle?.phase,
      streaming: handle?.streaming ?? false,
      lastAgentText: handle?.lastAgentText,
      active,
      restored: (handle?.restored ?? false) || retainedSinceMinimize,
    });
  }), [descriptors, handles, registry.activeId, staleSinceMinimize]);

  // Prune minimize-marks whose pane has observed NEW live content: the pane
  // returns to live provenance. Kept OUTSIDE the memo — memos stay pure.
  // Round 3 (r4937342935): prune ONLY on a content advance
  // (lastAgentText changed since the minimize). A pane already STREAMING
  // when minimized keeps its mark until its text actually moves — the
  // streaming flag alone is not a new observation. Round 16 R16-17: while
  // the mark holds, projectPaneSnippet suppresses the streaming excerpt
  // and pill entirely — a cached entry shows the last observed excerpt,
  // never live streaming indicators.
  useEffect(() => {
    const stale = Object.keys(staleSinceMinimize).filter((paneId) => {
      const handle = handles[paneId];
      return handle !== undefined && (handle.lastAgentText ?? "") !== staleSinceMinimize[paneId];
    });
    if (stale.length === 0) return;
    setStaleSinceMinimize((prev) => {
      const next = { ...prev };
      for (const paneId of stale) delete next[paneId];
      return next;
    });
  }, [handles, staleSinceMinimize]);

  // Round 15 A2 (review 6374708954): heartbeat — while any pane is open,
  // refresh this tab's ownership claims every 45s so an idle-open peer
  // (no recent saves) still reads as live to another tab's destructive
  // close. Background-tab timer throttling (≥60s) still lands inside the
  // 90s lease window; the interval stops when no panes remain.
  useEffect(() => {
    if (descriptors.length === 0) return;
    const refresh = () => { for (const d of descriptors) d.history.store?.refreshOwnClaim(); };
    refresh();
    const timer = window.setInterval(refresh, 45_000);
    return () => window.clearInterval(timer);
  }, [descriptors]);

  return (
    <InvestigationDockContext.Provider value={{ openNewPane, blockedMessage, setBlockedMessage }}>
      {children}
      <div
        className="kn-dock-overlay"
        data-prepared={initialPrepared ? "true" : "false"}
        style={{ "--kn-dock-pane-height": paneHeightExpr(paneHeightVh) } as React.CSSProperties}
      >
        {/* §6: the honest blocked-open refusal is dock-discoverable, not
         * buried in a dismissed popover. */}
        {blockedMessage && (
          <div className="kn-dock-cap-notice" role="alert">
            {blockedMessage}
            <button type="button" className="kn-dock-fab-btn" onClick={() => setBlockedMessage(null)}>Dismiss</button>
          </div>
        )}
        <div
          className="kn-dock-strip"
          role="list"
          aria-label="Docked investigations"
          onKeyDown={(event) => {
            // ADR-014 §4 (review rounds 1-2): roving tabindex driven by
            // COMPONENT STATE — Arrow/Home/End move through the flat group
            // (each entry's main button, then its close affordance), and
            // the strip is ONE tab stop. No DOM tabIndex mutation: the
            // declarative tabIndex derives from the roving state, so
            // snippet re-renders can never revert the position.
            if (!["ArrowRight", "ArrowLeft", "Home", "End"].includes(event.key)) return;
            if (flatTargets.length === 0) return;
            const currentIndex = flatTargets.findIndex((target) =>
              document.activeElement?.matches(`[data-pane-id="${target.paneId}"][data-sub="${target.sub}"]`));
            let next = currentIndex;
            if (event.key === "ArrowRight") next = Math.min(currentIndex + 1, flatTargets.length - 1);
            if (event.key === "ArrowLeft") next = Math.max(currentIndex - 1, 0);
            if (event.key === "Home") next = 0;
            if (event.key === "End") next = flatTargets.length - 1;
            if (next !== currentIndex && next >= 0) {
              event.preventDefault();
              focusRoving(flatTargets[next]);
            }
          }}
        >
          {snippets.map((snippet) => (
            <div className="kn-dock-entry" role="listitem" key={snippet.paneId} aria-current={registry.activeId === snippet.paneId ? "true" : undefined}>
              <button
                type="button"
                className="kn-dock-entry-main"
                data-pane-id={snippet.paneId}
                data-sub="main"
                tabIndex={rovingTarget?.paneId === snippet.paneId && rovingTarget.sub === "main" ? 0 : -1}
                onClick={() => activate(snippet.paneId)}
              >
                <span className="kn-dock-entry-title">
                  {snippet.rrId ?? snippet.title}
                  {snippet.phase && <span className="kn-dock-phase-pill" data-phase={snippet.phase}>{snippet.phase}</span>}
                  {snippet.streaming && <span className="kn-dock-phase-pill" data-phase="streaming">Streaming</span>}
                </span>
                <span className="kn-dock-entry-snippet" data-provenance={snippet.provenance}>{snippet.excerpt}</span>
                {/* CodeRabbit #360 round 3 (WCAG 2.5.3): no overriding
                 * aria-label — the accessible name IS the visible content,
                 * with this visually hidden qualifier completing the
                 * action's meaning. */}
                <span className="kn-sr-only"> — open in the active pane</span>
              </button>
              <button
                type="button"
                className="kn-dock-entry-close"
                data-pane-id={snippet.paneId}
                data-sub="close"
                tabIndex={rovingTarget?.paneId === snippet.paneId && rovingTarget.sub === "close" ? 0 : -1}
                onClick={() => close(snippet.paneId)}
                aria-label={`Close docked investigation ${snippet.rrId ?? snippet.title} (state discarded) ✕`}
              >
                <span aria-hidden="true">✕</span>
              </button>
            </div>
          ))}
        </div>
        {/* CodeRabbit #360 finding 3: the degradation notice is persistent
         * and dock-discoverable, like the cap refusal. */}
        {degradedNotice && (
          <div className="kn-dock-cap-notice" role="status">
            {degradedNotice}
            <button type="button" className="kn-dock-fab-btn" onClick={() => setDegradedNotice(null)}>Dismiss</button>
          </div>
        )}
        <div
          className="kn-dock-pane"
          data-empty={registry.activeId === null ? "true" : undefined}
          style={{ height: "var(--kn-dock-pane-height)" }}
        >
          <div className="kn-dock-pane-toolbar">
            <button type="button" className="kn-dock-pane-btn" onClick={minimize} disabled={registry.activeId === null}>Minimize</button>
            {registry.activeId && (
              <button type="button" className="kn-dock-pane-btn" onClick={() => close(registry.activeId!)}>Close</button>
            )}
          </div>
          {/* The hosts stay MOUNTED in the empty state (CodeRabbit #360
           * finding 4): CSS display:none does not unmount React — minimized
           * owners keep their status subscriptions, gates, pagehide
           * abandonment and drawer persistence while no shell covers the
           * console screen. */}
          {descriptors.map((descriptor) => (
            <PaneChatOwnerHost
              key={descriptor.paneId}
              paneId={descriptor.paneId}
              history={descriptor.history}
              active={registry.activeId === descriptor.paneId}
              onHandle={reportHandle}
            >
              <ChatPresenter />
            </PaneChatOwnerHost>
          ))}
        </div>
        {registry.activeId !== null && (
          <DockResizeHandle paneHeightVh={paneHeightVh} setPaneHeightVh={setPaneHeightVh} />
        )}
        <DockFab
          blockedMessage={blockedMessage}
          onOpen={openNewPane}
          onDismissBlocked={() => setBlockedMessage(null)}
          dockEmpty={registry.activeId === null}
        />
      </div>
    </InvestigationDockContext.Provider>
  );
}

function restoredLabel(restored: RestoredChatHistory | null): string {
  if (!restored) return "New investigation";
  return restored.messages.find((m) => m.role === "user")?.text.slice(0, 48) ?? "Restored conversation";
}

/** Keyboard + pointer vertical resize with the ADR-014 §4 height cap.
 * v1 note (review round 2): the clamp operates in vh (24–75) while the
 * rendered height carries a 260px floor capped at 75vh — below ~361px of
 * viewport height every clamp value renders as the same floored height, so
 * arrow-key resize is a no-op there. Accepted v1 behavior (the 200%-zoom
 * cell's assertion is the composer's visibility, which the floor
 * guarantees); revisit with a px-aware clamp if short-viewport operators
 * need resize. */
function DockResizeHandle({ paneHeightVh, setPaneHeightVh }: { paneHeightVh: number; setPaneHeightVh: (value: number) => void }) {
  const draggingRef = useRef(false);
  // Round 15 M12: viewport changes re-render the handle so the announced
  // value tracks the pixel floor as the viewport resizes.
  const [, setViewportTick] = useState(0);
  useEffect(() => {
    const onResize = () => setViewportTick((tick) => tick + 1);
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, []);
  // CodeRabbit #360 round 3: pointer drags apply a DELTA from the drag's
  // starting position — deriving height from the pointer's absolute Y made
  // a small upward drag from the bottom CLAMP DOWN (the separator starts
  // near the viewport bottom, so its absolute height is near zero).
  const dragStartRef = useRef<{ pointerY: number; startVh: number } | null>(null);
  const clamp = (value: number) => Math.min(PANE_MAX_VH, Math.max(PANE_MIN_VH, value));
  // Round 15 M12 (review 6374708954): the announced value mirrors the
  // RENDERED pane — the same 260px floor and 75vh cap the CSS expression
  // applies. At short viewports the floor lifts the real height above the
  // raw vh state, and the announcement must not lie to assistive
  // technology (WCAG 4.1.2); the 24–75 bounds are preserved whenever the
  // floor does not constrain them.
  const viewportH = typeof window !== "undefined" && window.innerHeight > 0 ? window.innerHeight : 0;
  const floorVh = viewportH > 0 ? Math.min(100, (260 / viewportH) * 100) : PANE_MIN_VH;
  const effectiveVh = Math.min(PANE_MAX_VH, Math.max(paneHeightVh, floorVh));
  return (
    <div
      className="kn-dock-resize"
      role="separator"
      aria-orientation="horizontal"
      aria-label="Resize investigation pane"
      tabIndex={0}
      aria-valuenow={Math.round(effectiveVh)}
      aria-valuemin={PANE_MIN_VH}
      aria-valuemax={PANE_MAX_VH}
      aria-valuetext={`${Math.round(effectiveVh)} percent of viewport height`}
      onKeyDown={(event) => {
        if (event.key === "ArrowUp") { event.preventDefault(); setPaneHeightVh(clamp(paneHeightVh + RESIZE_STEP_VH)); }
        if (event.key === "ArrowDown") { event.preventDefault(); setPaneHeightVh(clamp(paneHeightVh - RESIZE_STEP_VH)); }
        if (event.key === "Home") { event.preventDefault(); setPaneHeightVh(PANE_MIN_VH); }
        if (event.key === "End") { event.preventDefault(); setPaneHeightVh(PANE_MAX_VH); }
      }}
      onPointerDown={(event) => {
        draggingRef.current = true;
        dragStartRef.current = { pointerY: event.clientY, startVh: paneHeightVh };
        event.currentTarget.setPointerCapture(event.pointerId);
      }}
      onPointerMove={(event) => {
        if (!draggingRef.current || !dragStartStartSafe(dragStartRef.current)) return;
        const start = dragStartRef.current!;
        // Delta from the drag start: upward movement GROWS the pane.
        const deltaVh = ((start.pointerY - event.clientY) / window.innerHeight) * 100;
        setPaneHeightVh(clamp(start.startVh + deltaVh));
      }}
      onPointerUp={(event) => {
        draggingRef.current = false;
        dragStartRef.current = null;
        event.currentTarget.releasePointerCapture(event.pointerId);
      }}
      // CodeRabbit #360 round 3: a cancelled touch (pointercancel, never
      // pointerup) must disarm the drag — otherwise a later hover-move
      // resizes without a press.
      onPointerCancel={() => {
        draggingRef.current = false;
        dragStartRef.current = null;
      }}
    />
  );
}

function dragStartStartSafe(start: { pointerY: number; startVh: number } | null): start is { pointerY: number; startVh: number } {
  return start !== null;
}

/** §6 entry point: Gmail-style FAB co-located with the dock, bottom-right. */
function DockFab({ blockedMessage, onOpen, onDismissBlocked, dockEmpty }: {
  blockedMessage: string | null;
  onOpen: (prompt: string) => Promise<boolean>;
  onDismissBlocked: () => void;
  /** Empty dock: the FAB rides the entry strip, not the pane height. */
  dockEmpty: boolean;
}) {
  const [open, setOpen] = useState(false);
  const [prompt, setPrompt] = useState("");
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const fabRef = useRef<HTMLButtonElement | null>(null);
  const blocked = blockedMessage !== null;
  // Round 15 M13 (review 6374708954): closing the prompt must never strand
  // focus on <body>. Cancel returns focus to the FAB; Start moves it to the
  // new pane's composer once it mounts. Implementation-review round: a
  // HIDDEN composer (the pane got minimized before the handoff timer fired)
  // leaves focus where the operator put it — never steals it back to the
  // FAB; only the REFUSED open forces the FAB.
  const focusComposer = () => {
    setTimeout(() => {
      const composers = document.querySelectorAll<HTMLTextAreaElement>('textarea[aria-label="Type your message"]');
      const composer = composers[composers.length - 1];
      if (composer && !composer.disabled) composer.focus();
    }, 0);
  };
  return (
    <div className="kn-dock-fab-host" data-empty={dockEmpty ? "true" : undefined}>
      {open && (
        <div className="kn-dock-fab-popover" role="dialog" aria-labelledby="kn-dock-fab-title">
          <h3 id="kn-dock-fab-title">New investigation</h3>
          <p className="kn-dock-fab-note">Describe what to investigate. The case list remains the way to reopen recorded cases.</p>
          {blocked && <div className="kn-dock-cap-notice" role="alert">{blockedMessage}</div>}
          <label className="kn-sr-only" htmlFor="kn-dock-fab-composer">Investigation prompt</label>
          <textarea
            id="kn-dock-fab-composer"
            ref={textareaRef}
            value={prompt}
            onChange={(event) => setPrompt(event.target.value)}
            placeholder="Investigate …"
            disabled={blocked}
          />
          <div className="kn-dock-fab-actions">
            <button type="button" className="kn-dock-fab-btn" onClick={() => { setOpen(false); setPrompt(""); fabRef.current?.focus(); }}>Cancel</button>
            <button
              type="button"
              className="kn-dock-fab-btn kn-dock-fab-btn-primary"
              disabled={blocked}
              onClick={() => {
                setOpen(false);
                setPrompt("");
                void onOpen(prompt).then((opened) => {
                  if (opened) focusComposer();
                  else fabRef.current?.focus();
                }, () => fabRef.current?.focus());
              }}
            >
              Start investigation
            </button>
          </div>
        </div>
      )}
      <button
        type="button"
        className="kn-dock-fab"
        ref={fabRef}
        aria-label={blocked ? "New investigation unavailable" : "New investigation"}
        aria-expanded={open}
        aria-disabled={blocked || undefined}
        title={blocked ? blockedMessage : undefined}
        onClick={() => {
          if (blocked) { onDismissBlocked(); return; }
          setOpen((value) => !value);
          if (!open) setTimeout(() => textareaRef.current?.focus(), 0);
        }}
      >
        +
      </button>
    </div>
  );
}

/** Round 15 M17 (review 6374708954): keep the focused entry visible inside
 * the single-row horizontally scrollable strip. Scrolls the STRIP CONTAINER
 * (never element.scrollIntoView, which can scroll page-level ancestors —
 * the minimize→restore remount stays quiet per IT-CONSOLE-238-133). */
function scrollStripEntryIntoView(button: HTMLButtonElement | null): void {
  if (!button) return;
  const strip = document.querySelector<HTMLElement>(".kn-dock-strip");
  if (!strip) return;
  const left = button.offsetLeft;
  if (left < strip.scrollLeft) strip.scrollTo({ left });
  else if (left + button.offsetWidth > strip.scrollLeft + strip.clientWidth) {
    strip.scrollTo({ left: left + button.offsetWidth - strip.clientWidth });
  }
}

/** Host-facing seam for opening panes (e.g. workspace "open in dock"). */
interface InvestigationDockValue {
  openNewPane: (prompt: string) => Promise<boolean>;
  blockedMessage: string | null;
  setBlockedMessage: (message: string | null) => void;
}
const InvestigationDockContext = React.createContext<InvestigationDockValue | null>(null);
// eslint-disable-next-line react-refresh/only-export-components -- the alternative (moving the context) creates a runtime cycle with ChatContainer (same reason as useChatConversationSnapshot)
export function useInvestigationDock(): InvestigationDockValue | null {
  return React.useContext(InvestigationDockContext);
}
