import { expect, test, type Route } from "@playwright/test";

// Cross-stack validation for the #171 remaining scope (operational Overview,
// composition design) and the N05 route switch against the real standalone
// app (production entrypoint, real ConsoleApp routing). The recorded-work tile
// consumes the same kubernaut#2763 case-list read the /investigations screens
// use through the host investigations service, so this lane mocks the
// frozen-contract surface and proves: the post-login landing ("/", N05)
// renders the composed Overview with the chat mounted and hidden; the
// composed tile renders server rows verbatim with
// provenance, exact-identity case links and no totals; the honest states
// fail closed (unrouted backend ⇒ unavailable with retry, never fixture
// data); the retired /overview path hard-404s with no silent redirect; and
// no dashboard aggregate, KPI or fleet-health claim renders
// (AU-6 read honesty, AC-6/AC-12, ASVS V4/V14).

const CASES = "/api/v1/console/remediation-cases";
const observedAt = "2026-12-08T12:00:00Z";

const fulfill = (route: Route, status: number, body: unknown) =>
  route.fulfill({ status, contentType: "application/json", body: JSON.stringify(body) });

const listRow = (overrides: Record<string, unknown> = {}): Record<string, unknown> => ({
  id: "rr-e2e-a",
  name: "rr-e2e-a",
  namespace: "kubernaut-system",
  phase: "Analyzing",
  target: "Deployment/api-server",
  alert: { signal_name: "HighErrorRate", severity: "warning" },
  started_at: observedAt,
  ...overrides,
});

const listEnvelope = (overrides: Record<string, unknown> = {}): Record<string, unknown> => ({
  state: "success",
  source: "remediation-request",
  observed_at: observedAt,
  completeness: "complete",
  cases: [listRow()],
  paging: { limit: 50, has_more: false },
  ...overrides,
});

test.beforeEach(({ page }) => {
  // This lane must never reach a real service: every /api request is routed.
  page.route("**/api/**", (route) => fulfill(route, 503, { state: "unavailable", message: "unrouted" }));
});

test("the N05 post-login landing at / renders the composed recorded-work tile from the contract", async ({ page }) => {
  await page.route(`**${CASES}`, (route) => fulfill(route, 200, listEnvelope()));
  await page.goto("/");
  await expect(page.getByRole("heading", { name: "Overview", level: 1 })).toBeVisible();
  // N05/O02 + #358 (ADR-014): the retired /chat header link went with the
  // single-chat page — the investigation dock overlays every screen, so the
  // conversation surface needs no shell return path.
  await expect(page.getByRole("link", { name: "Chat", exact: true })).toHaveCount(0);
  // Server rows render verbatim with provenance (AU-6).
  await expect(page.getByText("HighErrorRate · warning")).toBeVisible();
  await expect(page.getByText("RCA target: Deployment/api-server")).toBeVisible();
  await expect(page.getByText("Recorded lifecycle: Analyzing")).toBeVisible();
  await expect(page.getByText("Source: remediation-request · Observed: 2026-12-08T12:00:00Z")).toBeVisible();
  // Exact-identity case link into the investigations screen.
  await expect(page.getByRole("link", { name: "Open case rr-e2e-a" })).toHaveAttribute("href", "/investigations/case/rr-e2e-a");
  // The loaded page is never a total; no counts.
  await expect(page.getByText(/loaded page of authorized rows, not a total/i)).toBeVisible();
  await expect(page.locator("[data-screen=overview]")).toHaveAttribute("data-live", "true");
});

test("the retired /chat route hard-404s — the conversation surface is the dock on every screen (ADR-014)", async ({ page }) => {
  await page.route(`**${CASES}`, (route) => fulfill(route, 200, listEnvelope()));
  await page.goto("/chat");
  await expect(page.getByRole("alert")).toHaveText(/Console route not found/i);
  // No silent redirect anywhere: the landing keeps its exact history entry.
  await page.goto("/");
  await expect(page.getByRole("heading", { name: "Overview", level: 1 })).toBeVisible();
});

test("the retired /overview path hard-404s with no silent redirect (N05, #233 precedent)", async ({ page }) => {
  await page.goto("/overview");
  await expect(page.getByRole("heading", { name: /not found/i })).toBeVisible();
  // #373 cutover (rule 1): the chat-surface host stays mounted on the
  // unknown route (O02) but renders nothing — session entries live on the
  // Investigations list, and no session is open. The retired dock-era FAB
  // assertion went with the dock composition.
  await expect(page.locator(".kn-chat")).toHaveCount(0);
});

test("an unreachable backend fails closed to the honest unavailable state with retry", async ({ page }) => {
  await page.goto("/");
  await expect(page.getByText("Recorded remediation work: Unavailable")).toBeVisible();
  // Honest failure with a retry affordance — never fixture data, never a
  // fabricated empty list.
  await expect(page.getByRole("button", { name: "Retry Recorded remediation work" })).toBeVisible();
  await expect(page.locator("[data-screen=overview] [data-read-state=unavailable]")).toBeVisible();
});

test("the overview claims no aggregate, KPI or health", async ({ page }) => {
  await page.route(`**${CASES}`, (route) => fulfill(route, 200, listEnvelope()));
  await page.goto("/");
  await expect(page.getByText(/No dashboard aggregate, live capacity, success-rate trend, fleet health or urgency count/i)).toBeVisible();
});

test("the explore surface is navigation only and topology-honest under unknown topology", async ({ page }) => {
  await page.route(`**${CASES}`, (route) => fulfill(route, 200, listEnvelope()));
  await page.goto("/");
  await expect(page.getByRole("link", { name: "Open managed resources" })).toHaveAttribute("href", "/resources");
  // Unknown topology names its unknown fleet availability; no cluster link.
  await expect(page.getByText("Fleet registry availability: unknown")).toBeVisible();
  await expect(page.getByRole("link", { name: "Open clusters" })).toHaveCount(0);
  await expect(page.getByText(/links above are navigation only/i)).toBeVisible();
});

test("SPA navigation from the overview reaches the managed-resources screen and Back returns", async ({ page }) => {
  await page.route(`**${CASES}`, (route) => fulfill(route, 200, listEnvelope()));
  await page.goto("/");
  await page.getByRole("link", { name: "Open managed resources" }).click();
  await expect(page).toHaveURL(/\/resources$/);
  await expect(page.getByRole("heading", { name: "Managed resources", level: 1 })).toBeVisible();
  // Scoped return: normal browser Back returns to the landing Overview.
  await page.goBack();
  await expect(page).toHaveURL(/\/$/);
  await expect(page.getByRole("heading", { name: "Overview", level: 1 })).toBeVisible();
});
