// Neutral production screen-renderer registry (#114).
//
// Maps console screen IDs to their purpose-built production renderers. Screens
// without an entry keep the honest NotLiveReadyScreen fallback from #169.
// Parallel console-screen work (#112/#113) appends its own entries without
// touching other screens' modules; keep this registry append-only.
//
// The optional context carries host-supplied services (currently the
// kubernaut#2749 audit lifecycle adapter); renderers fall back to the honest
// not-live-ready state when it is absent.

import type { ReactNode } from "react";
import type { ConsoleRoute, ConsoleScreenId } from "./routes";
import type { AuditLifecycleAdapter } from "./audit-adapter";
import { AuditEventLiveScreen, AuditTrailLiveScreen } from "./audit-live";

export interface ConsoleScreenContext {
  /** Live kubernaut#2749 correlation-ID lifecycle read; absent ⇒ not-live-ready. */
  auditAdapter?: AuditLifecycleAdapter;
}

export type ConsoleScreenRenderer = (route: ConsoleRoute, context?: ConsoleScreenContext) => ReactNode;

export const consoleScreenRenderers: Partial<Record<ConsoleScreenId, ConsoleScreenRenderer>> = {
  "governance.audit": (route, context) => <AuditTrailLiveScreen route={route} adapter={context?.auditAdapter} />,
  "audit.event": (route, context) => <AuditEventLiveScreen route={route} adapter={context?.auditAdapter} />,
};
