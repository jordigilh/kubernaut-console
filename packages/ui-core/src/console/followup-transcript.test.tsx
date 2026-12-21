// #397 — terminal follow-up Q&A transcript projection cells
// (kubernaut#2884 consumption; AU-2/AU-3 reconstructability, CC7.2
// projection parity, AC-6 refusal honesty and fence).

import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { AuditTrailScreen } from "./audit-screen";
import type { AuditEventRecord } from "./audit-screen";
import { FOLLOWUP_EVENT_TYPES, projectFollowupTranscript } from "./followup-transcript";
import { parseConsoleRoute } from "./routes";

const followupEvent = (id: string, type: string, overrides: Partial<AuditEventRecord> = {}): AuditEventRecord => ({
  id, caseId: "case-1", correlationId: "corr-1", version: "1.0",
  time: "2026-02-01T10:00:00Z", phase: "Other", category: "followup", type, action: "followup.qa", outcome: "succeeded",
  actor: { kind: "service", name: "kubernaut-af" }, mcpSessionId: "sess-fu-1",
  ...overrides,
});

describe("UT-CONSOLE-397-020: pairs query/answer by session binding, newest-last, honest unpaired degradation (AU-2/AU-3)", () => {
  it("pairs within one follow-up session and orders oldest-first", () => {
    const read = projectFollowupTranscript([
      followupEvent("evt-a", FOLLOWUP_EVENT_TYPES.answerDelivered, { time: "2026-02-01T10:02:00Z", question: "what changed?", answer: "the deployment scaled to 3", contextAsOf: "2026-02-01T09:55:00Z" }),
      followupEvent("evt-q", FOLLOWUP_EVENT_TYPES.queryReceived, { time: "2026-02-01T10:01:00Z", question: "what changed?" }),
      followupEvent("evt-q2", FOLLOWUP_EVENT_TYPES.queryReceived, { time: "2026-02-01T10:03:00Z", question: "second question", mcpSessionId: "sess-fu-1" }),
    ]);
    expect(read).toEqual({
      status: "ready",
      exchanges: [
        expect.objectContaining({ question: "what changed?", answer: "the deployment scaled to 3", contextAsOf: "2026-02-01T09:55:00Z", anchorEventId: "evt-a", mcpSessionId: "sess-fu-1" }),
        expect.objectContaining({ question: "second question", answerNotRecorded: true, anchorEventId: "evt-q2" }),
      ],
    });
  });

  it("renders behind the auditAccess fence: no grant means forbidden and no transcript rows (AC-6)", () => {
    const events = [
      followupEvent("evt-q", FOLLOWUP_EVENT_TYPES.queryReceived, { question: "what changed?" }),
      followupEvent("evt-a", FOLLOWUP_EVENT_TYPES.answerDelivered, { question: "what changed?", answer: "scaled to 3", time: "2026-02-01T10:02:00Z" }),
    ];
    const route = parseConsoleRoute("/audit", "?correlation=corr-1")!;
    // auditAccess=false (default): fail closed — the transcript is withheld.
    const { unmount } = render(<AuditTrailScreen route={route} read={{ status: "ready", lifecycle: { correlationId: "corr-1", caseId: "case-1", events } }} />);
    expect(screen.getByText(/Access denied/)).toBeVisible();
    expect(screen.queryByRole("region", { name: "Terminal follow-up Q&A" })).not.toBeInTheDocument();
    unmount();
    cleanup();
    // auditAccess=true: the transcript renders.
    render(<AuditTrailScreen route={route} auditAccess read={{ status: "ready", lifecycle: { correlationId: "corr-1", caseId: "case-1", events } }} />);
    expect(screen.getByRole("region", { name: "Terminal follow-up Q&A" })).toBeVisible();
    expect(screen.getByText("Answer: scaled to 3")).toBeVisible();
    // The pair resolved: no answer-not-recorded degradation renders.
    expect(screen.queryByText(/answer was not recorded/)).not.toBeInTheDocument();
  });

  it("an unpaired question renders the honest answer-not-recorded degradation, never a fabricated answer", () => {
    const read = projectFollowupTranscript([
      followupEvent("evt-q", FOLLOWUP_EVENT_TYPES.queryReceived, { question: "orphan question", mcpSessionId: "sess-gone" }),
    ]);
    expect(read.status).toBe("ready");
    if (read.status !== "ready") return;
    expect(read.exchanges).toHaveLength(1);
    expect(read.exchanges[0]).toMatchObject({ question: "orphan question", answerNotRecorded: true });
    expect(read.exchanges[0].answer).toBeUndefined();
  });
});

describe("UT-CONSOLE-397-021: out-of-scope refusals render as refusals with their reason (AC-6 honesty)", () => {
  it("projects a refused exchange carrying the recorded reason and as-of context", () => {
    const read = projectFollowupTranscript([
      followupEvent("evt-q", FOLLOWUP_EVENT_TYPES.queryReceived, { question: "can you restart prod?", time: "2026-02-01T10:01:00Z" }),
      followupEvent("evt-r", FOLLOWUP_EVENT_TYPES.outOfScopeRefused, { question: "can you restart prod?", refusalReason: "OUT_OF_SCOPE: live mutation is outside the recorded as-of-terminal context", time: "2026-02-01T10:02:00Z" }),
    ]);
    expect(read).toEqual({
      status: "ready",
      exchanges: [expect.objectContaining({ question: "can you restart prod?", refused: true, refusalReason: expect.stringContaining("OUT_OF_SCOPE"), anchorEventId: "evt-r" })],
    });
  });

  it("renders the refusal on the screen, not as an answer", () => {
    const events = [
      followupEvent("evt-r", FOLLOWUP_EVENT_TYPES.outOfScopeRefused, { question: "can you restart prod?", refusalReason: "outside the recorded context" }),
    ];
    render(<AuditTrailScreen route={parseConsoleRoute("/audit", "?correlation=corr-1")!} auditAccess read={{ status: "ready", lifecycle: { correlationId: "corr-1", caseId: "case-1", events } }} />);
    expect(screen.getByText(/Refused: outside the recorded context/)).toBeVisible();
    expect(screen.queryByText(/^Answer:/)).not.toBeInTheDocument();
  });
});

describe("UT-CONSOLE-397-022: a read without the Q&A payload columns fails closed to the version-skew note", () => {
  it("degrades with the kubernaut#2899 note when followup events carry no content columns", () => {
    // Pre-extension #2749 wire: the typed event rows exist but the payload
    // columns were never projected (auditlifecycle/service.go projectEvent).
    const read = projectFollowupTranscript([
      followupEvent("evt-q", FOLLOWUP_EVENT_TYPES.queryReceived),
      followupEvent("evt-a", FOLLOWUP_EVENT_TYPES.answerDelivered),
    ]);
    expect(read).toMatchObject({ status: "degraded", followupEventCount: 2 });
    if (read.status !== "degraded") return;
    expect(read.message).toContain("not carried by this audit read");
    expect(read.message).toContain("kubernaut#2899");
    expect(read.message).toContain("apifronted.followup.*");
  });

  it("renders the degraded note on the screen with the event count (never a fabricated transcript)", () => {
    const events = [followupEvent("evt-q", FOLLOWUP_EVENT_TYPES.queryReceived)];
    render(<AuditTrailScreen route={parseConsoleRoute("/audit", "?correlation=corr-1")!} auditAccess read={{ status: "ready", lifecycle: { correlationId: "corr-1", caseId: "case-1", events } }} />);
    expect(screen.getByText(/not carried by this audit read yet/)).toBeVisible();
    expect(screen.getByText(/1 follow-up session events are on record/)).toBeVisible();
    expect(screen.queryByText(/^Question:/)).not.toBeInTheDocument();
  });

  it("absent when the lifecycle carries no follow-up events at all", () => {
    expect(projectFollowupTranscript([
      followupEvent("evt-q", "apifronted.mcp.session_started"),
    ])).toEqual({ status: "absent" });
    expect(projectFollowupTranscript([])).toEqual({ status: "absent" });
  });
});

describe("UT-CONSOLE-397-024: projection-level dedup of re-served event ids (insert-induced re-serve)", () => {
  it("a re-served event id projects exactly one exchange", () => {
    const query = followupEvent("evt-q", FOLLOWUP_EVENT_TYPES.queryReceived, { question: "what changed?" });
    const answer = followupEvent("evt-a", FOLLOWUP_EVENT_TYPES.answerDelivered, { question: "what changed?", answer: "scaled to 3", time: "2026-02-01T10:02:00Z" });
    const read = projectFollowupTranscript([query, answer, { ...query }, { ...answer }]);
    expect(read).toEqual({
      status: "ready",
      exchanges: [expect.objectContaining({ anchorEventId: "evt-a", answer: "scaled to 3" })],
    });
  });

  it("session lifecycle events (started/disposed) never project as exchanges (all five types in one lifecycle)", () => {
    const read = projectFollowupTranscript([
      followupEvent("evt-s", FOLLOWUP_EVENT_TYPES.sessionStarted, { time: "2026-02-01T10:00:00Z", mcpSessionId: "sess-fu-1" }),
      followupEvent("evt-q", FOLLOWUP_EVENT_TYPES.queryReceived, { question: "what changed?", time: "2026-02-01T10:01:00Z" }),
      followupEvent("evt-a", FOLLOWUP_EVENT_TYPES.answerDelivered, { question: "what changed?", answer: "scaled to 3", contextAsOf: "2026-02-01T09:55:00Z", time: "2026-02-01T10:02:00Z" }),
      followupEvent("evt-q2", FOLLOWUP_EVENT_TYPES.queryReceived, { question: "can you restart prod?", mcpSessionId: "sess-fu-1", time: "2026-02-01T10:03:00Z" }),
      followupEvent("evt-r", FOLLOWUP_EVENT_TYPES.outOfScopeRefused, { question: "can you restart prod?", refusalReason: "live mutation refused", time: "2026-02-01T10:04:00Z" }),
      followupEvent("evt-d", FOLLOWUP_EVENT_TYPES.sessionDisposed, { time: "2026-02-01T10:05:00Z" }),
    ]);
    expect(read).toEqual({
      status: "ready",
      exchanges: [
        expect.objectContaining({ anchorEventId: "evt-a", answer: "scaled to 3" }),
        expect.objectContaining({ anchorEventId: "evt-r", refused: true, refusalReason: "live mutation refused" }),
      ],
    });
  });

  it("fallback arms: an answer/refusal carrying no question or session id inherits them from its paired query; a missing refusal_reason falls back to the event reason", () => {
    const read = projectFollowupTranscript([
      followupEvent("evt-q", FOLLOWUP_EVENT_TYPES.queryReceived, { question: "inherited question?", mcpSessionId: "sess-inherit", time: "2026-02-01T10:01:00Z" }),
      // The answer carries NEITHER question nor mcp_session_id: both come
      // from the paired query event.
      followupEvent("evt-a", FOLLOWUP_EVENT_TYPES.answerDelivered, { question: undefined, mcpSessionId: undefined, answer: "inherited answer", time: "2026-02-01T10:02:00Z" }),
      followupEvent("evt-q2", FOLLOWUP_EVENT_TYPES.queryReceived, { question: "why refused?", mcpSessionId: "sess-inherit", time: "2026-02-01T10:03:00Z" }),
      // refusal_reason absent on the event: falls back to the generic
      // reason column (refusalReason ?? event.reason).
      followupEvent("evt-r", FOLLOWUP_EVENT_TYPES.outOfScopeRefused, { question: undefined, mcpSessionId: undefined, refusalReason: undefined, reason: "recorded reason", time: "2026-02-01T10:04:00Z" }),
    ]);
    expect(read).toEqual({
      status: "ready",
      exchanges: [
        expect.objectContaining({ question: "inherited question?", answer: "inherited answer", mcpSessionId: "sess-inherit" }),
        expect.objectContaining({ question: "why refused?", refused: true, refusalReason: "recorded reason", mcpSessionId: "sess-inherit" }),
      ],
    });
  });
});

afterEach(() => cleanup());
