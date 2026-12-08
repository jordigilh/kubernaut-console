import { expect, test, type Route } from "@playwright/test";

// Cross-stack live-read validation for #172 / kubernaut#2584 in the
// source-only fixture lane: the production ResourcesPage and its live
// createManagedResourcesRead adapter (real fetch, real state mapping) against
// contract-shaped mocked responses. The same components render at the
// production routes; the standalone real-app fail-closed behavior (unknown
// topology) is covered by resources.production.spec.ts.

const API = "/api/v1/console/inventory/managed-resources";
const PAGE = "/e2e/console-foundation/fixture.html?view=resources&topology=local";

const contractResource = (overrides: Record<string, unknown> = {}): Record<string, unknown> => ({
  id: "res-e2e-a",
  // Merged #2796: hub-served records carry an empty cluster_id (the hub
  // has no name); this lane reads the hub in local topology.
  cluster_id: "",
  group: "apps",
  version: "v1",
  kind: "Deployment",
  name: "api",
  namespace: "prod",
  scope: { included: true, resource_label: "true", namespace_label: "true", source: "resource-label", cluster_scoped: false },
  ...overrides,
});

const contractPage = (overrides: Record<string, unknown> = {}): Record<string, unknown> => ({
  state: "success",
  observed_at: "2026-12-02T12:00:00Z",
  freshness: { state: "fresh", as_of: "2026-12-02T12:00:00Z" },
  completeness: "complete",
  items: [
    contractResource(),
    contractResource({ id: "res-e2e-b", kind: "Namespace", name: "kube-system", namespace: undefined, group: "", scope: { included: false, resource_label: "false", namespace_label: "absent", source: "resource-label", cluster_scoped: true } }),
  ],
  next_cursor: "9",
  ...overrides,
});

const fulfill = (route: Route, status: number, body: unknown) =>
  route.fulfill({ status, contentType: "application/json", body: JSON.stringify(body) });

test.beforeEach(({ page }) => {
  page.route("**/api/**", (route) => fulfill(route, 503, { state: "unavailable", message: "unrouted" }));
});

test("renders the live managed-resource inventory from the frozen contract", async ({ page }) => {
  await page.route(`**${API}*`, (route) => fulfill(route, 200, contractPage()));
  await page.goto(PAGE);
  await expect(page.getByRole("heading", { name: "Managed resources", level: 1 })).toBeVisible();
  await expect(page.getByText("Resource ID: res-e2e-a")).toBeVisible();
  await expect(page.getByText("Effective scope: Managed")).toBeVisible();
  await expect(page.getByText("Effective scope: Not managed")).toBeVisible();
  await expect(page.getByText("Source: managed-resource inventory read · Observed: 2026-12-02T12:00:00Z")).toBeVisible();
  await expect(page.getByText(/Freshness: fresh \(as of 2026-12-02T12:00:00Z\) · Completeness: complete/)).toBeVisible();
  await expect(page.getByText("Namespace: Not applicable — cluster-scoped")).toBeVisible();
  // Hub-served records carry no cluster identity (merged #2796: cluster_id "").
  await expect(page.getByText("Cluster: Not applicable — hub cluster").first()).toBeVisible();
});

test("local topology addresses the hub with no cluster_id and links carry no cluster filter", async ({ page }) => {
  const requests: string[] = [];
  await page.route(`**${API}*`, async (route) => {
    requests.push(route.request().url());
    await fulfill(route, 200, contractPage());
  });
  await page.goto(PAGE);
  await expect(page.getByText("Resource ID: res-e2e-a")).toBeVisible();
  // #263 / DD-AF-022 v2: the hub has no name — the local-mode read omits
  // cluster_id entirely (never `cluster_id=local`, which would be ordinary
  // fleet routing after kubernaut#2796).
  expect(requests[0]).toBe(new URL(requests[0]).origin + API);
  // Absence-of-selection: local rows link without a ?cluster= filter.
  await expect(page.getByRole("link", { name: "Open resource api" })).toHaveAttribute("href", "/resources/res-e2e-a");
  await expect(page.getByText(/Cluster filter:/)).toHaveCount(0);
});

test("drills in to the hub detail without a cluster context in local mode", async ({ page }) => {
  await page.route(`**${API}`, (route) => fulfill(route, 200, contractPage()));
  await page.route(`**${API}/res-e2e-a`, (route) => fulfill(route, 200, contractResource()));
  await page.goto(PAGE);
  await page.getByRole("link", { name: "Open resource api" }).click();
  await expect(page.getByRole("heading", { name: "Resource detail", level: 1 })).toBeVisible();
  await expect(page.getByText("Resource ID: res-e2e-a")).toBeVisible();
  // Back through the screen's own link keeps the hub context (no filter).
  await page.getByRole("link", { name: "Back to managed resources" }).click();
  await expect(page.getByRole("heading", { name: "Managed resources", level: 1 })).toBeVisible();
});

test("pages forward only through the server-issued cursor", async ({ page }) => {
  const requests: string[] = [];
  await page.route(`**${API}*`, async (route) => {
    requests.push(route.request().url());
    const cursor = new URL(route.request().url()).searchParams.get("cursor");
    await fulfill(route, 200, cursor === null
      ? contractPage()
      : contractPage({ items: [contractResource({ id: "res-e2e-c", name: "worker" })], next_cursor: undefined }));
  });
  await page.goto(PAGE);
  await expect(page.getByText("Resource ID: res-e2e-a")).toBeVisible();
  await page.getByRole("button", { name: "Load more" }).click();
  await expect(page.getByText("Resource ID: res-e2e-c")).toBeVisible();
  // The continuation request carried the server cursor; the exhausted page removes the control.
  expect(requests[1]).toContain("cursor=9");
  await expect(page.getByRole("button", { name: "Load more" })).toHaveCount(0);
});

test("drills in to the exact record and back preserves the cluster filter", async ({ page }) => {
  // Fleet lane: FMC-served records carry the attributed cluster name (merged
  // #2796 shape) — not the hub's empty cluster_id.
  const fleetPage = contractPage();
  (fleetPage.items as Record<string, unknown>[]).forEach((item) => { item.cluster_id = "spoke-a"; });
  await page.route(`**${API}?*`, (route) => fulfill(route, 200, fleetPage));
  await page.route(`**${API}/res-e2e-a?*`, (route) => fulfill(route, 200, contractResource({ cluster_id: "spoke-a" })));
  const FLEET_PAGE = "/e2e/console-foundation/fixture.html?view=resources&topology=fleet&cluster=spoke-a";
  await page.goto(FLEET_PAGE);
  await expect(page.getByText("Cluster filter: spoke-a")).toBeVisible();
  await page.getByRole("link", { name: "Open resource api" }).click();
  await expect(page.getByRole("heading", { name: "Resource detail", level: 1 })).toBeVisible();
  await expect(page.getByText("Resource ID: res-e2e-a")).toBeVisible();
  // Back through the screen's own link preserves the cluster filter.
  await page.getByRole("link", { name: "Back to managed resources (spoke-a)" }).click();
  await expect(page.getByRole("heading", { name: "Managed resources", level: 1 })).toBeVisible();
  await expect(page.getByText("Cluster filter: spoke-a")).toBeVisible();
});

test("maps the typed fail-closed errors to their honest read states", async ({ page }) => {
  // 403 forbidden: server-authoritative denial (AC-6).
  await page.route(`**${API}*`, (route) => fulfill(route, 403, { state: "forbidden", message: "Capability not granted.", request_id: "r-1" }));
  await page.goto(PAGE);
  await expect(page.getByText(/Access denied/)).toBeVisible();
  await expect(page.getByText(/Resource ID:/)).toHaveCount(0);

  // 503 unavailable: explicit user retry, no fixture fallback.
  await page.route(`**${API}*`, (route) => fulfill(route, 503, { state: "unavailable", message: "Inventory source unavailable.", request_id: "r-2" }));
  await page.goto(PAGE);
  await expect(page.getByText(/Unavailable/)).toBeVisible();
  await expect(page.getByRole("button", { name: "Retry Managed-resource read" })).toBeVisible();
  await expect(page.getByText(/Resource ID:|res-fixture/)).toHaveCount(0);

  // Detail 404 on the hub (no cluster context, local topology): absent or
  // denied — never another record or the list.
  await page.route(`**${API}/res-x`, (route) => fulfill(route, 404, { state: "not_found", message: "Resource not found or out of scope.", request_id: "r-3" }));
  await page.goto(`${PAGE}&resourceId=res-x`);
  await expect(page.getByText(/Missing or out of scope/)).toBeVisible();
  await expect(page.getByText(/Resource ID:/)).toHaveCount(0);
});

test("requires an explicit cluster filter in fleet mode, issuing no request", async ({ page }) => {
  const requests: string[] = [];
  await page.route("**/api/**", async (route) => {
    requests.push(route.request().url());
    await fulfill(route, 200, contractPage());
  });
  await page.goto("/e2e/console-foundation/fixture.html?view=resources&topology=fleet");
  await expect(page.getByText(/A cluster filter is required for the managed-resource read\./)).toBeVisible();
  await expect(page.getByText(/Resource ID:/)).toHaveCount(0);
  expect(requests).toHaveLength(0);
});
