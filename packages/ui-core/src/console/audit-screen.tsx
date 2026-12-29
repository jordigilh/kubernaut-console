// Audit/Compliance screens for the production console (#114).
//
// These screens render the remediation-lifecycle audit trail by correlation ID
// (BR-AUDIT-005: signal → analysis → workflow selection → execution →
// verification → notification, in the upstream lifecycle-phase vocabulary).
// The live read follows the frozen kubernaut#2749 contract (see audit-
// adapter.ts); the separate audit-live.tsx containers own the query, paging
// and exact-ID resolution and compose results into these seams. Without a
// host-supplied qualified read these screens render the honest not-live-ready
// state and never mount fixture data.
//
// FedRAMP AU-9: strictly read-only — no write, delete, edit, clear or export
// affordance exists on this surface, and no automatic retry or refresh.
// FedRAMP AC-6: access is server-authoritative — the live containers let the
// wired read's 403 SAR denial render forbidden; presentation visibility is
// never authorization.
// FedRAMP AU-3: actor (service vs human), initiator and reviewer are surfaced
// separately per event; the acting human (acting_user) is shown for recorded
// decisions.

import { useId, useMemo, useState } from "react";
import { validAuditEventReference } from "./audit-adapter";
import { groupAuditEventsByPhase } from "./audit-phases";
import { isTrimEmptyReason, projectFollowupTranscript, refusalText, type FollowupExchange } from "./followup-transcript";
import { NotLiveReadyScreen } from "./console-screens";
import { ReadStatePanel, type ConsoleReadState, type ReadStatus } from "./foundation";
import { screenHeadings } from "./screen-content";
import { formatConsoleRoute, type ConsoleRoute } from "./routes";

/** Sanitized typed event record; no raw payload viewer (screen-contracts.md). */
export interface AuditEventRecord {
  id: string; caseId: string; version: string; time: string;
  category: string; type?: string; action: string; outcome: string;
  actor: { kind: "service" | "human"; name: string }; initiator?: string; reviewer?: string;
  /** The human on whose behalf a service actor acted (delegation lineage, AU-3). */
  actingUser?: string;
  reason?: string; policy?: string; resource?: string;
  correlationId?: string; phase?: string;
  /** Optional context supplied by the qualified read (kubernaut#2749); never fabricated. */
  severity?: string; clusterId?: string; namespace?: string; legalHold?: boolean; retentionDays?: number;
  /**
   * #397 (kubernaut#2884 / upstream kubernaut#2899): the terminal
   * follow-up Q&A payload columns. Optional — a pre-extension #2749 read
   * omits them entirely, and the transcript projection fails closed to the
   * honest degraded note rather than fabricating content. Wrong-typed
   * values fail the whole page closed at the adapter (never a silent drop).
   */
  question?: string; answer?: string; contextAsOf?: string; mcpSessionId?: string;
  refusalReason?: string; boundPrincipal?: string; requestedRrId?: string;
  /**
   * #438 / CodeRabbit r5040284803 (adopted into #436): the per-exchange
   * correlation id pairing one query_received with its at-most-one
   * outcome (#2899 amendment). Empty on lifecycle events,
   * pre-acceptance refusals and pre-upgrade rows (legacy shape, never
   * corruption) — the projection treats "" as "no link" and falls back
   * to the legacy FIFO pairing.
   */
  followupExchangeId?: string;
}

/** One remediation lifecycle, reconstructed from audit traces by correlation ID. */
export interface AuditLifecycleRecord {
  correlationId: string;
  caseId: string;
  events: readonly AuditEventRecord[];
}

/**
 * Host-injected scoped read result for the audit list. Provenance limits are
 * displayed honestly ("Unknown" when absent) and never fabricated.
 */
export interface AuditListRead extends ConsoleReadState {
  lifecycle?: AuditLifecycleRecord;
  /** The correlation ID the read was scoped to, echoed for verification. */
  correlationId?: string;
  completeness?: string;
  retention?: string;
  paging?: string;
}

/** Host-injected scoped read result for one typed event. */
export interface AuditEventRead extends ConsoleReadState {
  event?: AuditEventRecord;
}

const hasDataStatus = (status: ReadStatus) => status === "ready" || status === "partial" || status === "stale";

function Field({ label, value }: { label: string; value?: string }) {
  return <p>{label}: {value || "Unknown"}</p>;
}

// ONE rule for follow-up payload fields — undefined skips the field
// (the caller's guard), "" names the record anomaly, anything else
// renders verbatim. Shared by the event-detail sweep and the
// transcript exchange so neither can drift. The refusal_reason field
// is the single deliberate exception: it keys on the trim-aware
// isTrimEmptyReason (its own row below) per the ratified supersession.
const EMPTY_ON_RECORD = "empty on the record";
const followupValue = (value: string): string => (value === "" ? EMPTY_ON_RECORD : value);

function AuditEventFields({ event }: { event: AuditEventRecord }) {
  return <>
    <Field label="Event ID" value={event.id} />
    <Field label="Event version" value={event.version} />
    <Field label="Time" value={event.time} />
    <Field label="Phase" value={event.phase} />
    <Field label="Correlation ID" value={event.correlationId} />
    <Field label="Category" value={event.category} />
    <Field label="Action" value={event.action} />
    <Field label="Outcome" value={event.outcome} />
    <Field label="Actor kind" value={event.actor.kind} />
    <Field label="Actor" value={event.actor.name} />
    <Field label="Acting user" value={event.actingUser} />
    <Field label="Case ID" value={event.caseId} />
    <Field label="Related resource" value={event.resource} />
    <Field label="Severity" value={event.severity} />
    <Field label="Cluster" value={event.clusterId} />
    <Field label="Namespace" value={event.namespace} />
    <Field label="Legal hold" value={event.legalHold === undefined ? undefined : event.legalHold ? "Yes" : "No"} />
    <Field label="Retention days" value={event.retentionDays === undefined ? undefined : String(event.retentionDays)} />
    {/* OCR round-4 (sibling sweep): the #397 follow-up payload columns render
     * in the typed-event detail too — the same fields the transcript
     * projection pairs on, surfaced individually per event. Rendered ONLY
     * when present so ordinary events gain no "Unknown" noise rows.
     * Grounded round-5: the adapter PRESERVES "" as a record anomaly —
     * Field's `value || "Unknown"` would collapse it to "Unknown" and mask
     * the anomaly, so the empty value is named explicitly instead (every
     * column, one rule — no sibling drift). */}
    {event.question !== undefined && <Field label="Follow-up question" value={followupValue(event.question)} />}
    {event.answer !== undefined && <Field label="Follow-up answer" value={followupValue(event.answer)} />}
    {event.contextAsOf !== undefined && <Field label="Context as of" value={followupValue(event.contextAsOf)} />}
    {event.mcpSessionId !== undefined && <Field label="Follow-up session" value={followupValue(event.mcpSessionId)} />}
    {/* The refusal reason is the one payload field whose emptiness rule
     * is TRIM-AWARE (isTrimEmptyReason) — it shows the raw
     * refusal_reason column and must not disagree with the resolved
     * "Refused:" alert on the same record value; every other field
     * keeps the ""-only rule of followupValue. */}
    {event.refusalReason !== undefined && <Field label="Refusal reason" value={isTrimEmptyReason(event.refusalReason) ? EMPTY_ON_RECORD : event.refusalReason} />}
    {event.boundPrincipal !== undefined && <Field label="Bound principal" value={followupValue(event.boundPrincipal)} />}
    {event.requestedRrId !== undefined && <Field label="Requested RR ID" value={followupValue(event.requestedRrId)} />}
    {/* #438 (OCR round escalation, sibling sweep): the eighth follow-up
     * payload column renders beside its seven siblings — the exchange id
     * is the exact query↔outcome link an auditor needs to verify a
     * pairing; withholding it from the typed-event detail hides the very
     * field the projection's determinate pairing rides on. "" is the
     * documented legacy shape and renders as the empty-string anomaly
     * (same followupValue rule as the siblings). */}
    {event.followupExchangeId !== undefined && <Field label="Follow-up exchange ID" value={followupValue(event.followupExchangeId)} />}
  </>;
}

/** Scoped audit list: the lifecycle for one correlation ID, phase-grouped. */
export function AuditTrailScreen({ route, read, auditAccess = false, trailIncomplete = false }: {
  route: ConsoleRoute;
  read?: AuditListRead;
  /** AC-6: false (default) when a wired capability source lacks audit read access. */
  auditAccess?: boolean;
  /**
   * #397 (round-2 synthesis): explicit trail incompleteness from the live
   * container — a pagingStopped/boundHit trail keeps its own ready status
   * (round-4 pin) yet its un-loaded pages make the transcript incomplete;
   * the status seam alone cannot express that.
   */
  trailIncomplete?: boolean;
}) {
  const headingId = useId();
  // Loaded-page search/outcome filter (screen-contracts.md governance.audit):
  // applies only to the loaded lifecycle events, visibly — never a silent
  // truncation of the reconstructed trail.
  const [search, setSearch] = useState("");
  const [outcome, setOutcome] = useState("");
  if (!read) return <NotLiveReadyScreen route={route} />;
  const heading = screenHeadings[route.screenId] ?? "Audit trail";
  // AC-6 least privilege: fail closed and withhold records when the wired
  // capability source does not include audit read access.
  const state: ConsoleReadState = auditAccess
    ? read
    : { status: "forbidden", message: "The wired capability source does not include audit read access." };
  const lifecycle = hasDataStatus(state.status) ? read.lifecycle : undefined;
  const visibleEvents = lifecycle
    ? lifecycle.events.filter((item) => (!outcome || item.outcome === outcome) && [item.id, item.version, item.time, item.category, item.type ?? "", item.action, item.actor.kind, item.actor.name, item.outcome, item.caseId, item.phase ?? "", item.correlationId ?? "", item.resource ?? "", item.severity ?? "", item.clusterId ?? "", item.namespace ?? ""].some((value) => value.toLowerCase().includes(search.toLowerCase())))
    : undefined;
  const groups = visibleEvents ? groupAuditEventsByPhase(visibleEvents) : [];
  const caseFilter = route.query.case;
  return (
    <section className="kn-console-screen" aria-labelledby={headingId} data-audit-screen="list">
      <h1 id={headingId}>{heading}</h1>
      <ReadStatePanel state={state} label={heading}>
        {lifecycle ? (
          <>
            <Field label="Correlation ID" value={lifecycle.correlationId} />
            <Field label="Case ID" value={lifecycle.caseId} />
            <Field label="Completeness" value={read.completeness} />
            <Field label="Retention" value={read.retention} />
            <Field label="Paging" value={read.paging} />
            {caseFilter !== undefined && caseFilter !== "" && <Field label="Case filter" value={caseFilter} />}
            <label>Search loaded events <input value={search} onChange={(event) => setSearch(event.target.value)} /></label>
            <label>Outcome <select value={outcome} onChange={(event) => setOutcome(event.target.value)}><option value="">All loaded outcomes</option>{Array.from(new Set((lifecycle?.events ?? []).map((event) => event.outcome))).map((value) => <option key={value} value={value}>{value}</option>)}</select></label>
            {groups.map((group) => (
              <section key={group.phase} className="kn-audit-phase" aria-label={`${group.phase} events`}>
                <h2>{group.phase}</h2>
                <ul>
                  {group.events.map((event) => (
                    <li key={event.id}>
                      <AuditEventFields event={event} />
                      {/* The #334 gate: an event whose id cannot compose a
                       * route segment (dot segments and the empty string —
                       * the values formatConsoleRoute throws on) keeps its
                       * fields but renders no affordance; the link renders
                       * exactly when the /audit/events/:eventId address the
                       * resolution would match is honestly addressable.
                       * Omission follows the no-nearest-match precedent. */}
                      {validAuditEventReference(event.id) ? (
                        <a href={formatConsoleRoute("audit.event", { eventId: event.id }, route.query)}>
                          Open event {event.id}
                        </a>
                      ) : null}
                    </li>
                  ))}
                </ul>
              </section>
            ))}
            {groups.length === 0 && <p>{lifecycle.events.length === 0 ? "No recorded events for this correlation ID." : "No matching loaded events."}</p>}
            <FollowupTranscriptSection events={lifecycle.events} incomplete={state.status === "partial" || state.status === "stale" || trailIncomplete} />
          </>
        ) : null}
      </ReadStatePanel>
      {hasDataStatus(state.status) && !lifecycle && (
        <p className="kn-console-requested-reference">
          No lifecycle resolved{read.correlationId ? ` for correlation ID: ${read.correlationId}` : " for the requested correlation ID"}.
        </p>
      )}
    </section>
  );
}

/**
 * #397: the terminal follow-up Q&A transcript, reconstructed from the
 * loaded lifecycle's typed followup events (AU-2/AU-3 reconstructability,
 * CC7.2 projection parity). Renders behind the same auditAccess fence as
 * the hosting AuditTrailScreen — it consumes only the loaded events.
 * `incomplete` rides the existing partial/stale read-status seam: on a
 * partial trail an unpaired question may simply have its answer on an
 * unloaded page — the section must never fabricate a cause.
 */
/**
 * OCR round-4 (medium): the exchange-kind selection ladder as ONE
 * declarative helper — the same kinds renderFollowupAnswer switches on;
 * no nested ternaries in JSX.
 */
function followupExchangeKind(exchange: FollowupExchange): "unanswered" | "refused" | "empty" | "answered" {
  if (exchange.answerNotRecorded) return "unanswered";
  if (exchange.refused) return "refused";
  // The string comparison is the hand-construction backstop — the kind
  // ladder is total over the exported type's value space (the refusal
  // arm's empty-reason guard mirrors it).
  if (exchange.answerEmptyOnRecord || exchange.answer === "") return "empty";
  return "answered";
}

// Grounded round-9 (corpus ruling): this section is the COMPLETE Q&A
// reconstruction (FedRAMP AU-2/AU-3, SOC2 CC7.2 — "Q&A reconstructable from
// the unified audit store"), NOT a view over the loaded-events list: the
// phase groups above honor the search/outcome filters; the transcript
// deliberately receives the UNFILTERED loaded events so a user filter can
// never silently hide an exchange from the on-screen reconstruction. It is
// a distinct titled region — nothing is silently hidden (screen-contracts).
function FollowupTranscriptSection({ events, incomplete }: { events: readonly AuditEventRecord[]; incomplete: boolean }) {
  // OCR round-4 (medium): the projection is pure over `events` — memoize
  // on identity so a parent re-render (unrelated state) does not re-pair
  // the whole transcript on every render.
  const transcript = useMemo(() => projectFollowupTranscript(events), [events]);
  if (transcript.status === "absent") return null;
  if (transcript.status === "degraded") {
    return (
      <section className="kn-audit-followup" data-followup-transcript="degraded" aria-label="Terminal follow-up Q&A">
        <h2>Terminal follow-up Q&amp;A</h2>
        {/* #397 version-skew note: fail-closed degradation, never a fabricated
         * or silently-empty transcript (AC-6 honesty, SI-10 surfacing). */}
        <p role="alert">{transcript.message}</p>
        <p>{transcript.followupEventCount} follow-up session events are on record for this correlation ID.</p>
      </section>
    );
  }
  return (
    <section className="kn-audit-followup" data-followup-transcript="ready" aria-label="Terminal follow-up Q&A">
      <h2>Terminal follow-up Q&amp;A</h2>
      <ul>
        {transcript.exchanges.map((exchange) => (
          <li key={exchange.anchorEventId} data-followup-exchange={followupExchangeKind(exchange)}>
            {/* Grounded round-8: the empty-string anomaly rule applies here too — a preserved "" question is named, never masked as Unknown (Field value || "Unknown"). */}
            {exchange.question === "" ? <p>Question: empty on the record</p> : <Field label="Question" value={exchange.question} />}
            {renderFollowupAnswer(exchange, incomplete)}
            {/* Round-12 (CodeRabbit review 6461539705): explicit ambiguity
             * presentation — an identical-text group whose demand-eligible
             * attempts outnumber its text-bearing consumers has no derivable
             * per-attempt attribution (no exchange-level link in this read).
             * Tests SELECT by the dedicated data attribute; role="note" is
             * kept for a11y (the incomplete hedge and unanswered prose
             * already use the role). */}
            {exchange.attributionAmbiguous === true && (
              <p role="note" data-followup-ambiguity="true">
                The identical question text was attempted more times than it is determinately answered in the loaded trail; which attempt this{" "}
                {exchange.answerNotRecorded === true ? "unanswered entry" : "outcome"} belongs to is not derivable from
                the loaded trail (no exchange-level link in this read — kubernaut#2899).
              </p>
            )}
            {/* Grounded round-9: the empty-string anomaly rule — a preserved ""
                contextAsOf/mcpSessionId is NAMED, never masked as absent. */}
            {exchange.contextAsOf !== undefined && <Field label="Context as of" value={followupValue(exchange.contextAsOf)} />}
            {exchange.mcpSessionId !== undefined && <Field label="Follow-up session" value={followupValue(exchange.mcpSessionId)} />}
          </li>
        ))}
      </ul>
    </section>
  );
}

/**
 * OCR round-2 1953089e: the answer arm's nested ternaries extracted into
 * one declarative helper — the exchange kind decides the rendering, the
 * caller stays JSX-only.
 */
function renderFollowupAnswer(exchange: FollowupExchange, incomplete: boolean) {
  // Grounded round-5: the kind is computed ONCE — this ladder switches on
  // followupExchangeKind, the same helper that sets data-followup-exchange,
  // so the attribute and the rendered prose cannot drift apart.
  switch (followupExchangeKind(exchange)) {
    case "unanswered":
      // Grounded round-11 (O2): the incomplete hedge hoisted ABOVE the
      // sessionDisposed split — one copy of the prose, no drift.
      if (incomplete) {
        return <p role="note">The trail is not fully loaded; the answer may exist beyond the loaded records.</p>;
      }
      // Grounded round-9: when the loaded trail carries the session's
      // disposal, name it — never hedge ("may still be open") against the
      // record on screen (AC-6 honesty).
      return (
        <p role="note">{exchange.sessionDisposed
          ? "No answer is recorded for this question in the loaded trail; the follow-up session was disposed."
          : "No answer is recorded for this question in the loaded trail; the session may still be open."}</p>
      );
    case "refused": {
      // refusalText owns the full ladder prose — including a
      // hand-constructed exchange carrying a trim-empty reason without
      // the projection flag (the flag is the projection-side marker,
      // never a render gate).
      return <p role="alert">{refusalText(exchange.refusalReason)}</p>;
    }
    case "empty":
      return <p role="alert">The answer content is empty on the record.</p>;
    case "answered":
      return <Field label="Answer" value={exchange.answer} />;
  }
}

/** Typed event detail with sanitized attribution; returns to the same scoped list. */
export function AuditEventScreen({ route, read, auditAccess = false }: {
  route: ConsoleRoute;
  read?: AuditEventRead;
  /** AC-6: false (default) when a wired capability source lacks audit read access. */
  auditAccess?: boolean;
}) {
  const headingId = useId();
  if (!read) return <NotLiveReadyScreen route={route} />;
  const heading = screenHeadings[route.screenId] ?? "Audit event";
  const state: ConsoleReadState = auditAccess
    ? read
    : { status: "forbidden", message: "The wired capability source does not include audit read access." };
  const hasData = hasDataStatus(state.status);
  const event = hasData ? read.event : undefined;
  const caseFilter = route.query.case;
  return (
    <section className="kn-console-screen" aria-labelledby={headingId} data-audit-screen="event">
      <h1 id={headingId}>{heading}</h1>
      <ReadStatePanel state={state} label={heading}>
        {event ? (
          <>
            <a href={formatConsoleRoute("governance.audit", {}, route.query)}>Back to audit trail</a>
            <AuditEventFields event={event} />
            <Field label="Initiator" value={event.initiator} />
            <Field label="Reviewer" value={event.reviewer} />
            {event.reason && <Field label="Reason" value={event.reason} />}
            {event.policy && <Field label="Policy" value={event.policy} />}
          </>
        ) : null}
      </ReadStatePanel>
      {hasData && !event && (
        <p className="kn-console-requested-reference">
          Requested reference — eventId: {route.params.eventId}
          {caseFilter ? ` · filter case: ${caseFilter}` : ""}
        </p>
      )}
    </section>
  );
}
