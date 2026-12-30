import { expect, test, type Page, type Route } from "@playwright/test";

/**
 * #373 cutover (ADR-014 Rev 1 rule 1): sessions open from the
 * Investigations list — the Rev 1 replacement for the dropped FAB. The
 * live list read is stubbed at the network layer so the list screen (the
 * entry's home) renders; the synthetic fixture-fallback path carries no
 * live affordance.
 */
async function openInvestigationPane(page: import("@playwright/test").Page) {
  await page.route(/\/api\/v1\/console\/remediation-cases(\?.*)?$/, async (route) => {
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        state: "success",
        source: "remediation-request",
        observed_at: new Date().toISOString(),
        completeness: "complete",
        cases: [{ id: "rr-e2e-a", name: "rr-e2e-a", namespace: "kubernaut-system", phase: "Analyzing", target: "Deployment/api-server", alert: { signal_name: "HighErrorRate", severity: "warning" } }],
        paging: { limit: 50, has_more: false },
      }),
    });
  });
  await page.goto("/investigations");
  await page.getByRole("button", { name: /new investigation/i }).first().click();
  // The fresh case-less session claims the floating chat window (rule 2);
  // at viewport widths of 699px or less the popover degrades to the
  // bottom sheet — the composer is the visible surface in both. Never wait
  // for a hidden composer.
  await page.locator(".kn-chat-popover textarea, .kn-chat-popover-sheet-handle").first().waitFor({ state: "visible" });
  // #358 (kept): the welcome state mounts with kn-fade-in; axe sampling
  // the animation mid-flight composites translucent text against the
  // backdrop and reports phantom contrast failures. Wait for mount
  // animations to finish.
  await page.evaluate(() => Promise.all(document.getAnimations().map((animation) => animation.finished.catch(() => {}))));
  // #358 (kept): reset focus so any traversal that follows starts from the
  // document's first tabbable (the click's button stays mounted, but the
  // discipline is cheap and keeps parity with the retired flow).
  await page.evaluate(() => { (document.activeElement as HTMLElement | null)?.blur(); });
}
// E2E-CONSOLE-169-NAV: the remaining #169 NAV-01–05 browser-tier evidence the
// existing production specs do not already pin (see docs/tests/169/EVIDENCE.md
// for the full per-case mapping). The lane is the mocked production lane: the
// real standalone app (production entrypoint, real ConsoleApp history routing
// and ConsoleShell), network stubbed at the frozen /api contract surface.
//
// New in this spec:
// - NAV-03 remainder: console-initiated navigations start at the top of the
//   document (#169 AC "scroll"), and browser Back/Forward keeps the route
//   focused while the browser's own scroll restoration owns the return
//   position (the console never scrolls manually on popstate).
// - NAV-05 (browser tier): navigating between sections and opening an
//   existing record issues no implicit operational action — no /a2a or /mcp
//   request at all, and /api traffic confined to the screens' declared
//   contract reads.
// - NAV-04 navigation tier: the sidebar keeps Clusters under an authoritative
//   fleet mode even when the registry read returns exactly one cluster
//   (nav follows the authoritative mode, never a count — N04; regression
//   guard), local mode omits the entry and a direct route fails closed, and
//   an unknown filter never widens a read it parameterizes.
//
// Control objectives (browser-tier presentation adjuncts): FedRAMP AC-6 /
// SOC2 CC6.1 (navigation grants follow the host's authoritative inputs —
// never a count, never a visibility loophole), AC-12 (keyboard/focus proven
// by the a11y lane; Back/Forward focus here), OWASP ASVS 5.0.0 V4.1/V4.5
// (fail-closed destinations, no widening, no list fallback) and V14.2
// (client never widens server-authoritative filters).

const WORKFLOWS_API = "/api/v1/console/workflows";
const CLUSTERS_API = "/api/v1/console/clusters";
const RESOURCES_API = "/api/v1/console/inventory/managed-resources";

const fulfill = (route: Route, status: number, body: unknown) =>
  route.fulfill({ status, contentType: "application/json", body: JSON.stringify(body) });

const contractRecord = (overrides: Record<string, unknown> = {}): Record<string, unknown> => ({
  id: "0f1e2d3c-1111-2222-3333-444455556666",
  version: "2.3.1",
  name: "Expand persistent volume claim",
  description: "Resize the bound claim",
  applicability: "StatefulSet with bound PVC",
  actionType: { name: "ExpandPersistentVolumeClaim", description: "Resize the bound claim" },
  status: "Active",
  createdAt: "2026-01-01T00:00:00Z",
  registeredAt: "2026-01-02T00:00:00Z",
  ...overrides,
});

const contractDetail = (record: Record<string, unknown>): Record<string, unknown> => ({
  state: "ready",
  observedAt: "2026-12-02T12:00:00Z",
  completeness: "complete",
  workflow: record,
});

/** A tall catalog: several long records so the route content is taller than
 * the viewport and scrolling is real geometry, not an empty error screen. */
const tallRecords = Array.from({ length: 8 }, (_, index) =>
  contractRecord({
    id: `00000000-0000-0000-0000-${String(index).padStart(12, "0")}`,
    name: `Workflow ${index}: ${"a-long-operational-record-label-".repeat(4)}${index}`,
    description: `${"a deliberately tall qualification description that wraps across several lines in the catalog cell ".repeat(4)}${index}`,
  }),
);

/** Parses a JSON-RPC frame; unparsable payloads stay raw so they fail the MCP allowlist below. */
function safeJson(data: string): unknown {
  try {
    return JSON.parse(data);
  } catch {
    return data;
  }
}

/**
 * NAV-05 allowlist for the approvals inbox's MCP seam: the /mcp path is
 * shared by the declared RAR list read (`tools/call` →
 * `kubernaut_list_approval_requests`, approval-live.ts) and by the
 * operational tools (kubernaut_approve / kubernaut_cancel /
 * kubernaut_complete_no_action), so the JSON-RPC frame — not the path — is
 * what proves a journey issued no implicit action. Only the session
 * initialization handshake and the declared list-tool call are allowed, and
 * only while the approvals route is on screen.
 *
 * Scope note, deliberately fail-closed: a client reply to a server-initiated
 * request (e.g. `ping`, `roots/list` — the scoped client supports replying,
 * scoped-mcp-client.review.test.ts) would be rejected here as undeclared.
 * That is impossible in this lane today: its /mcp endpoint proxies to a dead
 * upstream (the vite dev proxy has no MCP server), so no session ever
 * reaches the server-request stage. If this spec is ever reused against a
 * live or richly-stubbed /mcp seam, extend the allowlist consciously with
 * the reply frames that server actually issues — never loosen it silently.
 */
function isDeclaredApprovalsRead(path: string, pagePath: string, frame: unknown): boolean {
  if (!path.startsWith("/mcp") || pagePath !== "/approvals") return false;
  if (frame === undefined || typeof frame !== "object" || frame === null) return false;
  const message = frame as { method?: unknown; params?: { name?: unknown } };
  if (message.method === "initialize" || message.method === "notifications/initialized") return true;
  return message.method === "tools/call" && message.params?.name === "kubernaut_list_approval_requests";
}

async function stubCatalog(page: Page, items: Record<string, unknown>[]) {
  // Catch-all first: a regression that issues an unrouted /api read fails
  // loudly instead of reaching a real service (same discipline as the other
  // production specs).
  await page.route("**/api/**", (route) => fulfill(route, 503, { state: "unavailable", message: "unrouted" }));
  await page.route(`**${WORKFLOWS_API}`, (route) =>
    fulfill(route, 200, { state: "ready", observedAt: "2026-12-02T12:00:00Z", completeness: "complete", items }));
  await page.route(`**${WORKFLOWS_API}/*`, (route) => fulfill(route, 200, contractDetail(items[0])));
}

test.beforeEach(async ({ page }) => {
  await page.route("**/api/**", (route) => fulfill(route, 503, { state: "unavailable", message: "unrouted" }));
});

test.describe("NAV-03: console-initiated navigation starts at the top; Back/Forward keeps route focus", () => {
  test("a console-initiated navigation resets the document scroll and lands focus on the destination", async ({ page }) => {
    await stubCatalog(page, tallRecords);
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto("/workflows");
    await expect(page.getByRole("heading", { name: "Workflows", level: 1 })).toBeVisible();
    await expect(page.getByText(`Loaded workflow versions: ${tallRecords.length}`)).toBeVisible();
    // Scroll down the tall catalog — manual reading position.
    await page.mouse.wheel(0, 1600);
    await expect
      .poll(async () => page.evaluate(() => window.scrollY), { timeout: 5_000 })
      .toBeGreaterThan(500);
    // A console-initiated navigation (priority link on the phone shell) starts
    // the destination at the top of the document (#169 AC "scroll").
    await page.getByRole("link", { name: "Approvals", exact: true }).click();
    await expect(page.getByRole("heading", { name: "Approvals", level: 1 })).toBeVisible();
    const route = page.locator(".kn-console-route");
    await expect(route).toBeFocused();
    await expect(route).toHaveAttribute("aria-label", "Approvals");
    await expect
      .poll(async () => page.evaluate(() => window.scrollY), { timeout: 5_000 })
      .toBe(0);
    // The heading the operator reads first is on screen (below the shell
    // header, inside the first fold at this width). Wait for stable
    // visibility first — the route remounts on its session fence, and a
    // mid-remount query returns a detached (null) box.
    const headingLocator = page.getByRole("heading", { name: "Approvals", level: 1 });
    await expect(headingLocator).toBeVisible();
    const heading = await headingLocator.boundingBox();
    expect(heading).not.toBeNull();
    expect(heading!.y).toBeGreaterThanOrEqual(0);
    expect(heading!.y).toBeLessThan(300);
  });

  test("Back/Forward keeps the route focused while the browser's native scroll restoration owns the position", async ({ page }) => {
    await stubCatalog(page, tallRecords);
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto("/workflows");
    await expect(page.getByText(`Loaded workflow versions: ${tallRecords.length}`)).toBeVisible();
    await page.getByRole("link", { name: "Approvals", exact: true }).click();
    await expect(page.getByRole("heading", { name: "Approvals", level: 1 })).toBeVisible();
    const route = page.locator(".kn-console-route");

    // Back to the tall, synchronously-rendered catalog: the destination
    // renders and the route container holds focus (screen-keyboard users land
    // on the new screen through history too). The console performed NO
    // manual scrolling of its own — the browser's native scroll restoration
    // owns the return position. The restored OFFSET is deliberately not
    // asserted (this screen's catalog loads asynchronously, so the browser's
    // clamp makes any offset claim fragile); focus, heading and label are
    // the deterministic assertions. Offset restoration is documented as not
    // established in docs/tests/169/EVIDENCE.md.
    await page.goBack();
    await expect(route).toBeFocused();
    await expect(page.getByRole("heading", { name: "Workflows", level: 1 })).toBeVisible();
    await expect(route).toHaveAttribute("aria-label", "Workflows");

    await page.goForward();
    await expect(route).toBeFocused();
    await expect(page.getByRole("heading", { name: "Approvals", level: 1 })).toBeVisible();
  });

  test("a grown (96px) draft at the narrowest pane-visible width keeps every focused link above the composer and below the header", async ({ page }) => {
    const viewportHeight = 844;
    // NAV-03's geometry clause ran at 320px against the retired /chat
    // composer. ADR-014 §4 supersedes it: at ≤699px the dock pane
    // collapses to the entry strip, so the narrowest width where the
    // composer exists is 700px — the draft-geometry cell runs there. The
    // phone-width focus contract (pane hidden, console reachable) is
    // covered by the a11y-device-matrix phone re-scopes.
    await page.setViewportSize({ width: 700, height: viewportHeight });
    await page.goto("/");
    await page.waitForLoadState("networkidle");
    await openInvestigationPane(page);
const composer = page.getByRole("textbox", { name: /type your message/i });
    await expect(composer).toBeVisible();
    await composer.fill(
      Array.from({ length: 8 }, (_, index) => `line ${index + 1}: a deliberately grown qualification draft`).join("\n"),
    );
    await expect
      .poll(async () => (await composer.boundingBox())!.height, { timeout: 5_000 })
      .toBeGreaterThanOrEqual(96);
    const header = await page.locator("header.kn-foundation-header").boundingBox();
    expect(header).toBeTruthy();

    // fill() leaves focus inside the textarea; restarting from the shell's
    // first control (the sticky header) makes the sweep cover the FULL tab
    // order — header links, navigation, conversation content, the grown
    // composer and its row — not just the stops after the composer.
    await page.evaluate(() => {
      document.querySelector<HTMLElement>(".kn-foundation-header a, .kn-foundation-header button")?.focus();
    });

    // Derived-bound sweep over the full tab order (same discipline as the
    // a11y lane): the order wraps past the composer, and every stop must
    // stay inside the reading band — below the sticky header, above the
    // grown composer, inside the viewport.
    const tabbableCount = await page.evaluate(() =>
      [...document.querySelectorAll<HTMLElement>("a[href], button:not([disabled]), textarea, input, select, [tabindex]:not([tabindex='-1'])")]
        .filter((el) => el.offsetParent !== null).length,
    );
    expect(tabbableCount).toBeGreaterThan(0);
    let wrapped = false;
    let sawComposerRow = false;
    let sawContentStop = false;
    for (let i = 0; i < tabbableCount + 5 && !wrapped; i += 1) {
      await page.keyboard.press("Tab");
      const stop = await page.evaluate(() => {
        const el = document.activeElement as HTMLElement | null;
        if (!el || el === document.body) return null;
        const rect = el.getBoundingClientRect();
        // Header-resident controls (the banner identity chip, the theme
        // toggle) are the sticky bar's OWN controls, not content it can
        // hide — the band contract below governs content stops only.
        return { top: rect.top, bottom: rect.bottom, inHeader: el.closest("header.kn-foundation-header") !== null };
      });
      if (stop === null) { wrapped = true; break; } // tab order wrapped
      if (stop.inHeader) continue;
      const composerTop = (await composer.boundingBox())!.y;
      // Every stop, composer row included, stays below the sticky header —
      // the composer being the floor never exempts it from the ceiling.
      expect(stop.top, "tab stop " + i).toBeGreaterThanOrEqual(header!.y + header!.height - 1);
      if (stop.top >= composerTop - 2) {
        // The composer's own row (send controls sit beside the textarea):
        // it must stay inside the viewport — it is the band's floor, and the
        // clause above-the-composer does not apply to the composer itself.
        sawComposerRow = true;
        expect(stop.bottom, "tab stop " + i).toBeLessThanOrEqual(viewportHeight + 0.5);
        continue;
      }
      sawContentStop = true;
      expect(stop.bottom, "tab stop " + i).toBeLessThanOrEqual(composerTop + 1);
    }
    // The sweep actually covered both halves of the band: content links
    // above the grown composer AND the composer row itself.
    expect(wrapped).toBe(true);
    expect(sawComposerRow).toBe(true);
    expect(sawContentStop).toBe(true);
  });
});

test.describe("NAV-05: navigating and opening an existing record invokes no operational action", () => {
  test("a catalog journey issues only the declared contract reads — no implicit /a2a or /mcp action", async ({ page }) => {
    // Implicit operational actions live behind /a2a/invoke and /mcp's
    // tools/call, not /api: approving, cancelling, executing, reconnecting or
    // a selection must never fire from navigation or opening a record
    // (NAV-05). The journey: catalog → open an existing record → Back to
    // catalog → the approvals inbox → back to the catalog. Every issued
    // request must be one of the visited screens' declared reads: the
    // workflows catalog/detail REST reads, or the approvals inbox's declared
    // RAR list read through the scoped MCP seam — which travels to /mcp as
    // JSON-RPC `tools/call` with the tool name `kubernaut_list_approval_requests`
    // (approval-live.ts); the operational tools (`kubernaut_approve`,
    // `kubernaut_cancel`, `kubernaut_complete_no_action`) use the same path
    // and method, so the path alone proves nothing — the FRAME is asserted,
    // and only while the approvals route is on screen (ASVS V4.1/V4.5: no
    // undeclared surface touched, no undeclared operation invoked).
    const requests: Array<{ path: string; pagePath: string; mcpFrame?: unknown }> = [];
    page.on("request", (request) => {
      const url = new URL(request.url());
      if (url.origin !== new URL(test.info().project.use.baseURL!).origin) return;
      if (/^\/(api|a2a|mcp)(\/|$)/.test(url.pathname)) {
        const body = url.pathname === "/mcp" ? request.postData() : null;
        requests.push({
          path: `${url.pathname}${url.search}`,
          pagePath: new URL(page.url()).pathname,
          mcpFrame: body === null || body === "" ? undefined : safeJson(body),
        });
      }
    });
    await stubCatalog(page, tallRecords);
    await page.setViewportSize({ width: 1280, height: 720 });
    await page.goto("/workflows");
    await expect(page.getByText(`Loaded workflow versions: ${tallRecords.length}`)).toBeVisible();
    await page.getByRole("link", { name: /^Open workflow/ }).first().click();
    await expect(page.getByRole("heading", { name: "Workflow detail", level: 1 })).toBeVisible();
    // The contextual return (NAV-03/RAR-07 shape): back to the catalog.
    await page.getByRole("link", { name: "Back to catalog" }).click();
    await expect(page.getByText(`Loaded workflow versions: ${tallRecords.length}`)).toBeVisible();
    await page.getByRole("link", { name: "Approvals", exact: true }).first().click();
    await expect(page.getByRole("heading", { name: "Approvals", level: 1 })).toBeVisible();
    await page.getByRole("link", { name: "Workflows" }).first().click();
    await expect(page.getByText(`Loaded workflow versions: ${tallRecords.length}`)).toBeVisible();

    // #358 (ADR-014 Rev 1, #373 cutover): the retired hidden-slot chat took
    // its always-mounted composer with it. With no session opened, the
    // chat-surface host mounts NO presenter and NO transport (O01/O02: the
    // host itself stays mounted — its only projections are the rule-10 nav
    // count and the Investigations-list entry, both invisible at zero
    // sessions); the journey must still issue only declared reads.
    await expect(page.locator(".kn-chat")).toHaveCount(0);

    expect(requests.length).toBeGreaterThan(0);
    for (const { path, pagePath, mcpFrame } of requests) {
      const declaredWorkflowRead = path === WORKFLOWS_API || path.startsWith(`${WORKFLOWS_API}/`);
      const declaredApprovalsRead = isDeclaredApprovalsRead(path, pagePath, mcpFrame);
      expect(
        declaredWorkflowRead || declaredApprovalsRead,
        `undeclared request ${path} (frame: ${JSON.stringify(mcpFrame)}) at ${pagePath}`,
      ).toBe(true);
    }
  });
});

test.describe("NAV-04: navigation follows the authoritative deployment mode, never a count", () => {
  test("fleet keeps the Clusters nav entry with exactly one registry cluster, current indication intact", async ({ page }) => {
    // N04: nav depends on the authoritative fleet mode, not a cluster count —
    // a one-cluster fleet remains fleet. navigationFor has no count input, so
    // this is the regression guard for exactly that structure.
    await page.addInitScript(() => {
      window.__KUBERNAUT_CONFIG__ = window.__KUBERNAUT_CONFIG__ || { deploymentMode: "fleet" };
    });
    await page.route(`**${CLUSTERS_API}`, (route) =>
      fulfill(route, 200, {
        state: "success",
        source: "fleet-cluster-registry",
        observed_at: "2026-02-01T09:00:00Z",
        completeness: "complete",
        topology: "fleet",
        items: [
          { cluster_id: "only-spoke", classification: "production", missing_fields: ["provider", "kubernetes_version", "node_count", "last_seen", "health"] },
        ],
      }));
    await page.setViewportSize({ width: 1280, height: 720 });
    await page.goto("/clusters");
    await expect(page.getByRole("heading", { name: "Clusters", level: 1 })).toBeVisible();
    await expect(page.getByText("Registry ID: only-spoke")).toBeVisible();
    const nav = page.getByRole("navigation", { name: "Console navigation" });
    const clustersLink = nav.getByRole("link", { name: "Clusters" });
    await expect(clustersLink).toBeVisible();
    await expect(clustersLink).toHaveAttribute("aria-current", "page");
  });

  test("local omits the Clusters nav entry and a direct route fails closed (AC-6/CC6.1)", async ({ page }) => {
    await page.addInitScript(() => {
      window.__KUBERNAUT_CONFIG__ = { deploymentMode: "local" };
    });
    await page.setViewportSize({ width: 1280, height: 720 });
    await page.goto("/");
    const nav = page.getByRole("navigation", { name: "Console navigation" });
    await expect(nav.getByRole("link", { name: "Clusters" })).toHaveCount(0);
    // A direct link is not a grant: local mode has no fleet registry, and a
    // stubbed authoritative denial renders content-free.
    await page.route(`**${CLUSTERS_API}`, (route) =>
      fulfill(route, 403, { state: "forbidden", request_id: "req-nav4", message: "fleet registry is not available in local mode" }));
    await page.goto("/clusters");
    await expect(page.getByRole("heading", { name: "Clusters", level: 1 })).toBeVisible();
    await expect(page.getByText(/Cluster registry read: Access denied/i)).toBeVisible();
    await expect(page.getByText(/Registry ID:/)).toHaveCount(0);
  });

  test("an unknown topology never borrows local and hides the Clusters entry behind the honest unavailable label", async ({ page }) => {
    // No init script: this lane's static runtime-config fallback leaves the
    // mode unset, which is the fail-closed unknown — never a silent local.
    await page.setViewportSize({ width: 1280, height: 720 });
    await page.goto("/");
    const nav = page.getByRole("navigation", { name: "Console navigation" });
    await expect(nav.getByRole("link", { name: "Clusters" })).toHaveCount(0);
    await expect(nav.getByText("Topology unavailable")).toBeVisible();
  });

  test("a cluster filter in local mode is rejected honestly and never widens the read (V4.5)", async ({ page }) => {
    // NAV-04 "invalid filters never widen": a named cluster filter is out of
    // scope in local mode — it is rejected with an explicit reason and NO
    // request is issued (dropping the filter and reading the whole hub
    // inventory would be exactly the widening this clause forbids).
    await page.addInitScript(() => {
      window.__KUBERNAUT_CONFIG__ = { deploymentMode: "local" };
    });
    const requests: string[] = [];
    page.on("request", (request) => {
      const url = new URL(request.url());
      if (/^\/(api|a2a|mcp)(\/|$)/.test(url.pathname)) requests.push(url.pathname);
    });
    await page.setViewportSize({ width: 1280, height: 720 });
    await page.goto("/resources?cluster=cluster-that-does-not-exist");
    await expect(page.getByRole("heading", { name: "Managed resources", level: 1 })).toBeVisible();
    await expect(page.getByText(/A cluster filter cannot be applied in local mode\./)).toBeVisible();
    await expect(page.getByText(/Resource ID:/)).toHaveCount(0);
    expect(requests).toEqual([]);
  });

  test("an unknown fleet cluster filter is echoed exactly and never widens the read (V4.5)", async ({ page }) => {
    // In fleet mode a present filter is in scope: it must travel to the read
    // verbatim (never dropped, which would widen the request to an
    // unfiltered list) and the honest no-rows state renders — never
    // another record or an unfiltered row.
    await page.addInitScript(() => {
      window.__KUBERNAUT_CONFIG__ = { deploymentMode: "fleet" };
    });
    const requestQueries: string[] = [];
    // The query string is part of the URL: the glob needs a trailing wildcard
    // to catch `?cluster_id=…` (the catch-all 503 would otherwise swallow it).
    await page.route(`**${RESOURCES_API}**`, async (route) => {
      requestQueries.push(new URL(route.request().url()).searchParams.get("cluster_id") ?? "");
      await fulfill(route, 200, {
        state: "empty",
        observed_at: "2026-12-02T12:00:00Z",
        freshness: { state: "fresh", as_of: "2026-12-02T12:00:00Z" },
        completeness: "complete",
        items: [],
      });
    });
    await page.setViewportSize({ width: 1280, height: 720 });
    await page.goto("/resources?cluster=cluster-that-does-not-exist");
    await expect(page.getByRole("heading", { name: "Managed resources", level: 1 })).toBeVisible();
    await expect(page.getByText(/Resource ID:/)).toHaveCount(0);
    await expect(page.getByText(/Cluster filter: cluster-that-does-not-exist/)).toBeVisible();
    expect(requestQueries.length).toBeGreaterThanOrEqual(1);
    for (const clusterId of requestQueries) {
      expect(clusterId).toBe("cluster-that-does-not-exist");
    }
  });
});
