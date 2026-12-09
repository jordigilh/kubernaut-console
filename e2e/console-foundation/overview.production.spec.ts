import { expect, test, type Route } from "@playwright/test";

// Cross-stack validation for the #171 remaining scope (operational Overview)
// against the real standalone app (production entrypoint, real ConsoleApp
// routing). No qualified overview read contract exists upstream (fleet
// Overview projection was deprecated and the composition design recorded),
// so this lane proves the
// honest delivery: the purpose-built screen mounts at /overview, fails
// closed with the pending-upstream-contract reason, issues no /api request,
// claims no dashboard aggregate/KPI/fleet health, and its explore surface is
// navigation only (AU-6 read honesty, AC-6/AC-12, ASVS V4/V14). The
// production lane serves the static runtime-config fallback, so the
// deployment mode is unset and the topology is the fail-closed "unknown".

const fulfill = (route: Route, status: number, body: unknown) =>
  route.fulfill({ status, contentType: "application/json", body: JSON.stringify(body) });

test.beforeEach(({ page }) => {
  // This lane must never reach a real service: every /api request is routed.
  page.route("**/api/**", (route) => fulfill(route, 503, { state: "unavailable", message: "unrouted" }));
});

test("direct link to /overview mounts the screen with the honest pending-contract state", async ({ page }) => {
  await page.goto("/overview");
  await expect(page.getByRole("heading", { name: "Overview", level: 1 })).toBeVisible();
  await expect(page.getByText("Recorded attention: Unavailable")).toBeVisible();
  await expect(page.getByText(/No qualified overview read is wired yet/i)).toBeVisible();
  await expect(page.getByText(/tracked in kubernaut-console#171/i).first()).toBeVisible();
  // No fabricated live readiness: no retry against nothing, no fixture data.
  await expect(page.getByRole("button", { name: /retry/i })).toHaveCount(0);
  await expect(page.locator("[data-screen=overview]")).toHaveAttribute("data-not-live", "true");
});

test("the overview issues no API request and claims no aggregate, KPI or health", async ({ page }) => {
  const requests: string[] = [];
  page.on("request", (request) => {
    if (request.url().includes("/api/")) requests.push(request.url());
  });
  await page.goto("/overview");
  await expect(page.getByText("Recorded attention: Unavailable")).toBeVisible();
  await page.reload();
  await expect(page.getByText("Recorded attention: Unavailable")).toBeVisible();
  expect(requests).toHaveLength(0);
  // The screen's honesty promise is visible alongside the read state.
  await expect(page.getByText(/No dashboard aggregate, live capacity, success-rate trend, fleet health or urgency count/i)).toBeVisible();
});

test("the explore surface is navigation only and topology-honest under unknown topology", async ({ page }) => {
  await page.goto("/overview");
  await expect(page.getByRole("link", { name: "Open managed resources" })).toHaveAttribute("href", "/resources");
  // Unknown topology names its unknown fleet availability; no cluster link.
  await expect(page.getByText("Fleet registry availability: unknown")).toBeVisible();
  await expect(page.getByRole("link", { name: "Open clusters" })).toHaveCount(0);
  await expect(page.getByText(/links above are navigation only and carry no live data/i)).toBeVisible();
});

test("SPA navigation from the overview reaches the managed-resources screen and Back returns", async ({ page }) => {
  await page.goto("/overview");
  await page.getByRole("link", { name: "Open managed resources" }).click();
  await expect(page).toHaveURL(/\/resources$/);
  await expect(page.getByRole("heading", { name: "Managed resources", level: 1 })).toBeVisible();
  // Scoped return: normal browser Back returns to the overview screen.
  await page.goBack();
  await expect(page).toHaveURL(/\/overview$/);
  await expect(page.getByRole("heading", { name: "Overview", level: 1 })).toBeVisible();
});
