import { expect, test, type Route } from "@playwright/test";

// Cross-stack validation for #114 / kubernaut#2749: the real standalone app
// (production entrypoint, real ConsoleApp routing, live audit containers and
// adapter) against contract-shaped API Frontend responses. The network is
// fully mocked at the frozen-contract surface — no real AF is available in
// this lane; the deployed-stack validation runs in the live lane.

const API = "/api/v1/console/audit/lifecycle";

const contractEvent = (overrides: Record<string, unknown> = {}): Record<string, unknown> => ({
  id: "evt-e2e-approval",
  version: "1.0",
  time: "2026-02-01T09:10:00Z",
  phase: "Approval",
  category: "approval",
  type: "approval.decided.event",
  action: "approval.decided",
  outcome: "approved",
  actor: { kind: "human", name: "e2e-operator" },
  acting_user: "e2e-operator",
  initiator: "e2e-initiator",
  reviewer: "e2e-operator",
  reason: "Recorded approval rationale",
  policy_ref: "approval-policy-hash",
  resource: "checkout",
  severity: "high",
  cluster_id: "e2e-cluster",
  namespace: "payments",
  legal_hold: true,
  retention_days: 365,
  ...overrides,
});

const contractPage = (overrides: Record<string, unknown> = {}): Record<string, unknown> => ({
  apiVersion: "console.kubernaut.ai/v1",
  kind: "AuditLifecycleList",
  state: "success",
  correlation_id: "corr-e2e-1",
  case_id: "case-e2e-1",
  completeness: "complete",
  truncated: false,
  retention: { min_retention_days: 90, has_legal_hold: true },
  paging: { total: 2, limit: 200, offset: 0, has_more: false, next_cursor: "" },
  events: [contractEvent()],
  ...overrides,
});

const fulfill = (route: Route, status: number, body: unknown) =>
  route.fulfill({ status, contentType: "application/json", body: JSON.stringify(body) });

test.beforeEach(({ page }) => {
  // This lane must never reach a real service: every /api request is routed.
  page.route("**/api/**", (route) => fulfill(route, 503, { state: "unavailable", message: "unrouted" }));
});

test("reconstructs a lifecycle by correlation ID from the frozen contract (BR-AUDIT-005, AU-3)", async ({ page }) => {
  await page.route(`**${API}?*`, (route) => {
    expect(route.request().url()).toContain("correlation_id=corr-e2e-1");
    expect(route.request().url()).toContain("limit=200");
    return fulfill(route, 200, contractPage());
  });
  await page.goto("/audit");
  await expect(page.getByRole("heading", { name: "Audit trail" })).toBeVisible();
  await page.getByLabel("Query by correlation ID").fill("corr-e2e-1");
  await page.getByRole("button", { name: "Read lifecycle" }).click();
  await expect(page.getByText("Event ID: evt-e2e-approval")).toBeVisible();
  await expect(page.getByText("Phase: Approval")).toBeVisible();
  await expect(page.getByText("Actor kind: human")).toBeVisible();
  await expect(page.getByText("Actor: e2e-operator")).toBeVisible();
  await expect(page.getByText("Retention: Minimum 90 days, legal hold")).toBeVisible();
  // Detail drill-in and scoped return, preserving the correlation.
  await page.getByRole("link", { name: "Open event evt-e2e-approval" }).click();
  await expect(page.getByRole("heading", { name: "Audit event" })).toBeVisible();
  await expect(page.getByText("Initiator: e2e-initiator")).toBeVisible();
  await expect(page.getByText("Reason: Recorded approval rationale")).toBeVisible();
  await expect(page.getByRole("link", { name: "Back to audit trail" })).toHaveAttribute(
    "href",
    "/audit?correlation=corr-e2e-1",
  );
});

test("maps the state-only 404 not_found envelope to missing (fail-closed)", async ({ page }) => {
  await page.route(`**${API}?*`, (route) =>
    fulfill(route, 404, { state: "not_found", request_id: "req-e2e", message: "no audit lifecycle found for the correlation id" }));
  await page.goto("/audit");
  await page.getByLabel("Query by correlation ID").fill("corr-e2e-missing");
  await page.getByRole("button", { name: "Read lifecycle" }).click();
  await expect(page.getByText(/Missing or out of scope/)).toBeVisible();
  await expect(page.getByText(/Event ID:/)).not.toBeVisible();
});

test("maps the 403 forbidden envelope to access denied (AC-6, server-authoritative)", async ({ page }) => {
  await page.route(`**${API}?*`, (route) =>
    fulfill(route, 403, { state: "forbidden", request_id: "req-e2e", message: "capability denied" }));
  await page.goto("/audit");
  await page.getByLabel("Query by correlation ID").fill("corr-e2e-1");
  await page.getByRole("button", { name: "Read lifecycle" }).click();
  await expect(page.getByText(/Access denied/)).toBeVisible();
  await expect(page.getByText(/Event ID:/)).not.toBeVisible();
});

test("pages through Load more and refuses to append a drifted page (honest paging)", async ({ page }) => {
  let call = 0;
  // #397 (short-page stop rule): a legitimate continuation requires a FULL
  // first page — a short page with has_more:true is the defensive-stop case
  // (the production-lane twin of the vitest fixture correction; the stop
  // rule is pinned by audit-followup.production.spec.ts).
  const fullEvents = Array.from({ length: 200 }, (_, i) => contractEvent({ id: `evt-e2e-full-${i}`, time: "2026-02-01T09:15:00Z" }));
  await page.route(`**${API}?*`, (route) => {
    call += 1;
    if (call === 1) {
      return fulfill(route, 200, contractPage({
        state: "partial",
        completeness: "partial",
        truncated: true,
        paging: { total: 201, limit: 200, offset: 0, has_more: true, next_cursor: "1" },
        events: fullEvents,
      }));
    }
    // Second page reports a changed total: the frozen drift signal.
    return fulfill(route, 200, contractPage({
      events: [contractEvent({ id: "evt-e2e-drifted", time: "2026-02-01T09:20:00Z" })],
      paging: { total: 202, limit: 200, offset: 200, has_more: false, next_cursor: "" },
    }));
  });
  await page.goto("/audit");
  await page.getByLabel("Query by correlation ID").fill("corr-e2e-1");
  await page.getByRole("button", { name: "Read lifecycle" }).click();
  await expect(page.getByText(/Partial/)).toBeVisible();
  await page.getByRole("button", { name: "Load more events" }).click();
  await expect(page.getByText(/record count changed while paging/)).toBeVisible();
  await expect(page.getByText("Event ID: evt-e2e-full-0")).toBeVisible();
  await expect(page.getByText("Event ID: evt-e2e-drifted")).not.toBeVisible();
});

test("renders an undeployed endpoint (non-contract 404) as unavailable, never as missing", async ({ page }) => {
  await page.route(`**${API}?*`, (route) =>
    route.fulfill({ status: 404, contentType: "text/html", body: "<html>not found</html>" }));
  await page.goto("/audit");
  await page.getByLabel("Query by correlation ID").fill("corr-e2e-1");
  await page.getByRole("button", { name: "Read lifecycle" }).click();
  await expect(page.getByText(/not available in this deployment/)).toBeVisible();
  await expect(page.getByText(/Event ID:/)).not.toBeVisible();
});
