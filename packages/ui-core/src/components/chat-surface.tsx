/* eslint-disable react-refresh/only-export-components -- #238: this module is the conversation-surface SEAM (context + types + predicates + boundary + the one extracted component); the mixed exports are the module's contract, not a fast-refresh violation. */
// #238 + #358 (ADR-014): the conversation-surface seam between the
// host-mounted chat and the console. TARGET state (after the #373 cutover):
// the dock is the console's single conversation surface — the phase/D9
// surfaces below remain the host-slot contract, but NO presenter moves
// between a /chat slot and the workspace region anymore; the retired
// single-chat page takes that route with it, and the workspace opens a
// fresh DOCK pane instead (chat-parity-inventory F7, superseded).
//
// CURRENT state (until the cutover lands): the ready host (KubernautChat)
// still supplies ChatSurfaceValue.Presenter, and a verified workspace with
// a matching conversation still mounts that presenter inline
// (console/investigations-page.tsx). The dock-only contract below is the
// target; this module keeps every surface honest and fail-closed on the
// way there:
//
// - ChatSurfaceContext exposes the chat's lifecycle phase and the phase
//   surfaces (extracted verbatim from KubernautChat so the slot and every
//   consumer render the same D9 DOM). In the TARGET state it exposes NO
//   presenter (#358 / fresh-eyes round 5: the dock owns the single
//   presenter); until then a Presenter field on the value is supplied by
//   the legacy host and consumed by the legacy workspace mount — the
//   workspace's open-in-dock affordance never consults it.
// - QualifiedConversationBinding is the host-owned gate contract
//   (#168/#184): the console never fabricates qualification — a host
//   that has not qualified its per-case scope source supplies nothing,
//   and the workspace keeps its #236 honest not-live-ready note.

import { Component, createContext, useContext, useMemo, type ReactNode } from "react";
import { ChatPresenter, useChatConversationSnapshot } from "./ChatContainer";

/** The chat host's lifecycle phases (KubernautChat's own gate, D9). */
export type ChatSurfacePhase = "loading" | "auth-error" | "access-denied" | "access-error" | "ready";

/** Live conversation identity for the presentation gate (D2: live-observed rrId only). */
export interface ChatConversationIdentity {
  /** The owner's effectiveRrId — live-observed, never restored/RCA-derived. */
  rrId: string | undefined;
  /** Whether the conversation has any messages. */
  empty: boolean;
  /**
   * The transcript's retained case lineage for PRESENTATION: unique agent-message
   * case associations across the retained history, RESTORED included — a restored
   * case-2 transcript is as much a leak risk under a case-1 binding as a live one
   * (CodeRabbit review, second major). A conversation that investigated case A and
   * then case B without a reset carries BOTH. Empty means genuinely no case-scoped
   * content: a fresh conversation or case-less Q&A. Status subscriptions and
   * operational actions use the stricter live-only rule (`rrId`/effectiveRrId),
   * unchanged.
   */
  rrIds: readonly string[];
}

export interface ChatSurfaceValue {
  phase: ChatSurfacePhase;
  /** Present only while the chat itself is ready; mounting it requires an owner context above. */
  Presenter?: typeof ChatPresenter;
  /** The D9 phase surfaces; render via ChatSurface with phase/error/retry. */
  Surface: typeof ChatSurface;
  /** Auth-error text for the Surface (auth-error phase). */
  error?: string | null;
  /** The chat host's own retry action (auth-error phase). */
  retry?: () => void;
  /** Present only in the ready phase (populated by the bridge inside the owner provider). */
  conversation?: ChatConversationIdentity;
}

export const ChatSurfaceContext = createContext<ChatSurfaceValue | null>(null);

export function useChatSurface(): ChatSurfaceValue | null {
  return useContext(ChatSurfaceContext);
}

/**
 * The four KubernautChat phase surfaces, extracted verbatim (DOM and
 * copy unchanged). In children-composition hosts the slot renders these
 * for every non-ready phase, so the chat's own D9 gate — not a blank
 * space — is what the workspace and /chat show while the chat is
 * loading, in auth error, denied, or unavailable.
 */
export function ChatSurface({ phase, error, onRetry }: {
  phase: ChatSurfacePhase;
  error?: string | null;
  onRetry?: () => void;
}) {
  if (phase === "ready") {
    // Fail-closed inconsistency degrade (review NIT-6): a "ready" surface
    // without its presenter never reaches this component from KubernautChat
    // (ready always exposes the Presenter), but a hand-rolled host context
    // must not be rewarded with an eternal "Authenticating…" — the honest
    // state names the inconsistency and how to recover.
    return (
      <div className="kn-chat kn-chat--error" role="alert">
        <div style={{ display: "flex", flexDirection: "column", alignItems: "center", justifyContent: "center", height: "100%", gap: "0.5rem" }}>
          <strong>Conversation Surface Error</strong>
          <span style={{ fontSize: "0.875rem", opacity: 0.7 }}>The conversation surface is inconsistent. Reload to retry.</span>
        </div>
      </div>
    );
  }
  if (phase === "loading") {
    return (
      <div className="kn-chat kn-chat--loading" role="status" aria-label="Loading authentication">
        <div style={{ display: "flex", alignItems: "center", justifyContent: "center", height: "100%", opacity: 0.6 }}>
          <span>Authenticating...</span>
        </div>
      </div>
    );
  }
  if (phase === "auth-error") {
    return (
      <div className="kn-chat kn-chat--error" role="alert">
        <div style={{ display: "flex", flexDirection: "column", alignItems: "center", justifyContent: "center", height: "100%", gap: "0.5rem" }}>
          <strong>Authentication Error</strong>
          <span style={{ fontSize: "0.875rem", opacity: 0.7 }}>{error}</span>
          <button type="button" onClick={onRetry}>Retry</button>
        </div>
      </div>
    );
  }
  if (phase === "access-denied") {
    return (
      <div className="kn-chat kn-chat--denied" role="alert">
        <div style={{ display: "flex", flexDirection: "column", alignItems: "center", justifyContent: "center", height: "100%", gap: "0.5rem", padding: "0 2rem", textAlign: "center" }}>
          <strong>Access Denied</strong>
          <span style={{ fontSize: "0.875rem", opacity: 0.7 }}>
            You don't have permission to use Kubernaut. Contact your administrator to request access.
          </span>
        </div>
      </div>
    );
  }
  return (
    <div className="kn-chat kn-chat--error" role="alert">
      <div style={{ display: "flex", flexDirection: "column", alignItems: "center", justifyContent: "center", height: "100%", gap: "0.5rem", padding: "0 2rem", textAlign: "center" }}>
        <strong>Unable to Verify Access</strong>
        <span style={{ fontSize: "0.875rem", opacity: 0.7 }}>
          Could not confirm Kubernaut access right now. Please try again shortly.
        </span>
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// #238 gate contract (G5 / #168/#184)
// ---------------------------------------------------------------------------

/**
 * The host-owned qualified per-case scope binding. The console validates
 * shape and fails closed; qualification itself is the host's to assert —
 * exactly the "whatever per-case driver/workspace binding contract the
 * qualified host provides" wording of G5. Never fabricated client-side.
 */
export interface QualifiedConversationBinding {
  /** The case this conversation binding is qualified for (exact rrId). */
  rrId: string;
  /**
   * The qualified host's scope assertion (source/principal/session and
   * the driver/workspace binding token). Opaque to the console beyond
   * fail-closed validation; consumed by the qualified host contract.
   */
  scope: {
    source: string;
    principal: string;
    session: string;
    driver: string;
  };
}

/** The host seam: absent until the host's identity/session contract (#184) qualifies. */
export interface WorkspaceConversationHost {
  /**
   * Qualified per-case binding for the exact requested rrId; undefined
   * means "not qualified" — honest, fail-closed. Must be a stable,
   * side-effect-free resolver.
   */
  resolveBinding(rrId: string): QualifiedConversationBinding | undefined;
}

function populatedString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

/**
 * Fail-closed binding validation for a route: the binding qualifies the
 * route only when every scope field is populated and the rrId matches
 * the requested case exactly (never a cross-case binding; AC-6 / ASVS
 * V4 access control). Malformed shapes (missing `scope` — a JS host can
 * produce one at this seam) fail closed instead of throwing during
 * render (CodeRabbit review, minor).
 */
export function bindingQualifiesRoute(binding: QualifiedConversationBinding | undefined, rrId: string): binding is QualifiedConversationBinding {
  if (!binding) return false;
  if (binding.rrId !== rrId) return false;
  const scope = binding.scope as QualifiedConversationBinding["scope"] | undefined;
  if (scope === null || typeof scope !== "object") return false;
  return populatedString(scope.source)
    && populatedString(scope.principal)
    && populatedString(scope.session)
    && populatedString(scope.driver);
}

/**
 * The presentation-binding rule: a binding presents the conversation
 * only when the transcript cannot leak another case under this
 * binding's chrome.
 *
 * - A conversation with NO retained case association at all (fresh, or a
 *   first send whose rrId has not resolved — CodeRabbit review, minor; or
 *   case-less Q&A) has no case-scoped content to leak and MAY present: it
 *   is whatever the operator starts under the qualified binding.
 * - A conversation with ANY retained case association — live-observed or
 *   RESTORED (CodeRabbit review, second major: a reload-restored rr-2
 *   transcript under a rr-1 binding is the same leak) — presents only
 *   when EVERY lineage rrId equals this binding's case; a mixed-case
 *   history (investigated A, then B, without a "New conversation" reset)
 *   never presents under either case's workspace, and the canonical chat
 *   history itself is never cleared by this rule.
 * - A missing conversation identity (non-ready edges, undefined) never
 *   qualifies — fail-closed.
 */
export function matchesLiveConversation(bindingRrId: string, conversation: ChatConversationIdentity | undefined): boolean {
  if (!conversation) return false;
  // Defensive: a hand-rolled context shape without the lineage array is
  // treated as having no case content (qualifies nothing either way
  // truthfully) rather than throwing during render.
  const lineage = Array.isArray(conversation.rrIds) ? conversation.rrIds : [];
  return lineage.every((rrId) => rrId === bindingRrId);
}

// ---------------------------------------------------------------------------
// Legacy seam exports (split PR #358-D compatibility shim).
//
// #358 (ADR-014) TARGET state: the dock owns the single presenter and the
// workspace opens a fresh DOCK pane, retiring the retired single-chat
// page's presenter-swap predicates and the bridge. CURRENT state (until
// the cutover sub-issue #373 lands): main's KubernautChat still supplies
// and consumes these through index.ts — the investigations workspace
// mounts the presenter inline for a verified conversation with a matching
// binding. They are carried VERBATIM from the pre-#358 seam so main keeps
// compiling and behaving identically (dead-but-tested); they retire with
// the cutover, and nothing new may consume them.
// ---------------------------------------------------------------------------

/**
 * The full mount condition for the workspace conversation region.
 * Consumed by WorkspaceView ONLY — mounting the presenter is the
 * workspace's decision alone (zero-or-one presenters, never two).
 */
export function workspacePresentsConversation(input: {
  rrId: string;
  verified: boolean;
  surface: ChatSurfaceValue | null;
  binding: QualifiedConversationBinding | undefined;
}): boolean {
  const { rrId, verified, surface, binding } = input;
  return verified
    && surface !== null
    && surface.phase === "ready"
    && Boolean(surface.Presenter)
    && bindingQualifiesRoute(binding, rrId)
    && matchesLiveConversation(binding!.rrId, surface.conversation);
}

/**
 * The read-free superset the console slot consumes (loop-3 MAJOR-2):
 * the slot cannot see the workspace read outcome, so it suppresses on
 * every condition it CAN see — route, surface and binding. When it
 * suppresses, the workspace may still fail the verified read and show
 * its honest note: zero presenters is the only possible divergence
 * direction, and mounting stays WorkspaceView's decision.
 */
export function slotSuppressesPresenter(input: {
  rrId: string | undefined;
  surface: ChatSurfaceValue | null;
  binding: QualifiedConversationBinding | undefined;
}): boolean {
  const { rrId, surface, binding } = input;
  return rrId !== undefined
    && surface !== null
    && surface.phase === "ready"
    && Boolean(surface.Presenter)
    && bindingQualifiesRoute(binding, rrId)
    && matchesLiveConversation(binding!.rrId, surface.conversation);
}

// ---------------------------------------------------------------------------
// Boundary
// ---------------------------------------------------------------------------

interface ChatOwnerBoundaryProps {
  /** Re-attempts the subtree when this key changes (approvals session generation). */
  resetKey?: string;
  /** The console children element, re-rendered (fresh mount) in the degraded fallback. */
  fallbackChildren?: ReactNode;
  children: ReactNode;
}

/**
 * The owner/provider-layer boundary (loop-3 MAJOR-1). A plain
 * fallback-replaces-children boundary is structurally wrong here: the
 * console children live INSIDE the providers (the slot presenter needs
 * the owner context), so a provider crash would take the console down
 * with it. This boundary's fallback re-renders the console children
 * (captured as a separate prop, outside the crashed providers — the
 * crash originates above the children's own inner boundary, so this
 * cannot loop) plus a degraded surface: the slot shows the error
 * surface instead of a presenter with a dead owner, and the console
 * screens re-mount fresh and fail closed through their normal reads.
 * Round 15 A3 (review 6374708954): in the TARGET state presenter
 * crashes are contained ONE LEVEL LOWER — each dock pane wraps its
 * presenter in PanePresenterBoundary inside the owner provider, so this
 * boundary is the backstop for PROVIDER-layer crashes only; a single
 * pane's presenter failure no longer replaces the whole dock. CURRENT
 * state (pre-cutover): the legacy host mounts a single presenter under
 * this boundary, so it still backstops presenter crashes too until the
 * dock layer lands.
 */
export class ChatOwnerBoundary extends Component<ChatOwnerBoundaryProps, { failed: boolean }> {
  state = { failed: false };

  static getDerivedStateFromError() {
    return { failed: true };
  }

  componentDidCatch(error: Error, info: { componentStack?: string | null }) {
    console.error("[ChatOwnerBoundary]", error, info.componentStack);
  }

  componentDidUpdate(prev: ChatOwnerBoundaryProps) {
    // An error-state boundary never re-renders on its own; a session
    // change must re-attempt the provider subtree with fresh children
    // (loop-4 MINOR-2: degraded children must not keep a stale
    // approvals snapshot past a session fence).
    if (this.state.failed && prev.resetKey !== this.props.resetKey) {
      this.setState({ failed: false });
    }
  }

  render() {
    if (!this.state.failed) return this.props.children;
    const degraded: ChatSurfaceValue = {
      phase: "auth-error",
      Surface: ChatSurface,
      error: "The conversation surface failed. Reload to retry.",
    };
    return (
      <ChatSurfaceContext.Provider value={degraded}>
        <ChatSurface phase="auth-error" error={degraded.error} />
        {this.props.fallbackChildren}
      </ChatSurfaceContext.Provider>
    );
  }
}

/**
 * The population point of the conversation identity (loop-3 MINOR-1):
 * KubernautChat renders the owner provider and cannot read the owner
 * context itself — only a component INSIDE the provider can. The value
 * is memoized on [phase, rrId, empty] with stable Presenter/Surface
 * refs, so owner re-renders (draft keystrokes) never re-render surface
 * consumers (the repo's identity-stability discipline).
 *
 * Legacy seam export (split PR #358-D compatibility shim — see the
 * legacy block above): retires with the KubernautChat owner layer
 * (split sub-issue #372); nothing new may consume it.
 */
export function ChatOwnerSurfaceBridge({ base, children }: { base: ChatSurfaceValue; children: ReactNode }) {
  const ownerConversation = useChatConversationSnapshot();
  const rrId = ownerConversation?.rrId;
  const empty = ownerConversation?.empty ?? false;
  // The lineage array is rebuilt per owner render; the memo keys on its
  // serialized form so unrelated owner re-renders keep the context value
  // identity-stable (draft keystrokes never re-render surface consumers).
  const lineageKey = ownerConversation?.rrIds.join("\u0000") ?? "";
  const value = useMemo<ChatSurfaceValue>(
    () => ({ ...base, conversation: { rrId, empty, rrIds: ownerConversation?.rrIds ?? [] } }),
    // eslint-disable-next-line react-hooks/preserve-manual-memoization -- memo keyed on the identity-relevant scalars only
    [base, rrId, empty, lineageKey],
  );
  return <ChatSurfaceContext.Provider value={value}>{children}</ChatSurfaceContext.Provider>;
}
