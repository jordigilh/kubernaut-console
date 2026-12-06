// Production policy-context screen for kubernaut-console #234
// (kubernaut#2772 policy-context read contract, GET /api/v1/console/policies/context).
//
// Two-engine alignment per the approved v9 design (PR #232): per-engine
// summary strips (health badge per BR-AI-014 — a runtime policy evaluation
// failure fails closed to manual approval, never auto-approval; loaded
// revision fingerprint; threshold value + unit; ConfigMap update metadata),
// bounded recorded recent decisions with server-issued case links, and the
// read-only Rego source behind capped disclosures. No drift concept: whether
// the deployed ConfigMap matches its source is the GitOps tool's job.
// Schema constants (capability names, `runtime-config`) never appear as
// screen copy.
//
// Historical evaluation is not deployed policy. Case links navigate through
// the console route (one transport, normal Back semantics); the raw
// server-issued uri-reference is displayed as provenance, never fetched.

import { useEffect, useState } from "react";
import { ReadStatePanel } from "./foundation";
import { formatConsoleRoute, type ConsoleRoute } from "./routes";
import type { NavigationId } from "./registry";
import type { PolicyContextReadOutcome, PolicyEngineContextRecord, PolicyContextEvaluationRecord } from "./policy-context-read";

export interface PolicyContextPageProps {
  route: ConsoleRoute;
  /** Presentation visibility only; the host's NavigationId grants. */
  access: readonly NavigationId[];
  /** Host SPA navigation (useConsoleRoute.navigate). */
  navigate: (path: string) => void;
  /**
   * Live policy-context read (kubernaut#2772 contract). Must be referentially
   * stable across renders: a changed identity refetches with a loading state.
   */
  readPolicyContext?: () => Promise<PolicyContextReadOutcome>;
}

const ENGINE_NAMES: Readonly<Record<PolicyEngineContextRecord["type"], string>> = {
  aiAnalysis: "AIAnalysis",
  signalProcessing: "SignalProcessing",
};

function plainClick(event: React.MouseEvent<HTMLAnchorElement>): boolean {
  return !event.metaKey && !event.ctrlKey && !event.shiftKey && !event.altKey && !event.defaultPrevented && event.button === 0;
}

/** Threshold renders as value + unit only; the wire constants stay off-screen. */
function thresholdLine(engine: PolicyEngineContextRecord): string {
  if (engine.threshold === undefined) return "Unknown";
  return `${engine.threshold.value} · confidence`;
}

function updatedLine(engine: PolicyEngineContextRecord): string {
  if (engine.updatedAt === undefined) return "Not recorded";
  const source = engine.updatedAtSource === "managedFields" ? "ConfigMap managedFields" : engine.updatedAtSource === "creationTimestamp" ? "ConfigMap creation" : "Not recorded";
  return `${engine.updatedAt} (${source})`;
}

function EngineStrip({ engine }: { engine: PolicyEngineContextRecord }) {
  return <section className="kn-console-policy-context-engine" data-engine={engine.type}>
    <h3>{ENGINE_NAMES[engine.type]}</h3>
    <p>Engine health: {engine.health.status === "healthy" ? "Healthy" : engine.health.status === "degraded" ? "Degraded" : "Unknown"}</p>
    <p>Health source: {engine.health.source === "" ? "not-recorded" : engine.health.source}{engine.health.observedAt !== undefined ? ` (observed ${engine.health.observedAt})` : ""}</p>
    <p>Configuration reference: {engine.configMapName} / {engine.configMapKey}</p>
    <p>Loaded revision: {engine.revision}</p>
    <p>Threshold: {thresholdLine(engine)}</p>
    <p>Updated: {updatedLine(engine)}</p>
  </section>;
}

function PolicySourceDisclosure({ engine }: { engine: PolicyEngineContextRecord }) {
  return <details className="kn-console-policy-context-source">
    <summary>View policy source · {ENGINE_NAMES[engine.type]} ({engine.configMapKey})</summary>
    <p>Read-only</p>
    <pre><code>{engine.source}</code></pre>
    {engine.sourceTruncated && <p role="note">The stored Rego source was cut by the server disclosure cap.</p>}
    <p>No policy test/edit/deploy.</p>
  </details>;
}

function casePathFor(caseId: string): string | null {
  // "." and ".." are rejected by the route model (format/parse symmetry);
  // a wire-valid but non-navigable caseId renders as plain text instead of
  // crashing the render — the read stays honest, the link just does not
  // exist.
  try {
    return formatConsoleRoute("investigations.case", { caseId });
  } catch {
    return null;
  }
}

function CaseLink({ evaluation, navigate }: { evaluation: PolicyContextEvaluationRecord; navigate: (path: string) => void }) {
  if (evaluation.caseId === undefined) {
    return <p>Case: None recorded</p>;
  }
  const casePath = casePathFor(evaluation.caseId);
  return <>
    <p>Case: {casePath === null
      ? evaluation.caseId
      : <a href={casePath} onClick={(event) => { if (plainClick(event)) { event.preventDefault(); navigate(casePath); } }}>Case {evaluation.caseId}</a>}</p>
    {evaluation.caseLink !== undefined && <p>Authorized case link: {evaluation.caseLink}</p>}
  </>;
}

function RecentDecisions({ engines, navigate }: { engines: readonly PolicyEngineContextRecord[]; navigate: (path: string) => void }) {
  const evaluations = engines.flatMap((engine) => engine.recentEvaluations.map((evaluation) => ({ engine, evaluation })));
  if (evaluations.length === 0) {
    return <p>No recorded recent evaluations supplied.</p>;
  }
  return <>
    <div className="kn-console-policy-context-table" role="region" aria-label="Recent recorded evaluations" tabIndex={0}>
      <table>
        <thead><tr><th>Engine</th><th>Observed</th><th>Policy hash</th><th>Matched rules</th><th>Recorded outcome</th></tr></thead>
        <tbody>{evaluations.map(({ engine, evaluation }, index) => <tr key={`${evaluation.source}:${evaluation.observedAt}:${index}`}>
          <td>{ENGINE_NAMES[engine.type]}<small>{engine.configMapKey}</small></td>
          <td>{evaluation.observedAt}</td>
          <td>{evaluation.policyHash ?? "Unknown"}</td>
          <td>{evaluation.matchedRules.length === 0 ? "None recorded" : evaluation.matchedRules.join("; ")}</td>
          <td>
            <p>{evaluation.decision ?? "Unknown"}</p>
            <CaseLink evaluation={evaluation} navigate={navigate} />
          </td>
        </tr>)}</tbody>
      </table>
    </div>
    <p>Bounded to the 20 most recent recorded evaluations per engine (wire contract).</p>
    <p>Historical evaluation is recorded evidence, not the deployed policy.</p>
  </>;
}

export function PolicyContextPage({ route, access, navigate, readPolicyContext }: PolicyContextPageProps) {
  void route; // The policy-context read is cluster-independent with no route parameters.
  const [live, setLive] = useState<PolicyContextReadOutcome | null>(null);
  const [retryNonce, setRetryNonce] = useState(0);

  useEffect(() => {
    if (!readPolicyContext) {
      setLive(null);
      return;
    }
    let cancelled = false;
    setLive({ status: "loading" });
    readPolicyContext().then((outcome) => {
      if (!cancelled) setLive(outcome);
    }).catch(() => {
      if (!cancelled) setLive({ status: "unavailable", message: "Policy-context read failed." });
    });
    return () => {
      cancelled = true;
    };
  }, [readPolicyContext, retryNonce]);

  const current: PolicyContextReadOutcome = live !== null ? live : { status: "loading" };
  const data = current.data;

  if (!access.includes("policies")) {
    return <ReadStatePanel label="Policy-context read" state={{ status: "forbidden", message: "The policies area is not available." }} />;
  }

  const hubPath = formatConsoleRoute("governance.policies");

  return <div className="kn-console-policy-context" data-read-state={current.status}>
    <header><h1>Policy context</h1><p>The two Rego policy engines — AIAnalysis (approval.rego) and SignalProcessing (policy.rego) — as loaded and recorded by the platform read. Not computed here.</p></header>
    <p><a href={hubPath} onClick={(event) => { if (plainClick(event)) { event.preventDefault(); navigate(hubPath); } }}>Back to policies</a></p>
    <ReadStatePanel
      label="Policy-context read"
      state={{
        status: current.status,
        provenance: data !== undefined ? { source: "policy-context read", observedAt: data.observedAt } : undefined,
        message: current.message,
      }}
      onRetry={current.status === "unavailable" ? () => setRetryNonce((nonce) => nonce + 1) : undefined}
    >
      {data !== undefined && <>
        <p>Freshness: {data.freshness.state} (as of {data.freshness.asOf}) · Completeness: {data.completeness}</p>
        <section><h2>Policy engines</h2>{data.engines.map((engine, index) => <EngineStrip key={`${engine.type}:${index}`} engine={engine} />)}</section>
        <section><h2>Recent decisions</h2><RecentDecisions engines={data.engines} navigate={navigate} /></section>
        <section><h2>Policy source · appendix</h2>
          {data.engines.map((engine, index) => <PolicySourceDisclosure key={`${engine.type}:${index}`} engine={engine} />)}
          <p>The Rego files are operator-authored decision logic, shown read-only. Whether the deployed configuration matches its source is the GitOps tool's sync status, not a claim made here.</p>
        </section>
        <p>Policy read and audit read are separate capabilities.</p>
      </>}
    </ReadStatePanel>
  </div>;
}
