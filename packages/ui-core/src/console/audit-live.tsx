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

/** Scoped audit list: correlation query + bounded paging over the live read. */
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
  // Revision guard: only the latest in-flight read may apply its result.
  const revision = useRef(0);
  // Total from the last applied page — the frozen contract's drift signal.
  const totalRef = useRef<number | undefined>();

  const load = useCallback(async (correlationId: string, cursor?: string) => {
    if (!adapter) return;
    const current = ++revision.current;
    if (cursor) setLoadingMore(true);
    else {
      // A fresh load supersedes any in-flight continuation: reset its flag so
      // a superseded continuation's guarded finally cannot leave paging
      // permanently disabled ("Loading…" deadlock).
      setLoadingMore(false);
      setLoading(true);
      setMoreError(undefined);
    }
    try {
      const result = await adapter.read(correlationId, { cursor, limit: 200 });
      if (current !== revision.current) return;
      // A failed continuation keeps the already-loaded events and the prior
      // page's continuation; only the error is surfaced (honest paging).
      if (cursor && !result.lifecycle) {
        setMoreError(result.message ?? "The next page could not be read.");
        return;
      }
      // Frozen-contract drift detection: pages are not snapshots — a changed
      // total means events were appended and the offset page may skip or
      // repeat records. A drifted page is never appended; the read must be
      // restarted from the first page for an honest reconstruction.
      if (cursor && result.total !== undefined && totalRef.current !== undefined && result.total !== totalRef.current) {
        setMoreError("The record count changed while paging (events were appended); restart the read from the first page to reconstruct the lifecycle.");
        return;
      }
      totalRef.current = result.total;
      setMoreError(undefined);
      setPage(result);
      setEvents((previous) => (cursor ? [...previous, ...(result.lifecycle?.events ?? [])] : result.lifecycle?.events ?? []));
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
  // and the rendered trail must never silently disagree.
  const loadedFromUrl = useRef<string | null>(null);
  useEffect(() => {
    const correlationId = route.query.correlation;
    if (!adapter || !correlationId || loadedFromUrl.current === correlationId) return;
    loadedFromUrl.current = correlationId;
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
    setSubmitted(correlationId);
    void load(correlationId);
  };

  const read = submitted === null
    ? undefined
    : loading
      ? { status: "loading" as const }
      : page
        ? {
            ...page,
            // Staleness is the more specific honest signal: a stale page with
            // more pages stays stale rather than being coerced to partial.
            status: page.hasMore === true && page.status !== "stale" ? ("partial" as const) : page.status,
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
          <AuditTrailScreen route={{ ...route, query: { ...route.query, correlation: submitted } }} read={read} auditAccess />
          {page?.hasMore === true && page.lifecycle && (
            <>
              <button type="button" className="kn-audit-load-more" onClick={() => void load(submitted, page.nextCursor)} disabled={loading || loadingMore || !page.nextCursor}>
                {loadingMore ? "Loading…" : "Load more events"}
              </button>
              {moreError && <p role="alert" className="kn-audit-more-error">{moreError} Loaded events are kept; retry the continuation.</p>}
            </>
          )}
        </>
      )}
    </>
  );
}

/** Typed event detail: resolves the exact event within the correlation's loaded lifecycle. */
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
    adapter.read(route.query.correlation ?? "", { limit: 200 })
      .then((page) => {
        if (!active) return;
        // Exact-ID resolution within the loaded page only: an event that is
        // not among the loaded records fails closed, never another record.
        const event = page.lifecycle?.events.find((item) => item.id === route.params.eventId);
        setRead(event
          ? { ...page, status: page.hasMore === true && page.status !== "stale" ? "partial" : page.status, event }
          : { status: "missing", message: "The event is not among the loaded records for this correlation ID." });
      })
      .catch(() => {
        if (active) setRead({ status: "unavailable", message: "The audit lifecycle read did not complete." });
      });
    return () => { active = false; };
  }, [adapter, route.query.correlation, route.params.eventId]);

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
