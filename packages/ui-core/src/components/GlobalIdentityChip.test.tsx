import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { useEffect, useRef, type MouseEvent } from "react";
import { GlobalIdentityChip } from "./GlobalIdentityChip";
import { ChatOwnerContext, ChatPresenter, PageLifetimeChatOwnerProvider, type PaneOwnerHandle } from "./ChatContainer";
import type { ChatSurfacePresenterComponents } from "./chat-surface-presenter-seam";
import { InvestigationChatHostProvider, useInvestigationChatHost } from "./InvestigationChatHost";
import { AuthContext, type AuthLifecycle } from "../providers/auth";
import { makeChipAuth } from "./banner-chip-test-support";
import { notifyAuthLifecycleChanged } from "../lib/auth-notifications";

vi.mock("../lib/auth-notifications", () => ({
  notifyAuthLifecycleChanged: vi.fn(),
  subscribeAuthLifecycleNotifications: vi.fn(() => () => {}),
}));

beforeAll(() => {
  Element.prototype.scrollTo = vi.fn();
  Element.prototype.scrollIntoView = vi.fn();
});
const scrollToRef = Element.prototype.scrollTo;
const scrollIntoViewRef = Element.prototype.scrollIntoView;
afterAll(() => {
  // Setup/restore rule: prototype patches must not leak into sibling suites.
  Element.prototype.scrollTo = scrollToRef;
  Element.prototype.scrollIntoView = scrollIntoViewRef;
});
beforeEach(() => {
  // The module-level notify mock accumulates across cells; count-based and
  // arg-based assertions are order-independent only when cleared per cell.
  vi.mocked(notifyAuthLifecycleChanged).mockClear();
});

/** Opens one session through the host seam so a presenter is PRESENTED. */
function SessionOpener() {
  const host = useInvestigationChatHost();
  const opened = useRef(false);
  useEffect(() => {
    if (opened.current) return;
    opened.current = true;
    void host?.openSession("banner cell session");
  }, [host, opened]);
  return null;
}

/**
 * The banner chip under the dock (host) topology: a stub owner host
 * reporting the presented session's handle, with a real host provider and a
 * session opened through the host seam. FRESH auth per cell (makeChipAuth)
 * so lifecycle assertions never bleed across cells. The presenter doubles
 * live at MODULE scope (stable identities across renders — inline doubles
 * would remount the OwnerHost subtree on every provider re-render); the
 * sign-out dispatch rides a mutable holder the harness sets before render.
 * Control objectives: FedRAMP AC-12, SC-7; OWASP ASVS V3.3; WCAG
 * 1.3.1/4.1.2.
 */
const harnessSignOut: { current: ((event: MouseEvent<HTMLAnchorElement>) => void) | null } = { current: null };
const HarnessOwnerHost: ChatSurfacePresenterComponents["OwnerHost"] = ({ onHandle, children }) => {
  useEffect(() => {
    onHandle("pane-1", {
      phase: undefined,
      rrId: undefined,
      streaming: false,
      lastAgentText: undefined,
      restored: false,
      hasUserContent: false,
      abandon: () => {},
      signOut: (event) => { harnessSignOut.current?.(event); },
    } satisfies PaneOwnerHandle);
  }, [onHandle]);
  return <>{children}</>;
};
const HarnessPresenter: ChatSurfacePresenterComponents["Presenter"] = () => null;

function HostBannerHarness({ auth, onSignOut }: { auth: ReturnType<typeof makeChipAuth>; onSignOut: (event: MouseEvent<HTMLAnchorElement>) => void }) {
  // Post-commit assignment: the dispatch must be current when a click
  // lands, and render-time mutation of the holder is a react-hooks error.
  useEffect(() => {
    harnessSignOut.current = onSignOut;
    return () => { harnessSignOut.current = null; };
  }, [onSignOut]);
  return (
    <AuthContext.Provider value={auth}>
      <InvestigationChatHostProvider
        presenter={{ Presenter: HarnessPresenter, OwnerHost: HarnessOwnerHost }}
      >
        <SessionOpener />
        <GlobalIdentityChip />
      </InvestigationChatHostProvider>
    </AuthContext.Provider>
  );
}

describe("GlobalIdentityChip — #403 banner sign-out (variant C1)", () => {
  it("UT-CONSOLE-403-001 [AC-12, SC-7; ASVS V3.3; WCAG 1.3.1/4.1.2]: renders the C1 chip on a non-chat surface — visible 'name · Sign out', accessible name carries the full existing contract", async () => {
    // Defect caught: sign-out unreachable outside the Chat surface — with the
    // chip wired through the host seam (the banner), the affordance exists
    // with no presenter chrome at all.
    const { container } = render(<HostBannerHarness auth={makeChipAuth()} onSignOut={() => {}} />);
    const link = await screen.findByRole("link", { name: /sign out as/i });
    expect(link).toHaveAttribute("href", "/oauth2/sign_out");
    expect(link).toHaveAccessibleName("sign out as sre-user (sre-user@kubernaut.ai)");
    const chip = container.querySelector(".kn-console-identity-chip");
    expect(chip).not.toBeNull();
    expect(chip).toHaveTextContent("sre-user · Sign out");
  });

  it("UT-CONSOLE-403-002 [AC-12; ASVS V3.3]: clicking the banner sign-out dispatches through the PRESENTED session's handle — the same sweep/tombstone/boundary seam the retired avatar used", async () => {
    // Defect caught: cleanup skipped when the control leaves the chat page —
    // the banner click must reach the owner's handleSignOut, not a new path.
    const onSignOut = vi.fn();
    render(<HostBannerHarness auth={makeChipAuth()} onSignOut={onSignOut} />);
    const link = await screen.findByRole("link", { name: /sign out as/i });
    fireEvent.click(link);
    await waitFor(() => expect(onSignOut).toHaveBeenCalledOnce());
  });

  it("UT-CONSOLE-403-003: exactly ONE sign-out link renders in the owner + presenter + chip composition (parity with the live e2e selector family /sign out as/i)", async () => {
    // Defect caught: a kept chat-local control double-matches
    // getByRole("link", { name: /sign out as/i }) and breaks the e2e click.
    render(
      <AuthContext.Provider value={makeChipAuth()}>
        <PageLifetimeChatOwnerProvider>
          <ChatPresenter />
          <GlobalIdentityChip />
        </PageLifetimeChatOwnerProvider>
      </AuthContext.Provider>,
    );
    expect((await screen.findAllByRole("link", { name: /sign out as/i })).length).toBe(1);
  });

  it("UT-CONSOLE-403-004 [AC-12; decision B]: a PRESENT context with an UNVERIFIED principal (user: null) renders nothing — the session surface owns the sign-in path", () => {
    // Decision B's actual guard condition: a mounted AuthContext whose user
    // is null. (The missing-context branch — no provider at all — is covered
    // by UT-CONSOLE-403-008.)
    const { container } = render(
      <AuthContext.Provider value={{ ...makeChipAuth(), user: null }}>
        <GlobalIdentityChip />
      </AuthContext.Provider>,
    );
    expect(container.querySelector(".kn-console-identity-chip")).toBeNull();
    expect(screen.queryByRole("link", { name: /sign out as/i })).toBeNull();
  });

  it("UT-CONSOLE-403-005 [AC-12, SC-7; ASVS V3.3]: with no presented session the banner sign-out still ends the session — peer broadcast + this tab's lifecycle invalidation", () => {
    // No owner, no host session: pane-local cancelStream/clearConversation
    // do not run, but the invalidation's identity-loss sweep DOES fence and
    // sweep the active scope (pinned in chat-history-store.test.ts); peers
    // fence through the broadcast. Navigation proceeds.
    const auth = makeChipAuth();
    render(
      <AuthContext.Provider value={auth}>
        <GlobalIdentityChip />
      </AuthContext.Provider>,
    );
    const link = screen.getByRole("link", { name: /sign out as/i });
    const click = new MouseEvent("click", { bubbles: true, cancelable: true });
    fireEvent(link, click);
    expect(vi.mocked(notifyAuthLifecycleChanged)).toHaveBeenCalledWith("signout-started");
    expect(auth.lifecycle!.invalidate).toHaveBeenCalledWith("signout-started");
    expect(auth.lifecycle!.isCurrent()).toBe(false);
    expect(click.defaultPrevented).toBe(false);
  });

  it("UT-CONSOLE-403-006 [PII posture, WCAG 1.3.1]: the email never renders on screen — it lives only in the accessible name", async () => {
    const { container } = render(<HostBannerHarness auth={makeChipAuth()} onSignOut={() => {}} />);
    const link = await screen.findByRole("link", { name: /sign out as/i });
    // Scoped absence check: a document-wide query could pass vacuously
    // against a mis-scoped mount; the accessible-name pin is the control.
    expect(container.textContent).not.toContain("sre-user@kubernaut.ai");
    expect(link).toHaveAccessibleName(/sign out as sre-user \(sre-user@kubernaut\.ai\)/i);
  });

  it("UT-CONSOLE-403-007 [AC-12; ASVS V3.3]: a MOUNTED host owns the routing — fenced/unpresented (signOut null) falls to the lifecycle fallback, never the owner's handle", () => {
    // Boundary probe for the near-miss the routing hinges on: host present
    // with signOut === null while a scoped owner ALSO sits above the chip.
    // A wrong implementation (host?.signOut ?? owner?.handleSignOut) would
    // fire the owner's sweep here, bypassing the fence.
    const ownerSignOut = vi.fn();
    const auth = makeChipAuth();
    const owner = {
      handleSignOut: ownerSignOut,
      user: { name: "sre-user", email: "sre-user@kubernaut.ai", initials: "SR" },
    };
    render(
      <AuthContext.Provider value={auth}>
        {/* Host MOUNTED (provider present) but nothing presents: signOut null. */}
        <InvestigationChatHostProvider presenter={{ Presenter: () => null, OwnerHost: ({ children }) => <>{children}</> }}>
          <ChatOwnerContext.Provider value={owner as unknown as Parameters<typeof ChatOwnerContext.Provider>[0]["value"]}>
            <GlobalIdentityChip />
          </ChatOwnerContext.Provider>
        </InvestigationChatHostProvider>
      </AuthContext.Provider>,
    );
    fireEvent.click(screen.getByRole("link", { name: /sign out as/i }));
    expect(vi.mocked(notifyAuthLifecycleChanged)).toHaveBeenCalledWith("signout-started");
    expect(auth.lifecycle!.invalidate).toHaveBeenCalledWith("signout-started");
    expect(auth.lifecycle!.isCurrent()).toBe(false);
    expect(ownerSignOut).not.toHaveBeenCalled();
  });

  it("UT-CONSOLE-403-008 [AC-12; WCAG 4.1.2]: the owner's empty default projection is NOT an identity — an unverified principal renders nothing", () => {
    // The missing-context arm of the guard (no AuthContext at all): the
    // owner user is never null (empty-string defaults), so an owner mounted
    // without a verified principal must not mint a " · Sign out" affordance
    // with a nonsense accessible name.
    const owner = {
      handleSignOut: vi.fn(),
      user: { name: "", email: "", initials: "??" },
    };
    const { container } = render(
      <ChatOwnerContext.Provider value={owner as unknown as Parameters<typeof ChatOwnerContext.Provider>[0]["value"]}>
        <GlobalIdentityChip />
      </ChatOwnerContext.Provider>,
    );
    expect(container.querySelector(".kn-console-identity-chip")).toBeNull();
    expect(screen.queryByRole("link", { name: /sign out as/i })).toBeNull();
  });

  it("UT-CONSOLE-403-009 [WCAG 1.3.1]: a verified principal with an EMPTY NAME renders the canonical placeholder — never a dangling ' · Sign out' separator", () => {
    // The accessible name carries the email (formatUserIdentity's fallback);
    // the visible prefix reuses the same canonical "Unknown user" placeholder
    // (user-identity.ts) so the separator never dangles. The asymmetry is
    // intentional: PII posture keeps the email out of the visible text.
    const auth = makeChipAuth();
    auth.user = { name: "", email: "sre-user@kubernaut.ai", initials: "SR", principalKey: "test:sre-user" };
    const { container } = render(
      <AuthContext.Provider value={auth}>
        <GlobalIdentityChip />
      </AuthContext.Provider>,
    );
    const chip = container.querySelector(".kn-console-identity-chip");
    expect(chip).not.toBeNull();
    expect(chip!.textContent).toBe("Unknown user · Sign out");
    expect(screen.getByRole("link", { name: /sign out as sre-user@kubernaut\.ai/i })).toBeInTheDocument();
  });

  it("UT-CONSOLE-403-010 [PII posture, WCAG 1.3.1]: an @-bearing name never renders the address — exact, case-only, embedded, empty-claim, and different-domain shapes; a bare local part renders as the name", () => {
    // The @-rule is the containment boundary (PII-probed: the empty-claim
    // and different-domain shapes leaked under the includes-the-email
    // rule). The bare local part is the NEGATIVE control — a legitimate
    // display name that must keep rendering.
    const masked: Array<{ name: string; email: string }> = [
      { name: "sam.adams@corp.com", email: "sam.adams@corp.com" }, // exact
      { name: "Sam.Adams@corp.com", email: "sam.adams@corp.com" }, // case-only
      { name: "Sam Adams <sam.adams@corp.com>", email: "sam.adams@corp.com" }, // embedded
      { name: "sam.adams@corp.com", email: "" }, // empty email claim (probed leak)
      { name: "sam.adams@old-corp.com", email: "sam.adams@corp.com" }, // different domain (probed leak)
    ];
    for (const shape of masked) {
      const auth = makeChipAuth();
      auth.user = { name: shape.name, email: shape.email, initials: "SA", principalKey: "test:sre-user" };
      const { container, unmount } = render(
        <AuthContext.Provider value={auth}>
          <GlobalIdentityChip />
        </AuthContext.Provider>,
      );
      const chip = container.querySelector(".kn-console-identity-chip");
      expect(chip, `shape: ${shape.name}`).not.toBeNull();
      expect(chip!.textContent, `shape: ${shape.name}`).toBe("Unknown user · Sign out");
      expect(chip!.textContent, `shape: ${shape.name}`).not.toContain("@");
      unmount();
    }
    // Negative control: the local part alone renders as the visible name.
    const localPartAuth = makeChipAuth();
    localPartAuth.user = { name: "sam.adams", email: "sam.adams@corp.com", initials: "SA", principalKey: "test:sre-user" };
    const { container: localContainer } = render(
      <AuthContext.Provider value={localPartAuth}>
        <GlobalIdentityChip />
      </AuthContext.Provider>,
    );
    expect(localContainer.querySelector(".kn-console-identity-chip")!.textContent).toBe("sam.adams · Sign out");
  });

  it("UT-CONSOLE-403-012 [AC-12, SC-7; ASVS V3.3]: a storage-denied fallback sweep BLOCKS navigation — the failure signal reaches the chip and the app's retry surface owns the recovery", () => {
    // Polarity probes (the undefined arm is SUCCESS by design: it arises
    // only when no lifecycle exists — nothing to sweep; blocking would trap
    // a verified user with no cleanup obligation):
    // - invalidate returns true  → navigation proceeds
    // - invalidate returns undefined (legacy double) → navigation proceeds
    // - invalidate returns false (cleanup failed, isCurrent flipped)
    //   → preventDefault + notify fired + the owner handle never dispatched
    // Topology: UT-403-007's host-mounted/unpresented shape, so the
    // "no owner dispatch" assertion is non-vacuous (the fallback only runs
    // when signOut is null).
    const ownerSignOut = vi.fn();
    const owner = {
      handleSignOut: ownerSignOut,
      user: { name: "sre-user", email: "sre-user@kubernaut.ai", initials: "SR" },
    };
    const outcomes: Array<{ invalidateReturns: boolean | undefined; expectPrevented: boolean }> = [
      { invalidateReturns: true, expectPrevented: false },
      { invalidateReturns: undefined, expectPrevented: false },
      { invalidateReturns: false, expectPrevented: true },
    ];
    for (const outcome of outcomes) {
      vi.mocked(notifyAuthLifecycleChanged).mockClear();
      let current = true;
      const auth = {
        ...makeChipAuth(),
        lifecycle: {
          generation: 1,
          isCurrent: () => current,
          // The cast carries the UNDEFINED arm through the boolean-typed
          // seam — that arm simulates a legacy double that returns nothing
          // (the polarity the cell exists to pin).
          invalidate: (() => { current = false; return outcome.invalidateReturns; }) as AuthLifecycle["invalidate"],
          observeBackendIncarnation: vi.fn(),
        },
      };
      const click = new MouseEvent("click", { bubbles: true, cancelable: true });
      const { unmount } = render(
        <AuthContext.Provider value={auth}>
          <InvestigationChatHostProvider presenter={{ Presenter: () => null, OwnerHost: ({ children }) => <>{children}</> }}>
            <ChatOwnerContext.Provider value={owner as unknown as Parameters<typeof ChatOwnerContext.Provider>[0]["value"]}>
              <GlobalIdentityChip />
            </ChatOwnerContext.Provider>
          </InvestigationChatHostProvider>
        </AuthContext.Provider>,
      );
      fireEvent(screen.getByRole("link", { name: /sign out as/i }), click);
      expect(click.defaultPrevented, `invalidate -> ${String(outcome.invalidateReturns)}`).toBe(outcome.expectPrevented);
      expect(vi.mocked(notifyAuthLifecycleChanged)).toHaveBeenCalledWith("signout-started");
      expect(ownerSignOut).not.toHaveBeenCalled();
      unmount();
    }
  });

  it("UT-CONSOLE-403-011 [AC-12; WCAG 4.1.2]: a VERIFIED principal with NO usable identity (empty name AND email) still gets the sign-out affordance, honestly labeled", () => {
    // Owner ruling (this session): a verified principal always gets the
    // sign-out affordance (AC-12); the placeholder is the honest label for
    // an IdP that returned no usable identity claims. Distinct from
    // UT-403-004 (unverified — user null — renders nothing) and from
    // UT-403-008 (owner-context arm).
    const auth = makeChipAuth();
    auth.user = { name: "", email: "", initials: "??", principalKey: "test:sre-user" };
    const { container } = render(
      <AuthContext.Provider value={auth}>
        <GlobalIdentityChip />
      </AuthContext.Provider>,
    );
    const chip = container.querySelector(".kn-console-identity-chip");
    expect(chip).not.toBeNull();
    expect(chip!.textContent).toBe("Unknown user · Sign out");
    expect(screen.getByRole("link", { name: /sign out as Unknown user/i })).toBeInTheDocument();
  });
});
