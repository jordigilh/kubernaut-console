/* eslint-disable react-refresh/only-export-components -- #238: this module is the conversation-surface SEAM (context + types + predicates + boundary + the one extracted component); the mixed exports are the module's contract, not a fast-refresh violation. */
// #238 + #358 (ADR-014 Rev 1, post-#373-cutover TARGET state): the
// conversation-surface seam between the host-mounted chat and the console.
// The investigation panel + single popover are the console's single
// conversation surface: these phase/D9 surfaces are the host-slot
// contract, NO presenter moves between a slot and a workspace region
// (rule 7 — the retired single-chat page took the route with it), and
// the workspace opens a fresh session through useInvestigationChatHost.
//
// - ChatSurfaceContext exposes the chat's lifecycle phase and the phase
//   surfaces (extracted verbatim from KubernautChat so the slot and every
//   consumer render the same D9 DOM). It exposes NO presenter and NO
//   conversation identity (the legacy fields retired with the cutover).
// - QualifiedConversationBinding is the host-owned gate contract
//   (#168/#184): the console never fabricates qualification — a host
//   that has not qualified its per-case scope source supplies nothing,
//   and the workspace keeps its #236 honest not-live-ready note.

import { Component, createContext, useContext, type ReactNode } from "react";
// #373 cutover: the ChatContainer import is RETIRED with the legacy
// presenter-swap seam — chat-surface no longer references the presenter
// component (the host consumes it through chat-surface-chat-container-wiring).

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
  /** The D9 phase surfaces; render via ChatSurface with phase/error/retry. */
  Surface: typeof ChatSurface;
  /** Auth-error text for the Surface (auth-error phase). */
  error?: string | null;
  /** The chat host's own retry action (auth-error phase). */
  retry?: () => void;
  /**
   * #392 CodeRabbit Major: the chat OWNER's persistence scope — the exact
   * drawer partition the owner's history store writes ({source, principal,
   * session}; source is the configured backendUrl, which the standalone
   * deployment pins to ""). The terminal history view needs it because the
   * qualified workspace binding's scope uses a DIFFERENT source
   * (window.location.origin in standalone) and key derivation hashes the
   * literal source. Absent when no verified owner exists (or outside a
   * ChatSurfaceContext host) — consumers must fall back to their own scope
   * and fail closed.
   */
  historyScope?: { source: string; principal: string; session: string };
  // #373 cutover (2026-12-18): `Presenter` and `conversation` are RETIRED
  // with the legacy presenter-swap seam — ADR-014 Rev 1 rule 7: the
  // investigation panel seat and the provider-internal popover own the
  // single presenter; the surface carries only the D9 phase contract.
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
 *
 * #373 cutover (2026-12-18): RETIRED with the legacy presenter-swap seam.
 * The single-presenter discipline (ADR-014 Rev 1 rule 7) replaced the
 * slot-vs-workspace mount decision: the panel seat / popover own
 * presentation, and the cross-case protection moved into the host's
 * pendingRouteAttach guard (another case's transcript never presents under
 * this case's chrome). Kept as the retirement record for
 * `workspacePresentsConversation` / `slotSuppressesPresenter` /
 * `ChatOwnerSurfaceBridge`, deleted below with the cutover.
 */

// ---------------------------------------------------------------------------
// Legacy seam exports — RETIRED by the #373 cutover (2026-12-18).
//
// `workspacePresentsConversation`, `slotSuppressesPresenter`,
// `ChatOwnerSurfaceBridge` and `matchesLiveConversation` (above) died under
// ADR-014 Rev 1 rule 7's single-presenter discipline: the panel seat and
// the provider-internal popover own presentation, the ChatSurfaceValue
// carries no Presenter/conversation, and nothing new may consume them.
// ---------------------------------------------------------------------------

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
 * The population point of the conversation identity (loop-3 MINOR-1) —
 * RETIRED by the #373 cutover (2026-12-18) with the rest of the legacy
 * presenter-swap seam: the ChatSurfaceValue no longer carries
 * `conversation`, and the single-presenter discipline (rule 7) removed the
 * slot-vs-workspace mount decision this bridge served. Nothing replaces
 * it; nothing new may consume the retired shape.
 */
