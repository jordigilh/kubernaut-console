import { type Page, expect } from "@playwright/test";

import { fetchDexToken } from "./scripts/dex-token.mjs";
import {
  execKube,
  getRemediationRequestForTarget,
  hasInvestigationSessionForRR,
  PLATFORM_NS,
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
 * NAVIGATION DISCIPLINE (review round 1, finding 1): a real page
 * navigation (`page.goto`/`page.reload`) fires a genuine `pagehide`, and
 * ChatContainer's abandonment handler cancels every armed RR at that
 * moment — the in-memory ADR-14 pane registry is also page-lifetime, so a
 * navigation destroys every live pane. Therefore: exactly ONE real
 * navigation opens the frame (`openChatEntryPane`); every later entry
 * point, presenter swap, and pane open is an IN-APP SPA navigation
 * (`spaGoto`) or an in-page affordance click. A reload is used
 * deliberately ONLY by the M-1 cell, whose subject IS the reload's
 * abandonment semantics.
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

// ── Lane-aware authentication (CodeRabbit major: token-based live lane) ────

/** Picks the first string value (OCR finding 4: no nested ternaries). */
function pickFirstString(...values: unknown[]): string | undefined {
  for (const value of values) {
    if (typeof value === "string") return value;
  }
  return undefined;
}

/**
 * The live suite runs against TWO lane shapes:
 *  - **Proxy lane** (helios08 / Keycloak): oauth2-proxy in front of the
 *    console; the browser authenticates with a session cookie and the
 *    same-origin `/oauth2/userinfo` carries the verified claims
 *    (`additionalClaims.{iss,sub,sid}`, display name in
 *    `preferredUsername|user|name` — ProxyAuthProvider.ts).
 *  - **Token lane** (playwright.live.config.ts's Dex-token Vite server):
 *    no proxy, no `/oauth2/userinfo`; the app attaches
 *    `VITE_LIVE_E2E_TOKEN` as `Authorization: Bearer` on every A2A/MCP
 *    request (LiveE2EAuthProvider.ts). Cookie-authenticated `page.request`
 *    calls carry no identity there — the harness fetches its own Dex
 *    token the same way the webServer does (scripts/dex-token.mjs).
 */
type LaneAuth = { mode: "proxy" } | { mode: "token"; token: string };
let laneAuth: LaneAuth | undefined;

/**
 * The ONE lane classifier (OCR finding 6: lane detection was implemented
 * twice with divergent failure semantics). Both resolveLaneAuth and
 * fetchSessionIdentity consume this probe, so the lane classification is
 * decided exactly once:
 *  - a JSON body carrying the additionalClaims envelope → the proxy lane;
 *  - a non-2xx response, or a 200 whose body is HTML (the token lane's
 *    Vite dev-server SPA fallback serves index.html for unknown routes)
 *    → the token lane;
 *  - a 200 with a non-JSON, non-HTML body, or JSON without the envelope
 *    → a misconfigured proxy (loud failure — never a silent guess).
 */
async function probeUserinfo(page: Page): Promise<
  | { kind: "envelope"; record: Record<string, unknown>; status: number }
  | { kind: "tokenLane"; status: number }
> {
  const response = await page.request.get("/oauth2/userinfo");
  // OCR round 5: a 401/403 from the proxy's identity endpoint is a
  // proxy-lane session failure (expired/forbidden mid-run) — classifying
  // it as the token lane would send the harness chasing a Dex token that
  // doesn't exist there. Only the token lane's actual shapes (a non-2xx
  // miss or the Vite SPA-fallback 200-HTML) select the token lane.
  if (response.status() === 401 || response.status() === 403) {
    throw new Error(
      `/oauth2/userinfo returned HTTP ${response.status()} — the proxy lane's session expired or was forbidden mid-run; the harness cannot re-login interactively (see local-auth.setup). Failing loudly instead of guessing the lane mode.`,
    );
  }
  // OCR round 13: ONLY the token lane's actual shapes select it — a
  // genuine 404 miss (the Vite dev server has no such route). A 5xx from
  // a BROKEN proxy is a lane failure, not a token lane; it fails loudly
  // with its status instead of a confusing Dex-fetch error.
  if (response.status() === 404) return { kind: "tokenLane", status: response.status() };
  if (!response.ok()) {
    throw new Error(
      `/oauth2/userinfo returned HTTP ${response.status()} — the proxy lane's identity endpoint is failing (not a token-lane miss); failing loudly instead of guessing the lane mode`,
    );
  }
  const contentType = response.headers()["content-type"] ?? "";
  let record: Record<string, unknown> | null;
  try {
    record = (await response.json()) as Record<string, unknown>;
  } catch {
    // A non-JSON body falls through to the content-type check below.
    record = null;
  }
  if (record && typeof record.additionalClaims === "object" && record.additionalClaims !== null) {
    return { kind: "envelope", record, status: response.status() };
  }
  if (contentType.includes("text/html")) {
    // The token lane's Vite dev-server SPA fallback — not a broken proxy.
    return { kind: "tokenLane", status: response.status() };
  }
  throw new Error(
    `/oauth2/userinfo returned HTTP ${response.status()} without the verified additionalClaims envelope (content-type ${contentType || "unknown"}) — the proxy identity endpoint is misconfigured; refusing to guess the lane mode`,
  );
}

async function resolveLaneAuth(page: Page): Promise<LaneAuth> {
  if (laneAuth) return laneAuth;
  const probe = await probeUserinfo(page);
  if (probe.kind === "envelope") {
    laneAuth = { mode: "proxy" };
    return laneAuth;
  }
  // Token lane: fetch a Dex token with the same ROPC grant the webServer
  // uses (e2e/live/scripts/dex-token.mjs; env overrides follow
  // local-auth.setup's LIVE_E2E_DEX_* convention, including the client
  // credentials the web server itself forwards). Undefined overrides are
  // stripped so dex-token.mjs's DEX_DEFAULTS stay in force. Types come
  // from scripts/dex-token.d.mts (the .mjs carries none), so a signature
  // drift fails the typecheck instead of drifting silently.
  const overrides: Record<string, string> = {};
  if (process.env.LIVE_E2E_DEX_URL) overrides.dexUrl = process.env.LIVE_E2E_DEX_URL;
  if (process.env.LIVE_E2E_DEX_CLIENT_ID) overrides.clientId = process.env.LIVE_E2E_DEX_CLIENT_ID;
  if (process.env.LIVE_E2E_DEX_CLIENT_SECRET) overrides.clientSecret = process.env.LIVE_E2E_DEX_CLIENT_SECRET;
  if (process.env.LIVE_E2E_DEX_USERNAME) overrides.username = process.env.LIVE_E2E_DEX_USERNAME;
  if (process.env.LIVE_E2E_DEX_PASSWORD) overrides.password = process.env.LIVE_E2E_DEX_PASSWORD;
  const token = await fetchDexToken(overrides);
  laneAuth = { mode: "token", token };
  return laneAuth;
}

/**
 * An authenticated same-origin request for BOTH lane shapes: plain on the
 * proxy lane (session cookie), bearer-attached on the token lane. A 401
 * on the token lane refreshes the Dex token ONCE (OCR finding 3: the
 * cached token never refreshed, so a mid-suite expiry silently 401'd
 * every teardown/audit request).
 */
async function authedRequest(page: Page, method: "GET" | "POST", path: string): Promise<Awaited<ReturnType<Page["request"]["get"]>>> {
  const auth = await resolveLaneAuth(page);
  const headers = auth.mode === "token" ? { Authorization: `Bearer ${auth.token}` } : undefined;
  const response = await page.request.fetch(path, { method, headers });
  if (response.status() === 401 && auth.mode === "token") {
    laneAuth = undefined; // token expired — refetch once and retry
    const retry = await resolveLaneAuth(page);
    if (retry.mode === "token") {
      const retryResponse = await page.request.fetch(path, { method, headers: { Authorization: `Bearer ${retry.token}` } });
      // OCR round 6: a SECOND 401 after a fresh token is a lane failure,
      // not a silently-returned error response — fail loudly with the
      // path so the caller's own context (teardown/audit) names it.
      if (retryResponse.status() === 401) {
        throw new Error(`authenticated request to ${path} stayed 401 after a fresh Dex token — the lane's AF/authorization is rejecting the harness identity`);
      }
      return retryResponse;
    }
  }
  return response;
}

/**
 * A name-keyed RR phase read for teardown waits (CodeRabbit driver:288):
 * polls THE named RR — never the newest-in-namespace proxy — and returns
 * null when the RR does not exist yet. OCR findings 1 + 9: the namespace
 * follows helpers' PLATFORM_NS (kept in sync by comment), and the
 * not-found case is DISTINGUISHED from a broken read — a missing RR
 * returns null, while a misconfigured kube tool/kubeconfig throws loudly
 * with context instead of surfacing as a misleading "RR missing" timeout.
 */
// Same value as helpers.ts's PLATFORM_NS — imported from helpers so the
// namespace can never drift (OCR round 3).

function readRrPhaseByName(rrName: string): string | null {
  // OCR round 13: reuses helpers' execKube (tool + kubeconfig + timeout
  // in one place) instead of re-implementing its config as literals.
  try {
    const raw = execKube([
      "get", "remediationrequests", rrName, "-n", PLATFORM_NS, "-o", "jsonpath={.status.overallPhase}",
    ]);
    return raw.trim() || null;
  } catch (err) {
    const failure = err as { message?: string; stderr?: string };
    const text = `${failure.message ?? ""} ${failure.stderr ?? ""}`;
    if (/not found/i.test(text)) return null; // the RR does not exist yet
    throw new Error(
      `kube read for RemediationRequest ${rrName} failed (check LIVE_E2E_KUBE_TOOL/kubeconfig/RBAC): ${text.slice(0, 300)}`,
      { cause: err },
    );
  }
}

// ── Pane entry points (J-2 / J-3) ───────────────────────────────────────────

/** The new-investigation affordance on the Investigations panel (rule 1). */
const newInvestigationButton = (page: Page) => page.getByRole("button", { name: /new investigation/i }).first();

/** The composer, in either mount (popover window or mobile bottom sheet). */
const composer = (page: Page) =>
  page.locator(".kn-chat-popover textarea, .kn-chat-popover-sheet-handle").first();

/**
 * Pane A — the chat-entry leg (J-2), FIRST entry: the one real navigation
 * that opens the frame. Opens a fresh case-less conversation from the
 * Investigations panel's new-investigation affordance. The session claims
 * the floating chat popover (ADR-014 Rev 1 rule 2); the composer is the
 * visible surface in both desktop popover and mobile bottom-sheet form.
 *
 * No /chat and no #310 dependency: this leg runs on any main-HEAD lane.
 * MUST be called at most once per test — a second call re-navigates and
 * destroys the registry (see the file's navigation discipline).
 */
export async function openChatEntryPane(page: Page): Promise<void> {
  await page.goto("/investigations");
  await newInvestigationButton(page).click();
  await composer(page).waitFor({ state: "visible" });
  // #358 (kept): wait for mount animations (axe phantom-contrast) and
  // reset focus — same rationale as helpers' openInvestigationPane.
  await page.evaluate(() => Promise.all(document.getAnimations().map((animation) => animation.finished.catch(() => {}))));
  await page.evaluate(() => { (document.activeElement as HTMLElement | null)?.blur(); });
}

/**
 * Opens the NEXT chat-entry pane WITHOUT navigating: the panel's
 * new-investigation affordance is still mounted under the popover, and
 * clicking it opens a new case-less pane which claims the presenter
 * (newest-presents, PR #391); the previous pane stays live in the
 * registry (rule 7/10). Use this for every pane after the first.
 *
 * `mustNotContain` (CodeRabbit round 11): the commit is ASYNC —
 * openSession awaits key derivation before the new pane is presented
 * (InvestigationChatHost.tsx) — so a bare composer-visibility wait
 * resolves on the PREVIOUS pane's still-mounted composer and a
 * subsequent send can land in the wrong conversation. Callers pass the
 * previous pane's identifying text (e.g. its investigate message); the
 * helper returns only once the presented surface no longer contains it.
 */
export async function openAdditionalChatEntryPane(page: Page, mustNotContain?: string): Promise<void> {
  const presented = page.locator(".kn-chat-popover, .kn-chat-panel-seat").first();
  if (mustNotContain !== undefined) {
    // CodeRabbit round 12: the identifying text must be PRESENT before the
    // click — a wrong argument (another pane's message) fails HERE,
    // loudly, instead of making the absence check pass vacuously.
    await expect
      .poll(async () => {
        const text = await presented.textContent({ timeout: 5_000 }).catch(() => null);
        return text !== null && text.includes(mustNotContain.slice(0, 60));
      }, { timeout: 30_000 })
      .toBe(true);
  }
  await newInvestigationButton(page).click();
  await composer(page).waitFor({ state: "visible" });
  if (mustNotContain !== undefined) {
    // A read error (null) keeps polling — never treated as success.
    await expect
      .poll(async () => {
        const text = await presented.textContent({ timeout: 5_000 }).catch(() => null);
        return text !== null && !text.includes(mustNotContain.slice(0, 60));
      }, { timeout: 60_000 })
      .toBe(true);
  }
}

/**
 * Registry-membership probe (CodeRabbit #400 round 15): the host renders one
 * sr-only `[data-session-placeholder]` div per registry pane — including
 * displaced panes, whose owners render null — with `data-session-rr` carrying
 * the handle-reported case id (the RR name) once the owner reports it. These
 * are the only DOM observables of registry membership; the nav live count is
 * liveness-filtered and the popover holds a single occupant.
 */

/** Polls until exactly one registry pane carries the given RR name — the
 * positive control; fails loudly if the handle's rrId never matches the
 * backend-read RR name (the client stream must have delivered rr_update). */
export async function expectRegistryPane(page: Page, rrName: string): Promise<void> {
  await expect(page.locator(`[data-session-rr="${rrName}"]`)).toHaveCount(1, { timeout: 30_000 });
}

/** Polls until NO registry pane carries the given RR name — removal proof,
 * committed atomically with the registry close. Absence in a bounded window:
 * the dispositioned absence-proof class. */
export async function expectRegistryPaneAbsent(page: Page, rrName: string): Promise<void> {
  await expect(page.locator(`[data-session-rr="${rrName}"]`)).toHaveCount(0, { timeout: 30_000 });
}

/** Polls until the registry holds exactly `count` panes. */
export async function expectRegistryPaneCount(page: Page, count: number): Promise<void> {
  await expect(page.locator("[data-session-placeholder]")).toHaveCount(count, { timeout: 30_000 });
}

/**
 * Presents a live session at its panel seat through the case list's
 * per-case chat action — the RECORDED intent path (#392 strand 1:
 * `kn-inv-chat-action` → `requestWorkspaceOpen(caseId)`; the #310
 * runbook's proven flow). SPA-navigation to the list keeps every mounted
 * pane alive; the presented pane's session attaches at the center-column
 * seat (`.kn-chat-panel-seat`), and any popover occupant is displaced
 * still-live (rule 7). `rrId` is the case id from a backend read.
 */
export async function presentCaseAtSeatViaList(page: Page, rrId: string): Promise<void> {
  await spaGoto(page, "/investigations");
  // The list renders one page at a time ("Load more cases" appends rows —
  // investigations-page.tsx); walk the continuation until the target row
  // appears or no more remain, SPA-only throughout (CodeRabbit round 1).
  // Round 5: the button's label flips to "Loading more…" AND becomes
  // disabled while a continuation is in flight, then disappears at
  // exhaustion — the locator matches BOTH labels and the settle waits on
  // the ENABLED state (or disappearance), so an in-flight continuation
  // can never read as "absent".
  const row = page.locator("tr", { hasText: rrId });
  const loadMore = page.getByRole("button", { name: /Load more cases|Loading more/ });
  const settled = () =>
    expect
      .poll(async () => {
        const visible = await loadMore.isVisible();
        if (!visible) return true; // exhausted
        return !(await loadMore.isDisabled().catch(() => true)); // ready when enabled
      }, { timeout: 60_000 })
      .toBe(true);
  await page.locator("tr").first().waitFor({ state: "visible", timeout: 60_000 }).catch(() => {});
  // The list's data is fetched ON MOUNT and same-route SPA re-navigation
  // does NOT remount the component — a page mounted before the target RR
  // was created never refetches (the Load more walk only refetches via
  // continuation, absent at exhaustion). The retry therefore navigates
  // AWAY and back: a different route unmounts the list, and the return
  // mounts a fresh page whose first read observes the now-existing RR.
  // Receipt: the solo-M-4 timeline — the page's last read at 20:54:52,
  // the target RR created 20:54:56, kubectl-confirmed live throughout,
  // the row invisible across a 180s same-route loop of no-ops.
  const rowDeadline = Date.now() + 180_000;
  while ((await row.count()) === 0 && Date.now() < rowDeadline) {
    for (let attempt = 0; attempt < 50; attempt++) {
      if ((await row.count()) > 0) break;
      if (!(await loadMore.isVisible())) break; // exhausted — a locator error (strict-mode/detach) propagates loudly
      await settled(); // never click a disabled/in-flight button
      await loadMore.click().catch(() => {}); // a transient mid-swap detach is retried by the next loop iteration
      await settled(); // the continuation finished (or the list exhausted)
    }
    if ((await row.count()) > 0) break;
    await page.waitForTimeout(5_000);
    await spaGoto(page, "/overview");
    await spaGoto(page, "/investigations");
    await page.locator("tr").first().waitFor({ state: "visible", timeout: 60_000 }).catch(() => {});
  }
  await expect(row, `the case list must carry a row for ${rrId}`).toHaveCount(1, { timeout: 30_000 });
  await row.locator("button.kn-inv-chat-action").click();
  await page.locator(".kn-chat-panel-seat textarea").waitFor({ state: "visible" });
}

/**
 * Presents a TERMINAL case's saved conversation as read-only history at
 * its route — the #310 runbook step-7 pattern (direct SPA route open; the
 * list's chat action fails closed on terminal rows). Awaits the
 * `[data-terminal-history]` view, NOT the seat composer: a terminal case
 * with no live session renders the history branch and mounts NO seat
 * (investigations-page.tsx; pinned by investigations-page.test.tsx).
 */
export async function openCaseRouteHistory(page: Page, rrId: string): Promise<void> {
  await spaGoto(page, `/investigations/workspace/${encodeURIComponent(rrId)}`);
  await page.locator("[data-terminal-history]").waitFor({ state: "visible", timeout: 120_000 });
}

/**
 * Pane B — the workspace leg (J-3): a server-verified case relationship.
 * The seeded case for fixture B is resolved from the server-authoritative
 * case list (matched by fixture identity, never by list order) and its
 * session opens at the panel seat through the list's recorded chat-action
 * path (`presentCaseAtSeatViaList`). The route carries the auto-opened
 * session with the seeded "Investigate case" draft — the caller replaces
 * the draft with the deliberate investigate message.
 *
 * Requires the #310 deployed flip (qualified workspace conversation host)
 * and a lane whose alert ingestion has created the fixture's case (the
 * runbook's §5 seeding precondition).
 */
export async function openWorkspaceCasePanel(page: Page, rrId: string): Promise<void> {
  await presentCaseAtSeatViaList(page, rrId);
}

// ── Presenter alternation (J-4) ─────────────────────────────────────────────

/**
 * Rule-10 live-count projection: "Investigations · N live" in the nav.
 * The only registry-liveness UI signal the plan permits asserting — it is
 * ratified Rev 1 surface structure, not an owner-phase projection. At
 * zero the suffix is not rendered at all (foundation.tsx), so the count-0
 * shape asserts the element's ABSENCE.
 */
export async function expectNavLiveCount(page: Page, count: number): Promise<void> {
  // OCR round 4: explicit budgets — the driver documents slow projection
  // transitions (an owner observing its abandonment-canceled terminal
  // phase), so Playwright's default 5s would race them.
  if (count === 0) {
    await expect(page.locator(".kn-nav-live-count")).toHaveCount(0, { timeout: 30_000 });
    return;
  }
  // CodeRabbit round 10: the STRING form — Playwright 1.66.1 does NOT
  // normalize whitespace for RegExp expectations (only string matching
  // normalizes), so the anchored regex rejected the raw \u00a0-leading
  // text on every positive count. The string form normalizes AND is an
  // exact full-text match, keeping "1 live" distinct from "11 live".
  await expect(page.locator(".kn-nav-live-count")).toHaveText(`· ${count} live`, {
    timeout: 30_000,
  });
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
 * Pane close — the REAL discard (ADR-014 Rev 1 rule 5): the
 * word-labelled close button in the workspace conversation area
 * (`kn-inv-close-session`, investigations-page.tsx), reachable ONLY while
 * the session is presented at its panel seat — present the pane first
 * (`presentCaseAtSeatViaList`). Fires the abandonment for a live RR
 * through the same idempotent gate as the pagehide path; is neither Stop
 * nor Cancel.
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
  let last: T | undefined;
  let lastError: unknown;
  for (;;) {
    // OCR finding 8: the sync kube read can throw on a transient CLI/API
    // hiccup — absorb it and keep polling until the deadline (the retry
    // loop exists for exactly this), surfacing the last error in the
    // timeout message instead of aborting the whole backend wait.
    try {
      last = read();
      lastError = undefined;
    } catch (err) {
      lastError = err;
    }
    if (lastError === undefined && accept(last as T)) return last as T;
    if (Date.now() >= deadline) {
      throw new Error(
        `backend wait for ${what} timed out after ${timeoutMs}ms (last: ${JSON.stringify(last)}, lastError: ${String(lastError)})`,
      );
    }
    await new Promise((resolve) => setTimeout(resolve, 2_000));
  }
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
 * changes that, and its qualification belongs to TP-2884, not here.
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
/**
 * DRIVER wait, not an assertion (the matrix plan's §5.1 governs assertions;
 * this gates a cell's own next action). Receipt: runs 53012062804 and lane
 * kubernaut-339r1 — a live BACKEND RR (waitForRRPhase) is not armed-ness:
 * the pane learns the rr_id from the a2a confirmation reply moments LATER,
 * and an interruption before that observation leaves the abandonment gate
 * unarmed (M-1's keepalive count 0) while the interruption itself releases
 * the interactive session → decision_expired → AnalysisFailed → RR Failed
 * ~2s after creation → BR-ORCH-042 ConsecutiveFailures poisons every later
 * cell on the fixture. The phase label renders only once the pane's
 * /a2a/status subscription delivered a phase, which requires the OBSERVED
 * rr_id — the pane-arming wire fact, stable across the status-authority
 * amendment (a driver wait, never an assertion target).
 */
export async function awaitPaneTracksRr(page: Page, timeoutMs = 120_000): Promise<void> {
  await expect(page.locator(".kn-phase-label").first()).toBeVisible({ timeout: timeoutMs });
}

export async function expectInvestigationSessionExists(rrName: string): Promise<void> {
  await poll(
    `InvestigationSession for ${rrName}`,
    () => hasInvestigationSessionForRR(rrName),
    (exists) => exists,
    60_000,
  );
}

/**
 * The inverse marker (J-2's "no interactive session yet"): asserts the RR
 * has NO InvestigationSession CR referencing it — the seeded alert case
 * exists before any pane drives it, and the interactive path is what pane
 * B's J-3 investigation opens on it (see the seeded-case reconciliation
 * note on findCaseByTarget).
 */
export async function hasNoInvestigationSession(rrName: string): Promise<void> {
  await poll(
    `no InvestigationSession for ${rrName}`,
    () => hasInvestigationSessionForRR(rrName),
    (exists) => !exists,
    30_000,
  );
}

/**
 * Teardown discipline (J-7's no-orphans contract; review round 2, finding
 * 4): cancels `rrName`'s RR through the authenticated session's own #2370
 * route and WAITS for ITS terminal phase. Every cell's finally must leave
 * its RRs terminal — a lagging ACTIVE RR trips the next cell's KA
 * per-target session_active dedup (early_rca instead of a fresh
 * investigation) and makes the next cell's assertions read the WRONG RR.
 *
 * CodeRabbit round (driver:288): an RR whose status has not populated
 * (`overallPhase` empty) is NOT terminal — the wait requires a real
 * terminal phase on the NAMED RR (never the newest-in-namespace proxy,
 * never an empty phase as success), and a missing RR is an error rather
 * than terminal evidence.
 */
export async function cancelAndAwaitTerminal(page: Page, namespace: string, timeoutMs = 120_000): Promise<void> {
  // OCR round 6: the INITIAL sync read sits inside the same error
  // tolerance as the poll — a transient kube hiccup at this instant is
  // absorbed (treated as not-visible-yet) and the appearance poll below
  // re-reads; only a namespace with no RR ever created returns as
  // nothing-to-clean.
  let rr: ReturnType<typeof getRemediationRequestForTarget>;
  try {
    rr = getRemediationRequestForTarget(namespace);
  } catch {
    rr = null; // transient read failure — re-read inside the poll below
  }
  if (!rr) {
    // OCR round 3 teardown race: a missing RR may mean the cell's send is
    // still propagating (the RR appears moments later) — silently
    // returning would orphan a live RR for the next cell's dedup. Poll
    // briefly for it to appear; CodeRabbit round 10: a PERSISTENT read
    // failure must PROPAGATE (the old catch returned "nothing to clean"
    // even when every read threw — the finally would complete with the
    // RR still active). Only SUCCESSFUL reads establishing that no RR
    // exists return as nothing-to-clean.
    const deadline = Date.now() + 20_000;
    let lastReadError: unknown;
    for (;;) {
      try {
        rr = getRemediationRequestForTarget(namespace);
        lastReadError = undefined;
        if (rr) break;
      } catch (err) {
        lastReadError = err;
      }
      if (Date.now() >= deadline) {
        if (lastReadError !== undefined) {
          throw new Error(
            `teardown read for target namespace ${namespace} kept failing for 20s (check LIVE_E2E_KUBE_TOOL/kubeconfig): ${String(lastReadError).slice(0, 300)}`,
          );
        }
        return; // successful reads established no RR exists — nothing to clean
      }
      await new Promise((resolve) => setTimeout(resolve, 2_000));
    }
  }
  if (!rr) return; // narrows the loop's union type; unreachable by construction
  if (isTerminalRRPhase(rr.phase)) return;
  // OCR round 2: a failed cancel POST must not vanish — the failure is
  // threaded into the poll's timeout message so an auth/lane problem
  // surfaces with its cause instead of a bare phase-wait timeout.
  let postFailure: unknown;
  const response = await authedRequest(page, "POST", `/api/v1/console/investigations/${encodeURIComponent(rr.name)}/cancel`).catch((err) => {
    postFailure = err;
    return null;
  });
  if (response && response.status() >= 400) postFailure = `HTTP ${response.status()}`;
  await poll(
    `terminal phase for RR ${rr.name} (${namespace}) after teardown cancel${postFailure ? ` (cancel POST failed: ${String(postFailure)})` : ""}`,
    () => readRrPhaseByName(rr!.name),
    (phase) => phase !== null && isTerminalRRPhase(phase),
    timeoutMs,
  );
}

/**
 * Multi-namespace teardown (CodeRabbit round 2): EVERY namespace the cell
 * can create must get its cleanup attempt even when an earlier one throws
 * — an RR-A teardown failure must not leave RR-B active for later cells.
 * All cleanups run (allSettled), then any failures propagate together.
 */
export async function teardownAll(page: Page, namespaces: string[]): Promise<void> {
  const results = await Promise.allSettled(namespaces.map((ns) => cancelAndAwaitTerminal(page, ns)));
  const failures = results
    .map((result, i) => (result.status === "rejected" ? `${namespaces[i]}: ${String(result.reason)}` : null))
    .filter((message): message is string => message !== null);
  if (failures.length > 0) {
    throw new Error(`teardown failures: ${failures.join("; ")}`);
  }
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
  const response = await authedRequest(page, "GET", `/api/v1/console/audit/lifecycle?${query.toString()}`);
  // OCR round 2: a non-JSON body (e.g. an HTML gateway error page) must
  // not surface as a confusing JSON-parse error — the raw text is
  // returned as { raw } alongside the status so callers see the truth.
  const text = await response.text().catch(() => "");
  try {
    const parsed = JSON.parse(text) as unknown;
    // OCR round 3: the parsed value must be a plain object — an array or
    // a primitive body would masquerade as the lifecycle read.
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return { status: response.status(), body: parsed as Record<string, unknown> };
    }
    return { status: response.status(), body: { raw: text.slice(0, 500) } };
  } catch {
    return { status: response.status(), body: { raw: text.slice(0, 500) } };
  }
}

// ── Identity-anchor discipline (#309/#325) ─────────────────────────────────

/**
 * Page-scoped identity authority (J-1): on the PROXY lane the same-origin
 * `/oauth2/userinfo` carries the verified claims exactly as the app's
 * ProxyAuthProvider reads them (#309/#325 discipline — a backend
 * observation of the proxy's session claims, never a UI rendering):
 * `additionalClaims.{iss,sub,sid}` for the principal and
 * `preferredUsername|user|name` for the display name. On the TOKEN lane
 * no proxy exists (LiveE2EAuthProvider); the principal is the Dex token
 * subject, and the caller asserts the verified app surface (the Overview
 * level-1 heading — local-auth.setup's #373-cutover verified-only
 * signal).
 */
export async function fetchSessionIdentity(page: Page): Promise<{
  mode: "proxy" | "token";
  status: number;
  subject?: string;
  displayName?: string;
  sid?: string;
  claims: Record<string, unknown> | null;
}> {
  // The ONE lane classifier decides (OCR finding 6): an HTML 200 is the
  // token lane's Vite SPA fallback (mode "token"), a misconfigured proxy
  // throws loudly, and only the verified envelope selects the proxy mode.
  const probe = await probeUserinfo(page);
  if (probe.kind === "tokenLane") {
    return { mode: "token", status: probe.status, claims: null };
  }
  const record = probe.record;
  const claims = record.additionalClaims as Record<string, unknown>;
  if (typeof claims.sub !== "string" || typeof claims.sid !== "string") {
    throw new Error(
      `/oauth2/userinfo returned HTTP ${probe.status} without the verified additionalClaims.{sub,sid} envelope ProxyAuthProvider requires; refusing to guess the lane mode`,
    );
  }
  const name = pickFirstString(record.preferredUsername, record.user, record.name);
  return {
    mode: "proxy",
    status: probe.status,
    // The SUBJECT is the verified sub claim; the display name is
    // annotation-only (CodeRabbit round 2: the subject assertion must
    // not pass on a display name without a subject claim).
    subject: claims.sub,
    displayName: name,
    sid: claims.sid,
    claims: record,
  };
}

// ── Case-list reads + SPA navigation (J-3..J-7, M-matrix) ───────────────────

/**
 * In-app SPA navigation: the console router (packages/ui-core/src/console/
 * use-console-route.ts) listens to popstate, so pushState + a popstate
 * dispatch is the app's own navigation — no page reload, so mounted
 * conversations stay mounted. Shape carried verbatim from the #310 deployed
 * runbook's focused-check template (docs/tests/310/DEPLOYED_RUNBOOK.md).
 */
export async function spaGoto(page: Page, path: string): Promise<void> {
  await page.evaluate((p) => {
    window.history.pushState(null, "", p);
    window.dispatchEvent(new PopStateEvent("popstate"));
  }, path);
}

/** The case-list row shape the console REST read returns (#310 runbook). */
export interface CaseSummary {
  id: string;
  target?: string;
  alert?: { signal_name?: string };
  phase?: string;
}

/**
 * Reads the whole remediation-case list through the page's authenticated
 * session (same-origin `/api/v1/console/remediation-cases`), following the
 * server's forward cursor to exhaustion (`paging.next_cursor`) — the seeded
 * lane provisions all fixtures from fixtures.list and prior passes add RRs,
 * so the default page size is never assumed. BACKEND observation: the
 * server-authoritative case list, with the UI never involved.
 */
export async function fetchAllCases(page: Page): Promise<CaseSummary[]> {
  const all: CaseSummary[] = [];
  const seenCursors = new Set<string>();
  let cursor: string | undefined;
  do {
    const resp = await authedRequest(
      page,
      "GET",
      cursor === undefined
        ? "/api/v1/console/remediation-cases"
        : `/api/v1/console/remediation-cases?cursor=${encodeURIComponent(cursor)}`,
    );
    if (!resp.ok()) throw new Error(`case-list read failed: ${resp.status()}`);
    const body = (await resp.json()) as { cases: CaseSummary[]; paging: { next_cursor?: string } };
    all.push(...body.cases);
    cursor = body.paging.next_cursor ?? undefined;
    if (cursor !== undefined) {
      // No-progress guard (the server contract says a continuation always
      // advances at least one row; a repeated cursor would loop to timeout).
      if (seenCursors.has(cursor)) throw new Error(`case-list cursor made no progress: ${cursor}`);
      seenCursors.add(cursor);
    }
  } while (cursor !== undefined);
  return all;
}

/**
 * Resolves a seeded case by its fixture identity (target substring or alert
 * signal_name) from the server-authoritative case list — never by list
 * order. The #310 runbook's matching discipline: `needle` is the fixture
 * namespace (suffixed), which appears in the case's target reference.
 * NOTE: cases ARE RRs (the list is the rr_id-keyed remediation-case read),
 * so a lane whose alert ingestion fired has a case for the fixture BEFORE
 * any pane drives it — the journey's J-2 therefore asserts the absence of
 * an interactive session on this case, never the absence of the case.
 */
export async function findCaseByTarget(page: Page, needle: string): Promise<CaseSummary> {
  const all = await fetchAllCases(page);
  const hit = all.find((c) => c.target?.includes(needle) || c.alert?.signal_name === needle);
  if (!hit) throw new Error(`no case matches fixture identity ${needle} (case list has ${all.length} rows)`);
  return hit;
}


/** Precise /mcp endpoint match (OCR round 6): a substring includes()
 * would also match /mcp-status, /api/v1/console/mcp-anything, etc. */
function isMcpEndpoint(url: string): boolean {
  try {
    const pathname = new URL(url).pathname;
    return pathname === "/mcp" || pathname.endsWith("/mcp");
  } catch {
    return false;
  }
}

// ── Wire observation (M-4/P-cells: selective, never global kill-switches) ───

/**
 * Counts deliberate `/a2a/invoke` sends (the G5 no-replay discipline from
 * the #310 runbook): install the listener, drive sends, and assert the
 * counter moved by exactly the deliberate count — opens/navigations and
 * seedDrafts never send.
 */
/** Precise /a2a/invoke endpoint match (OCR round 13): raw endsWith on the
 * full URL races query strings and trailing slashes; pathname equality
 * matches the /mcp predicate's discipline. */
function isA2AInvokeEndpoint(url: string): boolean {
  try {
    return new URL(url).pathname === "/a2a/invoke" || new URL(url).pathname.endsWith("/a2a/invoke");
  } catch {
    return false;
  }
}

export function countInvestigationInvokes(page: Page): { count: () => number; bodies: () => string[] } {
  let invokes = 0;
  const postBodies: string[] = [];
  page.on("request", (req) => {
    if (isA2AInvokeEndpoint(req.url())) {
      invokes += 1;
      postBodies.push(req.postData() ?? "");
    }
  });
  return {
    count: () => invokes,
    // OCR round 16: request bodies so a G5-style no-cross-bleed check can be
    // scoped to a SPECIFIC pane's target — a global invoke delta cannot
    // attribute a send to a pane.
    bodies: () => [...postBodies],
  };
}

/**
 * Captures every `/mcp` POST: its Mcp-Session-Id, a monotonic sequence
 * number, and the JSON-RPC method name when the postData parses. Fault
 * and survival assertions consume the SCOPED records (posts()/countFor)
 * rather than a page-wide "most recent id" — sibling panes' keepalive
 * traffic interleaves with the read, so an unscoped `last()` equality
 * check false-fails (CodeRabbit round 7 / synthesis B).
 */
export interface McpPostObservation {
  id: string;
  at: number;
  /** The JSON-RPC method (always "tools/call" for tool dispatches). */
  method: string | null;
  /** The MCP tool name for tools/call requests (params.name — e.g.
   * "kubernaut_select_workflow"); CodeRabbit round 10: the JSON-RPC
   * method alone never identifies the tool. */
  toolName: string | null;
}

export function captureMcpSessionIds(page: Page): {
  lastFor: (toolOrMethod: string) => string | undefined;
  posts: () => McpPostObservation[];
  countFor: (sessionId: string, tool?: string) => number;
  countTool: (tool: string) => number;
} {
  const observations: McpPostObservation[] = [];
  page.on("request", (req) => {
    if (!isMcpEndpoint(req.url()) || req.method() !== "POST") return;
    const header = req.headers()["mcp-session-id"];
    if (!header) return;
    let method: string | null;
    let toolName: string | null;
    try {
      const body = req.postData();
      const parsed = body ? (JSON.parse(body) as { method?: unknown; params?: { name?: unknown } }) : null;
      method = parsed && typeof parsed.method === "string" ? parsed.method : null;
      const name = parsed?.params?.name;
      toolName = typeof name === "string" ? name : null;
    } catch {
      // A non-JSON body (or a parse failure) records no method or tool.
      method = null;
      toolName = null;
    }
    observations.push({ id: header, at: observations.length, method, toolName });
  });
  return {
    // CodeRabbit round 10: lookups are TOOL-scoped (params.name), falling
    // back to the JSON-RPC method — and remain the race-free read (a bare
    // last-after-click raced whatever POST landed last).
    lastFor: (toolOrMethod: string) => {
      for (let i = observations.length - 1; i >= 0; i--) {
        if (observations[i].toolName === toolOrMethod || observations[i].method === toolOrMethod) {
          return observations[i].id;
        }
      }
      return undefined;
    },
    posts: () => [...observations],
    // CodeRabbit round 10: an optional tool filter — counting EVERY POST
    // on a session lets a non-approve dispatch (an approval-card re-read,
    // a status-path get_approval_request) inflate the bracket and pass a
    // survival assertion vacuously.
    countFor: (sessionId, tool) =>
      observations.filter((o) => o.id === sessionId && (!tool || o.toolName === tool)).length,
    // CodeRabbit round 11: countTool counts TOOL dispatches across ALL
    // sessions — the baseline for awaiting a specific dispatch.
    countTool: (tool: string) => observations.filter((o) => o.toolName === tool).length,
  };
}

/**
 * Awaits the NEXT dispatch of `tool` (CodeRabbit round 11):
 * clickExecuteWorkflow returns after the CLICK, not after the MCP
 * dispatch — the client can still be initializing, so an immediate
 * lastFor read returns undefined (or the previous pane's id). Callers
 * record the baseline (countTool) before the click; this polls until a
 * NEW dispatch lands, then returns its session id.
 */
export async function awaitToolDispatch(
  capture: ReturnType<typeof captureMcpSessionIds>,
  tool: string,
  baselineCount: number,
  timeoutMs = 120_000,
): Promise<string | undefined> {
  await expect
    .poll(() => capture.countTool(tool), { timeout: timeoutMs })
    .toBeGreaterThan(baselineCount);
  return capture.lastFor(tool);
}

/**
 * Parses a COMPLETED SSE wire body into its JSON frames, mirroring the
 * client's readSSEStream EXACTLY (sse-reader.ts:88-102, CodeRabbit round
 * 8 correction): frames split on LF-only "\n\n" (no CRLF tolerance), and
 * EACH `data:` line is parsed SEPARATELY (never joined) with
 * slice(5).trimStart(); non-JSON lines are skipped. A frame this parser
 * accepts is therefore exactly a frame the client consumed.
 */
export function parseSseFrames(body: string): Array<Record<string, unknown>> {
  const frames: Array<Record<string, unknown>> = [];
  let rest = body;
  let idx: number;
  while ((idx = rest.indexOf("\n\n")) !== -1) {
    const frame = rest.slice(0, idx);
    rest = rest.slice(idx + 2);
    for (const line of frame.split("\n")) {
      if (!line.startsWith("data:")) continue;
      const json = line.slice(5).trimStart();
      if (!json) continue;
      try {
        const parsed = JSON.parse(json) as unknown;
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          frames.push(parsed as Record<string, unknown>);
        }
      } catch {
        // Non-JSON data lines are skipped — same as the client.
      }
    }
  }
  return frames;
}

/**
 * The A2A client's own JSON-RPC classification (a2a-client.ts
 * isJsonRpcResponse), order-robust: presence-based, never key-order or
 * raw-text matching.
 */
export function isJsonRpcResultFrame(frame: Record<string, unknown>): boolean {
  return frame.jsonrpc === "2.0" && "result" in frame;
}

export function isJsonRpcErrorFrame(frame: Record<string, unknown>): boolean {
  return frame.jsonrpc === "2.0" && "error" in frame;
}

/**
 * Counts keepalive/abandonment cancellation POSTs per rrId — the
 * `POST /api/v1/console/investigations/<rrId>/cancel` route (#2370 wiring,
 * the #340 abandonment path). M-4's one-pagehide-one-POST-per-active-RR and
 * the pane-close discard path both land here. CLIENT IDEMPOTENCE
 * (abandonment-cancel.ts): the sender is once-per-rr_id-per-page-lifetime —
 * the pane-close path deliberately reuses the pagehide path's gate, so a
 * close after a pagehide dispatches ZERO additional POSTs; the observable
 * close evidence is the registry removal (live count), not a second POST.
 */
export function countKeepaliveCancels(page: Page): { per: (rrId: string) => number } {
  const urls: string[] = [];
  page.on("request", (req) => {
    const match = req.url().match(/\/api\/v1\/console\/investigations\/([^/]+)\/cancel/);
    if (match && req.method() === "POST") urls.push(decodeURIComponent(match[1]));
  });
  return { per: (rrId) => urls.filter((u) => u === rrId).length };
}

/**
 * Counts session-scoped `DELETE /mcp` requests (McpClient.dispose's
 * best-effort teardown — mcp-client.ts) per Mcp-Session-Id: P-3's
 * close-time disposal evidence. A disposal that never fired (the client
 * held no session id) simply records nothing — the cell asserts against
 * the pane's CAPTURED id so a silent no-op fails loudly.
 */
export function countMcpDeletes(page: Page): { per: (sessionId: string) => number } {
  const deleted: string[] = [];
  page.on("request", (req) => {
    if (isMcpEndpoint(req.url()) && req.method() === "DELETE") {
      const header = req.headers()["mcp-session-id"];
      if (header) deleted.push(header);
    }
  });
  return { per: (sessionId) => deleted.filter((id) => id === sessionId).length };
}

/**
 * Dispatches the `pagehide` event in-page — the abandonment walk's trigger
 * (ADR-014 §3; ChatContainer listens on window). Same shape as the #310
 * runbook's focused check and the ChatContainer abandonment unit cells
 * (IT-CONSOLE-340-011..016).
 */
export async function dispatchPagehide(page: Page): Promise<void> {
  await page.evaluate(() => {
    window.dispatchEvent(new Event("pagehide"));
  });
}

/**
 * Captures the lane's CURRENT backend incarnation (`x-kubernaut-backend-
 * incarnation` response header on /mcp) so fault-injection cells can
 * preserve it: the standalone app enables `requireBackendIncarnation`
 * (App.tsx), and McpClient treats a 404 WITHOUT a valid incarnation
 * header as a BACKEND-lifecycle replacement (the whole chat fences),
 * not a pane-local session reset (mcp-client.ts observeResponse). The
 * session-invalidation injection must carry the lane's real value.
 */
export function captureBackendIncarnation(page: Page): { current: () => string | undefined } {
  let incarnation: string | undefined;
  page.on("response", (res) => {
    if (!isMcpEndpoint(res.url())) return;
    const header = res.headers()["x-kubernaut-backend-incarnation"];
    if (header) incarnation = header;
  });
  return { current: () => incarnation };
}

/**
 * Session-INVALIDATION injection (P-2's real subject): fulfills the NEXT
 * `/mcp` POST carrying `sessionId` with the server's unknown-session
 * rejection (HTTP 404 + the JSON-RPC error frame AF returns for a session
 * the bridge no longer knows), then removes the route. The response
 * carries the lane's CURRENT backend incarnation (`incarnation` from
 * captureBackendIncarnation) so McpClient's session-reset branch fires —
 * without the header the client fences the whole chat on a backend
 * lifecycle error instead (CodeRabbit round 3). The pane must
 * re-initialize (a FRESH Mcp-Session-Id) to recover. The faulted
 * request's JSON-RPC method is recorded (`faultedMethod`) so the cell can
 * annotate whether the injection consumed the approval dispatch or an
 * approval-card poll — either exercises the reset (one-shot).
 */
export async function invalidateNextMcpSession(
  page: Page,
  sessionId: string,
  incarnation: string | undefined,
): Promise<{ fired: () => number; faultedTool: () => string | null; dispose: () => Promise<void> }> {
  let faultHits = 0;
  let faultedTool: string | null = null;
  // OCR findings 11 + 10: the route is removed BY HANDLER (a bare glob
  // unroute would disarm every other "**/mcp*" route on the page), and a
  // dispose() exists so a fault that never fired cannot outlive the cell
  // as a zombie continue() hop shadowing later routes.
  const handler = async (route: import("@playwright/test").Route) => {
    const request = route.request();
    if (request.method() !== "POST") return route.continue();
    const header = request.headers()["mcp-session-id"];
    if (header !== sessionId) return route.continue();
    await page.unroute("**/mcp*", handler); // removes ONLY this route
    faultHits += 1;
    try {
      const body = request.postData();
      const parsed = body ? (JSON.parse(body) as { params?: { name?: unknown } }) : null;
      const name = parsed?.params?.name;
      faultedTool = typeof name === "string" ? name : null;
    } catch {
      faultedTool = null;
    }
    return route.fulfill({
      status: 404,
      contentType: "application/json",
      headers: incarnation ? { "x-kubernaut-backend-incarnation": incarnation } : {},
      body: JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32001, message: "session not found or already closed" } }),
    });
  };
  await page.route("**/mcp*", handler);
  // The caller asserts `fired()` so the cell cannot pass on a reset the
  // injection never caused (CodeRabbit round 6). `faultedTool` records
  // the MCP TOOL the fault consumed (CodeRabbit round 10: the JSON-RPC
  // method is always "tools/call" and never identifies it).
  // `dispose()` removes the route when the fault never fired.
  return {
    fired: () => faultHits,
    faultedTool: () => faultedTool,
    dispose: () => page.unroute("**/mcp*", handler),
  };
}
