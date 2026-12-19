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
import { createContext, useCallback, useContext, useMemo, useRef, useState } from "react";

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
}

const InvestigationRouteBridgeContext = createContext<InvestigationRouteBridge | null>(null);

/**
 * The provider side lives in KubernautChat: the bridge state (the mounted
 * route id) feeds InvestigationChatHostProvider.mountedRouteSessionId, and
 * the registered navigator serves onNavigateToInvestigation. The state is
 * an Object.is-guarded setter so unrelated KubernautChat re-renders (auth
 * revalidation churn) never re-report an unchanged route.
 */
export function useInvestigationRouteBridgeState(): {
  bridge: InvestigationRouteBridge;
  mountedRoute: string | null;
  navigateToInvestigation: (rrId: string) => void;
} {
  const [mountedRoute, setMountedRoute] = useState<string | null>(null);
  const navigatorRef = useRef<((rrId: string) => void) | null>(null);
  const reportMountedInvestigation = useCallback((rrId: string | null) => {
    setMountedRoute((prev) => (Object.is(prev, rrId) ? prev : rrId));
  }, []);
  const registerNavigator = useCallback((navigateToWorkspace: (rrId: string) => void) => {
    navigatorRef.current = navigateToWorkspace;
  }, []);
  const bridge = useMemo<InvestigationRouteBridge>(
    () => ({ reportMountedInvestigation, registerNavigator }),
    [reportMountedInvestigation, registerNavigator],
  );
  const navigateToInvestigation = useCallback((rrId: string) => {
    navigatorRef.current?.(rrId);
  }, []);
  return { bridge, mountedRoute, navigateToInvestigation };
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
