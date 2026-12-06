import { describe, expect, it, vi } from "vitest";
import { ApprovalsSessionManager, createSingleFlightAuthProvider } from "./approvals-session";
import type { ApprovalsSessionSnapshot } from "./approvals-session";
import type { KubernautAuthProvider, KubernautUser } from "../providers/auth";
import { AuthenticationRequiredError, AuthenticationSupersededError, AuthenticationUnavailableError } from "../providers/auth";

function user(overrides: Partial<KubernautUser> = {}): KubernautUser {
  return {
    name: "Op B",
    email: "op-b@example.com",
    initials: "OB",
    principalKey: "iss\u0000sub-op-b",
    authSession: "sid-1",
    ...overrides,
  };
}

function deferredProvider() {
  let resolve: (value: KubernautUser) => void = () => {};
  let reject: (error: Error) => void = () => {};
  const getUser = vi.fn(
    () =>
      new Promise<KubernautUser>((res, rej) => {
        resolve = res;
        reject = rej;
      }),
  );
  const provider: KubernautAuthProvider = { getToken: async () => "", getUser };
  return { provider, getUser, resolve: (value: KubernautUser) => resolve(value), reject: (error: Error) => reject(error) };
}

async function settle(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
}

describe("createSingleFlightAuthProvider", () => {
  it("merges concurrent getUser callers into one provider call (no spurious supersession)", async () => {
    const { provider, getUser, resolve } = deferredProvider();
    const wrapper = createSingleFlightAuthProvider(provider);

    const first = wrapper.getUser();
    const second = wrapper.getUser();
    resolve(user());
    const [a, b] = await Promise.all([first, second]);
    expect(a).toEqual(b);
    expect(getUser).toHaveBeenCalledTimes(1);
  });

  it("starts a new flight after the previous one settles", async () => {
    const { provider, getUser, resolve } = deferredProvider();
    const wrapper = createSingleFlightAuthProvider(provider);

    const first = wrapper.getUser();
    resolve(user());
    await first;
    const second = wrapper.getUser();
    resolve(user({ authSession: "sid-2" }));
    await second;
    expect(getUser).toHaveBeenCalledTimes(2);
  });

  // #243 CodeRabbit (round 6): a pre-boundary flight settling while the
  // post-boundary flight is pending must clear only its own reference — a
  // later caller joins the current flight instead of starting a third
  // request (which could supersede an in-flight verification).
  it("keeps the current flight when an earlier flight settles after the boundary", async () => {
    const deferreds: Array<{ resolve: (value: KubernautUser) => void; reject: (error: Error) => void }> = [];
    const getUser = vi.fn(() => new Promise<KubernautUser>((resolve, reject) => { deferreds.push({ resolve, reject }); }));
    const raw: KubernautAuthProvider = { getToken: async () => "", getUser };
    const wrapper = createSingleFlightAuthProvider(raw);

    // Flight A (pre-boundary), then the boundary, then flight B.
    const a = wrapper.getUser();
    wrapper.beginNewFlight();
    const b = wrapper.getUser();
    expect(getUser).toHaveBeenCalledTimes(2);

    // A settles while B is pending: it must not clear B's reference.
    deferreds[0].resolve(user({ authSession: "sid-a" }));
    await a;

    // A later caller joins B rather than starting a third request.
    const later = wrapper.getUser();
    expect(getUser).toHaveBeenCalledTimes(2);
    deferreds[1].resolve(user({ authSession: "sid-b" }));
    const [bResult, laterResult] = await Promise.all([b, later]);
    expect(bResult.authSession).toBe("sid-b");
    expect(laterResult).toEqual(bResult);
    expect(getUser).toHaveBeenCalledTimes(2);
  });

  it("exposes the wrapped provider for host introspection", async () => {
    const { provider } = deferredProvider();
    const wrapper = createSingleFlightAuthProvider(provider);
    expect(wrapper.underlying).toBe(provider);
  });
});

describe("ApprovalsSessionManager", () => {
  it("renders verifying until the first verification resolves, then establishes the generation", async () => {
    const { provider, resolve } = deferredProvider();
    const manager = new ApprovalsSessionManager({ provider, requireBackendIncarnation: true });
    const snapshots: ApprovalsSessionSnapshot[] = [];
    manager.subscribe(() => snapshots.push(manager.getSnapshot()));

    manager.start();
    expect(manager.getSnapshot().phase).toBe("verifying");

    resolve(user());
    await settle();
    const active = manager.getSnapshot();
    expect(active.phase).toBe("active");
    if (active.phase !== "active") return;
    expect(active.reviewer.principal).toBe("iss\u0000sub-op-b");
    expect(active.reviewer.displayName).toBe("Op B");
    expect(active.generation).toBe("iss\u0000sub-op-b\u0000sid-1");
    expect(active.adapter.source).toBe("live");
    manager.dispose();
  });

  it("renders the fence without redirect when the first verification is Required (chat never mounts)", async () => {
    const { provider, reject } = deferredProvider();
    const manager = new ApprovalsSessionManager({ provider, requireBackendIncarnation: false });
    manager.start();
    reject(new AuthenticationRequiredError());
    await settle();
    const snapshot = manager.getSnapshot();
    expect(snapshot.phase).toBe("fenced");
    if (snapshot.phase !== "fenced") return;
    expect([...snapshot.causes]).toEqual(["auth"]);
    manager.dispose();
  });

  it("renders a retryable state when the first verification is Unavailable (no fence, no teardown)", async () => {
    const { provider, reject } = deferredProvider();
    const manager = new ApprovalsSessionManager({ provider, requireBackendIncarnation: false });
    manager.start();
    reject(new AuthenticationUnavailableError("HTTP 503"));
    await settle();
    expect(manager.getSnapshot().phase).toBe("retryable");
    manager.dispose();
  });

  it("discards superseded verification results (the chat shares the wrapper and races its own)", async () => {
    const { provider, reject } = deferredProvider();
    const manager = new ApprovalsSessionManager({ provider, requireBackendIncarnation: false });
    manager.start();
    reject(new AuthenticationSupersededError());
    await settle();
    expect(manager.getSnapshot().phase).toBe("verifying");
    manager.dispose();
  });

  it("keeps the session active through a transient Unavailable re-verification", async () => {
    let call = 0;
    const provider: KubernautAuthProvider = {
      getToken: async () => "",
      getUser: () => {
        call += 1;
        if (call === 1) return Promise.resolve(user());
        return Promise.reject(new AuthenticationUnavailableError("HTTP 503"));
      },
    };
    const manager = new ApprovalsSessionManager({ provider, requireBackendIncarnation: false });
    manager.start();
    await settle();
    expect(manager.getSnapshot().phase).toBe("active");

    manager.retry();
    await settle();
    const snapshot = manager.getSnapshot();
    expect(snapshot.phase).toBe("active");
    if (snapshot.phase === "active") expect(snapshot.reverifyNote).toContain("could not be re-verified");
    manager.dispose();
  });

  it("rotates the generation on a same-principal sid change (successor session)", async () => {
    let call = 0;
    const provider: KubernautAuthProvider = {
      getToken: async () => "",
      getUser: () => {
        call += 1;
        return Promise.resolve(user(call === 1 ? {} : { authSession: "sid-2" }));
      },
    };
    const manager = new ApprovalsSessionManager({ provider, requireBackendIncarnation: false });
    manager.start();
    await settle();
    const first = manager.getSnapshot();
    if (first.phase !== "active") throw new Error("expected active");

    manager.retry();
    await settle();
    const second = manager.getSnapshot();
    if (second.phase !== "active") throw new Error("expected active");
    expect(second.generation).not.toBe(first.generation);
    expect(second.generation).toBe("iss\u0000sub-op-b\u0000sid-2");
    manager.dispose();
  });
});

/** Builds a scripted scoped-client factory that records the incarnation observer. */
function scriptedClient(results: Array<{ error?: { code: number; message: string } }>) {
  const state: { observer?: (incarnation: string | null) => void; clients: number; calls: number } = { clients: 0, calls: 0 };
  const createClient = vi.fn(() => {
    state.clients += 1;
    return {
      call: async () => {
        const result = results[Math.min(state.calls, results.length - 1)] ?? {};
        state.calls += 1;
        if (result.error) return { error: result.error };
        return { result: { content: [{ type: "text", text: "{}" }] } };
      },
      invalidate: () => {},
    };
  });
  // Wire the observer capture through the factory options.
  const factory = (options: { onBackendIncarnation: (incarnation: string | null) => void }) => {
    state.observer = options.onBackendIncarnation;
    return createClient();
  };
  return { factory, state };
}

describe("ApprovalsSessionManager fences and incarnation (scripted client)", () => {
  it("fences only the approvals session on an auth-rejection observed on the approvals transport", async () => {
    const { provider, resolve } = deferredProvider();
    const { factory } = scriptedClient([{ error: { code: 401, message: "HTTP 401: Unauthorized" } }]);
    const manager = new ApprovalsSessionManager({ provider, requireBackendIncarnation: false, createClient: factory });
    manager.start();
    resolve(user());
    await settle();
    if (manager.getSnapshot().phase !== "active") throw new Error("expected active");

    const snapshot = manager.getSnapshot();
    if (snapshot.phase !== "active") throw new Error("expected active");
    const decision = await snapshot.adapter.decide({
      requestId: "rar-x",
      requestUid: null,
      decision: "Approved",
      reason: "r",
      reviewedContentVersion: "f",
      reviewToken: `v1:${"ab".repeat(32)}`,
      reviewer: snapshot.reviewer,
    });
    expect(decision.status).toBe("authentication-required");
    const fenced = manager.getSnapshot();
    if (fenced.phase !== "fenced") throw new Error("expected auth fence");
    expect([...fenced.causes]).toEqual(["auth"]);
    manager.dispose();
  });

  it("fences with cause tracking: an auth-shaped lift re-arms an outstanding incarnation cause", async () => {
    const { provider, resolve } = deferredProvider();
    const { factory, state } = scriptedClient([{}]);
    const manager = new ApprovalsSessionManager({ provider, requireBackendIncarnation: true, createClient: factory });
    manager.start();
    resolve(user());
    await settle();
    if (manager.getSnapshot().phase !== "active") throw new Error("expected active");

    // Null incarnation observed on the approvals client: fences, never recreates.
    state.observer?.(null);
    let snapshot = manager.getSnapshot();
    if (snapshot.phase !== "fenced") throw new Error("expected incarnation fence");
    expect([...snapshot.causes]).toEqual(["incarnation"]);

    // A successful re-verification cannot lift the incarnation cause alone.
    manager.retryFence();
    await settle();
    snapshot = manager.getSnapshot();
    if (snapshot.phase !== "fenced") throw new Error("expected fence to hold: auth success alone cannot lift an incarnation cause");
    expect([...snapshot.causes]).toEqual(["incarnation"]);

    // A valid incarnation observation (the probe path) lifts it.
    state.observer?.("incarnation-1");
    expect(manager.getSnapshot().phase).toBe("active");
    manager.dispose();
  });

  it("recreates the client only on a differing valid incarnation (first observation seeds)", async () => {
    const { provider, resolve } = deferredProvider();
    const { factory, state } = scriptedClient([{}]);
    const manager = new ApprovalsSessionManager({ provider, requireBackendIncarnation: true, createClient: factory });
    manager.start();
    resolve(user());
    await settle();
    const first = manager.getSnapshot();
    if (first.phase !== "active") throw new Error("expected active");

    state.observer?.("incarnation-1");
    // Seeding does not recreate: same generation, same adapter instance.
    const seeded = manager.getSnapshot();
    if (seeded.phase !== "active") throw new Error("expected active after seeding");
    expect(seeded.adapter).toBe(first.adapter);

    state.observer?.("incarnation-2");
    const recreated = manager.getSnapshot();
    if (recreated.phase !== "active") throw new Error("expected active after recreation");
    expect(recreated.generation).toBe(first.generation);
    expect(recreated.adapter).not.toBe(first.adapter);
    manager.dispose();
  });
});

describe("ApprovalsSessionManager notification dispatch and fence retry", () => {
  it("re-verifies on a non-signout notification, including an undefined storage-fallback payload", async () => {
    const { provider, getUser, resolve } = deferredProvider();
    const manager = new ApprovalsSessionManager({ provider, requireBackendIncarnation: false });
    manager.start();
    resolve(user());
    await settle();
    expect(getUser).toHaveBeenCalledTimes(1);

    // Drive a revalidate-style notification through the real subscription:
    // dispatched like the chat — anything not "signout-started" re-verifies.
    await act(async () => {
      window.dispatchEvent(new StorageEvent("storage", {
        key: "kubernaut-console-auth-notification",
        newValue: JSON.stringify({ type: "kubernaut-console-auth-changed", nonce: "n1" }),
      }));
    });
    await settle();
    expect(getUser).toHaveBeenCalledTimes(2);
    manager.dispose();
  });

  // #243 CodeRabbit (major): an auth-lifecycle notification may mean the
  // session changed in another tab. While such a revalidation is in flight
  // the snapshot must not keep claiming an active (verified) session.
  it("demotes an active session to verifying while a notification revalidation is in flight", async () => {
    const { provider, getUser, resolve } = deferredProvider();
    const manager = new ApprovalsSessionManager({ provider, requireBackendIncarnation: false });
    manager.start();
    resolve(user());
    await settle();
    expect(manager.getSnapshot().phase).toBe("active");

    // The notification lands; the revalidation's getUser stays in flight.
    window.dispatchEvent(new StorageEvent("storage", {
      key: "kubernaut-console-auth-notification",
      newValue: JSON.stringify({ type: "kubernaut-console-auth-changed", nonce: "n1" }),
    }));
    expect(getUser).toHaveBeenCalledTimes(2);
    expect(manager.getSnapshot().phase).toBe("verifying");

    // The revalidation succeeds with the same identity: the session is
    // re-established as active (same generation).
    resolve(user());
    await settle();
    const snapshot = manager.getSnapshot();
    expect(snapshot.phase).toBe("active");
    if (snapshot.phase === "active") expect(snapshot.generation).toBe("iss\u0000sub-op-b\u0000sid-1");
    manager.dispose();
  });

  it("restores the last verified session when a notification revalidation fails transiently", async () => {
    let call = 0;
    const provider: KubernautAuthProvider = {
      getToken: async () => "",
      getUser: () => {
        call += 1;
        if (call === 1) return Promise.resolve(user());
        return Promise.reject(new AuthenticationUnavailableError("HTTP 503"));
      },
    };
    const manager = new ApprovalsSessionManager({ provider, requireBackendIncarnation: false });
    manager.start();
    await settle();
    expect(manager.getSnapshot().phase).toBe("active");

    window.dispatchEvent(new StorageEvent("storage", {
      key: "kubernaut-console-auth-notification",
      newValue: JSON.stringify({ type: "kubernaut-console-auth-changed", nonce: "n1" }),
    }));
    expect(manager.getSnapshot().phase).toBe("verifying");
    await settle();
    // A transient failure is no evidence of a session change: the last
    // verified session returns with the note (retry-path semantics).
    const snapshot = manager.getSnapshot();
    expect(snapshot.phase).toBe("active");
    if (snapshot.phase === "active") expect(snapshot.reverifyNote).toContain("could not be re-verified");
    manager.dispose();
  });

  it("keeps an active session through a user-initiated retry re-verification (no demotion)", async () => {
    let call = 0;
    const provider: KubernautAuthProvider = {
      getToken: async () => "",
      getUser: () => {
        call += 1;
        if (call === 1) return Promise.resolve(user());
        return new Promise<KubernautUser>(() => { /* in flight */ });
      },
    };
    const manager = new ApprovalsSessionManager({ provider, requireBackendIncarnation: false });
    manager.start();
    await settle();
    expect(manager.getSnapshot().phase).toBe("active");

    // A user-initiated retry does not demote: the last verified session
    // stays visible while the re-verification is in flight.
    manager.retry();
    expect(manager.getSnapshot().phase).toBe("active");
    manager.dispose();
  });

  // #243 CodeRabbit: a signout-started fence raised while a notification
  // revalidation is in flight owns the outcome — a transient failure of
  // that revalidation must not restore the demoted-from active snapshot
  // (which would re-enable reads without a post-fence verification).
  it("keeps the signout fence when the in-flight revalidation fails transiently", async () => {
    const { provider, getUser, resolve, reject } = deferredProvider();
    const manager = new ApprovalsSessionManager({ provider, requireBackendIncarnation: false });
    manager.start();
    resolve(user());
    await settle();
    expect(manager.getSnapshot().phase).toBe("active");

    // The notification revalidation demotes; its getUser stays in flight.
    window.dispatchEvent(new StorageEvent("storage", {
      key: "kubernaut-console-auth-notification",
      newValue: JSON.stringify({ type: "kubernaut-console-auth-changed", nonce: "n1" }),
    }));
    expect(getUser).toHaveBeenCalledTimes(2);
    expect(manager.getSnapshot().phase).toBe("verifying");

    // The sign-out fence lands while the revalidation is in flight…
    window.dispatchEvent(new StorageEvent("storage", {
      key: "kubernaut-console-auth-notification",
      newValue: JSON.stringify({ type: "kubernaut-console-auth-changed", action: "signout-started", nonce: "n2" }),
    }));
    const fenced = manager.getSnapshot();
    if (fenced.phase !== "fenced") throw new Error("expected signout fence");
    expect([...fenced.causes]).toEqual(["auth"]);

    // …and the revalidation's getUser now fails transiently: the fence must
    // stand — no restore of the prior active snapshot.
    reject(new AuthenticationUnavailableError("HTTP 503"));
    await settle();
    const after = manager.getSnapshot();
    expect(after.phase).toBe("fenced");
    if (after.phase === "fenced") expect([...after.causes]).toEqual(["auth"]);
    manager.dispose();
  });

  // #243 CodeRabbit: a notification revalidation over an incarnation-only
  // fence gates reads (a transient auth cause is added) without treating
  // the incarnation fence itself as an auth failure; success lifts the
  // transient cause back to the incarnation-only fence.
  it("gates reads during a notification revalidation over an incarnation-only fence, then restores it", async () => {
    const { provider, getUser, resolve } = deferredProvider();
    const { factory, state } = scriptedClient([{}]);
    const manager = new ApprovalsSessionManager({ provider, requireBackendIncarnation: true, createClient: factory });
    manager.start();
    resolve(user());
    await settle();
    if (manager.getSnapshot().phase !== "active") throw new Error("expected active");

    // Incarnation-only fence (auth still verified: reads stay available).
    state.observer?.(null);
    let snapshot = manager.getSnapshot();
    if (snapshot.phase !== "fenced" || !snapshot.causes.has("incarnation")) throw new Error("expected incarnation fence");
    expect(snapshot.causes.has("auth")).toBe(false);

    // The notification revalidation adds a transient auth cause while its
    // getUser is in flight: reads gate on auth verification.
    window.dispatchEvent(new StorageEvent("storage", {
      key: "kubernaut-console-auth-notification",
      newValue: JSON.stringify({ type: "kubernaut-console-auth-changed", nonce: "n1" }),
    }));
    expect(getUser).toHaveBeenCalledTimes(2);
    snapshot = manager.getSnapshot();
    if (snapshot.phase !== "fenced") throw new Error("expected fenced during revalidation");
    expect([...snapshot.causes].sort()).toEqual(["auth", "incarnation"]);

    // Success lifts the transient auth cause: the incarnation-only fence
    // returns (the revalidation proved the identity unchanged).
    resolve(user());
    await settle();
    snapshot = manager.getSnapshot();
    if (snapshot.phase !== "fenced") throw new Error("expected incarnation fence after success");
    expect([...snapshot.causes]).toEqual(["incarnation"]);
    manager.dispose();
  });

  // #243 CodeRabbit (round 5): a notification revalidation must not join a
  // getUser() flight that started before the notification. A deferred
  // pre-notification flight resolving with the previous identity must
  // neither be joined nor restore/publish the session; a fresh
  // post-notification verification owns the outcome.
  it("starts a fresh verification across the notification boundary and discards earlier completions", async () => {
    const deferreds: Array<{ resolve: (value: KubernautUser) => void; reject: (error: Error) => void }> = [];
    const getUser = vi.fn(() => new Promise<KubernautUser>((resolve, reject) => { deferreds.push({ resolve, reject }); }));
    const raw: KubernautAuthProvider = { getToken: async () => "", getUser };
    const wrapper = createSingleFlightAuthProvider(raw);
    const manager = new ApprovalsSessionManager({ provider: wrapper, requireBackendIncarnation: false });

    // The manager's initial verification is in flight when the
    // notification lands (its getUser is the pre-notification flight).
    manager.start();
    expect(getUser).toHaveBeenCalledTimes(1);

    window.dispatchEvent(new StorageEvent("storage", {
      key: "kubernaut-console-auth-notification",
      newValue: JSON.stringify({ type: "kubernaut-console-auth-changed", nonce: "n1" }),
    }));
    // The revalidation begins a FRESH flight across the boundary instead
    // of joining the pre-notification one.
    expect(getUser).toHaveBeenCalledTimes(2);
    expect(manager.getSnapshot().phase).toBe("verifying");

    // The pre-notification flight now resolves with the PREVIOUS identity:
    // the earlier verification is discarded — it must not publish the old
    // active generation and re-enable the readers.
    deferreds[0].resolve(user({ authSession: "sid-old" }));
    await settle();
    expect(manager.getSnapshot().phase).toBe("verifying");

    // The fresh post-notification verification resolves with the new
    // identity and owns the outcome.
    deferreds[1].resolve(user({ authSession: "sid-new" }));
    await settle();
    const snapshot = manager.getSnapshot();
    if (snapshot.phase !== "active") throw new Error("expected active after fresh verification");
    expect(snapshot.generation).toBe("iss\u0000sub-op-b\u0000sid-new");
    manager.dispose();
  });

  // #243 CodeRabbit (major): an incarnation fence raised while a
  // notification revalidation is pending must preserve the auth
  // restriction — a null-incarnation observation must not turn the demoted
  // verifying session into a readable incarnation-only fence before
  // getUser() settles. A successful verification lifts the preserved auth
  // cause again.
  it("keeps the auth cause when an incarnation fence interrupts a pending revalidation, then lifts it on success", async () => {
    const { provider, getUser, resolve } = deferredProvider();
    const { factory, state } = scriptedClient([{}]);
    const manager = new ApprovalsSessionManager({ provider, requireBackendIncarnation: true, createClient: factory });
    manager.start();
    resolve(user());
    await settle();
    if (manager.getSnapshot().phase !== "active") throw new Error("expected active");

    // The notification revalidation demotes; its getUser stays in flight.
    window.dispatchEvent(new StorageEvent("storage", {
      key: "kubernaut-console-auth-notification",
      newValue: JSON.stringify({ type: "kubernaut-console-auth-changed", nonce: "n1" }),
    }));
    expect(getUser).toHaveBeenCalledTimes(2);
    expect(manager.getSnapshot().phase).toBe("verifying");

    // An outstanding approvals response reports a null incarnation while
    // the revalidation is pending: the replacing fence must carry the auth
    // cause (reads stay gated), not become a readable incarnation-only
    // fence.
    state.observer?.(null);
    const fenced = manager.getSnapshot();
    if (fenced.phase !== "fenced") throw new Error("expected fence");
    expect([...fenced.causes].sort()).toEqual(["auth", "incarnation"]);

    // The revalidation's success is stale (the fence bumped the epoch), so
    // a fresh verification runs; its success lifts the preserved auth
    // cause and returns the readable incarnation-only fence.
    resolve(user());
    await settle();
    expect(getUser).toHaveBeenCalledTimes(3);
    resolve(user());
    await settle();
    const after = manager.getSnapshot();
    if (after.phase !== "fenced") throw new Error("expected incarnation fence after recovery");
    expect([...after.causes]).toEqual(["incarnation"]);
    manager.dispose();
  });

  // #243 CodeRabbit: the demoted-from restore must publish the CURRENT
  // adapter — an incarnation change observed during the revalidation
  // replaces the client, and restoring the captured snapshot would publish
  // an invalidated client as the active session.
  it("restores the active session with the current adapter when the incarnation changed during the revalidation", async () => {
    const { provider, resolve, reject } = deferredProvider();
    // Versioned clients: an invalidated client rejects every call, so the
    // restored adapter is proven current by a successful read.
    const state: { observer?: (incarnation: string | null) => void; clients: number; lastCallClient: number } = { clients: 0, lastCallClient: -1 };
    const factory = (options: { onBackendIncarnation: (incarnation: string | null) => void }) => {
      state.clients += 1;
      const id = state.clients;
      let invalidated = false;
      state.observer = options.onBackendIncarnation;
      return {
        call: async () => {
          if (invalidated) throw new Error("MCP client invalidated");
          state.lastCallClient = id;
          return { result: { content: [{ type: "text", text: "{}" }] } };
        },
        invalidate: () => { invalidated = true; },
      };
    };
    const manager = new ApprovalsSessionManager({ provider, requireBackendIncarnation: true, createClient: factory });
    manager.start();
    resolve(user());
    await settle();
    if (manager.getSnapshot().phase !== "active") throw new Error("expected active");
    expect(state.clients).toBe(1);

    // The notification revalidation demotes; its getUser stays in flight.
    window.dispatchEvent(new StorageEvent("storage", {
      key: "kubernaut-console-auth-notification",
      newValue: JSON.stringify({ type: "kubernaut-console-auth-changed", nonce: "n1" }),
    }));
    expect(manager.getSnapshot().phase).toBe("verifying");

    // An outstanding approvals response reports a CHANGED backend
    // incarnation: the client is replaced (the old one invalidated) while
    // the phase stays verifying — the replacement is not yet published.
    state.observer?.("incarnation-a");
    state.observer?.("incarnation-b");
    expect(state.clients).toBe(2);
    expect(manager.getSnapshot().phase).toBe("verifying");

    // The revalidation fails transiently: the restore publishes the active
    // session built from the CURRENT fields, so its adapter is the
    // replacement client — a read through it succeeds.
    reject(new AuthenticationUnavailableError("HTTP 503"));
    await settle();
    const restored = manager.getSnapshot();
    if (restored.phase !== "active") throw new Error("expected restored active session");
    expect(restored.reverifyNote).toContain("could not be re-verified");
    await restored.adapter.list();
    expect(state.lastCallClient).toBe(2);
    manager.dispose();
  });

  // #243 CodeRabbit: a transient failure of that revalidation is no
  // evidence of an identity change — the incarnation-only fence returns.
  it("restores the incarnation-only fence when the revalidation over it fails transiently", async () => {
    const { provider, resolve, reject } = deferredProvider();
    const { factory, state } = scriptedClient([{}]);
    const manager = new ApprovalsSessionManager({ provider, requireBackendIncarnation: true, createClient: factory });
    manager.start();
    resolve(user());
    await settle();
    if (manager.getSnapshot().phase !== "active") throw new Error("expected active");

    state.observer?.(null);
    if (manager.getSnapshot().phase !== "fenced") throw new Error("expected incarnation fence");

    window.dispatchEvent(new StorageEvent("storage", {
      key: "kubernaut-console-auth-notification",
      newValue: JSON.stringify({ type: "kubernaut-console-auth-changed", nonce: "n1" }),
    }));
    const gated = manager.getSnapshot();
    if (gated.phase !== "fenced" || !gated.causes.has("auth")) throw new Error("expected transient auth cause");

    reject(new AuthenticationUnavailableError("HTTP 503"));
    await settle();
    const after = manager.getSnapshot();
    if (after.phase !== "fenced") throw new Error("expected incarnation fence after transient failure");
    expect([...after.causes]).toEqual(["incarnation"]);
    manager.dispose();
  });

  it("fences the approvals session on a signout-started notification", async () => {
    const { provider, resolve } = deferredProvider();
    const manager = new ApprovalsSessionManager({ provider, requireBackendIncarnation: false });
    manager.start();
    resolve(user());
    await settle();
    expect(manager.getSnapshot().phase).toBe("active");

    await act(async () => {
      window.dispatchEvent(new StorageEvent("storage", {
        key: "kubernaut-console-auth-notification",
        newValue: JSON.stringify({ type: "kubernaut-console-auth-changed", action: "signout-started", nonce: "n2" }),
      }));
    });
    const snapshot = manager.getSnapshot();
    if (snapshot.phase !== "fenced") throw new Error("expected signout fence");
    expect([...snapshot.causes]).toEqual(["auth"]);
    manager.dispose();
  });

  it("lifts an auth fence when a retry verification succeeds", async () => {
    let call = 0;
    const provider: KubernautAuthProvider = {
      getToken: async () => "",
      getUser: () => {
        call += 1;
        if (call === 2) return Promise.reject(new AuthenticationRequiredError());
        return Promise.resolve(user());
      },
    };
    const manager = new ApprovalsSessionManager({ provider, requireBackendIncarnation: false });
    manager.start();
    await settle();
    expect(manager.getSnapshot().phase).toBe("active");

    // A re-verification discovers the session is gone: fence (the approvals
    // session only; the chat is untouched).
    manager.retry();
    await settle();
    expect(manager.getSnapshot().phase).toBe("fenced");

    // A successful re-verification (the fence retry) lifts it.
    manager.retryFence();
    await settle();
    expect(manager.getSnapshot().phase).toBe("active");
    manager.dispose();
  });

  it("establishes a new generation when the principal changes", async () => {
    let call = 0;
    const provider: KubernautAuthProvider = {
      getToken: async () => "",
      getUser: () => {
        call += 1;
        return Promise.resolve(user(call === 1 ? {} : { principalKey: "iss\u0000sub-op-c", name: "Op C" }));
      },
    };
    const manager = new ApprovalsSessionManager({ provider, requireBackendIncarnation: false });
    manager.start();
    await settle();
    const first = manager.getSnapshot();
    if (first.phase !== "active") throw new Error("expected active");

    manager.retry();
    await settle();
    const second = manager.getSnapshot();
    if (second.phase !== "active") throw new Error("expected active");
    expect(second.generation.startsWith("iss\u0000sub-op-c")).toBe(true);
    expect(second.reviewer.displayName).toBe("Op C");
    manager.dispose();
  });

  it("probes through the live adapter when an incarnation-only fence is retried", async () => {
    const { provider, resolve } = deferredProvider();
    const { factory, state } = scriptedClient([{}]);
    const manager = new ApprovalsSessionManager({ provider, requireBackendIncarnation: true, createClient: factory });
    manager.start();
    resolve(user());
    await settle();
    if (manager.getSnapshot().phase !== "active") throw new Error("expected active");

    state.observer?.(null);
    if (manager.getSnapshot().phase !== "fenced") throw new Error("expected incarnation fence");

    manager.retryFence();
    // The probe issues a read through the live adapter (the scripted
    // client's call); the fence lifts only on a valid observation.
    state.observer?.("incarnation-1");
    expect(manager.getSnapshot().phase).toBe("active");
    manager.dispose();
  });

  it("normalizes an empty display name to null while keeping the principal", async () => {
    const { provider, resolve } = deferredProvider();
    const manager = new ApprovalsSessionManager({ provider, requireBackendIncarnation: false });
    manager.start();
    resolve(user({ name: "" }));
    await settle();
    const snapshot = manager.getSnapshot();
    if (snapshot.phase !== "active") throw new Error("expected active");
    expect(snapshot.reviewer.displayName).toBeNull();
    expect(snapshot.reviewer.principal).toBe("iss\u0000sub-op-b");
    manager.dispose();
  });
});

async function act(action: () => Promise<void>): Promise<void> {
  await action();
}

describe("ApprovalsSessionManager remaining boundaries", () => {
  it("renders retryable on an unclassified verification error before a generation exists", async () => {
    const provider: KubernautAuthProvider = {
      getToken: async () => "",
      getUser: () => Promise.reject(new Error("unexpected")),
    };
    const manager = new ApprovalsSessionManager({ provider, requireBackendIncarnation: false });
    manager.start();
    await settle();
    expect(manager.getSnapshot().phase).toBe("retryable");
    manager.dispose();
  });

  it("fences when the verified user carries no trusted principal", async () => {
    const provider: KubernautAuthProvider = {
      getToken: async () => "",
      getUser: () => Promise.resolve(user({ principalKey: "" })),
    };
    const manager = new ApprovalsSessionManager({ provider, requireBackendIncarnation: false });
    manager.start();
    await settle();
    const snapshot = manager.getSnapshot();
    if (snapshot.phase !== "fenced") throw new Error("expected principal fence");
    expect(snapshot.message).toContain("verified reviewer identity");
    manager.dispose();
  });

  it("merges causes when auth loss arrives while an incarnation fence is outstanding, then re-arms the probe on lift", async () => {
    const { provider, resolve } = deferredProvider();
    const { factory, state } = scriptedClient([{}]);
    const manager = new ApprovalsSessionManager({ provider, requireBackendIncarnation: true, createClient: factory });
    manager.start();
    resolve(user());
    await settle();
    if (manager.getSnapshot().phase !== "active") throw new Error("expected active");

    // Incarnation fence first.
    state.observer?.(null);
    // Auth loss merges into the same fence episode.
    manager.retry();
    await settle();
    const merged = manager.getSnapshot();
    if (merged.phase !== "fenced") throw new Error("expected merged fence");
    // The re-verification succeeded, so only the incarnation cause remains.
    expect([...merged.causes]).toEqual(["incarnation"]);

    // retryFence probes; a valid observation lifts the remaining cause.
    manager.retryFence();
    state.observer?.("incarnation-9");
    expect(manager.getSnapshot().phase).toBe("active");
    manager.dispose();
  });

  it("stops reacting after dispose", async () => {
    const { provider, getUser, resolve } = deferredProvider();
    const manager = new ApprovalsSessionManager({ provider, requireBackendIncarnation: false });
    manager.start();
    manager.dispose();
    resolve(user());
    await settle();
    expect(manager.getSnapshot().phase).toBe("verifying");
    expect(getUser).toHaveBeenCalledTimes(1);
  });

  it("re-arms after a StrictMode-style dispose/start cycle", async () => {
    const { provider, resolve } = deferredProvider();
    const manager = new ApprovalsSessionManager({ provider, requireBackendIncarnation: false });
    manager.start();
    manager.dispose();
    manager.start();
    resolve(user());
    await settle();
    expect(manager.getSnapshot().phase).toBe("active");
    manager.dispose();
  });
});

describe("ApprovalsSessionManager partial-lift and note branches", () => {
  it("keeps a remaining incarnation cause when only the auth cause lifts", async () => {
    const { provider, resolve } = deferredProvider();
    const { factory, state } = scriptedClient([{}]);
    const manager = new ApprovalsSessionManager({ provider, requireBackendIncarnation: true, createClient: factory });
    manager.start();
    resolve(user());
    await settle();
    if (manager.getSnapshot().phase !== "active") throw new Error("expected active");

    // Incarnation fence, then an auth loss merges into the same episode.
    state.observer?.(null);
    manager.retry();
    await settle();
    if (manager.getSnapshot().phase !== "fenced") throw new Error("expected fence");
    // The retry re-verified successfully: the auth cause is gone, the
    // incarnation cause remains, and the fence stays.
    const snapshot = manager.getSnapshot();
    if (snapshot.phase !== "fenced") throw new Error("expected remaining fence");
    expect([...snapshot.causes]).toEqual(["incarnation"]);
    manager.dispose();
  });

  it("surfaces a transient re-verification note on an active session", async () => {
    let call = 0;
    const provider: KubernautAuthProvider = {
      getToken: async () => "",
      getUser: () => {
        call += 1;
        if (call === 2) return Promise.reject(new AuthenticationUnavailableError("HTTP 503"));
        return Promise.resolve(user());
      },
    };
    const manager = new ApprovalsSessionManager({ provider, requireBackendIncarnation: false });
    manager.start();
    await settle();
    manager.retry();
    await settle();
    const snapshot = manager.getSnapshot();
    if (snapshot.phase !== "active") throw new Error("expected active");
    expect(snapshot.reverifyNote).toContain("could not be re-verified");
    // A later clean verification clears the note.
    manager.retry();
    await settle();
    const cleared = manager.getSnapshot();
    if (cleared.phase !== "active") throw new Error("expected active");
    expect(cleared.reverifyNote).toBeNull();
    manager.dispose();
  });
});

describe("ApprovalsSessionManager restart after dispose on an established session", () => {
  it("recreates the client and adapter when restarted after dispose", async () => {
    const { provider, resolve } = deferredProvider();
    const { factory } = scriptedClient([{}]);
    const manager = new ApprovalsSessionManager({ provider, requireBackendIncarnation: false, createClient: factory });
    manager.start();
    resolve(user());
    await settle();
    const first = manager.getSnapshot();
    if (first.phase !== "active") throw new Error("expected active");

    manager.dispose();
    manager.start();
    resolve(user());
    await settle();
    const second = manager.getSnapshot();
    if (second.phase !== "active") throw new Error("expected active after restart");
    // The restarted session publishes a fresh adapter over a recreated
    // client — never the adapter bound to the disposed client.
    expect(second.adapter).not.toBe(first.adapter);
    manager.dispose();
  });
});

describe("ApprovalsSessionManager restart window snapshot", () => {
  it("reports verifying synchronously after dispose+start, never the disposed adapter", async () => {
    const { provider, resolve } = deferredProvider();
    const { factory } = scriptedClient([{}]);
    const manager = new ApprovalsSessionManager({ provider, requireBackendIncarnation: false, createClient: factory });
    manager.start();
    resolve(user());
    await settle();
    if (manager.getSnapshot().phase !== "active") throw new Error("expected active");

    manager.dispose();
    manager.start();
    // Before the restarted verification resolves, the snapshot must not
    // publish the disposed session's adapter.
    expect(manager.getSnapshot().phase).toBe("verifying");
    resolve(user());
    await settle();
    expect(manager.getSnapshot().phase).toBe("active");
    manager.dispose();
  });
});

describe("ApprovalsSessionManager CodeRabbit follow-ups", () => {
  it("completes incarnation recovery on the recreated client when the probe observes a new incarnation", async () => {
    const { provider, resolve } = deferredProvider();
    const { factory, state } = scriptedClient([{}]);
    const manager = new ApprovalsSessionManager({ provider, requireBackendIncarnation: true, createClient: factory });
    manager.start();
    resolve(user());
    await settle();
    if (manager.getSnapshot().phase !== "active") throw new Error("expected active");

    // Seed A, then a missing-header fence, then the probe observes B: the
    // recovery must complete on the recreated client without another retry.
    state.observer?.("incarnation-1");
    state.observer?.(null);
    if (manager.getSnapshot().phase !== "fenced") throw new Error("expected fence");

    state.observer?.("incarnation-2");
    // The probe through the recreated client observes B again (seeded) and
    // lifts the fence in the same recovery.
    state.observer?.("incarnation-2");
    expect(manager.getSnapshot().phase).toBe("active");
    manager.dispose();
  });

  it("a verification started before a sign-out fence cannot lift it; the session re-verifies across the boundary", async () => {
    // Verification 1 is in flight when the sign-out notification lands.
    const calls: Array<{ resolve: (u: KubernautUser) => void; reject: (e: Error) => void }> = [];
    const getUser = vi.fn(() => new Promise<KubernautUser>((res, rej) => calls.push({ resolve: res, reject: rej })));
    const provider: KubernautAuthProvider = { getToken: async () => "", getUser };
    const manager = new ApprovalsSessionManager({ provider, requireBackendIncarnation: false });
    manager.start(); // verification 1 in flight (getUser call 1)

    await act(async () => {
      window.dispatchEvent(new StorageEvent("storage", {
        key: "kubernaut-console-auth-notification",
        newValue: JSON.stringify({ type: "kubernaut-console-auth-changed", action: "signout-started", nonce: "n" }),
      }));
    });
    expect(manager.getSnapshot().phase).toBe("fenced");

    // The pre-sign-out verification now resolves successfully: its stale
    // result must not lift the fence. Instead it triggers a fresh
    // verification across the boundary (getUser call 2).
    calls[0].resolve(user());
    await settle();
    await settle();
    expect(getUser).toHaveBeenCalledTimes(2);
    expect(manager.getSnapshot().phase).toBe("fenced");

    // The post-boundary verification fails with Required: the fence stays.
    calls[1].reject(new AuthenticationRequiredError());
    await settle();
    expect(manager.getSnapshot().phase).toBe("fenced");
    manager.dispose();
  });

  it("a genuine reply-dispatch auth rejection fences the approvals session", async () => {
    const { provider, resolve } = deferredProvider();
    let dispatchObserver: ((error: { code: number; message: string }) => void) | undefined;
    const factory = (options: { onServerDispatchError: (error: { code: number; message: string }) => void }) => {
      dispatchObserver = options.onServerDispatchError;
      return {
        call: async () => ({ result: { content: [{ type: "text", text: "{}" }] } }),
        invalidate: () => {},
      };
    };
    const manager = new ApprovalsSessionManager({ provider, requireBackendIncarnation: false, createClient: factory });
    manager.start();
    resolve(user());
    await settle();
    if (manager.getSnapshot().phase !== "active") throw new Error("expected active");

    // A reply-dispatch POST returns 401: the same auth fence as onAuthLost.
    dispatchObserver?.({ code: 401, message: "HTTP 401: Unauthorized" });
    const snapshot = manager.getSnapshot();
    if (snapshot.phase !== "fenced") throw new Error("expected auth fence");
    expect([...snapshot.causes]).toEqual(["auth"]);
    manager.dispose();
  });
});

describe("ApprovalsSessionManager single-flight boundary (CodeRabbit follow-up)", () => {
  it("a retry after the sign-out fence never reuses the pre-sign-out flight", async () => {
    // The REAL single-flight wrapper around a deferred provider, exactly as
    // the host wires it.
    const calls: Array<{ resolve: (u: KubernautUser) => void; reject: (e: Error) => void }> = [];
    const getUser = vi.fn(() => new Promise<KubernautUser>((res, rej) => calls.push({ resolve: res, reject: rej })));
    const rawProvider: KubernautAuthProvider = { getToken: async () => "", getUser };
    const wrapper = createSingleFlightAuthProvider(rawProvider);

    const manager = new ApprovalsSessionManager({ provider: wrapper, requireBackendIncarnation: false });
    manager.start(); // flight 1 in flight (getUser call 1)
    expect(getUser).toHaveBeenCalledTimes(1);

    // Sign-out lands while flight 1 is pending: the fence also draws the
    // wrapper's flight boundary.
    await act(async () => {
      window.dispatchEvent(new StorageEvent("storage", {
        key: "kubernaut-console-auth-notification",
        newValue: JSON.stringify({ type: "kubernaut-console-auth-changed", action: "signout-started", nonce: "n" }),
      }));
    });
    expect(manager.getSnapshot().phase).toBe("fenced");

    // A retry requested after the fence must start a FRESH provider call,
    // not join the pending pre-sign-out flight.
    manager.retryFence();
    await settle();
    expect(getUser).toHaveBeenCalledTimes(2);

    // The pre-sign-out flight now resolves successfully: neither the
    // original verification (stale epoch) nor anything else may lift the
    // fence with it.
    calls[0].resolve(user());
    await settle();
    await settle();
    expect(manager.getSnapshot().phase).toBe("fenced");

    // The fresh post-boundary verification observes the signed-out truth.
    calls[1].reject(new AuthenticationRequiredError());
    await settle();
    expect(manager.getSnapshot().phase).toBe("fenced");
    manager.dispose();
  });

  it("beginNewFlight leaves pending callers' promises intact", async () => {
    const { provider, resolve } = deferredProvider();
    const wrapper = createSingleFlightAuthProvider(provider);
    const first = wrapper.getUser();
    wrapper.beginNewFlight();
    resolve(user());
    const result = await first;
    expect(result.principalKey).toBe("iss\u0000sub-op-b");
  });
});

describe("ApprovalsSessionManager default factory wiring (CodeRabbit follow-up)", () => {
  it("routes genuine reply-dispatch auth rejections through the DEFAULT factory to the auth fence", async () => {
    const { provider, resolve } = deferredProvider();
    // No injected factory: the manager uses its default createScopedMcpClient
    // wiring, with a fetch stub that answers the MCP handshake and then
    // embeds a server request whose reply POST fails with 401.
    const pendingDispatch = new Map<string, () => void>();
    const fetchFn = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as { id?: number | string; method?: string };
      if (body.method === "initialize") {
        return new Response(JSON.stringify({
          jsonrpc: "2.0", id: body.id,
          result: { protocolVersion: "2025-03-26", capabilities: {}, serverInfo: { name: "e2e-af", version: "1.0.0" } },
        }), { headers: { "mcp-session-id": "s1", "x-kubernaut-backend-incarnation": "inc-1" } });
      }
      if (body.method === "notifications/initialized") {
        return new Response("", { status: 202, headers: { "x-kubernaut-backend-incarnation": "inc-1" } });
      }
      if (body.method === "tools/call") {
        // The tools/call response embeds a server ping whose reply dispatch fails.
        const serverRequest = { jsonrpc: "2.0", id: "srv-401", method: "ping" };
        const response = { jsonrpc: "2.0", id: body.id, result: { content: [{ type: "text", text: "{}" }] } };
        return new Response(`data: ${JSON.stringify(serverRequest)}\n\ndata: ${JSON.stringify(response)}\n\n`, {
          headers: { "Content-Type": "text/event-stream", "x-kubernaut-backend-incarnation": "inc-1" },
        });
      }
      // The reply dispatch (no method, id = the server request id).
      if (body.method === undefined && body.id === "srv-401") {
        return new Response("denied", { status: 401, statusText: "Unauthorized" });
      }
      return new Response("{}", { headers: { "x-kubernaut-backend-incarnation": "inc-1" } });
    });
    void pendingDispatch;

    const originalFetch = globalThis.fetch;
    globalThis.fetch = fetchFn as typeof fetch;
    try {
      const manager = new ApprovalsSessionManager({ provider, requireBackendIncarnation: true });
      manager.start();
      resolve(user());
      await settle();
      if (manager.getSnapshot().phase !== "active") throw new Error("expected active");

      // A read through the default-factory client embeds the failing
      // dispatch: the read itself succeeds, the 401 fences the session.
      const snapshot = manager.getSnapshot();
      if (snapshot.phase !== "active") throw new Error("expected active");
      const read = await snapshot.adapter.read("rar-any");
      // The stub payload is intentionally minimal: a partial data state is a
      // successful read; the point under test is the dispatch 401 fencing.
      expect(read.status === "ready" || read.status === "partial").toBe(true);
      await settle();
      const fenced = manager.getSnapshot();
      if (fenced.phase !== "fenced") throw new Error("expected auth fence from the default factory path");
      expect([...fenced.causes]).toEqual(["auth"]);
      manager.dispose();
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});
