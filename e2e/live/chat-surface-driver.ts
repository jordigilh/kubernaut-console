import { execFileSync } from "node:child_process";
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

async function resolveLaneAuth(page: Page): Promise<LaneAuth> {
  if (laneAuth) return laneAuth;
  const probe = await page.request.get("/oauth2/userinfo");
  // Proxy mode requires a VERIFIED envelope, not just a 200 (CodeRabbit
  // round 2): a dev-server HTML body for /oauth2/userinfo must not select
  // proxy mode, and a 200-with-garbage is a loud failure rather than a
  // silent cookie-auth assumption.
  if (probe.ok()) {
    try {
      const record = (await probe.json()) as Record<string, unknown>;
      if (record && typeof record.additionalClaims === "object" && record.additionalClaims !== null) {
        laneAuth = { mode: "proxy" };
        return laneAuth;
      }
    } catch {
      // fall through to the token lane probe below
    }
  }
  // Token lane: fetch a Dex token with the same ROPC grant the webServer
  // uses (e2e/live/scripts/dex-token.mjs; env overrides follow
  // local-auth.setup's LIVE_E2E_DEX_* convention, including the client
  // credentials the web server itself forwards). Undefined overrides are
  // stripped so dex-token.mjs's DEX_DEFAULTS stay in force. The .mjs
  // module carries no type declarations — a bare import with the cast on
  // the destructured function keeps the untyped boundary local.
  const dexTokenModule = (await import("./scripts/dex-token.mjs")) as unknown as {
    fetchDexToken: (overrides?: Record<string, string>) => Promise<string>;
  };
  const overrides: Record<string, string> = {};
  if (process.env.LIVE_E2E_DEX_URL) overrides.dexUrl = process.env.LIVE_E2E_DEX_URL;
  if (process.env.LIVE_E2E_DEX_CLIENT_ID) overrides.clientId = process.env.LIVE_E2E_DEX_CLIENT_ID;
  if (process.env.LIVE_E2E_DEX_CLIENT_SECRET) overrides.clientSecret = process.env.LIVE_E2E_DEX_CLIENT_SECRET;
  if (process.env.LIVE_E2E_DEX_USERNAME) overrides.username = process.env.LIVE_E2E_DEX_USERNAME;
  if (process.env.LIVE_E2E_DEX_PASSWORD) overrides.password = process.env.LIVE_E2E_DEX_PASSWORD;
  const token = await dexTokenModule.fetchDexToken(overrides);
  laneAuth = { mode: "token", token };
  return laneAuth;
}

/**
 * An authenticated same-origin request for BOTH lane shapes: plain on the
 * proxy lane (session cookie), bearer-attached on the token lane.
 */
async function authedRequest(page: Page, method: "GET" | "POST", path: string): Promise<Awaited<ReturnType<Page["request"]["get"]>>> {
  const auth = await resolveLaneAuth(page);
  const headers = auth.mode === "token" ? { Authorization: `Bearer ${auth.token}` } : undefined;
  return page.request.fetch(path, { method, headers });
}

/**
 * A name-keyed RR phase read for teardown waits (CodeRabbit driver:288):
 * polls THE named RR — never the newest-in-namespace proxy — and returns
 * null when the RR is missing so the caller can treat absence as an error
 * rather than terminal evidence. Mirrors helpers' execKube field paths.
 */
function readRrPhaseByName(rrName: string): string | null {
  const kubeconfig = process.env.LIVE_E2E_HUB_KUBECONFIG ?? process.env.HUB_KUBECONFIG;
  try {
    const raw = execFileSync(
      process.env.LIVE_E2E_KUBE_TOOL ?? "oc",
      ["--request-timeout", "30s", ...(kubeconfig ? ["--kubeconfig", kubeconfig] : []), "get", "remediationrequests", rrName, "-n", "kubernaut-system", "-o", "jsonpath={.status.overallPhase}"],
      { encoding: "utf-8", timeout: 45_000, killSignal: "SIGKILL" },
    );
    return raw.trim() || null;
  } catch {
    return null;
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
 */
export async function openAdditionalChatEntryPane(page: Page): Promise<void> {
  await newInvestigationButton(page).click();
  await composer(page).waitFor({ state: "visible" });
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
  await page.locator("tr").first().waitFor({ state: "visible", timeout: 60_000 });
  for (let attempt = 0; attempt < 50; attempt++) {
    if ((await row.count()) > 0) break;
    if (!(await loadMore.isVisible())) break; // exhausted — a locator error (strict-mode/detach) propagates loudly
    await settled(); // never click a disabled/in-flight button
    await loadMore.click().catch(() => {}); // a transient mid-swap detach is retried by the next loop iteration
    await settled(); // the continuation finished (or the list exhausted)
  }
  await expect(row, `the case list must carry a row for ${rrId}`).toHaveCount(1);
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
  if (count === 0) {
    await expect(page.locator(".kn-nav-live-count")).toHaveCount(0);
    return;
  }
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
  const rr = getRemediationRequestForTarget(namespace);
  if (!rr || isTerminalRRPhase(rr.phase)) return;
  await authedRequest(page, "POST", `/api/v1/console/investigations/${encodeURIComponent(rr.name)}/cancel`).catch(() => {});
  await poll(
    `terminal phase for RR ${rr.name} (${namespace}) after teardown cancel`,
    () => readRrPhaseByName(rr.name),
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
  return { status: response.status(), body: (await response.json()) as Record<string, unknown> };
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
  const userinfo = await page.request.get("/oauth2/userinfo");
  if (!userinfo.ok()) {
    return { mode: "token", status: userinfo.status(), claims: null };
  }
  const jsonText = await userinfo.text();
  let record: Record<string, unknown>;
  try {
    record = JSON.parse(jsonText) as Record<string, unknown>;
  } catch {
    // A 200 whose body is not the proxy's JSON envelope is a proxy
    // misconfiguration, not the token lane — fail loudly (CodeRabbit
    // round 2) instead of silently skipping the identity assertions.
    throw new Error(
      `/oauth2/userinfo returned HTTP ${userinfo.status()} with a non-JSON body — the proxy identity endpoint is misconfigured; refusing to guess the lane mode`,
    );
  }
  const claims =
    record && typeof record.additionalClaims === "object" && record.additionalClaims !== null
      ? (record.additionalClaims as Record<string, unknown>)
      : null;
  if (!claims || typeof claims.sub !== "string" || typeof claims.sid !== "string") {
    throw new Error(
      `/oauth2/userinfo returned HTTP ${userinfo.status()} without the verified additionalClaims.{sub,sid} envelope ProxyAuthProvider requires; refusing to guess the lane mode`,
    );
  }
  const name = typeof record.preferredUsername === "string" ? record.preferredUsername
    : typeof record.user === "string" ? record.user
    : typeof record.name === "string" ? record.name
    : undefined;
  return {
    mode: "proxy",
    status: userinfo.status(),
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

// ── Wire observation (M-4/P-cells: selective, never global kill-switches) ───

/**
 * Counts deliberate `/a2a/invoke` sends (the G5 no-replay discipline from
 * the #310 runbook): install the listener, drive sends, and assert the
 * counter moved by exactly the deliberate count — opens/navigations and
 * seedDrafts never send.
 */
export function countInvestigationInvokes(page: Page): { count: () => number } {
  let invokes = 0;
  page.on("request", (req) => {
    if (req.url().endsWith("/a2a/invoke")) invokes += 1;
  });
  return { count: () => invokes };
}

/**
 * Captures the `Mcp-Session-Id` header of `/mcp` POSTs so fault-injection
 * cells (M-2, P-2) can abort ONE pane's transport selectively — the
 * methodology's key-scoped fault injection, never a global kill-switch.
 * `last()` returns the most recent POST's session id: install the capture
 * BEFORE the pane whose id you need starts streaming, and read it BEFORE
 * the next pane sends (otherwise it belongs to the sibling).
 */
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
  method: string | null;
}

export function captureMcpSessionIds(page: Page): {
  last: () => string | undefined;
  posts: () => McpPostObservation[];
  countFor: (sessionId: string) => number;
} {
  const observations: McpPostObservation[] = [];
  page.on("request", (req) => {
    if (!req.url().includes("/mcp") || req.method() !== "POST") return;
    const header = req.headers()["mcp-session-id"];
    if (!header) return;
    let method: string | null;
    try {
      const body = req.postData();
      const parsed = body ? (JSON.parse(body) as { method?: unknown }) : null;
      method = parsed && typeof parsed.method === "string" ? parsed.method : null;
    } catch {
      // A non-JSON body (or a parse failure) records no method.
      method = null;
    }
    observations.push({ id: header, at: observations.length, method });
  });
  return {
    last: () => observations.at(-1)?.id,
    posts: () => [...observations],
    countFor: (sessionId) => observations.filter((o) => o.id === sessionId).length,
  };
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
  const buffer = body;
  let idx: number;
  let rest = buffer;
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
export function countKeepaliveCancels(page: Page): { per: (rrId: string) => number; urls: () => string[] } {
  const urls: string[] = [];
  page.on("request", (req) => {
    const match = req.url().match(/\/api\/v1\/console\/investigations\/([^/]+)\/cancel/);
    if (match && req.method() === "POST") urls.push(decodeURIComponent(match[1]));
  });
  return { per: (rrId) => urls.filter((u) => u === rrId).length, urls: () => urls };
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
    if (req.url().includes("/mcp") && req.method() === "DELETE") {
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
    if (!res.url().includes("/mcp")) return;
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
): Promise<{ fired: () => number; faultedMethod: () => string | null }> {
  let faultHits = 0;
  let faultedMethod: string | null = null;
  await page.route("**/mcp*", async (route) => {
    const request = route.request();
    if (request.method() !== "POST") return route.continue();
    const header = request.headers()["mcp-session-id"];
    if (header !== sessionId) return route.continue();
    await page.unroute("**/mcp*");
    faultHits += 1;
    try {
      const body = request.postData();
      const parsed = body ? (JSON.parse(body) as { method?: unknown }) : null;
      faultedMethod = parsed && typeof parsed.method === "string" ? parsed.method : null;
    } catch {
      faultedMethod = null;
    }
    return route.fulfill({
      status: 404,
      contentType: "application/json",
      headers: incarnation ? { "x-kubernaut-backend-incarnation": incarnation } : {},
      body: JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32001, message: "session not found or already closed" } }),
    });
  });
  // The caller asserts `fired()` so the cell cannot pass on a reset the
  // injection never caused (CodeRabbit round 6): a page-wide
  // fresh-session-id observation alone is not proof the fault hit R's
  // session.
  return { fired: () => faultHits, faultedMethod: () => faultedMethod };
}
