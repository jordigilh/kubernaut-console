import { expect, test, type Route } from "@playwright/test";

// Cross-stack validation for #215 / kubernaut#2750: the real standalone app
// (production entrypoint, real ConsoleApp history routing, live clusters
// adapter and ClustersPage wiring) against contract-shaped API Frontend
// responses. The network is fully mocked at the frozen-contract surface
// (kubernaut PR #2753, api/apifrontend/openapi/apifrontend-v1.yaml paths
// /api/v1/console/clusters and /api/v1/console/clusters/{clusterID}) — no
// real AF is available in this lane; the deployed-stack validation runs in
// e2e/live/cluster-registry.spec.ts, and the adapter/composition contracts
// are pinned by PR #212's unit and integration suites.
//
// What only this PR-blocking browser tier pins (the business cases that
// justify it): the exact registry-record rendering (never another
// record's), the bare-label classification presentation verbatim for a
// labeled record and as the explicit "Unknown" treatment for a null one
// (never coerced, BR-FLEET-003), honest provenance rendered verbatim from
// the typed envelope, the state-only fail-closed mappings (403 forbidden →
// Access denied, 404 not_found → Missing, 503 unavailable → Unavailable)
// with content withheld, the explicit retry affordance's nonce-refetch
// mechanics, real History-API list ↔ detail semantics, and the honest
// filtered-resources destination with the filter echoed. AF's per-request
// SAR authorization itself stays pinned by the live lane (real personas)
// and upstream E2E-AF-2750 — the envelope is the seam this tier trusts.
//
// Control objectives (browser side; upstream API-level registry is
// AC-4/AC-6/AU-3/SI-10/CC7.2): FedRAMP AC-4 (fleet-only flow), FedRAMP
// AC-6 (server-authoritative deny rendered content-free), FedRAMP SI-10
// (fail-closed 404/503, classification never coerced), SOC2 CC7.2 (exact
// record + verbatim provenance).

const LIST_PATH = "/api/v1/console/clusters";
const SPOKE_ID = "remote-cluster";

/** Contract-exact success list page: source/observed_at/completeness/
 * topology plus registry identities. `environment` labels pass through
 * verbatim; a null classification stays null on the wire. */
const listEnvelope = (overrides: Record<string, unknown> = {}): Record<string, unknown> => ({
  state: "success",
  source: "fleet-cluster-registry",
  observed_at: "2026-02-01T09:00:00Z",
  completeness: "complete",
  topology: "fleet",
  items: [
    { cluster_id: SPOKE_ID, classification: "production", missing_fields: ["provider", "kubernetes_version", "node_count", "last_seen", "health"] },
    { cluster_id: "prod-east", classification: null, missing_fields: ["classification", "provider", "kubernetes_version", "node_count", "last_seen", "health"] },
  ],
  ...overrides,
});

/** Contract-exact success detail: the record nested under `cluster`. */
const detailEnvelope = (clusterId: string, classification: string | null): Record<string, unknown> => ({
  state: "success",
  source: "fleet-cluster-registry",
  observed_at: "2026-02-01T09:00:05Z",
  completeness: "complete",
  topology: "fleet",
  cluster: { cluster_id: clusterId, classification, missing_fields: ["provider", "kubernetes_version", "node_count", "last_seen", "health"] },
});

const fulfill = (route: Route, status: number, body: unknown) =>
  route.fulfill({ status, contentType: "application/json", body: JSON.stringify(body) });

const readPanel = (page: import("@playwright/test").Page) => page.locator(".kn-foundation-read");

/** Waits for the live clusters read panel (data-variant="live") to settle
 * on `expected`, tolerating the transient loading state. */
async function waitForReadState(page: import("@playwright/test").Page, expected: string): Promise<void> {
  await expect
    .poll(async () => readPanel(page).getAttribute("data-read-state"), { timeout: 10_000 })
    .toBe(expected);
}

test.beforeEach(({ page }) => {
  // This lane must never reach a real service: every /api request is routed.
  page.route("**/api/**", (route) => fulfill(route, 503, { state: "unavailable", message: "unrouted" }));
});

test("renders the fleet list verbatim from the frozen contract: identities, bare-label classification, provenance (AC-4, CC7.2)", async ({ page }) => {
  let listCalls = 0;
  await page.route(`**${LIST_PATH}`, (route) => {
    listCalls += 1;
    // Wire hygiene (SI-10): the list read is parameterless by contract.
    expect(route.request().url(), "the list read must carry no query parameters").not.toContain("?");
    return fulfill(route, 200, listEnvelope());
  });

  await page.goto("/clusters");
  await waitForReadState(page, "ready");

  // Live read, never the fixture-backed presentation.
  await expect(page.locator('[data-variant="live"]')).toBeVisible();
  await expect(page.locator('[data-fixture="true"]')).toHaveCount(0);

  // Honest provenance rendered verbatim from the typed envelope.
  await expect(page.getByText("Source: fleet-cluster-registry · Observed: 2026-02-01T09:00:00Z")).toBeVisible();
  await expect(page.getByText("Completeness: complete")).toBeVisible();

  // Registry identities, exactly as projected.
  const spokeItem = page.locator("li").filter({ hasText: `Registry ID: ${SPOKE_ID}` });
  await expect(spokeItem.getByText("Classification: production")).toBeVisible();
  const prodEastItem = page.locator("li").filter({ hasText: "Registry ID: prod-east" });
  await expect(prodEastItem.getByText("Classification: Unknown")).toBeVisible();

  // No-health-inference presentation, scoped to the read panel.
  await expect(readPanel(page).getByText(/Healthy|Health:|Provider:|Version:|Node count:|Last seen:/)).toHaveCount(0);

  // The list read happened (count is not pinned absolutely: the lane's dev
  // server runs React StrictMode and the verification lifecycle remounts
  // live screens, so several honest reads may precede the settled ready).
  expect(listCalls).toBeGreaterThan(0);
});

test("renders the exact detail record with the explicitly-unassessed operational set — never another record's (CC7.2)", async ({ page }) => {
  await page.route(`**${LIST_PATH}`, (route) => fulfill(route, 200, listEnvelope()));
  await page.route(`**${LIST_PATH}/${SPOKE_ID}`, (route) => {
    expect(route.request().url()).not.toContain("?");
    return fulfill(route, 200, detailEnvelope(SPOKE_ID, "production"));
  });

  await page.goto("/clusters");
  await waitForReadState(page, "ready");
  await page.locator("li").filter({ hasText: `Registry ID: ${SPOKE_ID}` }).getByRole("button", { name: `Open cluster ${SPOKE_ID}` }).click();

  await expect(page).toHaveURL(new RegExp(`/clusters/${SPOKE_ID}$`));
  await expect(page.locator("h1", { hasText: "Cluster context" })).toBeVisible();
  await waitForReadState(page, "ready");

  const registryIds = page.getByText(/^Registry ID: /);
  await expect(registryIds).toHaveCount(1);
  await expect(registryIds).toHaveText(`Registry ID: ${SPOKE_ID}`);
  await expect(page.getByText("Classification: production", { exact: true })).toBeVisible();
  await expect(page.getByText("Registry ID: prod-east")).toHaveCount(0);
  await expect(
    page.getByText("Operational health, version, provider, node count and last seen: not assessed or recorded."),
  ).toBeVisible();
});

test("maps the state-only 404 not_found envelope to missing — never a fallback record (SI-10)", async ({ page }) => {
  await page.route(`**${LIST_PATH}/no-such-cluster-e2e`, (route) =>
    fulfill(route, 404, { state: "not_found", request_id: "req-e2e", message: "cluster not found or out of scope" }));

  await page.goto("/clusters/no-such-cluster-e2e");
  await waitForReadState(page, "missing");
  await expect(page.getByText("Cluster registry read: Missing or out of scope")).toBeVisible();
  await expect(page.getByText(/^Registry ID: /)).toHaveCount(0);
  await expect(page.locator("h2", { hasText: "Registry context" })).toHaveCount(0);
  await expect(page.getByText(/^Source: fleet-cluster-registry/)).toHaveCount(0);
  await expect(page).toHaveURL(/\/clusters\/no-such-cluster-e2e$/);
});

test("maps the 403 forbidden envelope to access denied with every record withheld (AC-6, server-authoritative envelope)", async ({ page }) => {
  await page.route(`**${LIST_PATH}`, (route) =>
    fulfill(route, 403, { state: "forbidden", request_id: "req-e2e", message: "capability denied" }));
  await page.route(`**${LIST_PATH}/${SPOKE_ID}`, (route) =>
    fulfill(route, 403, { state: "forbidden", request_id: "req-e2e", message: "capability denied" }));

  await page.goto("/clusters");
  await waitForReadState(page, "forbidden");
  await expect(page.getByText("Cluster registry read: Access denied")).toBeVisible();
  await expect(page.getByText(/^Registry ID: /)).toHaveCount(0);
  await expect(page.getByText(/^Source: fleet-cluster-registry/)).toHaveCount(0);

  await page.goto(`/clusters/${SPOKE_ID}`);
  await waitForReadState(page, "forbidden");
  await expect(page.getByText("Cluster registry read: Access denied")).toBeVisible();
  await expect(page.getByText(/^Registry ID: /)).toHaveCount(0);
});

test("renders the typed 503 as unavailable and the retry affordance re-reads the same contract path honestly (AC-4)", async ({ page }) => {
  let listCalls = 0;
  await page.route(`**${LIST_PATH}`, (route) => {
    listCalls += 1;
    expect(route.request().url()).not.toContain("?");
    return fulfill(route, 503, { state: "unavailable", request_id: "req-e2e", message: "fleet topology required" });
  });

  await page.goto("/clusters");
  await waitForReadState(page, "unavailable");
  await expect(page.getByText("Cluster registry read: Unavailable")).toBeVisible();
  await expect(page.getByText(/^Registry ID: /)).toHaveCount(0);
  await expect(page.locator('[data-variant="live"]')).toBeVisible();

  // The explicit retry affordance: a nonce-refetch of the same path; the
  // failed read stays failed (still the typed 503), never a fallback. The
  // count is snapshot-relative, not absolute — the lane's dev server and
  // verification lifecycle legitimately remount the screen first.
  const readsBeforeRetry = listCalls;
  const retry = page.getByRole("button", { name: "Retry Cluster registry read" });
  await expect(retry).toBeVisible();
  await retry.click();
  await expect
    .poll(async () => listCalls, { timeout: 5_000 })
    .toBeGreaterThan(readsBeforeRetry);
  await waitForReadState(page, "unavailable");
  await expect(page.getByText(/^Registry ID: /)).toHaveCount(0);
});

test("keeps real History-API semantics across list, detail and the filtered-resources destination", async ({ page }) => {
  // The filtered-resources destination's cluster gate reads the chart's
  // deploymentMode input; the lane's static fallback leaves it fail-closed
  // "unknown", so this test pins the fleet deployment shape it mirrors from
  // the live lane's chart-templated configuration.
  await page.addInitScript(() => {
    window.__KUBERNAUT_CONFIG__ = window.__KUBERNAUT_CONFIG__ || { deploymentMode: "fleet" };
  });
  await page.route(`**${LIST_PATH}`, (route) => fulfill(route, 200, listEnvelope()));
  await page.route(`**${LIST_PATH}/${SPOKE_ID}`, (route) => fulfill(route, 200, detailEnvelope(SPOKE_ID, "production")));

  await page.goto("/clusters");
  await waitForReadState(page, "ready");
  await expect(page.locator("h1", { hasText: "Clusters" })).toBeVisible();

  // List → detail, then Back/Forward with genuine browser history entries.
  await page.locator("li").filter({ hasText: `Registry ID: ${SPOKE_ID}` }).getByRole("button", { name: `Open cluster ${SPOKE_ID}` }).click();
  await expect(page).toHaveURL(new RegExp(`/clusters/${SPOKE_ID}$`));
  await waitForReadState(page, "ready");
  await expect(page.getByText(`Registry ID: ${SPOKE_ID}`, { exact: true })).toBeVisible();

  await page.goBack();
  await expect(page).toHaveURL(/\/clusters$/);
  // Rendered-screen proof, not just a re-read (CodeRabbit: a stale detail
  // ready could satisfy the state wait alone if popstate stopped updating
  // the screen) — the LIVE list screen must actually render; the
  // fixture-backed branch renders the same headings and screen id.
  await expect(page.locator('[data-screen="clusters.list"]')).toBeVisible();
  await expect(page.locator("h1", { hasText: "Clusters" })).toBeVisible();
  await expect(page.locator('[data-fixture="true"]')).toHaveCount(0);
  await waitForReadState(page, "ready");

  await page.goForward();
  await expect(page).toHaveURL(new RegExp(`/clusters/${SPOKE_ID}$`));
  await expect(page.locator('[data-screen="clusters.detail"]')).toBeVisible();
  await expect(page.getByText(`Registry ID: ${SPOKE_ID}`, { exact: true })).toBeVisible();
  await expect(page.locator('[data-fixture="true"]')).toHaveCount(0);
  await waitForReadState(page, "ready");

  // Detail → the honest filtered-resources destination with the filter
  // echoed and the explicit cluster context on the destination's read.
  let resourcesReads = 0;
  await page.route("**/api/v1/console/inventory/managed-resources*", (route) => {
    resourcesReads += 1;
    // The destination read must carry the explicit cluster context (not a
    // silent hub widening); the catch-all already fulfills the honest 503.
    expect(route.request().url()).toContain(`cluster_id=${SPOKE_ID}`);
    return fulfill(route, 503, { state: "unavailable", message: "unrouted" });
  });
  await page.getByRole("button", { name: `Open resources for ${SPOKE_ID}` }).click();
  await expect(page).toHaveURL(new RegExp(`/resources\\?cluster=${SPOKE_ID}$`));
  await expect(page.getByText(`Cluster filter: ${SPOKE_ID}`, { exact: true })).toBeVisible();
  await expect
    .poll(async () => resourcesReads, { timeout: 5_000 })
    .toBeGreaterThan(0);
  // The destination screen owns its own honest read state — never data
  // borrowed from the clusters screen.
  await expect(readPanel(page)).toHaveAttribute("data-read-state", "unavailable");
});
