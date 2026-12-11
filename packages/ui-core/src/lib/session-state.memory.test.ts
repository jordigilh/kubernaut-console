import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { createPageChatSession } from "./page-chat-session";
import { isWorkflowResolved, loadPersistedPhase, markWorkflowResolved, savePersistedPhase, type ChatStorage } from "./session-state";

const ID = "11111111-1111-4111-8111-111111111111";

/**
 * #294 (ADR-011): residual data in the retired tab-global sessionStorage
 * keys is never read by the production owner seam — the page-memory session
 * starts empty and stays isolated from browser storage.
 */
const RETIRED_KEY_FIXTURES: Record<string, string> = {
  "kubernaut-console-messages": JSON.stringify([{ id: "old", role: "user", text: "private incident details", timestamp: 1 }]),
  "kubernaut-console-context": "old-context",
  "kubernaut-pending-context": JSON.stringify(["old investigation"]),
  "kubernaut-console-phase": "complete",
  "kubernaut-console-workflow-resolved": JSON.stringify(["legacy-rr"]),
};

beforeEach(() => {
  sessionStorage.clear();
  for (const [key, value] of Object.entries(RETIRED_KEY_FIXTURES)) sessionStorage.setItem(key, value);
});
afterEach(() => { vi.restoreAllMocks(); });

describe("session-state page-memory isolation (#294 retirement)", () => {
  it("UT-CONSOLE-170-005: phase and workflow decisions stay with their owner", () => {
    const a = createPageChatSession(() => ID);
    const b = createPageChatSession(() => ID);
    expect(loadPersistedPhase(a.storage)).toBeUndefined();
    expect(isWorkflowResolved("legacy-rr", a.storage)).toBe(false);
    savePersistedPhase("decision", a.storage);
    markWorkflowResolved("rr-a", a.storage);
    expect(loadPersistedPhase(a.storage)).toBe("decision");
    expect(isWorkflowResolved("rr-a", a.storage)).toBe(true);
    expect(isWorkflowResolved("rr-a", b.storage)).toBe(false);
    expect(isWorkflowResolved(undefined, a.storage)).toBe(false);

    savePersistedPhase(undefined, a.storage);
    expect(loadPersistedPhase(a.storage)).toBeUndefined();
    // The owner reset (not a legacy sweep) clears the workflow latch.
    a.clearConversation();
    expect(isWorkflowResolved("rr-a", a.storage)).toBe(false);
  });

  it("UT-CONSOLE-170-006: denied or malformed owner storage never falls back to legacy state", () => {
    const browserGet = vi.spyOn(Storage.prototype, "getItem");
    const browserSet = vi.spyOn(Storage.prototype, "setItem");
    const browserRemove = vi.spyOn(Storage.prototype, "removeItem");
    const denied: ChatStorage = {
      getItem: () => { throw new Error("denied"); },
      setItem: () => { throw new Error("denied"); },
      removeItem: () => { throw new Error("denied"); },
    };
    expect(loadPersistedPhase(denied)).toBeUndefined();
    expect(isWorkflowResolved("legacy-rr", denied)).toBe(false);
    expect(() => savePersistedPhase("decision", denied)).not.toThrow();
    expect(() => savePersistedPhase(undefined, denied)).not.toThrow();
    expect(() => markWorkflowResolved("rr-a", denied)).not.toThrow();
    const malformed: ChatStorage = { ...denied, getItem: () => "not JSON" };
    expect(isWorkflowResolved("legacy-rr", malformed)).toBe(false);
    expect(browserGet).not.toHaveBeenCalled();
    expect(browserSet).not.toHaveBeenCalled();
    expect(browserRemove).not.toHaveBeenCalled();
  });

  it("UT-294-001: the retired tab-global keys keep their residual values (no reader, no writer)", () => {
    const session = createPageChatSession();
    savePersistedPhase("decision", session.storage);
    markWorkflowResolved("rr-a", session.storage);
    session.clearConversation();
    for (const [key, value] of Object.entries(RETIRED_KEY_FIXTURES)) {
      expect(sessionStorage.getItem(key)).toBe(value);
    }
  });
});
