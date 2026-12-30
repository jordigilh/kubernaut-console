import React, {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { createPortal } from "react-dom";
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
  closePane,
  createPaneRegistryState,
  generateConversationId,
  openPane,
  projectPaneSnippet,
  type PaneRegistryState,
  type PaneSnippet,
} from "../lib/investigation-pane-registry";
import { ChatPopover } from "./ChatPopover";
import { ChatSurfaceModeContext } from "./chat-surface-mode";
import type { PendingWorkspaceOpen } from "./chat-surface-route-bridge";
import { subscribeAuthLifecycleNotifications } from "../lib/auth-notifications";
import {
  isDecisionPhase,
  isTerminalPhase,
  initialPopoverWindow,
  projectLiveCounts,
  restoredSessionOpensWindow,
  surfaceTransition,
  type PopoverWindowState,
  type SessionLivenessInput,
  type SurfaceEvent,
  type SurfaceFocusTarget,
} from "../lib/chat-surface-state";
import type { ChatSurfacePresenterComponents, ChatOwnerHistory, PaneOwnerHandle } from "./chat-surface-presenter-seam";

/**
 * #358 Rev 1 — the investigation chat-surface host (ADR-014 Rev 1
 * amendment, maintainer-approved 2026-12-17; fresh-start record on #370,
 * 2026-12-18). Fresh implementation — the superseded dock-shell branch
 * (feat-358-c-dock, PR #378) is archived and carries nothing here; the
 * extraction source (feat-358-multi-pane-chat@9783392) is the behavior
 * parity reference for the carried regression cells only.
 *
 * ATTACHED mode is the investigation panel: the conversation mounts as the
 * CENTER column of the investigation screen (nav left, chat framed center,
 * resizable case-summary rail right — the navigation-investigation.html
 * composition, owned by the cutover #373). DETACHED mode is ONE floating
 * chat popover persisting over every console screen. The dock-shell
 * composition (bottom overlay, minimized strip, FAB, overlay resize
 * handle) is DROPPED.
 *
 * PRESENTER SEAM (#377): the presenter components (ChatPresenter,
 * PaneChatOwnerHost) are INJECTED through `chat-surface-presenter-seam` —
 * the host never imports ChatContainer, so this branch compiles against
 * main alone. The concrete ChatContainer wiring file lands with the
 * post-#377 rebase; until then the host renders its sessions through
 * injected test presenters (dead-but-tested: nothing on main mounts this
 * provider).
 *
 * Carried behavior (parity with the extraction, cell-pinned): always-mounted
 * owner hosts (N owners keep subscriptions, gates, pagehide abandonment and
 * drawer persistence regardless of presentation), gated startup restore
 * (discoverMostRecentDrawer → append-or-skip with the R18-5
 * listDiscardTargetKeys dedup), the 45s claim heartbeat + prune, the
 * serialized discard-protocol consumption on ALL destructive paths
 * (clearAndFenceCurrent tri-state notices), and the single-presenter
 * discipline.
 */

/** Prepared per-session persistence + identity (ADR-014 §2: one drawer per session). */
export interface SessionDescriptor {
  paneId: string;
  label: string;
  history: ChatOwnerHistory;
}

/** Registry and descriptors transition atomically (parity: review finding 3). */
interface ChatSurfaceState {
  registry: PaneRegistryState;
  descriptors: SessionDescriptor[];
}

export interface InvestigationChatHostProps {
  /** Verified scope (#167); absent = page-memory-only sessions (D2). */
  scope?: ChatHistoryScope;
  /**
   * Presentation-only cap precondition (ADR-014 §6). The backend's per-user
   * session cap is the authority; null disables the client-side refusal and
   * the honest blocked-open message renders from the open-attempt error
   * path.
   */
  maxSessions?: number | null;
  /**
   * PANEL-ATTACH SEAM (#373 cutover): the investigation session whose route
   * is currently mounted — the rrId of the open investigation route, or a
   * session id previously returned by openSession. Null on every
   * non-investigation screen. Changes drive rule 3 (auto-pop-out on
   * navigate-away) and rule 7 (route-vs-popover conflict,
   * never-pop-the-mounted-route).
   */
  mountedRouteSessionId?: string | null;
  /**
   * "Open panel →" navigation seam (#373 cutover): the host hands
   * navigation to the router; it never routes itself.
   */
  onNavigateToInvestigation?: (sessionId: string) => void;
  /**
   * #389 strand 1: the armed per-case workspace-open intent (the
   * investigations list's "Chat" action, settled by the workspace read).
   * The provider-side consumption effect below consumes it — an armed
   * intent at its own route opens a session (attaching at the panel seat)
   * unless an existing session already presents there.
   */
  pendingWorkspaceOpen?: PendingWorkspaceOpen | null;
  /** #389 strand 1: consumption callback (token-guarded clear). */
  onConsumeWorkspaceOpen?: (token: number) => void;
  /**
   * #392 CodeRabbit round-2 (r4994031548): route-departure demotion —
   * the host calls this with the intent's rrId when the mounted route
   * departs, returning an ARMED intent to `requested` so the returning
   * operator's fresh workspace read re-authorizes (re-arms) before any
   * open. An armed verdict never survives a route departure.
   */
  onResetWorkspaceOpen?: (rrId: string) => void;
  /**
   * PRESENTER SEAM (#377): the presenter components. Absent until the
   * ChatContainer wiring lands — a session without a presenter seam
   * presents its disabled notice (dead-but-tested).
   */
  presenter?: ChatSurfacePresenterComponents;
  /** The console screens beneath (the popover persists over all of them). */
  children?: ReactNode;
}

const DEGRADED_STORAGE_NOTICE = "Browser storage is unavailable: this conversation is not being saved and will not restore on reload.";
const PRESENTER_UNWIRED_NOTICE = "This conversation surface is not wired to the presenter yet.";

/**
 * #394 §8: a pendingRouteAttach entry — the pane attached at a route plus
 * the IDENTITY of the initiating action (its entry-time intent stamp and
 * the monotonic open-entry sequence), so the committed-open supersede can
 * compare INITIATING actions, never commit order: strictly newer wins
 * (recordedAt, tiebroken by entrySeq; a same-ms/same-seq tie keeps the
 * incumbent — the routeSelection tie rule made honest).
 */
interface RouteAttachEntry {
  paneId: string;
  recordedAt: number;
  entrySeq: number;
}

export function InvestigationChatHostProvider({
  scope,
  maxSessions = null,
  mountedRouteSessionId = null,
  onNavigateToInvestigation,
  pendingWorkspaceOpen = null,
  onConsumeWorkspaceOpen,
  onResetWorkspaceOpen,
  presenter,
  children,
}: InvestigationChatHostProps) {
  // ONE atomic state object — the registry transition and the descriptor
  // list can never diverge (an orphaned descriptor with no registry entry
  // would render controls whose activate/close throws).
  const [surfaceState, setSurfaceState] = useState<ChatSurfaceState>(() => ({
    registry: createPaneRegistryState({ maxPanes: maxSessions }),
    descriptors: [],
  }));
  const surfaceStateRef = useRef(surfaceState);
  useEffect(() => { surfaceStateRef.current = surfaceState; }, [surfaceState]);
  const descriptors = surfaceState.descriptors;
  // the deduped handle map carries VISUAL state only — closures
  // (abandon, signOut) live in their own refs (the discipline the abandon
  // seam established: the owner host re-creates closures on every report,
  // so a deduped map entry would pin a STALE one).
  const [handles, setHandles] = useState<Record<string, Omit<PaneOwnerHandle, "abandon" | "signOut">>>({});
  const [blockedMessage, setBlockedMessage] = useState<string | null>(null);
  // Storage degradation is a PERSISTENT honest notice, not a toast.
  const [degradedNotice, setDegradedNotice] = useState<string | null>(null);
  const [initialPrepared, setInitialPrepared] = useState(!scope);
  // F1 (round 2): a sign-out fences the ENTIRE surface — the attached panel
  // included, not just the window. Stays fenced for the provider lifetime.
  const [surfaceFenced, setSurfaceFenced] = useState(false);
  // CodeRabbit #382 (delta round): the fence TOKEN — invalidated
  // SYNCHRONOUSLY when sign-out starts, so in-flight async work (restore
  // derivation, deferred landings, opens) can detect the fence before
  // admitting an owner or claiming the window.
  const fenceTokenRef = useRef(0);
  const surfaceFencedRef = useRef(false);
  useEffect(() => { surfaceFencedRef.current = surfaceFenced; }, [surfaceFenced]);
  const paneIdRef = useRef(0);
  // Un-present transitions mark a live session's retained content cached
  // until a NEW live observation (D10).
  const [staleSinceUnpresent, setStaleSinceUnpresent] = useState<Record<string, string>>({});
  // F16: stores closed on the restore-skip paths are collected by the
  // updaters (which must stay pure) and flushed by an effect.
  const pendingStoreCloseRef = useRef<NonNullable<ChatOwnerHistory["store"]>[]>([]);
  const handlesRef = useRef<Record<string, Omit<PaneOwnerHandle, "abandon" | "signOut">>>({});
  useEffect(() => { handlesRef.current = handles; }, [handles]);
  const [sessionInputs, setSessionInputs] = useState<Record<string, SessionLivenessInput>>({});
  const sessionInputsRef = useRef(sessionInputs);
  useEffect(() => { sessionInputsRef.current = sessionInputs; }, [sessionInputs]);
  const epochsRef = useRef<Record<string, { terminal: number; decision: number; prevPhase?: string }>>({});

  // ---- Rev 1: the single popover window (chat-surface-state machine) ----
  const [popoverWindow, setPopoverWindow] = useState<PopoverWindowState>(initialPopoverWindow);
  // #373 cutover (plan v6): the workspace-open attach overrides, keyed by
  // ROUTE (round-8 MINOR: a singular record let a second route's open
  // strand the first route's unresolved session on return). Set by the
  // committed-open effect; cleared per-entry by a dedicated effect (session
  // close / rrId report). The provider remount (the #373 lifecycle binding
  // in KubernautChat) is the clearer of last resort; paneIds are monotonic,
  // so a stale record can never alias a newer session.
  // #394 §8: entries carry the initiating action's identity
  // ({paneId, recordedAt, entrySeq} — see RouteAttachEntry) so the D4b
  // supersede is newest-INITIATING-action-wins, never commit-order-wins.
  const [pendingRouteAttach, setPendingRouteAttach] = useState<Record<string, RouteAttachEntry>>({});
  // CodeRabbit round-11 (Minor, verified): an EXPLICIT "Open panel →"
  // selection, keyed by rrId — rule 5 re-attaches THE session the operator
  // chose, even when a newer session shares its rrId (the default
  // newest-match resolution stays the rule for ordinary workspace opens).
  // Entries clear when the session closes or its rrId stops matching.
  // #389 strand 3 (PR#376 r4987842526): entries carry a TIMESTAMP — a LATER
  // workspace open for the same route supersedes the selection (the
  // committed-open effect clears strictly-older entries), so an explicit
  // selection never resurrects a stale session over the operator's latest
  // open. A same-millisecond tie keeps the selection (operator-latest-intent).
  const [routeSelection, setRouteSelection] = useState<Record<string, { paneId: string; recordedAt: number }>>({});
  const popoverWindowRef = useRef(popoverWindow);
  useEffect(() => { popoverWindowRef.current = popoverWindow; }, [popoverWindow]);
  const [announcement, setAnnouncement] = useState<string | null>(null);
  // Rule 3: announced through a polite live region; never a focus steal.
  useEffect(() => {
    if (announcement === null) return;
    const timer = window.setTimeout(() => setAnnouncement(null), 5_000);
    return () => window.clearTimeout(timer);
  }, [announcement]);

  // ---- The presenter's two homes (rule 7: panel XOR popover) ----
  const [panelSeatEl, setPanelSeatEl] = useState<HTMLDivElement | null>(null);
  const [popoverBodyEl, setPopoverBodyEl] = useState<HTMLDivElement | null>(null);

  /** Mounted-route → session resolution (rrId first, then session id). */
  const mountedPaneId = useMemo(() => {
    if (mountedRouteSessionId === null) return null;
    // #373 cutover (pendingRouteAttach, plan v6): a workspace-opened
    // session presents in the PANEL SEAT before its owner resolves the
    // case rrId — seedDraft only pre-fills the composer, so gating
    // presentation on the async rrId report would leave the operator
    // staring at an empty seat after "Open investigation in panel".
    // The attach (per-route, always the operator's LATEST open) wins over
    // the by-rrId resolution while its session is unresolved (round-8
    // MAJOR: an older session that already resolved the route's rrId must
    // not re-present over the fresh open).
    const attachedPaneId = pendingRouteAttach[mountedRouteSessionId]?.paneId;
    if (
      attachedPaneId !== undefined
      && descriptors.some((d) => d.paneId === attachedPaneId)
      // Cross-case guard (ErrB2 discipline): the attach presents only while
      // the session's rrId is UNRESOLVED. The moment the owner reports an
      // rrId it differs from this route, the by-rrId resolution takes over
      // (same route) or the attach breaks (another case's transcript never
      // presents under this case's chrome).
      && handles[attachedPaneId]?.rrId === undefined
    ) {
      return attachedPaneId;
    }
    // CodeRabbit round-11: an explicit "Open panel →" selection wins next —
    // guarded on the session being live AND its rrId matching this route
    // (cross-case safe; the entry clears on close or rrId drift).
    const explicit = routeSelection[mountedRouteSessionId]?.paneId;
    if (
      explicit !== undefined
      && descriptors.some((d) => d.paneId === explicit)
      && handles[explicit]?.rrId === mountedRouteSessionId
    ) {
      return explicit;
    }
    // By-rrId resolution takes the NEWEST matching session — D4b
    // last-wins post-resolution too; find-first would re-present an
    // older conversation for the same case. (Manual reverse scan: the
    // tsconfig lib predates findLast.)
    let byHandle: SessionDescriptor | undefined;
    for (let i = descriptors.length - 1; i >= 0; i -= 1) {
      if (handles[descriptors[i].paneId]?.rrId === mountedRouteSessionId) {
        byHandle = descriptors[i];
        break;
      }
    }
    if (byHandle) return byHandle.paneId;
    const byId = descriptors.find((d) => d.paneId === mountedRouteSessionId);
    return byId ? byId.paneId : null;
  }, [descriptors, handles, mountedRouteSessionId, pendingRouteAttach, routeSelection]);
  const mountedPaneIdRef = useRef(mountedPaneId);
  useEffect(() => { mountedPaneIdRef.current = mountedPaneId; }, [mountedPaneId]);
  // F2 (round 2): the RAW route id, for gates that must not wait for the
  // owner's async rrId report (a restore landing runs before any owner).
  const rawMountedRouteRef = useRef(mountedRouteSessionId);
  useEffect(() => { rawMountedRouteRef.current = mountedRouteSessionId; }, [mountedRouteSessionId]);

  // R7: the mounted route owns the single presenter; the window is its only
  // other home. The state machine guarantees they never coexist; the mount
  // order makes the mounted route win defensively regardless.
  const presentedPaneId = surfaceFenced ? null : (mountedPaneId ?? popoverWindow.sessionId);
  const presentedPaneIdRef = useRef<string | null | undefined>(undefined);

  // The abandonment dispatch is kept in its own ref: the owner host
  // re-creates the closure on every report (it captures gate state), so it
  // must always be the LATEST one — while the reported VISUAL state is
  // deduped on its data fields so identical reports never thrash the
  // surface. Comparing the closure identity instead would defeat the dedupe
  // on every report (a carried defect, fixed here).
  // the sign-out dispatch follows the SAME discipline — its closure
  // (the owner's handleSignOut) also re-creates per report, and the banner
  // chip must always reach the latest one at click time.
  const abandonRef = useRef<Record<string, () => void>>({});
  const signOutRef = useRef<Record<string, (event: React.MouseEvent<HTMLAnchorElement>) => void>>({});
  const reportHandle = useCallback((paneId: string, handle: PaneOwnerHandle) => {
    abandonRef.current[paneId] = handle.abandon;
    signOutRef.current[paneId] = handle.signOut;
    // Closures never enter the deduped map (visual state only) — the six
    // deduped data fields, exactly what the comparison below reads.
    const visual = {
      phase: handle.phase,
      rrId: handle.rrId,
      streaming: handle.streaming,
      lastAgentText: handle.lastAgentText,
      restored: handle.restored,
      hasUserContent: handle.hasUserContent,
    };
    setHandles((prev) => {
      const current = prev[paneId];
      if (
        current &&
        current.phase === visual.phase &&
        current.rrId === visual.rrId &&
        current.streaming === visual.streaming &&
        current.lastAgentText === visual.lastAgentText &&
        current.restored === visual.restored &&
        current.hasUserContent === visual.hasUserContent
      ) return prev;
      return { ...prev, [paneId]: visual };
    });
  }, []);

  // #373 cutover (plan v6): rule-8 named focus targets, extracted so
  // openSession can request the panel-composer focus directly (a
  // workspace-open attaches at the seat without a machine transition that
  // carries focus).
  const applyFocus = useCallback((focus: SurfaceFocusTarget, trigger: HTMLElement | null) => {
    if (focus === "none") return;
    window.setTimeout(() => {
      // Rule 8 named focus targets — SCOPED to the surface that now
      // presents the session (never a global textarea guess):
      //  - window composer: the popover's own composer;
      //  - panel composer: the panel seat's composer when an
      //    investigation route is mounted; otherwise the triggering
      //    control (still connected), else the page's primary landmark.
      const scope = focus === "window-composer" ? document.querySelector(".kn-chat-popover") : document.querySelector(".kn-chat-panel-seat");
      const composer = scope?.querySelector<HTMLTextAreaElement>('textarea[data-composer="true"], textarea[aria-label="Type your message"]');
      if (composer && !composer.disabled) {
        composer.focus();
        return;
      }
      if (trigger && trigger !== document.body && trigger.isConnected) {
        trigger.focus();
        return;
      }
      const landmark = document.querySelector<HTMLElement>("main, [role=\"main\"]");
      if (landmark) {
        // Rule 8 / P2 (round 4): the canonical non-tabbable skip-target —
        // tabindex="-1" STAYS on the landmark. Removing it after focus()
        // makes the element non-focusable, and the browser (and jsdom's
        // deferred focus fixup) then BLURS it back to <body>: the exact
        // "never <body>" guarantee would race. The attribute is also
        // idempotent page chrome, not a mutation to undo.
        if (!landmark.hasAttribute("tabindex")) landmark.setAttribute("tabindex", "-1");
        landmark.focus();
      }
    }, 0);
  }, []);

  const applyTransition = useCallback((event: SurfaceEvent) => {
    // F5: capture the trigger BEFORE the transition removes it — rule 8's
    // window-close on a non-investigation screen returns focus there.
    const trigger = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    // #373 cutover (plan v6): the machine's context carries the RAW route
    // id (claims never open over a mounted route, rrId-report lag included)
    // and the case-less projection (P2 reclaim candidates, oldest-first —
    // descriptor append order; a session leaves the set when its handle
    // reports an rrId). Both project from refs at dispatch time, mirroring
    // the existing ref-feeding discipline (no memo churn).
    const transition = surfaceTransition(popoverWindowRef.current, event, {
      mountedRouteSessionId: mountedPaneIdRef.current,
      rawMountedRouteSessionId: rawMountedRouteRef.current,
      caseLessSessionIds: surfaceStateRef.current.descriptors
        .filter((d) => handlesRef.current[d.paneId]?.rrId === undefined)
        .map((d) => d.paneId),
      sessions: sessionInputsRef.current,
    });
    const changed = transition.window !== popoverWindowRef.current;
    if (changed) {
      popoverWindowRef.current = transition.window;
      setPopoverWindow(transition.window);
    }
    if (transition.announcement !== null) setAnnouncement(transition.announcement);
    applyFocus(transition.focus, trigger);
    return changed;
  }, [applyFocus]);

  // Flush the unused restored stores collected by the restore updater
  // (F16: effects own the side effects; updaters stay pure). F3 (round 2):
  // the skip paths return `prev`, so the registry IDENTITY never changes and
  // an effect keyed on it would never run — the scheduled flush below is the
  // real path; the effect stays as a commit-time backstop.
  const flushPendingStoreCloses = useCallback(() => {
    if (pendingStoreCloseRef.current.length === 0) return;
    const stores = pendingStoreCloseRef.current;
    pendingStoreCloseRef.current = [];
    for (const store of stores) store.close();
  }, []);
  useEffect(() => {
    flushPendingStoreCloses();
  }, [surfaceState.registry, flushPendingStoreCloses]);



  // Liveness projections (R3/R4/R10): epochs advance on NEW terminal
  // segments and NEW decision requests only (a phase flip between two
  // observations of the same kind does not re-arm pop-out).
  useEffect(() => {
    const next: Record<string, SessionLivenessInput> = {};
    for (const descriptor of descriptors) {
      const handle = handles[descriptor.paneId];
      const phase = handle?.phase;
      const prev = epochsRef.current[descriptor.paneId] ?? { terminal: 0, decision: 0 };
      let { terminal, decision } = prev;
      if (isTerminalPhase(phase) && !isTerminalPhase(prev.prevPhase)) terminal += 1;
      if (isDecisionPhase(phase) && !isDecisionPhase(prev.prevPhase)) decision += 1;
      epochsRef.current[descriptor.paneId] = { terminal, decision, prevPhase: phase };
      next[descriptor.paneId] = { phase, streaming: handle?.streaming ?? false, terminalEpoch: terminal, decisionEpoch: decision };
    }
    if (JSON.stringify(next) !== JSON.stringify(sessionInputsRef.current)) {
      sessionInputsRef.current = next;
      setSessionInputs(next);
      // R4: feed liveness changes to sessions carrying a sticky dismissal
      // record — the only ones the event can affect.
      for (const [paneId, input] of Object.entries(next)) {
        if (popoverWindowRef.current.dismissed[paneId]) {
          applyTransition({ type: "liveness", sessionId: paneId, input });
        }
      }
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- epoch bookkeeping derives from committed handle state; applyTransition is a stable closure
  }, [handles, descriptors]);

  // Rule 3: the mounted route CHANGING away from a session is the
  // navigate-away event. The cutover drives mountedRouteSessionId; the
  // state machine decides pop-out vs background.
  useEffect(() => {
    const prev = prevMountedRef.current;
    prevMountedRef.current = mountedPaneId;
    if (prev === mountedPaneId) {
      // F7: the route id is NON-NULL but resolves to no registered session
      // (an investigation with no chat yet). The mounted route still owns
      // the surface — the window closes with window-close semantics.
      if (mountedRouteSessionId !== null && mountedPaneId === null) {
        applyTransition({ type: "route-conflict" });
      }
      return;
    }
    // CodeRabbit #382 (delta round): when the DESTINATION is an
    // investigation route (A->B, or A->an unregistered route handled by
    // route-conflict below), the navigate-away announcement would describe
    // a window that route-mounted/route-conflict immediately closes. The
    // window state ends identical either way; only the stale announcement
    // is removed by gating the dispatch on a NON-investigation destination.
    if (prev !== null && rawMountedRouteRef.current === null) {
      applyTransition({ type: "navigate-away", fromSessionId: prev, toRouteSessionId: mountedPaneId });
    }
    applyTransition({ type: "route-mounted", sessionId: mountedPaneId });
    if (mountedRouteSessionId !== null && mountedPaneId === null) {
      applyTransition({ type: "route-conflict" });
    }
  }, [mountedPaneId, mountedRouteSessionId, applyTransition]);
  const prevMountedRef = useRef<string | null>(mountedPaneId);

  // #373 cutover (plan v6, D4b): pendingRouteAttach clearing — per ROUTE
  // entry. An entry SURVIVES a route change away (a fresh session stays
  // "at its route" — ADR rule 3's stay-at-route class — and re-presents
  // when the operator returns; round-8 MINOR: keying by route keeps the
  // OTHER route's unresolved session attachable on return). An entry is
  // dropped when its session closes or its rrId RESOLVES (same-route
  // handover to the by-rrId resolution — which takes the NEWEST match —
  // or a cross-case break). The provider remount (the #373 lifecycle
  // binding in KubernautChat) is the clearer of last resort. Returning
  // the previous object keeps the state identity stable (no churn on
  // unrelated handle reports).
  // #394 §8 (execution-risk pin): this effect is declared BEFORE the
  // ref-mirror effects and the committed-open effect — deliberate. Its
  // queued deletions flush on the NEXT commit, so the committed-open
  // loop's incumbent/selection reads may briefly hold entries this
  // cleanup has already queued for deletion; traced consistent (a record
  // old enough to lose to a stale entry also loses to the live one, and
  // provablyEmpty re-verifies liveness). Do not reorder these effects.
  useEffect(() => {
    setPendingRouteAttach((prev) => {
      let changed = false;
      const next: Record<string, RouteAttachEntry> = {};
      // #394 §8: entries clear regardless of age — a closed/mismatched
      // pane's attach entry is stale by definition (destructure .paneId
      // only; the recordedAt/entrySeq stamps never gate THIS cleanup).
      for (const [routeId, entry] of Object.entries(prev)) {
        if (!descriptors.some((d) => d.paneId === entry.paneId) || handles[entry.paneId]?.rrId !== undefined) {
          changed = true;
          continue;
        }
        next[routeId] = entry;
      }
      return changed ? next : prev;
    });
    // CodeRabbit round-11: explicit selections clear the same way — the
    // session closing or its rrId drifting off the key it was recorded
    // under (identity-stable: the previous object returns when nothing
    // changed).
    setRouteSelection((prev) => {
      let changed = false;
      const next: Record<string, { paneId: string; recordedAt: number }> = {};
      for (const [rrId, selection] of Object.entries(prev)) {
        if (!descriptors.some((d) => d.paneId === selection.paneId) || handles[selection.paneId]?.rrId !== rrId) {
          changed = true;
          continue;
        }
        next[rrId] = selection;
      }
      return changed ? next : prev;
    });
  }, [descriptors, handles]);

  // ADR-014 §2 restore rule (parity): at load, the most recently saved
  // drawer seeds an owner; if none was saved, NO session opens.
  // Restore landing (maintainer decision, fresh-start point 2): the
  // restored owner seeds mounted in the BACKGROUND; the popover opens ONLY
  // when the restored session passes rule 3's liveness test — restored
  // content is cached (D10), so the only qualifying shape is a restored
  // pending-decision phase (restoredSessionOpensWindow).
  useEffect(() => {
    if (!scope) return;
    let cancelled = false;
    // The fence token at restore START; any later value means the surface
    // was fenced (or otherwise invalidated) while derivation was pending.
    // CodeRabbit #382 (follow-up): the fence is PROVIDER-LIFETIME — a NEW
    // restore (a scope change after sign-out) captures the ALREADY-bumped
    // token, so token equality alone would pass. The active-fence ref gates
    // that path too; only a provider remount (the #373 lifecycle binding)
    // starts a clean surface.
    const restoreFenceToken = fenceTokenRef.current;
    const fencedMidFlight = () => surfaceFencedRef.current || fenceTokenRef.current !== restoreFenceToken;
    void (async () => {
      const scopeKeys = await deriveChatHistoryScopeKeys(scope);
      if (fencedMidFlight()) {
        // Fenced mid-derivation: no restore, but the host must not strand
        // unprepared (the flag only gates presenter visibility).
        setInitialPrepared(true);
        return;
      }
      if (cancelled) return;
      if (!scopeKeys) {
        setInitialPrepared(true);
        return; // storage-denied degradation: sessions still open page-memory
      }
      try {
        sweepExpiredChatHistory(localStorage);
        sweepStalePartitions(localStorage, scopeKeys);
      } catch {
        /* best-effort mount sweeps; TTL covers */
      }
      if (cancelled) return;
      // A storage ACCESS exception anywhere in drawer preparation must never
      // strand the host unprepared — fail closed for the data (no restore),
      // fail open for the operator (sessions keep opening page-memory).
      try {
        const discovered = discoverMostRecentDrawer(localStorage, scopeKeys);
        const conversationId = discovered?.conversationId ?? generateConversationId();
        const keys = discovered
          ? { ...scopeKeys, snapshot: discovered.key }
          : await deriveChatHistoryKeys(scope, conversationId);
        if (fencedMidFlight()) {
          setInitialPrepared(true);
          return;
        }
        if (cancelled || !keys) {
          setInitialPrepared(true);
          return;
        }
        // NO fence clear here. A same-session fence means the drawer was
        // discarded (close) or swept — discovery skips fenced keys, and the
        // store's own load() refuses them; clearing would resurrect a
        // discarded conversation.
        const store = createChatHistoryStore({ keys, conversationId, onDegrade: () => { setDegradedNotice(DEGRADED_STORAGE_NOTICE); } });
        const restored = store.load();
        if (cancelled) { store.close(); return; }
        // A discovered-but-rejected drawer (fenced by load) opens NO
        // session — it was discarded by design.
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
              // Conscious acceptance (parity): the fence targets the
              // OPEN-TIME key — after a rotation the store writes the
              // successor key. The mode-all sweep above is the primary
              // wipe; this belt-and-braces fence covers the common
              // un-rotated case.
              addChatHistoryFence(localStorage, keys.snapshot, Date.now());
            },
          };
          // APPEND, never replace — a session opened inside this async
          // window must survive the restore. The one exception is a drawer
          // an existing session ALREADY owns — skipped, never appended as a
          // second owner.
          setSurfaceState((prev) => {
            if (prev.descriptors.some((d) => d.paneId === paneId)) return prev;
            // R18-5 (CodeRabbit #360 round 18, 4956070411): the discovered
            // key is compared against the session's CURRENT key AND EVERY
            // key retained by its history store (listDiscardTargetKeys, the
            // store seam this PR adds): a match on any of them skips;
            // a DISTINCT drawer still appends. Page-memory sessions (no
            // store) fall back to their open-time key — they never rotate.
            if (prev.descriptors.some((d) => d.history.store
              ? d.history.store.listDiscardTargetKeys().includes(keys.snapshot)
              : d.history.keys?.snapshot === keys.snapshot)) {
              pendingStoreCloseRef.current.push(store);
              return prev;
            }
            const result = openPane({ ...prev.registry, maxPanes: maxSessions }, { id: paneId, label });
            if (result.status !== "opened") {
              // F16: the refused path closes the unused restored store too.
              pendingStoreCloseRef.current.push(store);
              return prev;
            }
            return { registry: result.state, descriptors: [...prev.descriptors, { paneId, label, history }] };
          });
          // F3: flush unused restored stores after the transition commits.
          window.setTimeout(flushPendingStoreCloses, 0);
          // Restore landing: liveness-gated window (rule 3's test).
          const restoredInput: SessionLivenessInput = {
            phase: restored.phase ?? undefined,
            streaming: false, // restored content is cached (D10) — never live
            terminalEpoch: 0,
            decisionEpoch: 0,
          };
          // R3/R8 (F4) + F2 (round 2): a restore landing is only allowed on
          // a NON-investigation screen. The gate reads the RAW route id — the
          // resolved pane id is null until the owner reports its rrId, and a
          // restore has no owner yet, so gating on it would pop the window
          // over the very route the operator returned to. The announcement
          // is emitted only when the window actually opened.
          if (
            restoredSessionOpensWindow(restoredInput)
            && rawMountedRouteRef.current === null
            && mountedPaneIdRef.current !== paneId
          ) {
            // CodeRabbit #382 (delta round): the landing fires only when the
            // host has actually ADMITTED this exact descriptor (a cap-blocked
            // or duplicate-skipped restore never claimed it), the fence is
            // still clear, and the route is still non-investigation.
            // Rejected restores leave the window unoccupied and never strand
            // an invisible occupant. Admission is read from the committed
            // ref, which an effect syncs AFTER the commit — a bounded
            // macrotask retry covers the one-tick lag; a rejected restore
            // stays rejected and the loop gives up.
            // Fresh-eyes (delta round): the retry is deadline-based (not a
            // tick count) — under heavy commit load a valid restore's
            // admission can take longer than a fixed number of macrotasks,
            // and an eligible decision restore must not be silently dropped.
            const landingDeadline = Date.now() + 2_000;
            const tryLand = () => {
              if (cancelled) return;
              const admitted = surfaceStateRef.current.descriptors.some((d) => d.paneId === paneId);
              if (!admitted && Date.now() < landingDeadline) {
                window.setTimeout(tryLand, 0);
                return;
              }
              if (
                !admitted
                || fencedMidFlight()
                || rawMountedRouteRef.current !== null
              ) return;
              const opened = applyTransition({ type: "restore-landed", sessionId: paneId });
              if (opened) setAnnouncement("A restored investigation needs a decision in the chat window.");
            };
            window.setTimeout(tryLand, 0);
          }
        }
      } catch {
        /* Storage access denied mid-preparation: no restore, host proceeds. */
      }
      setInitialPrepared(true);
    })();
    return () => { cancelled = true; };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- scope identity is the preparation input; maxSessions is a presentation precondition read once at restore
  }, [scope]);

  const pendingRefusalRef = useRef<string | null>(null);
  // #373 cutover (plan v6): the open action's trigger element (rule 8's
  // focus fallback resolves to the button when the seat composer is not
  // focusable yet); captured at openSession entry, before any await.
  const openTriggerRef = useRef<HTMLElement | null>(null);
  // #373 cutover (plan v6): opens awaiting the COMMITTED descriptor. The
  // resolve tick can run before React commits (carried semantics), so the
  // window claim / seat attach is processed by the committed-open effect.
  const pendingOpenRef = useRef<{ paneId: string; rawAtOpen: string | null; recordedAt: number; entrySeq: number; enqueuedAt: number }[]>([]);
  // #373 cutover (plan v6, D4b): last-wins supersede — a repeat workspace
  // open replaces the attach record; the superseded session CLOSES (not
  // strands) when it is provably an empty duplicate: no rrId, no phase,
  // not streaming. Close goes through a ref (closeSession is declared
  // below openSession; the dep array cannot reference it).
  const closeSessionRef = useRef<(paneId: string) => void>(() => {});
  // #394 §8: the monotonic open-entry sequence — stamped at openSession
  // ENTRY beside recordedAtOpen, carried on the pendingOpen record AND the
  // attach entries. Two opens entering in one clock tick get equal
  // recordedAt stamps; strictly-newer is the LEXICOGRAPHIC comparison
  // (recordedAt >, OR == AND entrySeq >), so the newer entry never strands
  // as a same-ms duplicate of the incumbent (a strand path the tie-keeps-
  // incumbent rule alone would open). The routeSelection comparison stays
  // recordedAt-only: an operator click has no seq; a tie keeps the
  // selection (operator-latest-intent).
  const openEntrySeqRef = useRef(0);
  // #373 cutover (plan v6): ref mirror of pendingRouteAttach for
  // effect-time reads (the supersede check).
  const pendingRouteAttachRef = useRef<Record<string, RouteAttachEntry>>({});
  useEffect(() => { pendingRouteAttachRef.current = pendingRouteAttach; }, [pendingRouteAttach]);
  // #394 §8 (plan amendment 2): ref mirror of routeSelection for the same
  // effect-time reads — the committed-open supersede gates the attach write
  // on the route's SELECTION stamp too, so an older open can never steal
  // the seat from a NEWER explicit "Open panel →" selection through the
  // :248 attach preference (openPanel deletes the attach entry when the
  // pane's rrId is resolved, so the incumbent alone could not protect it).
  const routeSelectionRef = useRef<Record<string, { paneId: string; recordedAt: number }>>({});
  useEffect(() => { routeSelectionRef.current = routeSelection; }, [routeSelection]);
  // New-session entry (parity with openNewPane, minus the FAB): Rev 1 opens
  // sessions from the Investigations list/workspace (#373 cutover) through
  // this context seam. Atomic against interleaved opens: the registry and
  // descriptor transitions share ONE functional update.
  const openSession = useCallback(async (prompt: string): Promise<boolean> => {
    // #373 cutover (plan v6): rule-8 focus fallback anchor, and the
    // OPEN-TIME route captured BEFORE any await (round-8 MAJOR: capturing
    // rawAtOpen after the key-derivation await let an A→B navigation
    // mid-open attach a session seeded for case A at case B's seat — the
    // cross-case guard cannot catch a fresh session with no rrId). The
    // committed-open effect attaches only while the CURRENT route still
    // equals this captured id; a route that changed mid-open attaches
    // nothing and the session stays backgrounded with the rule-3/10
    // recovery paths.
    openTriggerRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const rawAtOpen = rawMountedRouteRef.current;
    // #389 strand 3: the open's INTENT timestamp — captured at ENTRY beside
    // rawAtOpen (not at the post-await push), so the committed-open
    // routeSelection supersede compares the operator's action ORDER, never
    // the derivation latency (a selection clicked mid-derivation is NEWER
    // intent and must survive this open's commit).
    const recordedAtOpen = Date.now();
    // #394 §8 (plan amendment 4): the monotonic ENTRY sequence, stamped
    // beside recordedAtOpen so same-tick opens stay strictly ordered.
    openEntrySeqRef.current += 1;
    const entrySeqOpen = openEntrySeqRef.current;
    // CodeRabbit #382 (delta round): a fenced surface admits nothing. The
    // TOKEN is checked (bumped synchronously at sign-out) — the state-mirrored
    // ref only catches up after the commit, so a sign-out landing mid-open
    // must still refuse admission below.
    if (surfaceFencedRef.current) return false;
    const openFenceToken = fenceTokenRef.current;
    const label = prompt.trim().length > 0 ? prompt.trim() : "New investigation";
    const conversationId = generateConversationId();
    // D2 fail-open for the operator, fail-closed for the data: a storage
    // denial degrades this session to page-memory — the open is never
    // blocked by storage problems (only the registry cap refuses).
    let keys = scope ? await deriveChatHistoryKeys(scope, conversationId) : null;
    let storageDenied = false;
    if (keys) {
      try {
        localStorage.setItem("__kn-surface-probe__", "1");
        localStorage.removeItem("__kn-surface-probe__");
      } catch {
        keys = null;
        storageDenied = true;
      }
    }
    // Fresh-eyes (delta round): re-check the TOKEN after the async
    // derivation — a sign-out that landed mid-open invalidates the attempt
    // before any descriptor is admitted.
    if (fenceTokenRef.current !== openFenceToken || surfaceFencedRef.current) return false;
    paneIdRef.current += 1;
    const paneId = `pane-${paneIdRef.current}`;
    // Honest-refusal pre-check against the latest committed state; the
    // authoritative re-check happens inside the atomic transition below.
    const precheck = openPane({ ...surfaceStateRef.current.registry, maxPanes: maxSessions }, { id: paneId, label });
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
        if (keys) addChatHistoryFence(localStorage, keys.snapshot, Date.now());
      },
    };
    setBlockedMessage(null);
    if (storageDenied) setDegradedNotice(DEGRADED_STORAGE_NOTICE);
    // The authoritative cap check inside the updater must also publish the
    // refusal (two opens in one host event both pass the precheck against
    // the empty registry). A ref + effect flush keeps the updater pure.
    setSurfaceState((prev) => {
      if (prev.descriptors.some((d) => d.paneId === paneId)) return prev;
      const result = openPane({ ...prev.registry, maxPanes: maxSessions }, { id: paneId, label });
      if (result.status !== "opened") {
        if (result.message) pendingRefusalRef.current = result.message;
        return prev;
      }
      return { registry: result.state, descriptors: [...prev.descriptors, { paneId, label, history }] };
    });
    // Resolve AFTER the transition commits so the caller can distinguish a
    // refused open from a committed session. NOTE (carried semantics): this
    // tick can run BEFORE React commits the updater, so the boolean is only
    // authoritative for the SYNCHRONOUS refusal path. #373 cutover (plan
    // v6): the window claim / seat attach is processed by the
    // committed-open effect below, once the descriptor is observable.
    // #394 latent-Minor fix (architecture review): the prune window starts
    // at ENQUEUE — a slow key derivation (>2s) must not make the record dead
    // on arrival at the committed-open effect, dropping the only handoff
    // that attaches an ADMITTED session to the seat. recordedAt stays the
    // ENTRY-time intent stamp (the routeSelection supersede compares action
    // order, never derivation latency); enqueuedAt bounds the record's
    // post-derivation lifetime, matching the merge-base behavior.
    pendingOpenRef.current.push({ paneId, rawAtOpen, recordedAt: recordedAtOpen, entrySeq: entrySeqOpen, enqueuedAt: Date.now() });
    return new Promise<boolean>((resolve) => {
      setTimeout(() => {
        resolve(surfaceStateRef.current.descriptors.some((d) => d.paneId === paneId));
      }, 0);
    });
  }, [scope, maxSessions]);

  // Flush an authoritative refusal recorded by an updater.
  useEffect(() => {
    if (pendingRefusalRef.current === null) return;
    const message = pendingRefusalRef.current;
    pendingRefusalRef.current = null;
    setBlockedMessage(message);
  }, [surfaceState.registry]);

  // Track presentation changes: a session that stops being presented while
  // live gets the cached-until-new-content mark (D10 provenance).
  useEffect(() => {
    const prev = presentedPaneIdRef.current;
    presentedPaneIdRef.current = presentedPaneId;
    if (prev !== undefined && prev !== null && prev !== presentedPaneId) {
      setStaleSinceUnpresent((state) => ({ ...state, [prev]: handlesRef.current[prev]?.lastAgentText ?? "" }));
    }
  }, [presentedPaneId]);

  // Prune un-present marks whose session observed NEW live content — back
  // to live provenance. Prune ONLY on a content advance; the streaming
  // flag alone is not a new observation.
  useEffect(() => {
    const stale = Object.keys(staleSinceUnpresent).filter((paneId) => {
      const handle = handles[paneId];
      return handle !== undefined && (handle.lastAgentText ?? "") !== staleSinceUnpresent[paneId];
    });
    if (stale.length === 0) return;
    setStaleSinceUnpresent((prev) => {
      const next = { ...prev };
      for (const paneId of stale) delete next[paneId];
      return next;
    });
  }, [handles, staleSinceUnpresent]);

  // Session close (parity): closing is NOT Stop and NOT Cancel — the
  // session's own abandonment gate (reported by the owner host's handle)
  // dispatches the keepalive cancellation, then the conversation is
  // discarded: the CURRENT drawer is cleared AND fenced in one store
  // operation. A failed discard surfaces — never silently. Rev 1 rule 5:
  // session close happens only from the panel.
  // CodeRabbit #382 (delta round): a SYNCHRONOUS claim set — two
  // closeSession calls in one handler both read the same committed ref, so
  // the second would re-run abandonment/discard and its updater would call
  // closePane on an already-removed id (throws). The claim makes the close
  // idempotent before any side effect; the updater rechecks membership too.
  const closingRef = useRef<Set<string>>(new Set());
  const closeSession = useCallback((paneId: string) => {
    // A stale/double close (the panel and a late callback both firing) is a
    // no-op — the registry's closePane throws on an unknown pane and a
    // crash must never take the whole surface down (AC-12 availability).
    if (!surfaceStateRef.current.descriptors.some((d) => d.paneId === paneId)) return;
    if (closingRef.current.has(paneId)) return;
    closingRef.current.add(paneId);
    abandonRef.current[paneId]?.();
    const descriptor = surfaceStateRef.current.descriptors.find((d) => d.paneId === paneId);
    if (descriptor?.history.store) {
      // Tri-state mapping: `skipped-peer` = a fresh claim from another tab
      // kept the drawer; `skipped-unreadable`/`failed` = the discard could
      // not be verified or performed — the EXISTING degraded notice, never
      // the peer one (no peer is known to exist).
      const result = descriptor.history.store.clearAndFenceCurrent();
      if (result === "skipped-peer") {
        setDegradedNotice("Closed locally — kept in browser storage because another tab has this conversation open.");
      } else if (result === "skipped-unreadable" || result === "failed") {
        setDegradedNotice("Unable to discard this conversation from browser storage. It may reappear on reload.");
      }
    }
    applyTransition({ type: "session-closed", sessionId: paneId });
    setSurfaceState((prev) => {
      if (!prev.descriptors.some((d) => d.paneId === paneId)) return prev;
      return {
        registry: closePane(prev.registry, paneId),
        descriptors: prev.descriptors.filter((d) => d.paneId !== paneId),
      };
    });
    setHandles((prev) => {
      if (!(paneId in prev)) return prev;
      const next = { ...prev };
      delete next[paneId];
      return next;
    });
    delete abandonRef.current[paneId];
    delete signOutRef.current[paneId];
    // The claim is NOT released here — a second synchronous closeSession in
    // the same handler would pass both the claim check and the stale
    // membership ref (the ref syncs post-commit) and double-run the discard.
    // The committed-registry effect below releases it once the removal is
    // actually committed.
  }, [applyTransition]);
  // Fresh-eyes (delta round): release close claims only after the registry
  // commit lands — the claim's lifetime spans the commit, making the close
  // idempotent across synchronous duplicates.
  useEffect(() => {
    for (const id of closingRef.current) {
      if (!surfaceState.registry.panes.some((pane) => pane.id === id)) {
        closingRef.current.delete(id);
      }
    }
  }, [surfaceState.registry]);

  // #373 cutover (plan v6, D4b): the supersede-close seam (declared-order
  // indirection — openSession cannot list closeSession in its deps).
  useEffect(() => { closeSessionRef.current = closeSession; }, [closeSession]);

  // #373 cutover (plan v6): the committed-open effect — processes each
  // open ONCE its descriptor is observable in a committed render. A
  // workspace open (raw route matches the open-time route) attaches at the
  // panel seat via pendingRouteAttach and focuses the panel composer (R8);
  // a list open claims the window through session-opened — the machine's
  // raw-route gate makes that dispatch safe under any interleaving. A
  // route that changed between open and commit claims nothing (the window
  // never opens over a mounted route); the session stays backgrounded with
  // the rule-3/10 recovery paths. Refused opens never admit a descriptor;
  // their records prune after a bounded window (measured from open ENTRY —
  // #389: recordedAt is the entry-time intent stamp, so the window bounds
  // total record lifetime including derivation latency). Control
  // objectives: WCAG 4.1.3 (named focus target), AU-2/AU-3 (supersede close
  // runs the serialized discard path).
  useEffect(() => {
    const now = Date.now();
    const remaining: { paneId: string; rawAtOpen: string | null; recordedAt: number; entrySeq: number; enqueuedAt: number }[] = [];
    let attachChanged = false;
    // Round-9/10 NIT: same-tick double-open — the ref mirror lags this loop's
    // own setPendingRouteAttach calls, so a later record's supersede check
    // must prefer the loop-local justAttached map (the FRESHEST attach)
    // over the ref's stale entry; ref-first would make the map dead code
    // and strand the middle empty duplicate.
    const justAttached: Record<string, RouteAttachEntry> = {};
    // #394 §8 (plan amendment 3): the emptiness proof, extracted so BOTH the
    // winner's close of the superseded incumbent and the loser's SELF-close
    // run the SAME honest-dedup guard. Provably empty = live descriptor, no
    // rrId, no phase, not streaming, no agent text, never restored, no
    // user-sent content (round-6/7 MAJORs). Closing is the honest dedup: an
    // empty fresh conversation for the same case has no transcript to lose
    // and no live RR to abandon; keeping it would strand it invisible while
    // rule 10 counts it live (no Rev 1 recovery path). Residual
    // (owner-ratified D4b, plan §9 of #389's plan, scoped by #394 §8 to
    // OVERLAPPING EXPLICIT opens): a typed-unsent DRAFT in the superseded
    // composer is not visible to the host and is discarded with the
    // session — auto-vs-explicit ordering is what this slice corrects.
    const provablyEmpty = (paneId: string) =>
      surfaceStateRef.current.descriptors.some((d) => d.paneId === paneId)
      && handlesRef.current[paneId]?.rrId === undefined
      && handlesRef.current[paneId]?.phase === undefined
      && handlesRef.current[paneId]?.streaming !== true
      && !handlesRef.current[paneId]?.lastAgentText
      && handlesRef.current[paneId]?.restored !== true
      && handlesRef.current[paneId]?.hasUserContent !== true;
    for (const record of pendingOpenRef.current) {
      const admitted = descriptors.some((d) => d.paneId === record.paneId);
      if (!admitted) {
        // #394 latent-Minor fix: measured from ENQUEUE, not open entry — an
        // admitted-but-slow-derived session keeps its handoff (the 2s window
        // bounds post-derivation descriptor-visibility lag, as at the merge
        // base; refused opens still prune at the same bound).
        if (now - record.enqueuedAt < 2_000) remaining.push(record);
        continue;
      }
      if (surfaceFencedRef.current) continue;
      if (record.rawAtOpen !== null && rawMountedRouteRef.current === record.rawAtOpen) {
        const routeId = record.rawAtOpen;
        // #394 §8: newest-INITIATING-action-wins supersede (was D4b
        // last-COMMIT-wins). The incumbent attach and the route's explicit
        // selection both carry action stamps; this record may take the seat
        // only when it is STRICTLY newer than BOTH — a same-millisecond
        // tie on the attach falls to the entrySeq tiebreak (two opens in
        // one tick stay ordered), while a tie against the SELECTION keeps
        // the selection (an operator click has no seq; pre-fix code
        // violated its own documented tie rule here — :992 kept the
        // selection on ties while the attach write still dethroned it via
        // the :248 preference; the fix makes the tie rule honest).
        const incumbent = justAttached[routeId] ?? pendingRouteAttachRef.current[routeId];
        // CodeRabbit PR#396 (trivial, verified — cell POPOVER-073): a
        // RETIRED entry must not veto. The cleanup effect only QUEUES the
        // deletion of a dead pane's attach entry; in the same commit, the
        // ref mirror still serves its stamp. An incumbent therefore vetoes
        // only while its pane is LIVE — a dead incumbent is no incumbent
        // (pre-fix, its stale stamp made the older record a "loser" that
        // self-closed, losing the handoff with no retry). A LIVE but
        // rrId-RESOLVED incumbent still vetoes: its pane owns the case
        // by-rrId (newest-match), and an older duplicate must not steal
        // the seat back through the attach preference.
        const incumbentLive = incumbent !== undefined
          && surfaceStateRef.current.descriptors.some((d) => d.paneId === incumbent.paneId);
        const newerThanAttach = !incumbentLive
          || record.recordedAt > incumbent.recordedAt
          || (record.recordedAt === incumbent.recordedAt && record.entrySeq > incumbent.entrySeq);
        // The selection vetoes under the SAME liveness discipline the
        // mountedPaneId resolution applies (live pane, rrId still matching
        // the route) — a retired selection (pane closed or rrId drifted,
        // its deletion merely queued) cannot veto an admitted open either.
        const selection = routeSelectionRef.current[routeId];
        const selectionLive = selection !== undefined
          && surfaceStateRef.current.descriptors.some((d) => d.paneId === selection.paneId)
          && handlesRef.current[selection.paneId]?.rrId === routeId;
        const newerThanSelection = !selectionLive || record.recordedAt > selection.recordedAt;
        if (!newerThanAttach || !newerThanSelection) {
          // LOSER (plan amendments 3 and 10): an older record's commit
          // attaches NOTHING — it does not close the newer pane, does not
          // replace the attach, and skips the routeSelection supersede
          // TOGETHER with the attach write (one gate, never two — a split
          // could clear a newer selection while skipping the write). The
          // loser's own pane self-closes when it passes the SAME emptiness
          // proof (the dishonesty the old D4b comments named: a stranded
          // empty duplicate rule 10 counts live); otherwise it stays
          // backgrounded with the rule-3/10 recovery paths. Never close the
          // pane an incumbent attach or explicit selection still presents.
          if (
            record.paneId !== incumbent?.paneId
            && record.paneId !== selection?.paneId
            && provablyEmpty(record.paneId)
          ) {
            closeSessionRef.current(record.paneId);
          }
          continue;
        }
        // WINNER: close the incumbent only when the record is strictly
        // newer AND the incumbent is provably an empty duplicate (the
        // full guard — a typed draft is NOT protected, the owner-ratified
        // explicit-vs-explicit residual).
        if (incumbent !== undefined && incumbent.paneId !== record.paneId && provablyEmpty(incumbent.paneId)) {
          closeSessionRef.current(incumbent.paneId);
        }
        const entry: RouteAttachEntry = { paneId: record.paneId, recordedAt: record.recordedAt, entrySeq: record.entrySeq };
        setPendingRouteAttach((prevMap) => ({ ...prevMap, [routeId]: entry }));
        justAttached[routeId] = entry;
        attachChanged = true;
        // #389 strand 3 (PR#376 r4987842526): the later workspace open is the
        // operator's LATEST intent for this route — it supersedes the route's
        // earlier explicit "Open panel →" selection (the symmetric twin of
        // openPanel's pendingRouteAttach supersede in openPanel below). STRICTLY older
        // only: an openPanel clicked while THIS open was still uncommitted is
        // newer intent and survives; a same-millisecond tie keeps the
        // selection. Control objectives: AU-2/AU-3 — the presented
        // conversation matches the operator's latest action.
        setRouteSelection((prev) => {
          // #394 §8 (fresh-eyes NIT): a record reaching here is a WINNER —
          // strictly newer than the selection (the :1022 gate) — so the tie
          // arm of this >= is dead by construction; the tie was resolved one
          // gate earlier, in the record's favor. Kept defensive in case the
          // winner gate ever changes.
          const selection = prev[routeId];
          if (selection === undefined || selection.recordedAt >= record.recordedAt) return prev;
          const next = { ...prev };
          delete next[routeId];
          return next;
        });
      } else if (record.rawAtOpen === null && rawMountedRouteRef.current === null) {
        // CodeRabbit round-11 (Minor, verified): ONLY a LIST open (captured
        // route-less at entry) may claim the window. A WORKSPACE open whose
        // route changed before commit stays backgrounded — no seat, no
        // popover claim over an unrelated screen — with the rule-3/10
        // recovery paths, exactly as the effect's header comment promises.
        applyTransition({ type: "session-opened", sessionId: record.paneId });
      }
    }
    pendingOpenRef.current = remaining;
    if (attachChanged) applyFocus("panel-composer", openTriggerRef.current);
  }, [descriptors, applyTransition, applyFocus]);

  // ---- #389 strand 1: the pending workspace-open intent's PROVIDER-side
  // consumption (plan §3.3). Declared after the ref-sync effect and the
  // cleanup effect (rawMountedRouteRef fresh; the attach-entry re-verify
  // below — not declaration order — is the stale-entry mechanism).
  // DROP/DEFER/HOLD/PROCEED per the ratified table:
  //  DROP — a handle resolved to the intent's rrId, or the route carries a
  //    LIVE unresolved attach: the EXISTING session presents at the seat
  //    (never a double-open; AU-2/AU-3 attribution follows the operator's
  //    navigation).
  //  DEFER — any live descriptor's handle is still rrId-unresolved
  //    (route-match required): a bounded window ending at the first rrId
  //    report. The one-shot patience timer (armedAt + 15s) re-evaluates for
  //    the genuinely case-less session that never reports; it reads the REF
  //    MIRRORS (never a stale closure) and may only DROP or PROCEED — a
  //    HOLD landing leaves the intent armed.
  //  HOLD — the route left: keep armed, schedule nothing (the
  //    mountedRouteSessionId dep flip re-evaluates on the next arrival).
  //  PROCEED — openSession(`Investigate case ${rrId}`); the committed-open
  //    machinery attaches at the panel seat. Exactly-once through the
  //    token-keyed ref claim (StrictMode double-invocation safe).
  const consumedIntentTokenRef = useRef<number | null>(null);
  const unresolvedPaneIds = useMemo(
    () => descriptors.filter((d) => handles[d.paneId]?.rrId === undefined).map((d) => d.paneId).join("\0"),
    [descriptors, handles],
  );
  // #392 CodeRabbit round-2 (r4994031548 + arch stale-approval): route
  // departure DEMOTES an armed intent back to requested. A DEDICATED effect
  // keyed on the committed route (the consumption effect cannot tell why it
  // re-ran — its unresolved-set dep flips on any session's rrId report, so
  // HOLD there must not double as the departure signal). Idempotent bridge
  // setter: re-runs churn nothing. The mount-time case (host mounting
  // while its route report lags one commit — the child's report is a child
  // effect) can spuriously demote an on-route armed intent; that is the
  // fail-safe side of the route-report-lag tension (a stale open before
  // demotion is the alternative) and the settle re-arms from the next
  // verified read. The settle
  // effect re-arms from the next verified workspace read on return; the
  // patience timer's own HOLD landing cannot fire a stale open after
  // demotion (the consumption effect early-returns on status !== "armed").
  useEffect(() => {
    if (pendingWorkspaceOpen === null) return;
    if (pendingWorkspaceOpen.status !== "armed") return;
    if (pendingWorkspaceOpen.rrId === mountedRouteSessionId) return;
    onResetWorkspaceOpen?.(pendingWorkspaceOpen.rrId);
  }, [mountedRouteSessionId, pendingWorkspaceOpen, onResetWorkspaceOpen]);

  useEffect(() => {
    if (pendingWorkspaceOpen === null || pendingWorkspaceOpen.status !== "armed") return;
    const intent = pendingWorkspaceOpen;
    // The token ref-claim guards EVERY path (not just PROCEED): with a
    // cleared bridge the prop flips to null and the re-run is a no-op, but
    // a re-run against a still-armed prop (deps flipping after the
    // consumption's own openSession admitted a descriptor) must never
    // consume twice.
    if (consumedIntentTokenRef.current === intent.token) return;
    const consume = () => onConsumeWorkspaceOpen?.(intent.token);
    // #394 §8: entries are {paneId, recordedAt, entrySeq} — the consumption
    // re-verify reads entry.paneId (the stamps never gate the liveness
    // proof: a live unresolved attach presents at the seat whatever action
    // attached it).
    const attachIsLive = (entry: RouteAttachEntry | undefined) => entry !== undefined
      && surfaceStateRef.current.descriptors.some((d) => d.paneId === entry.paneId)
      && handlesRef.current[entry.paneId]?.rrId === undefined;
    // #392 CodeRabbit arch finding: bind consumption to the authenticated
    // lifecycle that REQUESTED the intent. The bridge slot survives a keyed
    // provider replacement (principal/session/source swap without a
    // sign-out event), so verify the intent's ownerScope stamp against THIS
    // provider's scope BEFORE the route-match HOLD — a foreign or unstamped
    // intent is consumed-and-dropped (fail closed; never lingers armed for
    // a successor to re-evaluate, never opens).
    const ownerScopeMatches = scope !== undefined
      && intent.ownerScope !== null
      && intent.ownerScope.source === scope.source
      && intent.ownerScope.principal === scope.principal
      && intent.ownerScope.session === scope.session;
    if (!ownerScopeMatches) {
      consumedIntentTokenRef.current = intent.token;
      consume(); // DROP: provenance mismatch — never a predecessor's open.
      // (Declared BEFORE the initialPrepared guard below — provenance is
      // knowable without restoration, so a foreign intent never lingers
      // armed through the restoration window for a successor to
      // re-evaluate; fresh-eyes round-2.)
      return;
    }
    // #392 CodeRabbit round-2 (r4994031540): wait for initial restoration —
    // an intent arming while scope-key derivation is in flight must not open
    // a fresh session before the restored same-case descriptor is admitted
    // (a duplicate). The DROP branch then sees the restored descriptor; a
    // restored-but-rrId-unreported session rides DEFER until its rrId
    // reports. No deadlock: every live-host path sets initialPrepared true
    // (cancelled paths are post-unmount only).
    if (!initialPrepared) return;
    if (rawMountedRouteRef.current !== intent.rrId) return; // HOLD — a one-commit transient: the dedicated demotion effect below flips the intent to requested in this same commit
    if (surfaceStateRef.current.descriptors.some((d) => handlesRef.current[d.paneId]?.rrId === intent.rrId)) {
      consumedIntentTokenRef.current = intent.token;
      consume(); // DROP: an existing session already owns this case
      return;
    }
    if (attachIsLive(pendingRouteAttachRef.current[intent.rrId])) {
      consumedIntentTokenRef.current = intent.token;
      consume(); // DROP: the route's own unresolved attach presents at the seat
      return;
    }
    if (surfaceStateRef.current.descriptors.some((d) => handlesRef.current[d.paneId]?.rrId === undefined)) {
      // DEFER: one-shot patience timer; the callback reads the ref mirrors.
      const timer = window.setTimeout(() => {
        if (consumedIntentTokenRef.current === intent.token) return;
        if (rawMountedRouteRef.current !== intent.rrId) return; // HOLD — a one-commit transient: the dedicated demotion effect below flips the intent to requested in this same commit landing: leave armed
        const resolvedNow = surfaceStateRef.current.descriptors.some((d) => handlesRef.current[d.paneId]?.rrId === intent.rrId);
        const attachLiveNow = attachIsLive(pendingRouteAttachRef.current[intent.rrId]);
        consumedIntentTokenRef.current = intent.token;
        consume();
        if (resolvedNow || attachLiveNow) return; // DROP at fire
        void openSession(`Investigate case ${intent.rrId}`); // PROCEED at fire
      }, Math.max(0, (intent.armedAt ?? Date.now()) + 15_000 - Date.now()));
      return () => window.clearTimeout(timer);
    }
    // PROCEED — the entry ref-claim already returned on a consumed token;
    // consumed here BEFORE the side effect (StrictMode re-runs setup before
    // the state update flushes; the idempotent transition alone cannot
    // dedupe the effect body).
    consumedIntentTokenRef.current = intent.token;
    consume();
    void openSession(`Investigate case ${intent.rrId}`);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- the table's inputs: the intent prop, the committed route, and the unresolved-set identity (flips on rrId reports); refs cover the rest
  }, [pendingWorkspaceOpen, mountedRouteSessionId, unresolvedPaneIds, openSession, onConsumeWorkspaceOpen, initialPrepared]);

  // Per-session projections (parity: isolation): projected from each
  // session's OWN handle only.
  const snippets = useMemo<PaneSnippet[]>(() => descriptors.map((descriptor) => {
    const handle = handles[descriptor.paneId];
    const retainedSinceUnpresent = staleSinceUnpresent[descriptor.paneId] !== undefined;
    return projectPaneSnippet(descriptor.paneId, {
      label: descriptor.label,
      rrId: handle?.rrId,
      phase: handle?.phase,
      streaming: handle?.streaming ?? false,
      lastAgentText: handle?.lastAgentText,
      active: presentedPaneId === descriptor.paneId,
      restored: (handle?.restored ?? false) || retainedSinceUnpresent,
    });
  }), [descriptors, handles, presentedPaneId, staleSinceUnpresent]);

  // Rule 10 projections: "Investigations · N live" for the nav item and
  // "N more live" for the titlebar — a projection, never a second window.
  const liveCounts = useMemo(
    () => projectLiveCounts(sessionInputs, popoverWindow.sessionId),
    [sessionInputs, popoverWindow.sessionId],
  );

  // #389 strand 1: the mounted route whose UNRESOLVED attach currently
  // presents at the seat — the live-at-route gate's second disjunct (plan
  // §3.4b). A session attached at the route presents at the seat precisely
  // while its rrId is unresolved; without this field a terminal workspace
  // would replace a LIVE session's seat with the read-only history view
  // during the lag window (rule 11 violation). Deliberately CONSERVATIVE
  // vs the plan's `presentedPaneId === pendingRouteAttach[route]` wording:
  // keyed on the attach entry being live-and-unresolved for the MOUNTED
  // route (suppression of the terminal branch in more shapes, never
  // fewer — a dead-pane entry cannot hold the panel branch open).
  const unresolvedSeatAttachRoute = useMemo(() => {
    if (mountedRouteSessionId === null) return null;
    const attached = pendingRouteAttach[mountedRouteSessionId]?.paneId;
    if (attached === undefined) return null;
    if (!descriptors.some((d) => d.paneId === attached)) return null;
    if (handles[attached]?.rrId !== undefined) return null;
    return mountedRouteSessionId;
  }, [mountedRouteSessionId, pendingRouteAttach, descriptors, handles]);

  // Rule 13 (F13): sign-out closes the window together with its session —
  // no orphan input, no orphan window. The page-wide auth lifecycle
  // broadcasts "signout-started"; every session vacates the surface and the
  // window closes with it (the window state machine drops the dismissal
  // records through the same session-closed events).
  useEffect(() => {
    const unsubscribe = subscribeAuthLifecycleNotifications((notification) => {
      if (notification?.action !== "signout-started") return;
      // Synchronous invalidation: pending restores/landings/opens observe
      // the bumped token on their next check and abort before admission.
      fenceTokenRef.current += 1;
      surfaceFencedRef.current = true;
      setSurfaceFenced(true);
      for (const descriptor of surfaceStateRef.current.descriptors) {
        applyTransition({ type: "session-closed", sessionId: descriptor.paneId });
      }
      // Owners stay mounted: their own auth fence (M-7) and sign-out sweep
      // run from the owner lifecycle; the host removes every presented
      // surface (panel seat and window) through the fence.
    });
    return unsubscribe;
  }, [applyTransition]);

  // Claim heartbeat (parity, review 6374708954): 45s refresh + prune while
  // any session is open, so an idle-open peer still reads as live to
  // another tab's destructive close. Stops when no sessions remain.
  useEffect(() => {
    if (descriptors.length === 0) return;
    const refresh = () => { for (const d of descriptors) d.history.store?.refreshOwnClaim(); };
    refresh();
    const timer = window.setInterval(refresh, 45_000);
    return () => window.clearInterval(timer);
  }, [descriptors]);

  // Rule 5: "Return to case" — the word-labelled, sticky window close.
  const returnToCase = useCallback(() => applyTransition({ type: "return-to-case" }), [applyTransition]);
  // Rule 5: "Open panel →" — the window closes, the session re-attaches at
  // its route; navigation itself is the cutover's seam.
  const openPanel = useCallback((paneId: string) => {
    applyTransition({ type: "open-panel", sessionId: paneId });
    const rrId = handlesRef.current[paneId]?.rrId;
    // CodeRabbit round-11: an explicit panel re-attach must present THE
    // session the operator chose — recorded against its rrId so the route
    // resolution prefers it over a newer session sharing the rrId (rule 5).
    // The same rrId's pending workspace-open attach is SUPERSEDED: the
    // openPanel is the operator's LATEST intent for that route.
    if (rrId !== undefined) {
      setRouteSelection((prev) => ({ ...prev, [rrId]: { paneId, recordedAt: Date.now() } }));
      setPendingRouteAttach((prev) => {
        if (rrId in prev) {
          const next = { ...prev };
          delete next[rrId];
          return next;
        }
        return prev;
      });
    }
    onNavigateToInvestigation?.(rrId ?? paneId);
  }, [applyTransition, onNavigateToInvestigation]);
  const popOut = useCallback((paneId: string) => applyTransition({ type: "manual-pop-out", sessionId: paneId }), [applyTransition]);
  const toggleCollapse = useCallback(() => {
    setPopoverWindow((prev) => ({ ...prev, collapsed: !prev.collapsed }));
  }, []);

  const hostValue = useMemo<InvestigationChatHostValue>(() => ({
    openSession,
    closeSession,
    popOut,
    openPanel,
    blockedMessage,
    setBlockedMessage,
    liveCount: liveCounts.liveCount,
    sessions: snippets,
    presentedPaneId: surfaceFenced ? null : presentedPaneId,
    /** #389: the route whose unresolved attach presents at the seat (or null). */
    unresolvedSeatAttachRoute,
    /**
     * the PRESENTED session's sign-out handle for the
     * banner chip — the same sweep + tombstone + boundary semantics the
     * retired chat-header avatar invoked. Null when nothing presents or the
     * surface is fenced; the chip's no-session fallback then ends the
     * session through the auth lifecycle (AC-12).
     */
    signOut: surfaceFenced || presentedPaneId === null || !handles[presentedPaneId]
      ? null
      // Ref-read at CALL time (the abandon discipline): the owner host
      // re-creates handleSignOut per report, so the banner must reach the
      // LATEST closure, never a dedupe-pinned stale one. Null until the
      // presented pane has REPORTED a handle — in the pre-report window the
      // chip's documented auth-lifecycle fallback owns the click (a
      // no-handle dispatcher here would silently skip the sweep).
      : (event) => {
        const dispatch = signOutRef.current[presentedPaneId];
        if (!dispatch) {
          // The close commit gap: the projection recomputes only at commit,
          // so a close landing between the chip's render and this click
          // leaves the dispatcher over a deleted entry. A silent no-op would
          // let the anchor navigate with NO local sweep or fence (AC-12) —
          // refuse the navigation instead. Not a user-facing compliance
          // concern: the host's transitions are urgent-priority setState
          // with no startTransition, so the gap closes at the batch
          // boundary before any user event task can run; only same-batch
          // programmatic invocation (the cell) reaches it.
          event.preventDefault();
        } else {
          dispatch(event);
        }
        // preventDefault is the failure signal on EVERY sign-out arm (the
        // pane's sweep/invalidate-failure catches, and the gap refusal
        // above). The presenter may be hidden (collapsed popover), so the
        // PAGE-level notice — not pane-local state — carries the
        // explanation; with the presenter expanded both surfaces render
        // (intentional duplication). Success navigates the page away, so
        // no notice can go stale after success.
        if (event.defaultPrevented) {
          setDegradedNotice("Sign-out did not complete — retry from the banner.");
        }
      },
  }), [openSession, closeSession, popOut, openPanel, blockedMessage, liveCounts.liveCount, snippets, surfaceFenced, presentedPaneId, unresolvedSeatAttachRoute, handles]);

  const popoverSession = popoverWindow.sessionId !== null
    ? snippets.find((s) => s.paneId === popoverWindow.sessionId) ?? null
    : null;

  const OwnerHost = presenter?.OwnerHost;
  const Presented = presenter?.Presenter ?? DisabledPresenterNotice;

  return (
    <PanelSeatRegistrarContext.Provider value={setPanelSeatEl}>
      <InvestigationChatHostContext.Provider value={hostValue}>
        {children}
        {/* Rule 3: the polite announcement region — auto-pop-out announces,
         * it never steals focus. */}
        <div className="kn-sr-only" role="status" aria-live="polite">{announcement}</div>
        {blockedMessage && (
          <div className="kn-surface-notice" role="alert">
            {blockedMessage}
            <button type="button" className="kn-surface-btn" onClick={() => setBlockedMessage(null)}>Dismiss</button>
          </div>
        )}
        {degradedNotice && (
          <div className="kn-surface-notice" role="status">
            {degradedNotice}
            <button type="button" className="kn-surface-btn" onClick={() => setDegradedNotice(null)}>Dismiss</button>
          </div>
        )}
        {/* The always-mounted owner hosts: every session's owner keeps
         * running regardless of presentation (subscriptions, gates,
         * pagehide abandonment, persistence); only the PRESENTED session
         * mounts a presenter. CSS display:none never unmounts an owner. */}
        <div className="kn-surface-owners" data-prepared={initialPrepared ? "true" : "false"} data-presented={presentedPaneId ?? ""}>
          {OwnerHost
            ? descriptors.map((descriptor) => {
                const presented = presentedPaneId === descriptor.paneId;
                const seat = presented
                  ? (mountedPaneId === descriptor.paneId ? panelSeatEl : popoverBodyEl)
                  : null;
                return (
                  <React.Fragment key={descriptor.paneId}>
                    <OwnerHost
                      paneId={descriptor.paneId}
                      history={descriptor.history}
                      active={presented}
                      onHandle={reportHandle}
                      fallbackTarget={presented && seat ? seat : null}
                    >
                      {presented && seat
                        ? createPortal(
                            // ADR-014 Rev 1 rule 6: the mount's MODE reaches
                            // the presenter subtree (context propagates
                            // through portals) — decision controls render on
                            // the panel, never in the popover.
                            <ChatSurfaceModeContext.Provider value={mountedPaneId === descriptor.paneId ? "panel" : "popover"}>
                              <Presented />
                            </ChatSurfaceModeContext.Provider>,
                            seat,
                          )
                        : null}
                    </OwnerHost>
                    {/* Registry-membership probe (CodeRabbit #400 round 15,
                        mirroring the seam-absent branch's placeholder
                        pattern below): an aria-hidden, zero-footprint row
                        per registry pane, because a displaced pane's owner
                        renders null — this is the only DOM observable of
                        registry membership for unpresented panes.
                        data-session-rr carries the handle-reported case id
                        once the owner reports it (absent attribute until
                        then). ATTRIBUTES ONLY by design (round 15
                        fresh-eyes): no text content — the pane label is
                        the full user prompt, and rendering it here would
                        both duplicate every prompt into the accessibility
                        tree and break unscoped getByText lookups in the
                        mock-lane e2e (standalone.spec.ts). */}
                    <div
                      data-session-placeholder={descriptor.paneId}
                      data-session-rr={handles[descriptor.paneId]?.rrId}
                      aria-hidden="true"
                      className="kn-sr-only"
                    />
                  </React.Fragment>
                );
              })
            : /* Presenter seam not wired (#377 pending): sessions stay
               * mounted as owners-less placeholders — dead-but-tested, the
               * host logic still runs and its cells pass. */
              descriptors.map((descriptor) => (
                <div key={descriptor.paneId} data-session-placeholder={descriptor.paneId} className="kn-sr-only">
                  {descriptor.label}
                </div>
              ))}
        </div>
        {/* Rule 7: panel XOR popover — the window renders only when a
         * session occupies it AND the mounted route is not presenting (the
         * state machine guarantees the invariant; the render guards it
         * defensively). */}
        {popoverSession && mountedPaneId === null && !surfaceFenced && (
          <ChatPopover
            windowState={popoverWindow}
            session={popoverSession}
            moreLive={liveCounts.moreLive}
            pendingDecision={isDecisionPhase(popoverSession.phase)}
            presenterWired={Boolean(presenter)}
            bodyRef={setPopoverBodyEl}
            onReturnToCase={returnToCase}
            onOpenPanel={() => popoverWindow.sessionId && openPanel(popoverWindow.sessionId)}
            onToggleCollapse={toggleCollapse}
          />
        )}
      </InvestigationChatHostContext.Provider>
    </PanelSeatRegistrarContext.Provider>
  );
}

function DisabledPresenterNotice() {
  return <p className="kn-surface-notice" role="status">{PRESENTER_UNWIRED_NOTICE}</p>;
}

function restoredLabel(restored: RestoredChatHistory | null): string {
  if (!restored) return "New investigation";
  const userText = restored.messages.find((m) => m.role === "user")?.text.slice(0, 48) ?? "";
  // F7 (round 2): a PRESENT-but-empty user text must not become an empty
  // dialog accessible name (WCAG 4.1.2).
  return userText.trim().length > 0 ? userText : "Restored conversation";
}

/** Host-facing seam for the cutover (#373): opening sessions from the
 * Investigations list/workspace, closing them from the panel, and the
 * rule-10 projections. */
export interface InvestigationChatHostValue {
  openSession: (prompt: string) => Promise<boolean>;
  /** Rule 5: the panel's REAL discard (✕ lives on the panel only). */
  closeSession: (paneId: string) => void;
  popOut: (paneId: string) => void;
  openPanel: (paneId: string) => void;
  blockedMessage: string | null;
  setBlockedMessage: (message: string | null) => void;
  /** Rule 10: "Investigations · N live" — the nav item mounts this. */
  liveCount: number;
  /** Per-session snippet projections (title, rrId, phase, provenance). */
  sessions: PaneSnippet[];
  /**
   * CodeRabbit round-11: the session currently presenting (the panel seat
   * when a route is mounted, else the popover occupant; null when nothing
   * presents). The panel's rule-5 close control keys on it.
   */
  presentedPaneId: string | null;
  /**
   * #389 strand 1: the mounted route whose UNRESOLVED workspace-open
   * attach currently presents at the seat (null when none) — the
   * live-at-route gate's second disjunct (plan §3.4b).
   */
  unresolvedSeatAttachRoute: string | null;
  /**
   * the PRESENTED session's sign-out handle for the
   * banner chip; null when nothing presents or the surface is fenced.
   * Failure contract: a preventDefaulted event (the pane's cleanup
   * failure, or the commit-gap refusal) surfaces the host's page-level
   * notice — the presenter may be hidden (collapsed popover).
   */
  signOut: ((event: React.MouseEvent<HTMLAnchorElement>) => void) | null;
}
const InvestigationChatHostContext = React.createContext<InvestigationChatHostValue | null>(null);
// eslint-disable-next-line react-refresh/only-export-components -- the alternative (moving the context) creates a runtime cycle with ChatContainer (same reason as useChatConversationSnapshot)
export function useInvestigationChatHost(): InvestigationChatHostValue | null {
  return React.useContext(InvestigationChatHostContext);
}

/**
 * PANEL-ATTACH SEAM (#373 cutover): render this in the investigation
 * screen's center column; the host portals the presented session's
 * presenter into it when the mounted route presents. The composition
 * (nav left / chat center / resizable 18–30% case-summary rail right) and
 * the rail resizer discipline stay with the cutover — this is only the
 * mount point.
 */
export function ChatSurfacePanelSeat() {
  const registrar = React.useContext(PanelSeatRegistrarContext);
  const register = useCallback((node: HTMLDivElement | null) => {
    registrar?.(node);
  }, [registrar]);
  return <div className="kn-chat-panel-seat" ref={register} data-seat="chat-surface-panel" />;
}
const PanelSeatRegistrarContext = React.createContext<((node: HTMLDivElement | null) => void) | null>(null);
