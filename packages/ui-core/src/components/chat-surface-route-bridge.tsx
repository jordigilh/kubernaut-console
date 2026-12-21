/* eslint-disable react-refresh/only-export-components -- #373 cutover: this module is the investigation route-bridge SEAM (context + state hook + provider + consumer hook); the mixed exports are the module's contract, not a fast-refresh violation (same discipline as chat-surface.tsx). */
/**
 * #373 cutover (plan v6) — the investigation route bridge.
 *
 * The ONLY upward seam between the routed console (ConsoleApp, below the
 * chat-surface host) and KubernautChat (the host's mount point, above it):
 * the console reports the mounted investigation workspace's rrId and
 * registers its SPA navigator, so the chat-surface host receives
 * `mountedRouteSessionId` (ADR-014 Rev 1 rule 3/7: auto-pop-out triggers
 * and the never-pop-the-mounted-route gate) and can hand "Open panel →"
 * navigation back to the router (rule 5: the host never routes itself).
 *
 * Both directions fail closed without a provider: the pre-verification
 * standalone render mounts ConsoleApp WITHOUT KubernautChat (#163), so the
 * bridge hooks are optional and no-ops when absent.
 */
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";

export interface InvestigationRouteBridge {
  /**
   * The console reports the mounted workspace rrId — SYNCHRONOUSLY derived
   * from the route params (never gated on the async workspace read, so the
   * raw id is known at mount; ADR rule 3/7 timing). Null on every
   * non-investigation screen.
   */
  reportMountedInvestigation: (rrId: string | null) => void;
  /**
   * The console registers its rrId→route resolver for "Open panel →"
   * (rule 5: the host hands navigation to the router; the console owns
   * the path scheme).
   */
  registerNavigator: (navigateToWorkspace: (rrId: string) => void) => void;
  /**
   * #389 strand 1: record a pending per-case workspace-open intent (the
   * investigations list's "Chat" action). SINGLE slot — a later request
   * replaces an earlier one. The workspace read's settle (InvestigationsPage)
   * DROPS or ARMS it; the chat-surface host's provider-side consumption
   * effect CONSUMES an armed intent (opens the session at the panel seat).
   */
  requestWorkspaceOpen: (rrId: string) => void;
  /**
   * The settle half: `arm` transitions requested→armed (stamping armedAt;
   * idempotent for an already-armed intent), `drop` clears any UNCONSUMED
   * intent for that rrId (requested or armed — the round-11 `armed →
   * dropped` edge). Fail closed everywhere.
   */
  settleWorkspaceOpen: (rrId: string, outcome: "arm" | "drop") => void;
  /**
   * #392 CodeRabbit round-2 (r4994031548 + arch stale-approval): route
   * departure demotes an ARMED intent back to `requested` (token and
   * ownerScope preserved) — the returning operator's fresh workspace read
   * must re-authorize (re-arm) before the host may open; an armed verdict
   * never survives a route departure to fire on arrival. Idempotent for
   * non-armed intents and same-route calls.
   */
  resetWorkspaceOpen: (rrId: string) => void;
  /** #389: read-only view of the pending intent (the workspace's settle
   * effect keys on it; never mutated through this field). */
  pendingWorkspaceOpen: PendingWorkspaceOpen | null;
}

/**
 * #389 strand 1: the single-slot pending-open intent. `token` is the
 * monotonic identity the provider's consumption ref-claim keys on
 * (StrictMode-safe exactly-once `openSession`). Cleared by consumption,
 * a later request, or the sign-out fence (the bridge state lives ABOVE the
 * keyed provider, so the provider remount alone cannot clear it — the
 * subscription in useInvestigationRouteBridgeState does).
 *
 * #392 CodeRabbit arch finding: `ownerScope` binds the intent to the
 * authenticated lifecycle that REQUESTED it (the chat owner's persistence
 * scope: source+principal+session). The bridge slot survives a keyed
 * provider replacement (principal/session swap without a sign-out event),
 * so the consuming provider verifies its OWN scope against the stamp — a
 * replacement owner never consumes a predecessor's armed intent. Absent or
 * null stamps fail closed at consumption (drop, never open).
 */
export interface PendingWorkspaceOpen {
  rrId: string;
  token: number;
  status: "requested" | "armed";
  armedAt?: number;
  /** The requesting owner's scope triple, or null when no verified owner existed. */
  ownerScope: { source: string; principal: string; session: string } | null;
}


const InvestigationRouteBridgeContext = createContext<InvestigationRouteBridge | null>(null);

/**
 * The provider side lives in KubernautChat: the bridge state (the mounted
 * route id) feeds InvestigationChatHostProvider.mountedRouteSessionId, and
 * the registered navigator serves onNavigateToInvestigation. The state is
 * an Object.is-guarded setter so unrelated KubernautChat re-renders (auth
 * revalidation churn) never re-report an unchanged route.
 */
export function useInvestigationRouteBridgeState(ownerScope?: { source: string; principal: string; session: string } | null): {
  bridge: InvestigationRouteBridge;
  mountedRoute: string | null;
  navigateToInvestigation: (rrId: string) => void;
  pendingWorkspaceOpen: PendingWorkspaceOpen | null;
  consumeWorkspaceOpen: (token: number) => void;
  resetWorkspaceOpen: (rrId: string) => void;
  clearWorkspaceOpen: () => void;
} {
  const [mountedRoute, setMountedRoute] = useState<string | null>(null);
  const navigatorRef = useRef<((rrId: string) => void) | null>(null);
  const [pendingWorkspaceOpen, setPendingWorkspaceOpen] = useState<PendingWorkspaceOpen | null>(null);
  const intentTokenRef = useRef(0);
  // #392 arch finding: stamp the REQUESTING owner's scope (kept in a ref so
  // a KubernautChat re-render with a new identity does not resurrect an
  // older request's stamp).
  const ownerScopeRef = useRef<{ source: string; principal: string; session: string } | null>(ownerScope ?? null);
  useEffect(() => { ownerScopeRef.current = ownerScope ?? null; }, [ownerScope]);
  const reportMountedInvestigation = useCallback((rrId: string | null) => {
    setMountedRoute((prev) => (Object.is(prev, rrId) ? prev : rrId));
  }, []);
  const registerNavigator = useCallback((navigateToWorkspace: (rrId: string) => void) => {
    navigatorRef.current = navigateToWorkspace;
  }, []);
  const requestWorkspaceOpen = useCallback((rrId: string) => {
    intentTokenRef.current += 1;
    setPendingWorkspaceOpen({ rrId, token: intentTokenRef.current, status: "requested", ownerScope: ownerScopeRef.current });
  }, []);
  const settleWorkspaceOpen = useCallback((rrId: string, outcome: "arm" | "drop") => {
    setPendingWorkspaceOpen((prev) => {
      if (prev === null || prev.rrId !== rrId) return prev;
      if (outcome === "drop") return null;
      if (prev.status === "armed") return prev; // idempotent re-arm
      return { ...prev, status: "armed", armedAt: Date.now() };
    });
  }, []);
  /**
   * #392 round-2 (r4994031548): armed → requested demotion on route
   * departure — and #394 §7: on BOTH loading legs of the page's settle
   * effect (the workspace read or the case read returning to flight on a
   * same-route revalidation; an armed verdict is only valid while the read
   * that armed it stays settled). Idempotent: only a SAME-rrId ARMED intent
   * demotes (token and ownerScope preserved so the settle's re-arm on
   * return keeps the ref-claim coherent); every other shape returns prev,
   * so effect re-runs churn nothing.
   */
  const resetWorkspaceOpen = useCallback((rrId: string) => {
    setPendingWorkspaceOpen((prev) => (
      prev !== null && prev.rrId === rrId && prev.status === "armed"
        ? { ...prev, status: "requested", armedAt: undefined }
        : prev
    ));
  }, []);
  /** Consumption: the provider calls this after its ref-claim — clears the
   * slot only when the token still matches (a REPLACED intent is never
   * consumed by a stale in-flight open). */
  const consumeWorkspaceOpen = useCallback((token: number) => {
    setPendingWorkspaceOpen((prev) => (prev !== null && prev.token === token ? null : prev));
  }, []);
  /**
   * The sign-out fence clear — called from KubernautChat's EXISTING
   * auth-lifecycle subscription (the bridge state lives above the keyed
   * provider, so the provider remount alone cannot clear it). Deliberately
   * NOT its own subscribeAuthLifecycleNotifications call: a second
   * BroadcastChannel breaks single-channel harnesses (the real channel
   * delivers name-wide; a second instance doubles every emit recipient
   * count and test doubles route by instance).
   */
  const clearWorkspaceOpen = useCallback(() => setPendingWorkspaceOpen(null), []);
  const bridge = useMemo<InvestigationRouteBridge>(
    () => ({ reportMountedInvestigation, registerNavigator, requestWorkspaceOpen, settleWorkspaceOpen, resetWorkspaceOpen, pendingWorkspaceOpen }),
    [reportMountedInvestigation, registerNavigator, requestWorkspaceOpen, settleWorkspaceOpen, resetWorkspaceOpen, pendingWorkspaceOpen],
  );
  const navigateToInvestigation = useCallback((rrId: string) => {
    navigatorRef.current?.(rrId);
  }, []);
  return { bridge, mountedRoute, navigateToInvestigation, pendingWorkspaceOpen, consumeWorkspaceOpen, resetWorkspaceOpen, clearWorkspaceOpen };
}

export function InvestigationRouteBridgeProvider({
  bridge,
  children,
}: {
  bridge: InvestigationRouteBridge;
  children: React.ReactNode;
}) {
  return <InvestigationRouteBridgeContext.Provider value={bridge}>{children}</InvestigationRouteBridgeContext.Provider>;
}

/**
 * The consumer side (ConsoleApp). Returns null outside KubernautChat — the
 * pre-verification render has no host to report to and no navigator to
 * register (fail closed, never a throw).
 */
export function useInvestigationRouteBridge(): InvestigationRouteBridge | null {
  return useContext(InvestigationRouteBridgeContext);
}
