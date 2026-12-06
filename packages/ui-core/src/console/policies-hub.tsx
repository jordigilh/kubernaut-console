// Production Policies & audit hub for kubernaut-console #173
// (screen contract: "Policy/scope ownership overview and read-only context,
// not editable engine configuration. Policy read and audit read are separate
// capabilities. No policy test/edit/deploy.").
//
// The hub links to the live scope-policy read (kubernaut#2584), the live
// correlation-ID audit trail (kubernaut#2749, wired in #114), and the live
// two-engine policy-context read (kubernaut#2772, wired in #234). The
// policy-context screen itself fails closed without the
// `kubernaut_read_policy_context` capability. Nothing on this screen
// mutates, tests or deploys policy.

import { ReadStatePanel } from "./foundation";
import { formatConsoleRoute, type ConsoleRoute } from "./routes";
import type { NavigationId } from "./registry";

export interface PoliciesHubProps {
  route: ConsoleRoute;
  /** Presentation visibility only; the host's NavigationId grants. */
  access: readonly NavigationId[];
  /** Host SPA navigation (useConsoleRoute.navigate). */
  navigate: (path: string) => void;
}

function plainClick(event: React.MouseEvent<HTMLAnchorElement>): boolean {
  return !event.metaKey && !event.ctrlKey && !event.shiftKey && !event.altKey && event.button === 0;
}

export function PoliciesHubScreen({ route, access, navigate }: PoliciesHubProps) {
  void route; // The hub has no route parameters.
  const policyAccess = access.includes("policies");
  if (!policyAccess) {
    return <ReadStatePanel label="Policies read" state={{ status: "forbidden", message: "The policies area is not available." }} />;
  }
  const link = (path: string) => (event: React.MouseEvent<HTMLAnchorElement>) => {
    if (plainClick(event)) {
      event.preventDefault();
      navigate(path);
    }
  };
  const scopePath = formatConsoleRoute("policies.scope");
  const contextPath = formatConsoleRoute("policies.approval");
  const auditPath = formatConsoleRoute("governance.audit");
  return <div className="kn-console-policies-hub">
    <header><h1>Policies &amp; audit</h1><p>Read-only governance context. Policy ownership and scope are separate from audit access.</p></header>
    <div className="kn-console-policies-grid">
      <section className="kn-console-card">
        <h2>Management scope</h2>
        <p>Server-effective inclusion/exclusion precedence and provenance, with current policy metadata and bounded historical evaluations.</p>
        <a href={scopePath} onClick={link(scopePath)}>Open scope policy</a>
      </section>
      <section className="kn-console-card">
        <h2>Policy context</h2>
        <p>Two-engine policy context — AIAnalysis (approval.rego) and SignalProcessing (policy.rego) — with loaded revisions, recorded decisions and read-only Rego source.</p>
        <a href={contextPath} onClick={link(contextPath)}>Open policy context</a>
      </section>
      <section className="kn-console-card">
        <h2>Audit trail</h2>
        <p>Sanitized, scoped correlation-ID lifecycle reads with phase reconstruction.</p>
        <a href={auditPath} onClick={link(auditPath)}>Open audit trail</a>
      </section>
    </div>
  </div>;
}
