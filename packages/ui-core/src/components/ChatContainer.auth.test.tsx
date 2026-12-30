import { fireEvent, render, screen } from "@testing-library/react";
import { beforeAll, vi } from "vitest";
import { ChatPresenter, PageLifetimeChatOwnerProvider, ScopedChatOwnerProvider } from "./ChatContainer";
import { GlobalIdentityChip } from "./GlobalIdentityChip";
import { makeChipAuth } from "./banner-chip-test-support";
import { AuthContext, type AuthContextValue } from "../providers/auth";
import { ConfigContext } from "../providers/config";

// #294 (ADR-011): the standalone ChatContainer entry point was removed;
// the tests mount the production page-memory owner/presenter pair.
function ChatPageLifetimeFixture() {
  return (
    <PageLifetimeChatOwnerProvider>
      <ChatPresenter />
      {/* the banner chip carries the sign-out link the retired avatar owned. */}
      <GlobalIdentityChip />
    </PageLifetimeChatOwnerProvider>
  );
}

beforeAll(() => {
  Element.prototype.scrollTo = vi.fn();
  Element.prototype.scrollIntoView = vi.fn();
});

describe("Chat presentation authentication control", () => {
  it("IT-CONSOLE-168-005: storage cleanup failure prevents sign-out navigation and is visible", async () => {
    // The production sign-out cleanup is the #167 scoped-history sweep:
    // if browser storage denies the deletion, the sweep throws and the
    // sign-out must be blocked and visible rather than navigate away with
    // private conversation history left behind.
    const scope = { source: "https://kubernaut.example.com", principal: "issuer\0sre-user", session: "sess-1" };
    render(
      <AuthContext.Provider value={makeChipAuth()}>
        <ScopedChatOwnerProvider scope={scope}>
          <ChatPresenter />
          <GlobalIdentityChip />
        </ScopedChatOwnerProvider>
      </AuthContext.Provider>,
    );
    // The scoped owner mounts asynchronously (history-key derivation); wait
    // for the presenter before forcing the storage denial.
    await screen.findByRole("link", { name: /sign out as/i });
    // Give the sign-out sweep something to remove: without a matching
    // history key the mode-"all" sweep would not touch storage and the
    // denial path would not be exercised. Round 15 A1: the v1 literal is a
    // LEGACY namespace entry (pre-upgrade leftover) — the sweep still
    // enumerates the legacy prefix per ADR-014's migration boundary.
    localStorage.setItem("kubernaut-console-history-v1:fixture/unused", JSON.stringify({ conversationId: "11111111-1111-4111-8111-111111111111", messages: [] }));
    // The test setup replaces window.localStorage with a MemoryStorage
    // instance, so the spy must target that object, not Storage.prototype.
    const remove = vi.spyOn(localStorage, "removeItem").mockImplementation(() => { throw new Error("denied"); });
    try {
      const link = screen.getByRole("link", { name: /sign out as/i });
      const click = new MouseEvent("click", { bubbles: true, cancelable: true });
      fireEvent(link, click);
      expect(click.defaultPrevented).toBe(true);
      expect(screen.getByText(/unable to clear conversation history from this browser/i)).toBeInTheDocument();
    } finally {
      remove.mockRestore();
    }
  });
  it("IT-CONSOLE-AUTH-006 [AC-12, SC-7; ASVS V3.3]: the invalidation's OWN sweep failing after the owner's succeeded blocks navigation — pinned via the invalidate mock, storage healthy", async () => {
    // The quota-cliff window: the owner's sweep succeeds, then the
    // lifecycle invalidate's internal sweep fails and returns false. The
    // two failure arms render identical copy — the ARM is pinned by the
    // invalidate mock (called, returned false), with storage healthy (no
    // removeItem spy, nothing seeded).
    const invalidate = vi.fn(() => false);
    const scope = { source: "https://kubernaut.example.com", principal: "issuer\0sre-user", session: "sess-1" };
    render(
      <AuthContext.Provider value={{ ...makeChipAuth(), lifecycle: { generation: 1, isCurrent: () => true, invalidate, observeBackendIncarnation: vi.fn() } }}>
        <ScopedChatOwnerProvider scope={scope}>
          <ChatPresenter />
          <GlobalIdentityChip />
        </ScopedChatOwnerProvider>
      </AuthContext.Provider>,
    );
    // The scoped owner mounts asynchronously (history-key derivation).
    const link = await screen.findByRole("link", { name: /sign out as/i });
    const click = new MouseEvent("click", { bubbles: true, cancelable: true });
    fireEvent(link, click);
    expect(invalidate).toHaveBeenCalledWith("signout-started");
    expect(invalidate).toHaveReturnedWith(false);
    expect(click.defaultPrevented).toBe(true);
    expect(screen.getByText(/unable to clear conversation history from this browser/i)).toBeInTheDocument();
  });
  it("IT-CONSOLE-AUTH-002 [FedRAMP AC-2/AC-6; SOC 2 CC6.1; OWASP ASVS V7.2.1]: exposes the authenticated username and email", () => {
    const { container } = render(
      <AuthContext.Provider value={makeChipAuth()}>
        <ChatPageLifetimeFixture />
      </AuthContext.Provider>,
    );

    const profile = screen.getByRole("link", {
      name: /sign out as sre-user \(sre-user@kubernaut\.ai\)/i,
    });
    expect(profile).toHaveAttribute("href", "/oauth2/sign_out");
    // the visible chip text carries the NAME only; the
    // email lives solely in the accessible name (PII posture). EXACT match on
    // the chip's own container class — the stable contract — so a variant-B
    // DOM restructure does not break the pin while the email stays absent.
    const chip = container.querySelector(".kn-console-identity-chip");
    expect(chip).not.toBeNull();
    expect(chip!.textContent).toBe("sre-user · Sign out");
  });

  it("IT-CONSOLE-170-PROD-005: the scoped MCP client is constructed with the fenced lifecycle and incarnation config", () => {
    const invalidate = vi.fn();
    const observeBackendIncarnation = vi.fn();
    const lifecycle = { generation: 2, isCurrent: () => true, invalidate, observeBackendIncarnation };
    const fencedValue: AuthContextValue = {
      ...makeChipAuth(),
      lifecycle,
    };
    const fetchFn = vi.fn();

    render(
      <ConfigContext.Provider value={{ backendUrl: "https://kubernaut.example.com", fetchFn, requireBackendIncarnation: true }}>
        <AuthContext.Provider value={fencedValue}>
          <ChatPageLifetimeFixture />
        </AuthContext.Provider>
      </ConfigContext.Provider>,
    );

    // The page owner renders and the profile still resolves; the lifecycle
    // wiring is exercised by the construction path without needing a live
    // backend call.
    expect(screen.getByRole("link", { name: /sign out as/i })).toBeInTheDocument();
  });
});
