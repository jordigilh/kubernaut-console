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
 * Sources, in order: the chat-surface host's PRESENTED-session handle (dock
 * topology — decision C, active pane only, the same handle the retired
 * avatar used), else the scoped owner context (page topology), else the
 * no-session fallback. With no session surface and no verified principal
 * (pre-verification) the chip renders nothing — the session surface owns
 * the sign-in path (decision B).
 */
export function GlobalIdentityChip() {
  const auth = useContext(AuthContext);
  const owner = useContext(ChatOwnerContext);
  const host = useInvestigationChatHost();
  // The owner carries identity even without an AuthContext (its own default
  // projection); the dock's banner reads the verified principal instead.
  // Decision B: with neither an owner session nor a verified principal
  // (pre-verification), nothing renders — the session surface owns the
  // sign-in path.
  const identity = owner ? { name: owner.user.name, email: owner.user.email } : auth?.user;
  if (!identity) return null;
  const userIdentity = formatUserIdentity(identity.name, identity.email);
  const signOut = host?.signOut ?? owner?.handleSignOut;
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
      {identity.name} ·{" "}
      <a href="/oauth2/sign_out" onClick={onSignOut} aria-label={`sign out as ${userIdentity}`}>
        Sign out
      </a>
    </span>
  );
}
