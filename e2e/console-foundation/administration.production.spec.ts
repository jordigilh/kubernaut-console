import { expect, test, type Route } from "@playwright/test";

// Cross-stack validation for the #173 administration and settings views
// against the real standalone app (production entrypoint, real ConsoleApp
// routing). This lane must never reach a real service: every /api request is
// routed. Assertions prove the ownership separation, the retired
// settings.platform boundary (kubernaut#2767 closed the sanitized
// effective-configuration read as NOT_PLANNED; #323 removed the route with a
// hard-404), the trusted-identity read from the host's verified auth
// contract, and the absence of any mutation affordance (AC-6/CM-3/CM-5/AU-9).

const fulfill = (route: Route, status: number, body: unknown) =>
  route.fulfill({ status, contentType: "application/json", body: JSON.stringify(body) });

test.beforeEach(({ page }) => {
  page.route("**/api/**", (route) => fulfill(route, 503, { state: "unavailable", message: "unrouted" }));
});

test("the administration hub separates the three ownership domains and links their live destinations", async ({ page }) => {
  await page.goto("/administration");
  await expect(page.getByRole("heading", { name: "Settings", level: 1 })).toBeVisible();
  await expect(page.getByRole("link", { name: "Open console settings" })).toHaveAttribute("href", "/settings/console");
  await expect(page.getByRole("link", { name: "Open access context" })).toHaveAttribute("href", "/settings/access");
  // settings.platform retired (#323; kubernaut#2767 NOT_PLANNED): the hub
  // states the boundary, it does not link a platform destination.
  await expect(page.getByText(/sanitized effective-configuration read is not planned upstream/i)).toBeVisible();
  await expect(page.getByRole("link", { name: "Open platform settings" })).toHaveCount(0);
  await expect(page.getByText(/does not manage credentials, roles or platform writes/i)).toBeVisible();
});

test("console settings present the browser-local theme preview without persistence claims", async ({ page }) => {
  await page.goto("/settings/console");
  await expect(page.getByRole("heading", { name: "Console settings", level: 1 })).toBeVisible();
  await expect(page.getByText(/browser-local and are not persisted by this console/i)).toBeVisible();
  await expect(page.getByText("UTC display preference: not recorded.")).toBeVisible();
  // Appearance preview changes the in-memory shell theme and is not a
  // platform mutation.
  await page.getByRole("button", { name: /Preview dark theme/i }).click();
  await expect(page.locator(".kn-foundation")).toHaveAttribute("data-theme", "dark");
});

test("the retired /settings/platform route hard-404s with no silent redirect (#323)", async ({ page }) => {
  // kubernaut#2767 closed the sanitized effective-configuration read as
  // NOT_PLANNED, so the screen's route is retired the way #233 retired
  // /policies/approval: exact-match fail-closed routing, no alias, no
  // redirect. No /api request may fire for the unknown route.
  const requests: string[] = [];
  page.on("request", (request) => {
    if (request.url().includes("/api/")) requests.push(request.url());
  });
  await page.goto("/settings/platform");
  await expect(page.getByRole("heading", { name: /Console route not found/i, level: 1 })).toBeVisible();
  expect(requests).toHaveLength(0);
  // No mutation affordance exists on the 404 result.
  for (const label of [/^assign/i, /^revoke/i, /^rotate/i, /^save/i, /^restart/i, /^rollback/i]) {
    await expect(page.getByRole("button", { name: label })).toHaveCount(0);
  }
});

test("access context renders the trusted identity from the verified session and keeps capabilities unknown", async ({ page }) => {
  // The production lane runs with VITE_MOCK_A2A=true, so the host auth
  // contract is the mock provider: a verified principal key with no session
  // generation. The denial and dependency-failure mappings are covered by
  // the unit matrix; this lane proves the trusted fields render and nothing
  // else is synthesized.
  await page.goto("/settings/access");
  await expect(page.getByRole("heading", { name: "Access context", level: 1 })).toBeVisible();
  await expect(page.getByText("Trusted principal: mock:dev-user")).toBeVisible();
  await expect(page.getByText("Verified session generation: not recorded")).toBeVisible();
  await expect(page.getByText("Trusted capabilities: Unknown — no trusted capability source is wired yet.")).toBeVisible();
  await expect(page.getByText(/display fields are not trusted identity or capability evidence/i)).toBeVisible();
  // The session-generation value itself never renders.
  await expect(page.getByText(/\bsid\b/i)).toHaveCount(0);
});

test("access context states the host-owned sign-out boundary without a session mutation affordance", async ({ page }) => {
  await page.goto("/settings/access");
  await expect(page.getByText(/No role assignment, token or credential management exists here/i)).toBeVisible();
  await expect(page.getByText(/Sign-out is owned by the host session, not this screen/i)).toBeVisible();
  await expect(page.getByRole("button", { name: /sign ?out|log ?out/i })).toHaveCount(0);
});

test("no settings screen offers credential, role or configuration mutation", async ({ page }) => {
  for (const path of ["/administration", "/settings/console", "/settings/access"]) {
    await page.goto(path);
    for (const label of [/^assign/i, /^revoke/i, /^rotate/i, /^save/i, /^restart/i, /^rollback/i, /^sign ?out/i]) {
      await expect(page.getByRole("button", { name: label })).toHaveCount(0);
    }
  }
});
