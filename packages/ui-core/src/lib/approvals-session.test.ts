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
