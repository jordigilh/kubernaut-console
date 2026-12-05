import { expect, test, type Route } from "@playwright/test";

// Cross-stack validation for #173 policy-context views against the real
// standalone app (production entrypoint, real ConsoleApp routing, the
// createPolicyContextRead wiring). This lane must never reach a real
// service: every /api request is routed. The read is parameterless and has
// no topology gate, so the assertions prove the fail-closed state mapping of
// the frozen kubernaut#2772 contract (403 ⇒ forbidden, 503 ⇒ unavailable)
// and the #233 old-URL hard 404. Happy-path contract mapping is covered by
// the unit adapter matrix; deployed-stack validation runs in the live lane
// (#215).

const POLICY_CONTEXT_API = "/api/v1/console/policies/context";

const fulfill = (route: Route, status: number, body: unknown) =>
  route.fulfill({ status, contentType: "application/json", body: JSON.stringify(body) });

test.beforeEach(({ page }) => {
  page.route("**/api/**", (route) => fulfill(route, 503, { state: "unavailable", message: "unrouted" }));
});

test("policy context fails closed to unavailable when the source is down, with an explicit retry", async ({ page }) => {
  await page.route(`**${POLICY_CONTEXT_API}`, (route) => fulfill(route, 503, { state: "unavailable", message: "policy source unavailable" }));
  await page.goto("/policies/context");
  await expect(page.getByRole("heading", { name: "Policy context", level: 1 })).toBeVisible();
  await expect(page.getByText(/Policy-context read: Unavailable/i)).toBeVisible();
  await expect(page.getByText(/policy source unavailable/i)).toBeVisible();
  await expect(page.getByRole("button", { name: /Retry Policy-context read/i })).toBeVisible();
  // No engine data leaks through a failed read.
  await expect(page.getByText(/Configuration reference:/i)).toHaveCount(0);
});

test("policy context maps a capability denial to the honest forbidden state", async ({ page }) => {
  await page.route(`**${POLICY_CONTEXT_API}`, (route) => fulfill(route, 403, { state: "forbidden", message: "capability denied" }));
  await page.goto("/policies/context");
  await expect(page.getByText(/Policy-context read: Access denied/i)).toBeVisible();
  await expect(page.getByText(/capability denied/i)).toBeVisible();
  // Deny-by-default: no retry affordance on a denied read.
  await expect(page.getByRole("button", { name: /Retry Policy-context read/i })).toHaveCount(0);
});

test("policy context renders the frozen two-engine projection with read-only disclosures", async ({ page }) => {
  const requestUrls: string[] = [];
  page.on("request", (request) => {
    if (request.url().includes(POLICY_CONTEXT_API)) requestUrls.push(request.url());
  });
  const revision = `sha256:${"a".repeat(64)}`;
  await page.route(`**${POLICY_CONTEXT_API}`, (route) => fulfill(route, 200, {
    apiVersion: "console.kubernaut.ai/v1",
    kind: "PolicyContext",
    state: "success",
    source: "policy-configmaps",
    observedAt: "2026-12-05T12:00:00Z",
    freshness: { state: "fresh", as_of: "2026-12-05T12:00:00Z" },
    completeness: "complete",
    engines: [
      {
        type: "aiAnalysis",
        configMapName: "kubernaut-policies",
        configMapKey: "approval.rego",
        revision,
        revisionSource: "configMap-content",
        updatedAt: "2026-12-04T08:00:00Z",
        updatedAtSource: "managedFields",
        threshold: { value: 0.8, source: "runtime-config", kind: "rego-approval" },
        health: { status: "healthy", source: "status.approval", observedAt: "2026-12-05T11:00:00Z" },
        source: "package main\n",
        sourceTruncated: false,
        recentEvaluations: [{ source: "AIAnalysis", observedAt: "2026-12-05T10:00:00Z", policyHash: revision, matchedRules: ["allow"], decision: "auto-execute", caseId: "rr-e2e-01", caseLink: "/api/v1/console/audit/lifecycle?correlation_id=rr-e2e-01" }],
      },
      {
        type: "signalProcessing",
        configMapName: "kubernaut-policies",
        configMapKey: "policy.rego",
        revision,
        revisionSource: "configMap-content",
        health: { status: "unknown", source: "not-recorded" },
        source: "package main\n",
        sourceTruncated: false,
        recentEvaluations: [],
      },
    ],
  }));
  await page.goto("/policies/context");
  await expect(page.getByRole("heading", { name: /AIAnalysis \(approval\.rego\)/i, level: 2 })).toBeVisible();
  await expect(page.getByRole("heading", { name: /SignalProcessing \(policy\.rego\)/i, level: 2 })).toBeVisible();
  await expect(page.getByText("Threshold: 0.80 · confidence")).toBeVisible();
  await expect(page.getByText(/Health: unknown — never treated as healthy/i)).toBeVisible();
  // Least-privilege case link: navigates the console audit route, never the
  // raw server link.
  const caseLink = page.getByRole("link", { name: "rr-e2e-01" });
  await expect(caseLink).toHaveAttribute("href", "/audit?correlation=rr-e2e-01");
  await expect(page.getByText(/Visibility is scoped by the policy-context capability, not per user/i)).toBeVisible();
  // The read is a bare GET: the frozen contract rejects any query parameter,
  // so the client must never send one. (The dev-server lane may double-fire
  // the mount effect under StrictMode; only the request shape is pinned.)
  expect(requestUrls.length).toBeGreaterThan(0);
  for (const url of requestUrls) expect(url).not.toContain("?");
});

test("the retired /policies/approval URL fails closed with a hard 404 (#233)", async ({ page }) => {
  await page.goto("/policies/approval");
  await expect(page.getByRole("heading", { name: "Console route not found" })).toBeVisible();
  // No redirect happened and no read fired.
  await expect(page).toHaveURL(/\/policies\/approval$/);
});
