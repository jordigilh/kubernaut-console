import { expect, test, type Route } from "@playwright/test";

// IT-CONSOLE-397-034: cross-stack validation for the #397 short-page stop
// rule (R4-2 consumer port), the drift fail-closed discipline, and the
// follow-up Q&A transcript projection — the real standalone app (production
// entrypoint, live audit containers and adapter) against contract-shaped
// API Frontend responses over the frozen kubernaut#2749 surface. The
// network is fully mocked; the deployed-stack validation runs in the live
// lane (tracked follow-up — plan §12.7).
//
// Control objectives: AU-2/AU-3 (Q&A reconstructable), AC-6 (fail-closed
// honesty), SI-10 (typed drift/stop surfacing).

const API = "/api/v1/console/audit/lifecycle";

const followupEvent = (id: string, overrides: Record<string, unknown> = {}): Record<string, unknown> => ({
  id,
  version: "1.0",
  time: "2026-02-01T10:00:00Z",
  phase: "Other",
  category: "followup",
  type: "apifrontend.followup.answer_delivered",
  action: "followup.qa",
  outcome: "succeeded",
  actor: { kind: "service", name: "kubernaut-af" },
  question: "what changed?",
  answer: "the deployment scaled to 3",
  context_as_of: "2026-02-01T09:55:00Z",
  mcp_session_id: "sess-e2e-1",
  ...overrides,
});

// Grounded round-5 (high): bulk-fill events are PLAIN audit events, never
// followup-typed — 197 fabricated Q&A exchanges previously entered the
// transcript projection and duplicated the asserted question/answer texts
// (a Playwright strict-mode violation: getByText matched many).
const fillerEvent = (id: string): Record<string, unknown> => ({
  id,
  version: "1.0",
  time: "2026-02-01T09:00:00Z",
  phase: "Approval",
  category: "approval",
  type: "apifrontend.approval.decided",
  action: "approval.decided",
  outcome: "approved",
  actor: { kind: "human", name: "operator-b" },
});

const fullPage = (overrides: Record<string, unknown> = {}): Record<string, unknown> => {
  const events = Array.from({ length: 200 }, (_, i) => fillerEvent(`evt-e2e-${i}`));
  return {
    apiVersion: "console.kubernaut.ai/v1",
    kind: "AuditLifecycleList",
    state: "success",
    correlation_id: "corr-e2e-1",
    case_id: "case-e2e-1",
    completeness: "partial",
    truncated: false,
    retention: { min_retention_days: 90, has_legal_hold: false },
    paging: { total: 1000, limit: 200, offset: 0, has_more: true, next_cursor: "cur-2" },
    events,
    ...overrides,
  };
};

const fulfill = (route: Route, status: number, body: unknown) =>
  route.fulfill({ status, contentType: "application/json", body: JSON.stringify(body) });

async function readTrail(page: import("@playwright/test").Page, correlation: string) {
  await page.goto("/audit");
  await page.getByLabel("Query by correlation ID").fill(correlation);
  await page.getByRole("button", { name: "Read lifecycle" }).click();
}

test.beforeEach(({ page }) => {
  // This lane must never reach a real service: every /api request is routed.
  page.route("**/api/**", (route) => fulfill(route, 503, { state: "unavailable", message: "unrouted" }));
});

test("UT/IT-CONSOLE-397-034a: a mid-scan total shrink fails closed with the restart-required error and keeps loaded events (AC-6)", async ({ page }) => {
  let call = 0;
  await page.route(`**${API}?*`, (route) => {
    call += 1;
    // Page 1: full, total 1000. Page 2 (continuation): total shrank to 950 —
    // a retention purge mid-scan. The frozen contract's drift signal. The
    // drifted page's events are DISTINCT ids so the never-append assertion
    // is discriminating (identical ids would be absorbed by dedup anyway).
    if (call === 1) return fulfill(route, 200, fullPage());
    const driftEvents = Array.from({ length: 200 }, (_, i) => fillerEvent(`evt-e2e-drift-${i}`));
    return fulfill(route, 200, fullPage({
      paging: { total: 950, limit: 200, offset: 200, has_more: true, next_cursor: "cur-3" },
      events: driftEvents,
    }));
  });
  await readTrail(page, "corr-e2e-1");
  await expect(page.getByText("Event ID: evt-e2e-0")).toBeVisible();
  await page.getByRole("button", { name: "Load more events" }).click();
  await expect(page.getByRole("alert").filter({ hasText: "record count changed while paging" })).toBeVisible();
  // Loaded events are kept: the drifted page is never appended.
  await expect(page.getByText("Event ID: evt-e2e-0")).toBeVisible();
  await expect(page.getByText("Event ID: evt-e2e-drift-0")).toHaveCount(0);
});

test("UT/IT-CONSOLE-397-034b: a short page with an offered continuation stops paging defensively and keeps the page's own status (R4-2)", async ({ page }) => {
  let call = 0;
  await page.route(`**${API}?*`, (route) => {
    call += 1;
    // Page 2 is SHORT (50 rows) yet offers has_more + cursor — the
    // count-then-select race the stop rule exists for.
    if (call === 1) return fulfill(route, 200, fullPage());
    const shortEvents = Array.from({ length: 50 }, (_, i) => fillerEvent(`evt-e2e-short-${i}`));
    return fulfill(route, 200, fullPage({
      paging: { total: 1000, limit: 200, offset: 200, has_more: true, next_cursor: "cur-3" },
      events: shortEvents,
    }));
  });
  await readTrail(page, "corr-e2e-1");
  await expect(page.getByText("Event ID: evt-e2e-0")).toBeVisible();
  await expect(page.getByText(/Partial/)).toBeVisible();
  await page.getByRole("button", { name: "Load more events" }).click();
  // The defensive stop: honest note, retired Load-more, kept events, and
  // the composed read keeps the page's own status (no Partial coercion).
  // Grounded round-10: the paging note is role="status" (the round-8 a11y
  // contract — assertive alerts carry the actionable continuation errors:
  // the retryable failure AND the #419 authoritative drift stop, both
  // role="alert").
  await expect(page.getByRole("status").filter({ hasText: /short page/ })).toBeVisible();
  await expect(page.getByRole("button", { name: "Load more events" })).toHaveCount(0);
  await expect(page.getByText("Event ID: evt-e2e-short-0")).toBeVisible();
  await expect(page.getByText(/Partial/)).toHaveCount(0);
});

test("UT/IT-CONSOLE-397-034c: the follow-up Q&A transcript projects from typed events, with the incomplete-trail note on partial loads (AU-2/AU-3)", async ({ page }) => {
  await page.route(`**${API}?*`, (route) => fulfill(route, 200, fullPage({
    paging: { total: 200, limit: 200, offset: 0, has_more: true, next_cursor: "cur-2" },
    // OCR 5164c328: the page is EXACTLY full (200 events) so the incomplete
    // note rides trailIncomplete (hasMore), not the short-page defensive
    // stop — the fixture keeps the stop-rule premise intact.
    events: [
      ...Array.from({ length: 197 }, (_, i) => fillerEvent(`evt-e2e-f-${i}`)),
      followupEvent("evt-e2e-q", { type: "apifrontend.followup.query_received", question: "what changed?", answer: undefined, context_as_of: undefined }),
      followupEvent("evt-e2e-a"),
      // An UNPAIRED question: its answer lives on the un-loaded continuation
      // page (has_more + cursor offered) — the honest unloaded-pages note.
      followupEvent("evt-e2e-q2", { time: "2026-02-01T10:05:00Z", type: "apifrontend.followup.query_received", question: "and the cronjob?", answer: undefined, context_as_of: undefined }),
    ],
  })));
  await readTrail(page, "corr-e2e-1");
  const section = page.getByRole("region", { name: "Terminal follow-up Q&A" });
  await expect(section).toBeVisible();
  await expect(section.getByText("Question: what changed?")).toBeVisible();
  await expect(section.getByText("Answer: the deployment scaled to 3")).toBeVisible();
  await expect(section.getByText("Context as of: 2026-02-01T09:55:00Z")).toBeVisible();
  await expect(section.getByText("Follow-up session: sess-e2e-1").first()).toBeVisible();
  // The trail is partial (has_more + cursor offered): an unpaired question
  // renders the honest unloaded-pages note, never the session-ended cause.
  await expect(section.getByText(/may exist beyond the loaded records/)).toBeVisible();
  await expect(section.getByText(/No answer is recorded for this question/)).toHaveCount(0);
});
