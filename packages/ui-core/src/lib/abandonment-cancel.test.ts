/**
 * Abandonment cancellation sender tests (#340, kubernaut#2370 / PR #2785).
 *
 * Control objectives: FedRAMP AC-12 (session termination), AC-6 (only the
 * active identity's boundary carries the request), AU-2/AU-3 (the
 * cancellation audit event is produced server-side by the #2370 route — the
 * client's job is a correct, single, well-shaped request); OWASP ASVS V3
 * (V3.3.2 termination on browser close).
 */
import { describe, it, expect, vi } from "vitest";
import { abandonmentCancelPath, createAbandonmentCancelSender } from "./abandonment-cancel";

function mockFetch() {
  return vi.fn().mockResolvedValue(new Response("{}", { status: 200 }));
}

// The sender never touches storage — localStorage is not its surface.

describe("abandonment-cancel sender (#340 / kubernaut#2370)", () => {
  it("UT-CONSOLE-340-001 [AC-12, ASVS V3.3.2]: dispatches a body-less keepalive POST on the console route with same-origin credentials and no MCP session header", () => {
    const fetchImpl = mockFetch();
    const sender = createAbandonmentCancelSender({ fetchImpl });

    expect(sender.send("rr-redis-oom-42")).toBe(true);

    expect(fetchImpl).toHaveBeenCalledTimes(1);
    const [url, init] = fetchImpl.mock.calls[0] as [string, RequestInit];
    expect(url).toBe(abandonmentCancelPath("rr-redis-oom-42"));
    expect(url).toBe("/api/v1/console/investigations/rr-redis-oom-42/cancel");
    expect(init.method).toBe("POST");
    expect(init.keepalive).toBe(true);
    expect(init.credentials).toBe("same-origin");
    expect(init.body).toBeUndefined();
    const headers = init.headers as Record<string, string>;
    expect(headers["Mcp-Session-Id"]).toBeUndefined();
    expect(headers.Authorization).toBeUndefined();
  });

  it("UT-CONSOLE-340-002 [AC-12]: is idempotent client-side — a repeat send for the same rr_id dispatches nothing, a different rr_id dispatches again", () => {
    const fetchImpl = mockFetch();
    const sender = createAbandonmentCancelSender({ fetchImpl });

    expect(sender.send("rr-1")).toBe(true);
    expect(sender.send("rr-1")).toBe(false);
    expect(fetchImpl).toHaveBeenCalledTimes(1);

    expect(sender.send("rr-2")).toBe(true);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expect(fetchImpl.mock.calls[1][0]).toBe(abandonmentCancelPath("rr-2"));
  });

  it("UT-CONSOLE-340-003 [AC-12]: a synchronously-throwing fetch is a failed dispatch, not a sent one — the unload retry can still fire", () => {
    const fetchImpl = vi.fn(() => { throw new Error("unload context torn down"); });
    const sender = createAbandonmentCancelSender({ fetchImpl });

    expect(sender.send("rr-1")).toBe(false);
    expect(fetchImpl).toHaveBeenCalledTimes(1);

    // The retry (e.g. beforeunload -> pagehide double-fire) dispatches again.
    const recovered = mockFetch();
    const sender2 = createAbandonmentCancelSender({ fetchImpl: recovered });
    expect(sender2.send("rr-1")).toBe(true);
    expect(recovered).toHaveBeenCalledTimes(1);
  });

  it("UT-CONSOLE-340-004 [AC-6]: emits the Bearer header only for a prewarmed non-empty token; ProxyAuthProvider's empty token takes the cookie path", async () => {
    const fetchImpl = mockFetch();
    const cookiePathSender = createAbandonmentCancelSender({ fetchImpl, getToken: async () => "" });
    await cookiePathSender.refreshToken();
    cookiePathSender.send("rr-cookie");
    let init = fetchImpl.mock.calls[0][1] as RequestInit;
    expect((init.headers as Record<string, string>).Authorization).toBeUndefined();

    const bearerSender = createAbandonmentCancelSender({ fetchImpl, getToken: () => "token-123" });
    await bearerSender.refreshToken();
    bearerSender.send("rr-bearer");
    init = fetchImpl.mock.calls[1][1] as RequestInit;
    expect((init.headers as Record<string, string>).Authorization).toBe("Bearer token-123");
  });

  it("UT-CONSOLE-340-004b [AC-6]: a failed or contract-violating token refresh drops the previously prewarmed token — send() takes the cookie path", async () => {
    const fetchImpl = mockFetch();

    // Prewarm succeeds, then the next refresh throws: the stale token must
    // not ride the unload dispatch.
    let shouldFail = false;
    const failingProvider = {
      getToken: () => (shouldFail ? Promise.reject(new Error("idp down")) : Promise.resolve("token-1")),
    };
    const sender = createAbandonmentCancelSender({ fetchImpl, getToken: failingProvider.getToken });
    await sender.refreshToken();
    sender.send("rr-1");
    let init = fetchImpl.mock.calls[0][1] as RequestInit;
    expect((init.headers as Record<string, string>).Authorization).toBe("Bearer token-1");

    shouldFail = true;
    await sender.refreshToken();
    sender.send("rr-2");
    init = fetchImpl.mock.calls[1][1] as RequestInit;
    expect((init.headers as Record<string, string>).Authorization).toBeUndefined();

    // A non-string return is a host contract violation: cookie path too.
    const nonStringSender = createAbandonmentCancelSender({ fetchImpl, getToken: async () => 42 as unknown as string });
    await nonStringSender.refreshToken();
    nonStringSender.send("rr-3");
    init = fetchImpl.mock.calls[2][1] as RequestInit;
    expect((init.headers as Record<string, string>).Authorization).toBeUndefined();
  });

  it("UT-CONSOLE-340-005 [AC-12]: token acquisition failure and fetch rejection are swallowed — unload delivery is best-effort and never blocks teardown", async () => {
    const fetchImpl = vi.fn().mockRejectedValue(new Error("page is unloading"));
    const sender = createAbandonmentCancelSender({ fetchImpl, getToken: async () => { throw new Error("idp down"); } });

    await expect(sender.refreshToken()).resolves.toBeUndefined();
    expect(sender.send("rr-x")).toBe(true);
    // The rejection handler is attached fire-and-forget; give the microtask
    // queue a turn so an unhandled rejection would surface in this test.
    await Promise.resolve();
    await Promise.resolve();
  });

  it("UT-CONSOLE-340-006: a baseUrl prefix composes the route URL", () => {
    const fetchImpl = mockFetch();
    const sender = createAbandonmentCancelSender({ fetchImpl, baseUrl: "/proxy" });
    sender.send("rr-9");
    expect(fetchImpl.mock.calls[0][0]).toBe("/proxy/api/v1/console/investigations/rr-9/cancel");
  });

  it("UT-CONSOLE-340-007: an empty rr_id never dispatches", () => {
    const fetchImpl = mockFetch();
    const sender = createAbandonmentCancelSender({ fetchImpl });
    expect(sender.send("")).toBe(false);
    expect(fetchImpl).not.toHaveBeenCalled();
  });
  it("overlapping refreshes never let an OLDER getToken resolution pin a stale token — the last-STARTED refresh owns the write (OCR review)", async () => {
    let resolveFirst: (v: string) => void = () => {};
    const fetchImpl = mockFetch();
    const deferred = new Promise<string>((r) => { resolveFirst = r; });
    let calls = 0;
    const sender = createAbandonmentCancelSender({
      fetchImpl,
      getToken: () => {
        calls += 1;
        // First call resolves LATE with a stale token; second resolves fast.
        return calls === 1 ? deferred : Promise.resolve("fresh-token");
      },
    });
    const first = sender.refreshToken();
    const second = sender.refreshToken();
    resolveFirst("stale-token");
    await Promise.all([first, second]);
    // Observable behavior: send() attaches the FRESH credential — the older
    // (late-resolving) refresh must not have overwritten the newer one.
    sender.send("rr-1");
    const [url, init] = fetchImpl.mock.calls[0] as [string, RequestInit];
    expect(url).toBe(abandonmentCancelPath("rr-1"));
    expect((init.headers as Record<string, string>).Authorization).toBe("Bearer fresh-token");
  });

  it("an OLDER refresh REJECTING late cannot clear a newer refresh's token — the catch side of the re-entrancy latch (OCR review)", async () => {
    const fetchImpl = mockFetch();
    let rejectFirst: (e: Error) => void = () => {};
    const deferred = new Promise<string>((_, rej) => { rejectFirst = rej; });
    let calls = 0;
    const sender = createAbandonmentCancelSender({
      fetchImpl,
      getToken: () => {
        calls += 1;
        return calls === 1 ? deferred : Promise.resolve("fresh-token-2");
      },
    });
    const first = sender.refreshToken();
    const second = sender.refreshToken();
    await second;
    rejectFirst(new Error("idp down (late)"));
    await first;
    // The older rejection must not drop the newer refresh's token to the
    // cookie path — the request still carries the fresh credential.
    sender.send("rr-late-reject");
    const [, init] = fetchImpl.mock.calls[0] as [string, RequestInit];
    expect((init.headers as Record<string, string>).Authorization).toBe("Bearer fresh-token-2");
  });

});
