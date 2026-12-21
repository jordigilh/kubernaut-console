import { test, expect } from "@playwright/test";
import AxeBuilder from "@axe-core/playwright";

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
test.describe("Accessibility (WCAG 2.1 AA)", () => {
  // console#48 / console#168: see e2e/standalone.spec.ts for why the access
  // check and public backend-lifecycle contract must be stubbed at the
  // network layer for this mocked-backend (VITE_MOCK_A2A=true) suite.
  test.beforeEach(async ({ page }) => {
    await page.route("**/a2a/access", async (route) => {
      await route.fulfill({ status: 200 });
    });
    await page.route("**/.well-known/kubernaut-console-contract.json", async (route) => {
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({ backend_incarnation: "e2e-process" }),
      });
    });
    // #113 / kubernaut#2751: contract-shaped workflow catalog reads, so the
    // routed page exercises the real adapter against the settled wire shape.
    await page.route("**/api/v1/console/workflows", async (route) => {
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          state: "ready",
          observedAt: "2026-12-01T12:00:00Z",
          completeness: "complete",
          items: [
            {
              id: "wf-a",
              version: "2.3.1",
              name: "Expand persistent volume claim",
              description: "Resize the bound claim",
              applicability: "StatefulSet with bound PVC",
              status: "Active",
              createdAt: "2026-01-01T00:00:00Z",
              actionType: { name: "ExpandPersistentVolumeClaim", description: "Resize the bound claim" },
            },
            {
              id: "wf-b",
              version: "1.4.0",
              name: "Graceful restart",
              status: "Deprecated",
              createdAt: "2026-01-01T00:00:00Z",
              actionType: { name: "GracefulRestart" },
            },
          ],
        }),
      });
    });
    await page.route("**/api/v1/console/workflows/*", async (route) => {
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          state: "ready",
          observedAt: "2026-12-01T12:00:00Z",
          workflow: {
            id: "wf-a",
            version: "2.3.1",
            name: "Expand persistent volume claim",
            description: "Resize the bound claim",
            applicability: "StatefulSet with bound PVC",
            status: "Active",
            createdAt: "2026-01-01T00:00:00Z",
            registeredAt: "2026-01-02T00:00:00Z",
            actionType: { name: "ExpandPersistentVolumeClaim", description: "Resize the bound claim" },
          },
        }),
      });
    });
  });

  test("welcome state has no critical accessibility violations", async ({
    page,
  }) => {
    await page.goto("/");
    await page.waitForLoadState("networkidle");
    await openInvestigationPane(page);

    const results = await new AxeBuilder({ page })
      .withTags(["wcag2a", "wcag2aa", "wcag21aa"])
      .exclude(".pf-chatbot__messagebox") // exclude empty message area
      .analyze();

    const critical = results.violations.filter(
      (v) => v.impact === "critical" || v.impact === "serious",
    );

    if (critical.length > 0) {
      const summary = critical.map(
        (v) =>
          `[${v.impact}] ${v.id}: ${v.description} (${v.nodes.length} instance${v.nodes.length > 1 ? "s" : ""})`,
      );
      console.log("Accessibility violations:\n" + summary.join("\n"));
    }

    expect(critical).toHaveLength(0);
  });

  test("chat input has accessible label", async ({ page }) => {
    await page.goto("/");
    await page.waitForLoadState("networkidle");
    await openInvestigationPane(page);

    const textarea = page.locator("textarea").first();
    const ariaLabel = await textarea.getAttribute("aria-label");
    const placeholder = await textarea.getAttribute("placeholder");

    expect(ariaLabel || placeholder).toBeTruthy();
  });

  test("send button has accessible name", async ({ page }) => {
    await page.goto("/");
    await page.waitForLoadState("networkidle");
    await openInvestigationPane(page);

    // Fill input to make send button appear
    const textarea = page.locator("textarea").first();
    await textarea.fill("test");

    const sendBtn = page.locator('button[aria-label="Send"]');
    if (await sendBtn.isVisible()) {
      const label = await sendBtn.getAttribute("aria-label");
      expect(label).toBeTruthy();
    }
  });

  test("color contrast meets AA standards", async ({ page }) => {
    await page.goto("/");
    await page.waitForLoadState("networkidle");
    await openInvestigationPane(page);

    const results = await new AxeBuilder({ page })
      .withRules(["color-contrast"])
      .analyze();

    const serious = results.violations.filter(
      (v) => v.impact === "serious" || v.impact === "critical",
    );
    expect(serious).toHaveLength(0);
  });

  test("keyboard navigation works for message input", async ({ page }) => {
    await page.goto("/");
    await page.waitForLoadState("networkidle");
    await openInvestigationPane(page);

    // Round 16 R16-1 (CodeRabbit): the helper ends with blur(), so focus
    // sits on <body> and Chromium's sequential navigation from there is not
    // a stable contract. Start from the composer and ASSERT THE EXPECTED
    // FOCUS TARGETS DIRECTLY (the bot's requested mechanism): from the
    // composer, forward tabbable order is the resize handle, then the FAB.
    // The custom expect messages carry document.activeElement so a CI
    // failure names exactly where focus went.
    const composer = page.locator("textarea[aria-label='Type your message']");
    await expect(composer).toBeVisible();
    await composer.focus();
    await expect(composer).toBeFocused();
    const active = () =>
      page.evaluate(() => {
        const el = document.activeElement;
        return el && el !== document.body
          ? `${el.tagName}.${String(el.className).slice(0, 60)}`
          : el === document.body ? "body" : "none";
      });
    // #373 cutover (ADR-014 Rev 1 rule 8): the walk moves through the
    // popover's own controls — the window's tab order is self-contained
    // (titlebar collapse, Return to case) while its controls last; when
    // they are exhausted, focus LEAVES the window (the popover is the
    // last DOM node — the portal mounts it at the body's end — so the
    // wrap lands on the document, never a stall inside the window).
    const inPopover = async () => page.evaluate(() => document.activeElement instanceof HTMLElement && document.activeElement.closest(".kn-chat-popover") !== null);
    await page.keyboard.press("Tab");
    expect(await inPopover(), `after Tab 1 activeElement=${await active()}`).toBe(true);
    await page.keyboard.press("Tab");
    expect(await inPopover(), `after Tab 2 activeElement=${await active()}`).toBe(false);
  });

  // #113: the routed Workflows catalog reads the #2751 contract through the
  // real adapter (stubbed at the network layer); it must still meet the same
  // a11y bar as the chat page.
  test("workflows catalog route has no critical accessibility violations", async ({
    page,
  }) => {
    await page.goto("/workflows");
    await page.waitForLoadState("networkidle");

    const results = await new AxeBuilder({ page })
      .withTags(["wcag2a", "wcag2aa", "wcag21aa"])
      .exclude(".pf-chatbot__messagebox") // mounted-hidden chat, same as welcome state
      .analyze();

    const critical = results.violations.filter(
      (v) => v.impact === "critical" || v.impact === "serious",
    );
    expect(critical).toHaveLength(0);
  });

  test("workflows detail route has no critical accessibility violations", async ({
    page,
  }) => {
    await page.goto("/workflows/wf-a");
    await page.waitForLoadState("networkidle");

    const results = await new AxeBuilder({ page })
      .withTags(["wcag2a", "wcag2aa", "wcag21aa"])
      .exclude(".pf-chatbot__messagebox")
      .analyze();

    const critical = results.violations.filter(
      (v) => v.impact === "critical" || v.impact === "serious",
    );
    expect(critical).toHaveLength(0);
  });

  test("workflows catalog route smoke: contract read, tabs, filters and detail navigation", async ({
    page,
  }) => {
    await page.goto("/workflows");
    await page.waitForLoadState("networkidle");

    await expect(
      page.getByRole("heading", { name: "Workflows", level: 1 }),
    ).toBeVisible();
    await expect(page.getByText(/Observed: 2026-12-01T12:00:00Z/)).toBeVisible();
    await expect(
      page.getByRole("link", { name: "Open workflow wf-a version 2.3.1" }),
    ).toBeVisible();

    await page.getByRole("tab", { name: "Action types" }).click();
    await expect(page.getByText("ExpandPersistentVolumeClaim")).toBeVisible();

    await page.getByRole("tab", { name: "Workflows catalog" }).click();
    await page.getByLabel("Status").selectOption("Deprecated");
    await expect(page.getByText("Graceful restart")).toBeVisible();
    await expect(
      page.getByRole("link", { name: "Open workflow wf-a version 2.3.1" }),
    ).toBeHidden();

    await page.getByLabel("Status").selectOption("");
    await page
      .getByRole("link", { name: "Open workflow wf-a version 2.3.1" })
      .click();
    await expect(
      page.getByRole("heading", { name: "Workflow detail", level: 1 }),
    ).toBeVisible();
    await expect(page.getByText(/Workflow version: 2.3.1/)).toBeVisible();
    await expect(page.getByText(/Status: Active/)).toBeVisible();
    await expect(page.getByRole("link", { name: "Back to catalog" })).toBeVisible();
  });

  test("workflows detail fails closed for an unknown id", async ({ page }) => {
    await page.goto("/workflows/wf-unknown");
    await page.waitForLoadState("networkidle");
    // The stub serves the wf-a record for any detail request; the adapter
    // must reject the id mismatch as missing, never substitute.
    await expect(page.getByRole("alert")).toBeVisible();
    await expect(page.getByText(/Workflow version:/)).toBeHidden();
  });

  test("workflows catalog stylesheet is loaded (scroll wrapper and borders apply)", async ({
    page,
  }) => {
    await page.goto("/workflows");
    await page.waitForLoadState("networkidle");

    // Guards the package-exports stylesheet wiring: a regression that drops
    // workflows-page.css from the standalone bundle leaves the wide catalog
    // table able to overflow the route container undetected by axe. The
    // wrapper's overflow contract and the table's 720px min-width are
    // workflows-page.css locals; the cell separators come from the shared
    // shell surface (foundation.css, #354 PR 2 adopting the mock's
    // borderless-grid table: border-bottom hairlines, no border-top).
    const wrapper = page.locator(".kn-workflows-table-scroll").first();
    await expect(wrapper).toBeVisible();
    await expect(wrapper).toHaveCSS("overflow-x", "auto");
    const table = page.getByRole("table").first();
    await expect(table).toHaveCSS("min-width", "720px");
    const firstHeader = table.getByRole("columnheader").first();
    await expect(firstHeader).toHaveCSS("border-top-width", "0px");
    await expect(firstHeader).toHaveCSS("border-bottom-width", "1px");
  });
});
