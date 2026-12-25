import { describe, it, expect } from "vitest";
import {
  applyApprovalMarkerWrite,
  applyApprovalResolutionWrite,
  findApprovalMessageIndex,
  hasRenderedApprovalMarker,
} from "./approval-dedup";
import type { ApprovalResolution, ChatMessage } from "../hooks/useChat";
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

// The RESTORED-corner cells use the session-approval-ref
// source — restored markers are what those cells claim to exercise.
function restoredMarkerOf(ref: string): ApprovalRefMarker {
  return { ref, source: "session-approval-ref" };
}

// One shared resolution factory (module level — the three describe-local
// copies had drifted into identical duplication).
const resolution = (name: string, decision: "Approved" | "Rejected" = "Approved"): ApprovalResolution =>
  ({ name, decision, decidedBy: "reviewer@acme.com" });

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

  it("UT-CONSOLE-406-032: a RESTORED marker never disarms a subsequent live RR's watchdog (owner-ruled adjacency residual corner)", () => {
    // Restored marker whose rrId was never re-observed live: it can never
    // match the new live RR, and its position precedes the first send that
    // established the live RR.
    const messages = [
      agentMessage({ id: "restored-marker", rrId: "rr-old", approvalRef: restoredMarkerOf("rar-old") }),
      { id: "user-1", role: "user" as const, text: "investigate the new incident", timestamp: 1 },
      agentMessage({ id: "turn-1", rrId: "rr-new" }),
    ];
    expect(hasRenderedApprovalMarker(messages, "rr-new")).toBe(false);
  });

  it("UT-CONSOLE-406-033: a restored RR-ID-LESS marker at the transcript tail never disarms before the first live send (no live RR exists yet)", () => {
    // The dangerous shape: an rrId-less marker as the LAST message with
    // no user message after it. The rrId-less arm cannot fire because a
    // live effectiveRrId only exists after a send, and a send appends a
    // user message AFTER the marker — flipping this corner back to safe
    // in every reachable ordering. The no-live-RR guard (first arm) makes
    // the pre-send state determinately safe too.
    const messages = [agentMessage({ id: "restored-tail", approvalRef: restoredMarkerOf("rar-old") })];
    expect(hasRenderedApprovalMarker(messages, undefined)).toBe(false);
    const afterSend = [
      ...messages,
      { id: "user-1", role: "user" as const, text: "investigate", timestamp: 1 },
      agentMessage({ id: "turn-1", rrId: "rr-new" }),
    ];
    expect(hasRenderedApprovalMarker(afterSend, "rr-new")).toBe(false);
  });

  it("UT-CONSOLE-406-035: a transcript with NO user message never disarms via the rrId-less arm (the `i >= -1` degeneracy corner)", () => {
    // Contrived shape (a marker with no turn on record): the rrId-less
    // arm requires an existing user turn; a live RR without one cannot
    // exist (a send both appends the user message and establishes the
    // RR), so this guard is pure fail-closed hardening.
    const messages = [agentMessage({ id: "orphan-marker", approvalRef: markerOf("rar-orphan") })];
    expect(hasRenderedApprovalMarker(messages, "rr-live")).toBe(false);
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

describe("applyApprovalMarkerWrite (#406 REFACTOR — the skip/converge/guard/append ladder)", () => {
  const write = (messages: ChatMessage[], rarName: string, agentMsgId = "turn-1", appendRrId?: string) =>
    applyApprovalMarkerWrite(messages, { rarName, agentMsgId, appendRrId });

  it("UT-CONSOLE-406-060: IDEMPOTENT — an existing marker for this RAR anywhere is a no-op (same array reference)", () => {
    const messages = [agentMessage({ id: "approval-rar-1", approvalRef: markerOf("rar-1") })];
    expect(write(messages, "rar-1")).toBe(messages);
  });

  it("UT-CONSOLE-406-061: RESOLUTION-FIRST convergence — the marker lands on the message carrying this RAR's resolution", () => {
    const messages = [agentMessage({ id: "turn-1", approvalResolution: { name: "rar-1", decision: "Approved" } })];
    const out = write(messages, "rar-1");
    expect(out[0].approvalRef).toEqual({ ref: "rar-1", source: "live-rar" });
    expect(out[0].approvalResolution?.decision).toBe("Approved");
  });

  it("UT-CONSOLE-406-062: never clobbers a DIFFERENT RAR's marker on the active message — appends this RAR's marker with the live RR identity", () => {
    const messages = [agentMessage({ id: "turn-1", approvalRef: markerOf("rar-other") })];
    const out = write(messages, "rar-1", "turn-1", "rr-live");
    expect(out).toHaveLength(2);
    expect(out[0].approvalRef?.ref).toBe("rar-other");
    expect(out[1]).toMatchObject({ id: "approval-rar-1", rrId: "rr-live", approvalRef: { ref: "rar-1", source: "live-rar" } });
  });

  it("UT-CONSOLE-406-063: active-message stamp when the turn message is marker-free", () => {
    const messages = [agentMessage({ id: "turn-1" })];
    const out = write(messages, "rar-1");
    expect(out).toHaveLength(1);
    expect(out[0].approvalRef).toEqual({ ref: "rar-1", source: "live-rar" });
  });
});

describe("applyApprovalResolutionWrite (#406 REFACTOR — the host-guard/append ladder)", () => {
  const write = (messages: ChatMessage[], res: ApprovalResolution, agentMsgId = "turn-1") =>
    applyApprovalResolutionWrite(messages, agentMsgId, res);
  it("UT-CONSOLE-406-064: converges onto the marker message", () => {
    const messages = [agentMessage({ id: "approval-rar-1", approvalRef: markerOf("rar-1") })];
    const out = write(messages, resolution("rar-1"));
    expect(out[0].approvalResolution?.decision).toBe("Approved");
  });

  it("UT-CONSOLE-406-065: never clobbers a DIFFERENT RAR's resolution on the marker message — appends a dedicated resolution message", () => {
    const messages = [agentMessage({ id: "approval-rar-1", approvalRef: markerOf("rar-1"), approvalResolution: resolution("rar-other") })];
    const out = write(messages, resolution("rar-1"));
    expect(out).toHaveLength(2);
    expect(out[0].approvalResolution?.name).toBe("rar-other");
    expect(out[1]).toMatchObject({ id: "approval-resolution-rar-1", approvalResolution: { name: "rar-1" } });
  });

  it("UT-CONSOLE-406-066: falls back to the active message when no marker exists (pre-#406 behavior)", () => {
    const messages = [agentMessage({ id: "turn-1" })];
    const out = write(messages, resolution("rar-1"));
    expect(out).toHaveLength(1);
    expect(out[0].approvalResolution?.name).toBe("rar-1");
  });

  it("UT-CONSOLE-406-067: never clobbers a different RAR's resolution on the ACTIVE message either", () => {
    const messages = [agentMessage({ id: "turn-1", approvalResolution: resolution("rar-other") })];
    const out = write(messages, resolution("rar-1"));
    expect(out).toHaveLength(2);
    expect(out[0].approvalResolution?.name).toBe("rar-other");
    expect(out[1].approvalResolution?.name).toBe("rar-1");
  });
});

describe("applyApprovalMarkerWrite — status-path arms", () => {
  it("UT-CONSOLE-406-068: RR-CONVERGE — the status path stamps the rr-bound turn message (the convergence target carries the RR id by construction)", () => {
    const messages = [agentMessage({ id: "turn-1", rrId: "rr-live" })];
    const out = applyApprovalMarkerWrite(messages, { rarName: "rar-1", convergeRrId: "rr-live", appendRrId: "rr-live" });
    expect(out).toHaveLength(1);
    expect(out[0]).toMatchObject({ rrId: "rr-live", approvalRef: { ref: "rar-1", source: "live-rar" } });
  });

  it("UT-CONSOLE-406-069: RESOLUTION-FIRST convergence is shared by the status path — a resolution that arrived before any marker takes the marker (the round-6 MED gap)", () => {
    const messages = [
      agentMessage({ id: "turn-1", rrId: "rr-live", approvalResolution: { name: "rar-1", decision: "Approved" } }),
    ];
    const out = applyApprovalMarkerWrite(messages, { rarName: "rar-1", convergeRrId: "rr-live", appendRrId: "rr-live" });
    expect(out).toHaveLength(1);
    expect(out[0].approvalRef).toEqual({ ref: "rar-1", source: "live-rar" });
    expect(out[0].approvalResolution?.decision).toBe("Approved");
  });

  it("UT-CONSOLE-406-070: a different RAR's marker on the rr-bound message appends this RAR's marker (second approval on the same RR)", () => {
    const messages = [agentMessage({ id: "turn-1", rrId: "rr-live", approvalRef: markerOf("rar-other") })];
    const out = applyApprovalMarkerWrite(messages, { rarName: "rar-1", convergeRrId: "rr-live", appendRrId: "rr-live" });
    expect(out).toHaveLength(2);
    expect(out[1]).toMatchObject({ rrId: "rr-live", approvalRef: { ref: "rar-1" } });
  });
});

describe("applyApprovalResolutionWrite — idempotency and host guards", () => {
  it("UT-CONSOLE-406-071: a re-delivered resolution for this RAR is a same-reference no-op (idempotency parity with the marker write)", () => {
    const messages = [agentMessage({ id: "approval-rar-1", approvalRef: markerOf("rar-1"), approvalResolution: resolution("rar-1") })];
    expect(applyApprovalResolutionWrite(messages, "turn-1", resolution("rar-1"))).toBe(messages);
  });

  it("UT-CONSOLE-406-072: the active-message fallback refuses to pair a resolution with a DIFFERENT RAR's marker — appends a dedicated message", () => {
    const messages = [agentMessage({ id: "turn-1", approvalRef: markerOf("rar-other") })];
    const out = applyApprovalResolutionWrite(messages, "turn-1", resolution("rar-1"));
    expect(out).toHaveLength(2);
    expect(out[0].approvalRef?.ref).toBe("rar-other");
    expect(out[0].approvalResolution).toBeUndefined();
    expect(out[1].approvalResolution?.name).toBe("rar-1");
  });
});

describe("applyApprovalResolutionWrite / applyApprovalMarkerWrite — round-8 boundary probes", () => {
  it("UT-CONSOLE-406-088: arm 2 wins over the active-message stamp — a resolution on a DIFFERENT message than the live turn's keeps the pair together on the resolution's message", () => {
    // The live artifact names its own turn (agentMsgId "turn-active") while
    // the resolution for the same RAR already sits on an earlier message:
    // arm 2 (resolution-first convergence) must stamp the marker onto the
    // RESOLUTION's message (pair stays on one message), never onto the
    // active turn's message.
    const messages = [
      agentMessage({ id: "earlier", approvalResolution: resolution("rar-1") }),
      agentMessage({ id: "turn-active" }),
    ];
    const out = applyApprovalMarkerWrite(messages, { rarName: "rar-1", agentMsgId: "turn-active" });
    expect(out[0].approvalRef).toEqual({ ref: "rar-1", source: "live-rar" });
    expect(out[1].approvalRef).toBeUndefined();
  });

  it("UT-CONSOLE-406-073: a re-delivered resolution that previously took the APPEND arm is a no-op — no duplicate resolution messages", () => {
    const messages = [agentMessage({ id: "turn-1", approvalRef: markerOf("rar-other"), approvalResolution: resolution("rar-other") })];
    const first = applyApprovalResolutionWrite(messages, "turn-1", resolution("rar-1"));
    expect(first).toHaveLength(2);
    // The unpairable resolution landed on its own message; a re-delivery
    // must not append a second copy.
    expect(applyApprovalResolutionWrite(first, "turn-1", resolution("rar-1"))).toBe(first);
  });

  it("UT-CONSOLE-406-074: the marker write prefers the MOST RECENT same-ref resolution message (findLastIndex direction parity)", () => {
    const messages = [
      agentMessage({ id: "old", approvalResolution: resolution("rar-1") }),
      agentMessage({ id: "new", approvalResolution: resolution("rar-1") }),
    ];
    const out = applyApprovalMarkerWrite(messages, { rarName: "rar-1" });
    expect(out[1].approvalRef).toEqual({ ref: "rar-1", source: "live-rar" });
    expect(out[0].approvalRef).toBeUndefined();
  });

  it("UT-CONSOLE-406-075: the resolution write prefers the MOST RECENT marker message (findLastIndex direction parity)", () => {
    const messages = [
      agentMessage({ id: "approval-rar-1-old", approvalRef: markerOf("rar-1") }),
      agentMessage({ id: "approval-rar-1-new", approvalRef: markerOf("rar-1") }),
    ];
    const out = applyApprovalResolutionWrite(messages, "turn-1", resolution("rar-1"));
    expect(out[0].approvalResolution).toBeUndefined();
    expect(out[1].approvalResolution?.name).toBe("rar-1");
  });

  it("UT-CONSOLE-406-076: a snapshot-RESTORED marker with the same ref suppresses the live duplicate (D10 conversation-scoped idempotency)", () => {
    // Realistic restore shape: a live-originated marker saved into the
    // snapshot keeps its original "live-rar" source, and its restored rrId
    // ("rr-old") matches no live RR — the suppression must fire at arm 1
    // BEFORE the converge/stamp arms can match anything (the live write's
    // agentMsgId does not exist in the restored transcript either).
    const messages = [agentMessage({ id: "restored", rrId: "rr-old", approvalRef: markerOf("rar-1") })];
    expect(applyApprovalMarkerWrite(messages, { rarName: "rar-1", agentMsgId: "turn-1" })).toBe(messages);
  });

  it("UT-CONSOLE-406-076b: the suppression is SOURCE-BLIND — a marker with the session-approval-ref source and the same ref also suppresses the live duplicate", () => {
    // The candidate key, never its source, drives idempotency: the source
    // records which read family must verify the candidate (approval-ref.ts)
    // and never grants trust or escapes dedup. Provenance note: the REAL
    // resync seam (approvalRefMarkerFromSessionEventPayload) projects the
    // RR identity as the ref, never a RAR name, so this exact shape cannot
    // be seam-produced — the fixture CONSTRUCTS a same-ref session-source
    // marker to pin the ladder's source-blindness mechanism itself.
    const messages = [agentMessage({ id: "restored", rrId: "rr-old", approvalRef: restoredMarkerOf("rar-1") })];
    expect(applyApprovalMarkerWrite(messages, { rarName: "rar-1", agentMsgId: "turn-1" })).toBe(messages);
  });

  it("UT-CONSOLE-406-077: a re-delivered resolution carrying a DIFFERENT decision for the same RAR name is suppressed — the name is the decision's terminal identity", () => {
    // Server-side a RAR's decision is terminal (kubernaut_approve refuses
    // an already-decided RAR; a new decision arrives under a NEW name), so
    // a differing-decision re-delivery is a stale replay: the transcript
    // keeps the recorded terminal decision and never appends a second
    // resolution message for the same name.
    const messages = [agentMessage({ id: "approval-rar-1", approvalRef: markerOf("rar-1"), approvalResolution: { name: "rar-1", decision: "Rejected", decidedBy: "a@acme.com" } })];
    const replay = { name: "rar-1", decision: "Approved" as const, decidedBy: "b@acme.com" };
    expect(applyApprovalResolutionWrite(messages, "turn-1", replay)).toBe(messages);
  });

  it("UT-CONSOLE-406-078: arm-2 collision — a resolution message already hosting a DIFFERENT RAR's marker does not take this RAR's marker; it appends (the pair splits by necessity)", () => {
    const messages = [agentMessage({ id: "turn-1", approvalRef: markerOf("rar-other"), approvalResolution: { name: "rar-1", decision: "Approved" } })];
    const out = applyApprovalMarkerWrite(messages, { rarName: "rar-1", agentMsgId: "turn-1", appendRrId: "rr-live" });
    expect(out).toHaveLength(2);
    expect(out[0].approvalRef?.ref).toBe("rar-other");
    expect(out[1]).toMatchObject({ id: "approval-rar-1", approvalRef: { ref: "rar-1" } });
  });
});

describe("hasRenderedApprovalMarker — RAR-scoped disarm (the watchdog's side-card gate)", () => {
  it("UT-CONSOLE-406-086: the rarName scope disarms ONLY for the card's own RAR — a sibling RAR's marker does not disarm", () => {
    const messages = [agentMessage({ id: "turn-1", rrId: "rr-live", approvalRef: markerOf("rar-other") })];
    expect(hasRenderedApprovalMarker(messages, "rr-live", "rar-card")).toBe(false);
    expect(hasRenderedApprovalMarker(messages, "rr-live", "rar-other")).toBe(true);
    // Unscoped: the pre-#406 contract (any marker for the RR) — kept for
    // callers that gate on marker presence, not the card.
    expect(hasRenderedApprovalMarker(messages, "rr-live")).toBe(true);
  });
});

