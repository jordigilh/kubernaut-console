// #238 (residual, per implementation-readiness §#238): the standalone
// host's qualified per-case conversation binding for the
// `investigations.workspace` conversation region.
//
// The console-side contract (ui-core `chat-surface.tsx`) validates shape
// and fails closed; QUALIFICATION is the host's to assert (G1/G5,
// #168/#184 — both closed): the binding must carry a verified principal
// AND a verified server session, plus the deployment source they were
// verified against — never a fabricated scope. Verified identity parts
// that carry no server session (the VITE_MOCK_A2A mock user, local dev,
// the live-e2e fixed identity) produce NO host: the workspace keeps its
// honest not-live note — the truthful state, not a downgrade.
//
// Per-case authorization is NOT asserted here: the workspace verifies the
// exact rrId relationship through its own host-injected read (the #236
// guard, unchanged) and every operational action stays server-session
// gated. This binding asserts only who, under which server session, at
// which deployment the conversation scope binds — the case comes from the
// route and is echoed verbatim (a cross-case binding can never qualify).
//
// Extracted from App.tsx (the access-context.ts pattern) so the
// fail-closed qualification rules are directly unit-testable.

import type { WorkspaceConversationHost } from "@kubernaut/ui-core";

/** The deployment source the identity/session were verified against. */
const bindingSource = (): string => {
  const origin = typeof window !== "undefined" && window.location ? window.location.origin : "";
  // Same-origin deployment (the standalone reverse-proxy seam): the origin
  // identities the console deployment that verified the principal and
  // serves the case reads. Non-browser sandboxes have no origin — fail
  // closed via the populated-source rule below rather than inventing one.
  return typeof origin === "string" ? origin : "";
};

function populated(value: string | null | undefined): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

export interface QualifiedWorkspaceConversationState {
  /** Trusted principal key (iss+sub) from the verified session user. */
  principalKey: string | null;
  /** Verified server session id (oauth2-proxy sid); null ⇒ not qualified. */
  authSession: string | null;
}

/**
 * The standalone host's `workspaceConversation` seam input: a stable,
 * side-effect-free resolver qualified only by the App-level verified
 * identity/session state, or `undefined` (fail closed) when any scope part
 * is missing or unpopulated. The qualified host binds the conversation
 * scope to the EXACT requested rrId — `resolveBinding` echoes the route's
 * case verbatim; the `driver` token names that per-case workspace
 * relationship (a provenance label for the binding authority, NOT a driver
 * lease or ownership claim — O02: opening a view claims nothing).
 */
export function qualifiedWorkspaceConversationHost(
  state: QualifiedWorkspaceConversationState,
): WorkspaceConversationHost | undefined {
  const source = bindingSource();
  if (!populated(state.principalKey) || !populated(state.authSession) || !populated(source)) {
    return undefined;
  }
  const scope = {
    source,
    principal: state.principalKey,
    session: state.authSession,
  };
  return {
    resolveBinding: (rrId: string) => {
      if (!populated(rrId)) return undefined;
      return { rrId, scope: { ...scope, driver: `investigations.workspace:${rrId}` } };
    },
  };
}
