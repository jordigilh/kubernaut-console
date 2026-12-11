import { act, cleanup, render } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// #238 (residual, §#238): App-level wiring of the qualified per-case
// conversation binding into ConsoleApp's `workspaceConversation` seam.
// Business behavior under test (control objectives: FedRAMP AC-6/AC-12,
// SOC 2 CC6.1/CC6.3, OWASP ASVS V4/V14): the binding is supplied ONLY from
// the App-level verified identity/session state — an active approvals
// session whose verified user carries a real server session — and is
// withdrawn fail-closed for unverified/fenced phases and session-less
// identities (the mock-user/local-dev/live-e2e lanes keep the honest
// not-live note; the production lane's assertions stay truthful).

type ConsoleAppProps = { workspaceConversation?: { resolveBinding: (rrId: string) => unknown } };

const state: {
  snapshot: unknown;
  sessionUser: { displayName: string | null; principalKey: string; authSession: string | null } | null;
  consoleProps: ConsoleAppProps | undefined;
  notify: () => void;
} = {
  snapshot: undefined,
  sessionUser: null,
  consoleProps: undefined,
  notify: () => {},
};

const { MockApprovalsSessionManager, mockConsoleApp, notifyListeners } = vi.hoisted(() => {
  // The hoisted mock manager replays the controlled snapshot/session-user
  // state with a REAL subscription (so transitions on a mounted App
  // re-render through useSyncExternalStore exactly as the real manager's
  // listeners do); the real derivation logic under test is App's useMemo
  // body and the real qualifiedWorkspaceConversationHost.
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
    getSessionUser() {
      return state.sessionUser;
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

vi.mock("@kubernaut/ui-core", () => ({
  KubernautChat: ({ children }: { children?: ReactNode }) => <>{children}</>,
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
  fenceInvestigationsReadService: (service: unknown) => service,
}));

vi.mock("./console/ConsoleApp", () => ({
  ConsoleApp: (props: ConsoleAppProps) => {
    state.consoleProps = props;
    return mockConsoleApp(props);
  },
}));

// The real (unmocked) modules under test: App's derivation plus the
// fail-closed factory in console/workspace-conversation.ts.
import App from "./App.tsx";

const activeSnapshot = { phase: "active", reviewer: null, generation: "g-1", adapter: {}, reverifyNote: null };
const fencedSnapshot = { phase: "fenced", causes: new Set(["auth"]), message: "Sign-out was started in another session." };

function sessionUser(overrides: Partial<{ principalKey: string; authSession: string | null }> = {}) {
  return { displayName: "Op B", principalKey: "iss\u0000sub-op-b", authSession: "sid-1", ...overrides };
}

async function renderApp(): Promise<ConsoleAppProps> {
  state.consoleProps = undefined;
  render(<App />);
  expect(state.consoleProps).toBeDefined();
  return state.consoleProps!;
}

describe("App workspaceConversation wiring (#238 residual)", () => {
  beforeEach(() => {
    state.snapshot = { phase: "verifying" };
    state.sessionUser = null;
  });

  afterEach(() => {
    cleanup();
    vi.resetModules();
  });

  it("IT-CONSOLE-238-080: supplies a qualified binding from the active verified session", async () => {
    state.snapshot = activeSnapshot;
    state.sessionUser = sessionUser();
    const props = await renderApp();
    expect(props.workspaceConversation).toBeDefined();
    const binding = props.workspaceConversation!.resolveBinding("rr-1") as
      | { rrId: string; scope: { source: string; principal: string; session: string; driver: string } }
      | undefined;
    expect(binding).toBeDefined();
    expect(binding!.rrId).toBe("rr-1");
    expect(binding!.scope.principal).toBe("iss\u0000sub-op-b");
    expect(binding!.scope.session).toBe("sid-1");
    expect(binding!.scope.source).toBe(window.location.origin);
  });

  it("IT-CONSOLE-238-081: a session-less verified identity yields no binding (honest note, never fabricated)", async () => {
    // The VITE_MOCK_A2A mock user, local dev and the live-e2e fixed identity
    // carry no server session id — G1 forbids fabricating one.
    state.snapshot = activeSnapshot;
    state.sessionUser = sessionUser({ principalKey: "mock:dev-user", authSession: null });
    const props = await renderApp();
    expect(props.workspaceConversation).toBeUndefined();
  });

  it("IT-CONSOLE-238-082: unverified and fenced phases withdraw the binding (sign-out fencing, AC-12)", async () => {
    state.snapshot = { phase: "verifying" };
    state.sessionUser = sessionUser();
    expect((await renderApp()).workspaceConversation).toBeUndefined();
    state.snapshot = { phase: "retryable", message: "unavailable" };
    expect((await renderApp()).workspaceConversation).toBeUndefined();
    state.snapshot = fencedSnapshot;
    // Even with the last verified user retained behind the fence, the
    // phase gate withdraws the binding — defense-in-depth under ConsoleApp's
    // own authVerified withdrawal.
    expect((await renderApp()).workspaceConversation).toBeUndefined();
  });

  it("IT-CONSOLE-238-083: an active session without a session user yields no binding", async () => {
    // Defensive: the phase gate is necessary but not sufficient — the
    // binding derives from the session user, never from the phase alone.
    state.snapshot = activeSnapshot;
    state.sessionUser = null;
    const props = await renderApp();
    expect(props.workspaceConversation).toBeUndefined();
  });

  it("IT-CONSOLE-238-084: transitions on the MOUNTED App withdraw and re-derive the binding (AC-12 fencing + rotation)", async () => {
    // The security-relevant memo behavior: a phase or session transition
    // must withdraw or re-derive the binding on the SAME mount — a fenced
    // session can never keep the active session's binding supplied, and a
    // rotated session id must replace the binding's scope (the memo's
    // [snapshot, session] deps are what make the commit message's
    // defense-in-depth claim true).
    state.snapshot = activeSnapshot;
    state.sessionUser = sessionUser();
    const { unmount } = render(<App />);
    expect(state.consoleProps!.workspaceConversation).toBeDefined();
    const before = state.consoleProps!.workspaceConversation!.resolveBinding("rr-1") as {
      scope: { session: string };
    };
    expect(before.scope.session).toBe("sid-1");

    // Fence (e.g. sign-out started): the store notification re-renders the
    // mounted App and the binding is withdrawn with the snapshot.
    state.snapshot = fencedSnapshot;
    act(() => {
      state.notify();
    });
    expect(state.consoleProps!.workspaceConversation).toBeUndefined();

    // Re-verification with a ROTATED server session: the re-derived binding
    // carries the new session id, never the superseded one.
    state.snapshot = { ...activeSnapshot, generation: "g-2" };
    state.sessionUser = sessionUser({ authSession: "sid-2" });
    act(() => {
      state.notify();
    });
    expect(state.consoleProps!.workspaceConversation).toBeDefined();
    const rotated = state.consoleProps!.workspaceConversation!.resolveBinding("rr-1") as {
      scope: { session: string };
    };
    expect(rotated.scope.session).toBe("sid-2");
    unmount();
  });
});
