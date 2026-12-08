import { expect, test, type Route } from "@playwright/test";

// Cross-stack live-read validation for #173 / kubernaut#2584 in the
// source-only fixture lane: the production PolicyScopePage and its live
// createPolicyScopeRead adapter against contract-shaped mocked responses
// (camelCase PolicyScopePage envelope). The real-app fail-closed behavior
// (unknown topology) is covered by resources.production.spec.ts.

const API = "/api/v1/console/policies/scope";
const PAGE = "/e2e/console-foundation/fixture.html?view=policy-scope&topology=local";

const contractItem = (overrides: Record<string, unknown> = {}): Record<string, unknown> => ({
  id: "scope-item-1",
  resource: {
    id: "res-e2e-a",
    // Merged #2796: hub-served records carry an empty cluster_id.
    cluster_id: "",
    group: "apps",
    version: "v1",
    kind: "Deployment",
    name: "api",
    namespace: "prod",
    scope: { included: true, resource_label: "true", namespace_label: "invalid", source: "resource-label", cluster_scoped: false },
  },
  currentPolicies: [{ type: "aiAnalysis", configMapName: "kubernaut-policy", configMapKey: "approval.rego", revision: `sha256:${"0".repeat(64)}`, threshold: { value: 0.85, source: "runtime-config", kind: "rego-approval" } }],
  historicalEvaluations: [{ source: "AIAnalysis", observedAt: "2026-12-01T10:00:00Z", policyHash: "sha256:abc", matchedRules: ["rule.a"], decision: "manual-review" }],
  inventoryLink: "/api/v1/console/inventory/managed-resources/res-e2e-a",
  ...overrides,
});

const contractPage = (overrides: Record<string, unknown> = {}): Record<string, unknown> => ({
  apiVersion: "console.kubernaut.ai/v1",
  kind: "PolicyScopeList",
  state: "success",
  observedAt: "2026-12-02T12:00:00Z",
  freshness: { state: "fresh", as_of: "2026-12-02T12:00:00Z" },
  completeness: "complete",
  items: [contractItem()],
  ...overrides,
});

const fulfill = (route: Route, status: number, body: unknown) =>
  route.fulfill({ status, contentType: "application/json", body: JSON.stringify(body) });

test.beforeEach(({ page }) => {
  page.route("**/api/**", (route) => fulfill(route, 503, { state: "unavailable", message: "unrouted" }));
});

test("renders server-derived precedence and provenance from the frozen contract", async ({ page }) => {
  const requests: string[] = [];
  await page.route(`**${API}*`, async (route) => {
    requests.push(route.request().url());
    await fulfill(route, 200, contractPage());
  });
  await page.goto(PAGE);
  await expect(page.getByRole("heading", { name: "Scope policy", level: 1 })).toBeVisible();
  await expect(page.getByText("Effective scope: Managed")).toBeVisible();
  // #263 / DD-AF-022 v2: local topology addresses the hub by omitting
  // cluster_id entirely — never `cluster_id=local`. Asserted after the
  // data-dependent wait above: read data visible ⇒ the request was
  // recorded (the route handler pushes before fulfilling).
  expect(requests[0]).toBe(new URL(PAGE, page.url()).origin + API);
  await expect(page.getByText("Scope source: resource-label")).toBeVisible();
  // A boolean alone is not provenance: the invalid namespace label is shown
  // as recorded, never coerced — and the inheritance effect stays unknown.
  await expect(page.getByText("Namespace label: invalid")).toBeVisible();
  await expect(page.getByText("Namespace inheritance: Unknown — namespace label invalid")).toBeVisible();
  // The threshold arrives as the PolicyThreshold object; its value renders.
  await expect(page.getByText(/Current threshold: 0.85 \(source: runtime-config\)/)).toBeVisible();
  await expect(page.getByText(/Current revision: sha256:0{64}/)).toBeVisible();
  await expect(page.getByText(/Policy hash: sha256:abc/)).toBeVisible();
  await expect(page.getByText(/Decision: manual-review/)).toBeVisible();
  await expect(page.getByText("Source: policy-scope read · Observed: 2026-12-02T12:00:00Z")).toBeVisible();
  // Historical evaluation is not deployed policy.
  await expect(page.getByText(/Historical evaluation is recorded evidence, not the deployed policy\./)).toBeVisible();
});

test("links the inventory through the console route, hub context carrying no cluster filter", async ({ page }) => {
  await page.route(`**${API}*`, (route) => fulfill(route, 200, contractPage()));
  await page.goto(PAGE);
  const link = page.getByRole("link", { name: "Open inventory record api" });
  await expect(link).toHaveAttribute("href", "/resources/res-e2e-a");
  // The server-supplied link is displayed as provenance, never fetched by the browser.
  await expect(page.getByText(/Authorized inventory link: \/api\/v1\/console\/inventory\/managed-resources\/res-e2e-a/)).toBeVisible();
});

test("maps the typed fail-closed errors to their honest read states", async ({ page }) => {
  await page.route(`**${API}*`, (route) => fulfill(route, 403, { state: "forbidden", message: "SAR denied.", request_id: "r-1" }));
  await page.goto(PAGE);
  await expect(page.getByText(/Access denied/)).toBeVisible();
  await expect(page.getByText(/Effective scope:/)).toHaveCount(0);

  await page.route(`**${API}*`, (route) => fulfill(route, 503, { state: "unavailable", message: "Source unavailable.", request_id: "r-2" }));
  await page.goto(PAGE);
  await expect(page.getByText(/Unavailable/)).toBeVisible();
  await expect(page.getByRole("button", { name: "Retry Policy-scope read" })).toBeVisible();

  // A camelCase envelope with the wrong kind is not this contract: fail closed.
  await page.route(`**${API}*`, (route) => fulfill(route, 200, contractPage({ kind: "PolicyScope" })));
  await page.goto(PAGE);
  await expect(page.getByText(/invalid response/)).toBeVisible();
  await expect(page.getByText(/Effective scope:/)).toHaveCount(0);
});

test("requires an explicit cluster filter in fleet mode, issuing no request", async ({ page }) => {
  const requests: string[] = [];
  await page.route("**/api/**", async (route) => {
    requests.push(route.request().url());
    await fulfill(route, 200, contractPage());
  });
  await page.goto("/e2e/console-foundation/fixture.html?view=policy-scope&topology=fleet");
  await expect(page.getByText(/A cluster filter is required for the policy-scope read\./)).toBeVisible();
  await expect(page.getByText(/Effective scope:/)).toHaveCount(0);
  expect(requests).toHaveLength(0);
});
