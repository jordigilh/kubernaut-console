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

describe("UT-CONSOLE-397-020: pairs query/answer by session binding, oldest-first, honest unpaired degradation (AU-2/AU-3)", () => {
  it("pairs within one follow-up session and orders oldest-first", () => {
    // Grounded round-9: SAME-SECOND mixed precision — the query at
    // "...10:00:00Z" and the answer at "...10:00:00.500Z" differ ONLY in
    // the fraction; a pure string comparator puts ".500Z" BEFORE "Z"
    // ("." < "Z"), making the answer PRECEDE its query — numerically it
    // is AFTER it. A lexicographic byTime regression therefore BREAKS the
    // pairing (the answer becomes ineligible for the query) while the
    // numeric order pairs them: the assertion below discriminates the two
    // (store finding 5: ".500Z sorts lexicographically BEFORE Z").
    const read = projectFollowupTranscript([
      followupEvent("evt-a", FOLLOWUP_EVENT_TYPES.answerDelivered, { time: "2026-02-01T10:00:00.500Z", question: "what changed?", answer: "the deployment scaled to 3", contextAsOf: "2026-02-01T09:55:00Z" }),
      followupEvent("evt-q", FOLLOWUP_EVENT_TYPES.queryReceived, { time: "2026-02-01T10:00:00Z", question: "what changed?" }),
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

  it("Grounded round-10: a single UNPARSEABLE timestamp sorts first and stays pairing-eligible (the -Infinity key semantics)", () => {
    const read = projectFollowupTranscript([
      followupEvent("evt-q", FOLLOWUP_EVENT_TYPES.queryReceived, { time: "not-a-timestamp", question: "what changed?" }),
      followupEvent("evt-a", FOLLOWUP_EVENT_TYPES.answerDelivered, { time: "2026-02-01T10:00:00Z", question: "what changed?", answer: "scaled to 3" }),
    ]);
    expect(read.status).toBe("ready");
    if (read.status !== "ready") return;
    // The unparseable query is pairing-eligible (the -Infinity key sorts
    // first) and pairs with the later answer — never dropped or NaN-leaked.
    expect(read.exchanges).toHaveLength(1);
    expect(read.exchanges[0]).toMatchObject({ question: "what changed?", answer: "scaled to 3" });
  });

  it("Grounded round-11 (O7): an UNPARSEABLE OUTCOME time fails to pair — the full two-sided degradation, never a fabricated order", () => {
    // The malformed answer row is not provably after its query (the
    // timeKey asymmetry note): the answer renders as an orphan exchange
    // and the query degrades to answerNotRecorded.
    const read = projectFollowupTranscript([
      followupEvent("evt-q", FOLLOWUP_EVENT_TYPES.queryReceived, { time: "2026-02-01T10:00:00Z", question: "what changed?" }),
      followupEvent("evt-a", FOLLOWUP_EVENT_TYPES.answerDelivered, { time: "not-a-timestamp", question: undefined, answer: "scaled to 3" }),
    ]);
    expect(read.status).toBe("ready");
    if (read.status !== "ready") return;
    expect(read.exchanges).toHaveLength(2);
    const orphan = read.exchanges.find((e) => e.answer !== undefined);
    expect(orphan).toMatchObject({ answer: "scaled to 3", question: undefined });
    const unanswered = read.exchanges.find((e) => e.answerNotRecorded === true);
    expect(unanswered).toMatchObject({ question: "what changed?" });
  });

  it("Grounded round-10: BOTH-unparseable times fall to the STRING order — no NaN leak, no mutual-eligibility masquerade", () => {
    const read = projectFollowupTranscript([
      followupEvent("evt-a", FOLLOWUP_EVENT_TYPES.answerDelivered, { time: "zzz-answer", question: "what changed?", answer: "scaled to 3" }),
      followupEvent("evt-q", FOLLOWUP_EVENT_TYPES.queryReceived, { time: "aaa-query", question: "what changed?" }),
    ]);
    expect(read.status).toBe("ready");
    if (read.status !== "ready") return;
    // "aaa-query" < "zzz-answer" in string order: the query precedes the
    // answer, so the pair resolves; a NaN leak into the comparator would
    // drop or mis-order the exchange.
    expect(read.exchanges).toHaveLength(1);
    expect(read.exchanges[0]).toMatchObject({ question: "what changed?", answer: "scaled to 3" });
  });

  it("Grounded round-11 (O5): the bare \"apifronted.followup.\" (empty suffix) is NOT a family member — absent, never family", () => {
    const read = projectFollowupTranscript([
      followupEvent("evt-bare", "apifronted.followup." as never, { time: "2026-02-01T10:00:00Z", question: "what changed?" } as never),
    ]);
    expect(read).toEqual({ status: "absent" });
  });

  it("Grounded round-11 (CR2): an UNKNOWN content-bearing subtype degrades naming the type — never a ready-but-empty transcript", () => {
    const read = projectFollowupTranscript([
      followupEvent("evt-f", "apifronted.followup.future_subtype" as never, { time: "2026-02-01T10:00:00Z", question: "what changed?" } as never),
    ]);
    expect(read).toMatchObject({
      status: "degraded",
      message: expect.stringContaining("does not recognize the recorded follow-up event type \"apifronted.followup.future_subtype\""),
      followupEventCount: 1,
    });
  });

  it("Grounded round-10: a lifecycle-ONLY trail (session opened and disposed, no Q&A) is absent — never a spurious version-skew note", () => {
    const read = projectFollowupTranscript([
      followupEvent("evt-s", FOLLOWUP_EVENT_TYPES.sessionStarted, { time: "2026-02-01T09:00:00Z" }),
      followupEvent("evt-d", FOLLOWUP_EVENT_TYPES.sessionDisposed, { time: "2026-02-01T11:00:00Z" }),
    ]);
    expect(read).toEqual({ status: "absent" });
  });

  it("Grounded round-10: cross-bucket symmetry — an outcome CARRYING a session id pairs with a session-LESS query on a single-session trail", () => {
    // The former asymmetry left the session-less query unconsumed and
    // fabricated a phantom answerNotRecorded exchange for an answered
    // question.
    // Grounded round-11 (CR1, CodeRabbit): the QUERY is session-less
    // (followupEvent's default sess-fu-1 would make the strict filter
    // alone pair them — the fallback arm would stay unpinned).
    const read = projectFollowupTranscript([
      followupEvent("evt-q", FOLLOWUP_EVENT_TYPES.queryReceived, { time: "2026-02-01T10:00:00Z", question: "what changed?", mcpSessionId: undefined }),
      followupEvent("evt-a", FOLLOWUP_EVENT_TYPES.answerDelivered, { time: "2026-02-01T10:01:00Z", question: "what changed?", answer: "scaled to 3", mcpSessionId: "sess-fu-1" }),
    ]);
    expect(read.status).toBe("ready");
    if (read.status !== "ready") return;
    expect(read.exchanges).toHaveLength(1);
    expect(read.exchanges[0]).toMatchObject({ question: "what changed?", answer: "scaled to 3", mcpSessionId: "sess-fu-1" });
  });

  it("Grounded round-9: an unanswered question in a DISPOSED session names the disposal — never hedges against the record", () => {
    const read = projectFollowupTranscript([
      followupEvent("evt-q", FOLLOWUP_EVENT_TYPES.queryReceived, { time: "2026-02-01T10:00:00Z", question: "what changed?" }),
      followupEvent("evt-d", FOLLOWUP_EVENT_TYPES.sessionDisposed, { time: "2026-02-01T11:00:00Z", mcpSessionId: "sess-fu-1" }),
    ]);
    expect(read.status).toBe("ready");
    if (read.status !== "ready") return;
    expect(read.exchanges).toHaveLength(1);
    expect(read.exchanges[0]).toMatchObject({ question: "what changed?", answerNotRecorded: true, sessionDisposed: true });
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
    // The pair resolved: no answer-not-recorded degradation renders (the
    // matcher matches the CURRENT copy, so it pins something).
    expect(screen.queryByText(/No answer is recorded/)).not.toBeInTheDocument();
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

describe("UT-CONSOLE-397-020b: trail incompleteness gates the unpaired-answer cause (round-2 synthesis blocker pin)", () => {
  const events = [followupEvent("evt-q", FOLLOWUP_EVENT_TYPES.queryReceived, { question: "what changed?" })];

  it("an incomplete trail (ready status, pagingStopped/boundHit shape) renders the unloaded-pages note, never the fabricated session-ended cause", () => {
    render(<AuditTrailScreen route={parseConsoleRoute("/audit", "?correlation=corr-1")!} auditAccess trailIncomplete read={{ status: "ready", lifecycle: { correlationId: "corr-1", caseId: "case-1", events } }} />);
    expect(screen.getByText(/may exist beyond the loaded records/)).toBeVisible();
    expect(screen.queryByText(/No answer is recorded for this question/)).not.toBeInTheDocument();
    cleanup();
  });

  it("a complete trail keeps the no-answer-recorded note (no session-ended claim)", () => {
    render(<AuditTrailScreen route={parseConsoleRoute("/audit", "?correlation=corr-1")!} auditAccess read={{ status: "ready", lifecycle: { correlationId: "corr-1", caseId: "case-1", events } }} />);
    expect(screen.getByText(/No answer is recorded for this question/)).toBeVisible();
    expect(screen.queryByText(/may exist beyond the loaded records/)).not.toBeInTheDocument();
    cleanup();
  });

  it("a partial-status trail rides the status seam (backward compatibility)", () => {
    render(<AuditTrailScreen route={parseConsoleRoute("/audit", "?correlation=corr-1")!} auditAccess read={{ status: "partial", lifecycle: { correlationId: "corr-1", caseId: "case-1", events } }} />);
    expect(screen.getByText(/may exist beyond the loaded records/)).toBeVisible();
    cleanup();
  });
});

describe("UT-CONSOLE-397-023b: record-anomaly honesty arms", () => {
  it("an answer_delivered row with no answer content renders the empty-on-record marker and note", () => {
    const events = [followupEvent("evt-a", FOLLOWUP_EVENT_TYPES.answerDelivered, { question: "what changed?", answer: undefined })];
    const { container } = render(<AuditTrailScreen route={parseConsoleRoute("/audit", "?correlation=corr-1")!} auditAccess read={{ status: "ready", lifecycle: { correlationId: "corr-1", caseId: "case-1", events } }} />);
    expect(screen.getByText(/answer content is empty on the record/)).toBeVisible();
    expect(container.querySelector('[data-followup-exchange="empty"]')).not.toBeNull();
    expect(container.querySelector('[data-followup-exchange="answered"]')).toBeNull();
    cleanup();
  });

  it("fractional-second timestamps order chronologically (Date.parse, not lexicographic)", () => {
    // ".500Z" sorts lexicographically BEFORE "Z" of the same second — the
    // numeric key must keep the true order.
    const read = projectFollowupTranscript([
      followupEvent("evt-late", FOLLOWUP_EVENT_TYPES.answerDelivered, { question: "q", answer: "second", time: "2026-02-01T10:00:00.500Z" }),
      followupEvent("evt-early", FOLLOWUP_EVENT_TYPES.answerDelivered, { question: "q", answer: "first", time: "2026-02-01T10:00:00.100Z" }),
    ]);
    expect(read.status).toBe("ready");
    if (read.status !== "ready") return;
    expect(read.exchanges.map((exchange) => exchange.answer)).toEqual(["first", "second"]);
  });

  it("OCR 4feb8164/06e5865a: an empty-STRING answer on an answer_delivered row flags the empty-on-record anomaly", () => {
    const read = projectFollowupTranscript([
      followupEvent("evt-a", FOLLOWUP_EVENT_TYPES.answerDelivered, { question: "what changed?", answer: "" }),
    ]);
    expect(read.status).toBe("ready");
    if (read.status !== "ready") return;
    expect(read.exchanges[0].answerEmptyOnRecord).toBe(true);
    expect(read.exchanges[0].answer).toBe("");
  });

  it("OCR ed01d8f1: a refusal carrying only the generic reason column (no refusal_reason) is content, not version skew", () => {
    const read = projectFollowupTranscript([
      followupEvent("evt-r", FOLLOWUP_EVENT_TYPES.outOfScopeRefused, { question: undefined, refusalReason: undefined, reason: "live mutation refused" }),
    ]);
    expect(read.status).toBe("ready");
    if (read.status !== "ready") return;
    expect(read.exchanges[0]).toMatchObject({ refused: true, refusalReason: "live mutation refused" });
  });

  it("OCR 652fb53c: an unknown followup subtype stays family (degraded arm, never silently absent)", () => {
    const read = projectFollowupTranscript([
      followupEvent("evt-x", "apifronted.followup.unknown_future_subtype"),
    ]);
    // Family member without content columns and without content: degrades
    // with the version-skew note — not absent (dropped), not fabricated.
    expect(read).toMatchObject({ status: "degraded", followupEventCount: 1 });
  });

  it("multi-session trails never cross-pair a session-less answer (restriction arm)", () => {
    const read = projectFollowupTranscript([
      followupEvent("evt-q1", FOLLOWUP_EVENT_TYPES.queryReceived, { question: "session one question", mcpSessionId: "sess-one", time: "2026-02-01T10:01:00Z" }),
      followupEvent("evt-q2", FOLLOWUP_EVENT_TYPES.queryReceived, { question: "session two question", mcpSessionId: "sess-two", time: "2026-02-01T10:02:00Z" }),
      // Session-less answer on a two-session trail: must NOT steal either
      // query; it degrades honestly (question unknown), and both queries
      // keep their honest answerNotRecorded entries.
      followupEvent("evt-a", FOLLOWUP_EVENT_TYPES.answerDelivered, { question: undefined, mcpSessionId: undefined, answer: "orphan answer", time: "2026-02-01T10:03:00Z" }),
    ]);
    expect(read.status).toBe("ready");
    if (read.status !== "ready") return;
    const orphan = read.exchanges.find((exchange) => exchange.anchorEventId === "evt-a");
    expect(orphan).toMatchObject({ answer: "orphan answer", question: undefined });
    const unanswered = read.exchanges.filter((exchange) => exchange.answerNotRecorded);
    expect(unanswered).toHaveLength(2);
  });
});

describe("UT-CONSOLE-397-020c: carried-question outcomes never consume an unrelated pending query (CodeRabbit PR #407 architecture)", () => {
  it("question A pending, question B answered carrying B's text: A stays unanswered, B's answer shows B", () => {
    const read = projectFollowupTranscript([
      followupEvent("evt-qa", FOLLOWUP_EVENT_TYPES.queryReceived, { question: "question A", time: "2026-02-01T10:01:00Z" }),
      followupEvent("evt-qb", FOLLOWUP_EVENT_TYPES.queryReceived, { question: "question B", time: "2026-02-01T10:03:00Z" }),
      followupEvent("evt-ab", FOLLOWUP_EVENT_TYPES.answerDelivered, { question: "question B", answer: "B's answer", time: "2026-02-01T10:04:00Z" }),
    ]);
    expect(read).toEqual({
      status: "ready",
      exchanges: [
        expect.objectContaining({ question: "question A", answerNotRecorded: true }),
        expect.objectContaining({ question: "question B", answer: "B's answer", anchorEventId: "evt-ab" }),
      ],
    });
  });

  it("semantically equal timestamps of different precision stay pairing-eligible (CodeRabbit PR #407 round 2)", () => {
    // "10:00:00Z" and "10:00:00.000Z" are the SAME instant — the string
    // fallback used to order the Z form after the .000Z form, making the
    // query ineligible for its own answer.
    const read = projectFollowupTranscript([
      followupEvent("evt-q", FOLLOWUP_EVENT_TYPES.queryReceived, { question: "what changed?", time: "2026-02-01T10:00:00Z" }),
      followupEvent("evt-a", FOLLOWUP_EVENT_TYPES.answerDelivered, { question: undefined, mcpSessionId: undefined, answer: "scaled to 3", time: "2026-02-01T10:00:00.000Z" }),
    ]);
    expect(read).toEqual({
      status: "ready",
      exchanges: [expect.objectContaining({ question: "what changed?", answer: "scaled to 3" })],
    });
  });

  it("a carried question matching its own query row still dedups it (no phantom unanswered duplicate)", () => {
    const read = projectFollowupTranscript([
      followupEvent("evt-q", FOLLOWUP_EVENT_TYPES.queryReceived, { question: "what changed?", time: "2026-02-01T10:01:00Z" }),
      followupEvent("evt-a", FOLLOWUP_EVENT_TYPES.answerDelivered, { question: "what changed?", answer: "scaled to 3", time: "2026-02-01T10:02:00Z" }),
    ]);
    expect(read).toEqual({
      status: "ready",
      exchanges: [expect.objectContaining({ question: "what changed?", answer: "scaled to 3" })],
    });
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
