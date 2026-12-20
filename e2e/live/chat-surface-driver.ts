import { type Page, expect } from "@playwright/test";

import {
  getRemediationRequestForTarget,
  hasInvestigationSessionForRR,
} from "./helpers";

/**
 * #339 two-context journey — the single entry-point driving helper file
 * (IMPLEMENTATION_PLAN §5.3).
 *
 * Every helper that drives the panel/popover chat surface lives HERE and
 * nowhere else: #389 strand 1 (per-case chat actions on the list, rr_id
 * store re-keying, read-only terminal history) changes list-row entry points
 * and restore/history semantics, so the mechanical churn of that landing is
 * confined to this file. The specs (two-context-journey.spec.ts, the
 * interruption-matrix specs) import from here and never touch the DOM
 * directly for entry points.
 *
 * Assertion discipline (IMPLEMENTATION_PLAN §5.1): assertions are
 * BACKEND-FIRST — RR phase, session lifecycle, and recovery are asserted
 * from backend-observable outcomes (RemediationRequest CRs, the #2749
 * audit-lifecycle correlation read through the authenticated session). The
 * UI is a driver. The only UI assertions allowed here are the structural
 * ones ADR-014 Rev 1 ratifies (single presenter, the live-count projection)
 * and the page-scoped identity-anchor discipline (#309/#325).
 *
 * All selectors below were read off current main (InvestigationChatHost /
 * ChatPopover / investigations-page) — they are structural (ARIA roles,
 * word-labelled buttons, stable class names), never phase pills or
 * streaming dots (the pending status-authority amendment changes those).
 */

/** Terminal RR phases (ratified enum; asserted from the CR, never the UI). */
export const TERMINAL_RR_PHASES = ["Completed", "Failed", "TimedOut", "Skipped", "Cancelled"] as const;

export type TerminalRRPhase = (typeof TERMINAL_RR_PHASES)[number];

export function isTerminalRRPhase(phase: string): phase is TerminalRRPhase {
  return (TERMINAL_RR_PHASES as readonly string[]).includes(phase);
}

// ── Pane entry points (J-2 / J-3) ───────────────────────────────────────────

/**
 * Pane A — the chat-entry leg (J-2). Opens a fresh case-less conversation
 * from the Investigations panel's new-investigation affordance. The session
 * claims the floating chat popover (ADR-014 Rev 1 rule 2); the composer is
 * the visible surface in both desktop popover and mobile bottom-sheet form.
 *
 * No /chat and no #310 dependency: this leg runs on any main-HEAD lane.
 */
export async function openChatEntryPane(page: Page): Promise<void> {
  await page.goto("/investigations");
  await page.getByRole("button", { name: /new investigation/i }).first().click();
  await expect(page.locator(".kn-chat-popover textarea").first()).toBeVisible();
}

/**
 * Pane B — the workspace leg (J-3). Navigates to the workspace of a
 * server-verified case relationship and opens a NEW investigation session
 * from the panel's "Open investigation in panel" affordance. The presented
 * session mounts in the center-column seat (`.kn-chat-panel-seat`); per
 * ADR-014 Rev 1 rule 7 the route wins the presenter, so any session in the
 * popover is displaced to the registry, still live.
 *
 * Requires the #310 deployed flip (qualified workspace conversation host).
 * `rrId` is the server-verified case's RR id — the spec supplies it from a
 * seeded case / backend read, never from the UI.
 */
export async function openWorkspaceCasePanel(page: Page, rrId: string): Promise<void> {
  await page.goto(`/investigations/workspace/${encodeURIComponent(rrId)}`);
  await expect(page.locator(".kn-inv-workspace-view[data-workspace-verified='true']")).toBeVisible();
  await page.locator(".kn-inv-open-panel").click();
  await expect(page.locator(".kn-chat-panel-seat textarea")).toBeVisible();
}

// ── Presenter alternation (J-4) ─────────────────────────────────────────────

/** The popover's rule-6 CTA: re-attach the detached session at its panel. */
export async function openPanelFromPopover(page: Page): Promise<void> {
  await page.locator(".kn-chat-popover").getByRole("button", { name: /open panel/i }).click();
  await expect(page.locator(".kn-chat-panel-seat textarea")).toBeVisible();
}

/** Rule-5 word-labelled WINDOW close (sticky dismissal; NOT a session close). */
export async function returnToCaseFromPopover(page: Page): Promise<void> {
  await page.locator(".kn-chat-popover").getByRole("button", { name: "Return to case" }).click();
  await expect(page.locator(".kn-chat-popover")).not.toBeVisible();
}

/**
 * Rule-10 live-count projection: "Investigations · N live" in the nav.
 * The only registry-liveness UI signal the plan permits asserting — it is
 * ratified Rev 1 surface structure, not an owner-phase projection.
 */
export async function expectNavLiveCount(page: Page, count: number): Promise<void> {
  await expect(page.locator(".kn-nav-live-count")).toContainText(`${count} live`);
}

// ── Pane actions (M-5 three-way distinctness) ───────────────────────────────

/** Explicit Stop: ends the active pane's stream turn only (O02). */
export async function stopStreamTurn(page: Page): Promise<void> {
  await page.getByRole("button", { name: "Stop agent response" }).click();
}

/** Explicit Cancel investigation: releases the pane's driver, cascades terminal. */
export async function cancelInvestigation(page: Page): Promise<void> {
  await page.getByRole("button", { name: "Cancel investigation" }).click();
  await expect(page.getByRole("button", { name: "Cancel investigation" })).not.toBeVisible();
}

/**
 * Pane close — the REAL discard (ADR-014 Rev 1 rule 5): word-labelled
 * "Close investigation" in the panel area, fires abandonment for a live RR,
 * and is neither Stop nor Cancel. Only reachable while the session is
 * presented at its panel seat.
 */
export async function closePresentedInvestigation(page: Page): Promise<void> {
  await page.locator("button.kn-inv-close-session").click();
}

// ── Backend-first assertions (§5.1 / §5.2) ──────────────────────────────────

interface RRObservation {
  name: string;
  phase: string;
  outcome: string;
  failurePhase: string;
  failureReason: string;
}

async function poll<T>(
  what: string,
  read: () => T,
  accept: (value: T) => boolean,
  timeoutMs: number,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let last: T = read();
  while (!accept(last)) {
    if (Date.now() >= deadline) {
      throw new Error(`backend wait for ${what} timed out after ${timeoutMs}ms (last: ${JSON.stringify(last)})`);
    }
    await new Promise((resolve) => setTimeout(resolve, 2_000));
    last = read();
  }
  return last;
}

/**
 * Waits for the newest RR targeting `namespace` to reach a phase accepted by
 * `accept`. Ground truth is the RemediationRequest CR (helpers'
 * getRemediationRequestForTarget — same field paths validation-helper.sh
 * uses), never the UI's rendering of it.
 */
export async function waitForRRPhase(
  namespace: string,
  accept: (phase: string, rr: RRObservation) => boolean,
  timeoutMs: number,
): Promise<RRObservation> {
  return poll(
    `RR phase for target namespace ${namespace}`,
    () => getRemediationRequestForTarget(namespace),
    (rr) => rr !== null && accept(rr.phase, rr as RRObservation),
    timeoutMs,
  ) as Promise<RRObservation>;
}

/**
 * §5.2 thin terminal assertion: RR terminal phase ONLY. Never asserts what a
 * terminal pane looks like — the kubernaut #2884 follow-up session class
 * changes that, and its qualification belongs in TP-2884, not here.
 */
export async function waitForTerminalRR(namespace: string, timeoutMs: number): Promise<RRObservation> {
  return waitForRRPhase(namespace, (phase) => isTerminalRRPhase(phase), timeoutMs);
}

/**
 * C5 driver-ownership evidence from the backend: the RR has an
 * InvestigationSession CR referencing it (the interactive path's marker —
 * `hasInvestigationSessionForRR`). Used to confirm a pane's investigation
 * genuinely took the interactive path while its sibling runs concurrently.
 */
export async function expectInvestigationSessionExists(rrName: string): Promise<void> {
  await poll(
    `InvestigationSession for ${rrName}`,
    () => hasInvestigationSessionForRR(rrName),
    (exists) => exists,
    60_000,
  );
}

/**
 * The #2749 audit-lifecycle correlation read (frozen OpenAPI path
 * `/api/v1/console/audit/lifecycle?correlation_id=`), fetched through the
 * page's authenticated session — a BACKEND observation (server-authoritative
 * AF/DataStorage response), with the UI never involved. AU-2/AU-3
 * attribution evidence for the journey record; keep synthetic and deployed
 * evidence distinct per the #174 §5 template.
 */
export async function fetchAuditLifecycle(
  page: Page,
  correlationId: string,
  options?: { limit?: number; cursor?: string },
): Promise<{ status: number; body: Record<string, unknown> }> {
  const query = new URLSearchParams({ correlation_id: correlationId });
  if (options?.limit) query.set("limit", String(options.limit));
  if (options?.cursor) query.set("cursor", options.cursor);
  const response = await page.request.get(`/api/v1/console/audit/lifecycle?${query.toString()}`);
  return { status: response.status(), body: (await response.json()) as Record<string, unknown> };
}

// ── Identity-anchor discipline (#309/#325) ─────────────────────────────────

/**
 * Page-scoped identity authority (J-1): the proxy's same-origin
 * `/oauth2/userinfo` endpoint — the #309/#325 discipline's answer to the
 * mount-hidden `.kn-header-avatar` flap (class 3), and a BACKEND-first
 * identity observation (the proxy's session claims) rather than a UI
 * rendering. Returns the raw claims; J-1 asserts the verified subject and
 * the single `sid` both panes share.
 */
export async function fetchSessionIdentity(page: Page): Promise<{
  status: number;
  claims: Record<string, unknown> | null;
}> {
  const userinfo = await page.request.get("/oauth2/userinfo");
  let claims: Record<string, unknown> | null = null;
  try {
    claims = (await userinfo.json()) as Record<string, unknown>;
  } catch {
    claims = null;
  }
  return { status: userinfo.status(), claims };
}
