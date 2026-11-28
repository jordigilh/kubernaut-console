import { describe, it, expect } from "vitest";
import { maxChatPhase } from "./phase-rank";
import type { ChatMessage } from "../hooks/useChat";

describe("maxChatPhase", () => {
  it("returns the more advanced phase", () => {
    expect(maxChatPhase("investigation", "verifying")).toBe("verifying");
    expect(maxChatPhase("remediation", "investigation")).toBe("remediation");
    expect(maxChatPhase("decision", "remediation")).toBe("remediation");
  });

  it("handles undefined inputs", () => {
    expect(maxChatPhase(undefined, "verifying")).toBe("verifying");
    expect(maxChatPhase("decision", undefined)).toBe("decision");
  });

  it("degrades tampered phase strings to the lowest rank instead of throwing", () => {
    // Runtime-tampered values are not in the rank table; the ?? 0 arms must
    // keep the comparison total instead of producing NaN-driven behavior.
    expect(maxChatPhase("forged" as ChatMessage["phase"], "verifying")).toBe("verifying");
    expect(maxChatPhase("verifying", "forged" as ChatMessage["phase"])).toBe("verifying");
  });
});
