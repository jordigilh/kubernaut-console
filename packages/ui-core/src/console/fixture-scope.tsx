import { useState } from "react";
import { FixtureShell, ReadStatePanel, type ReadStatus } from "./foundation";
import { findScopeCluster, findScopeResource, scopeFixtures, validAttention, type ScopeFixtureData, type ScopeResource, type ScopeResourceKey } from "./scope-fixtures";
import type { NavigationId, Topology } from "./registry";
import "./fixture-scope-visual.css";

export type FixtureScopeScreen = { screen: "overview" } | { screen: "resources.list"; cluster?: string } | { screen: "resources.detail"; resource: ScopeResourceKey; cluster?: string } | { screen: "clusters.list" } | { screen: "clusters.detail"; cluster: string };
/**
 * Variant "live" (#112 / kubernaut#2750): the same registry presentation is
 * driven by a live contract read instead of authored fixtures — the note,
 * read label and topology line say so, and the client-side topology gate is
 * not applied (the typed backend response is the authoritative signal).
 */
export type ScopeVariant = "fixture" | "live";
export interface FixtureScopeProps { scope?: string; topology?: Topology; initialScreen?: FixtureScopeScreen; status?: ReadStatus; access?: readonly ("overview" | "resources" | "clusters")[]; embedded?: boolean; onNavigate?: (screen: FixtureScopeScreen) => void; data?: ScopeFixtureData; variant?: ScopeVariant; message?: string; onRetry?: () => void }

function ResourceFields({ item }: { item: ScopeResource }) {
  return <><p>Resource ID: {item.id}</p><p>Kind: {item.kind}</p><p>API version: {item.apiVersion}</p><p>Name: {item.name}</p><p>Namespace: {item.namespace ?? "Not applicable — cluster-scoped"}</p><p>Cluster: {item.cluster}</p><p>Resource managed label: {item.resourceLabel || "Unknown"}</p><p>Namespace managed label: {item.namespace === null ? "Not applicable — cluster-scoped" : item.namespaceLabel || "Unknown"}</p><p>Effective scope: {item.effectiveScope}</p><p>Scope provenance: {item.reason || "Unknown"}</p></>;
}

function FixtureView({ scope, topology, initialScreen, status, access, embedded, onNavigate, data = scopeFixtures, variant = "fixture", message, onRetry }: Omit<FixtureScopeProps, "onNavigate" | "data" | "variant" | "message"> & { scope: string; topology: Topology; initialScreen: FixtureScopeScreen; status: ReadStatus; access: readonly NavigationId[]; onNavigate?: (screen: FixtureScopeScreen) => void; data?: ScopeFixtureData; variant?: ScopeVariant; message?: string }) {
  const [view, setView] = useState(initialScreen);
  // Optional navigation seam (#112): when a host routes the fixture screens
  // (production Clusters page), internal view buttons delegate to the host
  // instead of switching local state; the default preview behavior is
  // unchanged.
  const go = (target: FixtureScopeScreen) => (onNavigate ? onNavigate(target) : setView(target));
  const area: NavigationId = view.screen === "overview" ? "overview" : view.screen.startsWith("resources") ? "resources" : "clusters";
  const clusterPage = area === "clusters";
  const filter = "cluster" in view && view.screen !== "clusters.detail" ? view.cluster : undefined;
  const cluster = view.screen === "clusters.detail" ? findScopeCluster(data, scope, view.cluster) : undefined;
  const resource = view.screen === "resources.detail" ? findScopeResource(data, scope, view.resource) : undefined;
  const invalidFilter = filter !== undefined && (variant === "fixture" && topology !== "fleet" || !findScopeCluster(data, scope, filter));
  const invalidRecord = view.screen === "clusters.detail" ? !cluster : view.screen === "resources.detail" ? !resource || (filter !== undefined && resource.cluster !== filter) : false;
  const hasData = status === "ready" || status === "partial" || status === "stale";
  const resources = data.resources.filter((item) => findScopeResource(data, scope, item) === item && (filter === undefined || item.cluster === filter));
  const clusters = data.clusters.filter((item) => findScopeCluster(data, scope, item.id) === item);
  const attention = validAttention(data, scope);
  const empty = view.screen === "overview" ? !attention.length : view.screen === "resources.list" ? !resources.length : view.screen === "clusters.list" ? !clusters.length : false;
  const topologyDenied = clusterPage && variant === "fixture" && topology !== "fleet";
  const readStatus: ReadStatus = status === "forbidden" || !access.includes(area as "overview" | "resources" | "clusters") ? "forbidden" : !scope.trim() || scope !== data.sourceScope ? "missing" : topologyDenied ? "unavailable" : !hasData ? status : invalidFilter || invalidRecord ? "missing" : status === "ready" && empty ? "empty" : status;
  const titles = { overview: "Overview", "resources.list": "Managed resources", "resources.detail": "Resource detail", "clusters.list": "Clusters", "clusters.detail": "Cluster context" };
  return <FixtureShell embedded={embedded} access={access} topology={topology} current={area} hrefs={{}}><div className="kn-investigation-fixture kn-scope-visual" data-fixture={variant === "fixture" ? "true" : undefined} data-variant={variant} data-screen={view.screen}>
    <p role="note">{variant === "fixture" ? "Synthetic fixture — read-only; topology and access are not live evidence." : "Registry read — identity and classification only; operational health is not assessed."}</p><header className="kn-scope-heading"><h1>{titles[view.screen]}</h1><p>{area === "overview" ? "Recorded attention and inventory context for this fixture scope." : area === "resources" ? "Effective management scope, including inheritance and recorded exclusions." : "Registry identities and classification, without inferred operational health."}</p></header>
    <ReadStatePanel label={variant === "fixture" ? "Fixture read" : "Cluster registry read"} state={{ status: readStatus, provenance: { source: data.source, observedAt: data.observedAt }, message: topologyDenied ? topology === "local" ? "Clusters is fleet-only." : "Topology unknown; fleet registry unavailable." : message }} onRetry={onRetry}>
      <p>{variant === "fixture" ? `Fixture topology: ${topology}` : "Fleet registry read"}</p><p>Completeness: {data.completeness || "Unknown"}</p>
      {view.screen === "overview" && <><section className="kn-scope-card"><h2>Scoped recorded attention</h2><ul className="kn-scope-attention">{attention.map((item) => <li key={item.id}>{item.description}</li>)}</ul></section><section className="kn-scope-card"><h2>Explore scope</h2><p>Open the available fixture inventory and registry context.</p>{access.includes("resources") && <button type="button" onClick={() => go({ screen: "resources.list" })}>Open managed resources</button>}{topology === "fleet" && access.includes("clusters") && <button type="button" onClick={() => go({ screen: "clusters.list" })}>Open clusters</button>}{topology === "unknown" && <p>Fleet registry availability: unknown</p>}</section></>}
      {view.screen === "resources.list" && <><p>Inventory includes fixture-managed scope and recorded exclusions; it is not all Kubernetes objects.</p>{topology === "fleet" && filter !== undefined && filter.trim() !== "" && <p>Cluster filter: {filter}</p>}<ul className="kn-scope-records">{resources.map((item) => <li key={item.id}><h2>{item.name}</h2><div className="kn-scope-fields"><ResourceFields item={item} /></div><button type="button" onClick={() => go({ screen: "resources.detail", resource: item, cluster: filter })}>Open resource {item.name}</button></li>)}</ul></>}
      {view.screen === "resources.detail" && resource && <><button type="button" onClick={() => go({ screen: "resources.list", cluster: filter })}>Back to managed resources</button><section className="kn-scope-card"><h2>Resource identity and scope</h2><div className="kn-scope-fields"><ResourceFields item={resource} /></div></section><section className="kn-scope-card"><h2>Related records</h2><p>Related cases and requests: no validated fixture relationships supplied.</p></section></>}
      {view.screen === "clusters.list" && <ul className="kn-scope-records">{clusters.map((item) => <li key={item.id}><h2>{item.id}</h2><p>Registry ID: {item.id}</p><p>Classification: {item.classification || "Unknown"}</p><button type="button" onClick={() => go({ screen: "clusters.detail", cluster: item.id })}>Open cluster {item.id}</button></li>)}</ul>}
      {view.screen === "clusters.detail" && cluster && <><button type="button" onClick={() => go({ screen: "clusters.list" })}>Back to clusters</button><section className="kn-scope-card"><h2>Registry context</h2><p>Registry ID: {cluster.id}</p><p>Classification: {cluster.classification || "Unknown"}</p><p>Operational health, version, provider, node count and last seen: not assessed or recorded.</p>{access.includes("resources") && <button type="button" onClick={() => go({ screen: "resources.list", cluster: cluster.id })}>Open resources for {cluster.id}</button>}</section></>}
    </ReadStatePanel>
  </div></FixtureShell>;
}
/** In-memory presentation only; no adapter, action handler or production route. */
export function FixtureScope({ scope = "fixture-scope-a", topology = "unknown", initialScreen = { screen: "overview" }, status = "ready", access = ["overview", "resources", "clusters"], embedded = false, onNavigate, data, variant, message, onRetry }: FixtureScopeProps) {
  return <FixtureView key={JSON.stringify([scope, topology, initialScreen, status, access, variant])} scope={scope} topology={topology} initialScreen={initialScreen} status={status} access={access} embedded={embedded} onNavigate={onNavigate} data={data} variant={variant} message={message} onRetry={onRetry} />;
}
