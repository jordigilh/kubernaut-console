import { describe, it, expect } from "vitest";
import { findApprovalMessageIndex, hasRenderedApprovalMarker } from "./approval-dedup";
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

// #406: the convergence key is the approval reference MARKER — the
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

describe("hasRenderedApprovalMarker (#295 watchdog-disarm predicate, #406 rekey)", () => {
  it("UT-CONSOLE-406-030: a marker on the live RR's message disarms the watchdog", () => {
    const messages = [agentMessage({ id: "turn-1", rrId: "rr-live", approvalRef: markerOf("rar-1") })];
    expect(hasRenderedApprovalMarker(messages, "rr-live")).toBe(true);
  });

  it("UT-CONSOLE-406-030b: an rrId-less marker in the CURRENT turn (at/after the last user message) is the legitimate disarm — the SSE merge target case", () => {
    const messages = [
      { id: "user-1", role: "user" as const, text: "investigate", timestamp: 1 },
      agentMessage({ id: "turn-1", approvalRef: markerOf("rar-1") }),
    ];
    expect(hasRenderedApprovalMarker(messages, "rr-live")).toBe(true);
  });

  it("UT-CONSOLE-406-031: no live RR (undefined effectiveRrId — restored conversations keep restored ids presentation-only) never disarms", () => {
    const messages = [agentMessage({ id: "turn-1", rrId: "rr-restored", approvalRef: markerOf("rar-1") })];
    expect(hasRenderedApprovalMarker(messages, undefined)).toBe(false);
  });

  it("UT-CONSOLE-406-032: a RESTORED marker never disarms a subsequent live RR's watchdog (review finding 8)", () => {
    // Restored marker whose rrId was never re-observed live: it can never
    // match the new live RR, and its position precedes the first send that
    // established the live RR.
    const messages = [
      agentMessage({ id: "restored-marker", rrId: "rr-old", approvalRef: markerOf("rar-old") }),
      { id: "user-1", role: "user" as const, text: "investigate the new incident", timestamp: 1 },
      agentMessage({ id: "turn-1", rrId: "rr-new" }),
    ];
    expect(hasRenderedApprovalMarker(messages, "rr-new")).toBe(false);
  });

  it("UT-CONSOLE-406-033: a restored RR-ID-LESS marker at the transcript tail never disarms before the first live send (no live RR exists yet)", () => {
    // The dangerous shape: rrId-less marker as the LAST message with no
    // user message after it. Disarm still requires a live effectiveRrId —
    // which only a live stream (a send) establishes, and a send appends a
    // user message AFTER the marker, flipping the corner back to safe.
    const messages = [agentMessage({ id: "restored-tail", approvalRef: markerOf("rar-old") })];
    expect(hasRenderedApprovalMarker(messages, undefined)).toBe(false);
    const afterSend = [
      ...messages,
      { id: "user-1", role: "user" as const, text: "investigate", timestamp: 1 },
      agentMessage({ id: "turn-1", rrId: "rr-new" }),
    ];
    expect(hasRenderedApprovalMarker(afterSend, "rr-new")).toBe(false);
  });

  it("UT-CONSOLE-406-034: a prior LIVE turn's rrId-less marker does not disarm the current turn (stale-marker corner, review round 2)", () => {
    const messages = [
      agentMessage({ id: "turn-1", approvalRef: markerOf("rar-stale") }),
      { id: "user-1", role: "user" as const, text: "fix the new thing", timestamp: 1 },
      agentMessage({ id: "turn-2", rrId: "rr-live" }),
    ];
    expect(hasRenderedApprovalMarker(messages, "rr-live")).toBe(false);
  });
});
