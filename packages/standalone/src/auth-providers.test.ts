import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

async function loadProxyAuthProvider(useMock: boolean) {
  vi.resetModules();
  vi.stubEnv("VITE_MOCK_A2A", useMock ? "true" : "false");
  return import("./ProxyAuthProvider");
}

async function loadLiveE2EAuthProvider(token: string) {
  vi.resetModules();
  vi.stubEnv("VITE_LIVE_E2E_TOKEN", token);
  return import("./LiveE2EAuthProvider");
}

describe("ProxyAuthProvider", () => {
  beforeEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    vi.resetModules();
  });

  // The dynamic import below pulls the built @kubernaut/ui-core dist under v8
  // coverage; on cold CI runners that alone can exceed the 5s default and
  // fail the test without any logic change (#227). 20s keeps the budget
  // honest while removing the runner-speed dependency.
  it("UT-CONSOLE-AUTH-092-003: returns an empty token for proxy-authenticated requests", { timeout: 20_000 }, async () => {
    const { ProxyAuthProvider } = await loadProxyAuthProvider(false);

    await expect(new ProxyAuthProvider().getToken()).resolves.toBe("");
  });

  it("UT-CONSOLE-AUTH-092-005: returns the development identity in mock mode without fetching", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const { ProxyAuthProvider } = await loadProxyAuthProvider(true);

    await expect(new ProxyAuthProvider().getUser()).resolves.toEqual({
      name: "Dev User",
      email: "dev@localhost",
      initials: "DU",
      principalKey: "mock:dev-user",
    });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it.each([{}, { iss: "issuer", sub: "subject", sid: " " }, { iss: "issuer", sub: 1, sid: "session" }])(
    "UT-CONSOLE-168-023: refuses missing or malformed verified claims (%s)",
    async (claims) => {
      const redirect = vi.fn();
      vi.stubGlobal("window", { location: { set href(value: string) { redirect(value); } } });
      vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(JSON.stringify({ user: "display", additionalClaims: claims }))));
      const { ProxyAuthProvider } = await loadProxyAuthProvider(false);
      await expect(new ProxyAuthProvider().getUser()).rejects.toThrow();
      expect(redirect).not.toHaveBeenCalled();
    },
  );

  it("UT-CONSOLE-168-024 (amended for #167 D11): same-principal session rotation resolves with the new authSession; changed identity still refuses", async () => {
    const redirect = vi.fn();
    vi.stubGlobal("window", { location: { set href(value: string) { redirect(value); } } });
    const response = (sid: string, sub = "subject") => new Response(JSON.stringify({ user: "same", additionalClaims: { iss: "issuer", sub, sid } }));
    vi.stubGlobal("fetch", vi.fn()
      .mockResolvedValueOnce(response("one"))
      .mockResolvedValueOnce(response("two"))
      .mockResolvedValueOnce(response("three", "other-subject")));
    const { ProxyAuthProvider } = await loadProxyAuthProvider(false);
    const provider = new ProxyAuthProvider();
    await expect(provider.getUser()).resolves.toMatchObject({ name: "same", authSession: "one" });
    // #167: sid rotation with unchanged iss+sub is a session replacement,
    // not an authentication failure.
    await expect(provider.getUser()).resolves.toMatchObject({ name: "same", authSession: "two" });
    // Changed subject is still a verified identity change: fail closed.
    await expect(provider.getUser()).rejects.toThrow();
    expect(redirect).not.toHaveBeenCalled();
  });

  it("UT-CONSOLE-168-037: accepts a changed same-user session only on a fresh provider instance", async () => {
    const response = (sid: string) => new Response(JSON.stringify({
      user: "same",
      additionalClaims: { iss: "issuer", sub: "subject", sid },
    }));
    vi.stubGlobal("fetch", vi.fn()
      .mockResolvedValueOnce(response("old-session"))
      .mockResolvedValueOnce(response("new-session")));
    const { ProxyAuthProvider } = await loadProxyAuthProvider(false);

    await expect(new ProxyAuthProvider().getUser()).resolves.toMatchObject({ name: "same" });
    await expect(new ProxyAuthProvider().getUser()).resolves.toMatchObject({ name: "same" });
  });

  it("UT-CONSOLE-168-038: superseded userinfo verification cannot fail the successor request", async () => {
    let resolveFirst!: (response: Response) => void;
    let resolveSecond!: (response: Response) => void;
    vi.stubGlobal("fetch", vi.fn()
      .mockImplementationOnce(() => new Promise<Response>((resolve) => { resolveFirst = resolve; }))
      .mockImplementationOnce(() => new Promise<Response>((resolve) => { resolveSecond = resolve; })));
    const { ProxyAuthProvider } = await loadProxyAuthProvider(false);
    const provider = new ProxyAuthProvider();
    const first = provider.getUser();
    const second = provider.getUser();

    resolveSecond(new Response(JSON.stringify({ user: "new", additionalClaims: { iss: "issuer", sub: "subject", sid: "new" } })));
    await expect(second).resolves.toMatchObject({ name: "new" });
    resolveFirst(new Response(JSON.stringify({ user: "old", additionalClaims: { iss: "issuer", sub: "subject", sid: "old" } })));
    await expect(first).rejects.toThrow("Authentication verification superseded");
  });

  it("UT-CONSOLE-168-039: a superseded request whose fetch rejects reports supersession, not unavailability", async () => {
    let rejectFirst!: (reason: unknown) => void;
    let resolveSecond!: (response: Response) => void;
    vi.stubGlobal("fetch", vi.fn()
      .mockImplementationOnce(() => new Promise<Response>((_, reject) => { rejectFirst = reject; }))
      .mockImplementationOnce(() => new Promise<Response>((resolve) => { resolveSecond = resolve; })));
    const { ProxyAuthProvider } = await loadProxyAuthProvider(false);
    const provider = new ProxyAuthProvider();
    const first = provider.getUser();
    const second = provider.getUser();

    resolveSecond(new Response(JSON.stringify({ user: "new", additionalClaims: { iss: "issuer", sub: "subject", sid: "new" } })));
    await expect(second).resolves.toMatchObject({ name: "new" });
    rejectFirst(new Error("network died"));
    await expect(first).rejects.toThrow("Authentication verification superseded");
  });

  it("UT-CONSOLE-168-040: a superseded request whose userinfo body is unparseable reports supersession, not a required re-auth", async () => {
    let resolveFirst!: (response: Response) => void;
    let resolveSecond!: (response: Response) => void;
    vi.stubGlobal("fetch", vi.fn()
      .mockImplementationOnce(() => new Promise<Response>((resolve) => { resolveFirst = resolve; }))
      .mockImplementationOnce(() => new Promise<Response>((resolve) => { resolveSecond = resolve; })));
    const { ProxyAuthProvider } = await loadProxyAuthProvider(false);
    const provider = new ProxyAuthProvider();
    const first = provider.getUser();
    const second = provider.getUser();

    resolveSecond(new Response(JSON.stringify({ user: "new", additionalClaims: { iss: "issuer", sub: "subject", sid: "new" } })));
    await expect(second).resolves.toMatchObject({ name: "new" });
    resolveFirst(new Response("not json at all", { headers: { "Content-Type": "application/json" } }));
    await expect(first).rejects.toThrow("Authentication verification superseded");
  });

  it.each([
    [
      "preferredUsername with a full name",
      { preferredUsername: "Jane Doe", email: "jane@example.com" },
      { name: "Jane Doe", email: "jane@example.com", initials: "JD", principalKey: "issuer\u0000subject", authSession: "session" },
    ],
    [
      "user with a single name",
      { user: "alice", email: "" },
      { name: "alice", email: "", initials: "AL", principalKey: "issuer\u0000subject", authSession: "session" },
    ],
    [
      "name with a full name",
      { name: "Alice Smith", email: "" },
      { name: "Alice Smith", email: "", initials: "AS", principalKey: "issuer\u0000subject", authSession: "session" },
    ],
    [
      "email-only identity",
      { email: "bob@example.com" },
      { name: "", email: "bob@example.com", initials: "BO", principalKey: "issuer\u0000subject", authSession: "session" },
    ],
    [
      "same name and email",
      { name: "same@example.com", email: "same@example.com" },
      { name: "same@example.com", email: "same@example.com", initials: "SA", principalKey: "issuer\u0000subject", authSession: "session" },
    ],
    [
      "empty identity",
      {},
      { name: "", email: "", initials: "??", principalKey: "issuer\u0000subject", authSession: "session" },
    ],
  ])(
    "UT-CONSOLE-AUTH-092-004: maps %s from /oauth2/userinfo",
    async (_description, responseBody, expectedUser) => {
      const fetchMock = vi.fn().mockResolvedValue(
        new Response(JSON.stringify({ ...responseBody, additionalClaims: { iss: "issuer", sub: "subject", sid: "session" } }), { status: 200 }),
      );
      vi.stubGlobal("fetch", fetchMock);
      const { ProxyAuthProvider } = await loadProxyAuthProvider(false);

      await expect(new ProxyAuthProvider().getUser()).resolves.toEqual(expectedUser);
      expect(fetchMock).toHaveBeenCalledWith("/oauth2/userinfo", expect.objectContaining({ signal: expect.any(AbortSignal) }));
    },
  );

  it.each([401, 403])(
    "UT-CONSOLE-AUTH-092-006: redirects to login for HTTP %s",
    async (status) => {
      const redirect = vi.fn();
      vi.stubGlobal("window", {
        location: {
          get href() {
            return "";
          },
          set href(value: string) {
            redirect(value);
          },
        },
      });
      vi.stubGlobal(
        "fetch",
        vi.fn().mockResolvedValue(new Response(null, { status })),
      );
      const { ProxyAuthProvider } = await loadProxyAuthProvider(false);

      await expect(new ProxyAuthProvider().getUser()).rejects.toThrow(
        "Redirecting to login",
      );
      expect(redirect).not.toHaveBeenCalled();
    },
  );

  it("UT-CONSOLE-AUTH-092-007: reports non-authentication HTTP errors", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(new Response(null, { status: 500 })),
    );
    const { ProxyAuthProvider } = await loadProxyAuthProvider(false);

    await expect(new ProxyAuthProvider().getUser()).rejects.toThrow("HTTP 500");
  });
});

describe("LiveE2EAuthProvider", () => {
  beforeEach(() => {
    vi.unstubAllEnvs();
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.resetModules();
  });

  it("UT-CONSOLE-AUTH-092-008: returns the configured live-E2E token", async () => {
    const { LiveE2EAuthProvider } = await loadLiveE2EAuthProvider("dex-token");

    await expect(new LiveE2EAuthProvider().getToken()).resolves.toBe("dex-token");
  });

  it("UT-CONSOLE-AUTH-092-009: rejects when the live-E2E token is missing", async () => {
    const { LiveE2EAuthProvider } = await loadLiveE2EAuthProvider("");

    await expect(new LiveE2EAuthProvider().getToken()).rejects.toThrow(
      "VITE_LIVE_E2E_TOKEN is not set",
    );
  });

  it("UT-CONSOLE-AUTH-092-010: returns the stable live-E2E identity", async () => {
    const { LiveE2EAuthProvider } = await loadLiveE2EAuthProvider("dex-token");

    await expect(new LiveE2EAuthProvider().getUser()).resolves.toEqual({
      name: "sre-user",
      email: "sre@kubernaut.ai",
      initials: "SR",
      principalKey: "live-e2e:sre-user",
    });
  });
});

describe("UT-CONSOLE-167: authSession and claims hardening", () => {
  it("rejects NUL bytes in verified claims (principalKey delimiter defense-in-depth)", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ user: "x", additionalClaims: { iss: "iss\u0000uer", sub: "subject", sid: "session" } }), { status: 200 }),
    ));
    const { ProxyAuthProvider } = await loadProxyAuthProvider(false);
    await expect(new ProxyAuthProvider().getUser()).rejects.toThrow();
  });

  it("returns the verified sid as the nonsecret authSession", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ user: "jane", additionalClaims: { iss: "issuer", sub: "subject", sid: "sess-42" } }), { status: 200 }),
    ));
    const { ProxyAuthProvider } = await loadProxyAuthProvider(false);
    await expect(new ProxyAuthProvider().getUser()).resolves.toMatchObject({ authSession: "sess-42", principalKey: "issuer\u0000subject" });
  });
});

// #243 CodeRabbit (availability): the userinfo verification itself must be
// bounded — a stalled /oauth2/userinfo must fail closed as an
// AuthenticationUnavailableError (retryable dependency failure), never hang
// the shared single-flight promise so every later getUser() joins a dead
// request with no retry path. Control objectives: fail-closed availability
// with a working retry; no perpetual Loading on the access screen.
describe("UT-CONSOLE-243-USERINFO-DEADLINE: ProxyAuthProvider bounds the userinfo verification", () => {
  beforeEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    vi.resetModules();
  });

  it("fails closed as unavailable when the response headers never arrive", async () => {
    // The fetch never settles: only the provider's own deadline can end it.
    vi.stubGlobal("fetch", vi.fn(() => new Promise<Response>(() => { /* stalled proxy */ })));
    const { ProxyAuthProvider } = await loadProxyAuthProvider(false);
    const provider = new ProxyAuthProvider({ userinfoTimeoutMs: 10 });

    await expect(provider.getUser()).rejects.toThrow("Timed out verifying authentication");
  });

  it("fails closed as unavailable when the response body never arrives", async () => {
    // Headers arrive, but the body read (res.json()) never settles: the
    // deadline must cover the body, not only the headers.
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: () => new Promise<unknown>(() => { /* stalled body */ }),
    } as unknown as Response));
    const { ProxyAuthProvider } = await loadProxyAuthProvider(false);
    const provider = new ProxyAuthProvider({ userinfoTimeoutMs: 10 });

    await expect(provider.getUser()).rejects.toThrow("Timed out verifying authentication");
  });

  it("resolves normally when the userinfo read completes inside the deadline", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ user: "jane", additionalClaims: { iss: "issuer", sub: "subject", sid: "session" } }), { status: 200 }),
    ));
    const { ProxyAuthProvider } = await loadProxyAuthProvider(false);
    const provider = new ProxyAuthProvider({ userinfoTimeoutMs: 5_000 });

    await expect(provider.getUser()).resolves.toMatchObject({ name: "jane", principalKey: "issuer\u0000subject" });
  });

  it("reports supersession, not unavailability, when a newer verification owns the outcome", async () => {
    // The first (stalled) flight's deadline fires only after a newer
    // verification took over: the timeout must classify as superseded so
    // it cannot fail the successor's session state.
    vi.stubGlobal("fetch", vi.fn()
      .mockImplementationOnce(() => new Promise<Response>(() => { /* stalled proxy */ }))
      .mockImplementation(() => Promise.resolve(
        new Response(JSON.stringify({ user: "jane", additionalClaims: { iss: "issuer", sub: "subject", sid: "session" } }), { status: 200 }),
      )));
    const { ProxyAuthProvider } = await loadProxyAuthProvider(false);
    const provider = new ProxyAuthProvider({ userinfoTimeoutMs: 10 });

    const stalled = provider.getUser();
    await expect(provider.getUser()).resolves.toMatchObject({ name: "jane" });
    await expect(stalled).rejects.toThrow("Authentication verification superseded");
  });
});

// #243 CodeRabbit (availability): the retry path must actually start a new
// request. The single-flight wrapper keeps its inflight promise until it
// settles; a deadline rejection settles it, so the next getUser() begins a
// fresh provider call instead of re-joining the stalled flight.
describe("UT-CONSOLE-243-RETRY-FLIGHT: a timed-out userinfo flight lets retry start a new request", () => {
  beforeEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    vi.resetModules();
  });

  it("clears the shared inflight promise on a timed-out settlement so the next getUser() refetches", async () => {
    const { ProxyAuthProvider } = await loadProxyAuthProvider(false);
    const { createSingleFlightAuthProvider } = await import("@kubernaut/ui-core");
    // First flight stalls forever; the retry's fetch resolves. If the
    // wrapper re-joined the settled stalled flight, the retry would reject
    // immediately instead of issuing (and resolving) a new request.
    vi.stubGlobal("fetch", vi.fn()
      .mockImplementationOnce(() => new Promise<Response>(() => { /* stalled proxy */ }))
      .mockImplementation(() => Promise.resolve(
        new Response(JSON.stringify({ user: "jane", additionalClaims: { iss: "issuer", sub: "subject", sid: "session" } }), { status: 200 }),
      )));
    const provider = new ProxyAuthProvider({ userinfoTimeoutMs: 10 });
    const wrapper = createSingleFlightAuthProvider(provider);

    await expect(wrapper.getUser()).rejects.toThrow("Timed out verifying authentication");
    await expect(wrapper.getUser()).resolves.toMatchObject({ name: "jane" });
    expect(vi.mocked(fetch)).toHaveBeenCalledTimes(2);
  });
});
