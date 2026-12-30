import { test, expect } from "@playwright/test";

/**
 * #373 cutover (ADR-014 Rev 1 rule 1): sessions open from the
 * Investigations list — the Rev 1 replacement for the dropped FAB. Live
 * lanes keep the real recorded-investigation reads (no network stub).
 */
async function openInvestigationPane(page: import("@playwright/test").Page) {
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
  // document's first tabbable.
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

    // #403: the banner chip replaced the retired .kn-header-avatar — the
    // accessible name now carries the identity (PII: not the visible text).
    // Lanes whose preferredUsername IS the UPN still need
    // LIVE_E2E_EXPECTED_IDENTITY (formatUserIdentity's dedup is
    // case-sensitive) — the same requirement the retired title attr had.
    const profile = page.getByRole("link", { name: /sign out as/i });
    await expect(profile).toHaveAttribute("aria-label", `sign out as ${expectedIdentity}`);
    await profile.click();

    await expect(page).toHaveURL(/\/protocol\/openid-connect\/auth/, { timeout: 60_000 });
    await expect(page.locator("#username")).toBeVisible({ timeout: 30_000 });
    await expect(page.locator(".kn-chat")).not.toBeVisible();
    await expect(page.getByText(previousText)).not.toBeVisible();
  });
});
