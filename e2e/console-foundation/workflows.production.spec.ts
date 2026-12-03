import { expect, test, type Route } from "@playwright/test";

// Cross-stack validation for #113 / kubernaut#2751 (merged as kubernaut#2752):
// the real standalone app (production entrypoint, real ConsoleApp routing,
// WorkflowsPage live mode and the createWorkflowsRead wiring) against
// contract-shaped API Frontend responses. The network is fully mocked at the
// frozen-contract surface — no real AF is available in this lane; the
// deployed-stack validation runs in the live lane (#217).
//
// This lane boots the app without VITE_LIVE_E2E_TOKEN, so the auth provider
// is ProxyAuthProvider (empty token): the honest assertion here is the
// oauth2-proxy shape — the live seam is proven by the request reaching the
// route mock at all, with no Authorization header the app never sets.
// Bearer-injection coverage lives at unit level (UT-CONSOLE-113-031); the
// token-bearing browser assertion belongs to the live lane (#215/#217).

const API = "/api/v1/console/workflows";

const contractRecord = (overrides: Record<string, unknown> = {}): Record<string, unknown> => ({
  id: "0f1e2d3c-1111-2222-3333-444455556666",
  version: "2.3.1",
  name: "Expand persistent volume claim",
  description: "Resize the bound claim",
  applicability: "StatefulSet with bound PVC",
  actionType: { name: "ExpandPersistentVolumeClaim", description: "Resize the bound claim" },
  status: "Active",
  createdAt: "2026-01-01T00:00:00Z",
  registeredAt: "2026-01-02T00:00:00Z",
  ...overrides,
});

const contractList = (overrides: Record<string, unknown> = {}): Record<string, unknown> => ({
  state: "ready",
  observedAt: "2026-12-02T12:00:00Z",
  completeness: "complete",
  items: [contractRecord()],
  ...overrides,
});

const contractDetail = (overrides: Record<string, unknown> = {}): Record<string, unknown> => ({
  state: "ready",
  observedAt: "2026-12-02T12:00:00Z",
  completeness: "complete",
  workflow: contractRecord(),
  ...overrides,
});

const fulfill = (route: Route, status: number, body: unknown) =>
  route.fulfill({ status, contentType: "application/json", body: JSON.stringify(body) });

test.beforeEach(async ({ page }) => {
  // This lane must never reach a real service: every /api request is routed.
  // Awaited so the catch-all is registered before the per-test routes (the
  // most recently registered route wins) and a rejected registration fails
  // the hook rather than escaping as an unhandled rejection.
  await page.route("**/api/**", (route) => fulfill(route, 503, { state: "unavailable", message: "unrouted" }));
});

test("renders the live workflow catalog through the wired read seam (oauth2-proxy shape)", async ({ page }) => {
  let requestArrivals = 0;
  let observedAuthorization: string | undefined;
  await page.route(`**${API}`, (route) => {
    requestArrivals += 1;
    observedAuthorization = route.request().headers().authorization;
    return fulfill(route, 200, contractList());
  });
  await page.goto("/workflows");
  await expect(page.getByRole("heading", { name: "Workflows", level: 1 })).toBeVisible();
  // Records render only with the read's authoritative provenance.
  await expect(page.getByText(/Source: Kubernaut workflow catalog read · Observed: 2026-12-02T12:00:00Z/)).toBeVisible();
  // Only now has the response been fulfilled and the route handler recorded
  // the request: the arrival is provable and the header check is about that
  // arrived request (oauth2-proxy mode — the app sets no Authorization
  // header it never had a token for).
  expect(requestArrivals).toBeGreaterThan(0);
  expect(observedAuthorization).toBeUndefined();
  await expect(page.getByText("Loaded workflow versions: 1")).toBeVisible();
  await expect(page.getByText("Expand persistent volume claim")).toBeVisible();
  await expect(page.getByText("ExpandPersistentVolumeClaim").first()).toBeVisible();
  // A catalog label is not health, and no operational control exists.
  await expect(page.getByRole("button", { name: /run|select|apply/i })).toHaveCount(0);
});

test("states a cursor-truncated page as partial without claiming incomplete data", async ({ page }) => {
  await page.route(`**${API}`, (route) => fulfill(route, 200, contractList({ nextCursor: "cursor-2" })));
  await page.goto("/workflows");
  await expect(page.getByText("Workflow catalog read: Partial")).toBeVisible();
  // The loaded records still render with their provenance; completeness stays
  // what the server declared (truncation is a paging signal, not a data claim).
  await expect(page.getByText("Loaded workflow versions: 1")).toBeVisible();
  await expect(page.getByText("Completeness: partial")).toHaveCount(0);
});

test("drills in to the exact content-hash record and keeps browser history semantics", async ({ page }) => {
  await page.route(`**${API}`, (route) => fulfill(route, 200, contractList()));
  await page.route(`**${API}/0f1e2d3c-1111-2222-3333-444455556666`, (route) => fulfill(route, 200, contractDetail()));
  await page.goto("/workflows");
  await page.getByRole("link", { name: "Open workflow 0f1e2d3c-1111-2222-3333-444455556666 version 2.3.1" }).click();
  await expect(page.getByRole("heading", { name: "Workflow detail", level: 1 })).toBeVisible();
  await expect(page.getByText("Workflow ID: 0f1e2d3c-1111-2222-3333-444455556666")).toBeVisible();
  await expect(page.getByText("Workflow version: 2.3.1")).toBeVisible();
  await page.goBack();
  await expect(page.getByRole("heading", { name: "Workflows", level: 1 })).toBeVisible();
});

test("maps the typed fail-closed errors to their honest read states", async ({ page }) => {
  // 403 forbidden: capability not granted (AC-6, server-authoritative).
  await page.route(`**${API}`, (route) => fulfill(route, 403, { state: "forbidden", message: "Capability not granted.", request_id: "r-1" }));
  await page.goto("/workflows");
  await expect(page.getByText("Workflow catalog read: Access denied")).toBeVisible();
  await expect(page.getByText("The workflow catalog read was denied (HTTP 403).")).toBeVisible();
  await expect(page.getByText("Loaded workflow versions:")).toHaveCount(0);

  // 404 on detail: never another record or the list.
  await page.route(`**${API}/0f1e2d3c-1111-2222-3333-444455556666`, (route) => fulfill(route, 404, { state: "not_found", message: "No workflow version matches.", request_id: "r-2" }));
  await page.goto("/workflows/0f1e2d3c-1111-2222-3333-444455556666");
  await expect(page.getByText("Workflow definition read: Missing or out of scope")).toBeVisible();
  await expect(page.getByText("Workflow ID:")).toHaveCount(0);

  // 503 unavailable (endpoint absent in a deployment): honest unavailable,
  // no fixture fallback and no records.
  await page.route(`**${API}`, (route) => fulfill(route, 503, { state: "unavailable", message: "Workflow catalog not wired in this deployment.", request_id: "r-3" }));
  await page.goto("/workflows");
  await expect(page.getByText("Workflow catalog read: Unavailable")).toBeVisible();
  await expect(page.getByText("The workflow catalog read is not available (HTTP 503).")).toBeVisible();
  await expect(page.getByText(/Expand persistent volume claim|Loaded workflow versions:/)).toHaveCount(0);
});
