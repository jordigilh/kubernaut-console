// Approvals session manager (#163): the host-owned trusted scope for the
// live independent RAR review.
//
// Owns: a single-flight auth wrapper (concurrent getUser callers share one
// in-flight verification so the chat's mount verification is never spuriously
// superseded), App-level verification on mount and auth lifecycle
// notifications, the approvals MCP client + live adapter (recreated on
// generation change, logout, auth loss or backend-incarnation change), the
// per-episode fence latch, and the null-incarnation probe lift. All state is
// in-memory: a generation change remounts the approvals screens with a fresh
// adapter, so prior-session review data, drafts and receipts cannot appear.
//
// The chat is never modified: it receives the wrapper, keeps its own
// triggers, and remains the sole owner of document-level auth handling.

import { subscribeAuthLifecycleNotifications } from "./auth-notifications";
import { createScopedMcpClient } from "./scoped-mcp-client";
import { createApprovalLiveAdapter, normalizeDisplayName } from "./approval-live";
import type {
  ApprovalActor,
  ApprovalReviewAdapter,
} from "./approval-review";
import type { KubernautAuthProvider, KubernautUser } from "../providers/auth";
import {
  AuthenticationRequiredError,
  AuthenticationSupersededError,
  AuthenticationUnavailableError,
} from "../providers/auth";

/** The wrapper's flight-boundary capability: forces the next getUser to start a fresh provider call. */
export interface SingleFlightAuthProvider extends KubernautAuthProvider {
  readonly underlying: KubernautAuthProvider;
  /**
   * Drops the current in-flight promise so the NEXT getUser() starts a
   * fresh provider call. Pending callers keep the old promise; this only
   * prevents new callers from joining a flight that began before a session
   * boundary (e.g. a sign-out fence).
   */
  beginNewFlight(): void;
}

/**
 * Single-flight auth wrapper: concurrent getUser() callers await one
 * in-flight promise, so no caller is spuriously superseded. Construct once
 * and keep the reference stable — consumers (the chat) key lifecycle on
 * provider identity. `beginNewFlight()` marks a session boundary after
 * which new verifications must not reuse an earlier flight.
 */
export function createSingleFlightAuthProvider(provider: KubernautAuthProvider): SingleFlightAuthProvider {
  let inflight: Promise<KubernautUser> | null = null;
  return {
    underlying: provider,
    beginNewFlight(): void {
      // Pending callers keep the old promise; only new callers are affected.
      inflight = null;
    },
    getToken: () => provider.getToken(),
    getUser: () => {
      if (!inflight) {
        const flight = provider.getUser().finally(() => {
          // #243: clear the reference only if this promise is still the
          // current flight. A pre-boundary flight settling after
          // beginNewFlight() started a newer one must not clobber the new
          // flight's reference — otherwise a later caller would start a
          // third request instead of joining the current flight.
          if (inflight === flight) inflight = null;
        });
        inflight = flight;
      }
      return inflight;
    },
  };
}

export interface ApprovalsSessionUser {
  displayName: string | null;
  principalKey: string;
  authSession: string | null;
}

export type ApprovalsFenceCause = "auth" | "incarnation";

export type ApprovalsSessionSnapshot =
  | { phase: "verifying" }
  | { phase: "retryable"; message: string }
  | {
      phase: "active";
      reviewer: ApprovalActor;
      generation: string;
      adapter: ApprovalReviewAdapter;
      /** Transient re-verification note that does not tear down the session. */
      reverifyNote: string | null;
    }
  | { phase: "fenced"; causes: ReadonlySet<ApprovalsFenceCause>; message: string };

export interface ApprovalsScopedClientHandle {
  call: (name: string, args: Record<string, unknown>) => Promise<import("./mcp-client").McpResult>;
  invalidate: () => void;
}

export interface ApprovalsSessionOptions {
  /** The single-flight wrapper, shared with the chat. */
  provider: KubernautAuthProvider & Partial<Pick<SingleFlightAuthProvider, "beginNewFlight">>;
  /** Mirrors the chat pipeline's config gate for backend incarnation. */
  requireBackendIncarnation: boolean;
  /** Test seam: scoped-client factory. */
  createClient?: (options: {
    requireBackendIncarnation: boolean;
    onBackendIncarnation: (incarnation: string | null) => void;
    onServerDispatchError: (error: { code: number; message: string }) => void;
  }) => ApprovalsScopedClientHandle;
  /** Injection seam for tests. */
  now?: () => number;
}

function generationKey(user: ApprovalsSessionUser): string {
  return `${user.principalKey}\u0000${user.authSession ?? "local-dev"}`;
}

function toSessionUser(user: KubernautUser): ApprovalsSessionUser | null {
  const principalKey = typeof user.principalKey === "string" && user.principalKey.trim() ? user.principalKey : null;
  if (!principalKey) return null;
  return {
    displayName: normalizeDisplayName(user.name),
    principalKey,
    authSession: typeof user.authSession === "string" && user.authSession.trim() ? user.authSession : null,
  };
}

export class ApprovalsSessionManager {
  private snapshot: ApprovalsSessionSnapshot = { phase: "verifying" };
  private readonly listeners = new Set<() => void>();
  private readonly provider: ApprovalsSessionOptions["provider"];
  private readonly requireBackendIncarnation: boolean;
  private readonly createClient: NonNullable<ApprovalsSessionOptions["createClient"]>;
  private unsubscribeNotifications: (() => void) | null = null;
  private scopedClient: ApprovalsScopedClientHandle | null = null;
  private generation: string | null = null;
  private user: ApprovalsSessionUser | null = null;
  private lastIncarnation: string | undefined;
  private incarnationRetryPending = false;
  private disposed = false;
  /** Bumped by every fence episode; stale-epoch verification results cannot lift a fence raised after they started. */
  private fenceEpoch = 0;
  /**
   * #243: notification revalidations currently in flight. A fence raised
   * while one is pending must preserve the auth restriction (the replacing
   * fence carries the auth cause) so reads stay gated until a verification
   * completes; an incarnation-only fence with nothing pending stays
   * readable.
   */
  private pendingAuthRevalidations = 0;
  /**
   * #243: bumped by every notification revalidation. Verifications that
   * started before a newer revalidation (including flights joined from
   * before the notification) are discarded: their pre-boundary completions
   * must not publish or restore a session — the newest verification owns
   * the outcome.
   */
  private verificationEpoch = 0;

  constructor(options: ApprovalsSessionOptions) {
    this.provider = options.provider;
    this.requireBackendIncarnation = options.requireBackendIncarnation;
    this.createClient = options.createClient ?? ((clientOptions) =>
      createScopedMcpClient({
        authMode: "proxy",
        baseUrl: "",
        requireBackendIncarnation: clientOptions.requireBackendIncarnation,
        onBackendIncarnation: clientOptions.onBackendIncarnation,
        onServerDispatchError: clientOptions.onServerDispatchError,
      }));
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  getSnapshot(): ApprovalsSessionSnapshot {
    return this.snapshot;
  }

  /**
   * #238: the verified identity/session state behind the snapshot — the
   * App-level qualified-scope source for the standalone host's
   * `workspaceConversation` binding. Coupling invariant (verified against
   * every `this.user` write): the user is set only on the successful
   * verification that leads to an "active" publication, and is cleared only
   * on a disposed-restart whose first publication is "verifying" — so a
   * non-null result read while the snapshot is "active" is exactly the
   * verified user of that active session (fence paths keep the user but are
   * never "active"). `authSession` is null for providers that assert no
   * server session (mock/local-dev/live-e2e); a qualified binding must fail
   * closed there, never fabricate a session value.
   */
  getSessionUser(): ApprovalsSessionUser | null {
    return this.user;
  }

  start(): void {
    if (this.unsubscribeNotifications || this.disposed) {
      if (this.disposed) {
        // StrictMode remount or restart: the first mount's cleanup disposed
        // this instance; a fresh start re-arms it rather than staying dead.
        // The disposed client is gone, so the generation must be
        // re-established — otherwise the next verification would publish an
        // adapter bound to the invalidated client.
        this.disposed = false;
        this.unsubscribeNotifications = null;
        this.generation = null;
        this.user = null;
        this.activeAdapter = null;
        // The old snapshot may claim "active" with the now-disposed adapter:
        // reset it so any getSnapshot() read before the fresh verification
        // completes sees the verifying state instead of a dead session.
        this.snapshot = { phase: "verifying" };
      } else {
        return;
      }
    }
    // Dispatched like the chat: any notification that is not
    // "signout-started" — including an undefined storage-fallback payload —
    // re-runs verification; "signout-started" fences the approvals session.
    this.unsubscribeNotifications = subscribeAuthLifecycleNotifications((notification) => {
      if (this.disposed) return;
      if (notification?.action === "signout-started") {
        this.fence(new Set(["auth"]), "Sign-out was started in another session.");
        return;
      }
      // #243: an auth-lifecycle notification may mean the session changed in
      // another tab, so this revalidation demotes an active snapshot while
      // it is in flight (see verify) instead of letting the console keep
      // claiming a verified session with possibly-stale credentials.
      void this.verify({ revalidate: true });
    });
    void this.verify();
  }

  dispose(): void {
    this.disposed = true;
    this.unsubscribeNotifications?.();
    this.unsubscribeNotifications = null;
    this.scopedClient?.invalidate();
    this.scopedClient = null;
    this.listeners.clear();
  }

  /** User-initiated re-verification (retry affordance on verifying/retryable/fenced). */
  retry(): void {
    void this.verify();
  }

  private emit(): void {
    for (const listener of [...this.listeners]) listener();
  }

  private setSnapshot(next: ApprovalsSessionSnapshot): void {
    this.snapshot = next;
    this.emit();
  }

  private fence(causes: ReadonlySet<ApprovalsFenceCause>, message: string): void {
    if (this.disposed) return;
    // A new fence episode invalidates verifications already in flight:
    // their stale results cannot lift it, and — via the single-flight
    // wrapper's flight boundary — verifications requested after the fence
    // start fresh provider calls instead of joining the pre-fence flight.
    this.fenceEpoch += 1;
    this.provider.beginNewFlight?.();
    // #243: while a notification revalidation is pending, the replacing
    // fence must not clear the auth restriction (e.g. a null-incarnation
    // observation must not turn a demoted verifying session into a
    // readable incarnation-only fence before getUser() settles): the auth
    // cause is carried into the new fence. With nothing pending, the
    // fence's own causes stand unchanged.
    const effective: ReadonlySet<ApprovalsFenceCause> = this.pendingAuthRevalidations > 0
      ? new Set([...causes, "auth"])
      : causes;
    const current = this.snapshot;
    if (current.phase === "fenced") {
      // Per-episode once-only latch: merge causes, keep the first message.
      const merged = new Set([...current.causes, ...effective]);
      if (merged.size === current.causes.size) return;
      this.setSnapshot({ phase: "fenced", causes: merged, message: current.message });
      return;
    }
    this.setSnapshot({ phase: "fenced", causes: new Set(effective), message });
  }

  private liftCause(cause: ApprovalsFenceCause): void {
    const current = this.snapshot;
    if (current.phase !== "fenced") return;
    const remaining = new Set(current.causes);
    remaining.delete(cause);
    if (remaining.size > 0) {
      this.setSnapshot({ phase: "fenced", causes: remaining, message: current.message });
      return;
    }
    if (!this.user || !this.generation || !this.scopedClient) {
      this.setSnapshot({ phase: "verifying" });
      return;
    }
    this.setSnapshot({
      phase: "active",
      reviewer: this.reviewerActor(),
      generation: this.generation,
      adapter: this.adapterForActive(),
      reverifyNote: null,
    });
  }

  private reviewerActor(): ApprovalActor {
    return {
      displayName: this.user?.displayName ?? null,
      principal: this.user?.principalKey ?? null,
      role: "reviewer",
    };
  }

  private activeAdapter: ApprovalReviewAdapter | null = null;

  private adapterForActive(): ApprovalReviewAdapter {
    if (!this.activeAdapter) throw new Error("approvals session has no active adapter");
    return this.activeAdapter;
  }

  private createSession(): void {
    if (!this.user) return;
    // Any prior client belongs to a superseded generation or incarnation.
    this.scopedClient?.invalidate();
    this.lastIncarnation = undefined;
    const client = this.createClient({
      requireBackendIncarnation: this.requireBackendIncarnation,
      onBackendIncarnation: (incarnation) => this.observeIncarnation(incarnation),
      onServerDispatchError: (error) => this.observeServerDispatchError(error),
    });
    this.scopedClient = client;
    this.activeAdapter = createApprovalLiveAdapter({
      call: (name, args) => client.call(name, args),
      onAuthLost: () => {
        // Auth loss observed on the approvals transport fences ONLY the
        // approvals session; the chat remains the owner of document-level
        // auth handling.
        this.fence(new Set(["auth"]), "The approvals session must be re-verified.");
      },
    });
    this.generation = generationKey(this.user);
  }

  /**
   * A genuine reply-dispatch transport failure carrying an authentication
   * rejection status is the same signal as onAuthLost: fence the approvals
   * session (only) — the enclosing read is unaffected by design.
   */
  private observeServerDispatchError(error: { code: number; message: string }): void {
    if (error.code === 401 || error.code === 403) {
      this.fence(new Set(["auth"]), "The approvals session must be re-verified.");
    }
  }

  /**
   * Incarnation observation: null fences (never a recreation trigger); a
   * valid string differing from the stored one recreates the client+adapter
   * (first observation seeds); while a null-incarnation retry is pending, an
   * equal observation lifts the incarnation fence.
   */
  private observeIncarnation(incarnation: string | null): void {
    if (this.disposed) return;
    if (incarnation === null) {
      this.fence(new Set(["incarnation"]), "The backend incarnation could not be verified for the approvals session.");
      return;
    }
    // A valid observation while the session is incarnation-fenced lifts the
    // fence: any equal-or-seeding observation proves the backend is at the
    // stored incarnation (the retry's probe is the usual dispatcher, but any
    // observation carries the same proof).
    const liftIfIncarnationFenced = () => {
      const current = this.snapshot;
      if (current.phase === "fenced" && current.causes.has("incarnation")) this.liftCause("incarnation");
    };
    if (this.lastIncarnation === undefined) {
      this.lastIncarnation = incarnation;
      liftIfIncarnationFenced();
      return;
    }
    if (this.lastIncarnation !== incarnation) {
      // Recreation path: discard in-memory client state; the successor
      // session's first read is the reconciliation. The recreated client
      // seeds its own observation, and when the session is fenced with an
      // outstanding incarnation cause, the recovery completes on the new
      // client: a probe read is issued through it immediately so the fence
      // lifts on the new client's first valid observation instead of
      // waiting for another user retry.
      if (this.user) {
        this.createSession();
        const fencedWithIncarnation = this.snapshot.phase === "fenced" && this.snapshot.causes.has("incarnation");
        if (this.snapshot.phase === "active") {
          this.setSnapshot({
            phase: "active",
            reviewer: this.reviewerActor(),
            generation: this.generation!,
            adapter: this.adapterForActive(),
            reverifyNote: "The backend was restarted; the approvals view was re-read from the current backend.",
          });
        }
        if (fencedWithIncarnation) this.probeIncarnation();
      }
      return;
    }
    liftIfIncarnationFenced();
  }

  /**
   * Null-incarnation fence retry: getUser flows through the mount mapping
   * (Required keeps/adds the auth cause; Unavailable holds; success
   * proceeds) and one probe read is issued through the live adapter; the
   * fence lifts only on a valid incarnation observation (handled in
   * observeIncarnation).
   */
  private probeIncarnation(): void {
    this.incarnationRetryPending = true;
    this.activeAdapter?.list().catch(() => undefined).finally(() => {
      this.incarnationRetryPending = false;
    });
  }

  /**
   * #243: an auth-lifecycle revalidation (a possible cross-tab session
   * change) gates reads while it is in flight, so consumers do not keep
   * trusting the last-verified claim: an active snapshot is demoted to
   * verifying, and an incarnation-only fence gains a transient auth cause
   * (lifted again on success — the incarnation fence itself is never
   * treated as an auth failure). A user-initiated retry keeps the
   * documented last-verified-session behavior (a transient failure keeps
   * the session with a note). On success the normal active path
   * re-establishes the session (same or rotated generation); a transient
   * Unavailable during a revalidation restores the last verified session
   * with the note, exactly like the retry path — unless a fence episode was
   * raised mid-flight, in which case the fence owns the outcome.
   */
  private async verify(options: { revalidate?: boolean } = {}): Promise<void> {
    if (this.disposed) return;
    if (options.revalidate) this.pendingAuthRevalidations += 1;
    try {
      await this.verifyInner(options);
    } finally {
      if (options.revalidate) this.pendingAuthRevalidations -= 1;
    }
  }

  private async verifyInner(options: { revalidate?: boolean }): Promise<void> {
    let demotedFrom: Extract<ApprovalsSessionSnapshot, { phase: "active" }> | null = null;
    let gatedAuthCause = false;
    if (options.revalidate) {
      // #243: a notification is a session boundary for verification. The
      // revalidation must not join a getUser() flight that started before
      // the notification (the chat's verification, an access-context read
      // or a retry already in flight): begin a fresh flight, and bump the
      // verification epoch so verifications still running from before the
      // boundary are discarded — their pre-boundary completions cannot
      // publish or restore a session.
      this.verificationEpoch += 1;
      this.provider.beginNewFlight?.();
      const current = this.snapshot;
      if (current.phase === "active") {
        demotedFrom = current;
        this.setSnapshot({ phase: "verifying" });
      } else if (current.phase === "fenced" && !current.causes.has("auth")) {
        // #243: a possible cross-tab identity change must gate reads even
        // while an incarnation-only fence is active. A transient auth cause
        // is added WITHOUT raising a new fence episode (no fenceEpoch bump —
        // this verification must stay the owner of its own outcome): a
        // successful revalidation lifts it back to the incarnation-only
        // fence; the incarnation fence itself is never treated as an auth
        // failure.
        gatedAuthCause = true;
        this.setSnapshot({ phase: "fenced", causes: new Set([...current.causes, "auth"]), message: current.message });
      }
    }
    // A fence episode raised while this verification is in flight (e.g. a
    // signout-started notification) invalidates its result: the stale
    // success must not lift the fence, and the session must re-verify
    // across the boundary before it can return to active.
    const epochAtStart = this.fenceEpoch;
    const verificationEpochAtStart = this.verificationEpoch;
    let user: KubernautUser;
    try {
      user = await this.provider.getUser();
    } catch (error) {
      if (this.disposed) return;
      if (verificationEpochAtStart !== this.verificationEpoch) return; // a newer verification owns the outcome
      if (error instanceof AuthenticationSupersededError) return; // a newer verification owns the outcome
      if (error instanceof AuthenticationRequiredError) {
        if (!this.generation) {
          // Chat never mounted: render the fence, do not redirect.
          this.fence(new Set(["auth"]), "Sign-in is required to review approvals.");
        } else {
          this.fence(new Set(["auth"]), "The approvals session must be re-verified.");
        }
        return;
      }
      if (error instanceof AuthenticationUnavailableError) {
        if (!this.generation) {
          this.setSnapshot({ phase: "retryable", message: "Your identity could not be verified. Retry to continue." });
        } else if (epochAtStart !== this.fenceEpoch) {
          // #243: a fence episode (e.g. signout-started) was raised while
          // this revalidation was in flight. The fence owns the outcome: a
          // transient failure must not restore the demoted-from active
          // snapshot (re-enabling reads) or lift the transient auth cause
          // without a post-fence verification. The fence stands; the
          // re-verify affordance re-establishes the session.
          return;
        } else if (demotedFrom) {
          // #243: the revalidation gave no evidence of a session change, so
          // the last verified session returns with the transient note — the
          // same semantics as the user-initiated retry path. The snapshot is
          // rebuilt from the CURRENT manager fields: an incarnation change
          // observed during the revalidation may have replaced the adapter,
          // and restoring the captured one would publish an invalidated
          // client as active.
          if (!this.user || !this.generation || !this.activeAdapter) return;
          this.setSnapshot({
            phase: "active",
            reviewer: this.reviewerActor(),
            generation: this.generation!,
            adapter: this.adapterForActive(),
            reverifyNote: "Identity could not be re-verified; showing the last verified session.",
          });
        } else if (gatedAuthCause) {
          // #243: a transient failure is no evidence of an identity change:
          // the incarnation-only fence returns (the transient auth cause is
          // lifted), matching the restore semantics of the active path.
          this.liftCause("auth");
        } else if (this.snapshot.phase === "active") {
          // Transient: keep the current generation; reads fail closed.
          this.setSnapshot({ ...this.snapshot, reverifyNote: "Identity could not be re-verified; showing the last verified session." });
        }
        return;
      }
      if (!this.generation) {
        this.setSnapshot({ phase: "retryable", message: "Your identity could not be verified. Retry to continue." });
      }
      return;
    }
    if (this.disposed) return;
    if (verificationEpochAtStart !== this.verificationEpoch) {
      // This verification began before a newer revalidation (a session
      // boundary): its pre-boundary result is discarded — the newest
      // verification owns the outcome.
      return;
    }
    if (epochAtStart !== this.fenceEpoch) {
      // This verification began before a fence episode was raised: discard
      // its (possibly pre-sign-out) success and re-verify across the
      // boundary — the fresh flight observes the post-boundary auth state.
      void this.verify();
      return;
    }
    const sessionUser = toSessionUser(user);
    if (!sessionUser) {
      // No trusted principal: the approvals session cannot be established.
      if (!this.generation) {
        this.fence(new Set(["auth"]), "A verified reviewer identity is required to review approvals.");
      } else {
        this.fence(new Set(["auth"]), "The approvals session must be re-verified.");
      }
      return;
    }
    const nextGeneration = generationKey(sessionUser);
    const generationChanged = this.generation !== nextGeneration;
    this.user = sessionUser;
    if (generationChanged) {
      // New or rotated generation: a fresh client+adapter fences all
      // prior in-memory approvals state (the React key remounts the pages).
      this.createSession();
    }
    if (this.snapshot.phase === "fenced") {
      // A successful verification lifts only the auth cause; an incarnation
      // cause is re-armed through a probe (cause tracking).
      this.liftCause("auth");
      if (this.snapshot.phase === "fenced" && this.snapshot.causes.has("incarnation")) {
        this.probeIncarnation();
      }
      return;
    }
    this.setSnapshot({
      phase: "active",
      reviewer: this.reviewerActor(),
      generation: this.generation!,
      adapter: this.adapterForActive(),
      // A successful verification resolves any prior transient note.
      reverifyNote: null,
    });
  }

  /** Fence retry affordance: auth causes re-verify; incarnation causes probe. */
  retryFence(): void {
    const current = this.snapshot;
    if (current.phase !== "fenced") return;
    if (current.causes.has("auth")) {
      void this.verify();
    }
    if (current.causes.has("incarnation")) {
      this.probeIncarnation();
    }
  }
}
