import { KubernautChat, ErrorBoundary, clearConsoleSessionState, createAuditLifecycleAdapter, createClustersRead, createManagedResourcesRead, createPolicyScopeRead, createWorkflowsRead } from "@kubernaut/ui-core";
import { ConsoleApp } from "./console/ConsoleApp";
import { ProxyAuthProvider } from "./ProxyAuthProvider";
import { LiveE2EAuthProvider } from "./LiveE2EAuthProvider";
import { useMemo, useState } from "react";

// Console #168: reload cannot bind previously stored chat data to this page's
// newly verified principal. Clear it once per document, before React renders.
function clearUnboundState(): boolean {
  try {
    clearConsoleSessionState();
    return true;
  } catch {
    return false;
  }
}
let storageReady = clearUnboundState();

// ADR-009 live E2E suite only: no oauth2-proxy fronts the fullpipeline
// cluster, so auth falls back to a Dex-token-bearing provider instead of
// ProxyAuthProvider's cookie/header-injection model. Unset in every other
// mode (local dev, standalone deploys, mocked e2e.yml), so this is a no-op
// there.
const authProvider = import.meta.env.VITE_LIVE_E2E_TOKEN
  ? new LiveE2EAuthProvider()
  : new ProxyAuthProvider();

// #114 / kubernaut#2749: live correlation-ID lifecycle audit read through the
// same console reverse-proxy seam. Same-origin; the auth provider supplies a
// Bearer token when the deployment uses one (oauth2-proxy mode injects
// headers instead). Until the upstream endpoint deploys, reads fail closed to
// an honest unavailable state.
const auditAdapter = createAuditLifecycleAdapter({ getToken: () => authProvider.getToken() });

// #112 / kubernaut#2750 (merged as kubernaut#2753): live fleet-registry read
// through the same console reverse-proxy seam and auth boundary. Until a
// deployment serves the endpoint, reads fail closed to an honest unavailable
// state — never a fixture fallback.
const clustersRead = createClustersRead({ getToken: () => authProvider.getToken() });

// #113 / kubernaut#2751 (merged as kubernaut#2752): live workflow-catalog
// read through the same console reverse-proxy seam and auth boundary. With
// the endpoint on kubernaut main, any deployment built from current main
// serves the page real data; reads still fail closed to an honest
// unavailable state where the endpoint or capability is absent — never a
// fixture fallback.
const workflowsRead = createWorkflowsRead({ getToken: () => authProvider.getToken() });

// #172 / kubernaut#2584: live managed-resource inventory read through the
// same console reverse-proxy seam and auth boundary. Until a deployment
// serves the endpoint, reads fail closed to an honest unavailable state —
// never a fixture fallback.
const resourcesRead = createManagedResourcesRead({ getToken: () => authProvider.getToken() });

// #173 / kubernaut#2584: live policy-scope read through the same seam.
const policyScopeRead = createPolicyScopeRead({ getToken: () => authProvider.getToken() });

// Populated by /runtime-config.js, a same-origin script tag (see index.html)
// served either by the deploying chart's nginx ConfigMap -- kubernaut-operator
// (kubernaut-operator#313) or kubernaut's own chart (kubernaut#2015), both
// templated from their own values at install/upgrade time, no image rebuild
// needed, same mechanism already used for apiFrontend.url -- or, for local
// dev/non-chart deploys, the static fallback in public/runtime-config.js.
// Deliberately loaded as an external file rather than an inline <script>
// block: this app's CSP is `script-src 'self'` with no 'unsafe-inline', so
// an inline script would be blocked.
declare global {
  interface Window {
    __KUBERNAUT_CONFIG__?: { enableRawThinking?: boolean };
  }
}

function App() {
  const [ready, setReady] = useState(storageReady);
  const config = useMemo(
    () => ({
      backendUrl: "",
      requireBackendIncarnation: true,
      enableRawThinking: window.__KUBERNAUT_CONFIG__?.enableRawThinking,
    }),
    [],
  );

  if (!ready) {
    return <div role="alert">Unable to clear session storage. <button onClick={() => { storageReady = clearUnboundState(); setReady(storageReady); }}>Retry</button></div>;
  }

  // Console #169: the accepted shared shell owns production routing; the chat
  // stays mounted at "/" through the host-owned slot with its existing auth,
  // transport and session behavior unchanged (no iframe, no second
  // transport). A view change is not cancellation, so the chat is hidden
  // rather than unmounted on other routes.
  const chat = (
    <ErrorBoundary>
      <KubernautChat authProvider={authProvider} config={config} />
    </ErrorBoundary>
  );

  return <ConsoleApp chat={chat} auditAdapter={auditAdapter} clustersRead={clustersRead} workflowsRead={workflowsRead} resourcesRead={resourcesRead} policyScopeRead={policyScopeRead} />;
}

export default App;
