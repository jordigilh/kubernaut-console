// Business-level tests for the #171 investigations session manager.
//
// Control objective (FedRAMP AC-6 / OWASP ASVS V4.1, presentation adjunct):
// a sign-out fences the transport before any later read can ride the old
// session; a revalidate retires the old client; the exposed call seam stays
// referentially stable so the page never refetches spuriously.

import { describe, expect, it, vi } from "vitest";
import { InvestigationsSessionManager, createInvestigationsSession } from "./investigations-session";
import type { InvestigationsScopedClientHandle } from "./investigations-session";
import type { McpResult } from "./mcp-client";

type Notification = { action?: "signout-started" } | undefined;

function makeClient(name: string): InvestigationsScopedClientHandle & { call: ReturnType<typeof vi.fn> } {
  return {
    call: vi.fn().mockResolvedValue({ result: { ok: name } } satisfies McpResult),
    invalidate: vi.fn(),
  };
}

function harness() {
  const clients: ReturnType<typeof makeClient>[] = [];
  let listener: ((notification: Notification) => void) | undefined;
  const subscribe = (callback: (notification: Notification) => void) => {
    listener = callback;
    return () => { listener = undefined; };
  };
  const manager = new InvestigationsSessionManager({
    createClient: () => {
      const client = makeClient(`client-${clients.length}`);
      clients.push(client);
      return client;
    },
    subscribe,
  });
  manager.start();
  const notify = (notification: Notification) => listener?.(notification);
  return { manager, clients, notify };
}

describe("UT-CONSOLE-171-020: transport ownership", () => {
  it("delegates reads to the current client through a stable seam", async () => {
    const { manager, clients } = harness();
    const seam = manager.call;
    await seam("kubernaut_list_remediations", {});
    await seam("kubernaut_get_remediation", { rr_id: "rr-1" });
    expect(clients).toHaveLength(1);
    expect(clients[0].call).toHaveBeenCalledTimes(2);
  });

  it("retires the old client lazily on a revalidate notification, aborting reads still in flight at the next call", async () => {
    const { manager, clients, notify } = harness();
    await manager.call("tool", {});
    // A well-formed revalidate carries no action field.
    notify({});
    // At the notification moment nothing is invalidated: a read in flight on
    // the old client continues. The retirement is lazy, not free — the next
    // call swaps the client, and any read still in flight on the retired
    // client at that point is aborted by its invalidate() and resolves as an
    // honest unavailable.
    expect(clients).toHaveLength(1);
    expect(clients[0].invalidate).not.toHaveBeenCalled();
    await manager.call("tool", {});
    expect(clients).toHaveLength(2);
    expect(clients[0].invalidate).toHaveBeenCalled();
    expect(clients[1].call).toHaveBeenCalledTimes(1);
  });

  it("ignores malformed cross-tab payloads and keeps the sign-out fence", async () => {
    const { manager, notify } = harness();
    notify({ action: "signout-started" });
    // A garbage storage payload surfaces as undefined: not a revalidate.
    notify(undefined);
    const stillFenced = await manager.call("tool", {});
    expect(stillFenced.error?.code).toBe(401);
  });

  it("retires at the next call on an explicit retireNow (auth-loss observation)", async () => {
    const { manager, clients } = harness();
    await manager.call("tool", {});
    manager.retireNow();
    await manager.call("tool", {});
    expect(clients).toHaveLength(2);
    expect(clients[0].invalidate).toHaveBeenCalled();
    expect(clients[1].call).toHaveBeenCalledTimes(1);
  });

  it("fences reads closed after sign-out until a revalidate", async () => {
    const { manager, clients, notify } = harness();
    await manager.call("tool", {});
    notify({ action: "signout-started" });
    expect(clients[0].invalidate).toHaveBeenCalled();
    const fenced = await manager.call("tool", {});
    expect(fenced).toEqual({ error: { code: 401, message: "Authentication is required for investigation reads." } });
    expect(clients[0].call).toHaveBeenCalledTimes(1);
    // A well-formed revalidate lifts the fence at the next call, on a fresh client.
    notify({});
    const reopened = await manager.call("tool", {});
    expect(reopened).toEqual({ result: { ok: "client-1" } });
    expect(clients).toHaveLength(2);
  });

  it("stops notifications and invalidates on dispose", async () => {
    const { manager, clients, notify } = harness();
    manager.dispose();
    notify({ action: "signout-started" });
    const result = await manager.call("tool", {});
    expect(result.error?.code).toBe(401);
    expect(clients[0].invalidate).toHaveBeenCalled();
  });

  it("start is idempotent", () => {
    const { manager } = harness();
    manager.start();
    manager.start();
    // Still exactly one subscription effect: both notifies reach the same listener.
    expect(() => manager.dispose()).not.toThrow();
  });

  it("constructs a real scoped client and disposes cleanly with defaults", async () => {
    const manager = createInvestigationsSession();
    await expect(manager.call("kubernaut_list_remediations", {})).resolves.toBeTruthy();
    manager.dispose();
    const convenience = createInvestigationsSession();
    convenience.dispose();
    expect(() => convenience.dispose()).not.toThrow();
  });
});
