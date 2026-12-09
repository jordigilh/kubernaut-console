import { chromium, type FullConfig } from "@playwright/test";
import { chmodSync, mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

export const localAuthStatePath =
  process.env.LIVE_E2E_AUTH_STATE ?? join(homedir(), ".config", "kubernaut-console-e2e", "local-auth-state.json");

export default async function globalSetup(config: FullConfig): Promise<void> {
  const baseURL = String(config.projects[0]?.use.baseURL ?? process.env.LIVE_E2E_CONSOLE_URL ?? "");
  const username =
    process.env.LIVE_E2E_DEX_USERNAME ?? process.env.LIVE_E2E_KEYCLOAK_USERNAME ?? process.env.LIVE_E2E_USERNAME;
  const password =
    process.env.LIVE_E2E_DEX_PASSWORD ?? process.env.LIVE_E2E_KEYCLOAK_PASSWORD ?? process.env.LIVE_E2E_PASSWORD;

  if (!baseURL || !username || !password) {
    throw new Error(
      "Local live E2E auth requires LIVE_E2E_CONSOLE_URL and either " +
        "LIVE_E2E_DEX_USERNAME/LIVE_E2E_DEX_PASSWORD or " +
        "LIVE_E2E_KEYCLOAK_USERNAME/LIVE_E2E_KEYCLOAK_PASSWORD.",
    );
  }

  const browser = await chromium.launch();
  const context = await browser.newContext({
    ignoreHTTPSErrors: process.env.LIVE_E2E_IGNORE_HTTPS_ERRORS === "true" || !process.env.CI,
  });
  const page = await context.newPage();

  try {
    // N05: "/" is the Overview landing and the chat is mounted-hidden there,
    // so this setup requests the chat's own /chat destination — the oauth2
    // proxy protects every path identically and returns to the requested
    // URL after login, and a visible .kn-chat there proves verification.
    // The path is appended to any baseURL path prefix, not the origin root,
    // so a subpath-proxied console keeps working.
    const chatUrl = new URL(baseURL);
    chatUrl.pathname = `${chatUrl.pathname.replace(/\/+$/, "")}/chat`;
    await page.goto(chatUrl.toString(), { waitUntil: "domcontentloaded" });

    const loginField = page.locator("#username");
    if (await loginField.isVisible({ timeout: 10_000 }).catch(() => false)) {
      await loginField.fill(username);
      await page.locator("#password").fill(password);
      await page.locator("#kc-login").click();
    }

    const expectedOrigin = new URL(baseURL).origin;
    await page.waitForURL((url) => url.origin === expectedOrigin, { timeout: 60_000 });
    await page.locator(".kn-chat").waitFor({ state: "visible", timeout: 60_000 });

    mkdirSync(dirname(localAuthStatePath), { recursive: true, mode: 0o700 });
    chmodSync(dirname(localAuthStatePath), 0o700);
    await context.storageState({ path: localAuthStatePath });
    chmodSync(localAuthStatePath, 0o600);
  } finally {
    await context.close();
    await browser.close();
  }
}
