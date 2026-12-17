import { expect, test, type Page, type Route } from "@playwright/test";
import AxeBuilder from "@axe-core/playwright";

/**
 * #358 (ADR-014): the /chat route is retired — the investigation dock is
 * the console's chat surface on every screen. Opens a fresh pane from the
 * FAB so composer-level assertions keep their meaning.
 */
async function openInvestigationPane(page: import("@playwright/test").Page) {
  await page.getByRole("button", { name: /new investigation/i }).first().click();
  await page.getByRole("button", { name: /start investigation/i }).click();
  // ADR-014 §4 + CodeRabbit #360 finding 1: at viewport widths of 699px or
  // less the pane collapses (display:none) — the ENTRY STRIP is the visible
  // surface. Wait for whichever the viewport shows, never a hidden composer.
  await page.locator(".kn-dock-entry, textarea").first().waitFor({ state: "visible" });
  // #358: the welcome state mounts with kn-fade-in (0.4s); axe sampling the
  // animation mid-flight composites translucent text against the backdrop
  // and reports phantom contrast failures (the retired /chat page had
  // finished animating before axe ran). Wait for mount animations to finish.
  await page.evaluate(() => Promise.all(document.getAnimations().map((animation) => animation.finished.catch(() => {}))));
  // The popover's Start button unmounts on click; Chromium continues
  // sequential tab navigation from that removed position (next Tab lands on
  // the FAB, then wraps to <body> and stalls). Reset focus so any traversal
  // that follows starts from the document's first tabbable.
  await page.evaluate(() => { (document.activeElement as HTMLElement | null)?.blur(); });
}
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
    await page.waitForLoadState("networkidle");
    await openInvestigationPane(page);
const composer = page.getByRole("textbox", { name: /type your message/i });
    await expect(composer).toBeVisible();

    // Keyboard focus (Tab, not programmatic) so :focus-visible applies. The
    // popover teardown in openInvestigationPane leaves Chromium's sequential
    // navigation position at the END of the tab order (next Tab would land
    // on the FAB, then wrap to <body> before restarting). Start the
    // traversal deterministically at the first visible tabbable; the walk
    // must then reach the composer without ever focusing an off-screen or
    // invisible control.
    const firstFound = await page.evaluate(() => {
      const first = [...document.querySelectorAll<HTMLElement>("a[href], button:not([disabled]), textarea, input, select, [tabindex]:not([tabindex='-1'])")]
        .find((el) => el.offsetParent !== null);
      first?.focus();
      return first !== undefined;
    });
    expect(firstFound).toBe(true);
    await page.keyboard.press("Tab");
    const firstStop = page.locator(":focus");
    await expect(firstStop).toBeVisible();
    for (let i = 0; i < 80 && !(await composer.evaluate((el) => el === document.activeElement)); i += 1) {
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
    // #358 (ADR-014): the retired hidden-slot chat took its always-mounted
    // composer with it — with no pane opened there is NO chat DOM at all
    // (the dock is the conversation surface; its FAB is the only chat
    // control). The keyboard contract that remains: nothing invisible is
    // reachable, and no chat content holds focus on a routed screen.
    await expect(page.locator(".kn-chat")).toHaveCount(0);
    // Bounded traversal from the top never focuses chat content: every stop
    // stays outside a presenter (none exists) and inside visible content.
    for (let i = 0; i < 30; i += 1) {
      await page.keyboard.press("Tab");
      const inChat = await page.evaluate(() =>
        document.activeElement !== null && document.activeElement.closest(".kn-chat") !== null,
      );
      expect(inChat).toBe(false);
    }
  });

  test("E2E-CONSOLE-175-006: phone-width tab traversal shows a focus indicator on every stop", async ({ page }) => {
    await stubWorkflows(page, [contractRecord()]);
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto("/");
    await page.waitForLoadState("networkidle");
    await openInvestigationPane(page);
    // ADR-014 §4 (CodeRabbit #360 finding 1): at 390px the pane collapses —
    // the ENTRY STRIP is the chat surface. The composer is deliberately
    // hidden; the traversal must never reach into it.
    await expect(page.locator(".kn-dock-entry").first()).toBeVisible();
    await expect(page.locator(".kn-dock-pane")).toBeHidden();
    // Derive the bound from the actual in-page tabbable count so the sweep
    // provably covers the whole order (plus wrap-around slack). Assumptions:
    // offsetParent !== null also excludes position:fixed tabbables (none
    // exist on these routes today — the only fixed element is the modal
    // backdrop), and wrap detection relies on headless Chromium moving
    // focus to <body> after the last tabbable, which is deterministic in
    // this lane.
    const tabbableCount = await page.evaluate(() =>
      [...document.querySelectorAll<HTMLElement>("a[href], button:not([disabled]), textarea, input, select, [tabindex]:not([tabindex='-1'])")]
        .filter((el) => el.offsetParent !== null).length,
    );
    expect(tabbableCount).toBeGreaterThan(0);
    let sawDockSurface = false;
    let wrapped = false;
    for (let i = 0; i < tabbableCount + 5 && !wrapped; i += 1) {
      await page.keyboard.press("Tab");
      const stop = await page.evaluate(() => {
        const el = document.activeElement as HTMLElement | null;
        if (!el || el === document.body) return null;
        // The visible focus indicator may live on the element or on its
        // focus-delegate wrapper (the chat composer delegates its ring).
        const indicator = el.closest("[data-focus-delegate]") ?? el;
        const style = getComputedStyle(indicator);
        const rect = el.getBoundingClientRect();
        return {
          isDockSurface: el.closest(".kn-dock-overlay") !== null,
          isHiddenPane: el.closest(".kn-dock-pane") !== null,
          outline: style.outlineStyle,
          outlineWidth: style.outlineWidth,
          visible: getComputedStyle(el).visibility === "visible" && rect.width > 0 && rect.height > 0,
          top: rect.top,
          bottom: rect.bottom,
        };
      });
      // Focus reaching the document body means the tab order wrapped past
      // the last in-page control: the traversal is complete.
      if (stop === null) { wrapped = true; break; }
      if (stop.isDockSurface) sawDockSurface = true;
      // The collapsed pane must never donate a tab stop.
      expect(stop!.isHiddenPane, "tab stop " + i).toBe(false);
      expect(stop!.visible, "tab stop " + i).toBe(true);
      expect(stop!.top).toBeGreaterThanOrEqual(0);
      expect(stop!.bottom).toBeLessThanOrEqual(844.5);
      expect(["solid", "auto"]).toContain(stop!.outline);
      expect(parseFloat(stop!.outlineWidth)).toBeGreaterThan(0);
    }
    // The full order was walked and the dock surface (entry strip / FAB) —
    // the chat's principal phone control — was reachable by keyboard.
    expect(wrapped).toBe(true);
    expect(sawDockSurface).toBe(true);
  });

  test("E2E-CONSOLE-175-007: phone-width traversal across a routed screen keeps focus visible and outside hidden chat", async ({ page }) => {
    await stubWorkflows(page, [contractRecord()]);
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto("/workflows");
    await expect(page.getByRole("heading", { name: "Workflows", level: 1 })).toBeVisible();
    // Same derived-bound discipline as 006: the sweep must cover the routed
    // screen's full tab order, not a fixed guess.
    const tabbableCount = await page.evaluate(() =>
      [...document.querySelectorAll<HTMLElement>("a[href], button:not([disabled]), textarea, input, select, [tabindex]:not([tabindex='-1'])")]
        .filter((el) => el.offsetParent !== null).length,
    );
    expect(tabbableCount).toBeGreaterThan(0);
    let wrapped = false;
    for (let i = 0; i < tabbableCount + 5 && !wrapped; i += 1) {
      await page.keyboard.press("Tab");
      const stop = await page.evaluate(() => {
        const el = document.activeElement as HTMLElement | null;
        if (!el || el === document.body) return null;
        const indicator = el.closest("[data-focus-delegate]") ?? el;
        const style = getComputedStyle(indicator);
        const rect = el.getBoundingClientRect();
        return {
          inHiddenChat: el.closest(".kn-console-chat[hidden]") !== null,
          visible: getComputedStyle(el).visibility === "visible" && rect.width > 0,
          outline: style.outlineStyle,
          outlineWidth: style.outlineWidth,
        };
      });
      if (stop === null) { wrapped = true; break; } // tab order wrapped
      expect(stop!.inHiddenChat, "tab stop " + i).toBe(false);
      expect(stop!.visible, "tab stop " + i).toBe(true);
      expect(["solid", "auto"]).toContain(stop!.outline);
      expect(parseFloat(stop!.outlineWidth)).toBeGreaterThan(0);
    }
    expect(wrapped).toBe(true);
  });

  test("E2E-CONSOLE-175-004: phone More menu opens, escapes, outside-clicks and keeps focus on visible controls", async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto("/");
    const more = page.getByRole("button", { name: "More" });
    await expect(more).toBeVisible();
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
    // An outside pointer action closes the menu without stealing focus back
    // from the user's chosen control (design-and-navigation.md). The toggle
    // relabels itself when activated, so the focused control is asserted by
    // its new accessible name.
    await more.click();
    await expect(more).toHaveAttribute("aria-expanded", "true");
    const themeToggle = page.getByRole("button", { name: "Switch to dark theme" });
    await themeToggle.click();
    await expect(more).toHaveAttribute("aria-expanded", "false");
    await expect(page.getByRole("button", { name: "Switch to light theme" })).toBeFocused();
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
    for (const width of [320, 360, 390, 620, 699, 700, 1024, 1440]) {
      test(`E2E-CONSOLE-175-010: ${theme} ${width}px chat and catalog reflow without document overflow`, async ({ page }) => {
        await stubWorkflows(page, [contractRecord()]);
        await page.setViewportSize({ width, height: 844 });
        await page.goto("/");
        await page.waitForLoadState("networkidle");
        await openInvestigationPane(page);
        if (theme === "dark") await page.getByRole("button", { name: "Switch to dark theme" }).click();
        // ADR-014 §4: ≤699px the pane collapses to the entry strip.
        if (width <= 699) {
          await expect(page.locator(".kn-dock-entry").first()).toBeVisible();
          await expect(page.locator(".kn-dock-pane")).toBeHidden();
        } else {
          await expect(page.getByRole("textbox", { name: /type your message/i })).toBeVisible();
        }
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
    // (1280x720 -> 640x720 and 1440x720 -> 720x360). This is emulation,
    // not real browser zoom; the limit is recorded in the test plan and
    // real-device zoom is pilot work (#184).
    await stubWorkflows(page, [contractRecord()]);
    for (const [width, height] of [[640, 720], [720, 360]] as const) {
      await page.setViewportSize({ width, height });
      await page.goto("/workflows");
      await expect(page.getByRole("heading", { name: "Workflows", level: 1 })).toBeVisible();
      await noDocumentOverflow(page);
      // The retired /chat header link went with the single-chat page
      // (ADR-014); the dock FAB is the conversation entry on every route.
      await openInvestigationPane(page);
      await noDocumentOverflow(page);
      if (width <= 699) {
        // Phone collapse: the entry strip is the reflowed chat surface.
        await expect(page.locator(".kn-dock-entry").first()).toBeVisible();
        await expect(page.locator(".kn-dock-pane")).toBeHidden();
      } else {
        const composer = page.getByRole("textbox", { name: /type your message/i });
        await expect(composer).toBeVisible();
        await expectInsideViewport(page, composer);
        // Review round 2, finding 1: the pane's 260px short-viewport floor
        // must not push the FAB above the fold — the FAB is the only
        // new-pane affordance.
        await expectInsideViewport(page, page.getByRole("button", { name: /new investigation/i }).first());
      }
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
    // A real catalog (records render) so the geometry proof runs against
    // content taller than the viewport, not an empty error screen.
    await stubWorkflows(page, [longLabelRecord, contractRecord()]);
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto("/");
    await page.getByRole("button", { name: "More" }).click();
    await page.getByRole("link", { name: "Workflows", exact: true }).click();
    await expect(page.getByText("Loaded workflow versions: 2")).toBeVisible();
    // The focused element itself (the route container that receives
    // final-render focus) must be revealed on screen: its top edge inside
    // the viewport — below the shell header, above the fold — even though
    // the route content below it scrolls. A container taller than the
    // viewport is expected with real records; what must never happen is its
    // focused top being hidden behind shell chrome. Focus transfer is
    // asserted FIRST so the captured geometry is the route container's, not
    // the clicked link's.
    const route = page.locator(".kn-console-route");
    await expect(route).toBeFocused();
    const focusedGeometry = () => page.evaluate(() => {
      const el = document.activeElement as HTMLElement | null;
      if (!el) return null;
      const rect = el.getBoundingClientRect();
      return { top: rect.top, bottom: rect.bottom, height: rect.height };
    });
    const geometry = await focusedGeometry();
    expect(geometry!.top).toBeGreaterThanOrEqual(0);
    expect(geometry!.top).toBeLessThan(844);
    // The heading (what the operator reads first) is fully on screen.
    await expectInsideViewport(page, page.getByRole("heading", { name: "Workflows", level: 1 }));
    // Opening a pane from the dock FAB (the retired Chat link's successor)
    // keeps the focused destination on screen too: at 390px the pane
    // collapses, the console keeps focus, and nothing hides behind chrome.
    await openInvestigationPane(page);
    await expect(page.locator(".kn-dock-entry").first()).toBeVisible();
    await expect(page.locator(".kn-dock-pane")).toBeHidden();
    const dockGeometry = await focusedGeometry();
    expect(dockGeometry!.top).toBeGreaterThanOrEqual(0);
    expect(dockGeometry!.top).toBeLessThan(844);
  });

  for (const theme of ["light", "dark"] as const) {
    for (const width of [320, 1024]) {
      test(`E2E-CONSOLE-175-014: ${theme} ${width}px clusters, settings and not-found routes reflow without overflow`, async ({ page }) => {
        // Clusters is the fixture-backed registry page (no live read in this
        // lane); settings/console renders the browser-local theme preview;
        // an unknown path renders the honest route-not-found screen. None
        // may overflow the document at supported widths. The shell always
        // boots light, so the requested theme is applied (and proven via
        // data-theme) before each route is measured.
        const applyTheme = async () => {
          const shell = page.locator(".kn-foundation");
          if (theme === "dark" && (await shell.getAttribute("data-theme")) !== "dark") {
            await page.getByRole("button", { name: "Switch to dark theme" }).click();
          }
          await expect(shell).toHaveAttribute("data-theme", theme);
        };
        await page.setViewportSize({ width, height: 844 });
        await page.goto("/clusters");
        await applyTheme();
        await expect(page.getByRole("heading", { name: "Clusters", level: 1 })).toBeVisible();
        await noDocumentOverflow(page);
        await page.goto("/settings/console");
        await applyTheme();
        await expect(page.getByRole("heading", { name: "Console settings", level: 1 })).toBeVisible();
        await noDocumentOverflow(page);
        await page.goto("/not-a-real-route");
        await applyTheme();
        await expect(page.getByRole("heading", { name: /not found/i })).toBeVisible();
        await noDocumentOverflow(page);
      });
    }
  }
});

test.describe("virtual keyboard at phone widths", () => {
  test("E2E-CONSOLE-175-020: the reachable phone surface (entry strip + FAB) stays fully visible with half the viewport covered", async ({ page }) => {
    // A soft keyboard covers roughly half a phone viewport; the geometry the
    // app must keep is the composer inside the remaining visual space.
    await page.setViewportSize({ width: 390, height: 375 });
    await page.goto("/");
    await page.waitForLoadState("networkidle");
    await openInvestigationPane(page);
    // ADR-014 §4 v1: at 390x375 the pane is collapsed — the reachable
    // phone surface is the dock entry strip and the FAB, both of which must
    // stay fully visible with half the viewport covered. The composer-
    // under-virtual-keyboard cell is deferred to the v2 phone pane work.
    const entry = page.locator(".kn-dock-entry").first();
    await expect(entry).toBeVisible();
    await expect(page.locator(".kn-dock-pane")).toBeHidden();
    const fab = page.getByRole("button", { name: /new investigation/i }).first();
    await expectInsideViewport(page, entry);
    await expectInsideViewport(page, fab);
    // The reachable surface stays operable: the entry activates the pane
    // (which stays hidden at this width) and focus never falls behind chrome.
    await entry.click();
    await expect(page.locator(".kn-dock-pane")).toBeHidden();
  });

  test("E2E-CONSOLE-175-021: focusing a below-the-fold control scrolls it into view", async ({ page }) => {
    await stubWorkflows(page, [contractRecord(), longLabelRecord]);
    await page.setViewportSize({ width: 390, height: 375 });
    await page.goto("/workflows");
    await expect(page.getByText("Loaded workflow versions: 2")).toBeVisible();
    // Tab until the last record link holds focus (bounded): native focus
    // scrolling must reveal the focused control inside the viewport
    // (design-and-navigation.md focus geometry).
    const lastLink = page.getByRole("link", { name: /^Open workflow/ }).last();
    // Same derived-bound discipline as 006/007: the sweep must provably
    // reach the last tabbable, not a fixed guess.
    const tabbableCount = await page.evaluate(() =>
      [...document.querySelectorAll<HTMLElement>("a[href], button:not([disabled]), textarea, input, select, [tabindex]:not([tabindex='-1'])")]
        .filter((el) => el.offsetParent !== null).length,
    );
    expect(tabbableCount).toBeGreaterThan(0);
    for (let i = 0; i < tabbableCount + 5; i += 1) {
      if (await lastLink.evaluate((el) => el === document.activeElement)) break;
      await page.keyboard.press("Tab");
    }
    await expect(lastLink).toBeFocused();
    await expectInsideViewport(page, lastLink);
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
        .exclude(".kn-console-chat[hidden]") // mounted-hidden chat while the catalog route shows
        .analyze();
      const serious = results.violations.filter((v) => v.impact === "serious" || v.impact === "critical");
      expect(serious).toEqual([]);
      await openInvestigationPane(page);
      // Measure the welcome state itself before the seeded conversation
      // replaces it, so both operator-facing presentations are gated. The
      // heading check makes the pass meaningful: without it an empty chat
      // would satisfy the scan vacuously.
      await expect(page.getByRole("heading", { name: "Kubernaut Agent" })).toBeVisible();
      // Un-hiding the chat restarts entrance animations (.kn-fade-in) at
      // opacity 0; measuring contrast mid-fade reports blended (washed-out)
      // colors. Wait until every fade-in descendant has settled at full
      // opacity (an absent welcome state resolves immediately) so axe
      // measures the resting presentation an operator actually reads.
      await expect
        .poll(
          () =>
            page.evaluate(() =>
              [...document.querySelectorAll(".kn-fade-in")].filter((el) => getComputedStyle(el).opacity !== "1").length,
            ),
          { timeout: 3000 },
        )
        .toBe(0);
      // The welcome state is measured before the seeded conversation below
      // replaces it, so both operator-facing presentations are gated.
      const welcomeResults = await new AxeBuilder({ page })
        .withRules(["color-contrast"])
        .analyze();
      expect(welcomeResults.violations.filter((v) => v.impact === "serious" || v.impact === "critical")).toEqual([]);
      // #270: the chat surface is theme-paired, so the dark run must measure
      // the dark chat, not the old theme-invariant light panel. Seeding a
      // mock conversation also surfaces what the welcome state never shows —
      // user bubble, thinking panel, phase indicator, and the RCA/workflow
      // cards the seeded payload renders. The message must avoid the mock's
      // remediation triggers ("use " / "git-revert", a2a-mock.ts:87) so the
      // investigation branch streams to its terminal cards. The plain agent
      // bubble and CTA only render for workflow-only artifacts
      // (AgentBubble.tsx); their token wiring is pinned at unit tier
      // (theme-contrast.css.test.ts) rather than seeded here.
      const composer = page.getByRole("textbox", { name: /type your message/i });
      await composer.fill("why is the web frontend crashing?");
      await composer.press("Enter");
      // The mock investigation streams 13 steps at 300-600ms each (~6s), so
      // the default 5s expect timeout would race the final artifact. The
      // seeded payload carries both an RCA and workflow options, so the
      // conversation's terminal presentation is the recommended workflow
      // card (a2a-mock.ts decisionPayload) — the CTA branch only renders for
      // workflow-only artifacts (AgentBubble.tsx).
      await expect(page.getByTestId("workflow-card-git-revert-v2")).toBeVisible({ timeout: 20000 });
      // The seeded messages carry their own .kn-fade-in entrance; settle
      // again before measuring the resting conversation.
      await expect
        .poll(
          () =>
            page.evaluate(() =>
              [...document.querySelectorAll(".kn-fade-in")].filter((el) => getComputedStyle(el).opacity !== "1").length,
            ),
          { timeout: 3000 },
        )
        .toBe(0);
      // #271 review: the seeded payload also renders the ruled-out card
      // (a2a-mock.ts decisionPayload options[1]) — open its confirm panel
      // before measuring so the ruled-out chrome, warning alert and
      // proceed/cancel buttons are contrast-measured too, and run a full
      // serious/critical axe pass (not just color-contrast) over the
      // expanded card, since the new kn- markup has no PF a11y engine
      // behind it anymore.
      await page.getByRole("button", { name: /patch-configuration-v1.*ruled out/i }).click();
      await expect(page.getByRole("button", { name: /proceed anyway/i })).toBeVisible();
      const chatResults = await new AxeBuilder({ page }).analyze();
      expect(chatResults.violations.filter((v) => v.impact === "serious" || v.impact === "critical")).toEqual([]);
      // Collapse the panel again so the resting recommendation state (what
      // an operator leaves behind) is also measured.
      await page.getByRole("button", { name: /patch-configuration-v1.*ruled out/i }).click();
      const chatResultsCollapsed = await new AxeBuilder({ page })
        .withRules(["color-contrast"])
        .analyze();
      expect(chatResultsCollapsed.violations.filter((v) => v.impact === "serious" || v.impact === "critical")).toEqual([]);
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
    // Geometry alone cannot detect forced-colors adaptation dropping or
    // blanking content: the link must also keep a visible computed style —
    // rendered, not clipped, and with a forced-adjusted color that differs
    // from the painted canvas behind it. The canvas is found by walking up
    // to the nearest ancestor with an opaque background (comparing against
    // the element's own backgroundColor would be trivially true: it is
    // transparent), so text that collapsed to the canvas color fails.
    // One analyze callback is defined and passed as the evaluate argument
    // for every case below, so the positive and negative cases run the
    // byte-identical walk and comparison in the page.
    const analyzeForcedText = (el: HTMLElement) => {
      const effectiveBackground = (node: HTMLElement): string => {
        for (let ancestor = node; ancestor; ancestor = ancestor.parentElement) {
          const bg = getComputedStyle(ancestor).backgroundColor;
          if (bg !== "rgba(0, 0, 0, 0)") return bg;
        }
        return getComputedStyle(document.documentElement).backgroundColor;
      };
      const style = getComputedStyle(el);
      const rect = el.getBoundingClientRect();
      const canvas = effectiveBackground(el);
      return {
        visibility: style.visibility,
        display: style.display,
        color: style.color,
        canvas,
        contrasts: style.color !== canvas,
        width: rect.width,
        height: rect.height,
      };
    };
    const linkAnalysis = await link.evaluate(analyzeForcedText);
    expect(linkAnalysis.visibility).toBe("visible");
    expect(linkAnalysis.display).not.toBe("none");
    expect(linkAnalysis.width).toBeGreaterThan(0);
    expect(linkAnalysis.height).toBeGreaterThan(0);
    // Positive case: the real link text contrasts with its canvas.
    expect(linkAnalysis.contrasts).toBe(true);
    // The heading text and the filter control also survive the emulation.
    const heading = page.getByRole("heading", { name: "Workflows", level: 1 });
    await expect(heading).toBeVisible();
    expect((await heading.evaluate(analyzeForcedText)).contrasts).toBe(true);
    // Negative case: the check must fail for text painted in the canvas
    // color — proving the guard has discriminating power for exactly the
    // vanish-into-canvas failure mode. The probe is test-local DOM with
    // forced-color-adjust: none (Chromium's forced colors would otherwise
    // override an authored color to CanvasText), its color read at runtime
    // from the real link's computed canvas (never hardcoded), appended to
    // document.body with no background of its own so the same walk resolves
    // the same forced Canvas. Playwright cannot serialize a function as an
    // evaluate argument, so the probe is created via evaluateHandle and the
    // SAME analyze callback is applied to it, then removed before the
    // trailing Status assertion.
    const probe = await page.evaluateHandle(() => {
      const node = document.createElement("span");
      node.textContent = "forced-colors probe";
      node.style.forcedColorAdjust = "none";
      document.body.appendChild(node);
      return node;
    });
    try {
      await probe.evaluate((el, canvas) => { el.style.color = canvas; }, linkAnalysis.canvas);
      expect((await probe.evaluate(analyzeForcedText)).contrasts).toBe(false);
    } finally {
      await probe.evaluate((el) => el.remove());
    }
    await expect(page.getByLabel("Status")).toBeVisible();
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
