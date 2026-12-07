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

test("the policies hub links the live reads including the policy context", async ({ page }) => {
  await page.goto("/policies");
  await expect(page.getByRole("heading", { name: "Policies & audit", level: 1 })).toBeVisible();
  await expect(page.getByRole("link", { name: "Open scope policy" })).toHaveAttribute("href", "/policies/scope");
  await expect(page.getByRole("link", { name: "Open audit trail" })).toHaveAttribute("href", "/audit");
  await expect(page.getByRole("heading", { name: "Policy context", level: 2 })).toBeVisible();
  // #173: the kubernaut#2772 read is wired in the host, so the card links
  // the live destination instead of naming an upstream gap.
  await expect(page.getByRole("link", { name: "Open policy context" })).toHaveAttribute("href", "/policies/context");
  await expect(page.getByText(/is not wired in this host/i)).toHaveCount(0);
});

test("a served deploymentMode flips the topology gate and issues the live read with no cluster_id", async ({ page }) => {
  // #226: a chart-templated runtime config carrying deploymentMode reaches
  // the browser before the app boots. #263 / DD-AF-022 v2: local mode reads
  // the hub directly — the request carries NO cluster_id parameter (the hub
  // has no name; `cluster_id=local` would be ordinary fleet routing after
  // kubernaut#2796 and fail closed).
  const requests: string[] = [];
  await page.addInitScript(() => {
    window.__KUBERNAUT_CONFIG__ = { deploymentMode: "local" };
  });
  await page.route(`**${RESOURCES_API}`, async (route) => {
    requests.push(route.request().url());
    await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({
      state: "success",
      observed_at: "2026-12-02T12:00:00Z",
      freshness: { state: "fresh", as_of: "2026-12-02T12:00:00Z" },
      completeness: "complete",
      items: [{
        id: "res-e2e-a", cluster_id: "spoke-a", group: "apps", version: "v1", kind: "Deployment",
        name: "api", namespace: "prod",
        scope: { included: true, resource_label: "true", namespace_label: "true", source: "resource-label", cluster_scoped: false },
      }],
    }) });
  });
  await page.goto("/resources");
  await expect(page.getByText("Resource ID: res-e2e-a")).toBeVisible();
  // The live read addressed the hub: no cluster_id anywhere in the query
  // (every issued request, StrictMode remounts included).
  expect(requests.length).toBeGreaterThanOrEqual(1);
  for (const url of requests) {
    expect(new URL(url).searchParams.has("cluster_id")).toBe(false);
  }
  // Local mode hides the unnecessary cluster filter line (N04/design contract).
  await expect(page.getByText(/Cluster filter:/)).toHaveCount(0);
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
