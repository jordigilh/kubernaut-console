// Business-level tests for the investigations auth-lifecycle fence (#171).
//
// Control objective (FedRAMP AC-6 / OWASP ASVS V4.1, presentation adjunct):
// after a signout-started notification, every investigation read fails
// closed as forbidden regardless of page navigation or remounts, until a
// well-formed revalidate re-establishes the session. Malformed cross-tab
// payloads neither latch nor unlatch the fence.

import { afterEach, describe, expect, it, vi } from "vitest";

/** BroadcastChannel delivery is a macrotask; flush it before asserting. */
async function flush(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 0));
}
import { fenceInvestigationsReadService } from "./investigations-auth-fence";
import { notifyAuthLifecycleChanged } from "./auth-notifications";
import type { InvestigationsReadService } from "../console/investigations-page";

function harness() {
  const inner: InvestigationsReadService = {
    readList: vi.fn().mockResolvedValue({ status: "ready" as const }),
    readCase: vi.fn().mockResolvedValue({ status: "ready" as const }),
    readWorkspace: vi.fn().mockResolvedValue({ status: "ready" as const }),
  };
  const fenced = fenceInvestigationsReadService(inner);
  return { inner, fenced };
}

describe("UT-CONSOLE-171-120: auth-lifecycle fence", () => {
  afterEach(async () => {
    // Re-establish an authenticated baseline between tests.
    notifyAuthLifecycleChanged();
    await flush();
  });

  it("delegates reads to the wrapped service while authenticated", async () => {
    const { inner, fenced } = harness();
    expect((await fenced.readList()).status).toBe("ready");
    expect((await fenced.readCase("rr-1")).status).toBe("ready");
    expect((await fenced.readWorkspace("rr-1")).status).toBe("ready");
    expect(inner.readList).toHaveBeenCalledTimes(1);
    fenced.dispose();
  });

  it("fails every read closed as forbidden after sign-out, until a revalidate", async () => {
    const { inner, fenced } = harness();
    notifyAuthLifecycleChanged("signout-started");
    await flush();
    for (const read of [() => fenced.readList(), () => fenced.readCase("rr-1"), () => fenced.readWorkspace("rr-1")]) {
      const result = await read();
      expect(result.status).toBe("forbidden");
      expect(result.message).toContain("Authentication is required");
    }
    expect(inner.readList).not.toHaveBeenCalled();
    // A well-formed revalidate re-establishes the session.
    notifyAuthLifecycleChanged();
    await flush();
    expect((await fenced.readList()).status).toBe("ready");
    fenced.dispose();
  });

  it("ignores malformed cross-tab payloads: no latch, no unlatch", async () => {
    const { fenced } = harness();
    window.dispatchEvent(new StorageEvent("storage", { key: "kubernaut-console-auth-notification", newValue: "not json" }));
    await flush();
    expect((await fenced.readList()).status).toBe("ready");
    notifyAuthLifecycleChanged("signout-started");
    await flush();
    window.dispatchEvent(new StorageEvent("storage", { key: "kubernaut-console-auth-notification", newValue: "not json" }));
    await flush();
    const stillDenied = await fenced.readCase("rr-1");
    expect(stillDenied.status).toBe("forbidden");
    fenced.dispose();
  });
});
