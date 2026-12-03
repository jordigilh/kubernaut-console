// Production Managed Resources screens for kubernaut-console #172
// (kubernaut#2584 managed-resource inventory read contract).
//
// Read-only list/detail presentation of the authorized managed-resource
// inventory: exact identity metadata and server-derived effective scope with
// provenance, never every Kubernetes object. The read fails closed on every
// non-ready state; there is no fixture fallback, no browser-side scope
// computation, and no join across reads.
//
// Topology/cluster gate (design-and-navigation.md): local topology reads
// `cluster_id=local` directly; fleet topology requires an explicit `?cluster=`
// filter (a fleet list without one renders the honest missing state and
// issues no request — never a synthesized default that would widen scope);
// unknown topology never silently becomes local. A direct-linked detail
// without `?cluster=` has nothing valid to send and fails closed the same
// way. The server remains the authorization boundary (AC-6): a denied or
// absent record is indistinguishable on purpose.

import { useEffect, useState } from "react";
import { ReadStatePanel } from "./foundation";
import { formatConsoleRoute, type ConsoleRoute } from "./routes";
import type { NavigationId, Topology } from "./registry";
import type { ManagedResourceRecord, ResourcesReadOutcome, ResourcesRequest } from "./resources-read";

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

function resourceHref(resource: ManagedResourceRecord, cluster: string): string {
  return formatConsoleRoute("resources.detail", { resourceId: resource.id }, { cluster });
}

function listHref(cluster: string | undefined): string {
  return cluster === undefined ? formatConsoleRoute("resources.list") : formatConsoleRoute("resources.list", {}, { cluster });
}

function plainClick(event: React.MouseEvent<HTMLAnchorElement>): boolean {
  return !event.metaKey && !event.ctrlKey && !event.shiftKey && !event.altKey && event.button === 0;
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
    <p>Cluster: {resource.clusterId}</p>
    <p>Effective scope: {scope.included ? "Managed" : "Not managed"}</p>
    <p>Scope source: {scope.source}</p>
    <p>Resource label: {scope.resourceLabel}</p>
    <p>Namespace label: {scope.clusterScoped ? "Not applicable — cluster-scoped" : scope.namespaceLabel}</p>
    <p>Namespace inheritance: {scope.clusterScoped ? "Not applicable — cluster-scoped" : scope.namespaceLabel === "true" ? "Applies when no valid resource override supplies the outcome" : "No namespace inheritance"}</p>
  </>;
}

/**
 * Resolves the cluster_id a read may send, or the honest reason it may not.
 * `local` only when the authoritative topology is local; `unknown` and
 * fleet-without-filter never issue a request.
 */
function clusterForRead(topology: Topology, filter: string | undefined): { clusterId?: string; reason?: string } {
  if (topology === "local") return { clusterId: "local" };
  if (topology === "unknown") return { reason: "Topology unknown; the managed-resource read is not available." };
  if (filter === undefined || filter.trim() === "") return { reason: "A cluster filter is required for the managed-resource read." };
  return { clusterId: filter };
}

export function ResourcesPage({ route, topology, access, navigate, readResources }: ResourcesPageProps) {
  const detail = route.screenId === "resources.detail";
  const resourceId = detail ? route.params.resourceId : undefined;
  const filter = route.query.cluster;
  const request = clusterForRead(topology, filter);
  const readRequest: ResourcesRequest | null = request.clusterId === undefined
    ? null
    : detail
      ? { kind: "detail", clusterId: request.clusterId, resourceId: resourceId ?? "" }
      : { kind: "list", clusterId: request.clusterId };
  const requestKey = readRequest === null ? "" : JSON.stringify(readRequest);

  const [live, setLive] = useState<{ key: string; outcome: ResourcesReadOutcome } | null>(null);
  // Explicit retry for the unavailable state: a nonce refetch, never an
  // automatic replay (a failed read stays failed until the user retries or
  // navigates).
  const [retryNonce, setRetryNonce] = useState(0);
  // Cursor paging: the server-issued next_cursor is the only forward
  // mechanism; "Load more" is user-initiated and appends the next page.
  const [appended, setAppended] = useState<ManagedResourceRecord[] | null>(null);
  // The follow-up cursor is distinct from an exhausted one: a failed next
  // page clears it so the control does not silently retry.
  const [appendCursor, setAppendCursor] = useState<string | undefined>(undefined);
  const [appending, setAppending] = useState(false);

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
      return;
    }
    let cancelled = false;
    setLive({ key: requestKey, outcome: { status: "loading" } });
    setAppended(null);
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
  const resources = listData !== undefined
    ? appended === null ? listData.resources : [...listData.resources, ...appended]
    : undefined;
  const nextCursor = appended === null
    ? outcome?.nextCursor
    : appendCursor;

  const loadMore = async () => {
    if (!readResources || readRequest === null || readRequest.kind !== "list" || nextCursor === undefined || appending) return;
    setAppending(true);
    try {
      const outcome = await readResources({ kind: "list", clusterId: readRequest.clusterId, cursor: nextCursor });
      if (outcome.status === "ready" || outcome.status === "partial" || outcome.status === "stale") {
        const data = outcome.data?.kind === "list" ? outcome.data : undefined;
        if (data !== undefined) {
          setAppended((previous) => [...(previous ?? []), ...data.resources]);
          setAppendCursor(outcome.nextCursor);
          return;
        }
      }
      // A failed follow-up page keeps the already-loaded pages; the cursor is
      // cleared so the control does not silently retry. Marking paging as
      // started (appended non-null) keeps the first page's cursor from
      // re-arming the control.
      setAppended((previous) => previous ?? []);
      setAppendCursor(undefined);
    } finally {
      setAppending(false);
    }
  };

  if (!access.includes("resources")) {
    return <ReadStatePanel label="Managed resources read" state={{ status: "forbidden", message: "The managed-resources area is not available." }} />;
  }

  return <div className="kn-console-resources" data-read-state={current.status}>
    <header><h1>{detail ? "Resource detail" : "Managed resources"}</h1><p>Authorized managed-resource identity and effective scope, including recorded exclusions; not every Kubernetes object.</p></header>
    {!detail && filter !== undefined && request.clusterId === filter && <p>Cluster filter: {filter}</p>}
    {detail && <p><a href={listHref(filter)} onClick={(event) => { if (plainClick(event)) { event.preventDefault(); navigate(listHref(filter)); } }}>Back to managed resources{filter !== undefined && request.clusterId === filter ? ` (${filter})` : ""}</a></p>}
    <ReadStatePanel
      label="Managed-resource read"
      state={{
        status: current.status,
        provenance: listData !== undefined ? { source: "managed-resource inventory read", observedAt: listData.observedAt } : undefined,
        message: current.message,
      }}
      onRetry={current.status === "unavailable" ? () => setRetryNonce((nonce) => nonce + 1) : undefined}
    >
      {listData !== undefined && <p>Freshness: {listData.freshness.state} (as of {listData.freshness.asOf}) · Completeness: {listData.completeness}</p>}
      {listData !== undefined && <ul className="kn-console-resources-list">
        {(resources ?? []).map((item) => <li key={item.id}>
          <h2>{item.name}</h2>
          <ScopeFields resource={item} />
          <a href={resourceHref(item, request.clusterId ?? "")} onClick={(event) => { if (plainClick(event)) { event.preventDefault(); navigate(resourceHref(item, request.clusterId ?? "")); } }}>Open resource {item.name}</a>
        </li>)}
      </ul>}
      {record !== undefined && <section><h2>Resource identity and scope</h2><ScopeFields resource={record} /></section>}
      {nextCursor !== undefined && nextCursor !== "" && <button type="button" onClick={() => { void loadMore(); }} disabled={appending}>{appending ? "Loading…" : "Load more"}</button>}
    </ReadStatePanel>
  </div>;
}
