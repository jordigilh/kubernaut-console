import { describe, it, expect, beforeEach, vi } from "vitest";
import {
  clearConsoleSessionState,
  clearSessionState,
  isPastDecisionPhase,
  isWorkflowResolved,
  loadPersistedPhase,
  markWorkflowResolved,
  savePersistedPhase,
} from "./session-state";

describe("session-state", () => {
  beforeEach(() => {
    sessionStorage.clear();
  });

  it("persists and loads phase", () => {
    savePersistedPhase("verifying");
    expect(loadPersistedPhase()).toBe("verifying");
    clearSessionState();
    expect(loadPersistedPhase()).toBeUndefined();
  });

  it("UT-CONSOLE-SESSION-019 [FedRAMP AC-12, SC-7; OWASP ASVS V3.3]: clears authenticated session state and rotates context", () => {
    sessionStorage.setItem("kubernaut-console-messages", JSON.stringify([
      { id: "old-message", role: "user", text: "private incident details", timestamp: 1 },
    ]));
    sessionStorage.setItem("kubernaut-pending-context", JSON.stringify(["old investigation"]));
    sessionStorage.setItem("kubernaut-console-context", "old-context");
    savePersistedPhase("complete");
    markWorkflowResolved("rr-old");

    const freshContext = clearConsoleSessionState();

    expect(sessionStorage.getItem("kubernaut-console-messages")).toBeNull();
    expect(sessionStorage.getItem("kubernaut-pending-context")).toBeNull();
    expect(loadPersistedPhase()).toBeUndefined();
    expect(isWorkflowResolved("rr-old")).toBe(false);
    expect(freshContext).not.toBe("old-context");
    expect(sessionStorage.getItem("kubernaut-console-context")).toBe(freshContext);
    expect(freshContext).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i,
    );
  });

  it("Console #168: rejects cleanup when storage silently retains private messages", () => {
    sessionStorage.setItem("kubernaut-console-messages", "private previous session");
    const remove = vi.spyOn(Storage.prototype, "removeItem").mockImplementation(() => {});
    try {
      expect(() => clearConsoleSessionState()).toThrow();
    } finally {
      remove.mockRestore();
    }
  });

  it("tracks workflow resolved per rrId", () => {
    markWorkflowResolved("rr-abc");
    expect(isWorkflowResolved("rr-abc")).toBe(true);
    expect(isWorkflowResolved("rr-other")).toBe(false);
  });

  it("isPastDecisionPhase excludes investigation and decision", () => {
    expect(isPastDecisionPhase("investigation")).toBe(false);
    expect(isPastDecisionPhase("decision")).toBe(false);
    expect(isPastDecisionPhase("remediation")).toBe(true);
    expect(isPastDecisionPhase("verifying")).toBe(true);
  });

  // SI-10 / ASVS V5.5: sessionStorage is browser-tamperable; persisted
  // values must be validated before flowing into phase-gating logic.
  it("rejects a tampered phase string instead of casting it through", () => {
    sessionStorage.setItem("kubernaut-console-phase", "<script>alert(1)</script>");
    expect(loadPersistedPhase()).toBeUndefined();
  });

  it("rejects a non-array workflow-resolved payload", () => {
    sessionStorage.setItem("kubernaut-console-workflow-resolved", '{"rr":"not-a-list"}');
    expect(isWorkflowResolved("rr")).toBe(false);
  });

  it("filters non-string entries from a tampered workflow-resolved payload", () => {
    sessionStorage.setItem("kubernaut-console-workflow-resolved", JSON.stringify(["rr-ok", 42, null]));
    expect(isWorkflowResolved("rr-ok")).toBe(true);
    expect(isWorkflowResolved("42")).toBe(false);
  });
});
