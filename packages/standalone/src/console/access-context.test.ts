// Business-level tests for the #173 standalone access-context reader.
//
// Control objectives (AC-6 / ASVS 14.4): only the host-verified identity is
// projected (non-credential principal key, session-generation presence —
// never its value); authentication denial and authentication dependency
// failure are distinct safe states; an unexpected failure fails closed to
// unavailable; no unverified data is ever returned.

import { describe, expect, it, vi } from "vitest";
import { createAccessContextReader } from "./access-context";
import { AuthenticationRequiredError, AuthenticationSupersededError, AuthenticationUnavailableError, type KubernautUser } from "@kubernaut/ui-core";

const verifiedUser = { name: "Alice", email: "alice@example.com", initials: "A", principalKey: "iss\u0000sub" };

describe("UT-CONSOLE-173-ACCESS-READER: standalone access-context reader", () => {
  it("projects the verified principal and session-generation presence, never the value", async () => {
    const getUser = vi.fn().mockResolvedValue({ ...verifiedUser, authSession: "sid-value" });
    const outcome = await createAccessContextReader({ getUser })();
    expect(outcome).toEqual({
      status: "ready",
      data: { principalKey: "iss\u0000sub", authSessionRecorded: true, displayName: "Alice", email: "alice@example.com" },
    });
    expect(JSON.stringify(outcome)).not.toContain("sid-value");
  });

  it("keeps an absent session generation honest", async () => {
    const getUser = vi.fn().mockResolvedValue(verifiedUser);
    const outcome = await createAccessContextReader({ getUser })();
    expect(outcome.status).toBe("ready");
    expect(outcome.data?.authSessionRecorded).toBe(false);
  });

  it("maps an authentication denial to the distinct forbidden state", async () => {
    const getUser = vi.fn().mockRejectedValue(new AuthenticationRequiredError());
    const outcome = await createAccessContextReader({ getUser })();
    expect(outcome).toEqual({ status: "forbidden", message: "Authentication is required for the access context." });
  });

  it("maps an identity-source dependency failure to unavailable, not denied", async () => {
    const getUser = vi.fn().mockRejectedValue(new AuthenticationUnavailableError("down"));
    const outcome = await createAccessContextReader({ getUser })();
    expect(outcome).toEqual({ status: "unavailable", message: "The identity source is temporarily unavailable." });
  });

  it("bounds a stalled identity read so the screen cannot hang, failing closed as unavailable", async () => {
    const getUser = (): Promise<KubernautUser> => new Promise(() => { /* never resolves */ });
    const outcome = await createAccessContextReader({ getUser }, { timeoutMs: 5 })();
    expect(outcome).toEqual({ status: "unavailable", message: "The identity source is temporarily unavailable." });
  });

  it("fails closed to unavailable on superseded and unexpected failures", async () => {
    const superseded = await createAccessContextReader({ getUser: vi.fn().mockRejectedValue(new AuthenticationSupersededError()) })();
    expect(superseded).toEqual({ status: "unavailable", message: "The access context could not be read." });
    const unexpected = await createAccessContextReader({ getUser: vi.fn().mockRejectedValue(new Error("boom")) })();
    expect(unexpected).toEqual({ status: "unavailable", message: "The access context could not be read." });
  });
});
