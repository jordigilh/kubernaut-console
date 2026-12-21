// #397 — terminal follow-up Q&A transcript projection over the #2749
// correlation lifecycle read (kubernaut#2884 consumption, BR-INTERACTIVE-012).
//
// PR #2887's typed writes persist everything a reconstructable projection
// needs (question / answer / context_as_of / mcp_session_id); the #2749
// read surfaces them as the followup family's typed payload columns (the
// upstream read-extension request, kubernaut#2899). This module is the
// pure projection: it pairs query/answer/refusal events by
// (mcp_session_id, rr binding), newest-last, dedups re-served ids, and
// fails closed — an unpaired question renders the honest "answer not
// recorded" degradation and a content-less followup event set renders the
// version-skew note, never fabricated content.
//
// FedRAMP AU-2/AU-3: the Q&A exchange is reconstructable from the audit
// store (CC7.2 projection parity). AC-6: refusals render as refusals, and
// the projection renders only behind the hosting screen's auditAccess
// fence (presentation visibility is never authorization).

import type { AuditEventRecord } from "./audit-screen";

/** The five typed follow-up lifecycle/Q&A event types (data-storage OpenAPI family, `apifronted.*` prefix as specified). */
export const FOLLOWUP_EVENT_TYPES = {
  sessionStarted: "apifronted.followup.session_started",
  queryReceived: "apifronted.followup.query_received",
  answerDelivered: "apifronted.followup.answer_delivered",
  outOfScopeRefused: "apifronted.followup.out_of_scope_refused",
  sessionDisposed: "apifronted.followup.session_disposed",
} as const;

/**
 * Version-skew note (owner decision 4 on PR #2887): DataStorage must
 * upgrade together with AF; older correlation readers reject the new
 * apifronted.followup.* event types — and a pre-extension #2749 read does
 * not carry the Q&A payload columns. Both degrade to this honest note.
 */
export const FOLLOWUP_CONTENT_UNAVAILABLE_NOTE =
  "Follow-up Q&A content is not carried by this audit read yet: DataStorage must upgrade together with API Frontend (kubernaut#2899), and older correlation readers reject the apifronted.followup.* event types. The transcript projection fails closed.";

/** One Q&A exchange, reconstructed from typed follow-up events. */
export interface FollowupExchange {
  /** The recorded question (query_received; answer_delivered may re-carry it). */
  question?: string;
  /** The recorded answer; absent on refusals and unanswered questions. */
  answer?: string;
  /** True when the question was refused (out_of_scope_refused). */
  refused?: boolean;
  refusalReason?: string;
  /** The as-of-terminal context label recorded with the answer/refusal. */
  contextAsOf?: string;
  /** The AF follow-up MCP session the exchange ran in (AC-4 binding). */
  mcpSessionId?: string;
  /** The anchor event id (the answer/refusal event, else the question event). */
  anchorEventId: string;
  /** ISO time of the anchor event. */
  time: string;
  /** True when no answer/refusal event recorded — honest degradation, never fabrication. */
  answerNotRecorded?: boolean;
  /** True when an answer_delivered event carried no answer content (an honest record anomaly). */
  answerEmptyOnRecord?: boolean;
}

export type FollowupTranscriptRead =
  /** No follow-up events in the loaded lifecycle. */
  | { status: "absent" }
  /** Follow-up events exist but the read carries none of the Q&A payload columns (pre-extension reader / version skew). */
  | { status: "degraded"; message: string; followupEventCount: number }
  /** A reconstructable exchange list, oldest-first. */
  | { status: "ready"; exchanges: FollowupExchange[] };

const isFollowupEvent = (event: AuditEventRecord): boolean =>
  event.type !== undefined
  && (Object.values(FOLLOWUP_EVENT_TYPES) as readonly string[]).includes(event.type);

/**
 * Chronological ordering key (post-implementation review, store finding 5):
 * Date.parse handles fractional seconds and timezone offsets that
 * lexicographic localeCompare mis-orders (".500Z" sorts before "Z"); a NaN
 * (unparseable but storable) time falls back to the string order.
 */
const timeKey = (time: string): number => {
  const parsed = Date.parse(time);
  return Number.isNaN(parsed) ? Number.NEGATIVE_INFINITY : parsed;
};
// CodeRabbit PR #407: sub-millisecond precision — Date.parse collapses
// .000Z and .0001Z to the same millisecond, and the lexical tie-break
// then ordered .0001Z FIRST although it is later. The fractional seconds
// break the tie numerically; the string compare remains the final
// stable fallback.
const fraction = (time: string): number => {
  const match = /\.(\d+)/.exec(time);
  return match ? Number(`0.${match[1]}`) : 0;
};
const byTime = (a: { time: string }, b: { time: string }): number =>
  timeKey(a.time) - timeKey(b.time) || fraction(a.time) - fraction(b.time) || a.time.localeCompare(b.time);

/**
 * CodeRabbit PR #407 round 2: pairing ELIGIBILITY must not inherit byTime's
 * string fallback — "10:00:00Z" vs "10:00:00.000Z" is the SAME instant, but
 * the fallback ordered the Z form after the .000Z form, making the query
 * ineligible for its own answer. Semantically equal timestamps (equal key
 * and fraction) are eligible; the string comparison applies only when BOTH
 * keys are unparseable.
 */
const notAfter = (a: { time: string }, b: { time: string }): boolean => {
  const keyDiff = timeKey(a.time) - timeKey(b.time);
  if (keyDiff !== 0) return keyDiff <= 0;
  const fracDiff = fraction(a.time) - fraction(b.time);
  if (fracDiff !== 0) return fracDiff <= 0;
  if (Number.isNaN(Date.parse(a.time)) && Number.isNaN(Date.parse(b.time))) {
    return a.time.localeCompare(b.time) <= 0;
  }
  return true;
};

/**
 * Project the follow-up Q&A transcript from a loaded lifecycle's events.
 * Pure and total: it never throws and never fabricates — every degradation
 * is named. Re-served event ids (insert-induced re-serve across cursor
 * pages) dedup here in addition to the container's paging dedup
 * (producer-independence: reader-side validation over the full space of
 * storable/re-servable rows).
 */
export function projectFollowupTranscript(events: readonly AuditEventRecord[]): FollowupTranscriptRead {
  // Dedup by id first: a re-served row must not double-render an exchange.
  const seen = new Set<string>();
  const followup: AuditEventRecord[] = [];
  for (const event of events) {
    if (!isFollowupEvent(event)) continue;
    if (seen.has(event.id)) continue;
    seen.add(event.id);
    followup.push(event);
  }
  if (followup.length === 0) return { status: "absent" };

  // CodeRabbit PR #407: lifecycle-only events (session_started/disposed
  // with no question ever asked) are NOT version skew — they carry no Q&A
  // content by design. The degraded diagnosis applies only when a
  // CONTENT-BEARING event (query/answer/refusal) exists and the read
  // supplied none of its payload columns.
  const contentEvents = followup.filter((event) =>
    event.type !== FOLLOWUP_EVENT_TYPES.sessionStarted && event.type !== FOLLOWUP_EVENT_TYPES.sessionDisposed);
  if (contentEvents.length === 0) return { status: "absent" };

  // Degraded arm: a content-bearing event exists but the read carries none
  // of the Q&A payload columns — the pre-extension #2749 wire (or a
  // version-skewed reader that rejects the family). Fail closed with the
  // honest note rather than rendering an empty transcript that would read
  // as "no Q&A happened".
  const carriesContent = contentEvents.some((event) =>
    event.question !== undefined || event.answer !== undefined || event.refusalReason !== undefined);
  if (!carriesContent) {
    return { status: "degraded", message: FOLLOWUP_CONTENT_UNAVAILABLE_NOTE, followupEventCount: followup.length };
  }

  // Pair queries with their answer/refusal within the same follow-up MCP
  // session (AC-4: session-to-rr binding; the rr binding is the lifecycle
  // scope itself). Oldest-first so the transcript reads chronologically.
  const ordered = followup.slice().sort(byTime);
  const queries = new Map<string, AuditEventRecord[]>();
  for (const event of ordered) {
    if (event.type !== FOLLOWUP_EVENT_TYPES.queryReceived) continue;
    const key = event.mcpSessionId ?? "";
    const bucket = queries.get(key) ?? [];
    bucket.push(event);
    queries.set(key, bucket);
  }
  // Cross-bucket fallback scope (post-implementation review, store finding
  // 6): a session-less answer matches the earliest unconsumed query across
  // buckets ONLY while the trail holds a single session (upstream enforces
  // one active follow-up session per (principal, rr_id)); with more than
  // one session on record, cross-pairing would fabricate a match.
  const distinctSessions = new Set(
    followup.map((event) => event.mcpSessionId).filter((id): id is string => id !== undefined),
  );
  const crossBucketSafe = distinctSessions.size <= 1;

  const exchanges: FollowupExchange[] = [];
  const consumedQueries = new Set<string>();
  const takeQuery = (event: AuditEventRecord, requireQuestionText?: string): AuditEventRecord | undefined => {
    // Prefer the question carried by the answer/refusal event itself;
    // otherwise match the earliest unconsumed query of the same session.
    const buckets = event.mcpSessionId === undefined
      ? (crossBucketSafe ? [...queries.values()] : [queries.get("") ?? []])
      : [queries.get(event.mcpSessionId) ?? []];
    // CodeRabbit PR #407: match only PRECEDING queries (time <= the
    // outcome's time) — on a newest-first partial page a later query (Q2)
    // can be loaded while Q1 remains unloaded; consuming Q2 for Q1's
    // answer fabricates a pairing. Unmatched outcomes stay unpaired.
    for (const bucket of buckets) {
      const match = bucket.find((candidate) =>
        !consumedQueries.has(candidate.id) && notAfter(candidate, event)
        && (requireQuestionText === undefined || candidate.question === requireQuestionText));
      if (match) {
        consumedQueries.add(match.id);
        return match;
      }
    }
    return undefined;
  };

  for (const event of ordered) {
    if (event.type === FOLLOWUP_EVENT_TYPES.answerDelivered) {
      // CodeRabbit PR #407 (architecture): an outcome that CARRIES its own
      // question text is self-contained — it must not consume an unrelated
      // query row (a pending earlier question would otherwise be silently
      // answered by it and render as unanswered). Only an outcome WITHOUT
      // its question text pairs with a recorded query.
      const query = event.question === undefined
        ? takeQuery(event)
        : takeQuery(event, event.question);
      const question = event.question ?? query?.question;
      const mcpSessionId = event.mcpSessionId ?? query?.mcpSessionId;
      exchanges.push({
        question,
        answer: event.answer,
        contextAsOf: event.contextAsOf,
        mcpSessionId,
        anchorEventId: event.id,
        time: event.time,
        // Store finding 3: an answer_delivered row with no answer content is
        // an honest record anomaly — flagged, never a silently content-less
        // "answered" exchange.
        answerEmptyOnRecord: event.answer === undefined,
      });
    } else if (event.type === FOLLOWUP_EVENT_TYPES.outOfScopeRefused) {
      const query = event.question === undefined
        ? takeQuery(event)
        : takeQuery(event, event.question);
      exchanges.push({
        question: event.question ?? query?.question,
        refused: true,
        refusalReason: event.refusalReason ?? event.reason,
        contextAsOf: event.contextAsOf,
        mcpSessionId: event.mcpSessionId ?? query?.mcpSessionId,
        anchorEventId: event.id,
        time: event.time,
      });
    }
  }

  // Unpaired queries render the honest degradation entry — the question
  // was asked and recorded, but no answer/refusal event exists for it.
  for (const event of ordered) {
    if (event.type !== FOLLOWUP_EVENT_TYPES.queryReceived || consumedQueries.has(event.id)) continue;
    exchanges.push({
      question: event.question,
      mcpSessionId: event.mcpSessionId,
      anchorEventId: event.id,
      time: event.time,
      answerNotRecorded: true,
    });
  }

  // Store finding 4: unpaired queries appended after answers broke
  // chronological order — a stable time sort restores the transcript's
  // oldest-first reading order.
  exchanges.sort((a, b) => byTime(a, b));

  return { status: "ready", exchanges };
}
