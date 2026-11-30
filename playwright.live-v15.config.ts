import { execFileSync } from "node:child_process";
import { defineConfig, devices } from "@playwright/test";

// Keep the outer Playwright budget aligned with helpers.ts when a preserved
// v1.5 run receives an explicit real-provider investigation budget.
process.env.LIVE_E2E_INVESTIGATION_TIMEOUT_MS ??= "300000";
const investigationTimeoutMs = Number(process.env.LIVE_E2E_INVESTIGATION_TIMEOUT_MS) || 300_000;
const perTestTimeoutMs = Math.max(
  1_200_000,
  investigationTimeoutMs * 2 + 60_000 + 240_000 + 120_000,
);

// ADR-009 §14: validates kubernaut-console `main` against a real,
// already-deployed `release/v1.5` stack on a shared OpenShift dev cluster —
// distinct from playwright.live.config.ts's local Kind/fullpipeline/Dex
// suite. There is no local dev server and no local backend here: the
// console, oauth2-proxy, and every kubernaut service are already running on
// the cluster (console overridden to this repo's `main` build via the
// Kubernaut CR's spec.image.overrides.console). Auth is a real Keycloak
// access token, attached to every request (including the initial page
// navigation, which oauth2-proxy itself gates) via extraHTTPHeaders —
// simpler than the local suite's LiveE2EAuthProvider hack, since a real
// oauth2-proxy (--skip-jwt-bearer-tokens=true) is actually deployed here,
// unlike the local Kind cluster which has no oauth2-proxy at all.
//
// Prerequisites: see e2e/live/README-v15-openshift.md for the full setup
// (fixture provisioning, credential handling — always $HOME-based, never in
// this repo — and known RO circuit-breaker/KA session-TTL gotchas). Summary:
//   1. KUBECONFIG pointed at the shared OpenShift dev cluster.
//   2. `source e2e/live/scripts/fetch-creds.sh` (LIVE_E2E_KEYCLOAK_CLIENT_SECRET
//      / LIVE_E2E_KEYCLOAK_PASSWORD, cached under $HOME, never hardcoded).
//   3. `e2e/live/scripts/setup-fixtures.sh && source ~/.config/kubernaut-console-e2e/fixtures.env`
//      to provision this run's randomly-suffixed fixture namespaces.
//   4. LIVE_E2E_CONSOLE_URL pointed at the deployed console route (defaults
//      to this cluster's known route below).
const token = execFileSync("node", ["e2e/live/scripts/keycloak-token.mjs"], {
  encoding: "utf-8",
}).trim();

// Real, unscripted provider investigations (real kubectl/Prometheus tool
// calls, no mock-llm) can take several minutes. Set the default before any
// worker process is forked so it propagates via inherited env.
export default defineConfig({
  testDir: "./e2e/live",
  fullyParallel: false, // shared cluster state (RRs, workflow catalog) — avoid cross-test interference
  forbidOnly: !!process.env.CI,
  // Do not replay a real investigation against shared fixtures after a
  // failure; the failed attempt is the evidence that should be diagnosed.
  retries: 0,
  workers: 1,
  // Real provider investigations (real kubectl/Prometheus tool calls, no
  // scripted mock-llm) run slower than the mocked or Kind/Dex live suites.
  //
  // Derived from the real investigation budget plus workflow execution,
  // verification, and cleanup headroom. A too-tight outer timeout can kill a
  // test after the backend has already reached the correct state.
  timeout: perTestTimeoutMs,
  reporter: process.env.CI ? "github" : "html",
  use: {
    baseURL:
      process.env.LIVE_E2E_CONSOLE_URL ??
      "https://kubernaut-console-kubernaut-system.apps.dev.redhat-internal.com",
    extraHTTPHeaders: {
      Authorization: `Bearer ${token}`,
    },
    trace: "retain-on-failure",
    screenshot: "only-on-failure",
    video: "retain-on-failure",
    actionTimeout: 30_000,
    ignoreHTTPSErrors: true,
  },
  projects: [
    {
      name: "chromium",
      use: { ...devices["Desktop Chrome"] },
    },
  ],
  // No webServer block: the console under test is already deployed and
  // running on the cluster, not a local dev server this config would start.
});
