// #397 — terminal follow-up Q&A transcript projection over the #2749
// correlation lifecycle read (kubernaut#2884 consumption, BR-INTERACTIVE-012).
//
// PR #2887's typed writes persist everything a reconstructable projection
// needs (question / answer / context_as_of / mcp_session_id); the #2749
// read surfaces them as the followup family's typed payload columns (the
// upstream read-extension request, kubernaut#2899). This module is the
// pure projection: it pairs query/answer/refusal events by
// mcp_session_id with a chronological-precedence rule (the rr binding is
// the lifecycle scope itself), dedups re-served ids, and fails closed —
// an unpaired question renders the honest "no answer recorded"
// degradation and a content-less followup event set renders the
// version-skew note, never fabricated content. Round-12: repeated
// identical question text is attribution-ambiguous when a group's
// demand-eligible attempts outnumber its text-bearing consumers —
// flagged and rendered as such, never presented as a determinate
// per-attempt attribution.
// (OCR round-3: requested_rr_id / bound_principal are persisted and
// mapped but not read here.)
//
// FedRAMP AU-2/AU-3: the Q&A exchange is reconstructable from the audit
// store (CC7.2 projection parity). AC-6: refusals render as refusals, and
// the projection renders only behind the hosting screen's auditAccess
// fence (presentation visibility is never authorization).

import type { AuditEventRecord } from "./audit-screen";

/** The five typed follow-up lifecycle/Q&A event types (data-storage OpenAPI family, `apifrontend.*` prefix as specified). */
export const FOLLOWUP_EVENT_TYPES = {
  sessionStarted: "apifrontend.followup.session_started",
  queryReceived: "apifrontend.followup.query_received",
  answerDelivered: "apifrontend.followup.answer_delivered",
  outOfScopeRefused: "apifrontend.followup.out_of_scope_refused",
  sessionDisposed: "apifrontend.followup.session_disposed",
} as const;

/**
 * Version-skew note (owner decision 4 on PR #2887): DataStorage must
 * upgrade together with AF; older correlation readers reject the new
 * apifrontend.followup.* event types — and a pre-extension #2749 read does
 * not carry the Q&A payload columns. Both degrade to this honest note.
 */
export const FOLLOWUP_CONTENT_UNAVAILABLE_NOTE =
  "Follow-up Q&A content is not carried by this audit read yet: DataStorage must upgrade together with API Frontend (kubernaut#2899), and older correlation readers reject the apifrontend.followup.* event types. The transcript projection fails closed.";

/**
 * The refused-render ladder's single home — consumed by both the audit
 * transcript render (audit-screen.tsx) and the live chat render
 * (useChat.ts): the ruled empty-anomaly message, the absent-reason
 * fallback, and the verbatim reason each resolve here, so neither the
 * prose nor the "Refused: " prefix can drift between the surfaces.
 * The empty-anomaly arm is TRIM-AWARE: a whitespace-only reason renders
 * the anomaly by name (never the dangling "Refused: " prefix), while a
 * reason with real content stays verbatim, untrimmed.
 */
export function refusalText(refusalReason: string | undefined): string {
  if (isTrimEmptyReason(refusalReason)) return "Refused: the refusal reason is empty on the record.";
  if (refusalReason === undefined) return "Refused: the question is outside the recorded as-of-terminal context.";
  return `Refused: ${refusalReason}`;
}

/** One Q&A exchange, reconstructed from typed follow-up events. */
export interface FollowupExchange {
  /** The recorded question (query_received; answer_delivered may re-carry it). */
  // A paired ""-question outcome renders the paired query's text (the
  // anomaly is named on the event-detail screen); an UNPAIRED one keeps
  // its "" and the exchange itself names it (docs/tests/415/
  // IMPLEMENTATION_PLAN.md §1, the question arm).
  question?: string;
  /** The recorded answer; absent on refusals and unanswered questions. */
  answer?: string;
  /** True when the question was refused (out_of_scope_refused). */
  refused?: boolean;
  refusalReason?: string;
  /**
   * True when the RESOLVED refusal reason (refusal_reason, falling
   * back to the generic reason column) is trim-empty — the preserved
   * record anomaly, flagged, never silently degraded to the generic
   * outside-context prose. LOCKSTEP with refusalText's render arm: one
   * emptiness rule (trim-aware) for the whole refusal family, so the
   * flag never contradicts the rendered prose. The answer arm's own
   * flag keeps its pre-existing undefined-or-"" semantics (plan
   * residual 5.3).
   */
  refusalReasonEmptyOnRecord?: true;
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
  // OCR round-4: present ONLY when the anomaly holds — a normal answered
  // exchange carries no hard-false noise.
  answerEmptyOnRecord?: true;
  /** True when the loaded trail carries the exchange's session_disposed
   *  event — the unanswered note then names disposal instead of hedging
   *  ("may still be open") against the record on screen. Grounded round-9. */
  sessionDisposed?: true;
  /**
   * Round-12 (CodeRabbit review 6461539705): true when the exchange belongs
   * to a (question-text, session-bucket) group whose demand-eligible
   * attempts outnumber its text-bearing consumers — the record carries no
   * exchange-level link, so WHICH attempt an outcome answers (or which
   * attempt is the unanswered one) is not derivable from the loaded trail. Present ONLY
   * when the ambiguity holds (no hard-false noise), per exchange (round-13,
   * CodeRabbit r5021984003): the outcome exchanges whose own temporal
   * attribution is underdetermined (more than one demand-eligible attempt
   * notAfter-eligible for them) AND the leftover answerNotRecorded attempts
   * that are themselves demand-eligible. Temporally unreachable attempts
   * and uniquely attributable outcomes stay unflagged. Durable fix:
   * upstream exchange-level link
   * (kubernaut#2899). Fresh-eyes caveats: (a) an attempt notAfter-eligible
   * for no consumer of its group is determinately unanswered and never
   * counts toward the ambiguity; (b) a TEXTLESS consumer is not demand —
   * its pairing is the guess the flag discloses; (c) with zero consumers
   * the group never flags (outside the finding's one-session scope;
   * residual §5 names it).
    *
    * The unmatched-outcome extension: an outcome carrying nonempty
    * question text that paired no query (its attempts were consumed by
    * blank-question outcomes) still counts as its text group's demand,
    * and its OWN exchange flags under the same per-exchange rule when
    * more than one group attempt could have preceded it — the text
    * evidence never drops from the ambiguity decision. The demand is
    * gated: session eligibility (the outcome's pairing scope) and the
    * determinate-claim capacity rule (an outcome that can only claim
    * determinately-matched attempts adds no pressure) hold it to real
    * attribution pressure.
   */
  attributionAmbiguous?: true;
}

export type FollowupTranscriptRead =
  /** No follow-up events in the loaded lifecycle. */
  | { status: "absent" }
  /** Follow-up events exist but the read carries none of the Q&A payload columns (pre-extension reader / version skew). */
  | { status: "degraded"; message: string; followupEventCount: number }
  /** A reconstructable exchange list, oldest-first. */
  | { status: "ready"; exchanges: FollowupExchange[] };

/**
 * OCR round-2 652fb53c/16dac801: family membership is PREFIX-based, matching
 * the adapter's `apifrontend.followup.` gate — the exact five known types
 * drive pairing; unknown future subtypes stay family members (fail-closed
 * toward degraded, never silently absent).
 */
const isFollowupEvent = (event: AuditEventRecord): boolean =>
  // Grounded round-11 (O5): a NON-EMPTY suffix is required — the bare
  // "apifrontend.followup." (trailing dot, empty subtype) is a malformed
  // type, not a family member. All five known types have suffixes.
  event.type !== undefined
  && event.type.startsWith("apifrontend.followup.")
  && event.type.length > "apifrontend.followup.".length;

/**
 * #438 / CodeRabbit r5040284803 (adopted into #436): the nonempty
 * per-exchange correlation id (#2899 amendment) — the server's EXACT
 * link between an outcome and its query attempt. "" is the documented
 * legacy shape (pre-upgrade rows, lifecycle events, pre-acceptance
 * refusals) and reads as "no link": such rows keep the legacy FIFO
 * pairing. Only a NONEMPTY id is a link.
 */
const exchangeIdOf = (event: AuditEventRecord): string | undefined => {
  // CodeRabbit r6490775600 (architecture): the id is OPAQUE server
  // metadata — compared AS RECEIVED, never trimmed or normalized (the
  // console must not redefine a server-owned exchange's identity:
  // trimming could join distinct exchanges or suppress valid links as
  // duplicates; the published contract specifies no canonical whitespace
  // form). No-link is ONLY omission/null or the documented "" value —
  // a whitespace-only id is a link, odd but server-owned.
  const id = event.followupExchangeId;
  return typeof id === "string" && id.length > 0 ? id : undefined;
};

/**
 * True for carried question TEXT: nonempty — "" is the preserved record
 * anomaly, never text (whitespace-only stays server-owned text, the
 * exchange-id precedent). THE single emptiness rule for the outcome
 * question: resolveOutcomeQuery's text-match arm and the
 * unmatched-text-outcome collection both key on it, so they cannot
 * drift apart.
 */
const isQuestionText = (question: string | undefined): question is string =>
  question !== undefined && question !== "";

/**
 * True for a TRIM-EMPTY refusal reason: present but whitespace-only.
 * THE single emptiness rule for the refusal reason — refusalText's
 * alert ladder, the projection's refusalReasonEmptyOnRecord flag, and
 * the event-detail "Refusal reason" row all key on it, so no refusal
 * prose can contradict another about the same record value. Other
 * payload fields keep their own ""-only record-anomaly rule.
 */
export const isTrimEmptyReason = (reason: string | undefined): reason is string =>
  reason !== undefined && reason.trim() === "";

/**
 * True for an outcome row the group-ambiguity post-pass collects as
 * UNMATCHED TEXT EVIDENCE: it paired no query, carries no exchange-id
 * link (determinate or fail-closed rows are never collected), and its
 * question is nonempty text. Both outcome arms key on it — the
 * collection sites cannot drift apart.
 */
const isUnmatchedTextOutcome = (event: AuditEventRecord): boolean =>
  exchangeIdOf(event) === undefined && isQuestionText(event.question);

/**
 * The exchange's rendered question. An outcome's "" question is the
 * preserved anomaly, not the text that was asked — the paired query's text
 * wins; an unpaired outcome keeps its own "" so the anomaly renders named
 * (audit-screen.tsx), never masked as absent.
 */
const exchangeQuestionOf = (outcomeQuestion: string | undefined, queryQuestion: string | undefined): string | undefined => {
  if (outcomeQuestion === "") return queryQuestion ?? outcomeQuestion;
  return outcomeQuestion ?? queryQuestion;
};

/**
 * PAIRING-COMPARATOR CONTRACT (authoritative statement: docs/tests/417/IMPLEMENTATION_PLAN.md §1).
 * Two distinct orders govern the projection; conflating them is the defect
 * class this contract closes.
 *
 * byTime — the TOTAL ORDER for SORTING (display stability only): (1) numeric
 * instant key (Date.parse; unparseable → -Infinity, sorts first — it
 * resolves whole-millisecond ordering that lexicographic comparison
 * mis-orders, ".500Z" before "Z"); (2) sub-millisecond fraction compared as
 * length-padded STRINGS ("" ≡ "0" ≡ "000…", never numeric conversion —
 * precision loss beyond ~16 significant digits made .12345678901234567Z
 * compare EQUAL to .123456789012345670001Z); (3) localeCompare on the raw
 * string as the final tiebreak. Rung (3) exists ONLY to make the order
 * total: it is a string hint about display order, never a claim about
 * temporal sequence, and must never leak into pairing eligibility — the
 * same hazard class as the transcript read's model-supplied approval_ref
 * hint (never authoritative identity until bound to verified decision
 * state; tracked upstream as kubernaut issue 2908).
 *
 * notAfter — MUTUAL ELIGIBILITY for pairing: a query is eligible for an
 * outcome iff the query is not chronologically after it. It derives from
 * the byTime ladder (one comparison path, no re-implementation to drift)
 * with ONE explicit bridge on top:
 * - Both times parseable: eligible iff byTime(query, outcome) <= 0, PLUS
 *   the sameInstant bridge — equal key AND equal fraction (the same
 *   instant in any precision or lexical form, "10:00:00Z" ≡
 *   "10:00:00.000Z") are MUTUALLY eligible regardless of rung (3), which
 *   can order a same-instant query after its own outcome.
 * - Exactly one time unparseable: the -Infinity key sorts first — the
 *   unparseable side is eligible ONLY as the query. An unparseable
 *   OUTCOME is not provably after its query and fails to pair
 *   (fail-closed: the answer renders as an orphan exchange, the query
 *   degrades to answerNotRecorded). Never fabricate a temporal order on a
 *   malformed row.
 * - Both times unparseable: ONE-WAY string order (padded fraction, then
 *   localeCompare) — no BRIDGE-based mutual eligibility (sameInstant
 *   requires both parseable, so two -Infinity keys must not masquerade as
 *   the same instant), beyond what the string order itself yields for
 *   strings it compares equal (identical strings, and any distinct
 *   strings the localeCompare collation compares equal — collation
 *   equality is environment-dependent and never assumed by a cell);
 *   the -Infinity subtraction NaN never leaks into a boolean.
 *
 * Identity authority order (the empty-string-as-absent convention shared
 * with the exchange-id link and the marker-payload fields): a NONEMPTY
 * followup_exchange_id is the server's exact link and bypasses temporal
 * eligibility entirely; ""/absent is the documented legacy shape
 * (empty-string-as-absent) and falls to the temporal contract above.
 * Per-call key memo: the key computation lives per-call (see the keyMemo inside
 * projectFollowupTranscript) — same semantics, each distinct timestamp
 * string parses at most once per projection.
 */
const fractionDigits = (time: string): string => {
  const match = /\.(\d+)/.exec(time);
  return match ? match[1] : "";
};
const compareFraction = (a: string, b: string): number => {
  const len = Math.max(a.length, b.length);
  const pa = a.padEnd(len, "0");
  const pb = b.padEnd(len, "0");
  return pa === pb ? 0 : pa < pb ? -1 : 1;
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
  // OCR round-2 ed01d8f1: the refusal arm falls back to the generic
  // `reason` column when refusal_reason is absent — the degraded gate must
  // recognize the same fields the projection consumes, scoped to refusal
  // events (reason exists on every record; an approval rationale on another
  // followup row must not count as Q&A content).
  const carriesContent = contentEvents.some((event) =>
    event.question !== undefined
    || event.answer !== undefined
    || event.refusalReason !== undefined
    || (event.type === FOLLOWUP_EVENT_TYPES.outOfScopeRefused && event.reason !== undefined));
  if (!carriesContent) {
    return { status: "degraded", message: FOLLOWUP_CONTENT_UNAVAILABLE_NOTE, followupEventCount: followup.length };
  }

  // Grounded round-11 (CR2): an UNKNOWN followup subtype that carries
  // content must degrade — the read DID carry the payload columns; the
  // console projection does not know the subtype, and rendering a
  // ready-but-empty transcript would silently hide recorded Q&A. The note
  // names the CONSOLE-side gap (distinct from the pre-extension reader's
  // version-skew framing above).
  const knownTypes = new Set<string>(Object.values(FOLLOWUP_EVENT_TYPES));
  const unknownContentBearing = contentEvents.find(
    (event) => event.type !== undefined && !knownTypes.has(event.type)
      && (event.question !== undefined || event.answer !== undefined || event.refusalReason !== undefined
        || (event.type === FOLLOWUP_EVENT_TYPES.outOfScopeRefused && event.reason !== undefined)));
  if (unknownContentBearing !== undefined) {
    return {
      status: "degraded",
      message: `This console build does not recognize the recorded follow-up event type "${unknownContentBearing.type}" — the Q&A transcript cannot be reconstructed. Upgrade the console.`,
      followupEventCount: followup.length,
    };
  }

  // #442 (docs/tests/442/IMPLEMENTATION_PLAN.md §3.4): per-call timestamp
  // key memo — the sort and the pairing comparisons re-parsed the same
  // strings O(n log n) times; each distinct timestamp string now parses at
  // most once per projection. Semantics are the ladder's, unchanged (NaN →
  // -Infinity, no normalization; the memo is keyed by the input string).
  const keyMemo = new Map<string, number>();
  const timeKey = (time: string): number => {
    const cached = keyMemo.get(time);
    if (cached !== undefined) return cached;
    const parsed = Date.parse(time);
    const key = Number.isNaN(parsed) ? Number.NEGATIVE_INFINITY : parsed;
    keyMemo.set(time, key);
    return key;
  };
  const isUnparseable = (time: string): boolean => !Number.isFinite(timeKey(time));
  /** Sorting ladder per the pairing-comparator contract (top of file): key → padded-string fraction → localeCompare tie-break (totality device, no eligibility authority). */
  const byTime = (a: { time: string }, b: { time: string }): number => {
    // Contract arm "both unparseable": the -Infinity keys would subtract to
    // NaN — never let it leak into the comparator; go straight to the
    // fraction/string order. (A single unparseable side keeps the
    // -Infinity key semantics: sorts first.)
    if (isUnparseable(a.time) && isUnparseable(b.time)) {
      return compareFraction(fractionDigits(a.time), fractionDigits(b.time)) || a.time.localeCompare(b.time);
    }
    const keyDiff = timeKey(a.time) - timeKey(b.time);
    if (keyDiff !== 0) return keyDiff;
    return compareFraction(fractionDigits(a.time), fractionDigits(b.time)) || a.time.localeCompare(b.time);
  };
  /**
   * The contract's sameInstant bridge: mutual eligibility for semantically
   * equal instants of any precision/lexical form. Requires BOTH times
   * parseable — two unparseable strings both key -Infinity and must not
   * masquerade as the same instant (contract arm "both unparseable").
   */
  const sameInstant = (x: string, y: string): boolean =>
    Number.isFinite(timeKey(x)) && Number.isFinite(timeKey(y))
    && timeKey(x) === timeKey(y) && compareFraction(fractionDigits(x), fractionDigits(y)) === 0;
  /** Pairing eligibility per the contract: one derivation of byTime plus the sameInstant bridge — the tiebreak never leaks. */
  const notAfter = (a: { time: string }, b: { time: string }): boolean =>
    byTime(a, b) <= 0 || sameInstant(a.time, b.time);

  // Pair queries with their answer/refusal within the same follow-up MCP
  // session (AC-4: session-to-rr binding; the rr binding is the lifecycle
  // scope itself). Oldest-first so the transcript reads chronologically.
  // OCR round-2 672c3c32: candidates come from the TIME-SORTED query list
  // (no Map insertion order), so "earliest unconsumed" is chronological
  // earliest by construction.
  const ordered = followup.slice().sort(byTime);
  const orderedQueries = ordered.filter((event) => event.type === FOLLOWUP_EVENT_TYPES.queryReceived);
  // #442 (docs/tests/442/IMPLEMENTATION_PLAN.md §3.1/§3.2): per-call
  // indexes over orderedQueries. Every bucket below is a SINGLE-FILTER
  // pass over the time-sorted orderedQueries, inheriting its order —
  // never a merge of sublists, which could reorder byTime-equal rows whose
  // relative order decides which query takeQuery's first match consumes
  // (pre-implementation adversarial review round 1, finding 1).
  // - queriesById: O(1) event-id lookups for the group-ambiguity post-pass
  //   and the unanswered loop (formerly an orderedQueries.find /
  //   ordered.find per entry — O(queries) each).
  // - queriesByExchangeId: the exact-link candidates for an id-bearing
  //   outcome (formerly a full orderedQueries.filter per outcome). A
  //   duplicate id across queries keeps bucket length ≠ 1 and fails
  //   closed exactly as the former unique-match rule did.
  // - sessionlessQueries / queriesBySession: the FIFO candidate buckets,
  //   verbatim the candidateScopeOf arms below. The sessionless predicate
  //   is (q.mcpSessionId ?? "") === "" — an empty-string session id IS
  //   sessionless there (the adapter preserves "" as a record anomaly,
  //   never masked), while the session bucket keys on the RAW value with
  //   ===, so a ""-session query is sessionless for the sessionless arm
  //   AND a === "" match for the session arm — it appears in both buckets
  //   by design (the arms are disjoint; review round 2 finding (b)).
  // Under crossBucketSafe every query's mcpSessionId is undefined or the
  // single distinct session, so the same-session-or-sessionless scope is
  // literally orderedQueries — the arms below return it verbatim (review
  // round 2 finding (a)); no merged list ever exists.
  // LOCKSTEP: this bucket build is the FIRST of three encodings of the
  // pairing session-scope rule — sessionEligible (the per-attempt
  // predicate feeding the group eligible-count and the per-exchange
  // flag) and claimableByScope (the demand gate's scope-keyed lists,
  // including the omitted-session dual membership) are the other two;
  // a change to any arm must update all three (cells 017/020 pin the
  // rule end-to-end).
  const queriesById = new Map<string, AuditEventRecord>();
  const queriesByExchangeId = new Map<string, AuditEventRecord[]>();
  const queriesBySession = new Map<string, AuditEventRecord[]>();
  const sessionlessQueries: AuditEventRecord[] = [];
  // #442 / CodeRabbit PR #452 review: the stable EMPTY scope — a fresh []
  // per candidateScopeOf call would defeat the per-bucket cursor's
  // identity keying below (and leak a key per call).
  const EMPTY_SCOPE: readonly AuditEventRecord[] = [];
  const pushBucket = (map: Map<string, AuditEventRecord[]>, key: string, event: AuditEventRecord): void => {
    const bucket = map.get(key);
    if (bucket === undefined) map.set(key, [event]);
    else bucket.push(event);
  };
  for (const query of orderedQueries) {
    queriesById.set(query.id, query);
    const exchangeId = exchangeIdOf(query);
    if (exchangeId !== undefined) pushBucket(queriesByExchangeId, exchangeId, query);
    if (query.mcpSessionId !== undefined) pushBucket(queriesBySession, query.mcpSessionId, query);
    if ((query.mcpSessionId ?? "") === "") sessionlessQueries.push(query);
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
  // Unmatched text-bearing outcome exchanges (answer/refusal rows that
  // paired no query while carrying nonempty question text): the
  // group-ambiguity post-pass counts them as demand and can flag their
  // exchanges — their text evidence must not drop from the ambiguity
  // decision just because a chronological pass found them no match.
  const unmatchedTextOutcomes: { event: AuditEventRecord; exchangeIndex: number }[] = [];
  // Round-12: the pass-1 query each outcome CONSUMED (query id → the
  // outcome event and its exchange index), for the group-ambiguity
  // post-pass. An outcome that found no candidate (self-contained,
  // orphaned, or unparseable-time fail-closed) consumed nothing and maps
  // to no group.
  const consumedBy = new Map<string, { outcome: AuditEventRecord; exchangeIndex: number; pairedById: boolean }>();
  // Grounded round-10 (symmetry): the cross-bucket fallback is MIRRORED —
  // on a single-session trail an outcome CARRYING a session id also
  // falls back to a session-LESS query (the former asymmetry left such a
  // query unconsumed and fabricated a phantom "answerNotRecorded"
  // exchange for a question that was in fact answered).
  // Round-12: candidate ENUMERATION is hoisted (find → filtered list) —
  // pairing semantics unchanged; the list feeds the group accounting.
  // The group-ambiguity post-pass below flags exchanges whose repeated
  // identical question text outnumbers its text-bearing consumers;
  // TEXTLESS pairings made here are not demand for that count (the
  // finding scopes the flag to the text-bearing arm).
  // #438 (OCR round-1: shared with the exchange-id branch initially; OCR
  // round-2 r6489551771 moved the exact link to a conflict-only session
  // check — see resolveOutcomeQuery. The FIFO path keeps this pool
  // scoping.)
  const candidateScopeOf = (event: AuditEventRecord): readonly AuditEventRecord[] => {
    // OCR escalation round: flat early-return ladder — the mandatory
    // style rule prohibits nested ternaries. #442: each arm returns its
    // precomputed bucket (single-filter pass over orderedQueries, order
    // preserved); the crossBucketSafe arms return orderedQueries itself
    // because under crossBucketSafe every query's session is undefined or
    // the single distinct session, so the arm's filter passes everything.
    if (event.mcpSessionId === undefined) {
      return crossBucketSafe ? orderedQueries : sessionlessQueries;
    }
    if (crossBucketSafe) return orderedQueries;
    return queriesBySession.get(event.mcpSessionId) ?? EMPTY_SCOPE;
  };
  // #442 / CodeRabbit PR #452 review (Minor): per-bucket cursor. The
  // first-match scan restarted at the bucket head per outcome,
  // re-skipping the consumed prefix — quadratic on all-FIFO trails at the
  // scan bound (measured: 10k×10k single-session trail ≈ 720 ms before
  // this cursor). The cursor skips ONLY entries already consumed when the
  // scan last ended (consumption is monotonic within a call: entries
  // before the first unconsumed one can never become eligible again), and
  // only entries the scan already passed — it NEVER advances past
  // unconsumed entries that merely fail the current outcome's predicates,
  // and the consumedQueries check below is kept for entries consumed
  // through other pairing paths (the exchange-id link) after the cursor
  // was set. Keyed by the bucket array's identity — candidateScopeOf
  // returns stable references.
  const scopeCursors = new Map<readonly AuditEventRecord[], number>();
  const takeQuery = (event: AuditEventRecord, requireQuestionText?: string): AuditEventRecord | undefined => {
    // Prefer the question carried by the answer/refusal event itself;
    // otherwise match the earliest unconsumed PRECEDING query of the same
    // session (CodeRabbit PR #407: on a newest-first partial page a later
    // query can be loaded while its predecessor remains unloaded —
    // consuming it fabricates a pairing; unmatched outcomes stay unpaired).
    const candidateScope = candidateScopeOf(event);
    // #438 / r5040284803: a query carrying its own nonempty exchange id is
    // NOT FIFO-eligible — its outcome is determinately the server-linked
    // one (possibly not loaded yet); a legacy outcome consuming it here
    // would fabricate the exact misattribution the link exists to prevent.
    // #442 (§3.3): first-match iteration — identical selection to the
    // former filter(...)[0] over the same predicates, without the full
    // list pass; the bucket is time-ordered so the first match IS the
    // earliest unconsumed candidate.
    let index = scopeCursors.get(candidateScope) ?? 0;
    let firstUnconsumed = -1;
    for (; index < candidateScope.length; index += 1) {
      const candidate = candidateScope[index];
      if (consumedQueries.has(candidate.id)) continue;
      if (firstUnconsumed < 0) firstUnconsumed = index;
      if (exchangeIdOf(candidate) !== undefined) continue;
      // #442 / OCR round-2 (low): the bucket is time-ordered (byTime total
      // order), so the first candidate that is NOT notAfter-eligible for
      // this outcome proves every later candidate is also ineligible
      // (strictly-after by key, or equal key with a greater fraction —
      // both propagate through the sorted order; the both-unparseable
      // subset is totally ordered by the same string ladder). Break, never
      // continue: skipping evaluation of provably-ineligible candidates
      // cannot change the first-match selection.
      if (!notAfter(candidate, event)) break;
      if (requireQuestionText !== undefined && candidate.question !== requireQuestionText) continue;
      consumedQueries.add(candidate.id);
      // A match implies an unconsumed entry was seen (the match itself):
      // firstUnconsumed >= 0 by construction (OCR round-1 finding).
      scopeCursors.set(candidateScope, firstUnconsumed);
      return candidate;
    }
    // No match: advance the cursor past the consumed prefix only — to the
    // first unconsumed entry seen (rescanned next call, as before), or to
    // the bucket end when the whole scanned tail was consumed.
    if (firstUnconsumed >= 0) scopeCursors.set(candidateScope, firstUnconsumed);
    else scopeCursors.set(candidateScope, index);
    return undefined;
  };

  // Grounded round-9: the sessions the loaded trail shows DISPOSED — the
  // unanswered note names disposal instead of hedging against the record.
  const disposedSessions = new Set<string>();
  for (const event of followup) {
    if (event.type === FOLLOWUP_EVENT_TYPES.sessionDisposed && event.mcpSessionId !== undefined) {
      disposedSessions.add(event.mcpSessionId);
    }
  }

  // OCR escalation round: SYMMETRIC duplicate-id corruption handling. The
  // query side already fails closed (a duplicate id across candidate
  // queries voids the match — linked.length !== 1); the outcome side now
  // mirrors it — an id duplicated across OUTCOMES is a corrupt exchange
  // family, so NO outcome under it pairs (the former asymmetry let the
  // first outcome pair determinately while the record was corrupt).
  const duplicateOutcomeExchangeIds = new Set<string>();
  {
    const seenOnce = new Set<string>();
    for (const event of ordered) {
      if (event.type !== FOLLOWUP_EVENT_TYPES.answerDelivered && event.type !== FOLLOWUP_EVENT_TYPES.outOfScopeRefused) continue;
      const id = exchangeIdOf(event);
      if (id === undefined) continue;
      if (seenOnce.has(id)) duplicateOutcomeExchangeIds.add(id);
      else seenOnce.add(id);
    }
  }

  // #438 / r5040284803: outcome→query resolution is EXCHANGE-ID-FIRST. A
  // nonempty followup_exchange_id is the server's exact link — it matches
  // the query carrying the SAME id and nothing else, with NO FIFO fallback
  // (an explicitly linked outcome whose attempt is not loaded stays
  // unmatched, never guessing at the earliest query — the architecture
  // finding's fail-closed rule) and no temporal constraint (the server
  // asserts the pairing; the loaded trail's clock must not orphan a
  // linked pair). Id-less (legacy, "" or absent) outcomes keep the
  // round-2 owner-accepted chronological-precedence FIFO rule below.
  const resolveOutcomeQuery = (event: AuditEventRecord): { query?: AuditEventRecord; pairedById: boolean } => {
    const exchangeId = exchangeIdOf(event);
    if (exchangeId !== undefined) {
      // Corrupt exchange family: a duplicate id across outcomes fails
      // closed for EVERY outcome under it — symmetric with the query
      // side's unique-match rule below.
      if (duplicateOutcomeExchangeIds.has(exchangeId)) {
        return { query: undefined, pairedById: false };
      }
      // #438 (OCR round-2, bot architecture r6489551771): the exact link
      // must not depend on OPTIONAL session metadata or on which sessions
      // the loaded trail happens to show — the FIFO pool scoping above
      // would split a linked pair once a continuation reveals a second
      // session. The session guard is therefore a CONFLICT check only:
      // two explicitly DIFFERENT session ids on the linked rows are a
      // corrupt record and fail closed as unmatched; a missing session on
      // either side never conflicts with an otherwise unique link. A
      // duplicate id across candidate queries is likewise corrupt — only
      // a UNIQUE unconsumed link pairs. #442: the candidates come from
      // the queriesByExchangeId bucket (queries carrying exactly this id)
      // instead of a full orderedQueries.filter per outcome; the
      // linked.length === 1 unique-match rule is unchanged.
      const linked = (queriesByExchangeId.get(exchangeId) ?? []).filter((q) => !consumedQueries.has(q.id)
        && !(q.mcpSessionId !== undefined && event.mcpSessionId !== undefined && q.mcpSessionId !== event.mcpSessionId));
      const query = linked.length === 1 ? linked[0] : undefined;
      if (query !== undefined) consumedQueries.add(query.id);
      return { query, pairedById: query !== undefined };
    }
    // An outcome's "" question is the PRESERVED record anomaly, never
    // carried text — the exact-match arm gated on "" refused the query's
    // real text and fabricated a phantom answerNotRecorded while the
    // answer sat orphaned. "" pairs by the chronological rule, exactly
    // like an absent question; only a NONEMPTY question keeps the
    // text-match arm (whitespace-only stays server-owned text, the
    // r6490775600 exchange-id precedent).
    const carriedQuestionText = isQuestionText(event.question) ? event.question : undefined;
    return {
      query: carriedQuestionText !== undefined ? takeQuery(event, carriedQuestionText) : takeQuery(event),
      pairedById: false,
    };
  };

  for (const event of ordered) {
    if (event.type === FOLLOWUP_EVENT_TYPES.answerDelivered) {
      // CodeRabbit PR #407 (architecture): an outcome that CARRIES its own
      // question text is self-contained — it must not consume an unrelated
      // query row (a pending earlier question would otherwise be silently
      // answered by it and render as unanswered). Only an outcome WITHOUT
      // question TEXT — absent, or the "" anomaly (see
      // resolveOutcomeQuery) — pairs with a recorded query. Round-12:
      // whatever it consumes feeds the group-ambiguity accounting below.
      const { query, pairedById } = resolveOutcomeQuery(event);
      const question = exchangeQuestionOf(event.question, query?.question);
      // Grounded round-10: the resolved session id hoisted ONCE — the
      // branch and its disposed-flag derivation share it, no re-evaluation
      // drift.
      const session = event.mcpSessionId ?? query?.mcpSessionId;
      if (query !== undefined) consumedBy.set(query.id, { outcome: event, exchangeIndex: exchanges.length, pairedById });
      else if (isUnmatchedTextOutcome(event)) unmatchedTextOutcomes.push({ event, exchangeIndex: exchanges.length });
      exchanges.push({
        question,
        answer: event.answer,
        contextAsOf: event.contextAsOf,
        mcpSessionId: session,
        anchorEventId: event.id,
        time: event.time,
        // Store finding 3 + OCR round-2 4feb8164: an answer_delivered row
        // with no answer content (undefined OR empty string — the adapter
        // PRESERVES empty strings as a record anomaly, flagged below;
        // direct consumers may pass them through) is an honest record
        // anomaly — flagged, never a silently content-less "answered"
        // exchange. OCR round-4: the flag is set
        // ONLY when the anomaly holds (no hard-false on every exchange).
        ...(!event.answer ? { answerEmptyOnRecord: true as const } : {}),
        ...(session !== undefined && disposedSessions.has(session) ? { sessionDisposed: true as const } : {}),
      });
    } else if (event.type === FOLLOWUP_EVENT_TYPES.outOfScopeRefused) {
      const { query, pairedById } = resolveOutcomeQuery(event);
      // Grounded round-11 (O1): the same one-home hoist as the answer
      // branch — no triple re-evaluation, no non-null assertions.
      const session = event.mcpSessionId ?? query?.mcpSessionId;
      // Hoisted ONCE — the field and the flag below read the same resolved
      // expression, so the flag ⟺ trim-empty invariant cannot drift apart
      // by a future single-operand edit (the one-home hoist discipline the
      // answer branch already follows).
      const resolvedReason = event.refusalReason ?? event.reason;
      if (query !== undefined) consumedBy.set(query.id, { outcome: event, exchangeIndex: exchanges.length, pairedById });
      else if (isUnmatchedTextOutcome(event)) unmatchedTextOutcomes.push({ event, exchangeIndex: exchanges.length });
      exchanges.push({
        question: exchangeQuestionOf(event.question, query?.question),
        refused: true,
        refusalReason: resolvedReason,
        // The answer arm's empty-flagging discipline on the refusal arm,
        // scoped to the RESOLVED value: a resolved-empty refusal reason
        // is a named record anomaly, never silently degraded to the
        // outside-context prose. LOCKSTEP with refusalText via
        // isTrimEmptyReason: the flag and the render arm share ONE
        // emptiness rule — the reason-"" fallback shape cannot split
        // flag from prose, and a whitespace-only reason flags exactly
        // as its rendered name claims.
        ...(isTrimEmptyReason(resolvedReason) ? { refusalReasonEmptyOnRecord: true as const } : {}),
        contextAsOf: event.contextAsOf,
        mcpSessionId: session,
        anchorEventId: event.id,
        time: event.time,
        ...(session !== undefined && disposedSessions.has(session) ? { sessionDisposed: true as const } : {}),
      });
    }
  }

  // Unpaired queries render the honest degradation entry — the question
  // was asked and recorded, and no outcome event determinately answers THIS
  // attempt. (Round-12 rewording: under group ambiguity an outcome may in
  // fact exist for the identical-text attempt; the ambiguity flag below
  // discloses that the attempt-level attribution is underdetermined, so the
  // prose claims only what the record shows.)
  const unansweredIndices = new Map<string, number>();
  for (const event of ordered) {
    if (event.type !== FOLLOWUP_EVENT_TYPES.queryReceived || consumedQueries.has(event.id)) continue;
    unansweredIndices.set(event.id, exchanges.length);
    exchanges.push({
      question: event.question,
      mcpSessionId: event.mcpSessionId,
      anchorEventId: event.id,
      time: event.time,
      answerNotRecorded: true,
      ...(event.mcpSessionId !== undefined && disposedSessions.has(event.mcpSessionId) ? { sessionDisposed: true as const } : {}),
    });
  }

  // Round-12 group-ambiguity post-pass (CodeRabbit review 6461539705,
  // per-exchange application per round-13 r5021984003): attempts are
  // grouped by (question text, session bucket); a group is ambiguous when
  // its DEMAND-ELIGIBLE attempts OUTNUMBER its text-bearing consumers
  // (with at least one consumer) — the record carries no exchange-level
  // link, so which attempt an outcome answers is underdetermined. The
  // flag then applies PER EXCHANGE (round-13): an outcome exchange only
  // when more than one demand-eligible attempt is notAfter-eligible for
  // it (a uniquely attributable outcome is determinate); an unanswered
  // attempt only when itself demand-eligible (a temporally unreachable
  // attempt is determinately unanswered).
  // Fresh-eyes round-12, defect 1 (false positive): an attempt that no
  // consumer could temporally claim (notAfter-eligible for no consumer of
  // the group) is DETERMINATELY unanswered — it never counts toward the
  // ambiguity (q1, a, q2: q2 postdates the answer; attribution is
  // derivable, the group must not flag).
  // Fresh-eyes round-12, defect 2 (false negative): a TEXTLESS consumer
  // (outcome without its own question text, paired by the round-2
  // chronological-precedence rule) does not count toward a text group's
  // demand — its pairing is itself the guess the flag exists to disclose;
  // counting it would bake the guess in and suppress the flag. Round-13:
  // its exchange flags only when more than one group attempt precedes it
  // (per-exchange rule; P15's single-attempt textless consumer is
  // temporally forced and stays unflagged). The non-demand class also
  // covers ""-question consumers of different-text groups — the full rule
  // lives at the demand condition below.
  // When eligible attempts ≤ consumers, some perfect matching consumes every
  // attempt and the rendered multiset is identical under every consistent
  // matching (identical text) — no flag, no noise. A query with
  // `question === undefined` joins no group: the textless fallback keeps the
  // round-2 owner-accepted chronological-precedence rule (the finding itself
  // scopes the fix to the text-bearing arm; the textless-only arm is pinned
  // UNFLAGGED by P18). The bucket mirrors the pass-1
  // candidate-pool scope: "*" when crossBucketSafe, else the event's own
  // session id (session-less → "").
  // Fresh-eyes round-12, defect 3 (scope caveat, recorded as a plan
  // residual): with ZERO consumers (e.g. a session-less outcome on a
  // multi-session trail that cannot cross-pair), repeated-text attempts
  // render determinately unanswered alongside the orphan outcome — outside
  // the finding's "twice in one session" scope; named in residual §5.
  const bucketOf = (event: AuditEventRecord): string =>
    crossBucketSafe ? "*" : (event.mcpSessionId ?? "");
  const groupKey = (event: AuditEventRecord): string =>
    `${JSON.stringify(event.question)}\u0000${bucketOf(event)}`;
  // Round-13 (CodeRabbit r5021984003): the flag application is PER
  // EXCHANGE, not blanket group membership — a group's ambiguity is
  // decided once (eligible attempts vs text-bearing consumers), but each
  // exchange is flagged only when ITS OWN attribution is underdetermined:
  // an unanswered attempt only when demand-eligible (a temporally
  // unreachable attempt is determinately unanswered), an outcome only when
  // MORE THAN ONE group attempt is notAfter-eligible for it (a uniquely
  // attributable outcome is determinate). The rendered multiset of an
  // unflagged exchange is identical under every consistent matching.
  const ambiguousGroups = new Map<string, Set<string>>();
  // Pairing's session eligibility as a predicate — mirrors
  // candidateScopeOf's arms (the sessionless arm's dual membership): an
  // outcome can only claim attempts its own pairing scope reaches. A
  // no-op under crossBucketSafe and for same-bucket consumers; in the
  // merged ""-bucket multi-session corner it CORRECTLY excludes attempts
  // the consumer's scope cannot reach (the dual-membership corner the
  // bucket build documents).
  const sessionEligible = (outcome: AuditEventRecord, attempt: AuditEventRecord): boolean => {
    if (crossBucketSafe) return true;
    if (outcome.mcpSessionId === undefined) return (attempt.mcpSessionId ?? "") === "";
    return attempt.mcpSessionId === outcome.mcpSessionId;
  };
  {
    const attemptsByKey = new Map<string, AuditEventRecord[]>();
    const consumersByKey = new Map<string, AuditEventRecord[]>();
    const push = (map: Map<string, AuditEventRecord[]>, key: string, event: AuditEventRecord): void => {
      const list = map.get(key);
      if (list === undefined) map.set(key, [event]);
      else list.push(event);
    };
    for (const event of ordered) {
      if (event.type !== FOLLOWUP_EVENT_TYPES.queryReceived || event.question === undefined) continue;
      // #438 (OCR round-1, determinism consistency): a query carrying a
      // NONEMPTY exchange id is determinate by construction — its only
      // possible consumer is the server-linked outcome (it is not
      // FIFO-eligible, mirroring takeQuery's rule), so it never counts as
      // an ambiguous attempt and never inflates another attempt's flag.
      if (exchangeIdOf(event) !== undefined) continue;
      push(attemptsByKey, groupKey(event), event);
    }
    const determinateClaims = new Set<string>();
    for (const [queryId, { outcome, pairedById }] of consumedBy) {
      // consumedBy keys are query ids; #442: the query row comes from the
      // per-call queriesById index (formerly orderedQueries.find per entry).
      const query = queriesById.get(queryId);
      // Defensive: the dedup prevents id collisions, so a consumed query
      // always resolves here — but a corrupt trail must not crash the
      // pass; the unresolvable entry simply contributes no accounting.
      if (query === undefined) continue;
      // #438: an EXCHANGE-ID pairing is determinate — the server supplied
      // the exact link, so it is never ambiguity and never counts as text
      // group demand (counting it would suppress the flag for the remaining
      // genuinely ambiguous attempts). A FIFO pairing is determinate only
      // under text equality (a blank's or textless guess is the
      // disclosure's subject, never determinate). The "" === "" corner is
      // confined to the "" group (P13's pinned class): an unmatched
      // text-bearing outcome never reaches it — its group's attempts
      // carry its own nonempty text.
      const determinate = pairedById || (query.question !== undefined && outcome.question === query.question);
      if (determinate) determinateClaims.add(queryId);
      // Defect 2 composed with the empty-string rule: demand requires
      // the consumer's question text to EQUAL the consumed attempt's — a
      // textless (undefined) consumer and a ""-question consumer of a
      // different-text group are both the never-demand P18
      // textless-residual class (presence-based counting let the latter
      // suppress another consumer's ambiguity disclosure); a non-demand
      // consumer's exchange still flags below when the group is ambiguous.
      if (!pairedById && determinate) {
        push(consumersByKey, groupKey(query), outcome);
      }
    }
    // Unmatched text-bearing outcomes are still DEMAND for their own text
    // group: when blank-question outcomes consumed every attempt, the
    // surviving text evidence must not silently drop from the ambiguity
    // decision — the disclosure keys on it. Exclusions mirror the consumed
    // loop above and the pairing contract: exchange-id-linked rows are
    // determinate or fail-closed (never collected), the blank/textless
    // arms are the never-demand residual classes, and a notAfter-INELIGIBLE
    // outcome — one no attempt of its group could precede — is
    // determinately orphaned, never demand (counting it would only
    // inflate the consumer side and suppress another exchange's honest
    // warning). Against parseable attempts every unparseable-time outcome
    // is ineligible by construction; the both-unparseable corner keeps
    // the comparator contract's one-way string order. Two further gates
    // hold the demand to real attribution pressure: pairing's SESSION
    // eligibility (the group key merges omitted and empty session ids,
    // the pairing scope does not — a ""-session outcome cannot claim
    // omitted-session attempts on a multi-session trail) and the
    // DETERMINATE-CLAIM capacity rule (an outcome that can only claim
    // attempts already determinately matched adds no pressure;
    // independent eligibility is not additional matching capacity).
    // The scope keeps CONSUMED attempts available — blank-consumed
    // attempts stay valid evidence. The SESSION-SCOPED claimable lists
    // (built before the scan: an omitted-session outcome reaches
    // omitted- and ""-session attempts — the dual membership — while a
    // defined session reaches only its own) reject session-ineligible
    // demand at O(1) instead of a full-list scan; the determinate-claim
    // filter rides the same lists.
    const claimableByScope = new Map<string, Map<string, AuditEventRecord[]>>();
    for (const [key, attempts] of attemptsByKey) {
      const scopes = new Map<string, AuditEventRecord[]>();
      for (const attempt of attempts) {
        if (determinateClaims.has(attempt.id)) continue;
        const session = attempt.mcpSessionId;
        if (crossBucketSafe) {
          push(scopes, "*", attempt);
        } else if (session === undefined) {
          push(scopes, "-", attempt);
        } else {
          push(scopes, session, attempt);
          if (session === "") push(scopes, "-", attempt);
        }
      }
      claimableByScope.set(key, scopes);
    }
    // Distinct-claim reservation: each claimable attempt absorbs ONE
    // unmatched claim. Two outcomes that can only claim the same attempt
    // do not double the matching capacity — counting both would inflate
    // the consumer side and suppress another exchange's honest warning
    // (the aggregate eligible-vs-consumer count presumes a perfect
    // matching exists; reserved-out capacity breaks that presumption).
    // The greedy first-unreserved choice mirrors takeQuery's own FIFO
    // discipline; the time-sorted list's ineligible head proves every
    // later attempt ineligible (the pairing loop's receipt).
    const reservedClaims = new Set<string>();
    for (const { event } of unmatchedTextOutcomes) {
      const scopes = claimableByScope.get(groupKey(event));
      if (scopes === undefined) continue;
      let scopeKey: string;
      if (crossBucketSafe) scopeKey = "*";
      else if (event.mcpSessionId === undefined) scopeKey = "-";
      else scopeKey = event.mcpSessionId;
      const claimable = scopes.get(scopeKey);
      if (claimable === undefined) continue;
      let reserved: AuditEventRecord | undefined;
      for (const attempt of claimable) {
        if (!notAfter(attempt, event)) break;
        if (!reservedClaims.has(attempt.id)) {
          reserved = attempt;
          break;
        }
      }
      if (reserved === undefined) continue;
      reservedClaims.add(reserved.id);
      push(consumersByKey, groupKey(event), event);
    }
    for (const [key, attempts] of attemptsByKey) {
      const consumers = consumersByKey.get(key) ?? [];
      if (consumers.length < 1) continue;
      // Defect 1: only attempts notAfter-eligible for at least one consumer
      // count — a temporally unreachable attempt is determinately
      // unanswered, never ambiguity. Their ids are RETAINED (round-13) so
      // the unanswered flag application can apply the same per-exchange
      // rule instead of blanket group membership. The consumer-side
      // sessionEligible mirrors the per-exchange rule: in the merged
      // ""-bucket corner a consumer's pairing scope may not reach every
      // same-bucket attempt.
      const eligible = attempts.filter((attempt) =>
        consumers.some((consumer) => sessionEligible(consumer, attempt) && notAfter(attempt, consumer)));
      if (eligible.length > consumers.length) {
        ambiguousGroups.set(key, new Set(eligible.map((attempt) => attempt.id)));
      }
    }
  }
  // Round-13: an outcome exchange flags only when ITS temporal attribution
  // is ambiguous — more than one of the group's demand-eligible attempts
  // is notAfter-eligible for that outcome. This covers textless consumers
  // too: their FIFO pairing is disclosed as a guess exactly when more than
  // one attempt could have been theirs (P15's single-attempt textless
  // consumer is temporally forced and stays unflagged).
  const outcomeAmbiguous = (outcome: AuditEventRecord, groupSource: AuditEventRecord): boolean => {
    const eligibleAttemptIds = ambiguousGroups.get(groupKey(groupSource));
    if (eligibleAttemptIds === undefined) return false;
    // Short-circuit after the second eligible attempt: the check needs
    // only "more than one", never the full count — allocating a filtered
    // list per consumed outcome made previously-linear trails quadratic
    // at the scan bound. sessionEligible bounds the count to attempts
    // the outcome's own pairing scope could reach (a no-op under
    // crossBucketSafe and for same-bucket consumers; the merged
    // ""-bucket corner is the intended correction).
    let eligible = 0;
    for (const attemptId of eligibleAttemptIds) {
      const attempt = queriesById.get(attemptId);
      if (attempt !== undefined && sessionEligible(outcome, attempt) && notAfter(attempt, outcome)) {
        eligible += 1;
        if (eligible > 1) return true;
      }
    }
    return false;
  };
  for (const [queryId, { outcome, exchangeIndex, pairedById }] of consumedBy) {
    const query = queriesById.get(queryId);
    // #438: exchange-id pairings are determinate — never flagged.
    if (query !== undefined && !pairedById && outcomeAmbiguous(outcome, query)) {
      exchanges[exchangeIndex] = { ...exchanges[exchangeIndex], attributionAmbiguous: true };
    }
  }
  for (const [queryId, exchangeIndex] of unansweredIndices) {
    // #442: queriesById lookup — the unanswered loop's rows are
    // query_received events, all in orderedQueries (formerly ordered.find).
    const query = queriesById.get(queryId);
    // Round-13: only DEMAND-ELIGIBLE attempts flag — a temporally
    // unreachable unanswered attempt is determinately unanswered.
    if (query !== undefined) {
      const eligibleAttemptIds = ambiguousGroups.get(groupKey(query));
      if (eligibleAttemptIds !== undefined && eligibleAttemptIds.has(query.id)) {
        exchanges[exchangeIndex] = { ...exchanges[exchangeIndex], attributionAmbiguous: true };
      }
    }
  }
  // The unmatched text-bearing outcomes flag under the same per-exchange
  // rule, keyed by their OWN group (they consumed no query to key by):
  // which attempt such an outcome answers is underdetermined exactly when
  // more than one of its group's attempts could have preceded it.
  for (const { event, exchangeIndex } of unmatchedTextOutcomes) {
    if (outcomeAmbiguous(event, event)) {
      exchanges[exchangeIndex] = { ...exchanges[exchangeIndex], attributionAmbiguous: true };
    }
  }

  // Store finding 4: unpaired queries appended after answers broke
  // chronological order — a stable time sort restores the transcript's
  // oldest-first reading order.
  exchanges.sort((a, b) => byTime(a, b));

  return { status: "ready", exchanges };
}
