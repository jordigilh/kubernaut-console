// #397 — terminal follow-up Q&A transcript projection cells
// (kubernaut#2884 consumption; AU-2/AU-3 reconstructability, CC7.2
// projection parity, AC-6 refusal honesty and fence).

import { cleanup, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { AuditTrailScreen } from "./audit-screen";
import type { AuditEventRecord } from "./audit-screen";
import { FOLLOWUP_EVENT_TYPES, projectFollowupTranscript, refusalText } from "./followup-transcript";
import { parseConsoleRoute } from "./routes";

const followupEvent = (id: string, type: string, overrides: Partial<AuditEventRecord> = {}): AuditEventRecord => ({
  id, caseId: "case-1", correlationId: "corr-1", version: "1.0",
  time: "2026-02-01T10:00:00Z", phase: "Other", category: "followup", type, action: "followup.qa", outcome: "succeeded",
  actor: { kind: "service", name: "kubernaut-af" }, mcpSessionId: "sess-fu-1",
  ...overrides,
});

/**
 * #442 bench-lane scaffolding (OCR round-1/2 findings, de-duplicated):
 * measures the projection once, retries ONCE on an over-bound measurement
 * (the owner-dispositioned saturation policy — a saturated CI node must
 * not flake a pure-CPU headroom bound), asserts the caller's
 * pathological-regression bound (written ONCE, here — not again per
 * cell), and logs a receipt that never swallows the first (over-bound)
 * attempt. Wall time is recorded, not gated beyond this bound.
 */
const projectWithReceipt = (
  events: readonly AuditEventRecord[],
  boundMs: number,
  label: string,
): ReturnType<typeof projectFollowupTranscript> => {
  const measure = (): { read: ReturnType<typeof projectFollowupTranscript>; elapsed: number } => {
    const start = performance.now();
    const read = projectFollowupTranscript(events);
    return { read, elapsed: performance.now() - start };
  };
  const first = measure();
  const result = first.elapsed < boundMs ? first : measure();
  console.log(`${label}: ${result.elapsed.toFixed(1)} ms (bound: ${boundMs} ms${result !== first ? `; first attempt ${first.elapsed.toFixed(1)} ms was over the bound, retried once per the owner-dispositioned saturation policy` : ""})`);
  expect(result.elapsed).toBeLessThan(boundMs);
  return result.read;
};

/** #442 bench-lane trail timestamp: unique ascending whole-second keys
 * (hour rollover — a %60 minute wrap would collide i and i+3600 on the
 * same key). Shared by UT-CONSOLE-442-001 and -003 (OCR round-2 finding). */
const trailTime = (baseHour: number, i: number): string =>
  `2026-02-01T${String(baseHour + Math.floor(i / 3600)).padStart(2, "0")}:${String(Math.floor(i / 60) % 60).padStart(2, "0")}:${String(i % 60).padStart(2, "0")}Z`;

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
    // The answer renders as an orphan exchange and the query degrades to
    // answerNotRecorded (the contract's single-unparseable asymmetry,
    // followup-transcript.ts top-of-file contract block).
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

  it("#417 contract: IDENTICAL unparseable strings compare equal and pair; distinct ones stay one-way (the string order is the only both-unparseable bridge)", () => {
    // The both-unparseable arm's identical-strings boundary: byTime
    // returns 0 both ways for the SAME malformed string, so the pair is
    // mutually eligible WITHOUT sameInstant (which requires both
    // parseable) — the string order itself is the bridge. The near-miss
    // below keeps distinct unparseable strings one-way-ineligible when
    // the string order puts the query after the outcome.
    const paired = projectFollowupTranscript([
      followupEvent("evt-q", FOLLOWUP_EVENT_TYPES.queryReceived, { time: "not-a-timestamp", question: "what changed?" }),
      followupEvent("evt-a", FOLLOWUP_EVENT_TYPES.answerDelivered, { time: "not-a-timestamp", question: undefined, answer: "scaled to 3" }),
    ]);
    expect(paired).toEqual({
      status: "ready",
      exchanges: [expect.objectContaining({ question: "what changed?", answer: "scaled to 3" })],
    });

    const oneWay = projectFollowupTranscript([
      followupEvent("evt-q", FOLLOWUP_EVENT_TYPES.queryReceived, { time: "zzz-query", question: "what changed?" }),
      followupEvent("evt-a", FOLLOWUP_EVENT_TYPES.answerDelivered, { time: "aaa-answer", question: undefined, answer: "scaled to 3" }),
    ]);
    // String order puts the query AFTER the answer: notAfter is false
    // (one-way), no mutual-eligibility fallback exists — the outcome
    // renders as an orphan and the query degrades to answerNotRecorded.
    expect(oneWay.status).toBe("ready");
    if (oneWay.status !== "ready") return;
    expect(oneWay.exchanges).toHaveLength(2);
    expect(oneWay.exchanges.find((e) => e.answer !== undefined)).toMatchObject({ answer: "scaled to 3", question: undefined });
    expect(oneWay.exchanges.find((e) => e.answerNotRecorded === true)).toMatchObject({ question: "what changed?" });
  });

  it("Grounded round-11 (O5): the bare \"apifrontend.followup.\" (empty suffix) is NOT a family member — absent, never family", () => {
    const read = projectFollowupTranscript([
      followupEvent("evt-bare", "apifrontend.followup." as never, { time: "2026-02-01T10:00:00Z", question: "what changed?" } as never),
    ]);
    expect(read).toEqual({ status: "absent" });
  });

  it("Grounded round-11 (CR2): an UNKNOWN content-bearing subtype degrades naming the type — never a ready-but-empty transcript", () => {
    const read = projectFollowupTranscript([
      followupEvent("evt-f", "apifrontend.followup.future_subtype" as never, { time: "2026-02-01T10:00:00Z", question: "what changed?" } as never),
    ]);
    expect(read).toMatchObject({
      status: "degraded",
      message: expect.stringContaining("does not recognize the recorded follow-up event type \"apifrontend.followup.future_subtype\""),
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
      followupEvent("evt-a", FOLLOWUP_EVENT_TYPES.answerDelivered, { question: "what changed?", answer: "scaled to 3", contextAsOf: "2026-02-01T09:55:00Z", time: "2026-02-01T10:02:00Z" }),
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
    // #421 sweep pin: the transcript's own as-of-context and session Fields
    // render beside the answer (AU-2/AU-3 reconstructability, CC7.2
    // projection parity) — deleting either Field at audit-screen.tsx must
    // flip this RED. Scoped to the region: the phase groups render the
    // same labels for the raw event rows (audit-screen.tsx:128-129).
    const transcript = within(screen.getByRole("region", { name: "Terminal follow-up Q&A" }));
    expect(transcript.getByText("Context as of: 2026-02-01T09:55:00Z")).toBeVisible();
    expect(transcript.getByText("Follow-up session: sess-fu-1")).toBeVisible();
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
    expect(read.message).toContain("apifrontend.followup.*");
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
      followupEvent("evt-q", "apifrontend.mcp.session_started"),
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
      followupEvent("evt-x", "apifrontend.followup.unknown_future_subtype"),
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

  it("equal-precision identical timestamps are mutually pairing-eligible (#417 contract)", () => {
    // Identical timestamp strings: byTime returns 0 both ways, so the pair
    // is mutually eligible — the equal-precision arm of the contract. The
    // outcome is TEXTLESS (question: undefined) so the pairing resolves
    // through notAfter alone.
    const read = projectFollowupTranscript([
      followupEvent("evt-a", FOLLOWUP_EVENT_TYPES.answerDelivered, { question: undefined, mcpSessionId: undefined, answer: "scaled to 3", time: "2026-02-01T10:00:00Z" }),
      followupEvent("evt-q", FOLLOWUP_EVENT_TYPES.queryReceived, { question: "what changed?", time: "2026-02-01T10:00:00Z" }),
    ]);
    expect(read).toEqual({
      status: "ready",
      exchanges: [expect.objectContaining({ question: "what changed?", answer: "scaled to 3" })],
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

describe("UT-CONSOLE-397-025: repeated identical question text is attribution-ambiguous, never a determinate per-attempt claim (round-12, CodeRabbit review 6461539705; AU-2/AU-3, CC7.2)", () => {
  it("P1 — the finding's exact scenario: two identical-text attempts, one answered outcome carrying its text — the outcome AND the leftover attempt are flagged", () => {
    const read = projectFollowupTranscript([
      followupEvent("evt-q1", FOLLOWUP_EVENT_TYPES.queryReceived, { question: "what changed?", time: "2026-02-01T10:01:00Z" }),
      followupEvent("evt-q2", FOLLOWUP_EVENT_TYPES.queryReceived, { question: "what changed?", time: "2026-02-01T10:02:00Z" }),
      followupEvent("evt-a", FOLLOWUP_EVENT_TYPES.answerDelivered, { question: "what changed?", answer: "scaled to 3", time: "2026-02-01T10:03:00Z" }),
    ]);
    expect(read.status).toBe("ready");
    if (read.status !== "ready") return;
    expect(read.exchanges).toHaveLength(2);
    const answered = read.exchanges.find((e) => e.answer !== undefined);
    expect(answered).toMatchObject({ question: "what changed?", answer: "scaled to 3", anchorEventId: "evt-a", attributionAmbiguous: true });
    const unanswered = read.exchanges.find((e) => e.answerNotRecorded === true);
    expect(unanswered).toMatchObject({ question: "what changed?", attributionAmbiguous: true });
  });

  it("P2 — every attempt answered: NO flag (a perfect matching consumes all attempts)", () => {
    const read = projectFollowupTranscript([
      followupEvent("evt-q1", FOLLOWUP_EVENT_TYPES.queryReceived, { question: "what changed?", time: "2026-02-01T10:01:00Z" }),
      followupEvent("evt-q2", FOLLOWUP_EVENT_TYPES.queryReceived, { question: "what changed?", time: "2026-02-01T10:02:00Z" }),
      followupEvent("evt-a1", FOLLOWUP_EVENT_TYPES.answerDelivered, { question: "what changed?", answer: "first", time: "2026-02-01T10:03:00Z" }),
      followupEvent("evt-a2", FOLLOWUP_EVENT_TYPES.answerDelivered, { question: "what changed?", answer: "second", time: "2026-02-01T10:04:00Z" }),
    ]);
    expect(read.status).toBe("ready");
    if (read.status !== "ready") return;
    expect(read.exchanges).toHaveLength(2);
    for (const exchange of read.exchanges) {
      expect(exchange.attributionAmbiguous).toBeUndefined();
    }
  });

  it("P3 — three attempts, two outcomes: both outcomes and the leftover attempt are flagged", () => {
    const read = projectFollowupTranscript([
      followupEvent("evt-q1", FOLLOWUP_EVENT_TYPES.queryReceived, { question: "what changed?", time: "2026-02-01T10:01:00Z" }),
      followupEvent("evt-q2", FOLLOWUP_EVENT_TYPES.queryReceived, { question: "what changed?", time: "2026-02-01T10:02:00Z" }),
      followupEvent("evt-q3", FOLLOWUP_EVENT_TYPES.queryReceived, { question: "what changed?", time: "2026-02-01T10:03:00Z" }),
      followupEvent("evt-a1", FOLLOWUP_EVENT_TYPES.answerDelivered, { question: "what changed?", answer: "first", time: "2026-02-01T10:04:00Z" }),
      followupEvent("evt-a2", FOLLOWUP_EVENT_TYPES.answerDelivered, { question: "what changed?", answer: "second", time: "2026-02-01T10:05:00Z" }),
    ]);
    expect(read.status).toBe("ready");
    if (read.status !== "ready") return;
    const answered = read.exchanges.filter((e) => e.answer !== undefined);
    expect(answered).toHaveLength(2);
    for (const exchange of answered) {
      expect(exchange.attributionAmbiguous).toBe(true);
    }
    expect(read.exchanges.find((e) => e.answerNotRecorded === true)?.attributionAmbiguous).toBe(true);
  });

  it("P4 — identical text across two sessions: session scoping keeps each group 1-to-1, no flag", () => {
    const read = projectFollowupTranscript([
      followupEvent("evt-q1", FOLLOWUP_EVENT_TYPES.queryReceived, { question: "what changed?", mcpSessionId: "sess-one", time: "2026-02-01T10:01:00Z" }),
      followupEvent("evt-a1", FOLLOWUP_EVENT_TYPES.answerDelivered, { question: "what changed?", answer: "one", mcpSessionId: "sess-one", time: "2026-02-01T10:02:00Z" }),
      followupEvent("evt-q2", FOLLOWUP_EVENT_TYPES.queryReceived, { question: "what changed?", mcpSessionId: "sess-two", time: "2026-02-01T10:03:00Z" }),
      followupEvent("evt-a2", FOLLOWUP_EVENT_TYPES.answerDelivered, { question: "what changed?", answer: "two", mcpSessionId: "sess-two", time: "2026-02-01T10:04:00Z" }),
    ]);
    expect(read.status).toBe("ready");
    if (read.status !== "ready") return;
    expect(read.exchanges).toHaveLength(2);
    for (const exchange of read.exchanges) {
      expect(exchange.attributionAmbiguous).toBeUndefined();
    }
  });

  it("P5 — refusal branch parity: one refusal among two identical-text attempts is flagged", () => {
    const read = projectFollowupTranscript([
      followupEvent("evt-q1", FOLLOWUP_EVENT_TYPES.queryReceived, { question: "can you restart prod?", time: "2026-02-01T10:01:00Z" }),
      followupEvent("evt-q2", FOLLOWUP_EVENT_TYPES.queryReceived, { question: "can you restart prod?", time: "2026-02-01T10:02:00Z" }),
      followupEvent("evt-r", FOLLOWUP_EVENT_TYPES.outOfScopeRefused, { question: "can you restart prod?", refusalReason: "outside the recorded context", time: "2026-02-01T10:03:00Z" }),
    ]);
    expect(read.status).toBe("ready");
    if (read.status !== "ready") return;
    const refused = read.exchanges.find((e) => e.refused === true);
    expect(refused).toMatchObject({ refused: true, attributionAmbiguous: true });
    expect(read.exchanges.find((e) => e.answerNotRecorded === true)?.attributionAmbiguous).toBe(true);
  });

  it("P6 — distinct texts: no flag (regression guard on the unambiguous case)", () => {
    const read = projectFollowupTranscript([
      followupEvent("evt-qa", FOLLOWUP_EVENT_TYPES.queryReceived, { question: "question A", time: "2026-02-01T10:01:00Z" }),
      followupEvent("evt-qb", FOLLOWUP_EVENT_TYPES.queryReceived, { question: "question B", time: "2026-02-01T10:02:00Z" }),
      followupEvent("evt-ab", FOLLOWUP_EVENT_TYPES.answerDelivered, { question: "question B", answer: "B's answer", time: "2026-02-01T10:03:00Z" }),
    ]);
    expect(read.status).toBe("ready");
    if (read.status !== "ready") return;
    for (const exchange of read.exchanges) {
      expect(exchange.attributionAmbiguous).toBeUndefined();
    }
  });

  it("P7 — partial page: only the later identical-text attempt and the outcome loaded — no flag, consumed per the partial-page rule", () => {
    const read = projectFollowupTranscript([
      followupEvent("evt-q2", FOLLOWUP_EVENT_TYPES.queryReceived, { question: "what changed?", time: "2026-02-01T10:02:00Z" }),
      followupEvent("evt-a", FOLLOWUP_EVENT_TYPES.answerDelivered, { question: "what changed?", answer: "scaled to 3", time: "2026-02-01T10:03:00Z" }),
    ]);
    expect(read.status).toBe("ready");
    if (read.status !== "ready") return;
    expect(read.exchanges).toHaveLength(1);
    expect(read.exchanges[0].attributionAmbiguous).toBeUndefined();
  });

  it("P8 — an outcome carrying its text with zero eligible candidates is self-contained, unflagged", () => {
    const read = projectFollowupTranscript([
      followupEvent("evt-a", FOLLOWUP_EVENT_TYPES.answerDelivered, { question: "what changed?", answer: "scaled to 3", time: "2026-02-01T10:03:00Z" }),
    ]);
    expect(read.status).toBe("ready");
    if (read.status !== "ready") return;
    expect(read.exchanges).toHaveLength(1);
    expect(read.exchanges[0].attributionAmbiguous).toBeUndefined();
  });

  it("P10 — mixed kinds: one answer + one refusal among three identical-text attempts — all three exchanges flagged", () => {
    const read = projectFollowupTranscript([
      followupEvent("evt-q1", FOLLOWUP_EVENT_TYPES.queryReceived, { question: "what changed?", time: "2026-02-01T10:01:00Z" }),
      followupEvent("evt-q2", FOLLOWUP_EVENT_TYPES.queryReceived, { question: "what changed?", time: "2026-02-01T10:02:00Z" }),
      followupEvent("evt-q3", FOLLOWUP_EVENT_TYPES.queryReceived, { question: "what changed?", time: "2026-02-01T10:03:00Z" }),
      followupEvent("evt-a", FOLLOWUP_EVENT_TYPES.answerDelivered, { question: "what changed?", answer: "scaled to 3", time: "2026-02-01T10:04:00Z" }),
      followupEvent("evt-r", FOLLOWUP_EVENT_TYPES.outOfScopeRefused, { question: "what changed?", refusalReason: "outside the recorded context", time: "2026-02-01T10:05:00Z" }),
    ]);
    expect(read.status).toBe("ready");
    if (read.status !== "ready") return;
    expect(read.exchanges).toHaveLength(3);
    for (const exchange of read.exchanges) {
      expect(exchange.attributionAmbiguous).toBe(true);
    }
  });

  it("P12 — interleaving: an identical-text attempt BETWEEN two same-text outcomes — both outcomes and the leftover flagged", () => {
    const read = projectFollowupTranscript([
      followupEvent("evt-q1", FOLLOWUP_EVENT_TYPES.queryReceived, { question: "what changed?", time: "2026-02-01T10:01:00Z" }),
      followupEvent("evt-q2", FOLLOWUP_EVENT_TYPES.queryReceived, { question: "what changed?", time: "2026-02-01T10:02:00Z" }),
      followupEvent("evt-a1", FOLLOWUP_EVENT_TYPES.answerDelivered, { question: "what changed?", answer: "first", time: "2026-02-01T10:03:00Z" }),
      followupEvent("evt-q3", FOLLOWUP_EVENT_TYPES.queryReceived, { question: "what changed?", time: "2026-02-01T10:04:00Z" }),
      followupEvent("evt-a2", FOLLOWUP_EVENT_TYPES.answerDelivered, { question: "what changed?", answer: "second", time: "2026-02-01T10:05:00Z" }),
    ]);
    expect(read.status).toBe("ready");
    if (read.status !== "ready") return;
    expect(read.exchanges).toHaveLength(3);
    const answered = read.exchanges.filter((e) => e.answer !== undefined);
    expect(answered).toHaveLength(2);
    for (const exchange of answered) {
      expect(exchange.attributionAmbiguous).toBe(true);
    }
    expect(read.exchanges.find((e) => e.answerNotRecorded === true)?.attributionAmbiguous).toBe(true);
  });

  it("P13 — empty-string question text is a valid group key: repeated \"\" attempts flag like any text", () => {
    const read = projectFollowupTranscript([
      followupEvent("evt-q1", FOLLOWUP_EVENT_TYPES.queryReceived, { question: "", time: "2026-02-01T10:01:00Z" }),
      followupEvent("evt-q2", FOLLOWUP_EVENT_TYPES.queryReceived, { question: "", time: "2026-02-01T10:02:00Z" }),
      followupEvent("evt-a", FOLLOWUP_EVENT_TYPES.answerDelivered, { question: "", answer: "scaled to 3", time: "2026-02-01T10:03:00Z" }),
    ]);
    expect(read.status).toBe("ready");
    if (read.status !== "ready") return;
    const answered = read.exchanges.find((e) => e.answer !== undefined);
    expect(answered?.attributionAmbiguous).toBe(true);
    expect(read.exchanges.find((e) => e.answerNotRecorded === true)?.attributionAmbiguous).toBe(true);
  });

  it("P14 — an UNPARSEABLE-time outcome never consumes and never inflates demand: the parseable outcome flags, the orphan does not", () => {
    const read = projectFollowupTranscript([
      followupEvent("evt-q1", FOLLOWUP_EVENT_TYPES.queryReceived, { question: "what changed?", time: "2026-02-01T10:01:00Z" }),
      followupEvent("evt-q2", FOLLOWUP_EVENT_TYPES.queryReceived, { question: "what changed?", time: "2026-02-01T10:02:00Z" }),
      followupEvent("evt-a", FOLLOWUP_EVENT_TYPES.answerDelivered, { question: "what changed?", answer: "scaled to 3", time: "2026-02-01T10:03:00Z" }),
      followupEvent("evt-o", FOLLOWUP_EVENT_TYPES.answerDelivered, { question: "what changed?", answer: "orphan answer", time: "not-a-timestamp" }),
    ]);
    expect(read.status).toBe("ready");
    if (read.status !== "ready") return;
    const answered = read.exchanges.find((e) => e.anchorEventId === "evt-a");
    expect(answered?.attributionAmbiguous).toBe(true);
    const orphan = read.exchanges.find((e) => e.anchorEventId === "evt-o");
    expect(orphan?.attributionAmbiguous).toBeUndefined();
    expect(read.exchanges.find((e) => e.answerNotRecorded === true)?.attributionAmbiguous).toBe(true);
  });

  it("P18 — the owner-dispositioned textless residual: a textless outcome among repeated text with NO text-bearing outcome stays unflagged (round-2 FIFO rule)", () => {
    // The residual in IMPLEMENTATION_PLAN §5: the textless fallback keeps
    // the round-2 owner-accepted chronological-precedence rule — the
    // finding scopes the flag to the text-bearing arm. The FIFO choice
    // (q1 consumed) renders unflagged.
    const read = projectFollowupTranscript([
      followupEvent("evt-q1", FOLLOWUP_EVENT_TYPES.queryReceived, { question: "what changed?", time: "2026-02-01T10:01:00Z" }),
      followupEvent("evt-q2", FOLLOWUP_EVENT_TYPES.queryReceived, { question: "what changed?", time: "2026-02-01T10:02:00Z" }),
      followupEvent("evt-at", FOLLOWUP_EVENT_TYPES.answerDelivered, { question: undefined, answer: "textless answer", time: "2026-02-01T10:03:00Z" }),
    ]);
    expect(read.status).toBe("ready");
    if (read.status !== "ready") return;
    expect(read.exchanges).toHaveLength(2);
    for (const exchange of read.exchanges) {
      expect(exchange.attributionAmbiguous).toBeUndefined();
    }
    const consumed = read.exchanges.find((e) => e.answer !== undefined);
    expect(consumed).toMatchObject({ question: "what changed?", answer: "textless answer" });
  });

  it("P15 — fresh-eyes defect 2 + round-13 per-exchange: a TEXTLESS consumer does not suppress the group gate; its own temporally-forced pairing stays unflagged while the text-bearing outcome flags", () => {
    // FIFO pass 1: the textless answer consumes q1 (round-2 rule), the
    // text-bearing answer consumes q2. Demand counts ONLY the text-bearing
    // consumer (1) against 2 demand-eligible attempts → the GROUP is
    // ambiguous. Per-exchange (round-13): the textless consumer has exactly
    // ONE attempt notAfter-eligible for it (q1 — q2 postdates it), so its
    // pairing is temporally FORCED and stays unflagged; the text-bearing
    // outcome has two eligible attempts and flags.
    const read = projectFollowupTranscript([
      followupEvent("evt-q1", FOLLOWUP_EVENT_TYPES.queryReceived, { question: "what changed?", time: "2026-02-01T10:01:00Z" }),
      followupEvent("evt-at", FOLLOWUP_EVENT_TYPES.answerDelivered, { question: undefined, answer: "textless answer", time: "2026-02-01T10:02:00Z" }),
      followupEvent("evt-q2", FOLLOWUP_EVENT_TYPES.queryReceived, { question: "what changed?", time: "2026-02-01T10:03:00Z" }),
      followupEvent("evt-a2", FOLLOWUP_EVENT_TYPES.answerDelivered, { question: "what changed?", answer: "second answer", time: "2026-02-01T10:04:00Z" }),
    ]);
    expect(read.status).toBe("ready");
    if (read.status !== "ready") return;
    expect(read.exchanges).toHaveLength(2);
    const textless = read.exchanges.find((e) => e.anchorEventId === "evt-at");
    expect(textless?.attributionAmbiguous).toBeUndefined();
    const textBearing = read.exchanges.find((e) => e.anchorEventId === "evt-a2");
    expect(textBearing?.attributionAmbiguous).toBe(true);
  });

  it("P19 — round-13 (CodeRabbit r5021984003): a temporally UNREACHABLE unanswered attempt is determinate — Q3 postdates the only outcome and stays unflagged", () => {
    // Q1, Q2, A, Q3: the group is ambiguous (two eligible attempts, one
    // consumer), but Q3 follows every outcome — it is determinately
    // unanswered and must NOT carry the ambiguity note (round-12's blanket
    // rule flagged it).
    const read = projectFollowupTranscript([
      followupEvent("evt-q1", FOLLOWUP_EVENT_TYPES.queryReceived, { question: "what changed?", time: "2026-02-01T10:01:00Z" }),
      followupEvent("evt-q2", FOLLOWUP_EVENT_TYPES.queryReceived, { question: "what changed?", time: "2026-02-01T10:02:00Z" }),
      followupEvent("evt-a", FOLLOWUP_EVENT_TYPES.answerDelivered, { question: "what changed?", answer: "scaled to 3", time: "2026-02-01T10:03:00Z" }),
      followupEvent("evt-q3", FOLLOWUP_EVENT_TYPES.queryReceived, { question: "what changed?", time: "2026-02-01T10:04:00Z" }),
    ]);
    expect(read.status).toBe("ready");
    if (read.status !== "ready") return;
    expect(read.exchanges).toHaveLength(3);
    const answered = read.exchanges.find((e) => e.answer !== undefined);
    expect(answered?.attributionAmbiguous).toBe(true);
    const leftovers = read.exchanges.filter((e) => e.answerNotRecorded === true);
    expect(leftovers).toHaveLength(2);
    // The ELIGIBLE leftover (consumed FIFO-pass's sibling) flags; the
    // temporally unreachable Q3 does not.
    expect(leftovers.find((e) => e.anchorEventId === "evt-q2")?.attributionAmbiguous).toBe(true);
    expect(leftovers.find((e) => e.anchorEventId === "evt-q3")?.attributionAmbiguous).toBeUndefined();
  });

  it("P20 — round-13 (CodeRabbit r5021984003): a uniquely attributable outcome stays unflagged while the later genuinely ambiguous one flags", () => {
    // Q1, A1, Q2, Q3, A2: only Q1 can precede A1 — its attribution is
    // unique and it must NOT flag; A2 has Q2 and Q3 eligible and flags; the
    // leftover Q3 is demand-eligible and flags.
    const read = projectFollowupTranscript([
      followupEvent("evt-q1", FOLLOWUP_EVENT_TYPES.queryReceived, { question: "what changed?", time: "2026-02-01T10:01:00Z" }),
      followupEvent("evt-a1", FOLLOWUP_EVENT_TYPES.answerDelivered, { question: "what changed?", answer: "first", time: "2026-02-01T10:02:00Z" }),
      followupEvent("evt-q2", FOLLOWUP_EVENT_TYPES.queryReceived, { question: "what changed?", time: "2026-02-01T10:03:00Z" }),
      followupEvent("evt-q3", FOLLOWUP_EVENT_TYPES.queryReceived, { question: "what changed?", time: "2026-02-01T10:04:00Z" }),
      followupEvent("evt-a2", FOLLOWUP_EVENT_TYPES.answerDelivered, { question: "what changed?", answer: "second", time: "2026-02-01T10:05:00Z" }),
    ]);
    expect(read.status).toBe("ready");
    if (read.status !== "ready") return;
    expect(read.exchanges).toHaveLength(3);
    const first = read.exchanges.find((e) => e.anchorEventId === "evt-a1");
    expect(first?.attributionAmbiguous).toBeUndefined();
    const second = read.exchanges.find((e) => e.anchorEventId === "evt-a2");
    expect(second?.attributionAmbiguous).toBe(true);
    const leftover = read.exchanges.find((e) => e.answerNotRecorded === true);
    expect(leftover?.anchorEventId).toBe("evt-q3");
    expect(leftover?.attributionAmbiguous).toBe(true);
  });

  it("P16 — fresh-eyes defect 1: a temporally unreachable attempt is determinate — no flag", () => {
    // q2 POSTDATES the answer: no consistent matching answers q2 with evt-a,
    // so attribution is derivable and the group must not flag.
    const read = projectFollowupTranscript([
      followupEvent("evt-q1", FOLLOWUP_EVENT_TYPES.queryReceived, { question: "what changed?", time: "2026-02-01T10:01:00Z" }),
      followupEvent("evt-a", FOLLOWUP_EVENT_TYPES.answerDelivered, { question: "what changed?", answer: "scaled to 3", time: "2026-02-01T10:02:00Z" }),
      followupEvent("evt-q2", FOLLOWUP_EVENT_TYPES.queryReceived, { question: "what changed?", time: "2026-02-01T10:03:00Z" }),
    ]);
    expect(read.status).toBe("ready");
    if (read.status !== "ready") return;
    expect(read.exchanges).toHaveLength(2);
    for (const exchange of read.exchanges) {
      expect(exchange.attributionAmbiguous).toBeUndefined();
    }
  });

  it("P17 — render: the ambiguity note co-renders with the incomplete-trail hedge on a flagged partial trail", () => {
    const events = [
      followupEvent("evt-q1", FOLLOWUP_EVENT_TYPES.queryReceived, { question: "what changed?", time: "2026-02-01T10:01:00Z" }),
      followupEvent("evt-q2", FOLLOWUP_EVENT_TYPES.queryReceived, { question: "what changed?", time: "2026-02-01T10:02:00Z" }),
      followupEvent("evt-a", FOLLOWUP_EVENT_TYPES.answerDelivered, { question: "what changed?", answer: "scaled to 3", time: "2026-02-01T10:03:00Z" }),
    ];
    const { container } = render(<AuditTrailScreen route={parseConsoleRoute("/audit", "?correlation=corr-1")!} auditAccess trailIncomplete read={{ status: "ready", lifecycle: { correlationId: "corr-1", caseId: "case-1", events } }} />);
    expect(screen.getByText(/may exist beyond the loaded records/)).toBeVisible();
    expect(container.querySelectorAll('[data-followup-ambiguity="true"]')).toHaveLength(2);
    cleanup();
  });

  it("P9 — render: the ambiguity note is visible on every flagged exchange, naming the cause and the upstream link", () => {
    const events = [
      followupEvent("evt-q1", FOLLOWUP_EVENT_TYPES.queryReceived, { question: "what changed?", time: "2026-02-01T10:01:00Z" }),
      followupEvent("evt-q2", FOLLOWUP_EVENT_TYPES.queryReceived, { question: "what changed?", time: "2026-02-01T10:02:00Z" }),
      followupEvent("evt-a", FOLLOWUP_EVENT_TYPES.answerDelivered, { question: "what changed?", answer: "scaled to 3", time: "2026-02-01T10:03:00Z" }),
    ];
    const { container } = render(<AuditTrailScreen route={parseConsoleRoute("/audit", "?correlation=corr-1")!} auditAccess read={{ status: "ready", lifecycle: { correlationId: "corr-1", caseId: "case-1", events } }} />);
    const notes = container.querySelectorAll('[data-followup-ambiguity="true"]');
    expect(notes).toHaveLength(2);
    expect(screen.getAllByText(/not derivable from the loaded trail/)).toHaveLength(2);
    expect(screen.getAllByText(/kubernaut#2899/)).toHaveLength(2);
    expect(screen.getByText(/this outcome belongs to/)).toBeVisible();
    expect(screen.getByText(/this unanswered entry belongs to/)).toBeVisible();
    cleanup();
  });

  it("P11 — negative render guard: the fully-answered repeated-text fixture renders NO ambiguity note", () => {
    const events = [
      followupEvent("evt-q1", FOLLOWUP_EVENT_TYPES.queryReceived, { question: "what changed?", time: "2026-02-01T10:01:00Z" }),
      followupEvent("evt-q2", FOLLOWUP_EVENT_TYPES.queryReceived, { question: "what changed?", time: "2026-02-01T10:02:00Z" }),
      followupEvent("evt-a1", FOLLOWUP_EVENT_TYPES.answerDelivered, { question: "what changed?", answer: "first", time: "2026-02-01T10:03:00Z" }),
      followupEvent("evt-a2", FOLLOWUP_EVENT_TYPES.answerDelivered, { question: "what changed?", answer: "second", time: "2026-02-01T10:04:00Z" }),
    ];
    const { container } = render(<AuditTrailScreen route={parseConsoleRoute("/audit", "?correlation=corr-1")!} auditAccess read={{ status: "ready", lifecycle: { correlationId: "corr-1", caseId: "case-1", events } }} />);
    expect(container.querySelector('[data-followup-ambiguity="true"]')).toBeNull();
    cleanup();
  });
});

// #438 / CodeRabbit r5040284803 (adopted into #436): exchange-id pairing.
// The repinned contract's followup_exchange_id is the server's EXACT
// query↔outcome link; the projection uses it BEFORE the legacy FIFO
// fallback and never guesses past it (AU-2/AU-3 attribution integrity).
describe("UT-CONSOLE-397-026: followup_exchange_id pairs an outcome with ITS query attempt; legacy rows keep FIFO (#438, AU-2/AU-3)", () => {
  it("an exchange-linked textless answer pairs with the MATCHING query, not the earliest — CodeRabbit's two-query scenario", () => {
    // Query A ("what changed?") precedes query B ("and the cronjob?"); the
    // answer for B carries B's exchange id and no question text. FIFO would
    // misattribute B's answer under A and render B unanswered; the link
    // pairs it with B.
    const read = projectFollowupTranscript([
      followupEvent("evt-q-a", FOLLOWUP_EVENT_TYPES.queryReceived, { question: "what changed?", time: "2026-02-01T10:00:00Z", followupExchangeId: "ex-A" }),
      followupEvent("evt-q-b", FOLLOWUP_EVENT_TYPES.queryReceived, { question: "and the cronjob?", time: "2026-02-01T10:03:00Z", followupExchangeId: "ex-B" }),
      followupEvent("evt-a-b", FOLLOWUP_EVENT_TYPES.answerDelivered, { question: undefined, answer: "the cronjob was suspended", time: "2026-02-01T10:05:00Z", followupExchangeId: "ex-B" }),
    ]);
    expect(read.status).toBe("ready");
    if (read.status !== "ready") return;
    expect(read.exchanges).toHaveLength(2);
    const answered = read.exchanges.find((e) => e.answer !== undefined);
    expect(answered).toMatchObject({ question: "and the cronjob?", answer: "the cronjob was suspended", anchorEventId: "evt-a-b" });
    expect(answered?.attributionAmbiguous).toBeUndefined();
    const unanswered = read.exchanges.find((e) => e.answerNotRecorded === true);
    expect(unanswered).toMatchObject({ question: "what changed?", anchorEventId: "evt-q-a" });
  });

  it("an exchange-linked outcome whose attempt is NOT loaded stays unmatched — never FIFO-falls-back to an unrelated query", () => {
    const read = projectFollowupTranscript([
      followupEvent("evt-q-legacy", FOLLOWUP_EVENT_TYPES.queryReceived, { question: "old question", time: "2026-02-01T10:00:00Z" }),
      followupEvent("evt-a-unloaded", FOLLOWUP_EVENT_TYPES.answerDelivered, { question: undefined, answer: "an answer from an unloaded page", time: "2026-02-01T10:05:00Z", followupExchangeId: "ex-NOT-LOADED" }),
    ]);
    expect(read.status).toBe("ready");
    if (read.status !== "ready") return;
    expect(read.exchanges).toHaveLength(2);
    const orphan = read.exchanges.find((e) => e.answer !== undefined);
    expect(orphan).toMatchObject({ answer: "an answer from an unloaded page", question: undefined });
    expect(read.exchanges.find((e) => e.answerNotRecorded === true)).toMatchObject({ question: "old question" });
  });

  it("a query carrying its own exchange id is NOT FIFO-eligible for a legacy outcome — the link's attempt is reserved", () => {
    const read = projectFollowupTranscript([
      followupEvent("evt-q-linked", FOLLOWUP_EVENT_TYPES.queryReceived, { question: "linked question", time: "2026-02-01T10:00:00Z", followupExchangeId: "ex-Q" }),
      followupEvent("evt-a-legacy", FOLLOWUP_EVENT_TYPES.answerDelivered, { question: undefined, answer: "legacy answer", time: "2026-02-01T10:05:00Z" }),
    ]);
    expect(read.status).toBe("ready");
    if (read.status !== "ready") return;
    expect(read.exchanges).toHaveLength(2);
    const orphan = read.exchanges.find((e) => e.answer !== undefined);
    expect(orphan).toMatchObject({ answer: "legacy answer", question: undefined });
    expect(read.exchanges.find((e) => e.answerNotRecorded === true)).toMatchObject({ question: "linked question" });
  });

  it("an exchange-linked REFUSAL pairs with its query attempt (AC-6 refusal honesty)", () => {
    const read = projectFollowupTranscript([
      followupEvent("evt-q-r", FOLLOWUP_EVENT_TYPES.queryReceived, { question: "out of scope question", time: "2026-02-01T10:00:00Z", followupExchangeId: "ex-R" }),
      followupEvent("evt-ref-r", FOLLOWUP_EVENT_TYPES.outOfScopeRefused, { question: undefined, refusalReason: "outside the terminal context", time: "2026-02-01T10:02:00Z", followupExchangeId: "ex-R" }),
    ]);
    expect(read.status).toBe("ready");
    if (read.status !== "ready") return;
    expect(read.exchanges).toHaveLength(1);
    expect(read.exchanges[0]).toMatchObject({ question: "out of scope question", refused: true, refusalReason: "outside the terminal context", anchorEventId: "evt-ref-r" });
  });

  it("an exchange-linked pair never flags attribution ambiguity even in a repeated-text group (determinate, not a guess)", () => {
    // OCR escalation round: DISCRIMINATING shape — q1 is LEGACY (no id),
    // q2 carries ex-2, and the answer links to q2 by id while carrying
    // the shared question text. Under the pre-#438 code the answer
    // text-matches q1 (earliest same-text unconsumed) and the group's
    // attempts (2) outnumber its consumers (1), flagging BOTH exchanges.
    // With the exact link: the answer pairs q2 determinately, q1 renders
    // determinately unanswered, and NO exchange flags — the no-flag
    // assertion is live only because q1 joins the ambiguity accounting.
    const read = projectFollowupTranscript([
      followupEvent("evt-q1", FOLLOWUP_EVENT_TYPES.queryReceived, { question: "what changed?", time: "2026-02-01T10:01:00Z" }),
      followupEvent("evt-q2", FOLLOWUP_EVENT_TYPES.queryReceived, { question: "what changed?", time: "2026-02-01T10:02:00Z", followupExchangeId: "ex-2" }),
      followupEvent("evt-a", FOLLOWUP_EVENT_TYPES.answerDelivered, { question: "what changed?", answer: "scaled to 3", time: "2026-02-01T10:03:00Z", followupExchangeId: "ex-2" }),
    ]);
    expect(read.status).toBe("ready");
    if (read.status !== "ready") return;
    expect(read.exchanges).toHaveLength(2);
    for (const exchange of read.exchanges) {
      expect(exchange.attributionAmbiguous).toBeUndefined();
    }
    expect(read.exchanges.find((e) => e.answer !== undefined)).toMatchObject({ anchorEventId: "evt-a" });
    expect(read.exchanges.find((e) => e.answerNotRecorded === true)).toMatchObject({ anchorEventId: "evt-q1" });
  });

  it("an EMPTY exchange id is the documented legacy shape — FIFO pairing applies unchanged (never corruption)", () => {
    const read = projectFollowupTranscript([
      followupEvent("evt-q", FOLLOWUP_EVENT_TYPES.queryReceived, { question: "what changed?", time: "2026-02-01T10:00:00Z", followupExchangeId: "" }),
      followupEvent("evt-a", FOLLOWUP_EVENT_TYPES.answerDelivered, { question: undefined, answer: "scaled to 3", time: "2026-02-01T10:01:00Z", followupExchangeId: "" }),
    ]);
    expect(read.status).toBe("ready");
    if (read.status !== "ready") return;
    expect(read.exchanges).toHaveLength(1);
    expect(read.exchanges[0]).toMatchObject({ question: "what changed?", answer: "scaled to 3" });
  });

  it("OCR round-1 (boundary, outcome side): an id-bearing outcome carrying its own question text never falls back — not even by text match — when its attempt is unloaded", () => {
    // The linked query (ex-UNLOADED) is not in the trail; a same-text
    // legacy query IS. The link is authoritative: no FIFO fallback, no
    // text-match fallback — the outcome renders self-contained and the
    // legacy query stays determinately unanswered.
    const read = projectFollowupTranscript([
      followupEvent("evt-q-legacy", FOLLOWUP_EVENT_TYPES.queryReceived, { question: "what changed?", time: "2026-02-01T10:00:00Z" }),
      followupEvent("evt-a-self", FOLLOWUP_EVENT_TYPES.answerDelivered, { question: "what changed?", answer: "answer for an unloaded attempt", time: "2026-02-01T10:05:00Z", followupExchangeId: "ex-UNLOADED" }),
    ]);
    expect(read.status).toBe("ready");
    if (read.status !== "ready") return;
    expect(read.exchanges).toHaveLength(2);
    const answered = read.exchanges.find((e) => e.answer !== undefined);
    expect(answered).toMatchObject({ question: "what changed?", answer: "answer for an unloaded attempt", anchorEventId: "evt-a-self" });
    expect(answered?.attributionAmbiguous).toBeUndefined();
    expect(read.exchanges.find((e) => e.answerNotRecorded === true)).toMatchObject({ anchorEventId: "evt-q-legacy" });
  });

  it("OCR round-1 (session-scope sibling sweep): a cross-session exchange-id collision never cross-pairs — the outcome fails closed as unmatched", () => {
    // Two sessions on record (crossBucketSafe false); the outcome in
    // sess-2 carries an id that collides with sess-1's query. The exact
    // link searches only the outcome's own session scope — unmatched,
    // never a fabricated cross-bucket pairing.
    const read = projectFollowupTranscript([
      followupEvent("evt-q-s1", FOLLOWUP_EVENT_TYPES.queryReceived, { question: "sess-1 question", time: "2026-02-01T10:00:00Z", mcpSessionId: "sess-1", followupExchangeId: "ex-X" }),
      followupEvent("evt-a-s2", FOLLOWUP_EVENT_TYPES.answerDelivered, { question: undefined, answer: "sess-2 answer", time: "2026-02-01T10:05:00Z", mcpSessionId: "sess-2", followupExchangeId: "ex-X" }),
    ]);
    expect(read.status).toBe("ready");
    if (read.status !== "ready") return;
    expect(read.exchanges).toHaveLength(2);
    const orphan = read.exchanges.find((e) => e.answer !== undefined);
    expect(orphan).toMatchObject({ answer: "sess-2 answer", question: undefined, mcpSessionId: "sess-2" });
    expect(read.exchanges.find((e) => e.answerNotRecorded === true)).toMatchObject({ anchorEventId: "evt-q-s1", mcpSessionId: "sess-1" });
  });

  it("OCR round-2 (r6489551771): a session-LESS outcome still joins its unique link on a MULTI-session trail — missing metadata is never a conflict", () => {
    // The outcome omits mcpSessionId (the contract permits omission); its
    // linked query sits in sess-1 while sess-2 is also on record
    // (crossBucketSafe false — the round-1 pool scoping would have split
    // this pair). The unique id link joins them; the conflict guard only
    // fires on two explicitly DIFFERENT session ids.
    const read = projectFollowupTranscript([
      followupEvent("evt-q-s1", FOLLOWUP_EVENT_TYPES.queryReceived, { question: "sess-1 question", time: "2026-02-01T10:00:00Z", mcpSessionId: "sess-1", followupExchangeId: "ex-1" }),
      followupEvent("evt-fill-s2", FOLLOWUP_EVENT_TYPES.sessionDisposed, { time: "2026-02-01T10:01:00Z", mcpSessionId: "sess-2" }),
      followupEvent("evt-a-nosess", FOLLOWUP_EVENT_TYPES.answerDelivered, { question: undefined, answer: "the answer", time: "2026-02-01T10:05:00Z", mcpSessionId: undefined, followupExchangeId: "ex-1" }),
    ]);
    expect(read.status).toBe("ready");
    if (read.status !== "ready") return;
    expect(read.exchanges).toHaveLength(1);
    expect(read.exchanges[0]).toMatchObject({ question: "sess-1 question", answer: "the answer", anchorEventId: "evt-a-nosess", mcpSessionId: "sess-1" });
  });

  it("OCR round-2 (r6489551771): a DUPLICATE exchange id across two queries is corrupt — the link fails closed, never picks one", () => {
    const read = projectFollowupTranscript([
      followupEvent("evt-q-d1", FOLLOWUP_EVENT_TYPES.queryReceived, { question: "first", time: "2026-02-01T10:00:00Z", followupExchangeId: "ex-D" }),
      followupEvent("evt-q-d2", FOLLOWUP_EVENT_TYPES.queryReceived, { question: "second", time: "2026-02-01T10:01:00Z", followupExchangeId: "ex-D" }),
      followupEvent("evt-a-d", FOLLOWUP_EVENT_TYPES.answerDelivered, { question: undefined, answer: "ambiguous", time: "2026-02-01T10:02:00Z", followupExchangeId: "ex-D" }),
    ]);
    expect(read.status).toBe("ready");
    if (read.status !== "ready") return;
    expect(read.exchanges).toHaveLength(3);
    const orphan = read.exchanges.find((e) => e.answer !== undefined);
    expect(orphan).toMatchObject({ answer: "ambiguous", question: undefined });
    expect(read.exchanges.filter((e) => e.answerNotRecorded === true)).toHaveLength(2);
  });

  it("OCR escalation: a DUPLICATE exchange id across two OUTCOMES fails closed for BOTH — symmetric with the query side", () => {
    // Corrupt exchange family: the query side voids the match on
    // duplicate candidate queries; the outcome side mirrors it — neither
    // outcome pairs, the query renders determinately-retryable
    // answerNotRecorded, and nothing is misattributed.
    const read = projectFollowupTranscript([
      followupEvent("evt-q-dup", FOLLOWUP_EVENT_TYPES.queryReceived, { question: "what changed?", time: "2026-02-01T10:00:00Z", followupExchangeId: "ex-O" }),
      followupEvent("evt-a-dup-1", FOLLOWUP_EVENT_TYPES.answerDelivered, { question: undefined, answer: "first corrupt", time: "2026-02-01T10:01:00Z", followupExchangeId: "ex-O" }),
      followupEvent("evt-a-dup-2", FOLLOWUP_EVENT_TYPES.answerDelivered, { question: undefined, answer: "second corrupt", time: "2026-02-01T10:02:00Z", followupExchangeId: "ex-O" }),
    ]);
    expect(read.status).toBe("ready");
    if (read.status !== "ready") return;
    expect(read.exchanges).toHaveLength(3);
    const answered = read.exchanges.filter((e) => e.answer !== undefined);
    expect(answered).toHaveLength(2);
    for (const exchange of answered) {
      expect(exchange.question).toBeUndefined();
    }
    expect(read.exchanges.find((e) => e.answerNotRecorded === true)).toMatchObject({ question: "what changed?", anchorEventId: "evt-q-dup" });
  });

  it("CodeRabbit r6490775600: exchange ids compare AS RECEIVED — distinct ids differing only in whitespace NEVER collapse (no server-identity redefinition)", () => {
    // The id is opaque server metadata; the contract specifies no
    // canonical whitespace form. " ex-1 " and "ex-1" are DISTINCT
    // exchanges — trimming would join them or suppress valid links as
    // duplicates; as-received they simply do not pair, and both rows
    // render honestly (orphan outcome + answerNotRecorded query).
    const read = projectFollowupTranscript([
      followupEvent("evt-q-pad", FOLLOWUP_EVENT_TYPES.queryReceived, { question: "what changed?", time: "2026-02-01T10:00:00Z", followupExchangeId: " ex-1 " }),
      followupEvent("evt-a-pad", FOLLOWUP_EVENT_TYPES.answerDelivered, { question: undefined, answer: "scaled to 3", time: "2026-02-01T10:01:00Z", followupExchangeId: "ex-1" }),
    ]);
    expect(read.status).toBe("ready");
    if (read.status !== "ready") return;
    expect(read.exchanges).toHaveLength(2);
    const orphan = read.exchanges.find((e) => e.answer !== undefined);
    expect(orphan).toMatchObject({ answer: "scaled to 3", question: undefined });
    expect(read.exchanges.find((e) => e.answerNotRecorded === true)).toMatchObject({ question: "what changed?" });
  });

  it("CodeRabbit r6490775600: a WHITESPACE-ONLY id is a link AS RECEIVED — odd but server-owned, never redefined", () => {
    // No-link is ONLY omission or the documented \"\"; " " is nonempty
    // server metadata and pairs exactly like any other id.
    const read = projectFollowupTranscript([
      followupEvent("evt-q-ws", FOLLOWUP_EVENT_TYPES.queryReceived, { question: "what changed?", time: "2026-02-01T10:00:00Z", followupExchangeId: " " }),
      followupEvent("evt-a-ws", FOLLOWUP_EVENT_TYPES.answerDelivered, { question: undefined, answer: "scaled to 3", time: "2026-02-01T10:01:00Z", followupExchangeId: " " }),
    ]);
    expect(read.status).toBe("ready");
    if (read.status !== "ready") return;
    expect(read.exchanges).toHaveLength(1);
    expect(read.exchanges[0]).toMatchObject({ question: "what changed?", answer: "scaled to 3" });
  });

  it("OCR round-1 (determinism consistency): id-bearing attempts never inflate a repeated-text group's ambiguity — only genuinely ambiguous legacy attempts flag", () => {
    // qA (linked, ex-1) and qB (legacy) share text; a1 answers qA by the
    // exact link, a2 answers qB by FIFO. Both pairings are determinate —
    // no exchange may flag, and qA must not count as an ambiguous attempt
    // against a2.
    const read = projectFollowupTranscript([
      followupEvent("evt-q-a", FOLLOWUP_EVENT_TYPES.queryReceived, { question: "what changed?", time: "2026-02-01T10:01:00Z", followupExchangeId: "ex-1" }),
      followupEvent("evt-q-b", FOLLOWUP_EVENT_TYPES.queryReceived, { question: "what changed?", time: "2026-02-01T10:02:00Z" }),
      followupEvent("evt-a-1", FOLLOWUP_EVENT_TYPES.answerDelivered, { question: "what changed?", answer: "first", time: "2026-02-01T10:03:00Z", followupExchangeId: "ex-1" }),
      followupEvent("evt-a-2", FOLLOWUP_EVENT_TYPES.answerDelivered, { question: "what changed?", answer: "second", time: "2026-02-01T10:04:00Z" }),
    ]);
    expect(read.status).toBe("ready");
    if (read.status !== "ready") return;
    expect(read.exchanges).toHaveLength(2);
    for (const exchange of read.exchanges) {
      expect(exchange.attributionAmbiguous).toBeUndefined();
      expect(exchange.answerNotRecorded).toBeUndefined();
    }
    expect(read.exchanges.find((e) => e.answer === "first")).toMatchObject({ anchorEventId: "evt-a-1" });
    expect(read.exchanges.find((e) => e.answer === "second")).toMatchObject({ anchorEventId: "evt-a-2" });
  });
});

describe("UT-CONSOLE-442-001: projects the #397 scan-bound trail (20,000 events) exactly, within the pathological-regression bound (AU-2/AU-3)", () => {
  it("projects the 20,000-event synthetic trail to the exact ordered reconstruction and records wall time as the receipt", () => {
    // Control objectives: FedRAMP AU-2/AU-3 — the Q&A exchange stays
    // reconstructable from the audit store at the #397 scan bound
    // (100 pages × 200 events). Per the owner's budget decision
    // (docs/tests/442/IMPLEMENTATION_PLAN.md §2) there is no isolated
    // benchmark hardware, so wall time is RECORDED as a receipt and only a
    // generous pathological-regression bound (1,500 ms, ~17× the ~80-90 ms
    // baseline) is asserted — a pure-CPU 17×-headroom bound must not flake
    // on a saturated CI node, hence the single retry. The full-result
    // assertion derives the EXPECTED ordered exchange list from the
    // generator's own bookkeeping (pre-impl review finding 3): the cell
    // verifies business-level reconstructability, not timing.
    const SESSION = "sess-fu-1";
    const pad = (value: number): string => String(value).padStart(2, "0");
    const questionOf = (i: number): string => (i % 3 === 0 ? "what changed?" : `question ${i}`);
    // Shared trailTime shape (OCR round-2 finding: the pad/time-template
    // duplication with UT-CONSOLE-442-003); for i ≤ 999 the strings are
    // byte-identical to the cell's original fixed-hour templates.
    const queryTime = trailTime.bind(undefined, 10);
    const answerTime = trailTime.bind(undefined, 11);
    const refusalTime = trailTime.bind(undefined, 12);

    const events: AuditEventRecord[] = [];
    // 18,000 non-followup noise rows — the projection's dedup pass iterates
    // them all; they never enter the followup family (type gate).
    for (let i = 0; i < 18_000; i++) {
      events.push(followupEvent(`noise-${i}`, "remediation.step", {
        time: `2026-02-01T08:${pad(Math.floor(i / 60) % 60)}:${pad(i % 60)}Z`,
        category: "remediation", mcpSessionId: undefined,
      }));
    }
    // Lifecycle events: 50 session_started (before the Q&A) and 50
    // session_disposed (after) — the disposal makes every exchange of the
    // single session carry sessionDisposed (grounded round-9 flag).
    for (let i = 0; i < 50; i++) {
      events.push(followupEvent(`s-${i}`, FOLLOWUP_EVENT_TYPES.sessionStarted, { time: `2026-02-01T09:${pad(Math.floor(i / 60))}:${pad(i % 60)}Z` }));
      events.push(followupEvent(`d-${i}`, FOLLOWUP_EVENT_TYPES.sessionDisposed, { time: `2026-02-01T13:00:${pad(i)}Z` }));
    }
    // 1,000 queries: even i carries the exact exchange link x-i, odd i is
    // the legacy FIFO shape; every third question text repeats (the
    // group-ambiguity surface — with no text-bearing consumers it never
    // flags, which the full-result assertion pins).
    for (let i = 0; i < 1_000; i++) {
      events.push(followupEvent(`q-${i}`, FOLLOWUP_EVENT_TYPES.queryReceived, {
        time: queryTime(i), question: questionOf(i),
        ...(i % 2 === 0 ? { followupExchangeId: `x-${i}` } : {}),
      }));
    }
    // 800 answers: even i re-carries the link x-i (400 linked pairs with
    // q-even); the 400 odd ones are textless FIFO consumers.
    for (let i = 0; i < 800; i++) {
      events.push(followupEvent(`a-${i}`, FOLLOWUP_EVENT_TYPES.answerDelivered, {
        time: answerTime(i), answer: `answer ${i}`,
        ...(i % 2 === 0 ? { followupExchangeId: `x-${i}` } : {}),
      }));
    }
    // 100 refusals: textless FIFO consumers after all answers.
    for (let i = 0; i < 100; i++) {
      events.push(followupEvent(`r-${i}`, FOLLOWUP_EVENT_TYPES.outOfScopeRefused, {
        time: refusalTime(i), refusalReason: "out of scope",
      }));
    }
    expect(events).toHaveLength(20_000);

    // Expected reconstruction, derived from the generator's bookkeeping:
    // - a-even answers q-even via the exact exchange link x-i (400 pairs).
    // - a-odd (textless FIFO, answers ascend in time) consumes the earliest
    //   unconsumed unlinked — i.e. odd — query: a-i answers q-i (400).
    // - r-j consumes q-(801+2j): the odd queries left after the odd answers
    //   consumed q-1..q-799.
    // - q-even ≥ 800 carries a link whose outcome is not loaded: the honest
    //   answerNotRecorded degradation.
    // - sessionDisposed: true on every exchange (the single session is on
    //   record as disposed); no ambiguity flags (no text-bearing consumers).
    const expected = [];
    for (let i = 800; i < 1_000; i += 2) {
      expected.push({
        question: questionOf(i), mcpSessionId: SESSION, anchorEventId: `q-${i}`, time: queryTime(i),
        answerNotRecorded: true, sessionDisposed: true,
      });
    }
    for (let i = 0; i < 800; i++) {
      expected.push({
        question: questionOf(i), answer: `answer ${i}`, contextAsOf: undefined, mcpSessionId: SESSION,
        anchorEventId: `a-${i}`, time: answerTime(i), sessionDisposed: true,
      });
    }
    for (let j = 0; j < 100; j++) {
      expected.push({
        question: questionOf(801 + 2 * j), refused: true, refusalReason: "out of scope",
        contextAsOf: undefined, mcpSessionId: SESSION, anchorEventId: `r-${j}`, time: refusalTime(j), sessionDisposed: true,
      });
    }

    const read = projectWithReceipt(events, 1_500,
      "UT-CONSOLE-442-001: 20,000-event trail projected");
    expect(read).toEqual({ status: "ready", exchanges: expected });
  });
});

describe("UT-CONSOLE-442-002: an outcome whose session no query holds stays unpaired on a multi-session trail (#442 bucket-miss arm)", () => {
  it("fails closed: the answer renders as an orphan and its would-be query degrades to answerNotRecorded", () => {
    // #442 (post-implementation line-trace finding 1): pins the
    // queriesBySession bucket-miss arm (candidateScopeOf's ?? [] fallback)
    // that replaced the former empty-filter pass. Named defect: a
    // regression that DROPPED the empty-scope rule would cross-pair the
    // sess-b answer with the sess-a query, fabricating a match the
    // multi-session fence exists to prevent (post-implementation review,
    // store finding 6: cross-pairing only while the trail holds a single
    // session). Control objective: FedRAMP AU-2/AU-3 — the exchange is
    // reconstructable without fabricated attribution.
    const read = projectFollowupTranscript([
      followupEvent("evt-q-a", FOLLOWUP_EVENT_TYPES.queryReceived, { time: "2026-02-01T10:00:00Z", question: "q in sess-a", mcpSessionId: "sess-a" }),
      followupEvent("evt-a-b", FOLLOWUP_EVENT_TYPES.answerDelivered, { time: "2026-02-01T10:01:00Z", answer: "a in sess-b", mcpSessionId: "sess-b" }),
    ]);
    expect(read.status).toBe("ready");
    if (read.status !== "ready") return;
    expect(read.exchanges).toHaveLength(2);
    // The sess-a query has no sess-a outcome: honest unanswered degradation.
    expect(read.exchanges.find((e) => e.anchorEventId === "evt-q-a")).toMatchObject({ question: "q in sess-a", answerNotRecorded: true, mcpSessionId: "sess-a" });
    // The sess-b answer finds no sess-b query: orphan, never cross-paired.
    expect(read.exchanges.find((e) => e.anchorEventId === "evt-a-b")).toMatchObject({ question: undefined, answer: "a in sess-b", mcpSessionId: "sess-b" });
  });
});

describe("UT-CONSOLE-442-003: all-FIFO trail at the scan bound pairs linearly — the per-bucket cursor (CodeRabbit PR #452 review)", () => {
  it("projects the 10k×10k legacy-FIFO trail to the exact ordered reconstruction and records wall time as the receipt", () => {
    // Control objectives: FedRAMP AU-2/AU-3 — reconstructability at the
    // scan bound's worst followup-only shape. The CodeRabbit PR #452
    // review finding (Minor): takeQuery's first-match scan restarted at
    // the bucket head per outcome, re-skipping the consumed prefix —
    // quadratic on all-FIFO trails (measured before the per-bucket
    // cursor: ≈ 720 ms on this trail). The cursor skips only entries
    // already consumed when the scan last ended; unconsumed entries
    // failing the current outcome's predicates are never advanced past.
    // Wall time is recorded as the receipt; only the 500 ms
    // pathological-regression bound is asserted (single owner-
    // dispositioned retry — no isolated benchmark hardware, plan §2).
    const SESSION = "sess-fu-1";
    // Shared trailTime shape (OCR round-2 finding: duplicated
    // pad/time-template with UT-CONSOLE-442-001); answers base at hour 20
    // so every answer follows every query (hour rollover keeps the
    // whole-second keys unique and ascending with i).
    const queryTime = trailTime.bind(undefined, 10);
    const answerTime = trailTime.bind(undefined, 20);

    const events: AuditEventRecord[] = [];
    for (let i = 0; i < 10_000; i++) {
      events.push(followupEvent(`q-${i}`, FOLLOWUP_EVENT_TYPES.queryReceived, {
        time: queryTime(i), question: `question ${i}`, mcpSessionId: SESSION,
      }));
      events.push(followupEvent(`a-${i}`, FOLLOWUP_EVENT_TYPES.answerDelivered, {
        time: answerTime(i), answer: `answer ${i}`, mcpSessionId: SESSION,
      }));
    }
    expect(events).toHaveLength(20_000);

    // Expected: answers ascend in time; each a-i consumes the earliest
    // unconsumed query — q-i (all queries precede all answers). No
    // disposals, no ambiguity (unique texts), no unanswered queries.
    const expected = [];
    for (let i = 0; i < 10_000; i++) {
      expected.push({
        question: `question ${i}`, answer: `answer ${i}`, contextAsOf: undefined,
        mcpSessionId: SESSION, anchorEventId: `a-${i}`, time: answerTime(i),
      });
    }

    // OCR round-1 finding 4 (medium): the bound is CALIBRATED to
    // discriminate the named regression — the pre-cursor code measured
    // ≈ 720 ms on this trail and must FAIL the cell, while 500 ms keeps
    // ~7× headroom over the post-cursor 67 ms so a saturated CI node
    // (with the single owner-dispositioned retry) does not flake it. This
    // is still a pathological-regression bound, not the owner's 25 ms
    // budget: wall time is recorded as the receipt (plan §2).
    const read = projectWithReceipt(events, 500,
      "UT-CONSOLE-442-003: 20,000-event all-FIFO trail projected");
    expect(read).toEqual({ status: "ready", exchanges: expected });
  });
});

// The empty-string payload ruling (docs/tests/415/IMPLEMENTATION_PLAN.md):
// "" is a preserved record anomaly consumed by name; presence, emptiness
// and demand are separate rules (plan §1). Control objectives:
// FedRAMP AU-2/AU-3, AC-6, SI-10; SOC2 CC7.2; OWASP ASVS V5.1.

describe("UT-CONSOLE-415-002: an outcome's \"\" question is not carried text — it pairs chronologically, and the query's text wins (AU-2/AU-3)", () => {
  it("a \"\"-question answer pairs its real-text query: one exchange, the asked question, no fabricated answerNotRecorded", () => {
    // Pre-fix defect: the text-match arm gated pairing on
    // requireQuestionText "" and refused the query's real
    // text — the answered question rendered unanswered and the exchange's
    // question masqueraded as the carried "".
    const read = projectFollowupTranscript([
      followupEvent("evt-q", FOLLOWUP_EVENT_TYPES.queryReceived, { question: "what changed?", time: "2026-02-01T10:00:00Z" }),
      followupEvent("evt-a", FOLLOWUP_EVENT_TYPES.answerDelivered, { question: "", answer: "scaled to 3", time: "2026-02-01T10:01:00Z" }),
    ]);
    expect(read.status).toBe("ready");
    if (read.status !== "ready") return;
    expect(read.exchanges).toHaveLength(1);
    expect(read.exchanges[0]).toMatchObject({
      question: "what changed?",
      answer: "scaled to 3",
      anchorEventId: "evt-a",
    });
    expect(read.exchanges[0].answerNotRecorded).toBeUndefined();
  });
});

describe("UT-CONSOLE-415-003: the refusal arm mirrors the pairing fix and flags its empty reason (AC-6)", () => {
  it("a \"\"-question refusal with refusal_reason \"\" pairs its query and carries refusalReasonEmptyOnRecord", () => {
    // Pre-fix defect: the refusal arm had no empty-reason flag —
    // asymmetric with answerEmptyOnRecord — and the
    // "" question broke pairing exactly like the answer arm's.
    const read = projectFollowupTranscript([
      followupEvent("evt-q", FOLLOWUP_EVENT_TYPES.queryReceived, { question: "can you restart prod?", time: "2026-02-01T10:00:00Z" }),
      followupEvent("evt-r", FOLLOWUP_EVENT_TYPES.outOfScopeRefused, { question: "", refusalReason: "", time: "2026-02-01T10:01:00Z" }),
    ]);
    expect(read.status).toBe("ready");
    if (read.status !== "ready") return;
    expect(read.exchanges).toHaveLength(1);
    expect(read.exchanges[0]).toMatchObject({
      question: "can you restart prod?",
      refused: true,
      refusalReason: "",
      refusalReasonEmptyOnRecord: true,
      anchorEventId: "evt-r",
    });
    expect(read.exchanges[0].answerNotRecorded).toBeUndefined();
  });
});

describe("UT-CONSOLE-415-004: an unpaired \"\"-question outcome keeps its own \"\" — named at render, never masked as absent", () => {
  it("an orphan \"\"-question answer renders 'Question: empty on the record' beside its answer", () => {
    const events = [
      followupEvent("evt-a", FOLLOWUP_EVENT_TYPES.answerDelivered, { question: "", answer: "scaled to 3" }),
    ];
    const read = projectFollowupTranscript(events);
    expect(read.status).toBe("ready");
    if (read.status !== "ready") return;
    expect(read.exchanges).toHaveLength(1);
    // exchangeQuestionOf("", undefined) → "": the anomaly stays named.
    expect(read.exchanges[0].question).toBe("");
    render(<AuditTrailScreen route={parseConsoleRoute("/audit", "?correlation=corr-1")!} auditAccess read={{ status: "ready", lifecycle: { correlationId: "corr-1", caseId: "case-1", events } }} />);
    expect(screen.getByText("Question: empty on the record")).toBeVisible();
    expect(screen.getByText("Answer: scaled to 3")).toBeVisible();
    expect(screen.queryByText(/No answer is recorded/)).not.toBeInTheDocument();
  });
});

describe("UT-CONSOLE-415-005: the refusal-empty prose survives the flag-driven rewrite (AC-6)", () => {
  it("refusal_reason \"\" renders 'Refused: the refusal reason is empty on the record.' with kind refused", () => {
    const events = [
      followupEvent("evt-r", FOLLOWUP_EVENT_TYPES.outOfScopeRefused, { question: "can you restart prod?", refusalReason: "" }),
    ];
    render(<AuditTrailScreen route={parseConsoleRoute("/audit", "?correlation=corr-1")!} auditAccess read={{ status: "ready", lifecycle: { correlationId: "corr-1", caseId: "case-1", events } }} />);
    const prose = screen.getByText("Refused: the refusal reason is empty on the record.");
    expect(prose).toBeVisible();
    expect(prose.closest("li")?.getAttribute("data-followup-exchange")).toBe("refused");
  });

  it("an ORPHAN \"\"-question refusal keeps its own \"\" — named at render, never masked as absent (ensemble round 2, run2 probe gap)", () => {
    // The refusal twin of UT-CONSOLE-415-004's answer orphan:
    // exchangeQuestionOf("", undefined) → "" on the refusal arm too.
    const events = [
      followupEvent("evt-r", FOLLOWUP_EVENT_TYPES.outOfScopeRefused, { question: "", refusalReason: "" }),
    ];
    render(<AuditTrailScreen route={parseConsoleRoute("/audit", "?correlation=corr-1")!} auditAccess read={{ status: "ready", lifecycle: { correlationId: "corr-1", caseId: "case-1", events } }} />);
    expect(screen.getByText("Question: empty on the record")).toBeVisible();
    expect(screen.getByText("Refused: the refusal reason is empty on the record.")).toBeVisible();
    expect(screen.queryByText(/No answer is recorded/)).not.toBeInTheDocument();
  });
});

describe("UT-CONSOLE-496-001: the empty-anomaly arm is trim-aware — a whitespace-only refusal reason never renders the dangling prefix (SI-10)", () => {
  // CONTRACT: a whitespace-only reason renders the anomaly by name, never
  // the dangling "Refused: " prefix; the parser's preservation pin
  // (UT-CONSOLE-480-004) is untouched by the render-side trim arm.
  it("the refusalText ladder: \" \" / \"\\t\\n\" name the empty anomaly; \" x \" stays verbatim; undefined keeps the fallback", () => {
    expect(refusalText(" ")).toBe("Refused: the refusal reason is empty on the record.");
    expect(refusalText("\t\n")).toBe("Refused: the refusal reason is empty on the record.");
    // The rule is String.prototype.trim's whitespace semantics, never
    // ASCII-only: the Unicode space separators (NBSP, ideographic space)
    // are trim-empty here too (fixture-pass boundary probe). Escaped, not
    // literal — invisible literals are indistinguishable from plain
    // spaces in review and editors may normalize them.
    expect(refusalText("\u00a0\u3000")).toBe("Refused: the refusal reason is empty on the record.");
    expect(refusalText(" outside context ")).toBe("Refused:  outside context ");
    expect(refusalText(undefined)).toBe("Refused: the question is outside the recorded as-of-terminal context.");
  });

  it("a whitespace-only refusal reason renders the anomaly prose on the audit surface; the projection keeps the raw value and flags trim-empty in lockstep", () => {
    const events = [
      followupEvent("evt-r", FOLLOWUP_EVENT_TYPES.outOfScopeRefused, { question: "can you restart prod?", refusalReason: " " }),
    ];
    const read = projectFollowupTranscript(events);
    expect(read.status).toBe("ready");
    if (read.status !== "ready") return;
    expect(read.exchanges[0].refusalReason).toBe(" ");
    expect(read.exchanges[0].refusalReasonEmptyOnRecord).toBe(true);
    render(<AuditTrailScreen route={parseConsoleRoute("/audit", "?correlation=corr-1")!} auditAccess read={{ status: "ready", lifecycle: { correlationId: "corr-1", caseId: "case-1", events } }} />);
    expect(screen.getByText("Refused: the refusal reason is empty on the record.")).toBeVisible();
  });

  it("the reason-\" \" fallback shape (refusal_reason absent, generic reason whitespace-only) flags and renders identically to the refusal_reason column", () => {
    // CONTRACT: the flag keys on the RESOLVED value (refusal_reason,
    // falling back to the generic reason column) — both columns feed
    // the same single emptiness rule.
    const events = [
      followupEvent("evt-r", FOLLOWUP_EVENT_TYPES.outOfScopeRefused, { question: "can you restart prod?", refusalReason: undefined, reason: " " }),
    ];
    const read = projectFollowupTranscript(events);
    expect(read.status).toBe("ready");
    if (read.status !== "ready") return;
    expect(read.exchanges[0].refusalReason).toBe(" ");
    expect(read.exchanges[0].refusalReasonEmptyOnRecord).toBe(true);
    render(<AuditTrailScreen route={parseConsoleRoute("/audit", "?correlation=corr-1")!} auditAccess read={{ status: "ready", lifecycle: { correlationId: "corr-1", caseId: "case-1", events } }} />);
    expect(screen.getByText("Refused: the refusal reason is empty on the record.")).toBeVisible();
  });
});

describe("UT-CONSOLE-415-006: demand requires text equality — a \"\"-question outcome never suppresses another consumer's disclosure (AU-2/AU-3)", () => {
  it("the balanced group: a-blank pairs chronologically, a-real text-matches, both exchanges flag, nothing renders unanswered", () => {
    // The balanced-group trace: presence-based demand let
    // a-blank count as a "what changed?" consumer (2 attempts ≤ 2
    // consumers) and silently suppressed the ambiguity flags this trail
    // fires today. Under the equality rule a-blank is not demand; the
    // group stays ambiguous and BOTH outcome exchanges flag.
    const read = projectFollowupTranscript([
      followupEvent("evt-q1", FOLLOWUP_EVENT_TYPES.queryReceived, { question: "what changed?", time: "2026-02-01T10:01:00Z" }),
      followupEvent("evt-q2", FOLLOWUP_EVENT_TYPES.queryReceived, { question: "what changed?", time: "2026-02-01T10:02:00Z" }),
      followupEvent("evt-a-blank", FOLLOWUP_EVENT_TYPES.answerDelivered, { question: "", answer: "blank's answer", time: "2026-02-01T10:03:00Z" }),
      followupEvent("evt-a-real", FOLLOWUP_EVENT_TYPES.answerDelivered, { question: "what changed?", answer: "real's answer", time: "2026-02-01T10:04:00Z" }),
    ]);
    expect(read.status).toBe("ready");
    if (read.status !== "ready") return;
    expect(read.exchanges).toHaveLength(2);
    const blank = read.exchanges.find((e) => e.anchorEventId === "evt-a-blank");
    const real = read.exchanges.find((e) => e.anchorEventId === "evt-a-real");
    expect(blank?.question).toBe("what changed?");
    expect(real?.question).toBe("what changed?");
    expect(blank?.attributionAmbiguous).toBe(true);
    expect(real?.attributionAmbiguous).toBe(true);
    expect(read.exchanges.find((e) => e.answerNotRecorded === true)).toBeUndefined();
  });
});

describe("UT-CONSOLE-415-007: the P18-mirror residual — a \"\"-question outcome consuming a different-text group's attempts stays unflagged", () => {
  it("a \"\"-question answer FIFO-pairs one of two identical-text attempts; neither exchange flags (the textless-residual class)", () => {
    // Plan residual §5.4: excluded from a different-text group's demand
    // by the equality rule, the ""-outcome is exactly the P18
    // owner-dispositioned textless-residual class — pinned so it cannot
    // silently become flag-suppressing or flag-fabricating.
    const read = projectFollowupTranscript([
      followupEvent("evt-q1", FOLLOWUP_EVENT_TYPES.queryReceived, { question: "what changed?", time: "2026-02-01T10:01:00Z" }),
      followupEvent("evt-q2", FOLLOWUP_EVENT_TYPES.queryReceived, { question: "what changed?", time: "2026-02-01T10:02:00Z" }),
      followupEvent("evt-a", FOLLOWUP_EVENT_TYPES.answerDelivered, { question: "", answer: "scaled to 3", time: "2026-02-01T10:03:00Z" }),
    ]);
    expect(read.status).toBe("ready");
    if (read.status !== "ready") return;
    expect(read.exchanges).toHaveLength(2);
    const answered = read.exchanges.find((e) => e.answer === "scaled to 3");
    const unanswered = read.exchanges.find((e) => e.answerNotRecorded === true);
    expect(answered?.question).toBe("what changed?");
    expect(answered).toBeDefined();
    expect(answered?.attributionAmbiguous).toBeUndefined();
    expect(unanswered).toBeDefined();
    expect(unanswered?.attributionAmbiguous).toBeUndefined();
  });
});

describe("UT-CONSOLE-415-008: the flag keys on the resolved value — reason \"\" with refusal_reason absent flags and renders the empty-reason prose (AC-6)", () => {
  it("projects and renders the reason-\"\" fallback shape", () => {
    // A raw-column flag would leave this shape unflagged and flip the
    // prose to the outside-context line.
    const events = [
      followupEvent("evt-r", FOLLOWUP_EVENT_TYPES.outOfScopeRefused, { question: "can you restart prod?", refusalReason: undefined, reason: "" }),
    ];
    const read = projectFollowupTranscript(events);
    expect(read.status).toBe("ready");
    if (read.status !== "ready") return;
    expect(read.exchanges[0].refusalReason).toBe("");
    expect(read.exchanges[0].refusalReasonEmptyOnRecord).toBe(true);
    render(<AuditTrailScreen route={parseConsoleRoute("/audit", "?correlation=corr-1")!} auditAccess read={{ status: "ready", lifecycle: { correlationId: "corr-1", caseId: "case-1", events } }} />);
    expect(screen.getByText("Refused: the refusal reason is empty on the record.")).toBeVisible();
  });
});

describe("UT-CONSOLE-415-009: whitespace-only question text stays server-owned text — the \"\" anomaly class is exactly the empty string", () => {
  it("a \" \"-question outcome keeps the text-match arm: it does not FIFO-pair a different-text query", () => {
    // Pins the ruling's out-of-scope boundary (plan §1, r6490775600
    // precedent: opaque server-owned values compared as received, never
    // trimmed): " " is TEXT, so the outcome orphans exactly like a
    // mistyped real text — it never falls to the chronological arm the
    // "" anomaly takes.
    const read = projectFollowupTranscript([
      followupEvent("evt-q", FOLLOWUP_EVENT_TYPES.queryReceived, { question: "what changed?", time: "2026-02-01T10:00:00Z" }),
      followupEvent("evt-a", FOLLOWUP_EVENT_TYPES.answerDelivered, { question: " ", answer: "scaled to 3", time: "2026-02-01T10:01:00Z" }),
    ]);
    expect(read.status).toBe("ready");
    if (read.status !== "ready") return;
    expect(read.exchanges).toHaveLength(2);
    const orphan = read.exchanges.find((e) => e.anchorEventId === "evt-a");
    expect(orphan?.question).toBe(" ");
    expect(orphan?.answerNotRecorded).toBeUndefined();
    expect(read.exchanges.find((e) => e.answerNotRecorded === true)?.question).toBe("what changed?");
  });
});

describe("UT-CONSOLE-415-010: the exchange-id arm's \"\"-question outcome — the linked query's text wins", () => {
  it("an id-paired outcome carrying question \"\" renders its linked query's text, never the masqueraded \"\"", () => {
    // The id-paired arm also flows through exchangeQuestionOf — the
    // former derivation rendered event.question ?? query
    // (the "" masquerade); pinned so the arm cannot regress.
    const read = projectFollowupTranscript([
      followupEvent("evt-q", FOLLOWUP_EVENT_TYPES.queryReceived, { question: "linked question", time: "2026-02-01T10:00:00Z", followupExchangeId: "ex-Q" }),
      followupEvent("evt-a", FOLLOWUP_EVENT_TYPES.answerDelivered, { question: "", answer: "scaled to 3", time: "2026-02-01T10:05:00Z", followupExchangeId: "ex-Q" }),
    ]);
    expect(read.status).toBe("ready");
    if (read.status !== "ready") return;
    expect(read.exchanges).toHaveLength(1);
    expect(read.exchanges[0]).toMatchObject({
      question: "linked question",
      answer: "scaled to 3",
      anchorEventId: "evt-a",
    });
    expect(read.exchanges[0].answerNotRecorded).toBeUndefined();
  });
});

describe("UT-CONSOLE-415-011: unmatched text-bearing outcomes keep their text evidence in the ambiguity decision (AU-2/AU-3)", () => {
  it("two blank-question outcomes consume both attempts; the later text-bearing outcome's evidence still flags the guesses", () => {
    // The bot-review trace: the merge base left the blank outcomes
    // unmatched, matched the text-bearing outcome, and warned; the
    // chronological pairing must not silently drop that warning — the
    // blanks' exchanges disclose their guesses via the group the
    // unmatched outcome's text evidence keeps ambiguous.
    const read = projectFollowupTranscript([
      followupEvent("evt-q1", FOLLOWUP_EVENT_TYPES.queryReceived, { question: "what changed?", time: "2026-02-01T10:01:00Z" }),
      followupEvent("evt-q2", FOLLOWUP_EVENT_TYPES.queryReceived, { question: "what changed?", time: "2026-02-01T10:02:00Z" }),
      followupEvent("evt-blank-1", FOLLOWUP_EVENT_TYPES.answerDelivered, { question: "", answer: "first blank's answer", time: "2026-02-01T10:03:00Z" }),
      followupEvent("evt-blank-2", FOLLOWUP_EVENT_TYPES.answerDelivered, { question: "", answer: "second blank's answer", time: "2026-02-01T10:04:00Z" }),
      followupEvent("evt-real", FOLLOWUP_EVENT_TYPES.answerDelivered, { question: "what changed?", answer: "text-bearing answer", time: "2026-02-01T10:05:00Z" }),
    ]);
    expect(read.status).toBe("ready");
    if (read.status !== "ready") return;
    expect(read.exchanges).toHaveLength(3);
    expect(read.exchanges.find((e) => e.answerNotRecorded === true)).toBeUndefined();
    const blank1 = read.exchanges.find((e) => e.anchorEventId === "evt-blank-1");
    const blank2 = read.exchanges.find((e) => e.anchorEventId === "evt-blank-2");
    expect(blank1?.attributionAmbiguous).toBe(true);
    expect(blank2?.attributionAmbiguous).toBe(true);
    const real = read.exchanges.find((e) => e.anchorEventId === "evt-real");
    expect(real?.question).toBe("what changed?");
    // The unmatched outcome's own exchange flags under the same
    // per-exchange rule: which attempt it answers is underdetermined
    // (both attempts could have preceded it, both were claimed by blanks).
    expect(real?.attributionAmbiguous).toBe(true);
  });
});

describe("UT-CONSOLE-415-012: a notAfter-ineligible orphan never inflates demand — it cannot suppress another exchange's warning (AU-2/AU-3)", () => {
  it("an orphan predating every attempt is determinately orphaned; the matched consumer and the leftover attempt still flag", () => {
    // The suppression trace: counting the unreachable orphan as demand
    // made consumers 2 vs eligible attempts 2 — silently unflagging the
    // genuinely ambiguous matched outcome and unanswered attempt.
    const read = projectFollowupTranscript([
      followupEvent("evt-orphan-early", FOLLOWUP_EVENT_TYPES.answerDelivered, { question: "what changed?", answer: "orphan predating every attempt", time: "2026-02-01T10:00:00Z" }),
      followupEvent("evt-q1", FOLLOWUP_EVENT_TYPES.queryReceived, { question: "what changed?", time: "2026-02-01T10:01:00Z" }),
      followupEvent("evt-q2", FOLLOWUP_EVENT_TYPES.queryReceived, { question: "what changed?", time: "2026-02-01T10:02:00Z" }),
      followupEvent("evt-real", FOLLOWUP_EVENT_TYPES.answerDelivered, { question: "what changed?", answer: "matched answer", time: "2026-02-01T10:03:00Z" }),
    ]);
    expect(read.status).toBe("ready");
    if (read.status !== "ready") return;
    const orphan = read.exchanges.find((e) => e.anchorEventId === "evt-orphan-early");
    const real = read.exchanges.find((e) => e.anchorEventId === "evt-real");
    const unanswered = read.exchanges.find((e) => e.answerNotRecorded === true);
    expect(orphan).toBeDefined();
    expect(orphan?.attributionAmbiguous).toBeUndefined();
    expect(real).toBeDefined();
    expect(real?.attributionAmbiguous).toBe(true);
    expect(unanswered).toBeDefined();
    expect(unanswered?.attributionAmbiguous).toBe(true);
  });
});

describe("UT-CONSOLE-415-013: the refusal branch of the unmatched-text machinery — same demand gate, same per-exchange flag (AC-6)", () => {
  it("two blank-question refusals consume both attempts; the unmatched text-bearing refusal flags under the same rule", () => {
    // Both outcome branches push to the unmatched collection; the
    // refusal arm must behave identically to the answer arm the
    // sibling cells pin (the two-blank trace leaves the text-bearing
    // refusal nothing to match).
    const read = projectFollowupTranscript([
      followupEvent("evt-q1", FOLLOWUP_EVENT_TYPES.queryReceived, { question: "can you restart prod?", time: "2026-02-01T10:01:00Z" }),
      followupEvent("evt-q2", FOLLOWUP_EVENT_TYPES.queryReceived, { question: "can you restart prod?", time: "2026-02-01T10:02:00Z" }),
      followupEvent("evt-blank-r-1", FOLLOWUP_EVENT_TYPES.outOfScopeRefused, { question: "", refusalReason: "outside the terminal context", time: "2026-02-01T10:03:00Z" }),
      followupEvent("evt-blank-r-2", FOLLOWUP_EVENT_TYPES.outOfScopeRefused, { question: "", refusalReason: "outside the terminal context", time: "2026-02-01T10:04:00Z" }),
      followupEvent("evt-real-r", FOLLOWUP_EVENT_TYPES.outOfScopeRefused, { question: "can you restart prod?", refusalReason: "outside the terminal context", time: "2026-02-01T10:05:00Z" }),
    ]);
    expect(read.status).toBe("ready");
    if (read.status !== "ready") return;
    expect(read.exchanges.find((e) => e.answerNotRecorded === true)).toBeUndefined();
    const blankRefusals = read.exchanges.filter((e) => e.anchorEventId.startsWith("evt-blank-r"));
    expect(blankRefusals).toHaveLength(2);
    for (const exchange of blankRefusals) {
      expect(exchange.attributionAmbiguous).toBe(true);
    }
    const realRefusal = read.exchanges.find((e) => e.anchorEventId === "evt-real-r");
    expect(realRefusal).toBeDefined();
    expect(realRefusal?.attributionAmbiguous).toBe(true);
    expect(realRefusal?.question).toBe("can you restart prod?");
  });
});

describe("UT-CONSOLE-415-014: one attempt, two claimants — the blank pairs, the text-bearing outcome orphans; no flag (the single-attempt class)", () => {
  it("renders two answered exchanges unflagged; the ambiguity flag's scope is attempt-attribution, not outcome-authenticity", () => {
    // With ONE attempt there is nothing underdetermined about WHICH
    // attempt each outcome answers (the flag's pinned scope); which
    // OUTCOME is the real answer is a different axis, unflagged in the
    // merge base too. Pinned so the shape cannot silently drift; named
    // as a plan residual for the owner.
    const read = projectFollowupTranscript([
      followupEvent("evt-q", FOLLOWUP_EVENT_TYPES.queryReceived, { question: "what changed?", time: "2026-02-01T10:01:00Z" }),
      followupEvent("evt-blank", FOLLOWUP_EVENT_TYPES.answerDelivered, { question: "", answer: "blank's answer", time: "2026-02-01T10:02:00Z" }),
      followupEvent("evt-real", FOLLOWUP_EVENT_TYPES.answerDelivered, { question: "what changed?", answer: "real's answer", time: "2026-02-01T10:03:00Z" }),
    ]);
    expect(read.status).toBe("ready");
    if (read.status !== "ready") return;
    expect(read.exchanges).toHaveLength(2);
    for (const exchange of read.exchanges) {
      expect(exchange.attributionAmbiguous).toBeUndefined();
    }
    const blank = read.exchanges.find((e) => e.anchorEventId === "evt-blank");
    expect(blank?.question).toBe("what changed?");
  });
});

describe("UT-CONSOLE-415-015: an incomplete trail renders the ambiguity notes scoped to the loaded trail — no unloaded-page fabrication, no on-the-record overclaim", () => {
  it("the all-outcome-flag shape (011's trail) renders three loaded-trail-scoped ambiguity notes under trailIncomplete", () => {
    // The all-outcome-flag population has no unanswered entry to carry
    // the incomplete hedge — the note's own prose must scope honestly.
    const events = [
      followupEvent("evt-q1", FOLLOWUP_EVENT_TYPES.queryReceived, { question: "what changed?", time: "2026-02-01T10:01:00Z" }),
      followupEvent("evt-q2", FOLLOWUP_EVENT_TYPES.queryReceived, { question: "what changed?", time: "2026-02-01T10:02:00Z" }),
      followupEvent("evt-blank-1", FOLLOWUP_EVENT_TYPES.answerDelivered, { question: "", answer: "first blank's answer", time: "2026-02-01T10:03:00Z" }),
      followupEvent("evt-blank-2", FOLLOWUP_EVENT_TYPES.answerDelivered, { question: "", answer: "second blank's answer", time: "2026-02-01T10:04:00Z" }),
      followupEvent("evt-real", FOLLOWUP_EVENT_TYPES.answerDelivered, { question: "what changed?", answer: "text-bearing answer", time: "2026-02-01T10:05:00Z" }),
    ];
    const { container } = render(<AuditTrailScreen route={parseConsoleRoute("/audit", "?correlation=corr-1")!} auditAccess trailIncomplete read={{ status: "ready", lifecycle: { correlationId: "corr-1", caseId: "case-1", events } }} />);
    const notes = container.querySelectorAll('[data-followup-ambiguity="true"]');
    expect(notes).toHaveLength(3);
    for (const note of notes) {
      expect(note.textContent).toMatch(/determinately answered in the loaded trail/);
    }
    expect(screen.getAllByText(/not derivable from the loaded trail/)).toHaveLength(3);
    expect(screen.queryByText(/The trail is not fully loaded/)).toBeNull();
  });
});

describe("UT-CONSOLE-415-016: the void-link door — a failed exchange-id link excludes the outcome from demand; the group's flag is suppressed (residual 5.7)", () => {
  it("the 011 trail with the text outcome's id duplicated across outcomes fires ZERO flags where the id-less twin fires three", () => {
    // The corruption arm of the zero-consumer class: the duplicate id
    // fails BOTH linked outcomes closed (the symmetric duplicate-id
    // fail-closed rule), and
    // the id-bearing exclusion keeps them out of the unmatched-demand
    // collection — the blanks' FIFO guesses render as determinate
    // answers. Pinned so the shape cannot silently drift; the demand
    // extension is owner-gated (plan residual 5.7).
    const read = projectFollowupTranscript([
      followupEvent("evt-q1", FOLLOWUP_EVENT_TYPES.queryReceived, { question: "what changed?", time: "2026-02-01T10:01:00Z" }),
      followupEvent("evt-q2", FOLLOWUP_EVENT_TYPES.queryReceived, { question: "what changed?", time: "2026-02-01T10:02:00Z" }),
      followupEvent("evt-blank-1", FOLLOWUP_EVENT_TYPES.answerDelivered, { question: "", answer: "first blank's answer", time: "2026-02-01T10:03:00Z" }),
      followupEvent("evt-blank-2", FOLLOWUP_EVENT_TYPES.answerDelivered, { question: "", answer: "second blank's answer", time: "2026-02-01T10:04:00Z" }),
      followupEvent("evt-real-1", FOLLOWUP_EVENT_TYPES.answerDelivered, { question: "what changed?", answer: "first linked answer", time: "2026-02-01T10:05:00Z", followupExchangeId: "ex-D" }),
      followupEvent("evt-real-2", FOLLOWUP_EVENT_TYPES.answerDelivered, { question: "what changed?", answer: "second linked answer", time: "2026-02-01T10:06:00Z", followupExchangeId: "ex-D" }),
    ]);
    expect(read.status).toBe("ready");
    if (read.status !== "ready") return;
    expect(read.exchanges).toHaveLength(4);
    expect(read.exchanges.find((e) => e.answerNotRecorded === true)).toBeUndefined();
    for (const exchange of read.exchanges) {
      expect(exchange.attributionAmbiguous).toBeUndefined();
    }
  });
});

describe("UT-CONSOLE-415-017: pairing's session eligibility gates unmatched demand — a \"\"-session outcome cannot claim omitted-session attempts (AU-2/AU-3)", () => {
  it("the multi-session trail retains the valid answer's and leftover query's warnings; the \"\"-session answer stays determinately session-orphaned", () => {
    // The bot's trace: the group key merges omitted and \"\" session ids,
    // the pairing scope does not — counting the \"\"-session answer as
    // demand for omitted-session attempts suppressed warnings the merge
    // base retained. The disposed event makes the trail multi-session
    // (crossBucketSafe false), which is what separates the scopes.
    const read = projectFollowupTranscript([
      followupEvent("evt-q1", FOLLOWUP_EVENT_TYPES.queryReceived, { question: "what changed?", time: "2026-02-01T10:01:00Z", mcpSessionId: undefined }),
      followupEvent("evt-q2", FOLLOWUP_EVENT_TYPES.queryReceived, { question: "what changed?", time: "2026-02-01T10:02:00Z", mcpSessionId: undefined }),
      followupEvent("evt-a1", FOLLOWUP_EVENT_TYPES.answerDelivered, { question: "what changed?", answer: "valid answer", time: "2026-02-01T10:03:00Z", mcpSessionId: undefined }),
      followupEvent("evt-d", FOLLOWUP_EVENT_TYPES.sessionDisposed, { time: "2026-02-01T10:04:00Z", mcpSessionId: "sess-other" }),
      followupEvent("evt-a2", FOLLOWUP_EVENT_TYPES.answerDelivered, { question: "what changed?", answer: "empty-session answer", time: "2026-02-01T10:05:00Z", mcpSessionId: "" }),
    ]);
    expect(read.status).toBe("ready");
    if (read.status !== "ready") return;
    const valid = read.exchanges.find((e) => e.anchorEventId === "evt-a1");
    const emptySession = read.exchanges.find((e) => e.anchorEventId === "evt-a2");
    const unanswered = read.exchanges.find((e) => e.answerNotRecorded === true);
    expect(valid).toBeDefined();
    expect(valid?.attributionAmbiguous).toBe(true);
    expect(unanswered).toBeDefined();
    expect(unanswered?.attributionAmbiguous).toBe(true);
    // Determinately session-orphaned: its pairing scope reaches none of
    // the group's attempts, so its attribution is not underdetermined.
    expect(emptySession).toBeDefined();
    expect(emptySession?.attributionAmbiguous).toBeUndefined();
  });
});

describe("UT-CONSOLE-415-018: the determinate-claim capacity rule — an unmatched outcome claiming only determinately-matched attempts never inflates demand", () => {
  it("the q1, a1, orphan, q2, q3, a2 trace retains the late answer's and leftover attempt's warnings; the orphan stays unflagged", () => {
    // The bot's capacity trace: a1 and the orphan can both answer only
    // q1 — counting the orphan as another consumer made 3 consumers vs
    // 3 eligible attempts and suppressed warnings the merge base
    // retained. q1 is determinately claimed by a1's text match, so the
    // orphan adds no attribution pressure.
    const read = projectFollowupTranscript([
      followupEvent("evt-q1", FOLLOWUP_EVENT_TYPES.queryReceived, { question: "what changed?", time: "2026-02-01T10:01:00Z" }),
      followupEvent("evt-a1", FOLLOWUP_EVENT_TYPES.answerDelivered, { question: "what changed?", answer: "first answer", time: "2026-02-01T10:02:00Z" }),
      followupEvent("evt-orphan", FOLLOWUP_EVENT_TYPES.answerDelivered, { question: "what changed?", answer: "orphan answer", time: "2026-02-01T10:03:00Z" }),
      followupEvent("evt-q2", FOLLOWUP_EVENT_TYPES.queryReceived, { question: "what changed?", time: "2026-02-01T10:04:00Z" }),
      followupEvent("evt-q3", FOLLOWUP_EVENT_TYPES.queryReceived, { question: "what changed?", time: "2026-02-01T10:05:00Z" }),
      followupEvent("evt-a2", FOLLOWUP_EVENT_TYPES.answerDelivered, { question: "what changed?", answer: "late answer", time: "2026-02-01T10:06:00Z" }),
    ]);
    expect(read.status).toBe("ready");
    if (read.status !== "ready") return;
    const orphan = read.exchanges.find((e) => e.anchorEventId === "evt-orphan");
    const late = read.exchanges.find((e) => e.anchorEventId === "evt-a2");
    const unanswered = read.exchanges.find((e) => e.answerNotRecorded === true);
    expect(orphan).toBeDefined();
    expect(orphan?.attributionAmbiguous).toBeUndefined();
    expect(late).toBeDefined();
    expect(late?.attributionAmbiguous).toBe(true);
    expect(unanswered).toBeDefined();
    expect(unanswered?.attributionAmbiguous).toBe(true);
  });

  it("the refusal arm of the same capacity rule", () => {
    const read = projectFollowupTranscript([
      followupEvent("evt-q1", FOLLOWUP_EVENT_TYPES.queryReceived, { question: "can you restart prod?", time: "2026-02-01T10:01:00Z" }),
      followupEvent("evt-r1", FOLLOWUP_EVENT_TYPES.outOfScopeRefused, { question: "can you restart prod?", refusalReason: "outside the terminal context", time: "2026-02-01T10:02:00Z" }),
      followupEvent("evt-orphan-r", FOLLOWUP_EVENT_TYPES.outOfScopeRefused, { question: "can you restart prod?", refusalReason: "outside the terminal context", time: "2026-02-01T10:03:00Z" }),
      followupEvent("evt-q2", FOLLOWUP_EVENT_TYPES.queryReceived, { question: "can you restart prod?", time: "2026-02-01T10:04:00Z" }),
      followupEvent("evt-q3", FOLLOWUP_EVENT_TYPES.queryReceived, { question: "can you restart prod?", time: "2026-02-01T10:05:00Z" }),
      followupEvent("evt-r2", FOLLOWUP_EVENT_TYPES.outOfScopeRefused, { question: "can you restart prod?", refusalReason: "outside the terminal context", time: "2026-02-01T10:06:00Z" }),
    ]);
    expect(read.status).toBe("ready");
    if (read.status !== "ready") return;
    const orphan = read.exchanges.find((e) => e.anchorEventId === "evt-orphan-r");
    const late = read.exchanges.find((e) => e.anchorEventId === "evt-r2");
    const unanswered = read.exchanges.find((e) => e.answerNotRecorded === true);
    expect(orphan).toBeDefined();
    expect(orphan?.attributionAmbiguous).toBeUndefined();
    expect(late).toBeDefined();
    expect(late?.attributionAmbiguous).toBe(true);
    expect(unanswered).toBeDefined();
    expect(unanswered?.attributionAmbiguous).toBe(true);
  });
});

describe("UT-CONSOLE-415-019: the ambiguity check stays linear on the pathological same-text trail (the scan-bound guard)", () => {
  it("n same-text queries, n textless answers, one same-text unmatched answer — projected within the pathological-regression bound", () => {
    // The bot's probe shape: the pre-short-circuit check allocated a
    // filtered list per consumed outcome and measured ~2,981 ms at
    // n=4000 (merge base 24 ms). Post-fix the check exits at the second
    // eligible attempt; n=2000 with a generous bound holds ~20x
    // headroom over the linear path (the single-retry saturation
    // policy of the 442 bench lane applies).
    const n = 2_000;
    const events: AuditEventRecord[] = [];
    for (let i = 0; i < n; i += 1) {
      events.push(followupEvent(`q-${i}`, FOLLOWUP_EVENT_TYPES.queryReceived, { question: "what changed?", time: trailTime(10, i) }));
    }
    for (let i = 0; i < n; i += 1) {
      events.push(followupEvent(`a-${i}`, FOLLOWUP_EVENT_TYPES.answerDelivered, { answer: `answer ${i}`, time: trailTime(20, i) }));
    }
    events.push(followupEvent("a-unmatched", FOLLOWUP_EVENT_TYPES.answerDelivered, { question: "what changed?", answer: "unmatched answer", time: trailTime(21, n) }));
    const read = projectWithReceipt(events, 500, "UT-CONSOLE-415-019: 4,001-event same-text ambiguity trail");
    expect(read.status).toBe("ready");
    if (read.status !== "ready") return;
    expect(read.exchanges).toHaveLength(n + 1);
    // The unmatched answer's evidence keeps the group ambiguous; its
    // own exchange flags (n attempts precede it).
    const unmatched = read.exchanges.find((e) => e.anchorEventId === "a-unmatched");
    expect(unmatched?.attributionAmbiguous).toBe(true);
  });

  it("the all-determinate-claimed hostile shape stays within the bound (the demand gate's fail path)", () => {
    // n attempts all determinately claimed by text matches, then n
    // unmatched same-text answers — every demand-gate check scans the
    // full attempt list and fails. The O(1) determinate-check-first
    // conjunct order keeps the fail path cheap (the full scan is
    // set-lookups, never re-pairing).
    const n = 1_500;
    const events: AuditEventRecord[] = [];
    for (let i = 0; i < n; i += 1) {
      events.push(followupEvent(`q-${i}`, FOLLOWUP_EVENT_TYPES.queryReceived, { question: "what changed?", time: trailTime(10, i) }));
    }
    for (let i = 0; i < n; i += 1) {
      events.push(followupEvent(`a-${i}`, FOLLOWUP_EVENT_TYPES.answerDelivered, { question: "what changed?", answer: `answer ${i}`, time: trailTime(20, i) }));
    }
    for (let i = 0; i < n; i += 1) {
      events.push(followupEvent(`u-${i}`, FOLLOWUP_EVENT_TYPES.answerDelivered, { question: "what changed?", answer: `unmatched ${i}`, time: trailTime(21, i) }));
    }
    const read = projectWithReceipt(events, 500, "UT-CONSOLE-415-019b: all-determinate hostile trail");
    expect(read.status).toBe("ready");
    if (read.status !== "ready") return;
    // Every attempt is determinately text-matched; the unmatched
    // outcomes add no demand and nothing flags.
    expect(read.exchanges).toHaveLength(2 * n);
    expect(read.exchanges.find((e) => e.answerNotRecorded === true)).toBeUndefined();
    expect(read.exchanges.find((e) => e.attributionAmbiguous === true)).toBeUndefined();
  });

  it("the scan-bound 3-way hostile split stays within the 442 pathological bound (the O(n*m) fail path is set-lookups)", () => {
    // The demand gate's fail path: a per-group claimable flag (O(1)
    // rejection when every attempt is determinately claimed) plus the
    // time-sorted break (the pairing loop's own receipt: ineligibility
    // propagates through the sorted order) bound each scan. Probe
    // receipts at n=6,000 (18,000 events): 46.3 ms post-fix vs
    // 831.4 ms pre-fix — the quadratic is gone; a slow regression
    // here flips this RED.
    const n = 6_000;
    const events: AuditEventRecord[] = [];
    for (let i = 0; i < n; i += 1) {
      events.push(followupEvent(`q-${i}`, FOLLOWUP_EVENT_TYPES.queryReceived, { question: "what changed?", time: trailTime(10, i) }));
    }
    for (let i = 0; i < n; i += 1) {
      events.push(followupEvent(`a-${i}`, FOLLOWUP_EVENT_TYPES.answerDelivered, { question: "what changed?", answer: `answer ${i}`, time: trailTime(20, i) }));
    }
    for (let i = 0; i < n; i += 1) {
      events.push(followupEvent(`u-${i}`, FOLLOWUP_EVENT_TYPES.answerDelivered, { question: "what changed?", answer: `unmatched ${i}`, time: trailTime(21, i) }));
    }
    const read = projectWithReceipt(events, 1_500, "UT-CONSOLE-415-019c: scan-bound 3-way hostile split");
    expect(read.status).toBe("ready");
    if (read.status !== "ready") return;
    expect(read.exchanges).toHaveLength(2 * n);
    expect(read.exchanges.find((e) => e.attributionAmbiguous === true)).toBeUndefined();
  });
});

describe("UT-CONSOLE-415-020: the session-scoped claimable index — the session-ineligible fail path is O(1), never a full-list scan (the scan-bound guard)", () => {
  it("n omitted-session queries + n empty-session outcomes on a multi-session trail projects within the bound", () => {
    // The bot's measured probe: the unindexed gate scanned every
    // claimable attempt before the session rejection — 4,143 ms at
    // n=6,000 (merge base 48 ms). The session-scoped lists reject at
    // O(1): the empty-session outcome's scope list is absent (only the
    // omitted-session scope was populated), so no scan runs at all.
    const n = 6_000;
    const events: AuditEventRecord[] = [];
    for (let i = 0; i < n; i += 1) {
      events.push(followupEvent(`q-${i}`, FOLLOWUP_EVENT_TYPES.queryReceived, { question: "what changed?", time: trailTime(10, i), mcpSessionId: undefined }));
    }
    for (let i = 0; i < n; i += 1) {
      events.push(followupEvent(`u-${i}`, FOLLOWUP_EVENT_TYPES.answerDelivered, { question: "what changed?", answer: `unmatched ${i}`, time: trailTime(20, i), mcpSessionId: "" }));
    }
    events.push(followupEvent("evt-d", FOLLOWUP_EVENT_TYPES.sessionDisposed, { time: trailTime(21, n), mcpSessionId: "other" }));
    const read = projectWithReceipt(events, 500, "UT-CONSOLE-415-020: session-ineligible fail path");
    expect(read.status).toBe("ready");
    if (read.status !== "ready") return;
    // Every empty-session outcome is determinately session-orphaned:
    // no demand, no flags, no unanswered (the queries are consumed by
    // nothing — they render unanswered).
    expect(read.exchanges.find((e) => e.attributionAmbiguous === true)).toBeUndefined();
    expect(read.exchanges.find((e) => e.answerNotRecorded === true)).toBeDefined();
  });
});

describe("UT-CONSOLE-415-021: distinct-claim reservation — two unmatched outcomes that can only claim the SAME attempt do not double the matching capacity", () => {
  it("the q1, blank, orphan1, orphan2, q2, q3, a2 trace retains a2's and the leftover attempt's warnings; both orphans stay unflagged", () => {
    // The bot's follow-up trace: orphan1 and orphan2 can each only claim
    // q1 (q2 and q3 postdate them) — admitting both made 3 consumers vs
    // 3 eligible attempts and suppressed the warnings the merge base
    // retained, though no perfect matching exists (both orphans need
    // q1). The reservation admits ONE claim per attempt: orphan1
    // reserves q1; orphan2 finds no unreserved capacity in its prefix
    // and stays out.
    const read = projectFollowupTranscript([
      followupEvent("evt-q1", FOLLOWUP_EVENT_TYPES.queryReceived, { question: "what changed?", time: "2026-02-01T10:01:00Z" }),
      followupEvent("evt-blank", FOLLOWUP_EVENT_TYPES.answerDelivered, { question: "", answer: "blank's answer", time: "2026-02-01T10:02:00Z" }),
      followupEvent("evt-orphan-1", FOLLOWUP_EVENT_TYPES.answerDelivered, { question: "what changed?", answer: "first orphan", time: "2026-02-01T10:03:00Z" }),
      followupEvent("evt-orphan-2", FOLLOWUP_EVENT_TYPES.answerDelivered, { question: "what changed?", answer: "second orphan", time: "2026-02-01T10:04:00Z" }),
      followupEvent("evt-q2", FOLLOWUP_EVENT_TYPES.queryReceived, { question: "what changed?", time: "2026-02-01T10:05:00Z" }),
      followupEvent("evt-q3", FOLLOWUP_EVENT_TYPES.queryReceived, { question: "what changed?", time: "2026-02-01T10:06:00Z" }),
      followupEvent("evt-a2", FOLLOWUP_EVENT_TYPES.answerDelivered, { question: "what changed?", answer: "late answer", time: "2026-02-01T10:07:00Z" }),
    ]);
    expect(read.status).toBe("ready");
    if (read.status !== "ready") return;
    const orphan1 = read.exchanges.find((e) => e.anchorEventId === "evt-orphan-1");
    const orphan2 = read.exchanges.find((e) => e.anchorEventId === "evt-orphan-2");
    const late = read.exchanges.find((e) => e.anchorEventId === "evt-a2");
    const unanswered = read.exchanges.find((e) => e.answerNotRecorded === true);
    // The orphans' own exchanges stay unflagged (each can claim only one
    // attempt); the late answer's and leftover attempt's attribution is
    // the ambiguity the flag discloses.
    expect(orphan1).toBeDefined();
    expect(orphan1?.attributionAmbiguous).toBeUndefined();
    expect(orphan2).toBeDefined();
    expect(orphan2?.attributionAmbiguous).toBeUndefined();
    expect(late).toBeDefined();
    expect(late?.attributionAmbiguous).toBe(true);
    expect(unanswered).toBeDefined();
    expect(unanswered?.attributionAmbiguous).toBe(true);
  });
});

afterEach(() => cleanup());
