// Auth-lifecycle fence for the investigations read service (#171, REST era).
//
// The page-level signedOut latch only voids reads in flight when a
// signout-started notification arrives; a route change or remount resets it
// and would issue fresh reads. This host-level wrapper restores the deleted
// session manager's essential guarantee at the service boundary: after a
// signout-started notification, every read fails closed as forbidden until a
// well-formed revalidate notification unlatches it. Malformed cross-tab
// payloads (undefined) neither latch nor unlatch. Read-only screens hold no
// drafts, so there is nothing else to fence.

import { subscribeAuthLifecycleNotifications } from "./auth-notifications";
import type { InvestigationsReadService } from "../console/investigations-page";

const DENIED = { status: "forbidden" as const, message: "Authentication is required for investigation reads." };

export interface FencedInvestigationsReadService extends InvestigationsReadService {
  /** Test seam: drop the auth-lifecycle subscription. */
  dispose: () => void;
}

export function fenceInvestigationsReadService(
  service: InvestigationsReadService,
  subscribe: typeof subscribeAuthLifecycleNotifications = subscribeAuthLifecycleNotifications,
): FencedInvestigationsReadService {
  let signedOut = false;
  const unsubscribe = subscribe((notification) => {
    if (notification?.action === "signout-started") {
      signedOut = true;
      return;
    }
    // A malformed cross-tab payload (undefined) is not a revalidate.
    if (notification === undefined) return;
    // A well-formed revalidate re-establishes the authenticated session.
    signedOut = false;
  });
  // The subscription lives for the document lifetime (the host wires this
  // once at module scope); the dispose handle is kept for tests.
  return {
    readList: (request) => (signedOut ? Promise.resolve({ ...DENIED }) : service.readList(request)),
    readCase: (rrId) => (signedOut ? Promise.resolve({ ...DENIED }) : service.readCase(rrId)),
    readWorkspace: (rrId) => (signedOut ? Promise.resolve({ ...DENIED }) : service.readWorkspace(rrId)),
    dispose: unsubscribe,
  };
}
