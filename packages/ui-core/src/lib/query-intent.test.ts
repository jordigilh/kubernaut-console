import { describe, it, expect } from "vitest";
import { isInvestigationEngaged, isReadOnlyQuery } from "./query-intent";
import type { ChatMessage } from "../hooks/useChat";

describe("query-intent", () => {
  it("detects read-only alert listing queries", () => {
    expect(isReadOnlyQuery("list active alerts")).toBe(true);
    expect(isReadOnlyQuery("Show me recent incidents in the cluster")).toBe(false);
    expect(isReadOnlyQuery("Investigate the CrashLoopBackOff alert")).toBe(false);
  });

  it("does not treat read-only session as investigation engaged", () => {
    const messages: ChatMessage[] = [
      { id: "1", role: "user", text: "list active alerts", timestamp: 1 },
      { id: "2", role: "agent", text: "", timestamp: 2, rrId: "rr-x", thinking: [{ id: "t", type: "tool_call", text: "..." }] },
    ];
    expect(isInvestigationEngaged(messages)).toBe(false);
  });

  it("treats explicit investigate message as engaged", () => {
    const messages: ChatMessage[] = [
      { id: "1", role: "user", text: "investigate prometheus alert", timestamp: 1 },
    ];
    expect(isInvestigationEngaged(messages)).toBe(true);
  });

  it("treats workflow options as engaged even after read-only opener", () => {
    const messages: ChatMessage[] = [
      { id: "1", role: "user", text: "list active alerts", timestamp: 1 },
      { id: "2", role: "agent", text: "", timestamp: 2, workflowOptions: [{ workflowId: "w1", name: "fix", description: "d" }] },
    ];
    expect(isInvestigationEngaged(messages)).toBe(true);
  });

  // #406: the approval reference MARKER keeps the turn
  // investigation-engaged — the arm was rekeyed from the retired
  // `approvalRequest`; both directions are pinned so a regression (swap
  // back or drop) fails a cell.
  it("UT-CONSOLE-406-050: a marker-bearing agent turn is investigation-engaged", () => {
    const messages: ChatMessage[] = [
      { id: "1", role: "user", text: "list active alerts", timestamp: 1 },
      { id: "2", role: "agent", text: "", timestamp: 2, approvalRef: { ref: "rar-1", source: "live-rar" } },
    ];
    expect(isInvestigationEngaged(messages)).toBe(true);
  });

  it("UT-CONSOLE-406-051: a pre-#406 message carrying only the retired approvalRequest shape is NOT engaged (the arm keys on the marker)", () => {
    const messages = [
      { id: "1", role: "user", text: "list active alerts", timestamp: 1 },
      // Simulated legacy in-memory shape (the ChatMessage type no longer
      // carries it; the cast stands in for a stale runtime object).
      { id: "2", role: "agent", text: "", timestamp: 2, approvalRequest: { name: "rar-1" } },
    ] as unknown as ChatMessage[];
    expect(isInvestigationEngaged(messages)).toBe(false);
  });
});
