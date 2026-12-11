import { describe, it, expect, beforeEach } from "vitest";
import type { ChatStorage } from "./session-state";
import {
  isPastDecisionPhase,
  isWorkflowResolved,
  loadPersistedPhase,
  markWorkflowResolved,
  savePersistedPhase,
} from "./session-state";
import { createPageChatSession } from "./page-chat-session";

/**
 * #294 (ADR-011): these helpers latch per-owner state on the in-memory
 * page-memory session seam. The retired tab-global sessionStorage keys
 * (`kubernaut-console-phase`, `kubernaut-console-workflow-resolved`) must
 * have no reader or writer anywhere.
 */
function memoryStorage(): ChatStorage {
  const values = new Map<string, string>();
  return {
    getItem: (key) => values.get(key) ?? null,
    setItem: (key, value) => { values.set(key, value); },
    removeItem: (key) => { values.delete(key); },
  };
}

describe("session-state (page-memory session seam)", () => {
  let storage: ChatStorage;
  beforeEach(() => {
    storage = memoryStorage();
    sessionStorage.clear();
  });

  it("persists and loads phase", () => {
    savePersistedPhase("verifying", storage);
    expect(loadPersistedPhase(storage)).toBe("verifying");
    savePersistedPhase(undefined, storage);
    expect(loadPersistedPhase(storage)).toBeUndefined();
  });

  it("UT-CONSOLE-SESSION-019 [FedRAMP AC-12, SC-7; OWASP ASVS V3.3]: owner reset drops the phase and workflow latches", () => {
    const session = createPageChatSession();
    savePersistedPhase("complete", session.storage);
    markWorkflowResolved("rr-old", session.storage);
    expect(loadPersistedPhase(session.storage)).toBe("complete");
    expect(isWorkflowResolved("rr-old", session.storage)).toBe(true);

    // The owner's "New conversation" reset wipes the whole session seam.
    const fresh = session.clearConversation();
    expect(fresh).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i);
    expect(loadPersistedPhase(session.storage)).toBeUndefined();
    expect(isWorkflowResolved("rr-old", session.storage)).toBe(false);
  });

  it("tracks workflow resolved per rrId", () => {
    markWorkflowResolved("rr-abc", storage);
    expect(isWorkflowResolved("rr-abc", storage)).toBe(true);
    expect(isWorkflowResolved("rr-other", storage)).toBe(false);
  });

  it("isPastDecisionPhase excludes investigation and decision", () => {
    expect(isPastDecisionPhase("investigation")).toBe(false);
    expect(isPastDecisionPhase("decision")).toBe(false);
    expect(isPastDecisionPhase("remediation")).toBe(true);
    expect(isPastDecisionPhase("verifying")).toBe(true);
  });

  // SI-10 / ASVS V5.5: seeded owner state can be malformed; persisted
  // values must be validated before flowing into phase-gating logic.
  it("rejects a tampered phase string instead of casting it through", () => {
    storage.setItem("phase", "<script>alert(1)</script>");
    expect(loadPersistedPhase(storage)).toBeUndefined();
  });

  it("rejects a non-array workflow-resolved payload", () => {
    storage.setItem("workflow-resolved", '{"rr":"not-a-list"}');
    expect(isWorkflowResolved("rr", storage)).toBe(false);
  });

  it("filters non-string entries from a tampered workflow-resolved payload", () => {
    storage.setItem("workflow-resolved", JSON.stringify(["rr-ok", 42, null]));
    expect(isWorkflowResolved("rr-ok", storage)).toBe(true);
    expect(isWorkflowResolved("42", storage)).toBe(false);
  });
});
