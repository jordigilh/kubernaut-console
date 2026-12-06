import { expect, test, type Route } from "@playwright/test";

// Cross-stack live-read validation for #234 / kubernaut#2772 in the
// source-only fixture lane: the production PolicyContextPage and its live
// createPolicyContextRead adapter against contract-shaped mocked responses
// (camelCase PolicyContextPage envelope with the pinned source const and
// exactly two engines). The real-app behavior (capability denial, malformed
// envelopes) is covered cross-stack here; deployed-stack validation runs in
// the live lane (#215 family).

const API = "/api/v1/console/policies/context";
const PAGE = "/e2e/console-foundation/fixture.html?view=policy-context";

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
  recentEvaluations: [{ source: "AIAnalysis", observedAt: "2026-12-01T10:00:00Z", policyHash: `sha256:${"0".repeat(64)}`, matchedRules: ["low-confidence"], decision: "manual-review", caseId: "rr-e2e-1", caseLink: "/api/v1/console/audit/rr-e2e-1" }],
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
  sourceTruncated: true,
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
  page.route("**/api/**", (route) => fulfill(route, 503, { state: "unavailable", message: "unrouted" }));
});

test("renders the two-engine projection from the frozen contract", async ({ page }) => {
  await page.route(`**${API}`, (route) => fulfill(route, 200, contractPage()));
  await page.goto(PAGE);
  await expect(page.getByRole("heading", { name: "Policy context", level: 1 })).toBeVisible();
  // The read is issued as a bare GET with no query parameters.
  await expect(page.getByText("Engine health: Healthy")).toBeVisible();
  await expect(page.getByText("Engine health: Unknown")).toBeVisible();
  await expect(page.getByText("Health source: not-recorded")).toBeVisible();
  await expect(page.getByText(new RegExp(`Loaded revision: sha256:0{64}`))).toBeVisible();
  // Threshold displays as value + unit only; the wire constant never appears.
  await expect(page.getByText("Threshold: 0.8 · confidence")).toBeVisible();
  await expect(page.getByText(/Updated: 2026-12-01T08:00:00Z \(ConfigMap managedFields\)/)).toBeVisible();
  await expect(page.getByText("Source: policy-context read · Observed: 2026-12-02T12:00:00Z")).toBeVisible();
  await expect(page.getByText("Freshness: fresh (as of 2026-12-02T12:00:00Z) · Completeness: complete")).toBeVisible();
});

test("keeps recorded decisions separate from deployed policy and links cases through the console route", async ({ page }) => {
  await page.route(`**${API}`, (route) => fulfill(route, 200, contractPage()));
  await page.goto(PAGE);
  const caseLink = page.getByRole("link", { name: "Case rr-e2e-1" });
  await expect(caseLink).toHaveAttribute("href", "/investigations/case/rr-e2e-1");
  // The server-supplied link is displayed as provenance, never fetched.
  await expect(page.getByText(/Authorized case link: \/api\/v1\/console\/audit\/rr-e2e-1/)).toBeVisible();
  await expect(page.getByText(/Historical evaluation is recorded evidence, not the deployed policy\./)).toBeVisible();
});

test("renders the Rego source read-only behind capped disclosures", async ({ page }) => {
  await page.route(`**${API}`, (route) => fulfill(route, 200, contractPage()));
  await page.goto(PAGE);
  await expect(page.getByText("View policy source · AIAnalysis (approval.rego)")).toBeVisible();
  await expect(page.getByText("View policy source · SignalProcessing (policy.rego)")).toBeVisible();
  await expect(page.getByText(/No policy test\/edit\/deploy\./)).toHaveCount(2);
  // The truncation marker lives inside the closed disclosure; opening it
  // must reveal the honest cap statement.
  await page.getByText("View policy source · SignalProcessing (policy.rego)").click();
  await expect(page.getByText(/The stored Rego source was cut by the server disclosure cap\./)).toBeVisible();
});

test("maps the typed fail-closed errors to their honest read states", async ({ page }) => {
  // A capability denial (console-reader without kubernaut_read_policy_context).
  await page.route(`**${API}`, (route) => fulfill(route, 403, { state: "forbidden", message: "capability denied", request_id: "r-1" }));
  await page.goto(PAGE);
  await expect(page.getByText(/Access denied/)).toBeVisible();
  await expect(page.getByText(/Engine health:/)).toHaveCount(0);

  await page.route(`**${API}`, (route) => fulfill(route, 503, { state: "unavailable", message: "policy source unavailable", request_id: "r-2" }));
  await page.goto(PAGE);
  await expect(page.getByText(/Unavailable/)).toBeVisible();
  await expect(page.getByRole("button", { name: "Retry Policy-context read" })).toBeVisible();

  // A camelCase envelope with the wrong kind is not this contract: fail closed.
  await page.route(`**${API}`, (route) => fulfill(route, 200, contractPage({ kind: "PolicyScopeList" })));
  await page.goto(PAGE);
  await expect(page.getByText(/invalid response/)).toBeVisible();
  await expect(page.getByText(/Engine health:/)).toHaveCount(0);

  // An empty-declared projection is not engine data; nothing is synthesized.
  await page.route(`**${API}`, (route) => fulfill(route, 200, contractPage({ state: "empty" })));
  await page.goto(PAGE);
  await expect(page.getByText(/No results/)).toBeVisible();
  await expect(page.getByText(/Engine health:/)).toHaveCount(0);
});

test("issues the read as a bare GET with no query parameters or cluster scope", async ({ page }) => {
  const requests: string[] = [];
  await page.route("**/api/**", async (route) => {
    requests.push(`${route.request().method()} ${route.request().url()}`);
    await fulfill(route, 200, contractPage());
  });
  await page.goto(PAGE);
  await expect(page.getByText("Engine health: Healthy")).toBeVisible();
  expect(requests).toHaveLength(1);
  expect(requests[0]).toBe(`GET ${new URL(API, page.url()).origin}${API}`);
});
