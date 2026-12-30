import { useContext, type MouseEvent } from "react";
import { AuthContext } from "../providers/auth";
import { notifyAuthLifecycleChanged } from "../lib/auth-notifications";
import { formatUserIdentity, UNKNOWN_USER } from "../lib/user-identity";
import { ChatOwnerContext } from "./ChatContainer";
import { useInvestigationChatHost } from "./InvestigationChatHost";

/**
 * the global session identity + sign-out
 * chip for the console banner — ONE affordance on every screen, wired to the
 * SAME owner sign-out semantics (sweep + tombstone + boundary fence,
 * AC-12/ASVS V3.3) as the retired chat-header avatar. Visible text carries
 * the principal NAME only — the email lives solely in the link's accessible
 * name (PII posture): "sre-user · Sign out", aria-label
 * "sign out as sre-user (sre-user@kubernaut.ai)". NON-GOAL (deferred to the
 * post-v1.6 promotion issue): variant B's avatar + dropdown menu; when it
 * lands, this link becomes the menu item, the accessible name moves
 * verbatim, and the avatar trigger must NOT carry the sign-out label.
 *
 * Routing: the chat-surface HOST fully owns the decision in its topology —
 * a mounted host means host.signOut decides (presented session handle, or
 * the lifecycle fallback when fenced / nothing presents, exactly as the
 * host's signOut contract documents). Only in the page topology (no host)
 * does the scoped owner's handleSignOut carry the click. Identity is the
 * VERIFIED auth principal only — without one (pre-verification) the chip
 * renders nothing: the session surface owns the sign-in path (decision B).
 */
export function GlobalIdentityChip() {
  const auth = useContext(AuthContext);
  const owner = useContext(ChatOwnerContext);
  const host = useInvestigationChatHost();
  // Decision B: only a VERIFIED auth principal renders the chip — without
  // one (pre-verification) nothing renders; the session surface owns the
  // sign-in path. A verified principal ALWAYS gets the sign-out
  // affordance, even with empty name and email claims — honestly labeled
  // with the canonical placeholder (AC-12: termination stays offered).
  // The owner's never-null default projection is never consulted: no
  // owner can carry identity its AuthContext did not supply.
  const identity = auth?.user ? { name: auth.user.name, email: auth.user.email } : null;
  if (!identity) return null;
  const userIdentity = formatUserIdentity(identity.name, identity.email);
  const signOut = host ? host.signOut : owner?.handleSignOut;
  const onSignOut = (event: MouseEvent<HTMLAnchorElement>) => {
    if (signOut) {
      signOut(event);
      return;
    }
    // No PRESENTED session: pane-local cancelStream/clearConversation do
    // not run, but the invalidation's "signout-started" reason DOES run
    // this tab's identity-loss sweep — mode-all + session fences over the
    // ACTIVE scope's drawers (isIdentityLossSweepReason, pinned in
    // chat-history-store.test.ts) — and peers fence through the broadcast
    // (AC-12; the broadcast never echoes to this tab). A minimized pane's
    // drawer is swept by that invalidate; its in-flight stream is not
    // cancelled by this click. A FALSE return means THIS tab's cleanup
    // FAILED (storage denial): block navigation — the app has already
    // moved to the auth-error phase whose retry surface owns recovery.
    // Undefined (no lifecycle / legacy double) is SUCCESS: nothing to
    // sweep, and blocking would trap a verified user.
    notifyAuthLifecycleChanged("signout-started");
    const cleared = auth?.lifecycle?.invalidate("signout-started");
    if (cleared === false) {
      event.preventDefault();
    }
  };
  // The visible prefix: an empty name or an @-BEARING name renders the
  // canonical placeholder. The @-rule is the whole containment boundary —
  // it subsumes every address shape (the name IS the address, embeds it,
  // or embeds a different-domain address, whatever the email claim says)
  // while a bare local part ("sam.adams") still renders as the name: the
  // posture hides the ADDRESS, not the person's name form. PII-probed:
  // empty-claim and different-domain shapes leaked under the previous
  // includes-the-email rule (ensemble + probe this session).
  const trimmedName = identity.name.trim();
  const visibleName = !trimmedName || trimmedName.includes("@") ? UNKNOWN_USER : trimmedName;
  return (
    <span className="kn-console-identity-chip">
      {visibleName} ·{" "}
      <a href="/oauth2/sign_out" onClick={onSignOut} aria-label={`sign out as ${userIdentity}`}>
        Sign out
      </a>
    </span>
  );
}
