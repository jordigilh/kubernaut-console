// Production Managed Resources screens for kubernaut-console #172
// (kubernaut#2584 managed-resource inventory read contract).
//
// Read-only list/detail presentation of the authorized managed-resource
// inventory: exact identity metadata and server-derived effective scope with
// provenance, never every Kubernetes object. The read fails closed on every
// non-ready state; there is no fixture fallback, no browser-side scope
// computation, and no join across reads.
//
// Topology/cluster gate (design-and-navigation.md, DD-AF-022 v2 / #263):
// local topology reads the hub with **no** cluster_id — the hub has no name,
// so the parameter is omitted entirely, never sent as `cluster_id=local`;
// fleet topology requires an explicit `?cluster=` filter (a fleet list
// without one renders the honest missing state and issues no request — never
// a synthesized default that would widen scope); unknown topology never
// silently becomes local. A fleet/unknown direct-linked detail
// without `?cluster=` has nothing valid to send and fails closed the same
// way; a local detail link without one addresses the hub. An explicit
// `?cluster=` filter in local mode is out of scope: rejected honestly, never
// silently dropped to the hub. The server remains the
// authorization boundary (AC-6): a denied or absent record is
// indistinguishable on purpose.

import { useEffect, useRef, useState } from "react";
import { ReadStatePanel, type ReadStatus } from "./foundation";
import { formatConsoleRoute, validRouteParameter, type ConsoleRoute } from "./routes";
import type { NavigationId, Topology } from "./registry";
import type { ManagedResourceRecord, ManagedScopeRecord, ResourcesReadOutcome, ResourcesRequest } from "./resources-read";

export interface ResourcesPageProps {
  route: ConsoleRoute;
  topology: Topology;
  /** Presentation visibility only; the host's NavigationId grants. */
  access: readonly NavigationId[];
  /** Host SPA navigation (useConsoleRoute.navigate). */
  navigate: (path: string) => void;
  /**
   * Live managed-resource read (kubernaut#2584 contract). Must be
   * referentially stable across renders: a changed identity refetches with a
   * loading state.
   */
  readResources?: (request: ResourcesRequest) => Promise<ResourcesReadOutcome>;
}

function resourceHref(resource: ManagedResourceRecord, cluster: string | undefined): string {
  return formatConsoleRoute("resources.detail", { resourceId: resource.id }, cluster === undefined ? {} : { cluster });
}

function listHref(cluster: string | undefined): string {
  return cluster === undefined ? formatConsoleRoute("resources.list") : formatConsoleRoute("resources.list", {}, { cluster });
}

function plainClick(event: React.MouseEvent<HTMLAnchorElement>): boolean {
  return !event.metaKey && !event.ctrlKey && !event.shiftKey && !event.altKey && event.button === 0;
}

function inheritanceLine(scope: ManagedScopeRecord): string {
  // Unknowns stay unknown: an invalid namespace label never coerces to a
  // definite inheritance claim.
  if (scope.clusterScoped) return "Not applicable — cluster-scoped";
  if (scope.namespaceLabel === "true") return "Applies when no valid resource override supplies the outcome";
  if (scope.namespaceLabel === "invalid") return "Unknown — namespace label invalid";
  return "No namespace inheritance";
}

function ScopeFields({ resource }: { resource: ManagedResourceRecord }) {
  const scope = resource.scope;
  return <>
    <p>Resource ID: {resource.id}</p>
    <p>Kind: {resource.kind}</p>
    <p>API group: {resource.group}</p>
    <p>API version: {resource.version}</p>
    <p>Name: {resource.name}</p>
    <p>Namespace: {resource.namespace ?? "Not applicable — cluster-scoped"}</p>
    <p>Cluster: {resource.clusterId ?? "Not applicable — hub cluster"}</p>
    <p>Effective scope: {scope.included ? "Managed" : "Not managed"}</p>
    <p>Scope source: {scope.source}</p>
    <p>Resource label: {scope.resourceLabel}</p>
    <p>Namespace label: {scope.clusterScoped ? "Not applicable — cluster-scoped" : scope.namespaceLabel}</p>
    <p>Namespace inheritance: {inheritanceLine(scope)}</p>
  </>;
}

/**
 * Resolves the cluster_id a read may send, or the honest reason it may not.
 * Local topology addresses the hub with **no** cluster_id (#263 /
 * DD-AF-022 v2 — the hub has no name, so nothing is sent, never `local`);
 * an explicit `?cluster=` filter in local mode is out of scope and is
 * rejected honestly (no request), never silently dropped to the hub — a
 * named selection never silently becomes the hub, in either direction.
 * `unknown` and fleet-without-filter never issue a request. Detail reads
 * send the explicit `?cluster=` context when present (ordinary fleet
 * routing); a fleet/unknown detail without one has nothing valid to send
 * and fails closed.
 */
function clusterForRead(topology: Topology, filter: string | undefined, detail: boolean): { clusterId?: string; reason?: string } {
  // Only a truly empty filter is absent (absent/empty = hub selection).
  // A whitespace-only filter is present-but-blank: never silently rerouted
  // to the hub (the N04 twin of "absent never silently becomes a named
  // cluster") — it is rejected in local mode and fails closed in fleet.
  if (filter === "") filter = undefined;
  if (topology === "local") {
    if (filter !== undefined) return { reason: "A cluster filter cannot be applied in local mode." };
    return {};
  }
  if (detail) {
    if (filter === undefined) return { reason: "A cluster context is required for the managed-resource read." };
    return { clusterId: filter };
  }
  if (topology === "unknown") return { reason: "Topology unknown; the managed-resource read is not available." };
  if (filter === undefined) return { reason: "A cluster filter is required for the managed-resource read." };
  return { clusterId: filter };
}

/** One appended cursor page with its own read metadata (honest per-page state). */
interface AppendedPage {
  resources: readonly ManagedResourceRecord[];
  status: ReadStatus;
  freshness: { state: string; asOf: string };
  completeness: string;
}

export function ResourcesPage({ route, topology, access, navigate, readResources }: ResourcesPageProps) {
  const detail = route.screenId === "resources.detail";
  const resourceId = detail ? route.params.resourceId : undefined;
  const filter = route.query.cluster;
  const request = clusterForRead(topology, filter, detail);
  const readRequest: ResourcesRequest | null = request.reason !== undefined
    ? null
    : detail
      ? { kind: "detail", ...(request.clusterId !== undefined ? { clusterId: request.clusterId } : {}), resourceId: resourceId ?? "" }
      : { kind: "list", ...(request.clusterId !== undefined ? { clusterId: request.clusterId } : {}) };
  const requestKey = readRequest === null ? "" : JSON.stringify(readRequest);

  const [live, setLive] = useState<{ key: string; outcome: ResourcesReadOutcome } | null>(null);
  // Explicit retry for the unavailable state: a nonce refetch, never an
  // automatic replay (a failed read stays failed until the user retries or
  // navigates).
  const [retryNonce, setRetryNonce] = useState(0);
  // Cursor paging: the server-issued next_cursor is the only forward
  // mechanism; "Load more" is user-initiated and appends the next page. A
  // failed follow-up keeps loaded pages, keeps the last known cursor for an
  // explicit retry, and states the failure honestly.
  const [appended, setAppended] = useState<AppendedPage[] | null>(null);
  // The follow-up cursor is distinct from an exhausted one: a failed next
  // page keeps it so the user can retry, never silently.
  const [appendCursor, setAppendCursor] = useState<string | undefined>(undefined);
  const [appendFailed, setAppendFailed] = useState(false);
  const [appending, setAppending] = useState(false);
  // Route-change guard for the async append: a late resolution must not
  // bleed one cluster context's page into another route's list. A fetch
  // epoch (incremented on every fetch effect run) is stronger than key
  // equality: it also covers navigating away and back to the identical key
  // while an append is still in flight. The ref is updated in an effect
  // (never during render); loadMore runs on user click, always after the
  // effect has recorded the current epoch.
  const fetchEpochRef = useRef(0);
  useEffect(() => {
    fetchEpochRef.current += 1;
    // A new generation also invalidates any in-flight append's busy state.
  }, [requestKey, retryNonce, readResources]);

  // An outcome is only usable for the request that produced it: during the
  // render between a route change and its effect, the previous request's
  // outcome renders as loading — never as plausible data for the new route.
  const outcome: ResourcesReadOutcome | null = live !== null && live.key === requestKey && requestKey !== "" ? live.outcome : null;
  const current: ResourcesReadOutcome = outcome !== null
    ? outcome
    : readRequest === null
      ? { status: "missing", message: request.reason }
      : { status: "loading" };

  useEffect(() => {
    if (!readResources || readRequest === null) {
      setLive(null);
      setAppended(null);
      setAppendCursor(undefined);
      setAppendFailed(false);
      setAppending(false);
      return;
    }
    let cancelled = false;
    setLive({ key: requestKey, outcome: { status: "loading" } });
    setAppended(null);
    setAppendCursor(undefined);
    setAppendFailed(false);
    setAppending(false);
    readResources(readRequest).then((outcome) => {
      if (!cancelled) setLive({ key: requestKey, outcome });
    }).catch(() => {
      // The adapter maps every failure; a throw here is still fail-closed.
      if (!cancelled) setLive({ key: requestKey, outcome: { status: "unavailable", message: "Managed-resource read failed." } });
    });
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- readRequest is derived from route/topology/retryNonce
  }, [readResources, requestKey, retryNonce]);

  const listData = outcome?.data?.kind === "list" ? outcome.data : undefined;
  const record = outcome?.data?.kind === "detail" ? outcome.data.record : undefined;
  // Combined list state across the first page and every appended page: any
  // displayed page that is partial or stale shows the corresponding honest
  // state; freshness/completeness combine worst-of across pages.
  const combined = listData !== undefined
    ? (() => {
      const pages: readonly { status: ReadStatus; freshness: { state: string; asOf: string }; completeness: string }[] =
        [{ status: outcome!.status, freshness: listData.freshness, completeness: listData.completeness }, ...(appended ?? [])];
      const anyPartial = pages.some((page) => page.status === "partial" || page.completeness === "partial");
      const anyStale = pages.some((page) => page.status === "stale" || page.freshness.state === "stale");
      const status: ReadStatus = anyPartial ? "partial" : anyStale ? "stale" : outcome!.status === "empty" ? "empty" : "ready";
      return {
        status,
        freshness: { state: anyStale ? "stale" : listData.freshness.state, asOf: listData.freshness.asOf },
        completeness: anyPartial ? "partial" : listData.completeness,
      };
    })()
    : undefined;
  const resources = listData !== undefined
    ? appended === null ? listData.resources : [...listData.resources, ...appended.flatMap((page) => page.resources)]
    : undefined;
  const nextCursor = appended === null
    ? outcome?.nextCursor
    : appendCursor;

  const loadMore = async () => {
    if (!readResources || readRequest === null || readRequest.kind !== "list" || nextCursor === undefined || appending) return;
    const startEpoch = fetchEpochRef.current;
    setAppending(true);
    setAppendFailed(false);
    const failClosed = () => {
      // A failed follow-up page keeps the already-loaded pages and the
      // attempted cursor for an explicit retry, and states the failure
      // honestly.
      setAppended((previous) => previous ?? []);
      setAppendCursor(nextCursor);
      setAppendFailed(true);
    };
    try {
      const outcome = await readResources({ kind: "list", ...(readRequest.clusterId !== undefined ? { clusterId: readRequest.clusterId } : {}), cursor: nextCursor });
      if (fetchEpochRef.current !== startEpoch) return; // route changed under the append
      const data = outcome.data;
      // A successful page — including an honestly-empty one (records can be
      // deleted between pages) — appends with its own read metadata and
      // takes the page's own cursor.
      if ((outcome.status === "ready" || outcome.status === "partial" || outcome.status === "stale" || outcome.status === "empty") && data?.kind === "list") {
        setAppended((previous) => [...(previous ?? []), { resources: data.resources, status: outcome.status, freshness: data.freshness, completeness: data.completeness }]);
        setAppendCursor(outcome.nextCursor);
        return;
      }
      failClosed();
    } catch {
      if (fetchEpochRef.current === startEpoch) failClosed();
    } finally {
      // Only the current generation may clear the busy state: an older
      // append's finalizer must not clear a newer one's.
      if (fetchEpochRef.current === startEpoch) setAppending(false);
    }
  };

  if (!access.includes("resources")) {
    return (
      // #354 follow-up (owner ruling 2026-12-21): the forbidden branch joins
      // the screen wrapper (the #175 dark-canvas rationale — see
      // administration-page.tsx).
      <section className="kn-console-screen">
        <ReadStatePanel label="Managed resources read" state={{ status: "forbidden", message: "The managed-resources area is not available." }} />
      </section>
    );
  }

  return <div className="kn-console-screen kn-console-resources" data-read-state={combined?.status ?? current.status}>
    <header><h1>{detail ? "Resource detail" : "Managed resources"}</h1><p>Authorized managed-resource identity and effective scope, including recorded exclusions; not every Kubernetes object.</p></header>
    {!detail && filter !== undefined && filter.trim() !== "" && request.clusterId === filter && <p>Cluster filter: {filter}</p>}
    {detail && <p><a href={listHref(filter)} onClick={(event) => { if (plainClick(event)) { event.preventDefault(); navigate(listHref(filter)); } }}>Back to managed resources{filter !== undefined && request.clusterId === filter ? ` (${filter})` : ""}</a></p>}
    <ReadStatePanel
      label="Managed-resource read"
      state={{
        status: combined?.status ?? current.status,
        provenance: listData !== undefined ? { source: "managed-resource inventory read", observedAt: listData.observedAt } : undefined,
        message: current.message,
      }}
      onRetry={current.status === "unavailable" ? () => setRetryNonce((nonce) => nonce + 1) : undefined}
    >
      {combined !== undefined && <p>Freshness: {combined.freshness.state} (as of {combined.freshness.asOf}) · Completeness: {combined.completeness}</p>}
      {listData !== undefined && <ul className="kn-console-resources-list">
        {(resources ?? []).map((item) => <li key={item.id}>
          <h2>{item.name}</h2>
          <ScopeFields resource={item} />
          {/* The #337 gate: a resource whose id cannot compose a route
           * segment (dot segments and the empty string — the values
           * formatConsoleRoute throws on) keeps its fields but renders no
           * affordance. The adapter already fails such rows closed
           * whole-read; this guards the host-composed readResources prop
           * seam the adapter cannot see (audit-screen's #334 precedent). */}
          {validRouteParameter(item.id) ? (
            <a href={resourceHref(item, request.clusterId)} onClick={(event) => { if (plainClick(event)) { event.preventDefault(); navigate(resourceHref(item, request.clusterId)); } }}>Open resource {item.name}</a>
          ) : null}
        </li>)}
      </ul>}
      {record !== undefined && <section><h2>Resource identity and scope</h2><ScopeFields resource={record} /></section>}
      {appendFailed && <p role="status" className="kn-console-resources-append-failed">The next page could not be loaded.</p>}
      {nextCursor !== undefined && nextCursor !== "" && <button type="button" onClick={() => { void loadMore(); }} disabled={appending}>{appending ? "Loading…" : appendFailed ? "Retry loading more" : "Load more"}</button>}
    </ReadStatePanel>
  </div>;
}
