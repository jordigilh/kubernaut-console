// Production scope-policy screen for kubernaut-console #173
// (kubernaut#2584 policy-scope read contract, GET /api/v1/console/policies/scope).
//
// Server-effective inclusion/exclusion precedence and provenance per managed
// resource, with current policy metadata kept separate from bounded
// historical evaluations (the screen contract: "Historical evaluation is not
// deployed policy"). A boolean alone is not provenance: the label validity
// (true/false/absent/invalid), scope source and cluster-scoped flag are all
// shown from the wire, and unknowns stay unknown. No raw Rego or ConfigMap
// contents exist in the projection and none are synthesized.
//
// Topology gate mirrors the Managed Resources page: local topology addresses
// the hub with **no** cluster_id (#263 / DD-AF-022 v2 — the hub has no name,
// so the parameter is omitted entirely, never `cluster_id=local`); an
// explicit `?cluster=` in local mode is rejected honestly, never silently
// dropped; fleet mode requires an explicit `?cluster=`, honest fail-closed
// otherwise. Inventory links navigate through the console route (one
// transport, normal Back semantics), never the raw uri-reference.

import { useEffect, useRef, useState } from "react";
import { ReadStatePanel, type ReadStatus } from "./foundation";
import { formatConsoleRoute, validRouteParameter, type ConsoleRoute } from "./routes";
import type { NavigationId, Topology } from "./registry";
import type { ManagedResourceRecord } from "./resources-read";
import type { PolicyScopeReadOutcome, PolicyScopeRequest, PolicyScopeItemRecord } from "./policy-scope-read";

export interface PolicyScopePageProps {
  route: ConsoleRoute;
  topology: Topology;
  /** Presentation visibility only; the host's NavigationId grants. */
  access: readonly NavigationId[];
  /** Host SPA navigation (useConsoleRoute.navigate). */
  navigate: (path: string) => void;
  /**
   * Live policy-scope read (kubernaut#2584 contract). Must be referentially
   * stable across renders: a changed identity refetches with a loading state.
   */
  readPolicyScope?: (request: PolicyScopeRequest) => Promise<PolicyScopeReadOutcome>;
}

function plainClick(event: React.MouseEvent<HTMLAnchorElement>): boolean {
  return !event.metaKey && !event.ctrlKey && !event.shiftKey && !event.altKey && event.button === 0;
}

function clusterForRead(topology: Topology, filter: string | undefined): { clusterId?: string; reason?: string } {
  // Only a truly empty filter is absent (absent/empty = hub selection).
  // A whitespace-only filter is present-but-blank: never silently rerouted
  // to the hub — rejected in local mode, fails closed in fleet.
  if (filter === "") filter = undefined;
  if (topology === "local") {
    // An explicit filter in local mode is out of scope and is rejected
    // honestly (no request), never silently dropped to the hub.
    if (filter !== undefined) return { reason: "A cluster filter cannot be applied in local mode." };
    return {};
  }
  if (topology === "unknown") return { reason: "Topology unknown; the policy-scope read is not available." };
  if (filter === undefined) return { reason: "A cluster filter is required for the policy-scope read." };
  return { clusterId: filter };
}

function inheritanceLine(scope: ManagedResourceRecord["scope"]): string {
  // Unknowns stay unknown: an invalid namespace label never coerces to a
  // definite inheritance claim.
  if (scope.clusterScoped) return "Not applicable — cluster-scoped";
  if (scope.namespaceLabel === "true") return "Applies when no valid resource override supplies the outcome";
  if (scope.namespaceLabel === "invalid") return "Unknown — namespace label invalid";
  return "No namespace inheritance";
}

function PolicyFields({ item }: { item: PolicyScopeItemRecord }) {
  const resource = item.resource;
  const scope = resource.scope;
  return <>
    <p>Resource: {resource.kind} {resource.name}{resource.namespace !== undefined ? ` (${resource.namespace})` : " — cluster-scoped"}</p>
    <p>Resource ID: {resource.id}</p>
    <p>Effective scope: {scope.included ? "Managed" : "Not managed"}</p>
    <p>Scope source: {scope.source}</p>
    <p>Resource label: {scope.resourceLabel}</p>
    <p>Namespace label: {scope.clusterScoped ? "Not applicable — cluster-scoped" : scope.namespaceLabel}</p>
    <p>Namespace inheritance: {inheritanceLine(scope)}</p>
  </>;
}

function CurrentPolicyFields({ item }: { item: PolicyScopeItemRecord }) {
  // The wire contract allows an empty currentPolicies array; it renders as
  // an explicit unknown, never as fabricated metadata.
  if (item.currentPolicies.length === 0) {
    return <p>No current policy metadata supplied.</p>;
  }
  return <ul>{item.currentPolicies.map((policy) => <li key={`${policy.type}:${policy.configMapName}:${policy.configMapKey}`}>
    <p>Policy type: {policy.type}</p>
    <p>Configuration reference: {policy.configMapName} / {policy.configMapKey}</p>
    <p>Current revision: {policy.revision}</p>
    <p>Current threshold: {policy.threshold === undefined ? "Unknown" : `${policy.threshold.value} (source: ${policy.threshold.source})`}</p>
  </li>)}</ul>;
}

export function PolicyScopePage({ route, topology, access, navigate, readPolicyScope }: PolicyScopePageProps) {
  const filter = route.query.cluster;
  const request = clusterForRead(topology, filter);
  const readRequest: PolicyScopeRequest | null = request.reason !== undefined
    ? null
    : { ...(request.clusterId !== undefined ? { clusterId: request.clusterId } : {}) };
  const requestKey = readRequest === null ? "" : JSON.stringify(readRequest);

  const [live, setLive] = useState<{ key: string; outcome: PolicyScopeReadOutcome } | null>(null);
  const [retryNonce, setRetryNonce] = useState(0);
  // Cursor paging: the server-issued nextCursor is the only forward
  // mechanism; "Load more" is user-initiated and appends the next page. A
  // failed follow-up keeps loaded items, keeps the last known cursor for an
  // explicit retry, and states the failure honestly.
  const [appended, setAppended] = useState<{ items: readonly PolicyScopeItemRecord[]; status: ReadStatus; freshness: { state: string; asOf: string }; completeness: string }[] | null>(null);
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
  }, [requestKey, retryNonce, readPolicyScope]);

  // An outcome is only usable for the request that produced it: during the
  // render between a route change and its effect, the previous request's
  // outcome renders as loading — never as plausible data for the new route.
  const outcome: PolicyScopeReadOutcome | null = live !== null && live.key === requestKey && requestKey !== "" ? live.outcome : null;
  const current: PolicyScopeReadOutcome = outcome !== null
    ? outcome
    : readRequest === null
      ? { status: "missing", message: request.reason }
      : { status: "loading" };

  useEffect(() => {
    if (!readPolicyScope || readRequest === null) {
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
    readPolicyScope(readRequest).then((outcome) => {
      if (!cancelled) setLive({ key: requestKey, outcome });
    }).catch(() => {
      if (!cancelled) setLive({ key: requestKey, outcome: { status: "unavailable", message: "Policy-scope read failed." } });
    });
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- readRequest is derived from route/topology/retryNonce
  }, [readPolicyScope, requestKey, retryNonce]);

  const data = outcome?.data;
  // Combined list state across the first page and every appended page: any
  // displayed page that is partial or stale shows the corresponding honest
  // state; freshness/completeness combine worst-of across pages.
  const combined = data !== undefined
    ? (() => {
      const pages: readonly { status: ReadStatus; freshness: { state: string; asOf: string }; completeness: string }[] =
        [{ status: outcome!.status, freshness: data.freshness, completeness: data.completeness }, ...(appended ?? [])];
      const anyPartial = pages.some((page) => page.status === "partial" || page.completeness === "partial");
      const anyStale = pages.some((page) => page.status === "stale" || page.freshness.state === "stale");
      const status: ReadStatus = anyPartial ? "partial" : anyStale ? "stale" : outcome!.status === "empty" ? "empty" : "ready";
      return {
        status,
        freshness: { state: anyStale ? "stale" : data.freshness.state, asOf: data.freshness.asOf },
        completeness: anyPartial ? "partial" : data.completeness,
      };
    })()
    : undefined;
  const items = data !== undefined ? appended === null ? data.items : [...data.items, ...appended.flatMap((page) => page.items)] : undefined;
  const nextCursor = appended === null ? (outcome?.nextCursor) : appendCursor;

  const loadMore = async () => {
    if (!readPolicyScope || readRequest === null || nextCursor === undefined || appending) return;
    const startEpoch = fetchEpochRef.current;
    setAppending(true);
    setAppendFailed(false);
    const failClosed = () => {
      // A failed follow-up page keeps loaded items and the attempted cursor
      // for an explicit retry, and states the failure honestly.
      setAppended((previous) => previous ?? []);
      setAppendCursor(nextCursor);
      setAppendFailed(true);
    };
    try {
      const outcome = await readPolicyScope({ ...(readRequest.clusterId !== undefined ? { clusterId: readRequest.clusterId } : {}), cursor: nextCursor });
      if (fetchEpochRef.current !== startEpoch) return; // route changed under the append
      const data = outcome.data;
      // A successful page — including an honestly-empty one — appends with
      // its own read metadata and takes the page's own cursor.
      if ((outcome.status === "ready" || outcome.status === "partial" || outcome.status === "stale" || outcome.status === "empty") && data !== undefined) {
        setAppended((previous) => [...(previous ?? []), { items: data.items, status: outcome.status, freshness: data.freshness, completeness: data.completeness }]);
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

  if (!access.includes("policies")) {
    return (
      // #354 follow-up (owner ruling 2026-12-21): the forbidden branch joins
      // the screen wrapper (the #175 dark-canvas rationale — see
      // administration-page.tsx).
      <section className="kn-console-screen">
        <ReadStatePanel label="Policy-scope read" state={{ status: "forbidden", message: "The policies area is not available." }} />
      </section>
    );
  }

  const hubPath = formatConsoleRoute("governance.policies");
  const inventoryHref = (item: PolicyScopeItemRecord) => formatConsoleRoute("resources.detail", { resourceId: item.resource.id }, request.clusterId === undefined ? {} : { cluster: request.clusterId });

  return <div className="kn-console-screen kn-console-policy-scope" data-read-state={combined?.status ?? current.status}>
    <header><h1>Scope policy</h1><p>Server-effective inclusion/exclusion precedence and provenance, supplied by the policy-scope read — not computed here.</p></header>
    <p><a href={hubPath} onClick={(event) => { if (plainClick(event)) { event.preventDefault(); navigate(hubPath); } }}>Back to policies</a></p>
    {filter !== undefined && filter.trim() !== "" && request.clusterId === filter && <p>Cluster filter: {filter}</p>}
    <ReadStatePanel
      label="Policy-scope read"
      state={{
        status: combined?.status ?? current.status,
        provenance: data !== undefined ? { source: "policy-scope read", observedAt: data.observedAt } : undefined,
        message: current.message,
      }}
      onRetry={current.status === "unavailable" ? () => setRetryNonce((nonce) => nonce + 1) : undefined}
    >
      {combined !== undefined && <p>Freshness: {combined.freshness.state} (as of {combined.freshness.asOf}) · Completeness: {combined.completeness}</p>}
      {data !== undefined && <ul className="kn-console-policy-scope-list">
        {(items ?? []).map((item) => <li key={item.id}>
          <section><h2>Effective scope</h2><PolicyFields item={item} /></section>
          <section><h2>Current effective policy</h2><CurrentPolicyFields item={item} /></section>
          <section><h2>Recorded historical evaluations</h2>
            {item.historicalEvaluations === undefined || item.historicalEvaluations.length === 0
              ? <p>No recorded historical evaluations supplied.</p>
              : <ul>{item.historicalEvaluations.map((evaluation, index) => <li key={`${evaluation.source}:${evaluation.observedAt}:${index}`}>
                <p>Source: {evaluation.source}</p>
                <p>Observed: {evaluation.observedAt}</p>
                <p>Policy hash: {evaluation.policyHash ?? "Unknown"}</p>
                <p>Decision: {evaluation.decision ?? "Unknown"}</p>
                <p>Matched rules: {evaluation.matchedRules.length === 0 ? "None recorded" : evaluation.matchedRules.join(", ")}</p>
              </li>)}</ul>}
            <p>Historical evaluation is recorded evidence, not the deployed policy.</p>
          </section>
          {/* The #337 gate: an item whose resource id cannot compose a route
           * segment keeps its fields but renders no affordance. The adapter
           * already fails such rows closed whole-read (wireResource is
           * re-validated per item); this guards the host-composed
           * readPolicyScope prop seam the adapter cannot see (audit-screen's
           * #334 precedent). The item's own id is a React key, never a route
           * parameter, so it needs no gate. */}
          {validRouteParameter(item.resource.id) ? (
            <a href={inventoryHref(item)} onClick={(event) => { if (plainClick(event)) { event.preventDefault(); navigate(inventoryHref(item)); } }}>Open inventory record {item.resource.name}</a>
          ) : null}
          <p>Authorized inventory link: {item.inventoryLink}</p>
        </li>)}
      </ul>}
      {nextCursor !== undefined && nextCursor !== "" && <button type="button" onClick={() => { void loadMore(); }} disabled={appending}>{appending ? "Loading…" : appendFailed ? "Retry loading more" : "Load more"}</button>}
      {appendFailed && <p role="status" className="kn-console-policy-scope-append-failed">The next page could not be loaded.</p>}
    </ReadStatePanel>
  </div>;
}
