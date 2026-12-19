import { expect, test, type Route } from "@playwright/test";

// Cross-stack validation for kubernaut-console #381 (kubernaut #2833 / PR
// #2837, delivered at pin 008641737, now at pin 44c62c813): the real standalone app (production entrypoint,
// real ConsoleApp routing, the ExecutionsPage live block AND the distinctly
// qualified Reconstructed history section, the ExecutionHistoryDetailPage
// route and the createExecutionHistoryRead wiring) against contract-shaped
// API Frontend responses at the frozen-contract surface. The network is
// fully mocked — no real AF in this lane; deployed-stack validation runs in
// the live lane.
//
// This lane boots without VITE_LIVE_E2E_TOKEN (oauth2-proxy shape, no
// Authorization header), exactly like workflows.production.spec.ts: the
// live seam is proven by the request reaching the route mock at all.

const LIVE_API = "/api/v1/console/executions";
const HISTORY_API = "/api/v1/console/execution-history";

const observedAt = "2026-12-14T12:00:00Z";

const liveList = (): Record<string, unknown> => ({
  state: "success",
  source: "workflow-execution",
  observed_at: observedAt,
  freshness: { state: "fresh", as_of: observedAt },
  completeness: "complete",
  executions: [{
    id: "we-live-1",
    namespace: "kubernaut-system",
    workflow: { workflow_id: "wf-hash-1", workflow_name: "crashloop-rollback-v1", action_type: "RollbackDeployment", version: "1.0.0" },
    target: { resource: "Deployment/apps/api-server", cluster_id: "" },
    phase: "Completed",
  }],
  paging: { limit: 100, has_more: false },
});

const historyRow = (overrides: Record<string, unknown> = {}): Record<string, unknown> => ({
  id: "we-hist-1",
  namespace: "kubernaut-system",
  cluster_id: "cluster-a",
  correlation_id: "rr-1",
  workflow: { workflow_id: "wf-hash-1", workflow_name: "crashloop-rollback-v1", action_type: "RollbackDeployment", version: "1.0.0" },
  target: { resource: "Deployment/apps/api-server", cluster_id: "cluster-a" },
  phase: "Completed",
  phase_history: [{ phase: "Pending", timestamp: observedAt }, { phase: "Completed", previous_phase: "Pending", timestamp: observedAt }],
  started_at: observedAt,
  completed_at: observedAt,
  duration: "5m0s",
  missing_fields: ["current_spec_hash: requires live assessment"],
  completeness: "complete",
  ...overrides,
});

const historyList = (overrides: Record<string, unknown> = {}): Record<string, unknown> => ({
  state: "success",
  source: "workflow-execution-history",
  observed_at: observedAt,
  completeness: "complete",
  executions: [historyRow()],
  window: {
    tier1_window: "24h",
    tier2_window: "2160h",
    effective_window: "2160h",
    applied: true,
    events_truncated: false,
    identity_loss: false,
    since: "2026-11-15T12:00:00Z",
    until: observedAt,
  },
  paging: { limit: 50, has_more: false },
  ...overrides,
});

const historyDetail = (overrides: Record<string, unknown> = {}): Record<string, unknown> => ({
  state: "success",
  source: "workflow-execution-history",
  observed_at: observedAt,
  completeness: "complete",
  execution_id: "we-hist-1",
  execution: historyRow({
    verification: {
      lifecycle: { phase: "Completed", assessment_reason: "Full", completed_at: observedAt },
      application: { overall_phase: "Completed", outcome: "Remediated" },
      assessment: { assessment_reason: "Full", components: { health: { assessed: true, score: 1 } } },
      signal: { name: "alert-1", alert_resolved: true, active_count: 0 },
      recovery: { assessed: true, score: 1 },
    },
  }),
  missing_fields: ["effectiveness: DS reconstruction row carries no row-qualified effectiveness score"],
  ...overrides,
});

const fulfill = (route: Route, status: number, body: unknown) =>
  route.fulfill({ status, contentType: "application/json", body: JSON.stringify(body) });

test.beforeEach(async ({ page }) => {
  // This lane must never reach a real service: every /api request is routed.
  await page.route("**/api/**", (route) => fulfill(route, 503, { state: "unavailable", message: "unrouted" }));
});

test("renders the live and reconstructed dimensions separately qualified, never merged", async ({ page }) => {
  await page.route(`**${LIVE_API}`, (route) => fulfill(route, 200, liveList()));
  await page.route(`**${HISTORY_API}`, (route) => fulfill(route, 200, historyList()));
  await page.goto("/executions");
  await expect(page.getByRole("heading", { name: "Executions", level: 1 })).toBeVisible();
  await expect(page.getByRole("heading", { name: "Live executions", level: 2 })).toBeVisible();
  await expect(page.getByRole("heading", { name: /Reconstructed history/, level: 2 })).toBeVisible();
  // Each dimension renders its own rows with distinct action wording.
  await expect(page.getByText("Loaded executions: 1")).toBeVisible();
  await expect(page.getByText("Loaded reconstructed executions: 1")).toBeVisible();
  await expect(page.getByRole("button", { name: /Name lookup for live execution we-live-1/ })).toBeVisible();
  await expect(page.getByRole("link", { name: "Open reconstruction we-hist-1" })).toBeVisible();
  // The history dimension carries its own audit-sourced qualifier and the
  // reconstruction-time provenance, never the live "Observed" label.
  await expect(page.getByText(/Reconstructed from the DataStorage audit trail/)).toBeVisible();
  await expect(page.getByText(/Reconstructed at 2026-12-14T12:00:00Z — the opening page of the loaded set \(time of reconstruction, not observation\)/)).toBeVisible();
  await expect(page.getByText(/Source: workflow-execution-history/)).toHaveCount(0);
  // The AU-11 window echo renders from the served fields.
  await expect(page.getByText(/Effective window: tier1 24h · tier2 2160h · effective 2160h/)).toBeVisible();
});

test("links rows to the qualified detail address and drills in with browser history semantics", async ({ page }) => {
  await page.route(`**${LIVE_API}`, (route) => fulfill(route, 200, liveList()));
  await page.route(`**${HISTORY_API}`, (route) => fulfill(route, 200, historyList()));
  await page.route(`**${HISTORY_API}/we-hist-1**`, (route) => fulfill(route, 200, historyDetail()));
  await page.goto("/executions");
  const rowLink = page.getByRole("link", { name: "Open reconstruction we-hist-1" });
  await expect(rowLink).toHaveAttribute("href", "/executions/we-hist-1/history?correlationId=rr-1&clusterId=cluster-a&namespace=kubernaut-system");
  await rowLink.click();
  await expect(page.getByRole("heading", { name: "Reconstructed execution", level: 1 })).toBeVisible();
  await expect(page.getByText("Execution ID: we-hist-1")).toBeVisible();
  // The qualified row address reached the wire (the namesake hazard gate).
  // The reconstruction-time provenance and the reconstructed verification
  // dimensions render under their own qualified heading.
  await expect(page.getByText(/Reconstructed at 2026-12-14T12:00:00Z \(time of reconstruction, not observation\)/)).toBeVisible();
  await expect(page.getByText("Reconstructed verification dimensions (not the live verification read)")).toBeVisible();
  // A withheld score: the per-case marker renders and the absence note
  // names it (#2842 wire — an attached score renders as data instead).
  await expect(page.getByText(/effectiveness: DS reconstruction row carries no row-qualified effectiveness score/)).toBeVisible();
  await expect(page.getByText(/Effectiveness: not attached on this reconstruction — the absence is carried as the per-case missing_fields marker/)).toBeVisible();
  // The qualified cross-link into the live dimension is labeled a name-only
  // lookup and is the only bridge between the two.
  await expect(page.getByRole("link", { name: /Name lookup in the live executions for we-hist-1/ })).toBeVisible();
  await page.goBack();
  await expect(page.getByRole("heading", { name: "Executions", level: 1 })).toBeVisible();
});

test("renders an ATTACHED row-qualified effectiveness score end-to-end (#2842 wire: scored list row, continuation, qualified detail)", async ({ page }) => {
  // The version-skew rollback guard (CodeRabbit architecture finding on
  // this PR): a score-bearing list page AND a scored detail must render
  // through the real standalone app — a reader that cannot handle an
  // attached score would fail this whole page closed.
  const scoredRow = historyRow({
    id: "we-scored-1",
    verification: {
      lifecycle: { phase: "Completed", assessment_reason: "Full", completed_at: observedAt },
      effectiveness: { score: 0.85, assessment_status: "scored", computed_at: observedAt },
    },
  });
  await page.route(`**${LIVE_API}`, (route) => fulfill(route, 200, liveList()));
  await page.route(`**${HISTORY_API}`, (route) => fulfill(route, 200, historyList({
    executions: [scoredRow],
    // A scored row needs no continuation here; the next page adds a
    // second scored row through the DS cursor to prove the continuation
    // path also tolerates scores.
    paging: { limit: 50, has_more: true, next_cursor: "tok-score-1" },
  })));
  await page.route(`**${HISTORY_API}?*cursor=tok-score-1*`, (route) => fulfill(route, 200, historyList({
    executions: [historyRow({ id: "we-scored-2", verification: { effectiveness: { score: null } } })],
  })));
  await page.route(`**${HISTORY_API}/we-scored-1**`, (route) => fulfill(route, 200, historyDetail({
    execution_id: "we-scored-1",
    execution: historyRow({
      id: "we-scored-1",
      verification: {
        lifecycle: { phase: "Completed", assessment_reason: "Full", completed_at: observedAt },
        effectiveness: { score: 0.85, assessment_status: "scored", computed_at: observedAt },
      },
    }),
    // A DS row WITH a score carries no effectiveness absence marker.
    missing_fields: [],
  })));
  await page.goto("/executions");
  // The scored row renders on the list page (not a page-level failure).
  await expect(page.getByText("Loaded reconstructed executions: 1")).toBeVisible();
  // The continuation tolerates scored rows too (explicit-null arm).
  await page.getByRole("button", { name: "Load more reconstructed executions" }).click();
  await expect(page.getByText("Loaded reconstructed executions: 2")).toBeVisible();
  // The qualified detail with an attached score renders as data.
  await page.getByRole("link", { name: "Open reconstruction we-scored-1" }).click();
  await expect(page.getByText("Execution ID: we-scored-1")).toBeVisible();
  await expect(page.getByText(/Effectiveness \(row-qualified score riding the DS reconstruction row\): 0.85/)).toBeVisible();
  await expect(page.getByText("Assessment status: scored")).toBeVisible();
  await expect(page.getByText(`Computed: ${observedAt}`)).toBeVisible();
  // The attached score never degrades into the absence note.
  await expect(page.getByText(/not attached on this reconstruction/)).toHaveCount(0);
});

test("renders the retrieval-cap and identity-loss warnings and never a total", async ({ page }) => {
  await page.route(`**${LIVE_API}`, (route) => fulfill(route, 200, liveList()));
  await page.route(`**${HISTORY_API}`, (route) => fulfill(route, 200, historyList({
    window: {
      tier1_window: "24h",
      tier2_window: "2160h",
      effective_window: "2160h",
      applied: true,
      events_truncated: true,
      identity_loss: true,
      since: "2026-11-15T12:00:00Z",
      until: observedAt,
    },
  })));
  await page.goto("/executions");
  await expect(page.getByText("Warning: retrieval cap reached.")).toBeVisible();
  await expect(page.getByText(/not the complete in-window population/)).toBeVisible();
  await expect(page.getByText("Warning: identity evidence loss.")).toBeVisible();
  await expect(page.getByText(/no total is implied and none is shown/)).toBeVisible();
});

test("a denied history read fails closed inside its dimension while the live block renders", async ({ page }) => {
  await page.route(`**${LIVE_API}`, (route) => fulfill(route, 200, liveList()));
  await page.route(`**${HISTORY_API}`, (route) => fulfill(route, 403, { state: "forbidden", message: "History-list capability denied." }));
  await page.goto("/executions");
  await expect(page.getByText("Reconstructed history read: Access denied")).toBeVisible();
  await expect(page.getByText("History-list capability denied.")).toBeVisible();
  await expect(page.getByText("Loaded reconstructed executions:")).toHaveCount(0);
  // The live dimension is unaffected (independent gates, independent
  // capabilities — a live grant never opens the history route).
  await expect(page.getByText("Loaded executions: 1")).toBeVisible();
});

test("the correlation filter rides the address (Back and reload keep the scope)", async ({ page }) => {
  await page.route(`**${LIVE_API}`, (route) => fulfill(route, 200, liveList()));
  await page.route(`**${HISTORY_API}**`, (route) => {
    const url = new URL(route.request().url());
    // Contract-shaped per mode: the unfiltered first load is windowed
    // (applied), the correlation-scoped read applies no window.
    const correlationMode = url.searchParams.get("correlationId") === "rr-1";
    return fulfill(route, 200, historyList({
      window: {
        tier1_window: "24h",
        tier2_window: "2160h",
        effective_window: "2160h",
        applied: !correlationMode,
        events_truncated: false,
        identity_loss: false,
        ...(correlationMode ? {} : { since: "2026-11-15T12:00:00Z", until: observedAt }),
      },
    }));
  });
  await page.goto("/executions");
  const historySection = page.locator(".kn-history-section");
  await historySection.getByLabel("Filter by remediation correlation id (exact; DNS-1123)").fill("rr-1");
  await historySection.getByRole("button", { name: "Apply filter" }).click();
  await expect(page).toHaveURL(/\/executions\?historyCorrelationId=rr-1/);
  await expect(page.getByText("Scoped to correlation id rr-1 (exact; no broadening).")).toBeVisible();
  await expect(page.getByText(/no window applied \(correlation mode\)/)).toBeVisible();
  // Reload keeps the scope (the filter rides the address, not local state).
  await page.reload();
  await expect(page.getByText("Scoped to correlation id rr-1 (exact; no broadening).")).toBeVisible();
  // Browser Back restores the previous (unfiltered) query — the filter
  // navigation is a normal history entry, and the scroll-into-view fix
  // never touched the history semantics.
  await page.goBack();
  await expect(page).toHaveURL(/\/executions$/);
  await expect(page.getByText("Scoped to correlation id")).toHaveCount(0);
  await page.goForward();
  await expect(page.getByText("Scoped to correlation id rr-1 (exact; no broadening).")).toBeVisible();
});
