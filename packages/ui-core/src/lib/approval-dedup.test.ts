import { describe, it, expect } from "vitest";
import { findApprovalMessageIndex, matchesRarName } from "./approval-dedup";
import type { ChatMessage } from "../hooks/useChat";
import type { ApprovalRefMarker } from "./approval-ref";

function agentMessage(overrides: Partial<ChatMessage> = {}): ChatMessage {
  return {
    id: "m1",
    role: "agent",
    text: "",
    timestamp: 0,
    ...overrides,
  };
}

// The convergence key is the approval reference MARKER — the
// transcript never carries the approval card itself.
function markerOf(ref: string): ApprovalRefMarker {
  return { ref, source: "live-rar" };
}

describe("findApprovalMessageIndex", () => {
  it("UT-CONSOLE-406-001: same rrId, no marker set yet -> converges onto that message (console#115 race: path B resolves before path A's SSE event lands)", () => {
    const messages = [agentMessage({ id: "turn-1", rrId: "rr-1" })];
    expect(findApprovalMessageIndex(messages, "rr-1", "rar-bare")).toBe(0);
  });

  it("UT-CONSOLE-406-002: same rrId, marker already set with a different name -> still converges onto that message (caller must check the marker before overwriting)", () => {
    const messages = [agentMessage({ id: "turn-1", rrId: "rr-1", approvalRef: markerOf("rar-bare") })];
    expect(findApprovalMessageIndex(messages, "rr-1", "kubernaut-system/rar-bare")).toBe(0);
  });

  it("UT-CONSOLE-406-003: different rrId, same RAR name -> found via the marker's ref fallback", () => {
    const messages = [agentMessage({ id: "turn-1", rrId: "rr-1", approvalRef: markerOf("rar-shared") })];
    expect(findApprovalMessageIndex(messages, "rr-2", "rar-shared")).toBe(0);
  });

  it("UT-CONSOLE-406-004: different rrId, different RAR name -> not found (-1), caller must append", () => {
    const messages = [agentMessage({ id: "turn-1", rrId: "rr-1", approvalRef: markerOf("rar-1") })];
    expect(findApprovalMessageIndex(messages, "rr-2", "rar-2")).toBe(-1);
  });

  it("UT-CONSOLE-406-005: no messages at all -> not found (-1)", () => {
    expect(findApprovalMessageIndex([], "rr-1", "rar-1")).toBe(-1);
  });

  it("UT-CONSOLE-406-006: candidate and existing rrId both undefined, refs differ -> not found (no false-positive convergence)", () => {
    const messages = [agentMessage({ id: "turn-1", rrId: undefined, approvalRef: markerOf("rar-1") })];
    expect(findApprovalMessageIndex(messages, undefined, "rar-2")).toBe(-1);
  });

  it("UT-CONSOLE-406-007: multiple agent messages share rrId (multi-turn conversation about the same RR) -> converges onto the most recent one", () => {
    const messages = [
      agentMessage({ id: "turn-1", rrId: "rr-1" }),
      { id: "user-1", role: "user" as const, text: "fix it", timestamp: 1 },
      agentMessage({ id: "turn-2", rrId: "rr-1" }),
    ];
    expect(findApprovalMessageIndex(messages, "rr-1", "rar-1")).toBe(2);
  });

  it("UT-CONSOLE-406-008: name fallback with a re-armed RAR name (two turns, different rrIds) -> converges onto the newest marker, matching the rrId path's direction", () => {
    const messages = [
      agentMessage({ id: "turn-1", approvalRef: { ref: "rar-shared", source: "live-rar" } }),
      { id: "user-1", role: "user" as const, text: "fix it", timestamp: 1 },
      agentMessage({ id: "turn-2", approvalRef: { ref: "rar-shared", source: "live-rar" } }),
    ];
    expect(findApprovalMessageIndex(messages, undefined, "rar-shared")).toBe(2);
  });
});

describe("matchesRarName (shared status↔card matcher, area-review finding)", () => {
  it("UT-CONSOLE-406-069: matches every canonical spelling pair of the SAME RAR", () => {
    expect(matchesRarName("rar-1", "rar-1")).toBe(true);
    expect(matchesRarName("kubernaut-system/rar-1", "rar-1")).toBe(true);
    expect(matchesRarName("rar-1", "kubernaut-system/rar-1")).toBe(true);
    expect(matchesRarName("kubernaut-system/rar-1", "kubernaut-system/rar-1")).toBe(true);
  });

  it("UT-CONSOLE-406-070: different RARs never match — the suffix must be the whole other operand", () => {
    expect(matchesRarName("rar-1", "rar-2")).toBe(false);
    expect(matchesRarName("kubernaut-system/rar-1", "kubernaut-system/rar-2")).toBe(false);
    expect(matchesRarName("rar-1", "x/rar-12")).toBe(false);
    expect(matchesRarName("kubernaut-system/rar-1", "rar-11")).toBe(false);
  });
});
