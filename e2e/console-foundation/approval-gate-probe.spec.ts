import { expect, test } from "@playwright/test";

import { assertApprovalGateReachable } from "../live/helpers";

// The approval-gate resolution helper's probe-budget contract (plan of
// record: docs/tests/469/IMPLEMENTATION_PLAN.md). Control objectives: AU-2/AU-3
// (an RBAC denial must fire the alarm when due and abstain honestly when not —
// never the reverse), AC-6 (the permission-denied SYMPTOM — the inert
// transcript marker with no side-card controls — is the least-privilege
// symptom the helper exists to surface). Plan §3 lane
// note: this is the foundation lane's first setContent-driven spec — the
// helper is live-lane, but its budget contract is testable source-only
// against a fully controlled page; no cluster, no served fixture, and no
// other lane can pick this file up (production testMatch, root testIgnore,
// live testDir all exclude it). Cell budgets are pinned small: the lane sets
// no per-test timeout, so Playwright's 30s default bounds each test and the
// probes poll to their own deadlines — a default-budget (30s) cell would run
// the full discrimination chain (timeout + 10s tail + 10s side-card re-probe
// + two 2s decided-elsewhere probes + the instant expiry check ≈ timeout + 24s) past the test envelope (plan §3).
// Approximates the real marker's visible shape (AgentBubble.tsx renders
// data-testid="approval-ref-marker"); only that testid is load-bearing for
// the probes. The denial-family cells (469-01/02/03) inject no Approve
// button, so the symptom's controls-absent half holds for their whole test;
// cell 05 injects an ENABLED button at 1.5s as its discriminating shape
// (the re-probe branch it pins requires it); cells 06/07 inject the
// resolved card's DISABLED buttons — the enabled-only probe must not count
// them (a decided RAR is not an actionable gate).
const DENIED_MARKER_TEXT =
  "Approval requested — An approval was requested on this decision. Reference: rar-fixture.";

/** Schedules the transcript `approval-ref-marker` render at `delayMs` (no marker if undefined). */
async function scheduleDeniedSymptom(page: import("@playwright/test").Page, delayMs?: number) {
  if (delayMs === undefined) return;
  await page.evaluate(
    ({ ms, text }) => {
      setTimeout(() => {
        const marker = document.createElement("div");
        marker.className = "kn-approval-ref-marker";
        marker.dataset.testid = "approval-ref-marker";
        marker.textContent = text;
        document.body.appendChild(marker);
      }, ms);
    },
    { ms: delayMs, text: DENIED_MARKER_TEXT },
  );
}

test("IT-CONSOLE-469-01: a denied symptom landing beyond the old 2s tail fires the RBAC alarm, not a false auto-approve", async ({ page }) => {
  // Discriminating defect: the hardcoded 2s denied-symptom budget at
  // e2e/live/helpers.ts:299 — pre-fix it abstains and a real RBAC denial
  // misreads as `false` (auto-approve). Symptom at 3.5s: outside the
  // pre-fix 2s window, inside the post-fix 10s tail (first catching
  // poll ≈4s).
  await page.setContent("<!DOCTYPE html><html><body></body></html>");
  await scheduleDeniedSymptom(page, 3_500);
  await expect(
    assertApprovalGateReachable(page, 100),
    "a late-landing denied symptom is a real RBAC denial (AC-6) and must fire the alarm (AU-2/AU-3)",
  ).rejects.toThrow(/kubernaut_get_approval_request call was denied for the sre persona/);
});

test("IT-CONSOLE-469-02: an in-window denial is never lost — the sequential probes catch it on the tail's first poll", async ({ page }) => {
  // Pin (plan §3): the Approve probe's budget never watching the denied
  // symptom is safe only because the tail re-probes — a denial landing
  // inside the main window is caught the moment the tail starts, at any
  // tail width.
  await page.setContent("<!DOCTYPE html><html><body></body></html>");
  await scheduleDeniedSymptom(page, 2_000);
  await expect(assertApprovalGateReachable(page, 5_000)).rejects.toThrow(
    /kubernaut_get_approval_request call was denied for the sre persona/,
  );
});

test("IT-CONSOLE-469-03: nothing landing within the combined window abstains false and never throws", async ({ page }) => {
  // Pin (plan §3): `false` is an abstention, not a confirmed auto-approve —
  // the contract callers read (plan §2). No symptom is ever rendered; the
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

test("IT-CONSOLE-469-05: a slow authorized read is never misread as denial — the side-card re-probe flips the verdict true", async ({ page }) => {
  // Discriminates the side-card re-probe branch: the marker converges (denied
  // SYMPTOM at probe time) while the authorized read is still resolving;
  // the side card's Approve button lands inside the re-probe budget and
  // the helper must return TRUE (AU-2/AU-3: the alarm fires when due —
  // an authorized gate is not a denial), never throw the RBAC alarm.
  await page.setContent("<!DOCTYPE html><html><body></body></html>");
  await scheduleDeniedSymptom(page, 0);
  await page.evaluate(
    ({ ms }) => {
      setTimeout(() => {
        const button = document.createElement("button");
        button.textContent = "Approve";
        document.body.appendChild(button);
      }, ms);
    },
    { ms: 1_500 },
  );
  await expect(await assertApprovalGateReachable(page, 100)).toBe(true);
});

test("IT-CONSOLE-469-06: a RAR already decided elsewhere throws the decided-elsewhere error, never the RBAC alarm", async ({ page }) => {
  // Discriminates the decided-elsewhere branch: a resolved marker
  // (marker + resolution line) AND a resolved side card (disabled
  // buttons — the real ApprovalCard resolved shape) both report
  // decided-elsewhere (AU-2/AU-3: the alarm must never fire for a
  // legitimate decision). Pre-branch the flow falls through to the RBAC
  // error. Fixture fidelity: the DECIDED marker copy (AgentBubble renders
  // "Approval was required" for resolved markers) and the resolved card's
  // DISABLED Approve/Decline buttons (ApprovalCard renders them
  // unconditionally with `disabled` — a presence-blind probe would
  // misread this card as an actionable gate).
  await page.setContent("<!DOCTYPE html><html><body></body></html>");
  await page.evaluate(() => {
    const marker = document.createElement("div");
    marker.className = "kn-approval-ref-marker";
    marker.dataset.testid = "approval-ref-marker";
    marker.textContent = "Approval was required — This decision required human approval. Reference: rar-fixture.";
    document.body.appendChild(marker);
    const card = document.createElement("aside");
    card.dataset.testid = "approval-side-card";
    for (const label of ["Approve", "Decline"]) {
      const button = document.createElement("button");
      button.textContent = label;
      button.disabled = true;
      card.appendChild(button);
    }
    const cardResolution = document.createElement("small");
    cardResolution.dataset.testid = "approval-card-resolution";
    cardResolution.textContent = "Approved by someone-else.";
    card.appendChild(cardResolution);
    document.body.appendChild(card);
  });
  await expect(assertApprovalGateReachable(page, 100)).rejects.toThrow(/already decided by another approver/);
});

test("IT-CONSOLE-469-07: a READ-SOURCED decided card with no transcript resolution still reports decided-elsewhere", async ({ page }) => {
  // CR #3's second use case: a decision reported only by the read (the
  // side card's resolved row) need not produce a transcript resolution —
  // the gate must recognize the card's resolved state and never fire the
  // RBAC alarm (AU-2/AU-3). The marker uses the PENDING copy (no
  // transcript resolution exists by construction).
  await page.setContent("<!DOCTYPE html><html><body></body></html>");
  await page.evaluate(() => {
    const marker = document.createElement("div");
    marker.className = "kn-approval-ref-marker";
    marker.dataset.testid = "approval-ref-marker";
    marker.textContent = "Approval requested — An approval was requested on this decision. Reference: rar-fixture.";
    document.body.appendChild(marker);
    const card = document.createElement("aside");
    card.dataset.testid = "approval-side-card";
    for (const label of ["Approve", "Decline"]) {
      const button = document.createElement("button");
      button.textContent = label;
      button.disabled = true;
      card.appendChild(button);
    }
    const cardResolution = document.createElement("small");
    cardResolution.dataset.testid = "approval-card-resolution";
    cardResolution.textContent = "Approved by someone-else.";
    card.appendChild(cardResolution);
    document.body.appendChild(card);
  });
  await expect(assertApprovalGateReachable(page, 100)).rejects.toThrow(/already decided by another approver/);
});

test("IT-CONSOLE-469-08: an EXPIRED-but-undecided RAR reports the expiry, never the RBAC alarm", async ({ page }) => {
  // The area-review disambiguation: an expired card renders disabled
  // buttons with NO resolution anywhere — the same marker/no-enabled-button
  // shape as a denial. The countdown badge distinguishes it (AU-2/AU-3:
  // the operator gets the true cause; a false RBAC alarm sends them
  // hunting an access gap that does not exist).
  await page.setContent("<!DOCTYPE html><html><body></body></html>");
  await page.evaluate(() => {
    const marker = document.createElement("div");
    marker.className = "kn-approval-ref-marker";
    marker.dataset.testid = "approval-ref-marker";
    marker.textContent = "Approval requested — An approval was requested on this decision. Reference: rar-fixture.";
    document.body.appendChild(marker);
    const card = document.createElement("aside");
    card.dataset.testid = "approval-side-card";
    for (const label of ["Approve", "Decline"]) {
      const button = document.createElement("button");
      button.textContent = label;
      button.disabled = true;
      card.appendChild(button);
    }
    const countdown = document.createElement("span");
    countdown.dataset.testid = "approval-countdown";
    countdown.textContent = "expired";
    card.appendChild(countdown);
    document.body.appendChild(card);
  });
  await expect(assertApprovalGateReachable(page, 100)).rejects.toThrow(/expired before a decision/);
});

test("IT-CONSOLE-469-09: an EARLIER round's transcript resolution never misclassifies a current denial", async ({ page }) => {
  // The historical-resolution trap: two earlier approval rounds remain
  // resolved in the live transcript while the current round's read is
  // denied (no card renders). The unscoped transcript probe used to hit
  // the old resolution and report "already decided" — hiding the very
  // RBAC alarm this helper exists to fire (AU-2/AU-3).
  await page.setContent("<!DOCTYPE html><html><body></body></html>");
  await page.evaluate(() => {
    const marker = document.createElement("div");
    marker.className = "kn-approval-ref-marker";
    marker.dataset.testid = "approval-ref-marker";
    marker.textContent = "Approval requested — An approval was requested on this decision. Reference: rar-fixture.";
    document.body.appendChild(marker);
    // An EARLIER round's resolved marker, still in the transcript.
    const oldMarker = document.createElement("div");
    oldMarker.className = "kn-approval-ref-marker";
    oldMarker.dataset.testid = "approval-ref-marker";
    oldMarker.textContent = "Approval was required — This decision required human approval. Reference: rar-old-round.";
    const oldResolution = document.createElement("p");
    oldResolution.dataset.testid = "approval-ref-resolution";
    oldResolution.textContent = "Approved by someone-else.";
    oldMarker.appendChild(oldResolution);
    document.body.appendChild(oldMarker);
  });
  await expect(assertApprovalGateReachable(page, 100)).rejects.toThrow(
    /kubernaut_get_approval_request call was denied for the sre persona/,
  );
});

