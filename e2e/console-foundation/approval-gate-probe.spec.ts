import { expect, test } from "@playwright/test";

import { assertApprovalGateReachable } from "../live/helpers";

// The approval-gate resolution helper's probe-budget contract (plan of
// record: docs/tests/469/IMPLEMENTATION_PLAN.md). Control objectives: AU-2/AU-3
// (an RBAC denial must fire the alarm when due and abstain honestly when not —
// never the reverse), AC-6 (the .kn-approval-denied card is the least-privilege
// symptom the helper exists to surface). Plan §3 lane note: this is the
// foundation lane's first setContent-driven spec — the helper is live-lane, but
// its budget contract is testable source-only against a fully controlled page;
// no cluster, no served fixture, and no other lane can pick this file up
// (production testMatch, root testIgnore, live testDir all exclude it).
// Cell budgets are pinned small: the lane sets no per-test timeout, so
// Playwright's 30s default applies and deadlineForMatcher caps each probe's
// deadline at the EARLIER of its own budget and testDeadline−250ms — a
// default-budget (30s) cell would be clipped below its budget and never
// exercise the documented combined window (plan §3).
// Approximates the real card's visible copy (ChatContainer.tsx:2474-2475
// renders it as <strong> + <p>); only the .kn-approval-denied class is
// load-bearing for the probes.
const DENIED_CARD_TEXT =
  "Approval Required — You don't have permission to view the details of this approval request. Contact a team member with the approver role.";

/** Schedules the `.kn-approval-denied` card render at `delayMs` (no card if undefined). */
async function scheduleDeniedCard(page: import("@playwright/test").Page, delayMs?: number) {
  if (delayMs === undefined) return;
  await page.evaluate(
    ({ ms, text }) => {
      setTimeout(() => {
        const card = document.createElement("div");
        card.className = "kn-approval-denied";
        card.textContent = text;
        document.body.appendChild(card);
      }, ms);
    },
    { ms: delayMs, text: DENIED_CARD_TEXT },
  );
}

test("IT-CONSOLE-469-01: a denied card landing beyond the old 2s tail fires the RBAC alarm, not a false auto-approve", async ({ page }) => {
  // Discriminating defect: the hardcoded 2s denied-symptom budget at
  // e2e/live/helpers.ts:299 — pre-fix it abstains and a real RBAC denial
  // misreads as `false` (auto-approve). Card at 3.5s: outside the pre-fix 2s
  // window, inside the post-fix 10s tail (first catching poll ≈4s).
  await page.setContent("<!DOCTYPE html><html><body></body></html>");
  await scheduleDeniedCard(page, 3_500);
  await expect(
    assertApprovalGateReachable(page, 100),
    "a late-landing denied card is a real RBAC denial (AC-6) and must fire the alarm (AU-2/AU-3)",
  ).rejects.toThrow(/kubernaut_get_approval_request call was denied for the sre persona/);
});

test("IT-CONSOLE-469-02: an in-window denial is never lost — the sequential probes catch it on the tail's first poll", async ({ page }) => {
  // Pin (plan §3): the Approve probe's budget never watching the denied card
  // is safe only because the tail re-probes — a denial landing inside the
  // main window is caught the moment the tail starts, at any tail width.
  await page.setContent("<!DOCTYPE html><html><body></body></html>");
  await scheduleDeniedCard(page, 2_000);
  await expect(assertApprovalGateReachable(page, 5_000)).rejects.toThrow(
    /kubernaut_get_approval_request call was denied for the sre persona/,
  );
});

test("IT-CONSOLE-469-03: nothing landing within the combined window abstains false and never throws", async ({ page }) => {
  // Pin (plan §3): `false` is an abstention, not a confirmed auto-approve —
  // the contract callers read (plan §2). No card is ever rendered; the
  // helper must return false, never throw the RBAC alarm (AU-2/AU-3: the
  // alarm abstains honestly when nothing converged).
  await page.setContent("<!DOCTYPE html><html><body></body></html>");
  await expect(await assertApprovalGateReachable(page, 2_000)).toBe(false);
});

test("IT-CONSOLE-469-04: an Approve card landing 0.5s before the budget is caught — the probe's final check runs at its deadline", async ({ page }) => {
  // Boundary probe demanded by the review finding: with 1s poll spacing, a
  // poll-only wait stops one interval before its deadline and misses a card
  // landing in that final interval — the helper would return `false` before
  // the caller's requested timeout elapsed (a requested gate misread as
  // auto-approve). The poll loop must perform a final check at the deadline.
  await page.setContent("<!DOCTYPE html><html><body></body></html>");
  await page.evaluate(
    ({ ms, text }) => {
      setTimeout(() => {
        const button = document.createElement("button");
        button.textContent = text;
        document.body.appendChild(button);
      }, ms);
    },
    { ms: 1_500, text: "Approve" },
  );
  await expect(await assertApprovalGateReachable(page, 2_000)).toBe(true);
});

