import { expect, test, type Page, type Route } from "@playwright/test";
import AxeBuilder from "@axe-core/playwright";

// #175 first acceptance bullet — browser/device/accessibility qualification
// evidence against the mocked production lane: the real standalone app
// (production entrypoint, real ConsoleApp routing and ConsoleShell) with the
// network stubbed at the frozen /api contract surface. This spec records
// browser-tier qualification evidence only; it is not a cross-browser,
// real-device, screen-reader or pilot-readiness claim (live lane #184).
//
// Matrix (docs/tests/175/TEST_PLAN.md):
// - keyboard navigation and focus behavior (traversal, route focus, hidden
//   chat, More menu, visible focus indicators);
// - zoom/responsive widths (no document overflow, tables own overflow,
//   200%-zoom emulation by halved CSS viewport, focus geometry);
// - virtual keyboard at phone widths (composer stays inside the viewport);
// - contrast and color-vision across the paired light/dark themes (axe
//   color-contrast, forced-colors emulation, text-not-color redundancy);
// - long-label/truncation behavior (contract-shaped long records never break
//   operability).
//
// Control objectives (presentation adjuncts, scoped engineering evidence):
// FedRAMP AC-6/AC-12, SOC 2 CC6.1/CC6.3, OWASP ASVS 5.0.0 V4.1/V4.5.

const API = "/api/v1/console/workflows";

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

const contractList = (items: Record<string, unknown>[]): Record<string, unknown> => ({
  state: "ready",
  observedAt: "2026-12-02T12:00:00Z",
  completeness: "complete",
  items,
});

/** The 300+-character qualification labels: names, descriptions, IDs. */
const longLabelRecord = contractRecord({
  id: "a".repeat(64) + "-1111-2222-3333-444455556666",
  name: `Restart ${"a-very-long-operational-label-".repeat(8)}worker nodes`,
  description: `A deliberate qualification record whose description ${"runs far beyond any column width ".repeat(6)}and must wrap or scroll inside its cell.`,
  applicability: `Node group ${"z".repeat(120)}`,
});

async function stubWorkflows(page: Page, items: Record<string, unknown>[]) {
  // Catch-all first so a regression that issues an unrouted /api read fails
  // loudly instead of reaching a real service (same discipline as the other
  // production specs).
  await page.route("**/api/**", (route) => fulfill(route, 503, { state: "unavailable", message: "unrouted" }));
  await page.route(`**${API}`, (route) => fulfill(route, 200, contractList(items)));
  await page.route(`**${API}/*`, (route) =>
    fulfill(route, 200, { state: "ready", observedAt: "2026-12-02T12:00:00Z", completeness: "complete", workflow: items[0] }));
}

async function noDocumentOverflow(page: Page) {
  const sizes = await page.evaluate(() => ({
    width: document.documentElement.clientWidth,
    scroll: document.documentElement.scrollWidth,
  }));
  expect(sizes.scroll).toBeLessThanOrEqual(sizes.width);
}

/** Asserts a locator's box lies fully inside the current viewport (nothing a
 *  user must see or hit is hidden behind fixed/sticky chrome or below the
 *  virtual-keyboard fold). */
async function expectInsideViewport(page: Page, locator: ReturnType<Page["locator"]>) {
  const box = await locator.boundingBox();
  const viewport = page.viewportSize();
  expect(box, "expected a rendered box").toBeTruthy();
  expect(box!.y).toBeGreaterThanOrEqual(0);
  expect(box!.x).toBeGreaterThanOrEqual(0);
  expect(box!.y + box!.height).toBeLessThanOrEqual(viewport!.height + 0.5);
  expect(box!.x + box!.width).toBeLessThanOrEqual(viewport!.width + 0.5);
}

test.beforeEach(async ({ page }) => {
  await page.route("**/api/**", (route) => fulfill(route, 503, { state: "unavailable", message: "unrouted" }));
});

test.describe("keyboard navigation and focus behavior", () => {
  test("E2E-CONSOLE-175-001: tab traversal reaches shell, chat and composer with visible focus indicators", async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 720 });
    await page.goto("/");
    const composer = page.getByRole("textbox", { name: /type your message/i });
    await expect(composer).toBeVisible();

    // Keyboard focus (Tab, not programmatic) so :focus-visible applies. The
    // first stop is the chat's skip link (`.kn-sr-only` skip to composer) or
    // the header return-to-chat link depending on DOM order — both are real
    // first stops for a keyboard operator; the traversal must then reach the
    // composer without ever focusing an off-screen or invisible control.
    await page.keyboard.press("Tab");
    const firstStop = page.locator(":focus");
    await expect(firstStop).toBeVisible();
    await expect(firstStop).toHaveRole("link");
    for (let i = 0; i < 30 && !(await composer.evaluate((el) => el === document.activeElement)); i += 1) {
      await page.keyboard.press("Tab");
      const focused = page.locator(":focus");
      // Every intermediate stop is visible: no focus lands in hidden content.
      await expect(focused).toBeVisible();
    }
    await expect(composer).toBeFocused();
    await expectInsideViewport(page, composer);
    // The keyboard-focused shell control shows a visible outline (not just a
    // DOM rect): a keyboard operator can always see where they are.
    const nav = page.getByRole("link", { name: "Approvals" });
    await nav.focus();
    await page.keyboard.press("Tab");
    await page.keyboard.press("Shift+Tab");
    await expect(nav).toBeFocused();
    await expect(nav).toHaveCSS("outline-style", "solid");
  });

  test("E2E-CONSOLE-175-002: a route change lands focus on the labelled route container", async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 720 });
    await page.goto("/");
    await page.getByRole("link", { name: "Workflows" }).click();
    const route = page.locator(".kn-console-route");
    await expect(route).toBeFocused();
    // The destination is announced by its labelled group, not a generic one.
    await expect(route).toHaveAttribute("aria-label", "Workflows");
    await expect(page.getByRole("heading", { name: "Workflows", level: 1 })).toBeVisible();
  });

  test("E2E-CONSOLE-175-003: the mounted-hidden chat is not keyboard-reachable on another route", async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 720 });
    await stubWorkflows(page, [contractRecord()]);
    await page.goto("/workflows");
    await expect(page.getByRole("heading", { name: "Workflows", level: 1 })).toBeVisible();
    // The chat stays mounted (O02) but hidden: none of its controls may hold
    // tab focus, or a keyboard operator lands in invisible content.
    const hiddenChat = page.locator(".kn-console-chat[hidden]");
    await expect(hiddenChat).toBeAttached();
    // display:none removes the controls from the tab order; a raw DOM count
    // would flag elements the browser never offers to keyboard users.
    const tabbableInHiddenChat = await hiddenChat.evaluate((el) =>
      [...el.querySelectorAll("a[href], button:not([disabled]), textarea, input, select, [tabindex]:not([tabindex='-1'])")]
        .filter((node) => (node as HTMLElement).offsetParent !== null).length,
    );
    expect(tabbableInHiddenChat).toBe(0);
    // Bounded traversal from the top never focuses the hidden composer.
    for (let i = 0; i < 30; i += 1) {
      await page.keyboard.press("Tab");
      const inChat = await page.evaluate(() =>
        document.activeElement !== null && document.activeElement.closest(".kn-console-chat[hidden]") !== null,
      );
      expect(inChat).toBe(false);
      if (await page.evaluate(() => document.activeElement?.tagName === "TEXTAREA")) break;
    }
  });

  test("E2E-CONSOLE-175-004: phone More menu opens, escapes and keeps focus on visible controls", async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto("/");
    const more = page.getByRole("button", { name: "More" });
    await expect(more).toBeVisible();
    await page.keyboard.press("Tab");
    await page.keyboard.press("Tab");
    await more.focus();
    await page.keyboard.press("Enter");
    await expect(more).toHaveAttribute("aria-expanded", "true");
    // The focused control stays fully visible below the shell header.
    await expectInsideViewport(page, more);
    await page.keyboard.press("Escape");
    await expect(more).toBeFocused();
    await expect(more).toHaveAttribute("aria-expanded", "false");
    // Tab out of the closed menu never traps focus in hidden links.
    await page.keyboard.press("Tab");
    const inHiddenSecondary = await page.evaluate(() =>
      document.activeElement !== null && document.activeElement.closest('.kn-foundation-secondary[data-open="false"]') !== null,
    );
    expect(inHiddenSecondary).toBe(false);
  });

  test("E2E-CONSOLE-175-005: the theme toggle is keyboard-operable and flips the paired theme", async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 720 });
    await page.goto("/");
    const shell = page.locator(".kn-foundation");
    await expect(shell).toHaveAttribute("data-theme", "light");
    const toggle = page.getByRole("button", { name: "Switch to dark theme" });
    await toggle.focus();
    await page.keyboard.press("Enter");
    await expect(shell).toHaveAttribute("data-theme", "dark");
    await expect(page.getByRole("button", { name: "Switch to light theme" })).toBeFocused();
    await page.keyboard.press("Space");
    await expect(shell).toHaveAttribute("data-theme", "light");
  });
});

test.describe("zoom and responsive widths", () => {
  for (const theme of ["light", "dark"] as const) {
    for (const width of [320, 390, 620, 700, 1024, 1440]) {
      test(`E2E-CONSOLE-175-010: ${theme} ${width}px chat and catalog reflow without document overflow`, async ({ page }) => {
        await stubWorkflows(page, [contractRecord()]);
        await page.setViewportSize({ width, height: 844 });
        await page.goto("/");
        if (theme === "dark") await page.getByRole("button", { name: "Switch to dark theme" }).click();
        await expect(page.getByRole("textbox", { name: /type your message/i })).toBeVisible();
        await noDocumentOverflow(page);
        // At phone widths the secondary nav sits behind More; the catalog is
        // reached the way a user reaches it, and the route still reflows.
        if (width <= 699) {
          await page.getByRole("button", { name: "More" }).click();
          await page.getByRole("link", { name: "Workflows" }).click();
        } else {
          await page.getByRole("link", { name: "Workflows" }).click();
        }
        await expect(page.getByRole("heading", { name: "Workflows", level: 1 })).toBeVisible();
        await noDocumentOverflow(page);
      });
    }
  }

  test("E2E-CONSOLE-175-011: 200% zoom emulation (halved CSS viewport) keeps every route reflowed", async ({ page }) => {
    // WCAG 1.4.4 200% zoom is emulated by halving the CSS viewport
    // (1280->640, 390->... kept as phone widths separately). This is
    // emulation, not real browser zoom; the limit is recorded in the test
    // plan and real-device zoom is pilot work (#184).
    await stubWorkflows(page, [contractRecord()]);
    for (const [width, height] of [[640, 720], [720, 360]] as const) {
      await page.setViewportSize({ width, height });
      await page.goto("/workflows");
      await expect(page.getByRole("heading", { name: "Workflows", level: 1 })).toBeVisible();
      await noDocumentOverflow(page);
      await page.getByRole("link", { name: "Chat", exact: true }).click();
      await expect(page.getByRole("textbox", { name: /type your message/i })).toBeVisible();
      await noDocumentOverflow(page);
      await expectInsideViewport(page, page.getByRole("textbox", { name: /type your message/i }));
    }
  });

  test("E2E-CONSOLE-175-012: the wide catalog table owns its overflow at phone width", async ({ page }) => {
    await stubWorkflows(page, [longLabelRecord, contractRecord()]);
    await page.setViewportSize({ width: 320, height: 844 });
    await page.goto("/workflows");
    await expect(page.getByText("Loaded workflow versions: 2")).toBeVisible();
    await noDocumentOverflow(page);
    const wrapper = page.locator(".kn-workflows-table-scroll").first();
    await expect(wrapper).toHaveCSS("overflow-x", "auto");
    // The page scrolls the table, never horizontally itself: the wrapper is
    // exactly as wide as the route column.
    const wrapperBox = await wrapper.boundingBox();
    expect(wrapperBox!.width).toBeLessThanOrEqual(320);
  });

  test("E2E-CONSOLE-175-013: route focus after navigation is never hidden behind shell chrome", async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto("/");
    for (const name of ["Workflows", "Chat"]) {
      if (name === "Workflows") {
        await page.getByRole("button", { name: "More" }).click();
      }
      await page.getByRole("link", { name, exact: true }).click();
      const route = page.locator(".kn-console-route");
      await expect(route).toBeFocused();
      await expectInsideViewport(page, route);
    }
  });
});

test.describe("virtual keyboard at phone widths", () => {
  test("E2E-CONSOLE-175-020: the composer stays fully visible with half the viewport covered", async ({ page }) => {
    // A soft keyboard covers roughly half a phone viewport; the geometry the
    // app must keep is the composer inside the remaining visual space.
    await page.setViewportSize({ width: 390, height: 375 });
    await page.goto("/");
    const composer = page.getByRole("textbox", { name: /type your message/i });
    await expect(composer).toBeVisible();
    await composer.click();
    await expect(composer).toBeFocused();
    await expectInsideViewport(page, composer);
    // Typing still works: the focused composer accepts input.
    await composer.fill("qualification prompt");
    await expect(composer).toHaveValue("qualification prompt");
  });

  test("E2E-CONSOLE-175-021: focusing a below-the-fold control scrolls it into view", async ({ page }) => {
    await stubWorkflows(page, [contractRecord(), longLabelRecord]);
    await page.setViewportSize({ width: 390, height: 375 });
    await page.goto("/workflows");
    await expect(page.getByText("Loaded workflow versions: 2")).toBeVisible();
    // Tab to the last in-page link: native focus scrolling must reveal it
    // inside the viewport (design-and-navigation.md focus geometry).
    for (let i = 0; i < 40; i += 1) await page.keyboard.press("Tab");
    const focused = page.locator(":focus");
    await expect(focused).toBeVisible();
    await expectInsideViewport(page, focused);
  });
});

test.describe("contrast and color-vision across paired themes", () => {
  for (const theme of ["light", "dark"] as const) {
    test(`E2E-CONSOLE-175-030: ${theme} theme meets automated contrast on chat and catalog routes`, async ({ page }) => {
      await stubWorkflows(page, [contractRecord()]);
      await page.setViewportSize({ width: 1280, height: 720 });
      await page.goto("/");
      if (theme === "dark") await page.getByRole("button", { name: "Switch to dark theme" }).click();
      await page.getByRole("link", { name: "Workflows" }).click();
      await expect(page.getByRole("heading", { name: "Workflows", level: 1 })).toBeVisible();
      // Catalog with real records: contrast of record text, statuses and
      // links is what an operator must read.
      const results = await new AxeBuilder({ page })
        .withRules(["color-contrast"])
        .exclude(".pf-chatbot__messagebox") // mounted-hidden chat
        .analyze();
      const serious = results.violations.filter((v) => v.impact === "serious" || v.impact === "critical");
      expect(serious).toEqual([]);
      await page.getByRole("link", { name: "Chat", exact: true }).click();
      // Un-hiding the chat restarts its .kn-fade-in entrance animation at
      // opacity 0; measuring contrast mid-fade reports blended (washed-out)
      // colors. Wait for the animation to settle so axe measures the resting
      // presentation an operator actually reads.
      await expect
        .poll(() => page.locator(".kn-welcome").evaluate((el) => getComputedStyle(el).opacity), { timeout: 3000 })
        .toBe("1");
      const chatResults = await new AxeBuilder({ page })
        .withRules(["color-contrast"])
        .analyze();
      expect(chatResults.violations.filter((v) => v.impact === "serious" || v.impact === "critical")).toEqual([]);
    });
  }

  test("E2E-CONSOLE-175-031: forced-colors (high contrast) emulation keeps content and controls visible", async ({ page }) => {
    await stubWorkflows(page, [contractRecord(), longLabelRecord]);
    await page.emulateMedia({ forcedColors: "active" });
    await page.setViewportSize({ width: 1280, height: 720 });
    await page.goto("/workflows");
    await expect(page.getByText("Loaded workflow versions: 2")).toBeVisible();
    const link = page.getByRole("link", { name: /^Open workflow/ }).first();
    await expect(link).toBeVisible();
    const box = await link.boundingBox();
    expect(box!.width).toBeGreaterThan(0);
    expect(box!.height).toBeGreaterThan(0);
    await page.emulateMedia({ forcedColors: "none" });
  });

  test("E2E-CONSOLE-175-032: status and read-state meaning is carried by text, not color alone", async ({ page }) => {
    await stubWorkflows(page, [
      contractRecord({ status: "Deprecated" }),
      contractRecord({ id: "11111111-2222-3333-4444-555566667777", status: "Active" }),
    ]);
    await page.setViewportSize({ width: 1280, height: 720 });
    await page.goto("/workflows");
    // A color-blind or monochrome operator reads the same facts: statuses are
    // table text in the catalog and labelled fields on the detail route.
    await expect(page.getByRole("cell", { name: "Deprecated", exact: true })).toBeVisible();
    await expect(page.getByRole("cell", { name: "Active", exact: true })).toBeVisible();
    // Read states are announced as text (and alert/status roles for AT).
    await page.route(`**${API}`, (route) => fulfill(route, 403, { state: "forbidden", message: "Capability not granted.", request_id: "r-1" }));
    await page.reload();
    await expect(page.getByText("Workflow catalog read: Access denied")).toBeVisible();
    await expect(page.getByRole("alert")).toBeVisible();
  });
});

test.describe("long-label and truncation behavior", () => {
  for (const theme of ["light", "dark"] as const) {
    for (const width of [320, 390, 1280]) {
      test(`E2E-CONSOLE-175-040: ${theme} ${width}px long records wrap without breaking operability`, async ({ page }) => {
        await stubWorkflows(page, [longLabelRecord, contractRecord()]);
        await page.setViewportSize({ width, height: 844 });
        await page.goto("/workflows");
        if (theme === "dark") await page.getByRole("button", { name: "Switch to dark theme" }).click();
        await expect(page.getByText("Loaded workflow versions: 2")).toBeVisible();
        await noDocumentOverflow(page);
        // The record's own link is a focus target: it must stay inside the
        // viewport and be operable, never clipped by the table wrapper.
        const link = page.getByRole("link", { name: /^Open workflow/ }).first();
        await link.focus();
        await expectInsideViewport(page, link);
        // Long text wraps inside its cell (overflow-wrap) rather than
        // overflowing the page.
        const nameCell = page.getByText(/^Restart a-very-long-operational-label/).first();
        await expect(nameCell).toBeVisible();
        await noDocumentOverflow(page);
        // Detail route with the same long record: the long ID renders and
        // the Back link stays operable.
        await link.click();
        await expect(page.getByRole("heading", { name: "Workflow detail", level: 1 })).toBeVisible();
        await noDocumentOverflow(page);
        const back = page.getByRole("link", { name: "Back to catalog" });
        await expect(back).toBeVisible();
        await back.focus();
        await expectInsideViewport(page, back);
      });
    }
  }
});
