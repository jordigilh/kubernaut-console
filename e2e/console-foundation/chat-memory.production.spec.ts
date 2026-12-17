import { expect, test } from "@playwright/test";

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
const LEGACY_MESSAGES = JSON.stringify([{ id: "legacy", role: "user", text: "legacy transcript", timestamp: 1 }]);

const LEGACY_KEYS: Record<string, string> = {
  "kubernaut-console-messages": LEGACY_MESSAGES,
  "kubernaut-console-context": "legacy-context",
  "kubernaut-pending-context": JSON.stringify(["legacy pending"]),
  "kubernaut-console-phase": "complete",
  "kubernaut-console-workflow-resolved": JSON.stringify(["legacy-rr"]),
  // #294 (ADR-011): the startup clear of these retired keys (Console
  // #168/#170) was removed with the legacy chat path. The remaining
  // invariant is fail-closed isolation: the production page-memory owner
  // neither reads nor writes them, and the residual legacy content must
  // never surface in the conversation.
};

test("E2E-CONSOLE-170-PROD-001: standalone mounts page-memory chat without transcript persistence or legacy adoption", async ({ page }) => {
  const origin = `http://127.0.0.1:${Number(process.env.CONSOLE_PRODUCTION_PORT || 43873)}`;
  const unexpected: string[] = [];

  await page.route("**/*", (route) => {
    const url = new URL(route.request().url());
    if (url.origin === origin) return route.continue();
    if (url.origin === "https://fonts.googleapis.com" || url.origin === "https://fonts.gstatic.com") return route.abort();
    unexpected.push(route.request().url());
    return route.abort();
  });

  await page.addInitScript(({ keys }) => {
    for (const [key, value] of Object.entries(keys)) sessionStorage.setItem(key, value);
  }, { keys: LEGACY_KEYS });

  await page.goto("/");
  await page.waitForLoadState("networkidle");
  await openInvestigationPane(page);
const input = page.getByRole("textbox", { name: /type your message/i });
  await expect(input).toBeVisible();
  await expect(page.getByText("legacy transcript", { exact: true })).not.toBeVisible();
  await expect(page.evaluate((key) => sessionStorage.getItem(key), "kubernaut-console-messages")).resolves.toBe(LEGACY_MESSAGES);

  await input.fill("production owner prompt");
  await input.press("Enter");
  await expect(page.getByText("production owner prompt", { exact: true })).toBeVisible();
  await expect(page.evaluate((key) => sessionStorage.getItem(key), "kubernaut-console-messages")).resolves.toBe(LEGACY_MESSAGES);

  await page.reload();
  // CodeRabbit #360 finding 2: the mock user has no authSession, so this is
  // a page-memory session — nothing restores after reload (ADR-014 §2: "if
  // none was active, no pane opens"). Open a fresh pane before the composer
  // assertions; the privacy assertions are unchanged.
  await openInvestigationPane(page);
  await expect(input).toBeVisible();
  await expect(page.getByText("production owner prompt", { exact: true })).not.toBeVisible();
  await expect(page.getByText("legacy transcript", { exact: true })).not.toBeVisible();
  // No reader or writer: every retired key keeps its residual value across
  // loads, sends and reloads.
  const stored = await page.evaluate((keys) => Object.fromEntries(
    Object.keys(keys).map((key) => [key, sessionStorage.getItem(key)]),
  ), LEGACY_KEYS);
  expect(stored).toEqual(LEGACY_KEYS);
  expect(unexpected).toEqual([]);
});
