// Live route containers for the Audit/Compliance screens (#114).
//
// These containers own the correlation-ID query and page through the frozen
// kubernaut#2749 contract via the audit adapter, composing the results into
// the AuditTrailScreen/AuditEventScreen seams. Without a host-supplied
// adapter they fall back to the honest not-live-ready state. All fetches are
// explicit user-initiated reads (AU-9: read-only, no automatic retry, no
// view-change writes); the server is the authority on access (AC-6: a 403
// SAR denial renders forbidden, never a client-side guess).

import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";
import { AuditEventScreen, AuditTrailScreen, type AuditEventRead, type AuditEventRecord } from "./audit-screen";
import type { AuditLifecycleAdapter, AuditLifecyclePageRead } from "./audit-adapter";
import type { ConsoleRoute } from "./routes";

/**
 * Scoped audit list: correlation query + bounded paging over the live read.
 * OCR round-2 e5f453f9: the frozen #2749 paging shape — one constant each
 * for the page size and the paging bound, used by both loops (the trail
 * load loop and the event scan loop) so the checks cannot drift apart.
 */
export const AUDIT_PAGE_SIZE = 200;
export const AUDIT_PAGING_BOUND = 100;

/**
 * OCR round-4 (medium): ONE continuation test — the short-page stop, the
 * bound retirement, and the Load-more render gate all require a page that
 * OFFERS a continuation; no site can drift on the shape.
 * Grounded round-5: a continuation requires a USABLE cursor — `hasMore`
 * with an empty-string cursor is a rejected shape (a truthy-only check
 * would pass it onward, and `load("", …)` treats the falsy cursor as a
 * fresh load, silently DISCARDING the paged trail). `hasMore` without a
 * usable cursor is surfaced honestly as a note, never as a partial read
 * with no affordance.
 * #419 D1: TRIM-gated to match the #429 fold-B family decision
 * (`nonEmptyString`) — a whitespace-only cursor is a rejected shape, not a
 * continuation (the frozen adapter already maps it to undefined).
 */
function offersContinuation(page: { hasMore?: boolean; nextCursor?: string }): boolean {
  return page.hasMore === true && typeof page.nextCursor === "string" && page.nextCursor.trim() !== "";
}

export function AuditTrailLiveScreen({ route, adapter }: { route: ConsoleRoute; adapter?: AuditLifecycleAdapter }) {
  // A deep-linked ?correlation= seeds the initial query (and the input) so
  // the first render already reflects it; only the read is effect-driven.
  const [input, setInput] = useState(route.query.correlation ?? "");
  const [submitted, setSubmitted] = useState<string | null>(route.query.correlation ?? null);
  const [loading, setLoading] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [page, setPage] = useState<AuditLifecyclePageRead | undefined>();
  const [events, setEvents] = useState<readonly AuditEventRecord[]>([]);
  const [moreError, setMoreError] = useState<string | undefined>();
  // #397 short-page stop rule (R4-2 consumer port): a short page carrying an
  // offered continuation is a contract anomaly (the upstream count-then-select
  // race) — paging stops defensively rather than trusting hasMore as the sole
  // stop signal. boundHit retires Load-more at the 100-page bound. The paging
  // note is rendered outside the hasMore conditional (round-4 finding 1).
  // #419 D2: the drift stop also sets pagingStopped — the state means "the
  // continuation affordance is retired" (defensive short-page stop, bound,
  // or the authoritative drift stop), with the setter's class named at the
  // setter site.
  const [pagingStopped, setPagingStopped] = useState(false);
  const [boundHit, setBoundHit] = useState(false);
  const [pagingNote, setPagingNote] = useState<string | undefined>();
  // Revision guard: only the latest in-flight read may apply its result.
  const revision = useRef(0);
  // Total from the last applied page — the frozen contract's drift signal.
  const totalRef = useRef<number | undefined>(undefined);
  // Event ids already appended this trail — insert-induced re-serves across
  // cursor pages dedup here (R4-2 EventID dedup analog).
  const loadedIds = useRef<Set<string>>(new Set());
  // Pages applied to the current trail — the load-loop paging bound counter.
  const pageCount = useRef(0);
  // True while the rendered query is owned by the URL (vs a form submit).
  const urlOwned = useRef(false);

  const load = useCallback(async (correlationId: string, cursor?: string) => {
    if (!adapter) return;
    // Grounded round-10: the paging bound is enforced INSIDE load() too —
    // a continuation racing the Load-more retirement re-render (or a
    // programmatic call) must not issue a 101st read; the scan loop
    // enforces its bound in the loop condition, this mirrors it.
    if (cursor && pageCount.current >= AUDIT_PAGING_BOUND) return;
    const current = ++revision.current;
    if (cursor) setLoadingMore(true);
    else {
      // A fresh load supersedes any in-flight continuation: reset its flag so
      // a superseded continuation's guarded finally cannot leave paging
      // permanently disabled ("Loading…" deadlock).
      setLoadingMore(false);
      setLoading(true);
      setMoreError(undefined);
      // A fresh trail restarts the paging disciplines: dedup set, stop rule,
      // and bound counter all reset.
      loadedIds.current = new Set();
      pageCount.current = 0;
      setPagingStopped(false);
      setBoundHit(false);
      setPagingNote(undefined);
    }
    try {
      const result = await adapter.read(correlationId, { cursor, limit: AUDIT_PAGE_SIZE });
      if (current !== revision.current) return;
      // A failed continuation keeps the already-loaded events and — for the
      // TRANSIENT class (unavailable, transport) — the prior page's
      // continuation; only the error is surfaced (honest paging) — except an
      // authorization failure or an authoritative not-found, which replace
      // the read: denied records must stop being displayed (AC-6). The drift
      // stop below is also authoritative: it retires the continuation (#419
      // D2) because a retry can never honestly succeed.
      if (cursor && !result.lifecycle) {
        if (result.status === "forbidden" || result.status === "missing") {
          setMoreError(undefined);
          setPage(result);
          setEvents([]);
          return;
        }
        setMoreError(result.message ?? "The next page could not be read.");
        return;
      }
      // Frozen-contract drift detection: pages are not snapshots — a changed
      // total means events were appended and the offset page may skip or
      // repeat records. A drifted page is never appended; the read must be
      // restarted from the first page for an honest reconstruction. This
      // check runs BEFORE the short-page/terminal stop below (#397 ordering
      // pin): a shrunken set must surface the drift error, never a silent
      // stop or a false "missing".
      if (cursor && result.total !== undefined && totalRef.current !== undefined && result.total !== totalRef.current) {
        // #419 D2: drift is AUTHORITATIVE — the paging stop retires the
        // dead-or-unsafe retry affordance (a re-read of the same cursor
        // either re-drifts or appends from a shifted offset); the resubmit
        // form is the affordance that can succeed.
        setPagingStopped(true);
        setMoreError("The record count changed while paging (events were appended); restart the read from the first page to reconstruct the lifecycle.");
        return;
      }
      totalRef.current = result.total;
      setMoreError(undefined);
      const incoming = result.lifecycle?.events ?? [];
      // Dedup by event id: an insert can re-serve rows across cursor pages;
      // duplicates are absorbed here, never appended twice.
      const fresh = incoming.filter((item) => !loadedIds.current.has(item.id));
      for (const item of incoming) loadedIds.current.add(item.id);
      pageCount.current += 1;
      setPage(result);
      setEvents((previous) => (cursor ? [...previous, ...fresh] : fresh));
      // Short-page stop rule (R4-2): stop only on a short page — a page of
      // fewer than 200 rows with an offered continuation is the terminal
      // signal that wins over hasMore. A short page WITHOUT an offered
      // continuation is a normal terminal read (no note).
      if (incoming.length < AUDIT_PAGE_SIZE && offersContinuation(result)) {
        setPagingStopped(true);
        setPagingNote("Paging stopped on a short page despite the offered continuation; loaded events are kept and the read may be incomplete.");
        return;
      }
      // Trail paging bound: AUDIT_PAGING_BOUND pages × AUDIT_PAGE_SIZE
      // events (the contract's 20,000-
      // event scan bound). At the bound the loaded events are KEPT and
      // Load-more is retired with an honest bound note — never a discard.
      if (pageCount.current >= AUDIT_PAGING_BOUND && offersContinuation(result)) {
        setBoundHit(true);
        setPagingNote(`Paging bound reached (${AUDIT_PAGING_BOUND} pages); loaded events are kept.`);
      }
      // Grounded round-5: `hasMore` WITHOUT a usable cursor is a rejected
      // shape — the server claimed more records but offered no way to read
      // them. Name the incompleteness honestly (no partial status, no
      // retry affordance that can never succeed).
      if (result.hasMore === true && !offersContinuation(result)) {
        setPagingNote("The server indicated more records without a usable continuation cursor; the loaded trail may be incomplete.");
      }
    } catch {
      if (current !== revision.current) return;
      // A rejected continuation must not discard the loaded events either:
      // the same honest-paging guarantee as the in-band failure path.
      if (cursor) setMoreError("The next page could not be read.");
      else setPage({ status: "unavailable", message: "The audit lifecycle read did not complete." });
    } finally {
      if (current === revision.current) {
        if (cursor) setLoadingMore(false);
        else setLoading(false);
      }
    }
  }, [adapter]);

  // Deep link and history navigation: the URL's correlation is authoritative.
  // A changed ?correlation= resets the screen to that correlation — the URL
  // and the rendered trail must never silently disagree — and removing the
  // URL's correlation invalidates any in-flight URL-owned read.
  const loadedFromUrl = useRef<string | null>(null);
  useEffect(() => {
    const correlationId = route.query.correlation;
    if (!correlationId) {
      if (urlOwned.current) {
        // The URL no longer carries the query that owns the screen: retire it
        // and invalidate its in-flight read so a late response cannot render
        // records under a cleared URL. A form-submitted query is untouched.
        urlOwned.current = false;
        loadedFromUrl.current = null;
        revision.current += 1;
        // Syncing state with the browser URL is the intended effect use here.
        setSubmitted(null);
        setPage(undefined);
        setEvents([]);
        setMoreError(undefined);
        setPagingStopped(false);
        setBoundHit(false);
        setPagingNote(undefined);
        setLoading(false);
      }
      return;
    }
    if (!adapter || loadedFromUrl.current === correlationId) return;
    loadedFromUrl.current = correlationId;
    urlOwned.current = true;
    // Syncing state with the browser URL is the intended effect use here;
    // starting the fetch flips the loading flag synchronously.
    setSubmitted(correlationId);
    setInput(correlationId);
    void load(correlationId);
    // `load` is memoized on `adapter`; a late-arriving adapter re-runs this
    // effect and reads the URL correlation.
  }, [route.query.correlation, adapter, load]);

  if (!adapter) return <AuditTrailScreen route={route} />;

  const submit = (event: FormEvent) => {
    event.preventDefault();
    const correlationId = input.trim();
    if (!correlationId) return;
    urlOwned.current = false;
    setSubmitted(correlationId);
    void load(correlationId);
  };

  // A supplied case filter must match the resolved case (screen-contracts:
  // an invalid case filter cannot widen scope); a mismatch fails closed.
  const caseMismatch = page?.lifecycle !== undefined
    && route.query.case !== undefined && route.query.case !== ""
    && route.query.case !== page.lifecycle.caseId;
  const read = submitted === null
    ? undefined
    : caseMismatch
      ? { status: "missing" as const, message: "The resolved lifecycle does not match the supplied case filter." }
      : loading
      ? { status: "loading" as const }
      : page
        ? {
            ...page,
            // Staleness is the more specific honest signal: a stale page with
            // more pages stays stale rather than being coerced to partial.
            // A defensively stopped or bound trail keeps the page's own
            // status — never "partial" with a suppressed Load-more button.
            status: offersContinuation(page) && !pagingStopped && !boundHit && page.status !== "stale" ? ("partial" as const) : page.status,
            lifecycle: page.lifecycle ? { ...page.lifecycle, events } : undefined,
          }
        : { status: "unavailable" as const, message: "The audit lifecycle read did not complete." };

  return (
    <>
      <form className="kn-audit-query" onSubmit={submit}>
        <label>
          Query by correlation ID
          <input value={input} onChange={(change) => setInput(change.target.value)} placeholder="Exact correlation ID" />
        </label>
        <button type="submit" disabled={loading}>{loading ? "Reading…" : "Read lifecycle"}</button>
      </form>
      {submitted === null ? (
        <section className="kn-console-screen" data-audit-screen="live-list">
          <h1>Audit trail</h1>
          <p role="note">Enter an exact correlation ID to reconstruct its remediation lifecycle from audit traces (BR-AUDIT-005).</p>
        </section>
      ) : (
        <>
          {/* #419 D1 documented equivalent: trailIncomplete reads raw hasMore
              deliberately — the rejected shape must still mark the trail
              incomplete (the server's own claim). */}
          <AuditTrailScreen
            route={{ ...route, query: { ...route.query, correlation: submitted } }}
            read={read}
            auditAccess
            trailIncomplete={pagingStopped || boundHit || page?.hasMore === true}
          />
          {/* #397: the paging note renders outside the hasMore conditional so
              the short-page/bound honesty survives Load-more retirement. */}
          {pagingNote && (
            // Grounded round-8: role="status" (polite) — the note names an
            // informational stop condition, not an actionable failure; the
            // assertive "alert" live region carries the actionable errors
            // (the retryable continuation failure AND the #419 authoritative
            // drift stop, WCAG 4.1.3 / AU-2 presentation).
            <p role="status" className="kn-audit-paging-note">{pagingNote}</p>
          )}
          {/* #419 D1 documented equivalents: the raw nextCursor reads in the
              button below are gate-guarded — reachable only through the
              offersContinuation render gate of this conditional. */}
          {page && offersContinuation(page) && page.lifecycle && !pagingStopped && !boundHit && (
            <button type="button" className="kn-audit-load-more" onClick={() => void load(submitted, page.nextCursor)} disabled={loading || loadingMore || !page.nextCursor}>
              {loadingMore ? "Loading…" : "Load more events"}
            </button>
          )}
          {moreError && (
            // #419 D2: hoisted out of the Load-more gate so the authoritative
            // drift stop stays visible with the affordance retired; the
            // assertive role is deliberate (actionable restart guidance —
            // the round-8 WCAG 4.1.3 extension). The retry tail renders only
            // while the affordance is live (transient class).
            <p role="alert" className="kn-audit-more-error">{moreError}{pagingStopped ? "" : " Loaded events are kept; retry the continuation."}</p>
          )}
        </>
      )}
    </>
  );
}

/** Typed event detail: resolves the exact event within the correlation's lifecycle. */
export function AuditEventLiveScreen({ route, adapter }: { route: ConsoleRoute; adapter?: AuditLifecycleAdapter }) {
  // Loading is the initial state whenever a correlation is deep-linked, so
  // the first render is honest without a synchronous setState in the effect.
  const [read, setRead] = useState<AuditEventRead | undefined>(() =>
    adapter && route.query.correlation ? { status: "loading" } : undefined,
  );
  useEffect(() => {
    if (!adapter || !route.query.correlation) return;
    let active = true;
    // A changed event reference or correlation must never transiently render
    // the previous event's record under the new URL: reset to loading first.
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setRead({ status: "loading" });
    const eventId = route.params.eventId;
    const correlationId = route.query.correlation;
    // Follow next_cursor until the event resolves or the lifecycle is
    // exhausted: an event the list loaded from any page must open. Failure
    // states propagate as-is (denied is denied, unavailable is unavailable);
    // paging drift stops the search rather than reporting a false missing;
    // a supplied case filter that does not match fails closed.
    (async () => {
      let cursor: string | undefined;
      let total: number | undefined;
      // Bounded by the contract: 20,000-event scan bound / 200 per page.
      for (let pageIndex = 0; pageIndex < AUDIT_PAGING_BOUND; pageIndex += 1) {
        const page = await adapter.read(correlationId, { limit: AUDIT_PAGE_SIZE, cursor });
        if (!active) return;
        if (!page.lifecycle) {
          // forbidden / unavailable / missing: propagate the honest state.
          setRead(page);
          return;
        }
        if (route.query.case !== undefined && route.query.case !== "" && route.query.case !== page.lifecycle.caseId) {
          setRead({ status: "missing", message: "The resolved lifecycle does not match the supplied case filter." });
          return;
        }
        const event = page.lifecycle.events.find((item) => item.id === eventId);
        if (event) {
          // Grounded round-5: partial only when a usable continuation was
          // offered — same predicate as the trail path, no site drift.
          setRead({ ...page, status: offersContinuation(page) && page.status !== "stale" ? "partial" : page.status, event });
          return;
        }
        // Drift BEFORE every terminal/short-page stop (#397 ordering pin,
        // UT-CONSOLE-397-032b): a shrunken set must surface the drift error,
        // never a false missing. The event-found return above is exempt —
        // an id match on a drifted page is authoritative.
        if (total !== undefined && page.total !== undefined && page.total !== total) {
          setRead({ status: "unavailable", message: "The record count changed while paging; restart the read to resolve the event." });
          return;
        }
        // Grounded round-10 (high): the no-cursor rejected shape fails
        // closed FIRST — it must hold for SHORT pages too (a short page
        // with hasMore:true and no usable cursor previously fell into the
        // short-page branch's definitive "missing"). Absence cannot be
        // proven whenever the server claimed more records, regardless of
        // page length.
        if (page.hasMore === true && !offersContinuation(page)) {
          setRead({ status: "unavailable", message: "The server indicated more records without a usable continuation cursor; the event may exist beyond the loaded records." });
          return;
        }
        // Short-page stop rule (R4-2): a short page is terminal even when the
        // server offers a continuation — the stop decision never trusts
        // hasMore/nextCursor as the sole signal.
        if (page.lifecycle.events.length < AUDIT_PAGE_SIZE) {
          // Store finding 7 + grounded round-5: a short page WITH an
          // offered continuation means the scan stopped defensively — the
          // read cannot prove the event is absent, so it fails closed to
          // UNAVAILABLE with the honest hedge (the same fail-closed as the
          // paging bound below), never the definitive "missing" label.
          const defensiveStop = offersContinuation(page);
          setRead({ status: defensiveStop ? "unavailable" : "missing", message: defensiveStop
            ? "Paging stopped on a short page; the event may exist beyond the loaded records."
            : "The event is not among the records for this correlation ID." });
          return;
        }
        if (!offersContinuation(page)) {
          setRead({ status: "missing", message: "The event is not among the records for this correlation ID." });
          return;
        }
        // #419 D1 documented equivalent: the raw nextCursor read below is
        // gate-guarded — assigned only after this offersContinuation check.
        total = page.total;
        cursor = page.nextCursor;
      }
      setRead({ status: "unavailable", message: "The event could not be resolved within the paging bound." });
    })().catch(() => {
      if (active) setRead({ status: "unavailable", message: "The audit lifecycle read did not complete." });
    });
    return () => { active = false; };
  }, [adapter, route.query.correlation, route.query.case, route.params.eventId]);

  if (!adapter) return <AuditEventScreen route={route} />;
  const correlation = route.query.correlation;
  if (!correlation) {
    return (
      <AuditEventScreen
        route={route}
        read={{ status: "missing", message: "No correlation ID is supplied for this event reference; open the event from its reconstructed lifecycle." }}
        auditAccess
      />
    );
  }
  return <AuditEventScreen route={route} read={read ?? { status: "loading" }} auditAccess />;
}
