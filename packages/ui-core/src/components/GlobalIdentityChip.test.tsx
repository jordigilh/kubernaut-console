import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { useEffect, useRef, type MouseEvent } from "react";
import { GlobalIdentityChip } from "./GlobalIdentityChip";
import { ChatOwnerContext, ChatPresenter, PageLifetimeChatOwnerProvider, type PaneOwnerHandle } from "./ChatContainer";
import { InvestigationChatHostProvider, useInvestigationChatHost } from "./InvestigationChatHost";
import { AuthContext, type AuthContextValue } from "../providers/auth";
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

// The #403 banner chip under the dock (host) topology: a stub owner host
// reporting the presented session's handle, with a real host provider and a
// session opened through the host seam (the same path the Investigations
// list uses). Control objectives: FedRAMP AC-12, SC-7; OWASP ASVS V3.3;
// WCAG 1.3.1/4.1.2.
const authValue: AuthContextValue = {
  provider: {
    getToken: async () => "",
    getUser: async () => ({
      name: "sre-user",
      email: "sre-user@kubernaut.ai",
      initials: "SR",
      principalKey: "test:sre-user",
    }),
  },
  user: {
    name: "sre-user",
    email: "sre-user@kubernaut.ai",
    initials: "SR",
    principalKey: "test:sre-user",
  },
  isLoading: false,
  error: null,
};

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

function HostBannerHarness({ onSignOut }: { onSignOut: (event: MouseEvent<HTMLAnchorElement>) => void }) {
  return (
    <AuthContext.Provider value={authValue}>
      <InvestigationChatHostProvider
        presenter={{
          Presenter: () => null,
          OwnerHost: ({ onHandle, children }) => {
            useEffect(() => {
              onHandle("pane-1", {
                phase: undefined,
                rrId: undefined,
                streaming: false,
                lastAgentText: undefined,
                restored: false,
                hasUserContent: false,
                abandon: () => {},
                signOut: onSignOut,
              } satisfies PaneOwnerHandle);
            }, [onHandle]);
            return <>{children}</>;
          },
        }}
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
    const { container } = render(<HostBannerHarness onSignOut={() => {}} />);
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
    render(<HostBannerHarness onSignOut={onSignOut} />);
    const link = await screen.findByRole("link", { name: /sign out as/i });
    fireEvent.click(link);
    await waitFor(() => expect(onSignOut).toHaveBeenCalledOnce());
  });

  it("UT-CONSOLE-403-003: exactly ONE sign-out link renders in the owner + presenter + chip composition (strict-mode parity for the live e2e selector)", async () => {
    // Defect caught: a kept chat-local control double-matches
    // getByRole("link", { name: /sign out as/i }) and breaks the e2e click.
    render(
      <AuthContext.Provider value={authValue}>
        <PageLifetimeChatOwnerProvider>
          <ChatPresenter />
          <GlobalIdentityChip />
        </PageLifetimeChatOwnerProvider>
      </AuthContext.Provider>,
    );
    expect((await screen.findAllByRole("link", { name: /sign out as/i })).length).toBe(1);
  });

  it("UT-CONSOLE-403-004 [AC-12]: with no session surface and no verified principal the chip renders nothing — the session surface owns the sign-in path", () => {
    const { container } = render(<GlobalIdentityChip />);
    expect(container.querySelector(".kn-console-identity-chip")).toBeNull();
    expect(screen.queryByRole("link", { name: /sign out as/i })).toBeNull();
  });

  it("UT-CONSOLE-403-005 [AC-12, SC-7; ASVS V3.3]: with no presented session the banner sign-out still ends the session — peer broadcast + this tab's lifecycle invalidation", () => {
    // No owner, no host session: this tab owns no drawer, so the fallback is
    // the auth-lifecycle invalidation (its own #167 sweep) plus the peer
    // broadcast; navigation proceeds (nothing local to protect).
    const invalidate = vi.fn();
    render(
      <AuthContext.Provider value={{ ...authValue, lifecycle: { generation: 1, isCurrent: () => true, invalidate, observeBackendIncarnation: vi.fn() } }}>
        <GlobalIdentityChip />
      </AuthContext.Provider>,
    );
    const link = screen.getByRole("link", { name: /sign out as/i });
    const click = new MouseEvent("click", { bubbles: true, cancelable: true });
    fireEvent(link, click);
    expect(vi.mocked(notifyAuthLifecycleChanged)).toHaveBeenCalledWith("signout-started");
    expect(invalidate).toHaveBeenCalledWith("signout-started");
    expect(click.defaultPrevented).toBe(false);
  });

  it("UT-CONSOLE-403-006 [PII posture, WCAG 1.3.1]: the email never renders on screen — it lives only in the accessible name", async () => {
    render(<HostBannerHarness onSignOut={() => {}} />);
    const link = await screen.findByRole("link", { name: /sign out as/i });
    expect(document.body.textContent).not.toContain("sre-user@kubernaut.ai");
    expect(link).toHaveAccessibleName(/sign out as sre-user \(sre-user@kubernaut\.ai\)/i);
  });

  it("UT-CONSOLE-403-007 [AC-12; ASVS V3.3]: a MOUNTED host owns the routing — fenced/unpresented (signOut null) falls to the lifecycle fallback, never the owner's handle", () => {
    // Boundary probe for the near-miss the routing hinges on: host present
    // with signOut === null while a scoped owner ALSO sits above the chip.
    // A wrong implementation (host?.signOut ?? owner?.handleSignOut) would
    // fire the owner's sweep here, bypassing the fence.
    const ownerSignOut = vi.fn();
    const invalidate = vi.fn();
    const owner = {
      handleSignOut: ownerSignOut,
      user: { name: "sre-user", email: "sre-user@kubernaut.ai", initials: "SR" },
    };
    render(
      <AuthContext.Provider value={{ ...authValue, lifecycle: { generation: 1, isCurrent: () => true, invalidate, observeBackendIncarnation: vi.fn() } }}>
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
    expect(invalidate).toHaveBeenCalledWith("signout-started");
    expect(ownerSignOut).not.toHaveBeenCalled();
  });

  it("UT-CONSOLE-403-008 [AC-12; WCAG 4.1.2]: the owner's empty default projection is NOT an identity — an unverified principal renders nothing", () => {
    // Decision B on content, not object truthiness: the owner user is
    // never null (empty-string defaults), so an owner mounted without a
    // verified principal must not mint a " · Sign out" affordance with a
    // nonsense accessible name.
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
});
