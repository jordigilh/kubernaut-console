import { expect, test } from "@playwright/test";

// #271 CodeRabbit F3: the crash fallback must paint its own surface, because
// outside the shell there is no .kn-foundation canvas and this PR removed PF's
// base.css. Before the fix the boundary declared text colour only, so OS dark
// rendered #E8F0F9 ink on the UA's white page.
//
// The assertion is the painted background, not contrast: on a white canvas the
// pre-fix fallback already measured ~21:1, which is exactly why the missing
// paint went unnoticed.
//
// Light expects #FFFFFF because this fixture entry loads console/foundation.css
// and approval-console.css only — kubernaut-chat.css (whose :root declares
// --kn-surface: #F9FAFB) is not part of it. If that changes, recompute here.
const surface = {
  light: "rgb(255, 255, 255)",
  dark: "rgb(24, 35, 52)",
} as const;

for (const colorScheme of ["light", "dark"] as const) {
  test(`crash fallback paints the ${colorScheme} surface outside the shell`, async ({ page }) => {
    await page.emulateMedia({ colorScheme });
    await page.goto("/e2e/console-foundation/fixture.html?view=crash");
    const boundary = page.locator(".kn-error-boundary");
    await expect(page.getByRole("heading", { name: /something went wrong/i })).toBeVisible();
    await expect(boundary).toHaveCSS("background-color", surface[colorScheme]);
    // Exactly the viewport: border-box keeps the padding inside the minimum,
    // so a short fallback neither leaves a gap nor adds dead scroll.
    const viewport = page.viewportSize()!;
    const height = (await boundary.boundingBox())!.height;
    expect(height).toBeGreaterThanOrEqual(viewport.height - 1);
    expect(height).toBeLessThanOrEqual(viewport.height + 1);
    const scrolls = await page.evaluate(() => document.documentElement.scrollHeight - document.documentElement.clientHeight);
    expect(scrolls).toBeLessThanOrEqual(1);
  });
}

test("in-shell crash fallback stays inside its slot and keeps the shell", async ({ page }) => {
  // Production mounts the boundary inside .kn-console-route (ConsoleApp.tsx),
  // so the fallback replaces a slot, not the window. The 100dvh surface above
  // must be reset here or the shell layout scrolls the page. The header
  // assertion also proves the boundary sits INSIDE the shell: a boundary
  // wrapping ConsoleShell would have unmounted it.
  await page.goto("/e2e/console-foundation/fixture.html?view=crash&inShell=1");
  await expect(page.getByRole("heading", { name: /something went wrong/i })).toBeVisible();
  await expect(page.locator(".kn-foundation-header")).toBeVisible();
  await expect(page.locator(".kn-error-boundary")).toHaveCSS("min-height", "0px");
  await expect(page.locator(".kn-error-boundary")).toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
  // The regression F7 measured: header 4.75rem + main padding + 100dvh put
  // ~124px of scroll into the shell slot, where production crashes actually
  // render. min-height alone does not prove the page is not scrolling.
  const scroll = await page.evaluate(
    () => document.documentElement.scrollHeight - document.documentElement.clientHeight,
  );
  expect(scroll).toBeLessThanOrEqual(1);
});

test("in-shell crash fallback follows the shell's explicit theme", async ({ page }) => {
  // F3 claims per-theme palettes; the shell's data-theme must win over the OS
  // preference. The heading colour alone is not the oracle: `--knb-text` is
  // `var(--kn-text, ...)`, so it inherits the shell's value either way. Only
  // `color-scheme` distinguishes the override block from the media query, so
  // both are asserted. OS light is emulated so a dark result can only come
  // from the `[data-theme="dark"]` override.
  await page.emulateMedia({ colorScheme: "light" });
  await page.goto("/e2e/console-foundation/fixture.html?view=crash&inShell=1&theme=dark");
  const boundary = page.locator(".kn-error-boundary");
  await expect(page.locator(".kn-error-boundary h2")).toBeVisible();
  await expect(page.locator(".kn-error-boundary h2")).toHaveCSS("color", "rgb(232, 240, 249)");
  await expect(boundary).toHaveCSS("color-scheme", "dark");
  await expect(boundary).toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
});

test("in-shell crash fallback ignores an OS dark preference under the light shell", async ({ page }) => {
  // The mirror direction: with the OS in dark, only the `[data-theme="light"]`
  // override can produce the light ink and scheme, so this arm fails if that
  // block is dropped.
  await page.emulateMedia({ colorScheme: "dark" });
  await page.goto("/e2e/console-foundation/fixture.html?view=crash&inShell=1&theme=light");
  const boundary = page.locator(".kn-error-boundary");
  await expect(page.locator(".kn-error-boundary h2")).toBeVisible();
  await expect(page.locator(".kn-error-boundary h2")).toHaveCSS("color", "rgb(23, 43, 58)");
  await expect(boundary).toHaveCSS("color-scheme", "light");
});
