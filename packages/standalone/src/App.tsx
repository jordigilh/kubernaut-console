import { KubernautChat, ErrorBoundary, clearConsoleSessionState, createAuditLifecycleAdapter, createClustersRead, createManagedResourcesRead, createPolicyScopeRead, createPolicyContextRead, createWorkflowsRead, createInvestigationsReadService, fenceInvestigationsReadService, AuthenticationRequiredError, AuthenticationUnavailableError, type AccessContextReadOutcome } from "@kubernaut/ui-core";
import {
  ApprovalsSessionManager,
  createSingleFlightAuthProvider,
} from "@kubernaut/ui-core";
import { ConsoleApp } from "./console/ConsoleApp";
import { ProxyAuthProvider } from "./ProxyAuthProvider";
import { LiveE2EAuthProvider } from "./LiveE2EAuthProvider";
import { useEffect, useMemo, useState, useSyncExternalStore } from "react";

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

// #163: single-flight wrapper, constructed once so its reference is stable —
// the chat keys its lifecycle on provider identity. Concurrent getUser()
// callers (chat mount, approvals verification) share one in-flight promise,
// so neither is spuriously superseded.
const sharedAuthProvider = createSingleFlightAuthProvider(authProvider);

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

// #173 / kubernaut#2772 (DD-AF-021, merged as kubernaut#2775): live
// two-engine policy-context read through the same console reverse-proxy
// seam and auth boundary. The operator's kubernaut-console-reader role
// (operator PR #705) grants the kubernaut_read_policy_context capability;
// installs without the grant fail closed to an honest forbidden state —
// never a fixture fallback.
const policyContextRead = createPolicyContextRead({ getToken: () => authProvider.getToken() });

// #173 settings.access: trusted identity context from the host's verified
// auth contract. The principal key is a non-credential identity key; the
// session generation is reported as recorded/not-recorded, never its value.
// Display fields travel only to be labeled not-identity-evidence. A trusted
// capability source is not wired yet (#168): capabilities stay honestly
// unknown. Authentication denial and dependency failure are distinct safe
// states; the read never falls back to unverified data.
const readAccessContext = async (): Promise<AccessContextReadOutcome> => {
  try {
    const user = await sharedAuthProvider.getUser();
    return {
      status: "ready",
      data: {
        principalKey: user.principalKey,
        authSessionRecorded: user.authSession !== undefined,
        displayName: user.name,
        email: user.email,
      },
    };
  } catch (error) {
    if (error instanceof AuthenticationRequiredError) {
      return { status: "forbidden", message: "Authentication is required for the access context." };
    }
    if (error instanceof AuthenticationUnavailableError) {
      return { status: "unavailable", message: "The identity source is temporarily unavailable." };
    }
    return { status: "unavailable", message: "The access context could not be read." };
  }
};

// #171 / kubernaut#2763 (merged from issue #2757): live recorded-investigation
// reads through the console REST seam (GET /api/v1/console/remediation-cases
// and its detail/workspace reads) and the same auth boundary. The operator
// kubernaut-console-reader ClusterRole follow-up is still pending upstream:
// until it ships, installs without the capability grant fail closed to an
// honest forbidden state — never a fixture fallback. Related-record
// projections remain tracked in the kubernaut#2565/#2589 follow-ups.
const investigationsRead = fenceInvestigationsReadService(createInvestigationsReadService({ getToken: () => authProvider.getToken() }));

// Populated by /runtime-config.js, a same-origin script tag (see index.html)
// served either by the deploying chart's nginx ConfigMap -- kubernaut-operator
// (kubernaut-operator#313) or kubernaut's own chart (kubernaut#2015), both
// templated from their own values at install/upgrade time, no image rebuild
// needed, same mechanism already used for apiFrontend.url -- or, for local
// dev/non-chart deploys, the static fallback in public/runtime-config.js.
// #226: the chart-templated `deploymentMode` field ("fleet" | "local") is the
// authoritative topology input (kubernaut-operator#702 carries the templating
// contract); absent or unrecognized stays the fail-closed "unknown".
// Deliberately loaded as an external file rather than an inline <script>
// block: this app's CSP is `script-src 'self'` with no 'unsafe-inline', so
// an inline script would be blocked.
declare global {
  interface Window {
    __KUBERNAUT_CONFIG__?: { enableRawThinking?: boolean; deploymentMode?: string };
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

  // #163: the approvals session manager owns App-level verification (mount +
  // auth lifecycle notifications), the live RAR adapter and its fences.
  const session = useMemo(
    () =>
      new ApprovalsSessionManager({
        provider: sharedAuthProvider,
        requireBackendIncarnation: config.requireBackendIncarnation,
      }),
    [config.requireBackendIncarnation],
  );
  useEffect(() => {
    session.start();
    return () => session.dispose();
  }, [session]);
  const snapshot = useSyncExternalStore(
    (listener) => session.subscribe(listener),
    () => session.getSnapshot(),
  );

  // The chat mounts only after App-level verification succeeds (#163): a
  // dead session renders the session surface with its sign-in path before
  // the chat's own redirect can race it. Once mounted, the chat stays
  // mounted — its own pipeline remains the sole owner of document-level
  // auth handling, and an approvals-session fence never disposes it.
  const [chatMounted, setChatMounted] = useState(false);
  useEffect(() => {
    if (snapshot.phase === "active") setChatMounted(true);
  }, [snapshot.phase]);

  if (!ready) {
    return <div role="alert">Unable to clear session storage. <button onClick={() => { storageReady = clearUnboundState(); setReady(storageReady); }}>Retry</button></div>;
  }

  // Console #169: the accepted shared shell owns production routing; the chat
  // stays mounted at "/" through the host-owned slot with its existing auth,
  // transport and session behavior unchanged (no iframe, no second
  // transport). A view change is not cancellation, so the chat is hidden
  // rather than unmounted on other routes.
  const chat = chatMounted ? (
    <ErrorBoundary>
      <KubernautChat authProvider={sharedAuthProvider} config={config} />
    </ErrorBoundary>
  ) : null;

  return (
    <ConsoleApp
      chat={chat}
      auditAdapter={auditAdapter}
      clustersRead={clustersRead}
      workflowsRead={workflowsRead}
      resourcesRead={resourcesRead}
      policyScopeRead={policyScopeRead}
      policyContextRead={policyContextRead}
      readAccessContext={readAccessContext}
      investigationsRead={investigationsRead}
      approvals={{
        snapshot,
        retry: () => session.retry(),
        retryFence: () => session.retryFence(),
      }}
    />
  );
}

export default App;
