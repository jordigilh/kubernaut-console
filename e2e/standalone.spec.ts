import { test, expect } from "@playwright/test";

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
test.describe("Standalone Mode E2E", () => {
  // console#48 / console#168: KubernautChat gates rendering behind the
  // access check and public backend-lifecycle contract. This suite runs
  // against a fully mocked A2A backend (VITE_MOCK_A2A=true) with no real AF
  // process to answer either request -- vite's dev-server proxy would
  // otherwise ECONNREFUSED and the fail-closed gates would block the chat
  // shell for every test in this file. Stub both at the network layer rather
  // than relying on the VITE_MOCK_A2A build-time constant, since ui-core
  // ships as a pre-built dist consumed by the standalone app and its
  // import.meta.env checks are baked in at ui-core's own (unflagged)
  // `pnpm build` time in CI.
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
    // The built ui-core package does not receive Vite's runtime test env, so
    // provide a minimal mocked stream here. Keep it open long enough for the
    // always-available stop control to be exercised; the banner test below
    // registers its handler after this one, so Playwright gives it precedence.
    await page.route("**/a2a/invoke", async (route) => {
      try {
        await new Promise((resolve) => setTimeout(resolve, 5_000));
        await route.fulfill({
          status: 200,
          headers: {
            "Content-Type": "text/event-stream",
            "Cache-Control": "no-cache",
            "x-kubernaut-backend-incarnation": "e2e-process",
          },
          body: `data: ${JSON.stringify({
            jsonrpc: "2.0",
            id: "e2e-invoke",
            result: {
              kind: "status-update",
              taskId: "e2e-task",
              contextId: "e2e-context",
              status: {
                state: "working",
                message: { role: "agent", parts: [{ kind: "text", text: "Working..." }] },
              },
            },
          })}\n\n`,
        });
      } catch {
        // The stop control aborts this request before the delayed response.
      }
    });
  });

  test("loads the application and shows welcome state", async ({ page }) => {
    await page.goto("/");
    await page.waitForLoadState("networkidle");
    await openInvestigationPane(page);

    await expect(page.locator("body")).toBeVisible();
    await expect(
      page.getByText(/kubernaut/i).first(),
    ).toBeVisible();
  });

  test("renders chat container", async ({ page }) => {
    await page.goto("/");
    await page.waitForLoadState("networkidle");
    await openInvestigationPane(page);

    const chatbot = page.locator(".kn-chat");
    await expect(chatbot).toBeVisible();
  });

  test("message bar is visible and accepts input", async ({ page }) => {
    await page.goto("/");
    await page.waitForLoadState("networkidle");
    await openInvestigationPane(page);

    const input = page.locator("textarea[aria-label='Type your message']");
    await expect(input).toBeVisible();
    await input.fill("Hello, Kubernaut!");
    await expect(input).toHaveValue("Hello, Kubernaut!");
  });

  // FedRAMP AC-12/SC-7 and OWASP ASVS V3.3: a new authenticated browser
  // session must not render the prior tab's conversation after logout.
  test("same-tab logout starts a blank authenticated conversation", async ({ page }) => {
    const previousText = "private incident details";
    await page.route("**/oauth2/sign_out", async (route) => {
      await route.fulfill({
        status: 200,
        contentType: "text/html",
        body: "<html><body>Signed out</body></html>",
      });
    });

    await page.goto("/");
    await page.waitForLoadState("networkidle");
    await openInvestigationPane(page);
    const input = page.locator("textarea[aria-label='Type your message']");
    await input.fill(previousText);
    await page.locator("button[aria-label='Send message']").click();
    await expect(page.getByText(previousText)).toBeVisible();

    await page.getByRole("link", { name: /sign out as/i }).click();
    await page.goto("/");
    await page.waitForLoadState("networkidle");

    // Round 15 M19 (review 6374708954): absence checks alone pass even when
    // NO conversation can render — prove the post-logout surface still
    // OPENS a blank authenticated conversation (openInvestigationPane fails
    // if the FAB/console cannot), THEN assert the private transcript is
    // gone. Control objectives: FedRAMP AC-12/SC-7, OWASP ASVS V3.3.
    await openInvestigationPane(page);
    await expect(page.locator("textarea[aria-label='Type your message']")).toBeVisible();
    await expect(page.getByText(previousText)).not.toBeVisible();
  });

  test("sending a message shows user bubble and triggers agent response", async ({
    page,
  }) => {
    await page.goto("/");
    await page.waitForLoadState("networkidle");
    await openInvestigationPane(page);

    const input = page.locator("textarea[aria-label='Type your message']");
    await input.fill("pod crashlooping in production");

    const sendButton = page.locator("button[aria-label='Send message']");
    await sendButton.click();

    await expect(
      page.getByText("pod crashlooping in production"),
    ).toBeVisible({ timeout: 5000 });
  });

  test("chat theme tokens are loaded (kn- CSS custom properties present)", async ({
    page,
  }) => {
    await page.goto("/");
    await page.waitForLoadState("networkidle");
    await openInvestigationPane(page);

    const hasKnVars = await page.evaluate(() => {
      const styles = getComputedStyle(document.documentElement);
      return styles.getPropertyValue("--kn-teal-600").trim().length > 0;
    });
    expect(hasKnVars).toBe(true);
  });

  test("no console errors on page load", async ({ page }) => {
    const errors: string[] = [];
    page.on("console", (msg) => {
      if (msg.type() === "error") {
        errors.push(msg.text());
      }
    });

    await page.goto("/");
    await page.waitForLoadState("networkidle");
    await openInvestigationPane(page);
    await page.waitForTimeout(1000);

    const criticalErrors = errors.filter(
      (e) =>
        !e.includes("favicon") &&
        !e.includes("net::ERR") &&
        !e.includes("Failed to load resource"),
    );
    expect(criticalErrors).toHaveLength(0);
  });

  test("accessibility: main landmarks are present", async ({ page }) => {
    await page.goto("/");
    await page.waitForLoadState("networkidle");
    await openInvestigationPane(page);

    const mainContent = page.locator("main[role='log'], .kn-chat");
    await expect(mainContent.first()).toBeVisible();
  });

  test("stop streaming then send follow-up message succeeds", async ({ page }) => {
    await page.goto("/");
    await page.waitForLoadState("networkidle");
    await openInvestigationPane(page);

    const input = page.locator("textarea[aria-label='Type your message']");
    await input.fill("pod crashlooping in production");
    await page.locator("button[aria-label='Send message']").click();

    const stopBtn = page.locator("button[aria-label='Stop agent response']");
    await expect(stopBtn).toBeVisible({ timeout: 5000 });
    await stopBtn.click();

    await expect(stopBtn).not.toBeVisible({ timeout: 3000 });
    await expect(input).toBeEnabled();

    // Wait past the 500ms send rate limiter
    await page.waitForTimeout(600);

    await input.fill("what did you find so far?");
    await page.locator("button[aria-label='Send message']").click();

    await expect(
      page.getByText("what did you find so far?"),
    ).toBeVisible({ timeout: 5000 });
  });

  test("input remains enabled during agent streaming", async ({ page }) => {
    await page.goto("/");
    await page.waitForLoadState("networkidle");
    await openInvestigationPane(page);

    const input = page.locator("textarea[aria-label='Type your message']");
    await input.fill("investigate network latency");
    await page.locator("button[aria-label='Send message']").click();

    const stopBtn = page.locator("button[aria-label='Stop agent response']");
    await expect(stopBtn).toBeVisible({ timeout: 5000 });

    await expect(input).toBeEnabled();
    await expect(input).toHaveAttribute("placeholder", "Type to interrupt...");
  });

  test("banner phase updates via status stream after investigation", async ({ page }) => {
    const rrId = "rr-gitops-001";

    // Mock the A2A invoke endpoint to simulate a complete investigation
    await page.route("**/a2a/invoke", async (route) => {
      const taskId = `mock-task-${Date.now()}`;
      const contextId = `mock-ctx-${Date.now()}`;

      const investigationArtifact = {
        type: "investigation_summary",
        schema_version: "1.0",
        rr_id: rrId,
        rca: {
          root_cause: "Misconfigured ConfigMap",
          confidence: 0.92,
          causal_chain: ["Config change", "Pod restart"],
          target: "demo-webui/v1/ConfigMap/app-config",
          tool_calls_count: 5,
          llm_turns: 3,
          prompt_tokens: 1200,
          completion_tokens: 450,
          total_tokens: 1650,
        },
        summary: "Investigation complete",
        options: [{ workflow_id: "git-revert-v2", name: "git-revert-v2", description: "Revert commit", risk: "low", recommended: true }],
      };

      const sseFrames = [
        `data: ${JSON.stringify({ jsonrpc: "2.0", id: "1", result: { kind: "status-update", taskId, contextId, status: { state: "working", message: { role: "agent", parts: [{ kind: "text", text: "Analyzing alert..." }] } }, metadata: { type: "preflight" } } })}\n\n`,
        `data: ${JSON.stringify({ jsonrpc: "2.0", id: "1", result: { kind: "status-update", taskId, contextId, status: { state: "working", message: { role: "agent", parts: [{ kind: "text", text: "Investigating root cause..." }] } }, metadata: { type: "reasoning" } } })}\n\n`,
        `data: ${JSON.stringify({ jsonrpc: "2.0", id: "1", result: { kind: "artifact-update", taskId, contextId, artifact: { artifactId: "inv-001", parts: [{ kind: "data", data: investigationArtifact, mediaType: "application/json", metadata: { schema: "investigation_summary", schema_version: "1.0" } }, { kind: "text", text: "Investigation complete" }], metadata: { type: "investigation_summary", rr_id: rrId } }, lastChunk: true, append: false } })}\n\n`,
        `data: ${JSON.stringify({ jsonrpc: "2.0", id: "1", result: { kind: "status-update", taskId, contextId, status: { state: "completed" }, final: true } })}\n\n`,
      ];

      await route.fulfill({
        status: 200,
        headers: {
          "Content-Type": "text/event-stream",
          "Cache-Control": "no-cache",
          "x-kubernaut-backend-incarnation": "e2e-process",
        },
        body: sseFrames.join(""),
      });
    });

    // Mock the status stream endpoint to return phase transitions
    await page.route("**/a2a/status", async (route) => {
      // #509: frames are contract-legal StatusUpdateFrame payloads (the
      // client's narrowing guard skips non-conforming frames), and the
      // phases are CRD-vocabulary names (Investigating is not).
      const sseFrames = [
        `data: ${JSON.stringify({ jsonrpc: "2.0", method: "status/update", params: { rr_id: rrId, phase: "Analyzing", timestamp: "2026-12-30T15:00:00Z", final: false, metadata: {} } })}\n\n`,
        `data: ${JSON.stringify({ jsonrpc: "2.0", method: "status/update", params: { rr_id: rrId, phase: "Executing", timestamp: "2026-12-30T15:00:01Z", final: false, metadata: { workflow_id: "git-revert-v2" } } })}\n\n`,
        `data: ${JSON.stringify({ jsonrpc: "2.0", method: "status/update", params: { rr_id: rrId, phase: "Verifying", timestamp: "2026-12-30T15:00:02Z", final: false, metadata: { ea_phase: "Stabilizing" } } })}\n\n`,
      ];

      await route.fulfill({
        status: 200,
        headers: {
          "Content-Type": "text/event-stream",
          "Cache-Control": "no-cache",
          "x-kubernaut-backend-incarnation": "e2e-process",
        },
        body: sseFrames.join(""),
      });
    });

    await page.goto("/");
    await page.waitForLoadState("networkidle");
    await openInvestigationPane(page);

    const input = page.locator("textarea[aria-label='Type your message']");
    await input.fill("pod crashlooping in production");
    await page.locator("button[aria-label='Send message']").click();

    // The A2A stream produces an investigation artifact with rr_id,
    // which triggers the status stream subscription.
    // The status stream returns phase transitions; banner should show "Verifying".
    await expect(page.locator(".kn-phase-label")).toHaveText("Verifying", { timeout: 15000 });

    // #197: RCA metadata is projected as Target | Confidence | Tool calls |
    // LLM Turns | Tokens, from the artifact delivered over the (route-mocked)
    // A2A stream. The asserted values (0.92 / 5 / 3) are deliberately distinct
    // from the in-browser mock payload (0.95 / 19 / 17) so this also guards
    // the lane's precondition: if it fails with the mock values, ui-core's
    // dist was built with VITE_MOCK_A2A=true (e.g. by the console-production
    // lane) and the route mocks above are inert — rebuild unflagged (pnpm build).
    const rcaMetadata = page.getByTestId("rca-metadata");
    // Exact full-line match: substring assertions like "Tool calls: 5" would
    // also pass for 50, so assert the complete post-#197 projection.
    await expect(
      rcaMetadata,
      "ui-core dist appears built with VITE_MOCK_A2A=true, so the in-browser mock stream bypassed these route mocks; rebuild unflagged (env -u VITE_MOCK_A2A pnpm build) and rerun",
    ).toHaveText(
      "Target: demo-webui/v1/ConfigMap/app-config | Confidence: 0.92 | Tool calls: 5 | LLM Turns: 3 | Tokens: 1,650 (1,200 in / 450 out)",
    );
    await expect(rcaMetadata).not.toContainText("RR:");
  });
});
