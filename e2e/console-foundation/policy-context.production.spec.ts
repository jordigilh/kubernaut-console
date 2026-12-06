import { expect, test, type Route } from "@playwright/test";

// Cross-stack validation for #234 against the real standalone app
// (production entrypoint, real ConsoleApp routing, the
// createPolicyContextRead wiring through the host auth seam). The
// policy-context read is cluster-independent (GET-only, no query
// parameters, no topology gate), so the real-app assertions prove the live
// wiring against contract-shaped mocked responses: the read is issued on
// the production route, denied capability and unavailable sources map to
// their honest fail-closed states, and no fixture data is ever presented.
// Deployed-stack validation runs in the live lane (#215 family).

const API = "/api/v1/console/policies/context";

const engineContext = (overrides: Record<string, unknown> = {}): Record<string, unknown> => ({
  type: "aiAnalysis",
  configMapName: "kubernaut-policy",
  configMapKey: "approval.rego",
  revision: `sha256:${"0".repeat(64)}`,
  revisionSource: "configMap-content",
  updatedAt: "2026-12-01T08:00:00Z",
  updatedAtSource: "managedFields",
  threshold: { value: 0.8, source: "runtime-config", kind: "rego-approval" },
  health: { status: "healthy", source: "status.approval", observedAt: "2026-12-02T11:00:00Z" },
  source: "package kubernaut.approval\n",
  sourceTruncated: false,
  recentEvaluations: [],
  ...overrides,
});

const signalEngine = (overrides: Record<string, unknown> = {}): Record<string, unknown> => ({
  type: "signalProcessing",
  configMapName: "kubernaut-policy",
  configMapKey: "policy.rego",
  revision: `sha256:${"1".repeat(64)}`,
  revisionSource: "configMap-content",
  health: { status: "unknown", source: "not-recorded" },
  source: "package kubernaut.signalprocessing\n",
  sourceTruncated: false,
  recentEvaluations: [],
  ...overrides,
});

const contractPage = (overrides: Record<string, unknown> = {}): Record<string, unknown> => ({
  apiVersion: "console.kubernaut.ai/v1",
  kind: "PolicyContext",
  state: "success",
  source: "policy-configmaps",
  observedAt: "2026-12-02T12:00:00Z",
  freshness: { state: "fresh", as_of: "2026-12-02T12:00:00Z" },
  completeness: "complete",
  engines: [engineContext(), signalEngine()],
  ...overrides,
});

const fulfill = (route: Route, status: number, body: unknown) =>
  route.fulfill({ status, contentType: "application/json", body: JSON.stringify(body) });

test.beforeEach(({ page }) => {
  // This lane must never reach a real service: every /api request is routed.
  page.route("**/api/**", (route) => fulfill(route, 503, { state: "unavailable", message: "unrouted" }));
});

test("the policy-context route reads the kubernaut#2772 contract through the host seam", async ({ page }) => {
  const requests: string[] = [];
  await page.route(`**${API}`, async (route) => {
    requests.push(`${route.request().method()} ${route.request().url()}`);
    await fulfill(route, 200, contractPage());
  });
  await page.goto("/policies/approval");
  await expect(page.getByRole("heading", { name: "Policy context", level: 1 })).toBeVisible();
  await expect(page.getByText("Engine health: Healthy")).toBeVisible();
  await expect(page.getByText("Threshold: 0.8 · confidence")).toBeVisible();
  // Bare GETs only, no query parameters, no cluster scope (the production
  // dev build may mount the effect twice under StrictMode; every issued
  // request must still be the identical bare GET).
  expect(requests.length).toBeGreaterThanOrEqual(1);
  expect(new Set(requests)).toEqual(new Set([`GET ${new URL(API, page.url()).origin}${API}`]));
});

test("a denied capability fails closed without presenting records or provenance", async ({ page }) => {
  await page.route(`**${API}`, (route) => fulfill(route, 403, { state: "forbidden", message: "capability denied" }));
  await page.goto("/policies/approval");
  await expect(page.getByRole("heading", { name: "Policy context", level: 1 })).toBeVisible();
  await expect(page.getByText(/Access denied/)).toBeVisible();
  await expect(page.getByText(/Engine health:/)).toHaveCount(0);
  await expect(page.getByText(/Loaded revision:/)).toHaveCount(0);
  // Never fixture data: the unmounted synthetic fixture's values stay absent.
  await expect(page.getByText(/synthetic/i)).toHaveCount(0);
});

test("an unrouted policy-context source stays honestly unavailable with a retry", async ({ page }) => {
  await page.goto("/policies/approval");
  await expect(page.getByText(/Unavailable/)).toBeVisible();
  await expect(page.getByRole("button", { name: "Retry Policy-context read" })).toBeVisible();
  await expect(page.getByText(/Engine health:/)).toHaveCount(0);
});

test("a malformed envelope fails closed as an invalid response", async ({ page }) => {
  await page.route(`**${API}`, (route) => fulfill(route, 200, contractPage({ engines: [engineContext()] })));
  await page.goto("/policies/approval");
  await expect(page.getByText(/invalid response/)).toBeVisible();
  await expect(page.getByText(/Engine health:/)).toHaveCount(0);
});
