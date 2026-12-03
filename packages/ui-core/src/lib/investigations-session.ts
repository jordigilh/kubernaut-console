// Investigations session manager (#171): host-owned transport scope for the
// recorded-investigation reads.
//
// Owns one scoped MCP client (proxy mode, same-origin /mcp) and exposes a
// referentially stable `call` seam for createInvestigationsRead. Auth
// lifecycle notifications (auth-notifications.ts) drive it: a
// "signout-started" fence invalidates the client and fails subsequent reads
// closed as forbidden until a later revalidate; any other notification
// (revalidate) recreates the client so reads never ride a session that
// predates an auth transition.
//
// Deliberately narrower than PR #220's ApprovalsSessionManager: these screens
// are read-only with no drafts or receipts, so there is no reviewer identity
// or per-episode fence state to own, and backend-incarnation fencing is not
// adopted — the scoped client's expired-session re-handshake on a later
// explicit call is the accepted fallback for a read-only surface. If a future
// write surface lands here, revisit both decisions.
import { subscribeAuthLifecycleNotifications } from "./auth-notifications";
import { createScopedMcpClient } from "./scoped-mcp-client";
import type { McpResult } from "./mcp-client";

export interface InvestigationsScopedClientHandle {
  call: (name: string, args: Record<string, string>) => Promise<McpResult>;
  invalidate: () => void;
}

export interface InvestigationsSessionOptions {
  /** Test seam: scoped-client factory. */
  createClient?: () => InvestigationsScopedClientHandle;
  /** Test seam: notification subscription source. */
  subscribe?: (callback: (notification: { action?: "signout-started" } | undefined) => void) => () => void;
}

const FENCED_CALL: McpResult = { error: { code: 401, message: "Authentication is required for investigation reads." } };

export class InvestigationsSessionManager {
  private readonly subscribeNotifications: (callback: (notification: { action?: "signout-started" } | undefined) => void) => () => void;
  private client: InvestigationsScopedClientHandle;
  private readonly createClient: NonNullable<InvestigationsSessionOptions["createClient"]>;
  private unsubscribe: (() => void) | null = null;
  private fenced = false;
  private disposed = false;

  constructor(options: InvestigationsSessionOptions = {}) {
    this.createClient = options.createClient ?? (() =>
      createScopedMcpClient({ authMode: "proxy" }));
    this.subscribeNotifications = options.subscribe ?? subscribeAuthLifecycleNotifications;
    this.client = this.createClient();
  }

  start(): void {
    if (this.unsubscribe || this.disposed) return;
    this.unsubscribe = this.subscribeNotifications((notification) => {
      if (this.disposed) return;
      if (notification?.action === "signout-started") {
        // Invalidate before fencing: an in-flight read from the old client
        // resolves to its fence error, never to post-signout data.
        this.client.invalidate();
        this.fenced = true;
        return;
      }
      // A malformed or non-auth-shaped cross-tab payload arrives as
      // undefined: it is not a revalidate and must not lift the sign-out
      // fence. Only a well-formed revalidate notification proceeds.
      if (notification === undefined) return;
      // A well-formed revalidate retires the client lazily: the chat fires
      // revalidate on every startup when its pipeline turns ready, so
      // invalidating immediately would kill in-flight reads that began
      // under the same auth state. Note the retirement is lazy, not free:
      // a read still in flight on the retired client when the NEXT call
      // swaps it is aborted by that client's invalidate() and resolves as
      // an honest unavailable — its real outcome is discarded, never
      // rendered as data.
      this.retireBeforeNextCall = true;
      this.fenced = false;
    });
  }

  /** Retires the client at the next call without waiting for a notification. */
  retireNow(): void {
    this.retireBeforeNextCall = true;
  }

  private retireBeforeNextCall = false;

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.unsubscribe?.();
    this.unsubscribe = null;
    this.client.invalidate();
  }

  /** Stable call seam: always the current client; a fenced session fails closed. */
  readonly call = (name: string, args: Record<string, string>): Promise<McpResult> => {
    if (this.disposed || this.fenced) return Promise.resolve(FENCED_CALL);
    if (this.retireBeforeNextCall) {
      this.retireBeforeNextCall = false;
      this.client.invalidate();
      this.client = this.createClient();
    }
    return this.client.call(name, args);
  };
}

/** Convenience host wiring: a started manager (call `dispose` on teardown). */
export function createInvestigationsSession(options?: InvestigationsSessionOptions): InvestigationsSessionManager {
  const manager = new InvestigationsSessionManager(options);
  manager.start();
  return manager;
}
