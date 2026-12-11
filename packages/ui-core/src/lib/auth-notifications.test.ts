import { afterEach, describe, expect, it, vi } from "vitest";
import { notifyAuthLifecycleChanged, subscribeAuthLifecycleNotifications } from "./auth-notifications";

class FakeBroadcastChannel {
  static instances: FakeBroadcastChannel[] = [];
  static throwOnPost = false;
  onmessage: ((event: MessageEvent) => void) | null = null;
  readonly posted: unknown[] = [];

  constructor(readonly name: string) {
    FakeBroadcastChannel.instances.push(this);
  }

  postMessage(message: unknown): void {
    if (FakeBroadcastChannel.throwOnPost) throw new Error("BroadcastChannel unavailable");
    this.posted.push(message);
  }

  close(): void {
    this.onmessage = null;
  }

  emit(data: unknown): void {
    this.onmessage?.({ data } as MessageEvent);
  }
}

describe("cross-tab authentication notifications", () => {
  afterEach(() => {
    FakeBroadcastChannel.instances = [];
    FakeBroadcastChannel.throwOnPost = false;
    vi.unstubAllGlobals();
  });

  // #199: recipients validate the payload shape — a primitive or
  // wrong-typed broadcast payload never triggers a revalidation cycle, and
  // a well-formed-but-unrecognized storage payload stays an opaque prompt
  // (never trusted fields, AC-2/SI-10).
  it("UT-CONSOLE-199-AN-01: non-object and wrong-typed channel payloads are ignored", () => {
    vi.stubGlobal("BroadcastChannel", FakeBroadcastChannel);
    const revalidate = vi.fn();
    const unsubscribe = subscribeAuthLifecycleNotifications(revalidate);

    FakeBroadcastChannel.instances[0].emit("not-an-object");
    FakeBroadcastChannel.instances[0].emit(42);
    FakeBroadcastChannel.instances[0].emit({ type: "some-other-notification" });

    expect(revalidate).not.toHaveBeenCalled();
    unsubscribe();
  });

  it("UT-CONSOLE-199-AN-02: a storage payload that decodes but is not a lifecycle notification stays opaque", () => {
    vi.stubGlobal("BroadcastChannel", FakeBroadcastChannel);
    const revalidate = vi.fn();
    const unsubscribe = subscribeAuthLifecycleNotifications(revalidate);

    window.dispatchEvent(new StorageEvent("storage", {
      key: "kubernaut-console-auth-notification",
      newValue: JSON.stringify({ type: "unrelated" }),
    }));

    expect(revalidate).toHaveBeenCalledExactlyOnceWith(undefined);
    unsubscribe();
  });

  it("UT-CONSOLE-168-026: sends only an opaque lifecycle event", () => {
    vi.stubGlobal("BroadcastChannel", FakeBroadcastChannel);

    notifyAuthLifecycleChanged();

    expect(FakeBroadcastChannel.instances).toHaveLength(1);
    expect(FakeBroadcastChannel.instances[0].posted).toEqual([
      { type: "kubernaut-console-auth-changed" },
    ]);
  });

  it("UT-CONSOLE-168-027: recipients trigger host revalidation without trusting payload fields", () => {
    vi.stubGlobal("BroadcastChannel", FakeBroadcastChannel);
    const revalidate = vi.fn();
    const unsubscribe = subscribeAuthLifecycleNotifications(revalidate);

    FakeBroadcastChannel.instances[0].emit({
      type: "kubernaut-console-auth-changed",
      iss: "attacker-issuer",
      sub: "attacker-subject",
      sid: "attacker-session",
      token: "browser-bearer",
    });

    expect(revalidate).toHaveBeenCalledOnce();
    unsubscribe();
    FakeBroadcastChannel.instances[0].emit({ type: "kubernaut-console-auth-changed" });
    expect(revalidate).toHaveBeenCalledOnce();
  });

  it("UT-CONSOLE-168-040: sign-out notifications carry only an opaque action", () => {
    vi.stubGlobal("BroadcastChannel", FakeBroadcastChannel);

    notifyAuthLifecycleChanged("signout-started");

    expect(FakeBroadcastChannel.instances[0].posted).toEqual([
      { type: "kubernaut-console-auth-changed", action: "signout-started" },
    ]);
  });

  it("UT-CONSOLE-168-041: storage fallback remains active beside BroadcastChannel", () => {
    vi.stubGlobal("BroadcastChannel", FakeBroadcastChannel);
    const revalidate = vi.fn();
    const unsubscribe = subscribeAuthLifecycleNotifications(revalidate);

    window.dispatchEvent(new StorageEvent("storage", {
      key: "kubernaut-console-auth-notification",
      newValue: JSON.stringify({ type: "kubernaut-console-auth-changed", action: "signout-started" }),
    }));

    expect(revalidate).toHaveBeenCalledWith({
      type: "kubernaut-console-auth-changed",
      action: "signout-started",
    });
    unsubscribe();
  });

  it("UT-CONSOLE-168-042: a failing BroadcastChannel post falls back to the storage transport", () => {
    vi.stubGlobal("BroadcastChannel", FakeBroadcastChannel);
    FakeBroadcastChannel.throwOnPost = true;
    const setItem = vi.spyOn(globalThis.localStorage, "setItem");

    notifyAuthLifecycleChanged("signout-started");

    // Same-tab storage writes do not fire the storage event locally, so the
    // fallback is asserted on the write itself: the opaque payload must have
    // gone out through the storage transport.
    expect(setItem).toHaveBeenCalledWith(
      "kubernaut-console-auth-notification",
      expect.stringContaining('"action":"signout-started"'),
    );
    setItem.mockRestore();
  });

  it("UT-CONSOLE-168-043: a subscription whose BroadcastChannel constructor throws degrades to storage events", () => {
    vi.stubGlobal("BroadcastChannel", class {
      constructor() { throw new Error("no channel"); }
    });
    const received = vi.fn();
    const unsubscribe = subscribeAuthLifecycleNotifications(received);

    window.dispatchEvent(new StorageEvent("storage", {
      key: "kubernaut-console-auth-notification",
      newValue: JSON.stringify({ type: "kubernaut-console-auth-changed" }),
    }));
    expect(received).toHaveBeenCalledWith({ type: "kubernaut-console-auth-changed" });

    // A storage event for a different key is ignored.
    received.mockClear();
    window.dispatchEvent(new StorageEvent("storage", { key: "unrelated", newValue: "{}" }));
    expect(received).not.toHaveBeenCalled();
    unsubscribe();
  });

  it("UT-CONSOLE-168-044: an undecodable storage payload still prompts an opaque revalidation", () => {
    vi.stubGlobal("BroadcastChannel", FakeBroadcastChannel);
    const received = vi.fn();
    const unsubscribe = subscribeAuthLifecycleNotifications(received);

    window.dispatchEvent(new StorageEvent("storage", {
      key: "kubernaut-console-auth-notification",
      newValue: "not-json",
    }));
    // The undecodable payload degrades to an argument-less (opaque) prompt.
    expect(received).toHaveBeenCalledTimes(1);
    expect(received.mock.calls[0]).toHaveLength(0);
    unsubscribe();
  });
});
