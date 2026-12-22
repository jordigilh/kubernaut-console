// Production policy-context screen for kubernaut-console #173
// (kubernaut#2772/DD-AF-021 read contract, GET /api/v1/console/policies/context).
//
// Two-engine read-only policy context — AIAnalysis (approval.rego) and
// SignalProcessing (policy.rego): per-engine runtime health, loaded revision
// (sha256 of the policy ConfigMap key content — a content fingerprint, not an
// assigned version), threshold where applicable, capped read-only Rego
// disclosure and bounded recorded evaluations with server-issued case links.
// Historical evaluation is recorded evidence, not the deployed policy.
//
// Visibility is persona-scoped by the kubernaut_read_policy_context
// capability, not per-user (DD-AF-021 accepted risk until kubernaut#2600):
// the screen states that honestly instead of claiming per-user scoping.
// Nothing here mutates, tests or deploys policy (FedRAMP AC-6/CM-5; no
// write surface exists).

import { useEffect, useState } from "react";
import { ReadStatePanel } from "./foundation";
import { formatConsoleRoute, type ConsoleRoute } from "./routes";
import type { NavigationId } from "./registry";
import type { PolicyContextReadOutcome, PolicyEngineContextRecord } from "./policy-context-read";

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

function plainClick(event: React.MouseEvent<HTMLAnchorElement>): boolean {
  return !event.metaKey && !event.ctrlKey && !event.shiftKey && !event.altKey && event.button === 0;
}

const ENGINE_LABELS: Readonly<Record<string, string>> = {
  aiAnalysis: "AIAnalysis (approval.rego)",
  signalProcessing: "SignalProcessing (policy.rego)",
};

function ThresholdFields({ engine }: { engine: PolicyEngineContextRecord }) {
  // Unknown threshold stays unknown; schema constants never appear as copy.
  if (engine.type === "signalProcessing") {
    return <p>Threshold: Not applicable — this engine has no approval threshold.</p>;
  }
  // The wire value's own significant digits are preserved — no rounding, no
  // invented precision; unknown stays unknown and schema constants never
  // appear as copy.
  return <p>Threshold: {engine.threshold === undefined ? "Unknown" : `${engine.threshold.value} · confidence`}</p>;
}

function HealthFields({ engine }: { engine: PolicyEngineContextRecord }) {
  return <>
    <p>Health: {engine.health.status}{engine.health.status === "unknown" ? " — never treated as healthy" : ""}</p>
    <p>Health source: {engine.health.source}</p>
    <p>Health observed: {engine.health.observedAt ?? "Not recorded"}</p>
  </>;
}

function SourceDisclosure({ engine }: { engine: PolicyEngineContextRecord }) {
  return <details className="kn-console-policy-source">
    <summary>Show policy source (read-only)</summary>
    <pre tabIndex={0} aria-label={`${ENGINE_LABELS[engine.type]} policy source`}>{engine.source}</pre>
    {engine.sourceTruncated
      ? <p role="status">The stored policy source is longer than the disclosure cap; this view is truncated.</p>
      : null}
    <p>Policy source is read-only; no test, edit or deploy exists on this screen.</p>
  </details>;
}

function EvaluationFields({ engine, navigate }: { engine: PolicyEngineContextRecord; navigate: (path: string) => void }) {
  if (engine.recentEvaluations.length === 0) {
    return <p>No recorded evaluations supplied{engine.type === "signalProcessing" ? " — this engine does not persist evaluation fields" : ""}.</p>;
  }
  const auditHref = (caseId: string) => formatConsoleRoute("governance.audit", {}, { correlation: caseId });
  return <>
    <ul>{engine.recentEvaluations.map((evaluation, index) => { const caseId = evaluation.caseId; return <li key={`${evaluation.source}:${evaluation.observedAt}:${index}`}>
      <p>Source: {evaluation.source}</p>
      <p>Observed: {evaluation.observedAt}</p>
      <p>Policy hash: {evaluation.policyHash ?? "Unknown"}</p>
      <p>Decision: {evaluation.decision ?? "Unknown"}</p>
      <p>Matched rules: {evaluation.matchedRules.length === 0 ? "None recorded" : evaluation.matchedRules.join(", ")}</p>
      {caseId !== undefined && <p>Case: <a className="kn-console-inline-link" href={auditHref(caseId)} onClick={(event) => { if (plainClick(event)) { event.preventDefault(); navigate(auditHref(caseId)); } }}>{caseId}</a></p>}
      {evaluation.caseLink !== undefined && <p>Authorized case link: {evaluation.caseLink}</p>}
    </li>; })}</ul>
    <p>Historical evaluation is recorded evidence, not the deployed policy.</p>
  </>;
}

export function PolicyContextScreen({ route, access, navigate, readPolicyContext }: PolicyContextPageProps) {
  void route; // The policy-context read is parameterless; no route parameters.
  const [live, setLive] = useState<{ read: () => Promise<PolicyContextReadOutcome>; nonce: number; outcome: PolicyContextReadOutcome } | null>(null);
  const [retryNonce, setRetryNonce] = useState(0);

  useEffect(() => {
    if (!readPolicyContext) {
      setLive(null);
      return;
    }
    let cancelled = false;
    setLive({ read: readPolicyContext, nonce: retryNonce, outcome: { status: "loading" } });
    // A synchronous throw from the reader itself is handled by the same
    // fail-closed path as a rejected promise.
    Promise.resolve()
      .then(() => readPolicyContext!())
      .then((outcome) => {
        if (!cancelled) setLive({ read: readPolicyContext!, nonce: retryNonce, outcome });
      })
      .catch(() => {
        if (!cancelled) setLive({ read: readPolicyContext!, nonce: retryNonce, outcome: { status: "unavailable", message: "Policy-context read failed." } });
      });
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- read identity and retry nonce own the fetch lifecycle
  }, [readPolicyContext, retryNonce]);

  if (!access.includes("policies")) {
    return (
      // #354 follow-up (owner ruling 2026-12-21): the forbidden branch joins
      // the screen wrapper (the #175 dark-canvas rationale — see
      // administration-page.tsx).
      <section className="kn-console-screen">
        <ReadStatePanel label="Policy-context read" state={{ status: "forbidden", message: "The policies area is not available." }} />
      </section>
    );
  }

  // An outcome is only usable for the read identity that produced it: during
  // the render between a read change and its effect, the previous outcome
  // renders as loading — never as plausible data for the new read. An absent
  // reader (including one withdrawn after a successful read) settles to the
  // honest unavailable state instead of a perpetual loading.
  const current: PolicyContextReadOutcome = readPolicyContext === undefined
    ? { status: "unavailable", message: "The policy-context read is not wired in this host." }
    : live !== null && live.read === readPolicyContext && live.nonce === retryNonce
      ? live.outcome
      : { status: "loading" };
  const data = current.data;
  const hubPath = formatConsoleRoute("governance.policies");

  return <div className="kn-console-screen kn-console-policy-context" data-read-state={current.status}>
    <header><h1>Policy context</h1><p>Read-only two-engine policy context, supplied by the policy-context read — not editable engine configuration.</p></header>
    <p><a href={hubPath} onClick={(event) => { if (plainClick(event)) { event.preventDefault(); navigate(hubPath); } }}>Back to policies</a></p>
    <ReadStatePanel
      label="Policy-context read"
      state={{
        status: current.status,
        provenance: data !== undefined ? { source: "policy-configmaps", observedAt: data.observedAt } : undefined,
        message: current.message,
      }}
      onRetry={current.status === "unavailable" && readPolicyContext !== undefined ? () => setRetryNonce((nonce) => nonce + 1) : undefined}
    >
      {data !== undefined && <p>Freshness: {data.freshness.state} (as of {data.freshness.asOf}) · Completeness: {data.completeness}</p>}
      {data !== undefined && <div className="kn-console-policy-context-grid">
        {data.engines.map((engine) => <section className="kn-console-card" key={engine.type} data-engine={engine.type}>
          <h2>{ENGINE_LABELS[engine.type]}</h2>
          <p>Configuration reference: {engine.configMapName} / {engine.configMapKey}</p>
          <p>ConfigMap revision: {engine.revision}</p>
          <p>Revision source: {engine.revisionSource} — a content fingerprint for change detection, not an assigned version.</p>
          <p>Updated: {engine.updatedAt ?? "Unknown"} (source: {engine.updatedAtSource ?? "not recorded"})</p>
          <ThresholdFields engine={engine} />
          <HealthFields engine={engine} />
          <SourceDisclosure engine={engine} />
          <h3>Recorded evaluations</h3>
          <EvaluationFields engine={engine} navigate={navigate} />
        </section>)}
      </div>}
      <p>Visibility is scoped by the policy-context capability, not per user: one grant exposes recorded case identities and matched rule names across namespaces.</p>
    </ReadStatePanel>
  </div>;
}

