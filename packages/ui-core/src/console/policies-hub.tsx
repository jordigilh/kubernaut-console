// Production Policies & audit hub for kubernaut-console #173
// (screen contract: "Policy/scope ownership overview and read-only context,
// not editable engine configuration. Policy read and audit read are separate
// capabilities. No policy test/edit/deploy.").
//
// The hub links to the live scope-policy read (kubernaut#2584), the live
// correlation-ID audit trail (kubernaut#2749, wired in #114), and — when the
// host supplies the policy-context read — the live two-engine policy context
// (kubernaut#2772/DD-AF-021). Without that read the policy-context card
// names the gap honestly instead of presenting fixture data. Nothing on this
// screen mutates, tests or deploys policy.

import { ReadStatePanel } from "./foundation";
import { formatConsoleRoute, type ConsoleRoute } from "./routes";
import type { NavigationId } from "./registry";
import type { PolicyContextReadOutcome } from "./policy-context-read";

export interface PoliciesHubProps {
  route: ConsoleRoute;
  /** Presentation visibility only; the host's NavigationId grants. */
  access: readonly NavigationId[];
  /** Host SPA navigation (useConsoleRoute.navigate). */
  navigate: (path: string) => void;
  /** Live kubernaut#2772 policy-context read; absent ⇒ the honest gap card. */
  readPolicyContext?: () => Promise<PolicyContextReadOutcome>;
}

function plainClick(event: React.MouseEvent<HTMLAnchorElement>): boolean {
  return !event.metaKey && !event.ctrlKey && !event.shiftKey && !event.altKey && event.button === 0;
}

export function PoliciesHubScreen({ route, access, navigate, readPolicyContext }: PoliciesHubProps) {
  void route; // The hub has no route parameters.
  const policyAccess = access.includes("policies");
  if (!policyAccess) {
    return (
      // #354 follow-up (owner ruling 2026-12-21): the forbidden branch joins
      // the screen wrapper (the #175 dark-canvas rationale — see
      // administration-page.tsx).
      <section className="kn-console-screen">
        <ReadStatePanel label="Policies read" state={{ status: "forbidden", message: "The policies area is not available." }} />
      </section>
    );
  }
  const link = (path: string) => (event: React.MouseEvent<HTMLAnchorElement>) => {
    if (plainClick(event)) {
      event.preventDefault();
      navigate(path);
    }
  };
  const scopePath = formatConsoleRoute("policies.scope");
  const contextPath = formatConsoleRoute("policies.context");
  const auditPath = formatConsoleRoute("governance.audit");
  return <div className="kn-console-screen kn-console-policies-hub">
    <header><h1>Policies &amp; audit</h1><p>Read-only governance context. Policy ownership and scope are separate from audit access.</p></header>
    <div className="kn-console-policies-grid">
      <section className="kn-console-card">
        <h2>Management scope</h2>
        <p>Server-effective inclusion/exclusion precedence and provenance, with current policy metadata and bounded historical evaluations.</p>
        <a href={scopePath} onClick={link(scopePath)}>Open scope policy</a>
      </section>
      <section className="kn-console-card">
        <h2>Policy context</h2>
        {readPolicyContext !== undefined
          ? <>
            <p>Two-engine policy context — AIAnalysis (approval.rego) and SignalProcessing (policy.rego) — with per-engine health, loaded revision and bounded recorded evaluations.</p>
            <a href={contextPath} onClick={link(contextPath)}>Open policy context</a>
          </>
          : <ReadStatePanel label="Policy context read" state={{ status: "unavailable", message: "The policy-context read for the AIAnalysis (approval.rego) and SignalProcessing (policy.rego) engines is not wired in this host." }} />}
      </section>
      <section className="kn-console-card">
        <h2>Audit trail</h2>
        <p>Sanitized, scoped correlation-ID lifecycle reads with phase reconstruction.</p>
        <a href={auditPath} onClick={link(auditPath)}>Open audit trail</a>
      </section>
    </div>
  </div>;
}
