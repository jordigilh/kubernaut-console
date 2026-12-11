import { describe, expect, it, vi } from "vitest";
import { ApprovalsSessionManager } from "./approvals-session";
import type { ApprovalsSessionSnapshot } from "./approvals-session";
import type { KubernautAuthProvider, KubernautUser } from "../providers/auth";
import { AuthenticationRequiredError } from "../providers/auth";

// #238 (residual): getSessionUser() is the App-level qualified-scope source
// for the standalone host's workspaceConversation binding. The coupling
// invariant under test: a non-null result read while the snapshot is
// "active" is exactly the verified identity/session of that active
// session — and nothing else is ever exposed (fenced/unverified phases
// keep their honest withdrawals at the App layer via the phase gate).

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
  const deferreds: Array<{ resolve: (value: KubernautUser) => void; reject: (error: Error) => void }> = [];
  const getUser = vi.fn(
    () => new Promise<KubernautUser>((resolve, reject) => { deferreds.push({ resolve, reject }); }),
  );
  const provider: KubernautAuthProvider = { getToken: async () => "", getUser };
  return {
    provider,
    getUser,
    next: () => deferreds[deferreds.length - 1],
    resolve: (value: KubernautUser) => deferreds.shift()!.resolve(value),
    reject: (error: Error) => deferreds.shift()!.reject(error),
  };
}

async function settle(): Promise<void> {
  for (let i = 0; i < 5; i += 1) await Promise.resolve();
}

async function snapshots(manager: ApprovalsSessionManager) {
  const seen: ApprovalsSessionSnapshot[] = [];
  seen.push(manager.getSnapshot());
  manager.subscribe(() => seen.push(manager.getSnapshot()));
  return seen;
}

describe("ApprovalsSessionManager.getSessionUser (#238)", () => {
  it("UT-CONSOLE-238-076: exposes the verified user only after the active publication", async () => {
    const { provider, resolve } = deferredProvider();
    const manager = new ApprovalsSessionManager({ provider, requireBackendIncarnation: false });
    const seen = await snapshots(manager);
    expect(manager.getSessionUser()).toBeNull();
    manager.start();
    await settle();
    expect(manager.getSnapshot().phase).toBe("verifying");
    expect(manager.getSessionUser()).toBeNull();
    resolve(user());
    await settle();
    expect(manager.getSnapshot().phase).toBe("active");
    expect(manager.getSessionUser()).toEqual({
      displayName: "Op B",
      principalKey: "iss\u0000sub-op-b",
      authSession: "sid-1",
    });
    expect(seen.at(-1)?.phase).toBe("active");
  });

  it("UT-CONSOLE-238-077: a session-bearing null authSession stays null (fail-closed input, never fabricated)", async () => {
    const { provider, resolve } = deferredProvider();
    const manager = new ApprovalsSessionManager({ provider, requireBackendIncarnation: false });
    manager.start();
    await settle();
    resolve(user({ authSession: undefined }));
    await settle();
    expect(manager.getSnapshot().phase).toBe("active");
    // The provider asserted no server session; the session user reports
    // that truthfully so the host binding fails closed (G1).
    expect(manager.getSessionUser()?.authSession).toBeNull();
  });

  it("UT-CONSOLE-238-078: re-verification replaces the exposed user with the new session", async () => {
    const { provider, resolve, getUser } = deferredProvider();
    const manager = new ApprovalsSessionManager({ provider, requireBackendIncarnation: false });
    manager.start();
    await settle();
    resolve(user());
    await settle();
    expect(manager.getSessionUser()?.authSession).toBe("sid-1");
    // A re-verification observing a rotated session id publishes the
    // successor identity only with its active snapshot.
    void manager.retry();
    await settle();
    resolve(user({ authSession: "sid-2" }));
    await settle();
    expect(manager.getSnapshot().phase).toBe("active");
    expect(manager.getSessionUser()?.authSession).toBe("sid-2");
    expect(getUser).toHaveBeenCalledTimes(2);
  });

  it("UT-CONSOLE-238-079: a fenced session reports the last verified user, active does not return", async () => {
    const { provider, resolve, reject } = deferredProvider();
    const manager = new ApprovalsSessionManager({ provider, requireBackendIncarnation: false });
    manager.start();
    await settle();
    resolve(user());
    await settle();
    expect(manager.getSnapshot().phase).toBe("active");
    void manager.retry();
    await settle();
    reject(new AuthenticationRequiredError());
    await settle();
    expect(manager.getSnapshot().phase).toBe("fenced");
    // The user is retained (last-verified-session behavior), but the
    // snapshot is fenced — App's phase gate withdraws the binding.
    expect(manager.getSessionUser()?.authSession).toBe("sid-1");
  });
});
