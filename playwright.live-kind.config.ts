import { defineConfig, devices } from "@playwright/test";
import { localAuthStatePath } from "./e2e/live/local-auth.setup";

const baseURL = process.env.LIVE_E2E_CONSOLE_URL ?? (process.env.CI ? "" : "https://kubernaut-console.local:8843");

if (process.env.CI && !baseURL) {
  throw new Error("CI live E2E requires LIVE_E2E_CONSOLE_URL from the sanitized setup manifest");
}

const jsonReportPath = process.env.LIVE_E2E_JSON_REPORT ?? "test-results/live-e2e-kind.json";
const retainBrowserArtifacts = process.env.LIVE_E2E_RETAIN_BROWSER_ARTIFACTS === "1";
const investigationTimeoutMs = Number(process.env.LIVE_E2E_INVESTIGATION_TIMEOUT_MS) || 300_000;
// The per-test ceiling covers a single test's realistic worst-case internal
// wait sum. Since #214, the audit seeding test stacks, on top of
// full-remediation's shape (investigation + execution + verification), a
// mandatory approval gate (~30s), the RR-name poll (60s) and five
// kubectl-backed ground-truth checks (45s hung-process watchdog each —
// typical calls finish in well under 5s, so the watchdogs are ceilings,
// not additive expectations). The +240s term keeps the ceiling above that
// realistic sum so a slow-but-honest run outlives its bounded waits
// instead of dying inside a swallowed one (the failure mode helpers.ts:133
// documents from practice).
const perTestTimeoutMs = Math.max(
  1_200_000,
  investigationTimeoutMs * 2 + 60_000 + 240_000 + 120_000 + 240_000,
);

export default defineConfig({
  testDir: "./e2e/live",
  fullyParallel: false,
  forbidOnly: !!process.env.CI,
  // A retry would replay the full real-LLM suite against the same mutable
  // fixtures and could exceed the aggregate job budget. The disposable job
  // already starts from a fresh topology and reports diagnostics on failure.
  retries: 0,
  workers: 1,
  // A real provider can spend the configured investigation budget both before
  // and during workflow discovery. Keep the per-test ceiling above that
  // worst-case sequence plus execution, verification, and cleanup headroom.
  timeout: perTestTimeoutMs,
  reporter: process.env.CI
    ? [["github"], ["json", { outputFile: jsonReportPath }]]
    : "html",
  globalSetup: "./e2e/live/local-auth.setup.ts",
  use: {
    baseURL,
    storageState: localAuthStatePath,
    // Traces and videos can retain request headers/cookies. CI diagnostics are
    // intentionally safe by default; local debugging can opt in explicitly.
    trace: retainBrowserArtifacts || process.env.LIVE_E2E_RETAIN_TRACE === "1" ? "retain-on-failure" : "off",
    screenshot: retainBrowserArtifacts ? "only-on-failure" : "off",
    video: retainBrowserArtifacts || process.env.LIVE_E2E_RETAIN_VIDEO === "1" ? "retain-on-failure" : "off",
    actionTimeout: 30_000,
    ignoreHTTPSErrors: process.env.LIVE_E2E_IGNORE_HTTPS_ERRORS === "true" || !process.env.CI,
  },
  projects: [
    {
      name: "chromium",
      use: { ...devices["Desktop Chrome"] },
    },
  ],
});
