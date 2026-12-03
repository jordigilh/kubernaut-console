import { expect, test, type Route } from "@playwright/test";

// Cross-stack validation for #112 / kubernaut#2750 (merged as kubernaut#2753):
// the real standalone app (production entrypoint, real ConsoleApp routing,
// ClustersPage live mode and the createClustersRead wiring) against
// contract-shaped API Frontend responses. The network is fully mocked at the
// frozen-contract surface — no real AF is available in this lane; the
// deployed-stack validation runs in the live lane (#215).

const API = "/api/v1/console/clusters";

const contractItem = (overrides: Record<string, unknown> = {}): Record<string, unknown> => ({
  cluster_id: "spoke-e2e-a",
  classification: "environment=production",
  missing_fields: ["provider", "kubernetes_version", "node_count", "last_seen", "health"],
  ...overrides,
});

const contractPage = (overrides: Record<string, unknown> = {}): Record<string, unknown> => ({
  state: "success",
  source: "fleet-cluster-registry",
  observed_at: "2026-12-02T12:00:00Z",
  freshness: { state: "fresh", as_of: "2026-12-02T12:00:00Z" },
  completeness: "complete",
  topology: "fleet",
  items: [contractItem(), contractItem({ cluster_id: "spoke-e2e-b", classification: null })],
  ...overrides,
});

const contractDetail = (overrides: Record<string, unknown> = {}): Record<string, unknown> => ({
  state: "success",
  source: "fleet-cluster-registry",
  observed_at: "2026-12-02T12:00:00Z",
  freshness: { state: "fresh", as_of: "2026-12-02T12:00:00Z" },
  completeness: "complete",
  topology: "fleet",
  cluster: contractItem(),
  ...overrides,
});

const fulfill = (route: Route, status: number, body: unknown) =>
  route.fulfill({ status, contentType: "application/json", body: JSON.stringify(body) });

test.beforeEach(({ page }) => {
  // This lane must never reach a real service: every /api request is routed.
  page.route("**/api/**", (route) => fulfill(route, 503, { state: "unavailable", message: "unrouted" }));
});

test("renders the live fleet registry from the frozen contract (no health inference)", async ({ page }) => {
  await page.route(`**${API}`, (route) => fulfill(route, 200, contractPage()));
  await page.goto("/clusters");
  await expect(page.getByRole("heading", { name: "Clusters", level: 1 })).toBeVisible();
  await expect(page.getByRole("note")).toContainText("Registry read — identity and classification only");
  await expect(page.getByText("Registry ID: spoke-e2e-a")).toBeVisible();
  await expect(page.getByText("Classification: environment=production")).toBeVisible();
  // A null classification is explicitly unassessed, never coerced.
  await expect(page.getByText("Classification: Unknown").first()).toBeVisible();
  await expect(page.getByText("Source: fleet-cluster-registry · Observed: 2026-12-02T12:00:00Z")).toBeVisible();
  await expect(page.getByText("Completeness: complete")).toBeVisible();
  // Registry identity is not health: no operational claims anywhere.
  await expect(page.getByText(/healthy|degraded|offline|node count:|last seen:/i)).toHaveCount(0);
});

test("drills in to the exact registry record and states the unassessed operational set", async ({ page }) => {
  await page.route(`**${API}/spoke-e2e-a`, (route) => fulfill(route, 200, contractDetail()));
  await page.goto("/clusters/spoke-e2e-a");
  await expect(page.getByRole("heading", { name: "Cluster context", level: 1 })).toBeVisible();
  await expect(page.getByText("Registry ID: spoke-e2e-a")).toBeVisible();
  await expect(page.getByText(/Operational health, version, provider, node count and last seen: not assessed or recorded\./)).toBeVisible();
  await expect(page.getByText("Classification: environment=production")).toBeVisible();
});

test("maps the typed fail-closed errors to their honest read states", async ({ page }) => {
  // 403 forbidden: capability not granted (AC-6, server-authoritative).
  await page.route(`**${API}`, (route) => fulfill(route, 403, { state: "forbidden", message: "Capability not granted.", request_id: "r-1" }));
  await page.goto("/clusters");
  await expect(page.getByText(/Access denied/)).toBeVisible();
  await expect(page.getByText("Capability not granted.")).toBeVisible();
  await expect(page.getByText(/Registry ID:/)).toHaveCount(0);

  // 404 not_found on detail: never another record or the list.
  await page.route(`**${API}/spoke-e2e-a`, (route) => fulfill(route, 404, { state: "not_found", message: "Cluster not found or out of scope.", request_id: "r-2" }));
  await page.goto("/clusters/spoke-e2e-a");
  await expect(page.getByText(/Missing or out of scope/)).toBeVisible();
  await expect(page.getByText(/Registry ID:/)).toHaveCount(0);

  // 503 unavailable (non-fleet or not ready): explicit user retry, no fixture fallback.
  await page.route(`**${API}`, (route) => fulfill(route, 503, { state: "unavailable", message: "Fleet registry not wired in this deployment.", request_id: "r-3" }));
  await page.goto("/clusters");
  await expect(page.getByText(/Unavailable/)).toBeVisible();
  await expect(page.getByText("Fleet registry not wired in this deployment.")).toBeVisible();
  await expect(page.getByRole("button", { name: "Retry Cluster registry read" })).toBeVisible();
  await expect(page.getByText(/Registry ID:|cluster-fixture-a/)).toHaveCount(0);
});

test("keeps browser history semantics on the live page", async ({ page }) => {
  await page.route(`**${API}`, (route) => fulfill(route, 200, contractPage()));
  await page.route(`**${API}/spoke-e2e-a`, (route) => fulfill(route, 200, contractDetail()));
  await page.goto("/clusters");
  await page.getByRole("button", { name: "Open cluster spoke-e2e-a" }).click();
  await expect(page.getByRole("heading", { name: "Cluster context", level: 1 })).toBeVisible();
  await page.goBack();
  await expect(page.getByRole("heading", { name: "Clusters", level: 1 })).toBeVisible();
});
