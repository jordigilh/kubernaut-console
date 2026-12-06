import { expect, test, type Route } from "@playwright/test";

// Cross-stack live-read validation for the #173/#234 policy-context views
// in the source-only fixture lane: the production PolicyContextScreen and
// its live createPolicyContextRead adapter against contract-shaped mocked
// responses (camelCase PolicyContextPage envelope with the pinned source
// const and exactly two engines). The production-lane fail-closed mappings
// and the #233 old-URL hard 404 are covered by
// policy-context.production.spec.ts; deployed-stack validation runs in the
// live lane (#215).

const API = "/api/v1/console/policies/context";
const PAGE = "/e2e/console-foundation/fixture.html?view=policy-context";

const RFC3339 = "2026-12-05T12:00:00Z";
const AI_REVISION = `sha256:${"a".repeat(64)}`;
const SP_REVISION = `sha256:${"b".repeat(64)}`;

const engine = (type: "aiAnalysis" | "signalProcessing", overrides: Record<string, unknown> = {}): Record<string, unknown> => {
  const base: Record<string, unknown> = {
    type,
    configMapName: "kubernaut-policies",
    configMapKey: type === "aiAnalysis" ? "approval.rego" : "policy.rego",
    revision: type === "aiAnalysis" ? AI_REVISION : SP_REVISION,
    revisionSource: "configMap-content",
    updatedAt: RFC3339,
    updatedAtSource: "managedFields",
    health: { status: type === "aiAnalysis" ? "degraded" : "unknown", source: type === "aiAnalysis" ? "status.approval" : "not-recorded" },
    source: `package ${type === "aiAnalysis" ? "kubernaut.approval" : "kubernaut.signalprocessing"}\n`,
    sourceTruncated: type === "signalProcessing",
    recentEvaluations: type === "aiAnalysis"
      ? [{ source: "AIAnalysis", observedAt: RFC3339, policyHash: AI_REVISION, matchedRules: ["low-confidence"], decision: "manual-review", caseId: "rr-e2e-1", caseLink: "/api/v1/console/audit/lifecycle?correlation_id=rr-e2e-1" }]
      : [],
  };
  if (type === "aiAnalysis") base.threshold = { value: 0.8, source: "runtime-config", kind: "rego-approval" };
  return { ...base, ...overrides };
};

const contractPage = (overrides: Record<string, unknown> = {}): Record<string, unknown> => ({
  apiVersion: "console.kubernaut.ai/v1",
  kind: "PolicyContext",
  state: "success",
  source: "policy-configmaps",
  observedAt: RFC3339,
  freshness: { state: "fresh", as_of: RFC3339 },
  completeness: "complete",
  engines: [engine("aiAnalysis"), engine("signalProcessing")],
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
  // Health per BR-AI-014 with provenance; unknown never coerced to healthy.
  await expect(page.getByText("Health: degraded")).toBeVisible();
  await expect(page.getByText("Health: unknown — never treated as healthy")).toBeVisible();
  await expect(page.getByText("Health source: not-recorded")).toBeVisible();
  await expect(page.getByText(`ConfigMap revision: ${AI_REVISION}`)).toBeVisible();
  // Threshold renders as value + unit only; the wire constants stay off-screen.
  await expect(page.getByText("Threshold: 0.8 · confidence")).toBeVisible();
  await expect(page.getByText("Threshold: Not applicable — this engine has no approval threshold.")).toBeVisible();
  await expect(page.getByText(/runtime-config/)).toHaveCount(0);
  await expect(page.getByText(`Updated: ${RFC3339} (source: managedFields)`)).toHaveCount(2);
  await expect(page.getByText("Source: policy-configmaps · Observed: " + RFC3339)).toBeVisible();
  await expect(page.getByText(`Freshness: fresh (as of ${RFC3339}) · Completeness: complete`)).toBeVisible();
});

test("keeps recorded decisions separate from deployed policy and links cases through the console audit route", async ({ page }) => {
  await page.route(`**${API}`, (route) => fulfill(route, 200, contractPage()));
  await page.goto(PAGE);
  const caseLink = page.getByRole("link", { name: "rr-e2e-1" });
  await expect(caseLink).toHaveAttribute("href", "/audit?correlation=rr-e2e-1");
  // The server-supplied link is displayed as provenance, not fetched.
  await expect(page.getByText(/Authorized case link: \/api\/v1\/console\/audit\/lifecycle\?correlation_id=rr-e2e-1/)).toBeVisible();
  await expect(page.getByText(/Historical evaluation is recorded evidence, not the deployed policy\./)).toBeVisible();
  await expect(page.getByText("Matched rules: low-confidence")).toBeVisible();
});

test("renders the Rego source read-only behind capped disclosures", async ({ page }) => {
  await page.route(`**${API}`, (route) => fulfill(route, 200, contractPage()));
  await page.goto(PAGE);
  await expect(page.getByRole("heading", { name: "AIAnalysis (approval.rego)", level: 2 })).toBeVisible();
  await expect(page.getByRole("heading", { name: "SignalProcessing (policy.rego)", level: 2 })).toBeVisible();
  await expect(page.getByText("Show policy source (read-only)")).toHaveCount(2);
  await expect(page.getByText(/Policy source is read-only; no test, edit or deploy exists on this screen\./)).toHaveCount(2);
  // The truncation marker lives inside the closed disclosure; opening it
  // must reveal the honest cap statement.
  await page.locator("[data-engine='signalProcessing'] summary").click();
  await expect(page.getByText(/The stored policy source is longer than the disclosure cap; this view is truncated\./)).toBeVisible();
});

test("maps the typed fail-closed errors to their honest read states", async ({ page }) => {
  // A capability denial (console-reader without kubernaut_read_policy_context).
  await page.route(`**${API}`, (route) => fulfill(route, 403, { state: "forbidden", message: "capability denied", request_id: "r-1" }));
  await page.goto(PAGE);
  await expect(page.getByText(/Access denied/)).toBeVisible();
  await expect(page.getByText(/capability denied/)).toBeVisible();
  await expect(page.getByText(/Configuration reference:/)).toHaveCount(0);

  await page.route(`**${API}`, (route) => fulfill(route, 503, { state: "unavailable", message: "policy source unavailable", request_id: "r-2" }));
  await page.goto(PAGE);
  await expect(page.getByText(/Unavailable/)).toBeVisible();
  await expect(page.getByRole("button", { name: /Retry Policy-context read/ })).toBeVisible();

  // A camelCase envelope with the wrong kind is not this contract: fail closed.
  await page.route(`**${API}`, (route) => fulfill(route, 200, contractPage({ kind: "PolicyScopeList" })));
  await page.goto(PAGE);
  await expect(page.getByText(/invalid response/)).toBeVisible();
  await expect(page.getByText(/Configuration reference:/)).toHaveCount(0);

  // An empty-declared projection is not engine data; nothing is synthesized.
  await page.route(`**${API}`, (route) => fulfill(route, 200, contractPage({ state: "empty" })));
  await page.goto(PAGE);
  await expect(page.getByText(/No results/)).toBeVisible();
  await expect(page.getByText(/Configuration reference:/)).toHaveCount(0);

  // A server-declared state-only 200 body is believed about its own state.
  await page.route(`**${API}`, (route) => fulfill(route, 200, { apiVersion: "console.kubernaut.ai/v1", kind: "PolicyContext", source: "policy-configmaps", state: "forbidden" }));
  await page.goto(PAGE);
  await expect(page.getByText(/Access denied/)).toBeVisible();
  await expect(page.getByText(/Configuration reference:/)).toHaveCount(0);
});

test("issues the read as a bare GET with no query parameters or cluster scope", async ({ page }) => {
  const requests: string[] = [];
  await page.route("**/api/**", async (route) => {
    requests.push(`${route.request().method()} ${route.request().url()}`);
    await fulfill(route, 200, contractPage());
  });
  await page.goto(PAGE);
  await expect(page.getByText("Health: degraded")).toBeVisible();
  expect(requests).toHaveLength(1);
  expect(requests[0]).toBe(`GET ${new URL(API, page.url()).origin}${API}`);
});
