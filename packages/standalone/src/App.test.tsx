import { cleanup, render, screen } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

type KubernautChatProps = {
  authProvider: object;
};

const { mockKubernautChat, MockApprovalsSessionManager, wiringOptions } = vi.hoisted(() => {
  // Stable reference: useSyncExternalStore re-renders on every getSnapshot
  // identity change, so the snapshot must be a constant.
  const snapshot = {
    phase: "active",
    reviewer: { displayName: "Dev User", principal: "mock:dev-user", role: "reviewer" },
    generation: "test-generation",
    adapter: {
      source: "live",
      list: () => Promise.resolve({ status: "empty", observedAt: "2026-12-02T00:00:00Z" }),
      read: () => Promise.resolve({ status: "unavailable", message: "not read in this test" }),
      retryEvidence: () => Promise.resolve({ status: "unavailable", message: "not read in this test" }),
      decide: () => Promise.resolve({ status: "unknown", message: "not decided in this test" }),
    },
    reverifyNote: null,
  };
  class MockApprovalsSessionManager {
    start(): void {}
    dispose(): void {}
    retry(): void {}
    retryFence(): void {}
    subscribe(): () => void {
      return () => {};
    }
    // #163: chat-gate tests need an immediately-active approvals session so
    // the chat mounts exactly as it did before session gating.
    getSnapshot() {
      return snapshot;
    }
  }
  return {
    mockKubernautChat: vi.fn((_props: KubernautChatProps) => null),
    MockApprovalsSessionManager,
    wiringOptions: { audit: undefined as unknown, clusters: undefined as unknown, workflows: undefined as unknown, resources: undefined as unknown, policyScope: undefined as unknown, policyContext: undefined as unknown, investigations: undefined as unknown, executions: undefined as unknown, executionHistory: undefined as unknown },
  };
});

vi.mock("@kubernaut/ui-core", async () => {
  // #238 rev 3: App derives the workspaceConversation binding from the
  // chat's AuthContext inside KubernautChat children; the mock supplies
  // the context object itself (default null — no provider in these
  // chat-gate tests, so the binding fails closed to none, exactly as
  // before the seam existed).
  const { createContext } = await import("react");
  return {
  AuthContext: createContext(null),
  KubernautChat: mockKubernautChat,
  // #403: the banner chip renders nothing without its contexts (the mock
  // supplies none), matching pre-verification behavior.
  GlobalIdentityChip: () => null,
  // #373 cutover: the route-bridge and host hooks ConsoleApp consumes.
  // Both fail closed to null here (no chat host in these chat-gate tests).
  useInvestigationRouteBridge: () => null,
  useInvestigationChatHost: () => null,
  ErrorBoundary: ({ children }: { children: ReactNode }) => children,
  ApprovalsSessionManager: MockApprovalsSessionManager,
  createSingleFlightAuthProvider: (provider: unknown) => provider,
  // #114: the App-level audit adapter is a pass-through no-op for these
  // chat-gate tests (no read happens without a query). #112/#113: same for
  // the clusters and workflows readers. All capture their construction
  // options so a test can pin the shared auth seam.
  createAuditLifecycleAdapter: (options: unknown) => {
    wiringOptions.audit = options;
    return { read: async () => ({ status: "unavailable" as const }) };
  },
  createClustersRead: (options: unknown) => {
    wiringOptions.clusters = options;
    return async () => ({ status: "unavailable" as const });
  },
  createWorkflowsRead: (options: unknown) => {
    wiringOptions.workflows = options;
    return { list: async () => ({ status: "unavailable" as const }), get: async () => ({ status: "unavailable" as const }) };
  },
  // #172/#173: same pass-through no-op treatment for the two kubernaut#2584
  // readers; both capture their construction options for the seam test.
  createManagedResourcesRead: (options: unknown) => {
    wiringOptions.resources = options;
    return async () => ({ status: "unavailable" as const });
  },
  createPolicyScopeRead: (options: unknown) => {
    wiringOptions.policyScope = options;
    return async () => ({ status: "unavailable" as const });
  },
  // #173 (kubernaut#2772): same pass-through no-op treatment for the
  // policy-context reader; it captures its construction options for the
  // seam test.
  createPolicyContextRead: (options: unknown) => {
    wiringOptions.policyContext = options;
    return async () => ({ status: "unavailable" as const });
  },
  // #173 settings.access: the access-context classifier distinguishes the
  // host auth errors; minimal stand-ins keep App's wiring honest.
  AuthenticationRequiredError: class AuthenticationRequiredError extends Error {},
  AuthenticationUnavailableError: class AuthenticationUnavailableError extends Error {},
  // #171: the investigations read service is a pass-through no-op mock for
  // these chat-gate tests (reads fail closed; no live data is expected
  // here); it captures its construction options like the other readers.
  createInvestigationsReadService: (options: unknown) => {
    wiringOptions.investigations = options;
    return {
      readList: async () => ({ status: "unavailable" as const }),
      readCase: async () => ({ status: "unavailable" as const }),
      readWorkspace: async () => ({ status: "unavailable" as const }),
    };
  },
  // #171: the auth-lifecycle fence is a pass-through for these chat-gate
  // tests (no notification fires without a host auth transition).
  fenceInvestigationsReadService: (service: unknown) => service,
  // #319: the executions read service is a pass-through no-op mock for
  // these chat-gate tests (reads fail closed; no live data is expected
  // here); it captures its construction options like the other readers.
  createExecutionsReadService: (options: unknown) => {
    wiringOptions.executions = options;
    return {
      readList: async () => ({ status: "unavailable" as const }),
      readExecution: async () => ({ status: "unavailable" as const }),
      readVerification: async () => ({ status: "unavailable" as const }),
    };
  },
  // #381: the execution-history read service is the same pass-through no-op
  // mock (reads fail closed; no live data is expected here).
  createExecutionHistoryReadService: (options: unknown) => {
    wiringOptions.executionHistory = options;
    return {
      readHistory: async () => ({ status: "unavailable" as const }),
      readHistoryExecution: async () => ({ status: "unavailable" as const }),
    };
  },
  // Console #169: minimal production-router mocks so these chat-gate tests
  // stay focused on App's auth/storage behavior.
  consoleScreenRenderers: {},
  // #358: ConsoleApp resolves route labels through screenHeadings; the
  // retired /chat short-circuit went with the route (ADR-014).
  screenHeadings: {},
  ConsoleShell: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  ConsoleRouteNotFound: () => null,
  NotLiveReadyScreen: () => null,
  // #238: the conversation-surface seam the ConsoleApp slot consumes;
  // pass-through stand-ins keep these chat-gate tests focused on App.
  useChatSurface: () => null,
  // #113: the Workflows catalog renderer must exist for ConsoleApp's import.
  WorkflowsPage: () => null,
  formatConsoleRoute: () => "/chat",
  plainClick: () => true,
  sectionForScreen: () => undefined,
  sectionScreens: {
    approvals: "approvals.inbox",
    investigations: "investigations.list",
    overview: "overview",
    workflows: "workflows.catalog",
    resources: "resources.list",
    clusters: "clusters.list",
    policies: "governance.policies",
    administration: "administration",
  },
  useConsoleRoute: () => ({
    route: { screenId: "chat" as const, params: {}, query: {} },
    location: { pathname: "/chat", search: "" },
    navigate: () => {},
  }),
  };
});

async function renderAppWithToken(token: string) {
  vi.resetModules();
  vi.stubEnv("VITE_LIVE_E2E_TOKEN", token);

  const { default: App } = await import("./App.tsx");
  render(<App />);

  const props = mockKubernautChat.mock.calls.at(-1)?.[0] as
    | KubernautChatProps
    | undefined;
  expect(props).toBeDefined();
  return props!.authProvider;
}

describe("App auth-provider selection", () => {
  beforeEach(() => {
    mockKubernautChat.mockClear();
    wiringOptions.audit = undefined;
    wiringOptions.clusters = undefined;
    wiringOptions.workflows = undefined;
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllEnvs();
    vi.resetModules();
  });

  it("UT-CONSOLE-AUTH-092-001: uses ProxyAuthProvider by default", async () => {
    const provider = await renderAppWithToken("");
    const [{ ProxyAuthProvider }, { LiveE2EAuthProvider }] = await Promise.all([
      import("./ProxyAuthProvider"),
      import("./LiveE2EAuthProvider"),
    ]);

    expect(provider).toBeInstanceOf(ProxyAuthProvider);
    expect(provider).not.toBeInstanceOf(LiveE2EAuthProvider);
  });

  it("IT-CONSOLE-168-003: residual legacy reload state never binds to the mounting chat (#294)", async () => {
    // #294 (ADR-011): the once-per-document startup clear retired with the
    // legacy path — the retired keys have no reader or writer, so the chat
    // simply mounts with a fresh page-memory conversation and the residual
    // data stays untouched (fail-closed isolation by absence).
    sessionStorage.setItem("kubernaut-console-messages", "private old messages");
    sessionStorage.setItem("kubernaut-console-context", "old-context");
    sessionStorage.setItem("kubernaut-pending-context", "old-draft");
    sessionStorage.setItem("kubernaut-console-phase", "decision");
    document.cookie = "unrelated_login_marker=preserved; path=/";
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    mockKubernautChat.mockImplementation(() => {
      expect(sessionStorage.getItem("kubernaut-console-messages")).toBe("private old messages");
      expect(sessionStorage.getItem("kubernaut-console-context")).toBe("old-context");
      expect(sessionStorage.getItem("kubernaut-pending-context")).toBe("old-draft");
      expect(sessionStorage.getItem("kubernaut-console-phase")).toBe("decision");
      return null;
    });
    await renderAppWithToken("");
    expect(document.cookie).toContain("unrelated_login_marker=preserved");
    expect(fetchSpy).not.toHaveBeenCalled();
    fetchSpy.mockRestore();
    mockKubernautChat.mockImplementation(() => null);
  });

  it("IT-CONSOLE-168-004: storage denial no longer blocks the console mount (#294)", async () => {
    // The legacy startup sweep made an unavailable sessionStorage a hard
    // mount blocker; with the sweep removed (#294), denied browser storage
    // cannot block the production path — the page-memory owner keeps
    // working (mirrors E2E-CONSOLE-170-002).
    sessionStorage.setItem("kubernaut-console-messages", "private previous session");
    const remove = vi.spyOn(Storage.prototype, "removeItem").mockImplementation(() => { throw new Error("storage unavailable"); });
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    try {
      await renderAppWithToken("");
      expect(screen.queryByRole("alert")).not.toBeInTheDocument();
      expect(mockKubernautChat).toHaveBeenCalled();
      expect(sessionStorage.getItem("kubernaut-console-messages")).toBe("private previous session");
      expect(fetchSpy).not.toHaveBeenCalled();
    } finally {
      remove.mockRestore();
      fetchSpy.mockRestore();
    }
  });

  it("UT-CONSOLE-AUTH-092-002: uses LiveE2EAuthProvider only when a token is set", async () => {
    const provider = await renderAppWithToken("live-e2e-token");
    const [{ LiveE2EAuthProvider }, { ProxyAuthProvider }] = await Promise.all([
      import("./LiveE2EAuthProvider"),
      import("./ProxyAuthProvider"),
    ]);

    expect(provider).toBeInstanceOf(LiveE2EAuthProvider);
    expect(provider).not.toBeInstanceOf(ProxyAuthProvider);
  });

  it("UT-CONSOLE-112-065: hands both live console reads the App auth seam (#112/#114)", async () => {
    await renderAppWithToken("live-e2e-token");
    // The audit lifecycle read (#114) and the fleet-registry read (#112) are
    // both constructed with the App's auth provider getToken; each arrow must
    // resolve to the live provider's token (no second auth boundary).
    expect(wiringOptions.audit).toBeDefined();
    expect(wiringOptions.clusters).toBeDefined();
    await expect((wiringOptions.audit as { getToken: () => Promise<string> }).getToken()).resolves.toBe("live-e2e-token");
    await expect((wiringOptions.clusters as { getToken: () => Promise<string> }).getToken()).resolves.toBe("live-e2e-token");
    // #173 (kubernaut#2772): the policy-context reader shares the same seam.
    expect(wiringOptions.policyContext).toBeDefined();
    await expect((wiringOptions.policyContext as { getToken: () => Promise<string> }).getToken()).resolves.toBe("live-e2e-token");
  });

  it("UT-CONSOLE-172-066: hands the #172/#173 live reads the same App auth seam", async () => {
    await renderAppWithToken("live-e2e-token");
    // The managed-resource (#172) and policy-scope (#173) readers are
    // constructed with the same auth provider getToken — one seam, no second
    // transport or browser token storage.
    expect(wiringOptions.resources).toBeDefined();
    expect(wiringOptions.policyScope).toBeDefined();
    await expect((wiringOptions.resources as { getToken: () => Promise<string> }).getToken()).resolves.toBe("live-e2e-token");
    await expect((wiringOptions.policyScope as { getToken: () => Promise<string> }).getToken()).resolves.toBe("live-e2e-token");
  });

  it("UT-CONSOLE-113-030: hands the workflow-catalog read the same App auth seam (#113)", async () => {
    await renderAppWithToken("live-e2e-token");
    // The workflow-catalog read (#113 / kubernaut#2752) is constructed with
    // the same auth provider getToken as the audit and clusters reads: one
    // auth boundary, no second token acquisition path.
    expect(wiringOptions.workflows).toBeDefined();
    await expect((wiringOptions.workflows as { getToken: () => Promise<string> }).getToken()).resolves.toBe("live-e2e-token");
  });
});
