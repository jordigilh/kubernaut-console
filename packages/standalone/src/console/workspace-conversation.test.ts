import { describe, expect, it } from "vitest";
import { qualifiedWorkspaceConversationHost } from "./workspace-conversation";
import { bindingQualifiesRoute } from "@kubernaut/ui-core";

// #238 (residual): the standalone host's qualified per-case conversation
// binding. The console side validates shape fail-closed (chat-surface.tsx);
// these tests pin the HOST's qualification rules: verified principal AND
// verified server session AND deployment source, never fabricated.
// Control objectives: AC-6/AC-12 (presentation is not authorization; a
// binding asserts scope only), SOC 2 CC6.1/CC6.3 (logical access
// presentation follows the verified session), OWASP ASVS V4 (access
// control — never a cross-case binding), V14 (no untrusted config/values
// enter the scope).

const qualified = (): { principalKey: string; authSession: string } => ({
  principalKey: "https://dex\u0000sub-op-b",
  authSession: "sid-1",
});

describe("qualifiedWorkspaceConversationHost", () => {
  it("UT-CONSOLE-238-070: qualifies the exact requested case under the verified session scope", () => {
    const host = qualifiedWorkspaceConversationHost(qualified());
    expect(host).toBeDefined();
    const binding = host!.resolveBinding("rr-1");
    expect(binding).toBeDefined();
    expect(binding!.rrId).toBe("rr-1");
    expect(binding!.scope.principal).toBe("https://dex\u0000sub-op-b");
    expect(binding!.scope.session).toBe("sid-1");
    expect(binding!.scope.source).toBe(window.location.origin);
    // The driver token names the per-case workspace relationship — a
    // provenance label, never a driver lease claim (O02).
    expect(binding!.scope.driver).toBe("investigations.workspace:rr-1");
    // The produced binding passes the console's own fail-closed validator.
    expect(bindingQualifiesRoute(binding, "rr-1")).toBe(true);
  });

  it("UT-CONSOLE-238-071: echoes each requested case verbatim — never a cross-case binding", () => {
    const host = qualifiedWorkspaceConversationHost(qualified())!;
    const a = host.resolveBinding("rr-a");
    const b = host.resolveBinding("rr-b");
    expect(a?.rrId).toBe("rr-a");
    expect(b?.rrId).toBe("rr-b");
    expect(bindingQualifiesRoute(a, "rr-b")).toBe(false);
    expect(bindingQualifiesRoute(b, "rr-a")).toBe(false);
  });

  it("UT-CONSOLE-238-072: fails closed for blank case ids", () => {
    const host = qualifiedWorkspaceConversationHost(qualified())!;
    expect(host.resolveBinding("")).toBeUndefined();
    expect(host.resolveBinding("   ")).toBeUndefined();
  });

  it("UT-CONSOLE-238-073: no verified principal ⇒ no host (honest note, never fabricated)", () => {
    expect(qualifiedWorkspaceConversationHost({ principalKey: null, authSession: "sid-1" })).toBeUndefined();
    expect(qualifiedWorkspaceConversationHost({ principalKey: "", authSession: "sid-1" })).toBeUndefined();
    expect(qualifiedWorkspaceConversationHost({ principalKey: "   ", authSession: "sid-1" })).toBeUndefined();
  });

  it("UT-CONSOLE-238-074: no verified server session ⇒ no host (mock/local-dev/live-e2e lanes stay honest)", () => {
    // The mock-user, local-dev and live-e2e identities carry no server
    // session id; a binding must not invent one (G1: never fabricated).
    expect(qualifiedWorkspaceConversationHost({ principalKey: "mock:dev-user", authSession: null })).toBeUndefined();
    expect(qualifiedWorkspaceConversationHost({ principalKey: "iss\u0000sub", authSession: "" })).toBeUndefined();
    expect(qualifiedWorkspaceConversationHost({ principalKey: "iss\u0000sub", authSession: "  " })).toBeUndefined();
  });

  it("UT-CONSOLE-238-075: the resolver is stable and side-effect-free", () => {
    const host = qualifiedWorkspaceConversationHost(qualified())!;
    const again = qualifiedWorkspaceConversationHost(qualified());
    // Same verified state ⇒ same contract shape; repeated resolution returns
    // equal bindings (structural validation, not identity, is what the
    // console consumes) and never sends, cancels or reconnects anything.
    expect(again).toBeDefined();
    expect(host.resolveBinding("rr-1")).toEqual(again!.resolveBinding("rr-1"));
    expect(host.resolveBinding("rr-1")).toEqual(host.resolveBinding("rr-1"));
  });

  it("UT-CONSOLE-238-085: an opaque (sandboxed-iframe) origin string never qualifies as source provenance", () => {
    // window.location.origin is the literal "null" in a sandboxed iframe
    // without allow-same-origin: a label naming no deployment must fail
    // closed like an absent origin — never a fabricated source (review
    // loop 2 NIT; the oauth2-proxy verification cannot complete there
    // anyway, so this pins the factory's honesty, not a runtime path).
    // Supplied through the state.origin seam — jsdom's location.origin is
    // non-configurable and cannot be spied.
    expect(qualifiedWorkspaceConversationHost({ ...qualified(), origin: "null" })).toBeUndefined();
    expect(qualifiedWorkspaceConversationHost({ ...qualified(), origin: "" })).toBeUndefined();
  });
});
