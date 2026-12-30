import { expect, test, type Page } from "@playwright/test";

const SCOPE = { source: "", principal: "issuer\0jane", session: "sess-1" };
const OTHER_SCOPE = { source: "", principal: "issuer\0john", session: "sess-2" };
const LEGACY: Record<string, string> = {
  "kubernaut-console-messages": JSON.stringify([{ id: "old", role: "user", text: "Legacy fixture content", timestamp: 1 }]),
  "kubernaut-console-context": "legacy-fixture-context",
  "kubernaut-pending-context": JSON.stringify(["legacy fixture pending"]),
  "kubernaut-console-phase": "complete",
  "kubernaut-console-workflow-resolved": JSON.stringify(["fixture/rr-1"]),
};

async function denyUnexpectedRequests(page: Page) {
  const unexpected: string[] = [];
  const fixtureOrigin = `http://127.0.0.1:${Number(process.env.CONSOLE_FOUNDATION_PORT || 43871)}`;
  await page.route("**/*", (route) => {
    const url = new URL(route.request().url());
    if (url.origin === fixtureOrigin && !/^\/(api|a2a|mcp)(\/|$)/.test(url.pathname)) return route.continue();
    unexpected.push(route.request().url());
    return route.abort();
  });
  return unexpected;
}

async function open(page: Page, scope = SCOPE) {
  await page.goto("/e2e/console-foundation/chat-history.html");
  await page.waitForFunction(() => !!window.chatHistoryFixture);
  await page.evaluate((s) => window.chatHistoryFixture.render(true, s), scope);
}

test("E2E-CONSOLE-167-001: scoped reload restores history and draft with zero network requests", async ({ page }) => {
  const unexpected = await denyUnexpectedRequests(page);

  await open(page);
  await page.evaluate((values) => { for (const [key, value] of Object.entries(values)) sessionStorage.setItem(key, value); }, LEGACY);
  const input = page.getByRole("textbox", { name: /type your message/i });
  await input.fill("Reload survival send");
  await input.press("Enter");
  await expect.poll(() => page.evaluate(() => window.chatHistoryFixture.requests.length)).toBe(1);
  await expect(page.getByText("Synthetic completion")).toBeVisible();
  await input.fill("Unsent restored draft");
  await page.waitForTimeout(400); // debounce window
  const conversationId = await page.evaluate(() => {
    const key = Object.keys(localStorage).find((k) => k.startsWith("kubernaut-console-history-v2:"));
    return key ? (JSON.parse(String(localStorage.getItem(key))) as { conversationId: string }).conversationId : null;
  });
  expect(conversationId).toMatch(/^[0-9a-f-]{36}$/i);

  await page.reload();
  await page.waitForFunction(() => !!window.chatHistoryFixture);
  await page.evaluate((s) => window.chatHistoryFixture.render(true, s), SCOPE);
  await expect(page.getByText("Reload survival send")).toBeVisible();
  await expect(page.getByText("Synthetic completion")).toBeVisible();
  await expect(input).toHaveValue("Unsent restored draft");
  await expect(page.getByText("Restored from this browser").first()).toBeVisible();
  // No replay: restore issues zero requests (no chat send, no RR status, no approval fetch).
  expect(await page.evaluate(() => window.chatHistoryFixture.requests.length)).toBe(0);
  // Legacy #170 keys are untouched by the scoped path.
  const stored = await page.evaluate((keys) => Object.fromEntries(keys.map((key) => [key, sessionStorage.getItem(key)])), Object.keys(LEGACY));
  expect(stored).toEqual(LEGACY);

  // An explicit send after restore reattaches with the restored conversation id (D3).
  await input.fill("Follow-up after restore");
  await input.press("Enter");
  await expect.poll(() => page.evaluate(() => window.chatHistoryFixture.requests.length)).toBe(1);
  const request = await page.evaluate(() => window.chatHistoryFixture.requests[0] as { params: { message: { contextId: string; parts: Array<{ text: string }> } } });
  expect(request.params.message.contextId).toBe(conversationId);
  expect(request.params.message.parts[0].text).toContain("Follow-up after restore");
  expect(unexpected).toEqual([]);
});

test("E2E-CONSOLE-167-002: a different verified scope never restores another owner's data", async ({ page }) => {
  const unexpected = await denyUnexpectedRequests(page);
  await open(page);
  const input = page.getByRole("textbox", { name: /type your message/i });
  await input.fill("Jane's scoped send");
  await input.press("Enter");
  await expect.poll(() => page.evaluate(() => window.chatHistoryFixture.requests.length)).toBe(1);
  await input.fill("Jane's draft");
  await page.waitForTimeout(400);

  await page.reload();
  await page.waitForFunction(() => !!window.chatHistoryFixture);
  await page.evaluate((s) => window.chatHistoryFixture.render(true, s), OTHER_SCOPE);
  await expect(input).toHaveValue("");
  await expect(page.getByText("Jane's scoped send")).toHaveCount(0);
  await expect(page.getByText(/Restored from this browser/i)).toHaveCount(0);
  expect(await page.evaluate(() => window.chatHistoryFixture.requests.length)).toBe(0);
  expect(unexpected).toEqual([]);
});

test("E2E-CONSOLE-167-003: sign-out sweeps the scoped snapshot before navigation", async ({ page }) => {
  const unexpected = await denyUnexpectedRequests(page);
  // The sign-out link navigates to the proxy path; fulfill it so the tab stays observable.
  await page.route("**/oauth2/sign_out", (route) => route.fulfill({ status: 200, contentType: "text/html", body: "<html><body>signed out</body></html>" }));
  await open(page);
  const input = page.getByRole("textbox", { name: /type your message/i });
  await input.fill("Signed out soon after");
  await input.press("Enter");
  await expect.poll(() => page.evaluate(() => window.chatHistoryFixture.requests.length)).toBe(1);
  await page.waitForTimeout(400);

  const namespaceBefore = await page.evaluate(() =>
    Object.keys(localStorage).filter((key) => key.startsWith("kubernaut-console-history-v2:")).length,
  );
  expect(namespaceBefore).toBeGreaterThan(0);

  await page.getByRole("link", { name: /sign out as/i }).click();
  await page.waitForURL(/oauth2\/sign_out/);
  const namespaceAfter = await page.evaluate(() => {
    // localStorage survives same-origin navigation to the fulfilled page.
    // Drawer keys are 3-segment (tombstone:session:conversation); the
    // sign-out's session-fence sentinel is a 2-segment key that survives
    // by design (TTL-bounded) and is excluded from the drawer count.
    return Object.keys(localStorage).filter((key) =>
      key.startsWith("kubernaut-console-history-v2:") &&
      key.slice("kubernaut-console-history-v2:".length).split(":").length === 3,
    ).length;
  });
  expect(namespaceAfter).toBe(0);
  // The sign-out's own fence: a fresh session sentinel at the owner's prefix.
  const sentinelCount = await page.evaluate(() =>
    Object.keys(localStorage).filter((key) =>
      key.startsWith("kubernaut-console-history-v2:") &&
      key.slice("kubernaut-console-history-v2:".length).split(":").length === 2,
    ).length,
  );
  expect(sentinelCount).toBe(1);
  expect(await page.evaluate(() => localStorage.getItem("kubernaut-console-history-logout"))).not.toBeNull();
  expect(unexpected).toEqual([]);
});

test("E2E-CONSOLE-167-004: denied browser storage degrades to page-memory without widening the owner", async ({ page }) => {
  const unexpected = await denyUnexpectedRequests(page);
  await page.goto("/e2e/console-foundation/chat-history.html");
  await page.waitForFunction(() => !!window.chatHistoryFixture);
  await page.evaluate(() => {
    for (const key of ["sessionStorage", "localStorage"]) {
      Object.defineProperty(window, key, { configurable: true, get() { throw new DOMException("denied", "SecurityError"); } });
    }
    window.chatHistoryFixture.render(true, { source: "", principal: "issuer\0jane", session: "sess-1" });
  });
  const input = page.getByRole("textbox", { name: /type your message/i });
  await input.fill("Synthetic denied-storage send");
  await input.press("Enter");
  await expect.poll(() => page.evaluate(() => window.chatHistoryFixture.requests.length)).toBe(1);
  expect(unexpected).toEqual([]);
});

test("E2E-CONSOLE-167-005: a second tab cannot resurrect a swept snapshot after sign-out (tombstone)", async ({ context, page }) => {
  const unexpected = await denyUnexpectedRequests(page);
  await page.route("**/oauth2/sign_out", (route) => route.fulfill({ status: 200, contentType: "text/html", body: "<html><body>signed out</body></html>" }));

  const tabTwo = await context.newPage();
  const unexpectedTwo = await denyUnexpectedRequests(tabTwo);
  await open(page);
  await open(tabTwo);

  const inputTwo = tabTwo.getByRole("textbox", { name: /type your message/i });
  await inputTwo.fill("Second tab content");
  await inputTwo.press("Enter");
  await expect.poll(() => tabTwo.evaluate(() => window.chatHistoryFixture.requests.length)).toBe(1);
  await tabTwo.waitForTimeout(400);

  const namespaceCount = (target: typeof page) => target.evaluate(() =>
    // Drawer keys only (3-segment): the sign-out's 2-segment session-fence
    // sentinel survives by design and is excluded from the drawer count.
    Object.keys(localStorage).filter((key) =>
      key.startsWith("kubernaut-console-history-v2:") &&
      key.slice("kubernaut-console-history-v2:".length).split(":").length === 3,
    ).length,
  );
  expect(await namespaceCount(page)).toBeGreaterThan(0);

  // Sign out in tab one: sweep + tombstone (localStorage and BroadcastChannel
  // are shared per-origin, per-browser).
  await page.getByRole("link", { name: /sign out as/i }).click();
  await page.waitForURL(/oauth2\/sign_out/);
  expect(await namespaceCount(tabTwo)).toBe(0);

  // The still-open second tab must not be able to re-persist the snapshot
  // after the sweep: the tombstone fences its saves.
  await inputTwo.fill("Stale tab draft after sign-out");
  await tabTwo.waitForTimeout(600);
  expect(await namespaceCount(tabTwo)).toBe(0);
  expect(unexpected).toEqual([]);
  expect(unexpectedTwo).toEqual([]);
});
