// Production Administration screen for kubernaut-console #173
// (screen contract: "Ownership overview distinguishing browser preferences,
// operator/platform config and trusted access context; read-only
// destinations; not credentials/role management").
//
// The hub separates the three ownership domains and links to their settings
// destinations. It performs no read of its own: ownership framing is the
// content. Nothing here manages credentials, roles or platform writes
// (FedRAMP AC-6/CM-5; no mutation surface exists).

import { ReadStatePanel } from "./foundation";
import { formatConsoleRoute, type ConsoleRoute } from "./routes";
import type { NavigationId } from "./registry";

export interface AdministrationPageProps {
  route: ConsoleRoute;
  /** Presentation visibility only; the host's NavigationId grants. */
  access: readonly NavigationId[];
  /** Host SPA navigation (useConsoleRoute.navigate). */
  navigate: (path: string) => void;
}

function plainClick(event: React.MouseEvent<HTMLAnchorElement>): boolean {
  return !event.metaKey && !event.ctrlKey && !event.shiftKey && !event.altKey && event.button === 0;
}

export function AdministrationScreen({ route, access, navigate }: AdministrationPageProps) {
  void route; // The hub has no route parameters.
  if (!access.includes("administration")) {
    return <ReadStatePanel label="Administration" state={{ status: "forbidden", message: "The administration area is not available." }} />;
  }
  const link = (path: string) => (event: React.MouseEvent<HTMLAnchorElement>) => {
    if (plainClick(event)) {
      event.preventDefault();
      navigate(path);
    }
  };
  const consolePath = formatConsoleRoute("settings.console");
  const platformPath = formatConsoleRoute("settings.platform");
  const accessPath = formatConsoleRoute("settings.access");
  return <div className="kn-console-administration">
    <header><h1>Administration</h1><p>Read-only ownership overview. Browser preferences, platform configuration and identity/access context have separate owners.</p></header>
    <div className="kn-console-administration-grid">
      <section className="kn-console-card">
        <h2>Console preferences</h2>
        <p>Browser-local appearance and display preferences. Owned by this browser only; not platform configuration.</p>
        <a href={consolePath} onClick={link(consolePath)}>Open console settings</a>
      </section>
      <section className="kn-console-card">
        <h2>Platform configuration</h2>
        <p>Operator- and GitOps-managed effective configuration. Owned by the operator/platform, not this console.</p>
        <a href={platformPath} onClick={link(platformPath)}>Open platform settings</a>
      </section>
      <section className="kn-console-card">
        <h2>Identity &amp; access</h2>
        <p>Trusted identity and capability context from the verified session, separate from display fields.</p>
        <a href={accessPath} onClick={link(accessPath)}>Open access context</a>
      </section>
    </div>
    <p>Read-only destinations: this console does not manage credentials, roles or platform writes.</p>
  </div>;
}
