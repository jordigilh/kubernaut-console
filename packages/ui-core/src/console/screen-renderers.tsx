// Neutral production screen-renderer registry (#114).
//
// Maps console screen IDs to their purpose-built production renderers. Screens
// without an entry keep the honest NotLiveReadyScreen fallback from #169.
// Parallel console-screen work (#112/#113) appends its own entries without
// touching other screens' modules; keep this registry append-only.

import type { ReactNode } from "react";
import type { ConsoleRoute, ConsoleScreenId } from "./routes";
import { AuditEventScreen, AuditTrailScreen } from "./audit-screen";

export type ConsoleScreenRenderer = (route: ConsoleRoute) => ReactNode;

export const consoleScreenRenderers: Partial<Record<ConsoleScreenId, ConsoleScreenRenderer>> = {
  "governance.audit": (route) => <AuditTrailScreen route={route} />,
  "audit.event": (route) => <AuditEventScreen route={route} />,
};
