import { execFileSync } from "node:child_process";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { type Page, expect } from "@playwright/test";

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
/**
 * Real-cluster timing is not instantaneous: KubernautAgent performs
 * real tool calls (kubectl reads, workflow discovery) through a real AF before
 * the configured real LLM response starts streaming back.
 *
 * Overridable via LIVE_E2E_INVESTIGATION_TIMEOUT_MS. The default is five
 * minutes so a real provider has time to complete discovery and RCA; the
 * timeout is intentionally shared by investigation waits and the
 * full-remediation test budget.
 */
export const REAL_INVESTIGATION_TIMEOUT_MS = Number(process.env.LIVE_E2E_INVESTIGATION_TIMEOUT_MS) || 300_000;
export const REAL_EXECUTION_TIMEOUT_MS = 60_000;
// 60s was too tight for a real cluster: the post-approve path is
// kubernaut_approve -> WorkflowExecution (Executing, ~10s) -> Verifying
// (EffectivenessAssessment stabilization window + assessment, not scripted)
// -> Completed. Measured end-to-end on the shared dev cluster (2026-08-08,
// kubernaut-console#64 follow-up "are the test outcomes validated?" repro):
// kubernaut_approve succeeded at 19:43:58Z, RR reached Completed at
// 19:46:29Z — 2m31s, well past the old 60s budget, while the backend had
// already fully succeeded (WorkflowExecution Completed, pods healthy, new
// rollout revision created). The test was failing on its own timeout, not
// on a real product hang.
export const REAL_VERIFICATION_TIMEOUT_MS = 240_000;

/**
 * Budget for the autonomous `kubernaut_remediate` path (kubernaut-console#77)
 * between sending the "Fix ..." message and knowing whether an approval gate
 * exists at all. Unlike the interactive path — where RCA is bounded by
 * `REAL_INVESTIGATION_TIMEOUT_MS` and workflow discovery+selection then
 * happen synchronously within `clickExecuteWorkflow`'s own call, so approval
 * (if any) already exists by the time that function returns —
 * `kubernaut_remediate` has no such synchronous trigger point: RCA,
 * discovery, and selection all run autonomously on RO/KA's own schedule
 * after the chat turn already ended. Measured live (2026-08-10,
 * `console-e2e-autonomous-fix`, claude-sonnet-5): AIAnalysis went
 * Investigating -> Completed and RO created a real RAR in 3m6s
 * (11:46:13Z -> 11:49:19Z). The default adds 120s above that data point, and
 * an explicit investigation-timeout override scales this budget with it.
 */
export const REAL_AUTONOMOUS_DECISION_TIMEOUT_MS = Math.max(300_000, REAL_INVESTIGATION_TIMEOUT_MS + 120_000);

/**
 * Opens the production console chat page.
 *
 * Session isolation history (live-lane context): each brand-new Playwright
 * test's *first* message once relied on a seeded `contextId` because AF's
 * `SessionInterceptor` (BR-SESS-020) reattaches any message with an empty
 * contextId to that identity's already-active session — confirmed live
 * (same session_id reused across unrelated tests spanning 13+ minutes).
 * The production chat owner has carried its own fresh per-mount
 * conversation-context id since #170 (page-lifetime in-memory session), so
 * the legacy sessionStorage seeding was inert and was removed in #294
 * (ADR-011): each page load starts a fresh backend session independent of
 * any browser storage, and per-target isolation remains `oomkillTarget`'s
 * job.
 */
export async function openConsole(page: Page): Promise<void> {
  // #294 (ADR-011): the production chat owner (KubernautChat →
  // PageLifetime/Scoped owner) allocates its own fresh conversation-context
  // id in its in-memory page session at mount, so no sessionStorage seeding
  // is needed or used — the legacy `kubernaut-console-context` key has no
  // reader or writer anymore. Each page load therefore starts with fresh
  // backend-session isolation independent of any browser storage.
  await page.goto("/");
  await page.waitForLoadState("networkidle");
  await openInvestigationPane(page);
  await expect(page.locator(".kn-chat")).toBeVisible();
}

/**
 * AF's `/mcp` endpoint is the official MCP Go SDK's Streamable HTTP handler
 * (`mcp.NewStreamableHTTPHandler`, pkg/apifrontend/handler/mcp.go), which
 * legitimately replies `event: message\ndata: {...}` (SSE-framed) rather
 * than bare JSON — this is spec-compliant MCP transport behavior, not a
 * bug. The console's own production client already accounts for this (see
 * `parseSSEResponse` in packages/ui-core/src/lib/mcp-client.ts); tests
 * intercepting a raw `/mcp` `Response` must unwrap it the same way instead
 * of calling `.json()` directly, which throws on the `event: message` line.
 *
 * Also mirrors mcp-client.ts's `result.isError` handling: per the MCP spec,
 * a tool call can succeed at the JSON-RPC envelope level (no top-level
 * `error`) while still failing *as a tool call*, signaled by
 * `result.isError: true` with the actual message in `result.content`. An
 * RBAC denial (e.g. the sre persona's ACL gap on
 * kubernaut_complete_no_action) surfaces exactly this way — checking only
 * the envelope's `error` field misses it entirely.
 */
/**
 * Snapshots `page` to `test-results/screenshots/<label>/NNN.png` on a fixed
 * interval, for reviewing a long real-cluster run's visual progress without
 * waiting for the test to finish. Deliberately decoupled (console#295) from
 * LIVE_E2E_RETAIN_BROWSER_ARTIFACTS: that env turns on Playwright's
 * `trace`/`video`/`screenshot` retention, which can carry request headers
 * and cookies and stays opt-in; these viewport-only PNGs are safe for the
 * lane's credential-scanned artifact upload (e2e-live.yml sets
 * LIVE_E2E_PERIODIC_SCREENSHOTS=1 in CI, so a passing run leaves a visual
 * record and a failing one pins which UI state the chat was actually in —
 * the #295 RCA could not tell a dead status subscription from an rr_id the
 * browser never received, because test-results/ was never uploaded). A
 * local run can still opt in explicitly. `test-results/` is gitignored.
 *
 * Returns a stop function; callers must call it (e.g. in a `finally`) once
 * the run is done, or the interval leaks past the test's own lifetime.
 * Screenshot failures (page mid-navigation, closed, etc.) are swallowed —
 * this is a best-effort observability aid, never a source of test flakiness.
 */
export function startPeriodicScreenshots(page: Page, label: string, intervalMs = 15_000): () => void {
  if (process.env.LIVE_E2E_PERIODIC_SCREENSHOTS !== "1" && process.env.LIVE_E2E_RETAIN_BROWSER_ARTIFACTS !== "1") {
    return () => {};
  }
  const dir = join("test-results", "screenshots", label);
  mkdirSync(dir, { recursive: true });
  let stopped = false;
  let n = 0;

  const tick = async () => {
    if (stopped) return;
    n += 1;
    const seq = String(n).padStart(3, "0");
    try {
      await page.screenshot({ path: join(dir, `${seq}.png`) });
    } catch {
      // best-effort only — see doc comment
    }
  };

  const handle = setInterval(() => {
    void tick();
  }, intervalMs);

  return () => {
    stopped = true;
    clearInterval(handle);
  };
}

/**
 * Parses one MCP over-HTTP response body into its JSON-RPC frame.
 *
 * The live /mcp transport answers tool calls with SSE-framed HTTP
 * responses (Content-Type: text/event-stream), and an SSE event's data is
 * the concatenation of ALL its `data:` field lines joined by "\n" (SSE
 * spec) — a large tool payload (the approvals review read with
 * include_parent_evidence is ~12 KB on the lane) is exactly the kind of
 * frame a server may split across several `data:` lines. The previous
 * first-data-line-only parse JSON.failed on every fragmented frame, which
 * made the approvals-review wire-capture listener record ZERO reads for a
 * read the server demonstrably served (run 49115028325: AF's own log shows
 * kubernaut_get_approval_request succeeding for approver-user at
 * 13:47:07.704 while recordReviewReads observed nothing — the spec-side
 * capture bug behind the one residual lane failure). Keep frames intact:
 * collect every data: line, strip the field prefix plus the one optional
 * leading space the spec allows, join with "\n", then parse.
 */
export async function parseMcpResponseBody(text: string): Promise<{ error?: { code: number; message: string }; result?: unknown }> {
  const dataLines = text
    .split("\n")
    .filter((line) => line.startsWith("data:"))
    .map((line) => (line[5] === " " ? line.slice(6) : line.slice(5)));
  const jsonStr = dataLines.length > 0 ? dataLines.join("\n") : text;
  const body = JSON.parse(jsonStr) as { error?: { code: number; message: string }; result?: unknown };

  if (body.result && typeof body.result === "object" && (body.result as Record<string, unknown>).isError) {
    const content = (body.result as { content?: Array<{ text?: string }> }).content;
    const message = content?.map((c) => c.text).filter(Boolean).join("; ") || "Tool call failed";
    return { error: { code: -32000, message } };
  }

  return body;
}

export async function sendChatMessage(page: Page, text: string): Promise<void> {
  const input = page.locator("textarea[aria-label='Type your message']");
  await expect(input).toBeVisible();
  await input.fill(text);
  await page.locator("button[aria-label='Send message']").click();
}

/**
 * Waits for the real investigation_summary artifact to arrive (RCACard
 * rendered) — i.e. a real KubernautAgent finished real tool calls and the
 * configured real LLM returned RCA/workflow options.
 */
export async function waitForInvestigationSummary(page: Page): Promise<void> {
  await expect(page.getByTestId("severity-accent")).toBeVisible({
    timeout: REAL_INVESTIGATION_TIMEOUT_MS,
  });
}

export async function waitForPhaseLabel(
  page: Page,
  label: string,
  timeout = REAL_EXECUTION_TIMEOUT_MS,
): Promise<void> {
  await expect(page.locator(".kn-phase-label")).toHaveText(label, { timeout });
}

/**
 * Polls point-in-time `.count()` on a ~1s cadence until `locator` is present
 * or the full `timeout` elapses, with a FINAL check at the deadline itself —
 * a poll-only wait would stop one interval early and miss an element landing
 * in that final interval. `.count() > 0` is a point-in-time DOM query — no
 * actionability/stability gate (the churned-transcript never-resolve failure
 * family `waitForNoActionButton`'s poll guards against), no strict-mode
 * multiplicity throw into the caller's catch. Presence is DOM presence, not
 * visibility: a hidden-but-present element counts (raw CSS locators match
 * hidden elements; role selectors exclude them — each probe's doc states its
 * locator's side). Abstains (`false`) on timeout or a thrown count (e.g. the
 * page closed), so a present-but-never-resolved element converges instead of
 * misclassifying.
 */
async function pollUntilPresent(
  locator: import("@playwright/test").Locator,
  timeout: number,
  onIterate?: () => Promise<void>,
): Promise<boolean> {
  const deadline = Date.now() + timeout;
  try {
    for (;;) {
      if (onIterate) await onIterate();
      if ((await locator.count()) > 0) return true;
      const remaining = deadline - Date.now();
      if (remaining <= 0) return false;
      await new Promise((resolve) => setTimeout(resolve, Math.min(1_000, remaining)));
    }
  } catch {
    return false;
  }
}

/** The enabled Approve button — the ACTIONABLE decision control.
 * Resolved cards retain their buttons DISABLED (ApprovalCard renders them
 * unconditionally with `disabled`); `:enabled` filters them so a
 * read-sourced decided card never reads as an actionable gate. Both the
 * gate's presence probe and the symptom's absence check use this ONE
 * locator, so both halves observe the same DOM fact. */
function approveActionButton(page: Page) {
  return page.getByRole("button", { name: "Approve" }).and(page.locator("button:enabled"));
}

/** True once an ApprovalCard is rendered (workflow requires human sign-off).
 * Defaults to a 5s budget. Abstention contract: `false` means "no card
 * within `timeout`" — an abstention that conflates auto-approved with
 * not-yet-delivered, never a confirmed auto-approve. Mechanism:
 * `pollUntilPresent` on the ENABLED Approve button (role selector — hidden
 * buttons do not count; disabled ones are not actionable). */
export async function isApprovalRequested(page: Page, timeout = 5_000): Promise<boolean> {
  // Decision controls render only on the investigation panel; the detached
  // popover suppresses the approval gate behind its "Open panel →" CTA, so
  // the reveal is folded into the poll (a no-op when the panel surface is
  // already mounted or no CTA exists).
  return pollUntilPresent(approveActionButton(page), timeout, () => revealDecisionControlsOnPanel(page));
}

export async function approveIfRequested(page: Page): Promise<void> {
  const approve = approveActionButton(page);
  if (await pollUntilPresent(approve, 5_000, () => revealDecisionControlsOnPanel(page))) {
    await approve.first().click();
  }
}

/**
 * True once the console renders the permission-denied SYMPTOM — i.e.
 * AF's `/a2a/status` correctly reported `AwaitingApproval` with an
 * `approval_request_name`, the console correctly tried to fetch its details
 * via `kubernaut_get_approval_request`, but the call was denied
 * (RAR-08/NAV-04): a denied user sees NO approval UI of any kind, so the
 * old `.kn-approval-denied` card is gone; the client-observable symptom is
 * now the transcript's inert reference marker (delivered by the live
 * approval_request artifact) with NO side card and no decision controls.
 * The console's own handling is already correct (graceful degradation
 * instead of a silent hang), so seeing this confirms the gap is
 * server-side, not a console bug.
 *
 * Abstention contract: defaults to a 5s budget. `false` means "not
 * denied within `timeout`" — an abstention, never a confirmed non-denial;
 * a delivery slower than the budget reads the same false. Mechanism:
 * `pollUntilPresent` on the transcript marker (test-id locator — a
 * hidden-but-present marker counts), then the side card's Approve button
 * must be absent once the marker has converged.
 *
 * `true` is the SYMPTOM at probe time (marker converged, no controls
 * yet) — an authorized slow read traverses exactly that window between
 * the live artifact and the read resolving. The CALLER disambiguates:
 * assertApprovalGateReachable re-probes the side card with a fresh
 * budget, then checks the decided-elsewhere resolution line. `true`
 * alone never confirms denial.
 */
export async function isApprovalDenied(page: Page, timeout = 5_000): Promise<boolean> {
  const marker = page.getByTestId("approval-ref-marker");
  const reveal = () => revealDecisionControlsOnPanel(page);
  if (!(await pollUntilPresent(marker, timeout, reveal))) return false;
  // Point-in-time check at marker convergence (the doc's "absent once the
  // marker has converged"): count() on the SAME enabled-Approve locator the
  // caller's re-probe polls — role selectors exclude hidden elements and
  // the `:enabled` filter excludes a resolved card's disabled buttons, so
  // both halves of the symptom check observe one DOM fact; no retry
  // budget, no strict-mode throw (the absence half must not burn the
  // timeout).
  return (await approveActionButton(page).count()) === 0;
}

/**
 * Distinguishes the two reasons `isApprovalRequested()` can read false after
 * `clickExecuteWorkflow()`: (a) this run's policy auto-approved — nothing to
 * test, a legitimate skip — vs (b) RO *did* require approval and created a
 * real RAR, but the console's `kubernaut_get_approval_request` fetch was
 * denied. Skipping silently in case (b) would hide a real bug behind a
 * misleading "auto-approved" message. Shared by approval-gate.spec.ts and
 * full-remediation-lifecycle.spec.ts (kubernaut-console#54): a
 * `statefulsetPvcFailureTarget` reaches this gate deterministically: the
 * canonical policy classifies StatefulSet as a sensitive resource and always
 * requires approval, independently of confidence and environment. Production
 * crashloop targets are intentionally not used for approval-gate coverage;
 * canonical policy auto-approves high-confidence production incidents.
 *
 * Historical note (2026-08-08): this used to fire routinely on the `sre`
 * persona RBAC gap (jordigilh/kubernaut-operator#278, jordigilh/kubernaut#1869
 * — both now closed/shipped, confirmed live on the shared dev cluster via
 * direct ClusterRole inspection, kubernaut-console#71). If this throws again,
 * it's a genuine regression, not the old known gap — don't re-attribute to
 * #278/#1869 without re-verifying live RBAC state first.
 *
 * `timeout` (kubernaut-console#77, added 2026-08-10): defaults to 30s, which
 * is correct for callers where the click that triggers RO's approval
 * evaluation (e.g. `clickExecuteWorkflow`) has *already* happened
 * synchronously — approval, if required, exists by the time this runs. The
 * autonomous `kubernaut_remediate` path has no such synchronous trigger
 * point: RCA + workflow discovery + selection all happen on RO/KA's own
 * schedule *after* this function could first be called, so a caller with no
 * earlier explicit wait for "past investigating" must pass a timeout long
 * enough to cover that whole autonomous sequence (e.g.
 * `REAL_INVESTIGATION_TIMEOUT_MS`), or this reads `requested: false` purely
 * because the RAR did not exist *yet* — confirmed live: a first pass of
 * `autonomous-fix.spec.ts` with the old hardcoded 30s window read `false`
 * while `oc get remediationapprovalrequest` showed one created ~2m31s later.
 *
 * Budget contract: the two probes run SEQUENTIALLY, each with its own
 * budget — the Approve-card probe gets `timeout`; the denied-symptom probe
 * then gets a fixed 10s grace tail. Both race the same AwaitingApproval
 * SSE delivery window (the marker from the live approval_request
 * artifact; the side card from the `kubernaut_get_approval_request`
 * read it triggers), so the tail only covers the delivery's late-landing window beyond
 * `timeout`; a denial landing inside the main window is caught on the tail's
 * first poll. Each probe polls on a ~1s cadence and performs a final check
 * at its deadline. A `false` return lands at ≈`timeout` + 10s (the two
 * probes' combined window); a TRUE-symptom verdict runs the full
 * discrimination chain — denied tail + 10s side-card re-probe + two 2s
 * decided-elsewhere probes + the instant expiry check — ≈`timeout` + 24s. `false` therefore ABSTAINS: "no approval
 * surface was confirmed by the probes' ordered discrimination" —
 * a conflation of genuine auto-approve with a slower-than-window delivery
 * that callers must not read as a confirmed auto-approve. Named blind
 * spot: a side card landing BEFORE the marker inside a sub-second
 * first-probe budget reads false (the count check vetoes it); live
 * budgets (≥30s) cover that ordering. Further named blind spots: the
 * marker/no-enabled-button shape is also the authorized shape in the
 * detached popover — but both probes fold revealDecisionControlsOnPanel
 * into their poll loops, so a popover-mounted session is auto-revealed to
 * the panel before the probes abstain; the residual is that the reveal is
 * best-effort, so a CTA click that persistently fails still yields the
 * abstaining false; `approveActionButton` matches any enabled
 * Approve button page-wide (ApprovalReviewPage renders one under its own
 * gating — no overlap in current flows).
 */
export async function assertApprovalGateReachable(page: Page, timeout = 30_000): Promise<boolean> {
  const requested = await isApprovalRequested(page, timeout);
  if (requested) return true;
  // The marker and the side card converge on their own schedules (live
  // artifact vs read) — give the denied-symptom probe a real grace
  // budget so both probes converge or abstain together.
  if (await isApprovalDenied(page, 10_000)) {
    // The denied symptom is "marker visible, no Approve button". An
    // authorized persona passes through exactly that window between the
    // live approval_request artifact (marker) and the
    // kubernaut_get_approval_request read resolving (side card) — so
    // re-probe the side card with a fresh budget before declaring denial;
    // a slow (but successful) read must not read as an RBAC regression.
    if (await isApprovalRequested(page, 10_000)) return true;
    // A RAR already decided by another approver is distinguished by the
    // side card's resolved row — the one CURRENT-RAR-scoped signal (a
    // read-sourced decision need not produce a transcript resolution, and
    // a TRANSCRIPT resolution line can belong to an earlier round of the
    // same or another RAR: using it misclassified current denials as
    // decided-elsewhere). Never report a decided RAR as an RBAC
    // regression. (A try/catch visibility probe — the file's abstention
    // idiom; .first() states the multi-card intent.)
    let decidedElsewhere = true;
    try {
      await expect(page.getByTestId("approval-card-resolution").first()).toBeVisible({ timeout: 2_000 });
    } catch {
      decidedElsewhere = false;
    }
    if (decidedElsewhere) {
      throw new Error(
        "RemediationOrchestrator required approval, but the RAR was already decided by another approver " +
        "(the side card's resolved row shows the recorded decision; no decision controls render). " +
        "Re-run with a fresh RAR.",
      );
    }
    // An EXPIRED-but-undecided RAR shows the same marker/no-enabled-button
    // shape as a denial — disambiguated by the countdown badge (the
    // operator gets the true cause, never a false RBAC alarm; AU-2/AU-3
    // honesty: the alarm fires when due and abstains honestly when not).
    // Checked AFTER decided-elsewhere: a decided RAR with a crossed-over
    // badge reports the decision, not the expiry. Named blind spot: the
    // badge is card-scope-agnostic — a retained prior-RAR expired card
    // can mask a current-RAR alarm (today's flows render one card).
    const countdown = page.getByTestId("approval-countdown");
    if ((await countdown.count()) > 0 && /expired/i.test((await countdown.first().textContent()) ?? "")) {
      throw new Error(
        "RemediationOrchestrator required approval, but the RAR expired before a decision was recorded. " +
        "The decision controls are disabled; re-run with a fresh RAR.",
      );
    }
    throw new Error(
      "RemediationOrchestrator required approval and created a real RAR, but the console's " +
        "kubernaut_get_approval_request call was denied for the sre persona. The known RBAC gap " +
        "(jordigilh/kubernaut-operator#278, jordigilh/kubernaut#1869) is closed and confirmed live " +
        "on the shared dev cluster as of 2026-08-08 — this is NOT that gap recurring without fresh " +
        "evidence. Re-verify live RBAC state (`oc get clusterrole kubernaut-system-tool-sre -o " +
        "jsonpath='{.rules[*].resourceNames}'`) before re-filing against #278/#1869.",
    );
  }
  return false;
}

/**
 * Follow the detached popover's "Open panel →" call-to-action when it is
 * present — ADR-014 Rev 1 rule 6: decision controls (the workflow cards
 * with their Execute button, the "No action needed"/"Escalate to team"
 * escape hatch, and the RAR approval gate's Approve/Decline buttons and
 * reference marker) render ONLY on the investigation panel. A live
 * session's chat mounts as a detached popover that deliberately suppresses
 * every decision surface and shows the host's "Needs decision" banner with
 * an "Open panel →" CTA instead, so polling page-wide for those elements
 * while the popover is mounted burns the full budget on elements that are
 * suppressed by design. Negative assertions have the mirror hazard: a
 * wrongly-rendered decision surface hides behind the CTA and the assertion
 * passes spuriously — callers probing for ABSENCE must reveal first too.
 *
 * The CTA exists only in the detached mount and only once a pending
 * decision exists — callers reach this before the decision may have landed
 * (the discover_workflows + present_decision hop runs AFTER the
 * investigation_summary the caller typically waited on) — so the reveal is
 * folded into the caller's toPass poll: each iteration clicks the CTA when
 * it is visible, then re-checks the target. After the click the popover
 * unmounts (the panel owns the conversation), the CTA disappears, and later
 * iterations are plain target polls. On a surface that is already the
 * panel the CTA never appears and this is a no-op. Point-in-time
 * .isVisible()/.count() probes throughout — toBeVisible() intermittently
 * never resolves under SSE re-render DOM churn; the click is
 * best-effort-guarded for the same reason (a re-render can detach the node
 * between the visibility probe and the click).
 */
export async function revealDecisionControlsOnPanel(page: Page): Promise<void> {
  const openPanelButton = page.getByRole("button", { name: /open panel/i }).first();
  if (await openPanelButton.isVisible().catch(() => false)) {
    // Bounded: this runs inside poll loops, and a visible-but-non-actionable
    // CTA (overlay-covered, disabled mid-probe, recreated under SSE re-render
    // churn) must never stall the caller's whole budget on one attempt — the
    // default action timeout is unlimited and a never-settling click never
    // reaches the catch.
    await openPanelButton.click({ timeout: 2_000 }).catch(() => {});
  }
}

/**
 * Negative-assertion window for decision surfaces: the locator must stay
 * ABSENT for the whole window while the reveal runs on every poll — a
 * single point-in-time reveal cannot close this window because the wrong
 * decision this assertion exists to catch can land after the first check
 * (the "Open panel →" CTA mounts only once a pending decision exists, and
 * a card that renders while the popover is still mounted hides behind it).
 * Fails as soon as the locator appears; a count of 0 at the deadline
 * passes. Point-in-time .count() probes; the backoff between checks is
 * clamped to the window's remaining budget (mirroring pollUntilPresent) so
 * the final check lands at the deadline with no unobserved gap.
 */
export async function assertNoDecisionSurface(
  page: Page,
  locator: import("@playwright/test").Locator,
  windowMs: number,
  message: string,
): Promise<void> {
  const deadline = Date.now() + windowMs;
  let count = 0;
  try {
    while (count === 0) {
      await revealDecisionControlsOnPanel(page);
      count = await locator.count();
      const remaining = deadline - Date.now();
      if (remaining <= 0) break;
      await new Promise((resolve) => setTimeout(resolve, Math.min(500, remaining)));
    }
  } catch (err) {
    // Same abstention contract as pollUntilPresent: a thrown count/reveal
    // (e.g. the page closed mid-window) must not surface as a raw harness
    // error that masks the caller's diagnostic message — the caller's
    // message rides the failure instead.
    throw new Error(message, { cause: err });
  }
  expect(count, message).toBe(0);
}

/**
 * Wait for the "No action needed" (kubernaut_complete_no_action) button with
 * a real budget. The button renders one discover_workflows + present_decision
 * hop AFTER the investigation_summary a caller has typically already waited
 * on (~5.4s observed on the fleet lane, 2026-12-08), so an instant
 * isVisible() probe races that hop. Polls point-in-time .count() via toPass
 * rather than toBeVisible() — kubernaut-console#73 (2026-08-08) documents
 * toBeVisible() on this exact button intermittently never resolving under
 * SSE re-render DOM churn even though the element is present and rendered.
 * Throws on timeout so the caller can surface the underlying cause; used by
 * the approval-gate dismiss path and the consent-gate kubernaut#1912
 * regression, which must not self-skip on the discovery hop.
 */
export async function waitForNoActionButton(page: Page, timeoutMs: number): Promise<void> {
  const button = page.getByRole("button", { name: "No action needed" });
  await expect(async () => {
    await revealDecisionControlsOnPanel(page);
    expect(await button.count()).toBeGreaterThan(0);
  }).toPass({ timeout: timeoutMs, intervals: [1_000] });
}

/**
 * Clicks the recommended workflow's "Execute" (+ "Execute now" confirm)
 * button, i.e. triggers the real `kubernaut_select_workflow` MCP call.
 *
 * Load-bearing ordering fact (confirmed 2026-08-02 by reading
 * RemediationOrchestrator's AnalyzingHandler.Handle upstream): RO only
 * evaluates `AIAnalysis.Status.ApprovalRequired` and creates the RAR (the
 * thing that makes an Approve/Decline gate exist at all) once
 * `AIAnalysis.Status.Phase == "Completed"` — for an interactive/console
 * session that phase transition only happens once a workflow is actually
 * selected, i.e. once this function's click lands. Checking
 * `isApprovalRequested()` any earlier (e.g. immediately after the decision
 * renders, before ever calling this) will *always* read false regardless of
 * policy/environment config, because AIAnalysis is still sitting in
 * "Investigating" phase and RO hasn't run the approval check yet — this
 * isn't gated by confidence or namespace labels at that point, it simply
 * hasn't been evaluated yet. Call this first, then check
 * `isApprovalRequested()`/`approveIfRequested()` afterward.
 *
 * `expectedWorkflowName` (kubernaut-console#64, revised 2026-08-07): the
 * caller must state the specific catalog workflow name it expects — sourced
 * from a `kubernaut-demo-scenarios` scenario's own documentation/golden
 * transcript, not guessed or left open-ended. This asserts the *recommended*
 * card's rendered name matches exactly, not merely "some workflow card
 * appeared." The original version of this fix only handled the
 * `no_matching_workflows` outcome explicitly (racing it against "any
 * workflow card") — that's not strict enough: a test that accepts *any*
 * selected workflow as a pass would silently miss a real workflow-selection
 * regression (the model picking the wrong catalog entry) just as easily as
 * it missed `no_matching_workflows` before this fix existed at all. Fixture
 * non-determinism landing on either the wrong outcome or the wrong workflow
 * is exactly the kind of thing this needs to catch loudly, not tolerate.
 */
export async function clickExecuteWorkflow(page: Page, expectedWorkflowName: string): Promise<void> {
  const firstWorkflowCard = page.getByTestId(/^workflow-card-/).first();
  const noMatchingWorkflowsEscapeHatch = page.getByRole("button", { name: "No action needed" });

  // Found 2026-08-07 (first real-workflow run after the workflow catalog was
  // reseeded — every prior run had hit no_matching_workflows due to an empty
  // catalog, so this path was never exercised): WorkflowCards renders "No
  // action needed"/"Escalate to team" unconditionally whenever a workflow
  // decision is offered at all (AgentBubble wires onDismiss/onEscalate into
  // the *same* WorkflowCards instance used for a real recommended-workflow
  // decision, not only the no-match escape-hatch-only branch) -- a human can
  // dismiss/escalate a legitimate recommendation too, not just an empty one.
  // So firstWorkflowCard and noMatchingWorkflowsEscapeHatch can both be
  // visible simultaneously once a real workflow is found, which made the
  // original `firstWorkflowCard.or(noMatchingWorkflowsEscapeHatch)` union
  // resolve to 2 elements and fail Playwright's strict-mode toBeVisible().
  // `.first()` on the *union* (DOM order) fixed the strict-mode violation,
  // but introduced a *different*, worse bug (kubernaut-console#73,
  // 2026-08-08): against a real claude-sonnet-5 backend, this combined
  // `.or(...).first()` locator's own `toBeVisible()` intermittently never
  // resolved even though its target element was genuinely present and
  // visible in the DOM well before the timeout — confirmed twice in
  // independent runs (once for the workflow card, once for the escape hatch
  // button), each burning the full REAL_INVESTIGATION_TIMEOUT_MS and then
  // the outer test timeout with `Received: undefined`, despite the final
  // error-context.md snapshot showing the element rendered correctly minutes
  // earlier. A live standalone repro against the same backend, polling each
  // locator's `.count()` independently instead of trusting a single combined
  // locator's actionability/stability checks, detected the identical
  // elements reliably — most likely because Sonnet 5's SSE re-render cadence
  // produces enough DOM churn to keep defeating `.or()`'s re-resolution or
  // `toBeVisible()`'s frame-to-frame stability check. `expect(...).toPass()`
  // around plain `.count()` reads sidesteps that entirely: `.count()` is a
  // point-in-time query with no actionability/stability semantics of its own.
  //
  // Found 2026-08-24 (kubernaut#2273 live pprof repro, confirmed via two
  // goroutine dumps + full KA log trail — root-caused as a console/test-side
  // gap, not a KA hang): for an interactive (BR-INTERACTIVE-010) session,
  // RCA returns *early* and renders as its own agent message before the
  // separate, later `discover_workflows` call even starts. AgentBubble used
  // to render the "No action needed"/"Escalate to team" escape hatch
  // unconditionally the instant that RCA-only message existed
  // (`showEscapeHatches = hasRCAData && !hasWorkflows`) — a real,
  // ~seconds-to-tens-of-seconds-wide transient state on the happy path, not
  // evidence of no_matching_workflows — and this function's old "stop
  // polling as soon as EITHER is visible" loop threw its no_matching_workflows
  // error *before* discover_workflows had even been called on the backend,
  // ~26s before it went on to correctly select and validate a real workflow.
  // The console-side half is now fixed in AgentBubble.tsx: the escape hatch
  // also requires discovery to have completed (workflowOptions !== undefined,
  // even when empty), so a still-in-flight discovery shows the RCA card
  // alone with no decision buttons. This polling shape is kept regardless:
  // poll for firstWorkflowCard alone as the only success condition for the
  // full timeout, and only report no_matching_workflows once that full wait
  // is exhausted with the escape hatch (and no card) still showing — trading
  // fast-fail on a genuine no-match for not misreporting a legitimate,
  // still-in-flight recommendation.
  let timedOutWaitingForCard: unknown;
  try {
    await expect(async () => {
      // Decision controls render only on the investigation panel; the
      // detached popover suppresses them behind its "Open panel →" CTA.
      await revealDecisionControlsOnPanel(page);
      expect(await firstWorkflowCard.count()).toBeGreaterThan(0);
    }).toPass({ timeout: REAL_INVESTIGATION_TIMEOUT_MS, intervals: [1_000] });
  } catch (err) {
    timedOutWaitingForCard = err;
  }

  if (timedOutWaitingForCard) {
    const noActionVisible = await noMatchingWorkflowsEscapeHatch.isVisible().catch(() => false);
    if (noActionVisible) {
      throw new Error(
        `Investigation concluded no_matching_workflows, but the documented expectation for this fixture ` +
          `(kubernaut-demo-scenarios' own scenario README/golden transcript) is "${expectedWorkflowName}". ` +
          "The console correctly rendered the 'No action needed'/'Escalate to team' escape hatch — this is " +
          "not a console bug — but it diverges from the known-good expected outcome. See kubernaut-console#64 " +
          "for this fixture's documented non-determinism data points and next steps.",
      );
    }
    throw timedOutWaitingForCard;
  }

  await expect(
    firstWorkflowCard,
    `Investigation selected a workflow other than the documented expectation "${expectedWorkflowName}" ` +
      "(kubernaut-demo-scenarios' scenario README/golden transcript for this fixture) — treat this as a " +
      "potential real workflow-selection regression, not something to accept because *a* workflow rendered. " +
      "See kubernaut-console#64.",
  ).toContainText(expectedWorkflowName);

  const executeButton = page.getByRole("button", { name: /^Execute /i });
  await executeButton.click();
  // WorkflowCards.tsx requires a second, explicit confirm click within a
  // 10s countdown window ("Execute now (Ns remaining)") — it auto-fires
  // once the countdown reaches zero, but clicking confirms deterministically
  // without a passive 10s wait.
  const confirmButton = page.getByRole("button", { name: /^Execute now/i });
  if (await confirmButton.isVisible({ timeout: 3_000 }).catch(() => false)) {
    await confirmButton.click();
  }

  // Async-discovery race (observed 2026-11-28, live-lane run 46202361498):
  // the decision card can render before KubernautAgent's internal workflow
  // discovery completes, so a fast Execute click can hit select_workflow's
  // gates while driver.DiscoveryResult is still being populated — either
  // discovery_required ("discover_workflows must be called before
  // select_workflow") or invalid_workflow ("workflow_id not found in
  // discovery results; call discover_workflows to refresh") when the
  // bridge-side discover returns the still-empty stored result. A human's
  // read latency normally covers this window; the automated click must
  // retry. The UI keeps Execute enabled after a failed select (resolution
  // is only marked on success), so re-clicking is safe.
  const discoveryGateError = page.locator(".kn-error", {
    hasText: /discovery_required|discover_workflows must be called|invalid_workflow|not found in discovery results/,
  });
  for (let attempt = 0; attempt < 12; attempt++) {
    const gated = await discoveryGateError
      .isVisible({ timeout: 3_000 })
      .catch(() => false);
    if (!gated) break;
    if (!(await executeButton.isVisible().catch(() => false))) break; // action already taken
    await page.waitForTimeout(5_000);
    await executeButton.click();
    const confirmAgain = page.getByRole("button", { name: /^Execute now/i });
    if (await confirmAgain.isVisible({ timeout: 3_000 }).catch(() => false)) {
      await confirmAgain.click();
    }
  }
}

/**
 * Per-test investigation targets: dedicated `memory-eater` Deployments (the
 * same image/args kubernaut's own `fullpipeline` bootstrap uses for
 * `kubernaut-system/memory-eater`), one per **individual test**, each in its
 * own `console-e2e-<file>[-N]` namespace — not the single shared
 * `kubernaut-system/memory-eater` fixture this suite originally targeted.
 *
 * Why: this suite's tests run sequentially against the same real AF/KA, as
 * the same Dex identity, driving real investigations. Two independent
 * collision sources were found sharing one target across tests (2026-08-02):
 *   1. AF's `SessionInterceptor` (BR-SESS-020) reattaches a message with an
 *      empty `contextId` to that identity's already-active session within
 *      its rolling ~10min idle window.
 *   2. KubernautAgent's own per-target `session_active` dedup returns a
 *      lightweight "early_rca" instead of a full investigation if a prior
 *      investigation against the *same* `namespace/kind/name` is still
 *      active — independent of AF's session logic.
 * Giving every test its own target resource identity sidesteps (2)
 * regardless of (1), which is enough in practice (see kubernaut-console#43
 * for the console-side half of this — the "New conversation" button's own
 * session-reset gap, fixed separately).
 *
 * These namespaces/Deployments are manually applied to the preserved cluster
 * (see e2e/live/README.md) — a deliberate, documented exception to ADR-009
 * §5's "pure console-driven, no privileged setup" for the single shared
 * `kubernaut-system/memory-eater` fixture; that principle still holds for
 * everything this suite's *tests* themselves do (no test calls kubectl).
 * Follow-up: give this bootstrap a permanent, reproducible home (either
 * upstream's `fullpipeline` setup or a console CI post-bootstrap step)
 * before this suite runs unattended in CI.
 *
 * KubernautAgent populates the signal from the *real* K8s event reason its
 * tool calls discover, not from our chat text — so this suite's chat message
 * describes the real condition rather than a fabricated one.
 */
export function oomkillTarget(namespace: string) {
  return { kind: "Deployment", namespace, name: "memory-eater" } as const;
}

/**
 * Appends the current run's random namespace suffix (generated by
 * `e2e/live/scripts/setup-fixtures.sh`, exported as `LIVE_E2E_NS_SUFFIX`) to
 * a base fixture name, e.g. `"console-e2e-approval"` ->
 * `"console-e2e-approval-a1b2c3"`. Falls back to the bare literal when unset
 * — e.g. a one-off local run against namespaces provisioned by hand — so
 * every existing hardcoded namespace name in this suite keeps working
 * without the script.
 *
 * Why (2026-08-05): RemediationOrchestrator's own safety mechanisms make a
 * *fixed* namespace name actively hostile to repeated test/fixture
 * development runs, independent of KubernautAgent's session_active dedup
 * (which `oomkillTarget`'s per-test-namespace scheme above already solves):
 *   - `ConsecutiveFailures` (BR-ORCH-042): 3 consecutive Failed/Blocked RRs
 *     for the same signal-target fingerprint block *all* new RRs on it for
 *     1h (`consecutiveFailureCooldown`).
 *   - `RecentlyRemediated` (DD-WE-001): blocks re-running the *same*
 *     workflow on the same target within 5m of a prior success
 *     (`recentlyRemediatedCooldown`).
 *   - `IneffectiveChain` (issue #214, BR-ORCH-042.5): 3 consecutive
 *     ineffective remediations (hash-chain match) within a 4h lookback
 *     escalates to manual review instead of retrying
 *     (`ineffectiveChainThreshold` / `ineffectiveTimeWindow`).
 * All three key off the target resource identity, not the test file/name,
 * so a fixed `console-e2e-approval` namespace that's been remediated (or
 * failed to remediate) a few times earlier the same day silently produces
 * `Blocked`/escalated RRs on the *next* run — a false "regression" that's
 * actually RO correctly doing its job. A fresh per-run namespace sidesteps
 * this the same way per-test namespaces sidestep KA's dedup. Preserves the
 * scenario's identity (still literally "console-e2e-approval", just with a
 * disambiguating suffix) per the fixture's actual purpose, rather than
 * inventing an unrelated name.
 */
export function fixtureNamespace(base: string): string {
  const suffix = process.env.LIVE_E2E_NS_SUFFIX;
  return suffix ? `${base}-${suffix}` : base;
}

/**
 * Fleet cluster ID suffix for investigate messages (2026-08-27, see
 * e2e/live/RUNNING-FLEET-SUITE.md §1b): this suite's fixtures live on whichever cluster
 * `LIVE_E2E_FLEET_CLUSTER_ID` names (see e2e/live/README-v16-fleet-openshift.md),
 * not necessarily the same cluster AF/KA run on. KA has no cross-cluster
 * resource auto-discovery — a target with no cluster hint is only looked up
 * on the local/loopback cluster, and a genuinely fleet-hosted target with no
 * hint gets a correct-but-blocking clarifying question ("local cluster or
 * fleet cluster — if fleet, which cluster ID?") instead of an investigation.
 * Empty when unset, matching pre-fleet (single-cluster) suite runs where no
 * disambiguation is needed.
 */
function fleetClusterSuffix(): string {
  const clusterId = process.env.LIVE_E2E_FLEET_CLUSTER_ID;
  return clusterId ? ` (fleet cluster ID: ${clusterId})` : "";
}

export function oomkillInvestigateMessage(target: { kind: string; namespace: string; name: string }): string {
  return `The ${target.name} ${target.kind} in ${target.namespace} is OOMKilled and CrashLoopBackOff, please investigate.${fleetClusterSuffix()}`;
}

/**
 * Real-LLM-realistic alternative to `oomkillTarget` (kubernaut-console#54):
 * a real model can tell the
 * difference between a genuine incident and a synthetic "grow memory
 * forever" fixture with no plausible root cause — and on `memory-eater`, a
 * real Sonnet 5/4.6 investigation sometimes concludes there's nothing
 * actionable to recommend, or escalates instead of selecting a workflow
 * (see kubernaut-console#54 for both models' transcripts). This target
 * mirrors `kubernaut-demo-scenarios/scenarios/crashloop` instead: a `worker`
 * Deployment whose pod-template command was patched to a deliberate
 * `exit 1`, i.e. an actual bad-release/bad-config-change shape a real model
 * recognizes and reliably diagnoses. Confirmed deterministic across three
 * independent real-LLM runs — kubernaut-demo-scenarios' own golden
 * transcript (Sonnet 4.6, `golden-transcripts/crashloop-kubepodcrashlooping.json`)
 * plus two live Sonnet 5 runs this session (before and after kubernaut#1935's
 * confidence-propagation fix) — all three selected `crashloop-rollback-v1`
 * over the two catalog alternatives.
 *
 * Fixture bootstrap (manually applied to the preserved cluster, same
 * documented "no test calls kubectl" exception as `oomkillTarget` — see
 * e2e/live/README.md):
 *
 *   # ConfigMap + Deployment (2 healthy replicas) — see
 *   # kubernaut-demo-scenarios/scenarios/crashloop/manifests/{configmap,deployment}.yaml,
 *   # applied here with `metadata.namespace` retargeted per test.
 *   oc apply -f <worker-config ConfigMap + worker Deployment, per-namespace>
 *
 *   # Then inject the fault (kubernaut-demo-scenarios/scenarios/crashloop/inject-bad-release.sh,
 *   # namespace substituted):
 *   oc patch deployment worker -n <namespace> --type=json \
 *     -p '[{"op":"add","path":"/spec/template/spec/containers/0/command",
 *          "value":["sh","-c","echo fatal: bad release 1.1.0 -- aborting && exit 1"]}]'
 *
 * No new PrometheusRule needed: the existing `console-e2e-alerts` rule (see
 * `oomkillTarget`'s bootstrap) already matches `namespace=~"console-e2e-.*"`
 * generically, independent of which Deployment/pod is crashlooping.
 *
 * Unlike `memory-eater`'s indefinite OOM loop, a *successful* real
 * remediation (rollback) permanently heals this target — it will not
 * re-fault on its own. Any test that actually executes the recommended
 * workflow (rather than only observing the RCA/decision, as
 * contract-compliance's read-only assertions do) must have the fault
 * re-injected (the `oc patch` above) before each run.
 */
export function crashloopTarget(namespace: string) {
  return { kind: "Deployment", namespace, name: "worker" } as const;
}

/**
 * Mirrors kubernaut-demo-scenarios/scenarios/statefulset-pvc-failure. The
 * fixture leaves kv-store-2 Pending because its PVC references a deliberately
 * missing StorageClass; the selected FixStatefulSetPVC workflow repairs it.
 */
export function statefulsetPvcFailureTarget(namespace: string) {
  return { kind: "StatefulSet", namespace, name: "kv-store" } as const;
}

export function crashloopInvestigateMessage(target: { kind: string; namespace: string; name: string }): string {
  return `The ${target.name} ${target.kind} in ${target.namespace} is in CrashLoopBackOff after a bad release, please investigate.${fleetClusterSuffix()}`;
}

/**
 * Triggers the autonomous "fire-and-forget fix" path (kubernaut-console#77):
 * `pkg/apifrontend/agent/prompt.txt`'s "Autonomous mode" section routes
 * "fix"/"remediate"/"address"/"resolve"/"heal" + a target, combined with an
 * explicit "no further interaction expected" signal, to `kubernaut_remediate`
 * instead of `kubernaut_investigate` — a materially different backend path
 * (no InvestigationSession at all; RemediationOrchestrator/AIAnalysis/KA run
 * investigation, workflow discovery, and selection entirely autonomously,
 * with zero pause for a workflow-selection card). Unlike
 * `crashloopInvestigateMessage`, this must avoid "investigate"/"please
 * investigate" wording entirely and state plainly that no follow-up
 * interaction is wanted, so a real model doesn't fall back to the default
 * `full_remediation` (pause-for-selection) interactive mode.
 */
export function crashloopFixMessage(target: { kind: string; namespace: string; name: string }): string {
  return `Fix the ${target.name} ${target.kind} in ${target.namespace} — it's in CrashLoopBackOff after a bad release. Just fix it autonomously, I don't need to review or select anything.${fleetClusterSuffix()}`;
}

export function statefulsetPvcFailureInvestigateMessage(target: { kind: string; namespace: string; name: string }): string {
  return `The ${target.name} ${target.kind} in ${target.namespace} has a replica stuck Pending because its PVC cannot bind; please investigate.${fleetClusterSuffix()}`;
}

export function statefulsetPvcFailureFixMessage(target: { kind: string; namespace: string; name: string }): string {
  return `Fix the ${target.name} ${target.kind} in ${target.namespace} — one replica is Pending because its PVC cannot bind. Just fix it autonomously, I don't need to review or select anything.${fleetClusterSuffix()}`;
}

export const STATEFULSET_PVC_WORKFLOW = "fix-statefulset-pvc-v1";

// crashloop-rollback-v1 is the only catalog workflow purpose-built for this
// exact shape (CrashLoopBackOff from a pod-spec/command override on a
// Deployment, not OOMKilled) — see its `whenToUse`/`whenNotToUse` in
// list_workflows' response, captured verbatim in the golden transcript.
// rollback-deployment-v1 and crashloop-rollback-risk-v1 are both valid,
// real, lower-confidence alternatives the model may cite; which one it picks
// as "the" alternative is not itself deterministic, so assertions should
// accept either rather than pinning one.
export const CRASHLOOP_WORKFLOW = "crashloop-rollback-v1";
export const CRASHLOOP_ALTERNATIVE_WORKFLOWS = ["rollback-deployment-v1", "crashloop-rollback-risk-v1"] as const;

/**
 * Waits for a real investigation result and turns a generic locator timeout
 * into an actionable backend/provider failure. The lane uses a configured
 * real LLM; a missing summary must not be attributed to a scripted fixture.
 */
export async function waitForInvestigationSummaryOrFailure(page: Page): Promise<void> {
  try {
    await waitForInvestigationSummary(page);
  } catch (err) {
    throw new Error(
      `real investigation_summary did not render within ${REAL_INVESTIGATION_TIMEOUT_MS}ms. ` +
        "The configured LLM/backend did not produce a renderable RCA result; inspect the " +
        "sanitized Kubernetes diagnostics and provider configuration before attributing this " +
        "to the Console.",
      { cause: err },
    );
  }
}

// ── Backend-state (not just UI) outcome validation ──────────────────────────
//
// Found (2026-08-07): this suite's real-execution tests (approval-gate.spec.ts's
// "approve path", full-remediation-lifecycle.spec.ts) only ever asserted a UI
// phase-label regex — some as loose as /Executing|Verifying|Complete/, or
// /Complete|Failed/ — which can pass even if the workflow never actually
// executed against the cluster, or genuinely failed to fix the target.
// kubernaut-demo-scenarios' own scenarios/*/validate.sh takes a stricter
// approach: it treats the real RemediationRequest/WorkflowExecution CRDs and
// live cluster state (rollout history, pod status) as ground truth rather
// than trusting a UI's rendering of that same state. The helpers below
// reproduce that same ground-truth check from the browser-driven side, using
// the exact field paths validation-helper.sh uses (`_find_rr_name`,
// `get_rr_phase`, `get_rr_outcome`, `get_wfe_phase`) — confirmed by reading
// that script directly rather than guessed. Kind runs select `kubectl`; an
// OpenShift run can select `oc` with LIVE_E2E_KUBE_TOOL.
const PLATFORM_NS = "kubernaut-system";
export { PLATFORM_NS };
// Keep the API request and the child process bounded independently. The
// request deadline does not cover a wedged kubectl/oc client or exec plugin.
const KUBE_REQUEST_TIMEOUT = "30s";
const KUBE_PROCESS_TIMEOUT_MS = 45_000;

function kubeArgs(args: string[], kubeconfig?: string): string[] {
  return ["--request-timeout", KUBE_REQUEST_TIMEOUT, ...(kubeconfig ? ["--kubeconfig", kubeconfig] : []), ...args];
}

export function execKube(args: string[]): string {
  const kubeconfig = process.env.LIVE_E2E_HUB_KUBECONFIG ?? process.env.HUB_KUBECONFIG;
  return execFileSync(process.env.LIVE_E2E_KUBE_TOOL ?? "oc", kubeArgs(args, kubeconfig), {
    encoding: "utf-8",
    timeout: KUBE_PROCESS_TIMEOUT_MS,
    killSignal: "SIGKILL",
  });
}

/**
 * Target workloads live on the hub in local mode and on the spoke in fleet
 * mode. Backend CRs always remain on the hub, so target-state assertions must
 * use this separate, explicit kubeconfig rather than changing KUBECONFIG for
 * the whole test process.
 */
function execTargetKube(args: string[]): string {
  const targetKubeconfig = process.env.LIVE_E2E_TARGET_KUBECONFIG;
  return execFileSync(process.env.LIVE_E2E_KUBE_TOOL ?? "oc", kubeArgs(args, targetKubeconfig), {
    encoding: "utf-8",
    timeout: KUBE_PROCESS_TIMEOUT_MS,
    killSignal: "SIGKILL",
  });
}

interface RemediationRequestSummary {
  name: string;
  createdAt: string;
  phase: string;
  outcome: string;
  failurePhase: string;
  failureReason: string;
}

/**
 * Selects the newest matching RemediationRequest by creation timestamp so a
 * stale RR from an earlier retry against the same reused fixture namespace
 * (see fixtureNamespace's doc comment) cannot shadow the current run's real
 * outcome. This matters especially for decline: an older Completed RR must
 * not be mistaken for the current RR that should settle in Failed/Approval.
 *
 * Queries spec.targetResource.namespace, not spec.signalLabels.namespace:
 * this suite's investigations are all chat-driven (kubernaut_investigate_alert,
 * signalSource: a2a-agent), whose signalLabels only ever carries
 * {severity_alert_name, severity_source} — never a namespace key. Only
 * genuine Alertmanager-webhook-triggered RRs (a different signal source this
 * suite doesn't use) carry the full Prometheus label set, including
 * namespace, inside signalLabels. spec.targetResource.namespace is present
 * on every RR regardless of signal source and is the actual source of truth
 * for what was investigated. Confirmed empirically (2026-08-08,
 * kubernaut-console#64 follow-up): this query previously always returned
 * zero rows for this suite's own chat-triggered RRs, silently failing
 * assertCrashloopWasRemediated's ground-truth check on every run.
 */
export function getRemediationRequestForTarget(namespace: string): RemediationRequestSummary | null {
  const raw = execKube(["get", "remediationrequests", "-n", PLATFORM_NS, "-o", "json"]);
  const { items } = JSON.parse(raw) as {
    items?: Array<{
      metadata?: { name?: string; creationTimestamp?: string };
      spec?: { targetResource?: { namespace?: string } };
      status?: {
        overallPhase?: string;
        outcome?: string;
        failurePhase?: string;
        failureReason?: string;
        completionStatus?: { outcome?: string; failurePhase?: string; failureReason?: string };
      };
    }>;
  };
  const rows = (items ?? [])
    .map((item) => {
      const status = item.status ?? {};
      const completionStatus = status.completionStatus ?? {};
      return {
        name: item.metadata?.name ?? "",
        createdAt: item.metadata?.creationTimestamp ?? "",
        ns: item.spec?.targetResource?.namespace ?? "",
        phase: status.overallPhase ?? "",
        // Support both the current nested status shape and the older live
        // release shape while this suite runs against v1.5/v1.6 clusters.
        outcome: completionStatus.outcome ?? status.outcome ?? "",
        failurePhase: completionStatus.failurePhase ?? status.failurePhase ?? "",
        failureReason: completionStatus.failureReason ?? status.failureReason ?? "",
      };
    })
    .filter((r) => r.name !== "")
    .filter((r) => r.ns === namespace);

  if (rows.length === 0) return null;

  const chosen = rows.reduce((latest, row) => {
    const latestTime = Date.parse(latest.createdAt);
    const rowTime = Date.parse(row.createdAt);
    if (Number.isNaN(latestTime)) return row;
    if (Number.isNaN(rowTime)) return latest;
    return rowTime > latestTime ? row : latest;
  });
  return {
    name: chosen.name,
    createdAt: chosen.createdAt,
    phase: chosen.phase,
    outcome: chosen.outcome,
    failurePhase: chosen.failurePhase,
    failureReason: chosen.failureReason,
  };
}

/**
 * True if any InvestigationSession CRD references this RR
 * (`spec.remediationRequestRef.name`). Used to confirm `kubernaut_remediate`
 * (kubernaut-console#77) genuinely took the session-less autonomous path —
 * `HandleRemediate` (`pkg/apifrontend/tools/ka_remediate.go`) documents
 * itself as "creates RR without InvestigationSession", unlike every
 * `kubernaut_investigate`-driven flow this suite's other specs exercise.
 */
export function hasInvestigationSessionForRR(rrName: string): boolean {
  const raw = execKube([
    "get",
    "investigationsessions",
    "-n",
    PLATFORM_NS,
    "-o",
    'jsonpath={range .items[*]}{.spec.remediationRequestRef.name}{"\\n"}{end}',
  ]);
  return raw
    .split("\n")
    .map((s) => s.trim())
    .filter(Boolean)
    .includes(rrName);
}

/** Returns WorkflowExecutions that reference an RR, including executions whose
 * phase has not been populated yet. This is intentionally distinct from
 * getWorkflowExecutionPhase(), whose null result also covers a missing phase. */
export function getWorkflowExecutionNamesForRemediationRequest(rrName: string): string[] {
  const raw = execKube(["get", "workflowexecutions", "-n", PLATFORM_NS, "-o", "json"]);
  const { items } = JSON.parse(raw) as {
    items?: Array<{
      metadata?: { name?: string };
      spec?: { remediationRequestRef?: { name?: string } };
    }>;
  };
  return (items ?? [])
    .filter((item) => item.spec?.remediationRequestRef?.name === rrName)
    .map((item) => item.metadata?.name)
    .filter((name): name is string => Boolean(name));
}

export function getWorkflowExecutionPhase(rrName: string): string | null {
  try {
    const phase = execKube(["get", "workflowexecutions", `we-${rrName}`, "-n", PLATFORM_NS, "-o", "jsonpath={.status.phase}"]);
    return phase || null;
  } catch {
    return null;
  }
}

/**
 * The operator-assigned content-hash workflow id of a seeded RemediationWorkflow
 * (status.workflowId — the exact identity the workflow catalog rows and the
 * reviewed-content binding carry; the catalog link href and the review read's
 * Workflow ID both resolve to this value). Ground truth for asserting that a
 * rendered record binds to the exact recorded workflow identity without
 * depending on a display name, which is not supplied by every read
 * (approvals-review's parent-evidence read renders Name: "Not supplied by this
 * read" — the metadata-name exposure question is #225's own triage).
 */
export function getRemediationWorkflowId(workflowName: string): string {
  try {
    const workflowId = execKube([
      "get",
      "remediationworkflow",
      workflowName,
      "-n",
      PLATFORM_NS,
      "-o",
      "jsonpath={.status.workflowId}",
    ]);
    return workflowId.trim();
  } catch {
    return "";
  }
}

/** Counts revisions in `kubectl rollout history` — a new one means a real rollback/patch actually landed. */
export function getDeploymentRolloutRevisionCount(namespace: string, deploymentName: string): number {
  try {
    const out = execTargetKube(["rollout", "history", `deployment/${deploymentName}`, "-n", namespace]);
    return out
      .split("\n")
      .filter((line) => /^\d+/.test(line.trim())).length;
  } catch {
    return 0;
  }
}

export function getPodHealthCounts(namespace: string): { healthy: number; crashing: number } {
  interface PodStatus {
    status?: {
      phase?: string;
      containerStatuses?: Array<{ state?: { waiting?: { reason?: string } } }>;
    };
  }
  const raw = execTargetKube(["get", "pods", "-n", namespace, "-o", "json"]);
  const { items } = JSON.parse(raw) as { items: PodStatus[] };
  let healthy = 0;
  let crashing = 0;
  for (const pod of items) {
    const waitingReasons = (pod.status?.containerStatuses ?? []).map((c) => c.state?.waiting?.reason).filter(Boolean);
    if (waitingReasons.includes("CrashLoopBackOff")) crashing++;
    else if (pod.status?.phase === "Running") healthy++;
  }
  return { healthy, crashing };
}

export function getPersistentVolumeClaimState(
  namespace: string,
  pvcName = "data-kv-store-2",
): { uid: string; phase: string; storageClass: string } {
  const raw = execTargetKube(["get", "pvc", pvcName, "-n", namespace, "-o", "json"]);
  const pvc = JSON.parse(raw) as {
    metadata?: { uid?: string };
    status?: { phase?: string };
    spec?: { storageClassName?: string };
  };
  return {
    uid: pvc.metadata?.uid ?? "",
    phase: pvc.status?.phase ?? "",
    storageClass: pvc.spec?.storageClassName ?? "",
  };
}

/**
 * Asserts the crashloop fixture was genuinely remediated on the real
 * cluster — not merely that the console UI rendered a terminal-looking
 * phase label. Mirrors kubernaut-demo-scenarios' scenarios/crashloop/validate.sh
 * assertions: RR phase=Completed/outcome=Remediated, WorkflowExecution
 * phase=Completed, deployment gained a new rollout revision (the rollback
 * actually executed, not just got selected), and no pod is left in
 * CrashLoopBackOff. Call this *in addition to* — not instead of — the UI's
 * own terminal-phase assertion, since this suite's whole point (ADR-009) is
 * that the UI correctly reflects real backend/cluster state, not merely that
 * the backend eventually got there on its own.
 */
export function assertCrashloopWasRemediated(namespace: string, deploymentName = "worker"): void {
  const rr = getRemediationRequestForTarget(namespace);
  if (!rr) {
    throw new Error(`No RemediationRequest found with spec.signalLabels.namespace=${namespace} in ${PLATFORM_NS}.`);
  }
  if (rr.phase !== "Completed" || rr.outcome !== "Remediated") {
    throw new Error(
      `RemediationRequest ${rr.name} did not reach a successful terminal state: phase="${rr.phase}", outcome="${rr.outcome}" ` +
        `(expected phase="Completed", outcome="Remediated" — same assertion as kubernaut-demo-scenarios' validate.sh).`,
    );
  }

  const wfePhase = getWorkflowExecutionPhase(rr.name);
  if (wfePhase !== "Completed") {
    throw new Error(`WorkflowExecution we-${rr.name} did not complete: phase="${wfePhase ?? "<not found>"}".`);
  }

  const revisions = getDeploymentRolloutRevisionCount(namespace, deploymentName);
  if (revisions <= 1) {
    throw new Error(
      `deployment/${deploymentName} in ${namespace} has only ${revisions} rollout revision(s) — a real rollback ` +
        "should have created a new one. The workflow may have been selected/approved but never actually " +
        "executed against the live cluster.",
    );
  }

  const { healthy, crashing } = getPodHealthCounts(namespace);
  if (crashing > 0) {
    throw new Error(`${crashing} pod(s) in ${namespace} are still in CrashLoopBackOff — the remediation did not fix the underlying issue.`);
  }
  if (healthy === 0) {
    throw new Error(`No healthy Running pod found in ${namespace} after remediation.`);
  }
}

/** Mirrors statefulset-pvc-failure/validate.sh: the real workflow repaired the
 * broken PVC and all StatefulSet replicas recovered, not merely the UI phase. */
export function assertStatefulSetPvcFailureWasRemediated(namespace: string): void {
  const rr = getRemediationRequestForTarget(namespace);
  if (!rr) throw new Error(`No RemediationRequest found for StatefulSet target in ${PLATFORM_NS}.`);
  if (rr.phase !== "Completed" || rr.outcome !== "Remediated") {
    throw new Error(`RemediationRequest ${rr.name} did not complete successfully: phase="${rr.phase}", outcome="${rr.outcome}".`);
  }
  const wfePhase = getWorkflowExecutionPhase(rr.name);
  if (wfePhase !== "Completed") throw new Error(`WorkflowExecution we-${rr.name} did not complete: phase="${wfePhase ?? "<not found>"}".`);

  const readyReplicas = execTargetKube(["get", "statefulset", "kv-store", "-n", namespace, "-o", "jsonpath={.status.readyReplicas}"]).trim();
  if (readyReplicas !== "3") throw new Error(`StatefulSet/kv-store in ${namespace} has ${readyReplicas || 0} ready replicas; expected 3.`);
  const pvc = getPersistentVolumeClaimState(namespace);
  if (pvc.phase !== "Bound" || pvc.storageClass === "broken-storage-class") {
    throw new Error(`PVC data-kv-store-2 was not repaired: phase="${pvc.phase}", storageClass="${pvc.storageClass}".`);
  }
  const podPhase = execTargetKube(["get", "pod", "kv-store-2", "-n", namespace, "-o", "jsonpath={.status.phase}"]).trim();
  if (podPhase !== "Running") throw new Error(`Pod kv-store-2 in ${namespace} is ${podPhase || "missing"}; expected Running.`);
}

/**
 * Ground truth for the independent RAR review journey (#225): the server-side
 * RemediationApprovalRequest record itself, read from the platform namespace.
 *
 * RemediationOrchestrator's ApprovalCreator names the RAR deterministically
 * `rar-{RemediationRequest name}` (pkg/remediationorchestrator/creator/
 * approval.go), and the status carries the decision attribution
 * (status.decision / status.decidedBy / status.decidedAt) that the console's
 * approve path renders as the server record — never a browser-synthesized
 * actor. The browser-level wire assertions prove what the console sent and
 * rendered; this read proves what the backend actually recorded.
 */
export interface RemediationApprovalRequestState {
  name: string;
  remediationRequest: string;
  decision: string;
  decidedBy: string;
  decidedAt: string;
  requiredBy: string;
  expired: boolean;
}

export function getRemediationApprovalRequestState(rarName: string): RemediationApprovalRequestState {
  const raw = execKube(["get", "remediationapprovalrequest", rarName, "-n", PLATFORM_NS, "-o", "json"]);
  const rar = JSON.parse(raw) as {
    spec?: {
      remediationRequestRef?: { name?: string };
      requiredBy?: string;
    };
    status?: {
      decision?: string;
      decidedBy?: string;
      decidedAt?: string;
      expired?: boolean;
    };
  };
  return {
    name: rarName,
    remediationRequest: rar.spec?.remediationRequestRef?.name ?? "",
    decision: rar.status?.decision ?? "",
    decidedBy: rar.status?.decidedBy ?? "",
    decidedAt: rar.status?.decidedAt ?? "",
    requiredBy: rar.spec?.requiredBy ?? "",
    expired: rar.status?.expired ?? false,
  };
}

/**
 * `rar-{RemediationRequest name}` — the deterministic, browser-facing RAR
 * identity of the name-based contract (#163): the review journey addresses
 * the request by this server-scoped name, never a UID or a browser-chosen
 * namespace.
 */
export function remediationApprovalRequestName(remediationRequestName: string): string {
  return `rar-${remediationRequestName}`;
}
