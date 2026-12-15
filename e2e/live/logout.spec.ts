import { test, expect } from "@playwright/test";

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
test.describe("Authenticated Console logout", () => {
  test("shows identity and requires a fresh IdP login after logout", async ({ page }) => {
    const previousText = "issue-139-private-transcript";
    const expectedIdentity =
      process.env.LIVE_E2E_EXPECTED_IDENTITY ?? "sre-user (sre-user@kubernaut.ai)";

    await page.addInitScript(({ previousText }) => {
      if (location.origin !== "https://kubernaut-console.local:8843") return;
      sessionStorage.setItem("kubernaut-console-messages", JSON.stringify([
        { id: "issue-139-private", role: "user", text: previousText, timestamp: 1 },
      ]));
      sessionStorage.setItem("kubernaut-console-context", "issue-139-old-context");
    }, { previousText });

    await page.goto("/");
    await page.waitForLoadState("networkidle");
    await openInvestigationPane(page);
// #190 (page-memory chat): a fresh page owner never adopts legacy
    // sessionStorage transcripts, so the private message must NOT render
    // even before logout — privacy holds from mount, not just after.
    await expect(page.getByText(previousText)).not.toBeVisible();
    await expect(page.locator(".kn-chat")).toBeVisible();

    const profile = page.locator(".kn-header-avatar");
    await expect(profile).toHaveAttribute("title", expectedIdentity);
    await profile.click();

    await expect(page).toHaveURL(/\/protocol\/openid-connect\/auth/, { timeout: 60_000 });
    await expect(page.locator("#username")).toBeVisible({ timeout: 30_000 });
    await expect(page.locator(".kn-chat")).not.toBeVisible();
    await expect(page.getByText(previousText)).not.toBeVisible();
  });
});
