import { useContext, type MouseEvent } from "react";
import { AuthContext } from "../providers/auth";
import { notifyAuthLifecycleChanged } from "../lib/auth-notifications";
import { formatUserIdentity } from "../lib/user-identity";
import { ChatOwnerContext } from "./ChatContainer";
import { useInvestigationChatHost } from "./InvestigationChatHost";

/**
 * #403 (variant C1, owner-ratified): the global session identity + sign-out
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
  // Decision B on CONTENT, not object truthiness: only a VERIFIED auth
  // principal renders the chip. The owner's never-null default projection
  // (empty name/email) can never mint an unverified affordance, and no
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
    // No presented session: this tab owns no drawer (a drawer exists only
    // while a session holds it), so the lifecycle invalidation's own #167
    // sweep has nothing local to protect; peers still fence through the
    // broadcast (AC-12).
    notifyAuthLifecycleChanged("signout-started");
    auth?.lifecycle?.invalidate("signout-started");
  };
  return (
    <span className="kn-console-identity-chip">
      {/* The visible prefix reuses the canonical placeholder (user-identity's
          "Unknown user") so an empty name never dangles the separator; the
          email stays out of the visible text (PII posture). */}
      {identity.name.trim() || "Unknown user"} ·{" "}
      <a href="/oauth2/sign_out" onClick={onSignOut} aria-label={`sign out as ${userIdentity}`}>
        Sign out
      </a>
    </span>
  );
}
