import { expect, test } from "@playwright/test";

// #270 chat surface theming against the mocked production lane: the real
// standalone app (production entrypoint, real ConsoleApp routing) with the
// network stubbed at the frozen /api contract surface. The paired light/dark
// chat tokens ride the shell's data-theme attribute (approval-console.css
// precedent), so the proof is browser-tier and behavioral:
// - the chat surface's computed presentation follows the shell theme in both
//   directions (light shell on a dark OS preference stays light — asserted by
//   the unit-tier token pins in kubernaut-chat.css.test.ts);
// - the theme flip is pure CSS cascade: the mounted chat element survives the
//   toggle with its identity (no remount, no re-initialization of the
//   auth/transport/session pipeline; O02 adjunct, N03 — the theme is
//   presentation, never authorization or data);
// - the composer — the chat's principal control — keeps working after the
//   flip.
// Rendered contrast in both themes stays gated by E2E-CONSOLE-175-030 (axe
// color-contrast, serious+critical) in a11y-device-matrix.production.spec.ts.
// Control objectives (presentation adjuncts): FedRAMP AC-6/AC-12, SOC 2
// CC6.1/CC6.3, OWASP ASVS V4.1/V4.5.

test.beforeEach(({ page }) => {
  // This lane must never reach a real service: every /api request is routed.
  page.route("**/api/**", (route) => route.fulfill({ status: 503, contentType: "application/json", body: JSON.stringify({ state: "unavailable", message: "unrouted" }) }));
});

test("E2E-CONSOLE-270-001: the chat surface follows the shell theme without remounting the chat", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 720 });
  await page.goto("/chat");
  const composer = page.getByRole("textbox", { name: /type your message/i });
  await expect(composer).toBeVisible();
  const shell = page.locator(".kn-foundation");
  await expect(shell).toHaveAttribute("data-theme", "light");

  // The chat panel renders the light paired surface. The element handle (not
  // a locator, which re-resolves to whatever currently matches) and the
  // composer draft are captured up front so a theme flip that REPLACED the
  // chat subtree would fail the identity/value checks below.
  const chat = page.locator(".kn-chat");
  await expect(chat).toHaveCSS("background-color", "rgb(255, 255, 255)");
  const chatNode = await chat.elementHandle();
  expect(chatNode).not.toBeNull();
  await composer.fill("theme qualification prompt");
  await expect(composer).toHaveValue("theme qualification prompt");

  // Flip to dark: the SAME DOM node must stay connected through the toggle —
  // theming must not re-initialize the chat.
  await page.getByRole("button", { name: "Switch to dark theme" }).click();
  await expect(shell).toHaveAttribute("data-theme", "dark");
  await expect(chat).toHaveCSS("background-color", "rgb(24, 35, 52)");
  expect(await chatNode!.evaluate((el) => el.isConnected)).toBe(true);
  // The composer draft survives the first flip: the textarea was not re-created.
  await expect(composer).toHaveValue("theme qualification prompt");

  // Flip back to light: the paired surface restores, still without remount.
  await page.getByRole("button", { name: "Switch to light theme" }).click();
  await expect(shell).toHaveAttribute("data-theme", "light");
  await expect(chat).toHaveCSS("background-color", "rgb(255, 255, 255)");
  expect(await chatNode!.evaluate((el) => el.isConnected)).toBe(true);
  await expect(composer).toHaveValue("theme qualification prompt");
});
