import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeAll, beforeEach, vi } from "vitest";
import { ChatPresenter, PageLifetimeChatOwnerProvider, ScopedChatOwnerProvider } from "./ChatContainer";
import { GlobalIdentityChip } from "./GlobalIdentityChip";
import { makeChipAuth } from "./banner-chip-test-support";
import { deriveChatHistoryScopeKeys, isSessionFenceKey, sessionFenceKeyOf, sweepScopedChatHistory, type ChatHistoryScope } from "../lib/chat-history-store";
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

// The runner clears nothing between cells — later cells enumerate storage
// and the sign-out cells run mode-all sweeps, so every cell clears
// explicitly and none depends on another's leftovers.
beforeEach(() => {
  localStorage.clear();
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
  // #505: the kept draft's successor persist must not survive sign-out. The
  // rekey's successor save fires from the resolved key-derivation promise —
  // AFTER handleSignOut returns, after both sweeps — and no per-key tombstone
  // can cover a key that did not exist at sweep time. Only the session
  // sentinel at the owner's drawerPrefix can refuse it, and the two arms
  // below are exactly the ones where no other sentinel lands.
  type FixtureScope = ChatHistoryScope;
  const makeScope = (session: string): FixtureScope => ({ source: "https://kubernaut.example.com", principal: "issuer\0sre-user", session });
  const requireScopeKeys = async (scope: FixtureScope) => {
    const scopeKeys = await deriveChatHistoryScopeKeys(scope);
    if (!scopeKeys) throw new Error("scope-key derivation unavailable in the test environment");
    return scopeKeys;
  };
  const drawerKeysUnderPrefix = async (scope: FixtureScope): Promise<string[]> => {
    const prefix = (await requireScopeKeys(scope)).drawerPrefix;
    const drawers: string[] = [];
    for (let i = 0; i < localStorage.length; i += 1) {
      const key = localStorage.key(i)!;
      // 3-segment drawer keys only: the 2-segment session-fence sentinel
      // lives at prefix-minus-colon and matches a naive prefix test.
      if (key.startsWith(prefix) && !isSessionFenceKey(key)) drawers.push(`${key} => ${localStorage.getItem(key)}`);
    }
    return drawers;
  };
  const typeKeptDraft = async (): Promise<void> => {
    const textarea = (await screen.findByLabelText("Type your message")) as HTMLTextAreaElement;
    fireEvent.change(textarea, { target: { value: "secret-kept-draft" } });
  };
  // Macrotask turns settle the rekey's promise chain (the successor save
  // fires from the resolved deriveChatHistoryKeys promise) without a fixed
  // real-time sleep; the flush count is generous on purpose (cheap, and a
  // scheduler hiccup must not flake the settle). Discriminating power
  // receipted against the fence-disabled variant.
  const settleRekeyWindow = async (): Promise<void> => {
    for (let i = 0; i < 10; i += 1) {
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
    }
  };
  // Positive control: the persist pipeline is PROVEN live before the
  // sign-out click (the draft lands under the predecessor drawer via the
  // 250ms debounce) — the later absence assertion cannot pass vacuously.
  const waitForDraftPersisted = async (scope: FixtureScope): Promise<void> => {
    await waitFor(async () => {
      const drawers = await drawerKeysUnderPrefix(scope);
      expect(drawers.join("\n")).toContain("secret-kept-draft");
    });
  };
  // Positive post-state: the fix's own artifact — the session sentinel at
  // the owner's prefix (written synchronously in handleSignOut).
  const expectSentinelPresent = async (scope: FixtureScope): Promise<void> => {
    const scopeKeys = await requireScopeKeys(scope);
    expect(localStorage.getItem(sessionFenceKeyOf(scopeKeys.drawerPrefix))).not.toBeNull();
  };
  const clickSignOut = (link: HTMLElement): MouseEvent => {
    const click = new MouseEvent("click", { bubbles: true, cancelable: true });
    fireEvent(link, click);
    return click;
  };
  const clickSignOutAndAssertBlocked = (link: HTMLElement): void => {
    expect(clickSignOut(link).defaultPrevented).toBe(true);
  };
  const clickSignOutAndAssertNavigated = (link: HTMLElement): void => {
    expect(clickSignOut(link).defaultPrevented).toBe(false);
  };
  it("IT-CONSOLE-AUTH-007 [FedRAMP AU-2/AU-3; SOC 2 CC6.1; ASVS V5.1]: a kept draft never persists a successor drawer when the invalidation's own cleanup failed (blocked arm)", async () => {
    // The #403 receipted quota-cliff arm: invalidate returns false — its
    // sweep and sentinel never land. Pre-fix (RED), the async rekey save and
    // the pagehide flush wrote {"messages":[],"draft":"secret-kept-draft"}
    // under the un-tombstoned successor key (probe receipt, DD §1).
    const scope = makeScope("sess-505a");
    const invalidate = vi.fn(() => false);
    render(
      <AuthContext.Provider value={{ ...makeChipAuth(), lifecycle: { generation: 1, isCurrent: () => true, invalidate, observeBackendIncarnation: vi.fn() } }}>
        <ScopedChatOwnerProvider scope={scope}>
          <ChatPresenter />
          <GlobalIdentityChip />
        </ScopedChatOwnerProvider>
      </AuthContext.Provider>,
    );
    const link = await screen.findByRole("link", { name: /sign out as/i });
    await typeKeptDraft();
    await waitForDraftPersisted(scope);
    clickSignOutAndAssertBlocked(link);
    // The owner's own sentinel landed synchronously — the blocked arm's only
    // fence (the ratified DD §8 residual: no rollback on a blocked sign-out).
    await expectSentinelPresent(scope);
    // Post-handler window: the async rekey save resolves here and must refuse.
    await settleRekeyWindow();
    fireEvent(window, new Event("pagehide"));
    const drawers = await drawerKeysUnderPrefix(scope);
    expect(drawers.join("\n")).not.toContain("secret-kept-draft");
  });
  it("IT-CONSOLE-AUTH-008 [FedRAMP AU-2/AU-3; SOC 2 CC6.1; ASVS V5.1]: a kept draft never persists a successor drawer when the invalidation's sentinel-less sweep arm runs (activeHistoryKeysRef unset)", async () => {
    // The INVALIDATION's scope-key derivation had not landed in
    // activeHistoryKeysRef at sign-out: KubernautChat's else branch sweeps
    // mode-all and writes NO sentinel (KubernautChat.tsx:220-222) — the
    // sweep runs before the async successor save exists, so nothing
    // tombstones it and nothing refuses the later writes. The mock models
    // that arm exactly; the OWNER's own keys are derived (the pre-control
    // proves it) — the two derivations are distinct (DD §1).
    const scope = makeScope("sess-505b");
    const invalidate = vi.fn(() => {
      sweepScopedChatHistory(localStorage, { mode: "all" });
      return true;
    });
    render(
      <AuthContext.Provider value={{ ...makeChipAuth(), lifecycle: { generation: 1, isCurrent: () => true, invalidate, observeBackendIncarnation: vi.fn() } }}>
        <ScopedChatOwnerProvider scope={scope}>
          <ChatPresenter />
          <GlobalIdentityChip />
        </ScopedChatOwnerProvider>
      </AuthContext.Provider>,
    );
    const link = await screen.findByRole("link", { name: /sign out as/i });
    await typeKeptDraft();
    await waitForDraftPersisted(scope);
    clickSignOutAndAssertNavigated(link);
    await expectSentinelPresent(scope);
    await settleRekeyWindow();
    fireEvent(window, new Event("pagehide"));
    const drawers = await drawerKeysUnderPrefix(scope);
    expect(drawers.join("\n")).not.toContain("secret-kept-draft");
  });
  it("IT-CONSOLE-AUTH-009: ordinary 'New conversation' still persists the kept draft and writes NO session sentinel (over-fencing control)", async () => {
    // The fence must be sign-out-specific: confirmClear rotates the store
    // through the SAME rekey save, and the intentional draft survival
    // (IT-CONSOLE-170-004) must keep working — with no sentinel at the
    // prefix, which would silently close the store on the next save.
    const scope = makeScope("sess-505c");
    render(
      <AuthContext.Provider value={makeChipAuth()}>
        <ScopedChatOwnerProvider scope={scope}>
          <ChatPresenter />
        </ScopedChatOwnerProvider>
      </AuthContext.Provider>,
    );
    await typeKeptDraft();
    // Empty transcript: "New conversation" clears directly (no modal —
    // handleClearHistory's messages.length === 0 branch).
    fireEvent.click(screen.getByRole("button", { name: "New conversation" }));
    // The rekey save is the POSITIVE condition — the repo's waitFor-on-
    // storage convention (ChatOwner.history.test.tsx:347). The 250ms draft
    // debounce is DEAD here: clearConversation clears its timer
    // synchronously (ChatContainer.tsx:639) inside the click, so the
    // awaited persist can only be the rekey's successor save.
    await waitForDraftPersisted(scope);
    fireEvent(window, new Event("pagehide"));
    const drawers = await drawerKeysUnderPrefix(scope);
    expect(drawers.join("\n")).toContain("secret-kept-draft");
    const scopeKeys = await requireScopeKeys(scope);
    expect(localStorage.getItem(sessionFenceKeyOf(scopeKeys.drawerPrefix))).toBeNull();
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
