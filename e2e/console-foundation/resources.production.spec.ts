import { expect, test, type Route } from "@playwright/test";

// Cross-stack validation for #172/#173 against the real standalone app
// (production entrypoint, real ConsoleApp routing, the
// createManagedResourcesRead/createPolicyScopeRead wiring). The standalone
// default topology is honestly unknown (no authoritative deployment-mode
// source is wired into the browser yet — #168; the serving charts own the
// mode), so the real-app assertions here prove the fail-closed gate: unknown
// topology never silently becomes local, no /api request is issued, and no
// fixture data is presented. The live contract-mapped reads (local/fleet
// topology) are exercised cross-stack in resources.spec.ts and
// policy-scope.spec.ts through the same components and adapters in the
// source-only fixture lane; deployed-stack validation runs in the live lane
// (#215).

const RESOURCES_API = "/api/v1/console/inventory/managed-resources";
const POLICY_SCOPE_API = "/api/v1/console/policies/scope";

const fulfill = (route: Route, status: number, body: unknown) =>
  route.fulfill({ status, contentType: "application/json", body: JSON.stringify(body) });

test.beforeEach(({ page }) => {
  // This lane must never reach a real service: every /api request is routed.
  page.route("**/api/**", (route) => fulfill(route, 503, { state: "unavailable", message: "unrouted" }));
});

test("managed resources fails closed on unknown topology without issuing a request", async ({ page }) => {
  const requests: string[] = [];
  await page.route("**/api/**", async (route) => {
    requests.push(route.request().url());
    await fulfill(route, 200, { state: "success" });
  });
  await page.goto("/resources");
  await expect(page.getByRole("heading", { name: "Managed resources", level: 1 })).toBeVisible();
  await expect(page.getByText(/Topology unknown; the managed-resource read is not available\./)).toBeVisible();
  await expect(page.getByText(/Resource ID:/)).toHaveCount(0);
  // Never fixture data, never a silent local default.
  await expect(page.getByText(/res-fixture|fixture-scope-a/)).toHaveCount(0);
  expect(requests).toHaveLength(0);
});

test("scope policy fails closed on unknown topology without issuing a request", async ({ page }) => {
  const requests: string[] = [];
  await page.route("**/api/**", async (route) => {
    requests.push(route.request().url());
    await fulfill(route, 200, { state: "success" });
  });
  await page.goto("/policies/scope");
  await expect(page.getByRole("heading", { name: "Scope policy", level: 1 })).toBeVisible();
  await expect(page.getByText(/Topology unknown; the policy-scope read is not available\./)).toBeVisible();
  await expect(page.getByText(/Effective scope:/)).toHaveCount(0);
  expect(requests).toHaveLength(0);
});

test("the policies hub links the live reads and states the approval gap honestly", async ({ page }) => {
  await page.goto("/policies");
  await expect(page.getByRole("heading", { name: "Policies & audit", level: 1 })).toBeVisible();
  await expect(page.getByRole("link", { name: "Open scope policy" })).toHaveAttribute("href", "/policies/scope");
  await expect(page.getByRole("link", { name: "Open audit trail" })).toHaveAttribute("href", "/audit");
  await expect(page.getByText(/no upstream approval-policy read surface exists yet/i)).toBeVisible();
});

test("a direct-linked resource detail without a cluster context fails closed", async ({ page }) => {
  const requests: string[] = [];
  await page.route("**/api/**", async (route) => {
    requests.push(route.request().url());
    await fulfill(route, 200, { state: "success" });
  });
  await page.goto(`/resources/res-e2e-a`);
  await expect(page.getByText(/Topology unknown|cluster context is required/)).toBeVisible();
  await expect(page.getByText(/Resource ID:/)).toHaveCount(0);
  expect(requests.filter((url) => url.includes(RESOURCES_API) || url.includes(POLICY_SCOPE_API))).toHaveLength(0);
});
