import { act, cleanup, render } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// #238 (residual, §#238 rev 3): App-level wiring of the qualified per-case
// conversation binding into ConsoleApp's `workspaceConversation` seam.
// rev 3 (CodeRabbit review fix, PR #308 r4891151749): the binding derives
// from the LIVE CHAT OWNER's verified user (the AuthContext user inside
// KubernautChat children — the same principal/session that keys the scoped
// owner), NOT from the approvals session, so the binding session ≡ the
// presented conversation's session by construction. The approvals session's
// lifecycle role is ConsoleApp's existing #249 layer-2 gate (pinned in
// console-app.workspace-conversation-fence.test.tsx), exactly like every
// other host-injected live read.
//
// Business behavior under test (FedRAMP AC-6/AC-12, SOC 2 CC6.1/CC6.3,
// OWASP ASVS V4/V14): the binding is supplied only from the chat's verified
// identity/session — a verified user carrying a real server session — and
// is withheld fail-closed for session-less identities (mock/local-dev/
// live-e2e lanes keep the honest not-live note) and whenever the chat owner
// is not presenting a verified user. Approvals phases flow through
// unchanged (ConsoleApp owns the withdrawal).

type ConsoleAppProps = { workspaceConversation?: { resolveBinding: (rrId: string) => unknown } };

const state: {
  snapshot: unknown;
  chatUser: { name: string; email: string; initials: string; principalKey: string; authSession?: string } | null;
  consoleProps: ConsoleAppProps | undefined;
  notify: () => void;
} = {
  snapshot: undefined,
  chatUser: null,
  consoleProps: undefined,
  notify: () => {},
};

const { MockApprovalsSessionManager, mockConsoleApp, notifyListeners } = vi.hoisted(() => {
  const listeners = new Set<() => void>();
  class MockApprovalsSessionManager {
    start(): void {}
    dispose(): void {
      listeners.clear();
    }
    retry(): void {}
    retryFence(): void {}
    subscribe(listener: () => void): () => void {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    }
    getSnapshot() {
      return state.snapshot;
    }
  }
  return {
    MockApprovalsSessionManager,
    mockConsoleApp: vi.fn((_props: unknown) => <div data-testid="console" />),
    notifyListeners: () => {
      for (const listener of [...listeners]) listener();
    },
  };
});

state.notify = notifyListeners;

vi.mock("@kubernaut/ui-core", async () => {
  // The mocked chat composes its children inside an AuthContext provider
  // built from the controlled chatUser AT RENDER TIME (no stale closure).
  // This pins the CONTEXT-DRIVEN derivation the wrapper performs, not the
  // production keyed owner remount (ScopedChatOwnerProvider), which is
  // KubernautChat's own tested behavior (plan-review NIT). The mocked
  // module exports the SAME context object App's wrapper consumes.
  const { createContext, createElement } = await import("react");
  const AuthContext = createContext<{
    provider: object;
    user: typeof state.chatUser;
    isLoading: boolean;
    error: string | null;
  } | null>(null);
  return {
    KubernautChat: ({ children }: { children?: ReactNode }) =>
      createElement(
        AuthContext.Provider,
        { value: { provider: {}, user: state.chatUser, isLoading: false, error: null } },
        children,
      ),
    AuthContext,
    ErrorBoundary: ({ children }: { children: ReactNode }) => <>{children}</>,
    ApprovalsSessionManager: MockApprovalsSessionManager,
    createSingleFlightAuthProvider: (provider: unknown) => provider,
    createAuditLifecycleAdapter: () => ({ read: async () => ({ status: "unavailable" as const }) }),
    createClustersRead: () => async () => ({ status: "unavailable" as const }),
    createWorkflowsRead: () => ({ list: async () => ({ status: "unavailable" as const }), get: async () => ({ status: "unavailable" as const }) }),
    createManagedResourcesRead: () => async () => ({ status: "unavailable" as const }),
    createPolicyScopeRead: () => async () => ({ status: "unavailable" as const }),
    createPolicyContextRead: () => async () => ({ status: "unavailable" as const }),
    createAccessContextReader: () => async () => ({ status: "unavailable" as const }),
    createInvestigationsReadService: () => ({
      readList: async () => ({ status: "unavailable" as const }),
      readCase: async () => ({ status: "unavailable" as const }),
      readWorkspace: async () => ({ status: "unavailable" as const }),
    }),
    createExecutionsReadService: () => ({
      readList: async () => ({ status: "unavailable" as const }),
      readExecution: async () => ({ status: "unavailable" as const }),
      readVerification: async () => ({ status: "unavailable" as const }),
    }),
    createExecutionHistoryReadService: () => ({
      readHistory: async () => ({ status: "unavailable" as const }),
      readHistoryExecution: async () => ({ status: "unavailable" as const }),
    }),
    fenceInvestigationsReadService: (service: unknown) => service,
  };
});

vi.mock("./console/ConsoleApp", () => ({
  ConsoleApp: (props: ConsoleAppProps) => {
    state.consoleProps = props;
    return mockConsoleApp(props);
  },
}));

// The real (unmocked) modules under test: App's wrapper derivation plus the
// fail-closed factory in console/workspace-conversation.ts.
import App from "./App.tsx";

const activeSnapshot = { phase: "active", reviewer: null, generation: "g-1", adapter: {}, reverifyNote: null };
const fencedSnapshot = { phase: "fenced", causes: new Set(["auth"]), message: "Sign-out was started in another session." };

const chatUser = (overrides: Partial<{ principalKey: string; authSession?: string }> = {}) => ({
  name: "Op B",
  email: "op-b@example.com",
  initials: "OB",
  principalKey: "iss\u0000sub-op-b",
  authSession: "sid-1",
  ...overrides,
});

async function renderMountedApp(): Promise<ConsoleAppProps> {
  state.snapshot = activeSnapshot;
  state.consoleProps = undefined;
  render(<App />);
  // session flips chatMounted after the active snapshot (the same effect
  // tick the production App uses).
  await act(async () => {
    state.notify();
  });
  expect(state.consoleProps).toBeDefined();
  return state.consoleProps!;
}

async function renderPreMountApp(): Promise<ConsoleAppProps> {
  state.snapshot = { phase: "verifying" };
  state.consoleProps = undefined;
  render(<App />);
  expect(state.consoleProps).toBeDefined();
  return state.consoleProps!;
}

describe("App workspaceConversation wiring (#238 residual, rev 3 — chat-owner derivation)", () => {
  beforeEach(() => {
    state.snapshot = { phase: "verifying" };
    state.chatUser = null;
  });

  afterEach(() => {
    cleanup();
    vi.resetModules();
  });

  it("IT-CONSOLE-238-090: supplies a qualified binding from the live chat owner's verified session", async () => {
    state.chatUser = chatUser();
    const props = await renderMountedApp();
    expect(props.workspaceConversation).toBeDefined();
    const binding = props.workspaceConversation!.resolveBinding("rr-1") as {
      rrId: string;
      scope: { source: string; principal: string; session: string; driver: string };
    } | undefined;
    expect(binding).toBeDefined();
    expect(binding!.rrId).toBe("rr-1");
    expect(binding!.scope.principal).toBe("iss\u0000sub-op-b");
    // The binding session IS the live chat owner's session (CodeRabbit
    // r4891151749): never an approvals-reverified session the presented
    // conversation does not belong to.
    expect(binding!.scope.session).toBe("sid-1");
    expect(binding!.scope.source).toBe(window.location.origin);
  });

  it("IT-CONSOLE-238-091: a session-less chat identity yields no binding (honest note, never fabricated)", async () => {
    // The VITE_MOCK_A2A mock user, local dev and the live-e2e fixed identity
    // carry no server session id — G1 forbids fabricating one.
    state.chatUser = chatUser({ principalKey: "mock:dev-user", authSession: undefined });
    const props = await renderMountedApp();
    expect(props.workspaceConversation).toBeUndefined();
  });

  it("IT-CONSOLE-238-092: before the chat mounts (no AuthContext at all) there is no binding", async () => {
    // App renders the console standalone before App-level verification;
    // the wrapper must tolerate the absent provider (raw useContext, not
    // useAuth) and fail closed.
    state.chatUser = chatUser();
    const props = await renderPreMountApp();
    expect(props.workspaceConversation).toBeUndefined();
  });

  it("IT-CONSOLE-238-093: chat invalidation (no verified user) withdraws the binding on the mounted console", async () => {
    state.chatUser = chatUser();
    const props = await renderMountedApp();
    expect(props.workspaceConversation).toBeDefined();
    // Sign-out / session replacement: KubernautChat clears its user; the
    // context value re-renders the wrapper and the binding withdraws.
    // (Mock artifact: the pass-through KubernautChat rebuilds its provider
    // value only when App re-renders — production re-renders the provider
    // through the chat's own setUser(null) — so the test nudges the store
    // snapshot identity to force the re-render.)
    state.chatUser = null;
    state.snapshot = { ...activeSnapshot };
    await act(async () => {
      state.notify();
    });
    expect(state.consoleProps!.workspaceConversation).toBeUndefined();
  });

  it("IT-CONSOLE-238-094: a live-owner session rotation re-derives the binding from the NEW chat session", async () => {
    state.chatUser = chatUser();
    const props = await renderMountedApp();
    const before = props.workspaceConversation!.resolveBinding("rr-1") as { scope: { session: string } };
    expect(before.scope.session).toBe("sid-1");
    // The chat revalidates onto a rotated server session: the binding's
    // scope follows the live owner, and only the chat's own remount makes
    // the new conversation — the /chat slot and the workspace region stay
    // in agreement (the CodeRabbit divergence class cannot arise).
    // (Same mock artifact as IT-093: snapshot identity nudge forces the
    // provider value rebuild the production chat renders by itself.)
    state.chatUser = chatUser({ authSession: "sid-2" });
    state.snapshot = { ...activeSnapshot, generation: "g-2" };
    await act(async () => {
      state.notify();
    });
    expect(state.consoleProps!.workspaceConversation).toBeDefined();
    const rotated = state.consoleProps!.workspaceConversation!.resolveBinding("rr-1") as { scope: { session: string } };
    expect(rotated.scope.session).toBe("sid-2");
  });

  it("IT-CONSOLE-238-095: approvals fencing does not duplicate ConsoleApp's layer-2 gate (binding stays supplied)", async () => {
    // Architectural pin (rev 3): like every other host-injected live read,
    // the binding is supplied unconditionally by the host and withdrawn by
    // CONSOLEAPP's authVerified gate (#249 layer 2) — pinned in
    // console-app.workspace-conversation-fence.test.tsx. The host must not
    // grow a second, divergent approvals gate.
    state.chatUser = chatUser();
    await renderMountedApp();
    expect(state.consoleProps!.workspaceConversation).toBeDefined();
    state.snapshot = fencedSnapshot;
    await act(async () => {
      state.notify();
    });
    // Still SUPPLIED by the host; ConsoleApp owns the withdrawal.
    expect(state.consoleProps!.workspaceConversation).toBeDefined();
  });
});
