import { test, expect, type Page, type Response } from "@playwright/test";
import {
  openConsole,
  sendChatMessage,
  waitForInvestigationSummaryOrFailure,
  clickExecuteWorkflow,
  assertApprovalGateReachable,
  REAL_EXECUTION_TIMEOUT_MS,
  REAL_VERIFICATION_TIMEOUT_MS,
  statefulsetPvcFailureTarget,
  statefulsetPvcFailureInvestigateMessage,
  STATEFULSET_PVC_WORKFLOW,
  fixtureNamespace,
  assertStatefulSetPvcFailureWasRemediated,
  getRemediationRequestForTarget,
  startPeriodicScreenshots,
} from "./helpers";

// issue #214 / kubernaut#2749 (DD-AF-019, BR-AUDIT-005): the Audit/Compliance
// screens' live correlation-ID lifecycle read, validated end to end against
// the real browser → real API Frontend → real DataStorage audit chain in this
// disposable Kind lane.
//
// This suite asserts the *browser-side* journey only — the upstream
// API-level contract journey (typed envelopes, cursor semantics, drift
// totals, audited read attempts) is pinned by kubernaut's own handler and
// auditlifecycle suites, and the console-side adapter/composition behavior
// (state mapping, drift never-append, cursor-following resolution) by
// PR #213's unit and integration suites (audit-adapter.test.ts,
// audit-live.test.tsx) and the mocked production lane
// (e2e/console-foundation/audit.production.spec.ts). What only this lane
// can prove is the composed production seam: the deployed standalone app's
// `auditAdapter` wiring through the same-origin reverse proxy and the real
// oauth2-proxy identity reaching AF's per-request SAR authorization against
// the deployed audit store.
//
// Control objectives carried by the assertions below (framed for the
// browser side of this contract; the upstream API-level registry is
// AU-2/AU-3/AU-9/AU-11/AC-6/SI-10/CC7.2, DD-AF-019):
//   FedRAMP AU-3  — the reconstructed lifecycle renders the per-event typed
//                   attribution: actor kind (service vs human) kept separate
//                   from the acting_user delegation lineage, with a human
//                   actor (whose actor name IS the acting identity per the
//                   ratified contract) on the approval decision this suite
//                   itself drove, and the recorded acting-user lineage on
//                   the delegated service decision event
//   FedRAMP AU-9  — the audit surface is strictly read-only: no write,
//                   delete, edit, clear or export affordance exists, and no
//                   raw event payload (event_data) viewer anywhere
//   FedRAMP AC-6  — the deny persona (reader-user, group
//                   console-remediation-reader, which holds only the
//                   remediation-case read grants and no
//                   kubernaut_get_audit_trail binding) gets the
//                   server-authoritative typed 403 forbidden envelope
//                   rendered as Access denied with zero records; the
//                   console's presentation is never the authorization
//                   boundary
//   FedRAMP SI-10 — honest fail-closed states: the typed 404 not_found
//                   envelope for an unknown correlation renders Missing
//                   with no fallback to another record's events, and the
//                   rendered provenance (paging/completeness/retention) is
//                   derived verbatim from the captured wire envelope,
//                   never synthesized
//   SOC2 CC7.2    — the reconstruction is complete and faithful: phase
//                   groups render only in the frozen canonical vocabulary,
//                   newest-first within groups, every rendered event ID
//                   corresponds to a wire event, and the paging total is
//                   identical across cursor pages of the same correlation
//   OWASP ASVS V4.x/V5 — authorization is enforced server-side per request;
//                   the browser never receives audit records for the deny
//                   persona, and every state-only envelope keeps its honest
//                   label instead of a guessed one
//
// Exact test conditions (live-lane conventions — see e2e/live/README.md):
//   - Kubernaut, operator and demo-scenarios images resolve to their main
//     HEAD at run time (issue #184's resolve-pins via `git ls-remote`); the
//     exact SHAs are recorded in the run's provenance manifest
//     (live-e2e-provenance-<run_id> artifact). The contract under test is
//     kubernaut PR #2754 (spec api/apifrontend/openapi/apifrontend-v1.yaml,
//     path GET /api/v1/console/audit/lifecycle) — already in every live
//     run's stack, no pin bump.
//   - The authorized browser persona is the lane's shared Keycloak sre-user
//     (group /sre). The lane's provision step (hack/setup-demo-infra →
//     demo_operator.go) runs BindAFPersonaRBAC, which binds the
//     harness-owned kubernaut-tool-sre ClusterRole to group "sre"; that
//     persona contract includes kubernaut_get_audit_trail, so AF's
//     per-request SAR allows the audit lifecycle read for sre-user. The deny
//     persona is the same realm's reader-user (group
//     /console-remediation-reader), bound by
//     BindConsoleRemediationCaseReaderRBAC to only
//     kubernaut_list_remediation_cases / kubernaut_get_remediation_case —
//     no audit capability, so AF denies fail-closed by default.
//   - The correlation ID under test is a REAL one produced by this run: the
//     audit correlation id is the RemediationRequest's name (DD-AF-019 /
//     #2749; kubernaut docs/tests/2772: "RR.Name is the correlation id").
//     The first test drives a full real remediation on the dedicated
//     statefulset-pvc fixture (console-e2e-audit-lifecycle, seeded by
//     fixtures.list) — investigating, approving and executing through the
//     real mock-llm-configured stack — and the dependent tests re-derive
//     the RR name from the cluster ground truth on every use
//     (resolveAuditedCorrelationId): Playwright may quarantine and restart
//     the worker after a failed test, and module state does not survive
//     that restart. The fixture is
//     deliberately the StatefulSet/PVC one (not a crashloop Deployment):
//     the canonical approval policy classifies StatefulSet as a sensitive
//     resource and ALWAYS requires human approval (helpers.ts's
//     assertApprovalGateReachable doc; approval-gate.spec.ts's approve
//     path), which makes the AU-3 anchor below — a real human approval
//     decision with the acting-user lineage — deterministic rather than
//     policy-dependent (production crashloop targets can auto-approve).
//   - Both matrix topologies (local and fleet) run the audit read: the
//     contract has no fleet-only gate, so no test here is mode-gated. The
//     whole file IS gated to this disposable lane (LIVE_E2E_SETUP_MANIFEST,
//     set only by e2e-live.yml): the preserved fullpipeline/Dex harness and
//     the v15 OpenShift lane share testDir e2e/live and stage neither the
//     personality RBAC above — the deny persona cannot exist there.
//   - Paging surface: the live containers always read limit=200
//     (audit-live.tsx), and a real remediation's correlation carries fewer
//     events than that, so the honest UI render is a single terminal page
//     ("Load more events" present exactly when the wire says has_more).
//     The cursor/limit/has_more/partial mechanics are additionally
//     exercised API-level through the same browser session and same-origin
//     proxy (limit=1 → next_cursor → page 2), and an event from that LATER
//     page is resolved by deep-linking the deployed AuditEventLiveScreen
//     (the cursor-following resolution path) and returned from via the real
//     Back link with the correlation preserved.
//   - Drift staging is NOT feasible on this substrate: real drift requires
//     audit events to be appended to the same correlation while a paged
//     read is in flight, and nothing legitimately appends to a completed
//     correlation (fabricating audit records into the chain-hashed
//     DataStorage store is out of the question on an honesty-first lane).
//     This suite pins the drift-FREE invariant instead: the paging total is
//     identical across the API-level cursor pages. The never-append-a-
//     drifted-page behavior is pinned by audit-live.test.tsx (unit) and
//     audit.production.spec.ts (mocked wire) and needs no live restatement.
//   - Audit-event persistence is asynchronous (DataStorage flush); a read
//     raced against the flush honestly returns the typed 404. The poll
//     below resubmits through the screen's REAL user-initiated affordance
//     (the Read lifecycle button — AU-9 allows no automatic retry) on the
//     same 5s cadence as the #215 lane's bounded waits.

/** The disposable Kind lane marker: only e2e-live.yml exports the sanitized
 * setup manifest, so every other harness sharing testDir ./e2e/live (the
 * preserved fullpipeline/Dex config, the v15 OpenShift lanes) skips this
 * file instead of running it against a stack that stages neither this
 * suite's fixture namespace, the sre persona audit grant, nor the deny
 * persona realm. */
const disposableKindLane = process.env.LIVE_E2E_SETUP_MANIFEST !== undefined
  && process.env.LIVE_E2E_SETUP_MANIFEST !== "";

/** The deny persona: reader-user holds only the remediation-case reader
 * grants, so AF's per-request SAR denies kubernaut_get_audit_trail
 * fail-closed. Gated on the Keycloak lane marker exactly like the #215
 * precedent (always set where CI runs this file). Persona independence
 * (#444): the deny password never falls back to the sre OWNER persona's
 * LIVE_E2E_KEYCLOAK_PASSWORD — a drifted LIVE_E2E_DENY_PASSWORD must fail
 * loud at token mint (reader-user + the owner's password → 401), never
 * silently borrow the owner persona's credential (AC-6). */
const denyUsername = process.env.LIVE_E2E_DENY_USERNAME ?? "reader-user";
const denyPassword = process.env.LIVE_E2E_DENY_PASSWORD ?? "password";

/** The contract path under test. */
const LIFECYCLE_PATH = "/api/v1/console/audit/lifecycle";

/** The frozen upstream phase-grouping vocabulary (kubernaut
 * pkg/apifrontend/lifecyclephase/phase.go / audit_phase_mapping.go),
 * replicated here so a drifted vocabulary fails this suite loudly. */
const CANONICAL_PHASES = [
  "Signal Processing",
  "Triage",
  "RR Creation",
  "Investigation",
  "Workflow Discovery",
  "Approval",
  "Execution",
  "Effectiveness",
  "Other",
] as const;

/** Dedicated statefulset-pvc fixture (fixtures.list): a real `kv-store`
 * StatefulSet with one replica Pending on a deliberately broken
 * StorageClass — the same target contract as approval-gate.spec.ts's
 * approve path, in its own per-run namespace. The canonical approval
 * policy classifies StatefulSet as a sensitive resource and ALWAYS
 * requires human approval, making the suite's AU-3 anchor deterministic. */
const TARGET = statefulsetPvcFailureTarget(fixtureNamespace("console-e2e-audit-lifecycle"));

/** The persona whose approval decision the AU-3 anchor attributes: the
 * lane's logged-in sre-user session (local-auth.setup), the same identity
 * that drives this suite's own Approve click. */
const expectedApprovingUsername = process.env.LIVE_E2E_KEYCLOAK_USERNAME ?? "sre-user";

/**
 * Resolves this suite's audit correlation ID (the RR name of the
 * remediation the seeding test drove to completion) from the cluster's
 * ground truth — never from module state. Playwright quarantines the
 * worker process after a test failure, so a later test in this file can
 * run in a fresh process where any module-level capture would be reset;
 * a lifecycle read built on that reset value would send
 * `correlation_id=` — a supplied-but-empty value the ratified audit
 * contract (kubernaut#2825 D2, vendored oas/) correctly rejects with 400
 * — and the old correlationId="" guards converted the same reset into
 * unallowlisted skips. This is not hypothetical: run 49036569198
 * (console 0d5a50f, kubernaut f090a2e36) shows the reconstructs test
 * failing at its AU-3 assertion in worker index 2, the cursor test
 * starting ten seconds later in a fresh worker index 3 and sending
 * `?correlation_id=&limit=1` (400, the console proxy access log records
 * it), with the deny and unknown-correlation tests skipping in worker 4.
 * The RR outlives every worker process, so each test re-derives the
 * correlation from the same kubectl-backed ground truth the suite's
 * other assertions use. If the seeding test did not complete (the
 * approval-journey dependency of #225 phase B), this fails loudly
 * instead of sending an illegal request or skipping.
 */
async function resolveAuditedCorrelationId(): Promise<string> {
  let request: ReturnType<typeof getRemediationRequestForTarget> = null;
  await expect
    .poll(
      () => {
        request = getRemediationRequestForTarget(TARGET.namespace);
        return request !== null && request.phase === "Completed" && request.outcome === "Remediated";
      },
      {
        timeout: 60_000,
        intervals: [5_000],
        message:
          "this suite's seeding test must have completed its remediation (a real investigation, human approval, execution and verification) before any dependent audit read — if it failed, the approval-journey dependency belongs to #225's phase-B triage, never to a spec-side workaround",
      },
    )
    .toBe(true);
  // The poll bounds the honest transients (the RR exists from decision
  // time; the terminal phase may still be settling). A terminal-but-failed
  // remediation must fail loudly here, not downstream as a confusing 404.
  expect(
    request!.outcome,
    `the seeded remediation must complete successfully for its lifecycle to be reconstructable: ${request!.phase}/${request!.outcome}`,
  ).toBe("Remediated");
  return request!.name;
}

/** One bounded page of the real lifecycle, read through the same browser
 * session and same-origin proxy AF path (the SAR runs per request). The
 * correlation is always the resolver's cluster-grounded value: the ratified
 * contract rejects supplied-but-empty query values (kubernaut#2825 D2), so
 * the helper refuses to build such a request and fails with a named cause
 * instead of ever sending it. The parsed body is returned so the callers'
 * failure messages can name the response's issuer, not just its status. */
async function requestLifecyclePage(
  page: Page,
  correlationId: string,
  query: { limit?: number; cursor?: string },
): Promise<{ status: number; body: Record<string, unknown> | null }> {
  expect(
    correlationId,
    "the correlation ID must be resolved from the cluster ground truth before any lifecycle page read (see resolveAuditedCorrelationId)",
  ).not.toBe("");
  const params = new URLSearchParams({ correlation_id: correlationId });
  if (query.limit !== undefined) params.set("limit", String(query.limit));
  if (query.cursor !== undefined) params.set("cursor", query.cursor);
  const response = await page.request.get(`${LIFECYCLE_PATH}?${params.toString()}`);
  // A non-JSON body (proxy error page) stays null: only a typed JSON
  // envelope can satisfy the callers' assertions.
  const body = (await response.json().catch(() => null)) as Record<string, unknown> | null;
  return { status: response.status(), body };
}

/**
 * CodeRabbit #449 review (Minor architecture finding): the PROVIDER-TO-
 * CONSOLE COMPATIBILITY CHECK. The Console's #429 fold makes every
 * whitespace-only REQUIRED field fail the whole page closed (the trim-gate
 * family decision non-empty-string.ts names, RED-pinned by
 * UT-CONSOLE-429-AUD-101) — stricter than the pinned AF schema, which
 * permits a blank action/outcome. A served record violating the nonblank
 * contract would render the whole correlation "unavailable" to authorized
 * auditors (fail-closed integrity, by design). This check surfaces the
 * INCOMPATIBILITY IN THE LANE — before rollout — instead of as a user-
 * visible unavailable: it asserts every served record (newly projected or
 * retained, across the multipage walk) satisfies exactly the contract the
 * Console's adapter enforces, so AF projection drift fails here by name.
 *
 * The contract asserted (audit-adapter.ts mapEvent/mapPage): page state,
 * correlation_id, case_id; per event id, time, action, outcome, actor.name
 * — each a non-whitespace string. Control objectives: FedRAMP AU-2/AU-3
 * (audit evidence reaches authorized auditors or the incompatibility is
 * named loudly), SI-10 (input validation at the adapter gate).
 */
function expectNonblankAuditProjection(body: Record<string, unknown>, context: string): void {
  const nonblank = (value: unknown, field: string, at: string): void => {
    // The SAME predicate the Console applies (nonEmptyString: trim-gated,
    // never a blank string) — a shared contract, asserted from the
    // provider's side of the boundary.
    expect(
      typeof value === "string" && value.trim().length > 0,
      `${context}: ${at}.${field} is whitespace-only — the AF projection violates the Console's nonblank contract and the whole page would fail closed for authorized auditors (CodeRabbit #449 compat check)`,
    ).toBe(true);
  };
  nonblank(body.state, "state", "page");
  nonblank(body.correlation_id, "correlation_id", "page");
  nonblank(body.case_id, "case_id", "page");
  const events = body.events;
  // Exact parity with mapPage: a non-array events value is the adapter's
  // "malformed page" rejection — the lane must fail the same body, not
  // pass it silently (OCR round on the #449 review batch).
  expect(Array.isArray(events), `${context}: events is not an array — the adapter rejects this body as a malformed page`).toBe(true);
  (events as unknown[]).forEach((event, index) => {
    // Exact parity with mapEvent (OCR rounds on the #449 review batch): a
    // truthy NON-OBJECT element (string/number) must FAIL here exactly as
    // the adapter's dereference fails the page — toBeTruthy would pass it.
    const eventIsObject = typeof event === "object" && event !== null;
    expect(
      eventIsObject,
      `${context}: events[${index}] is not an object — the adapter rejects this body as a malformed event`,
    ).toBe(true);
    if (!eventIsObject) return;
    const at = `events[${index}]`;
    const record = event as Record<string, unknown>;
    nonblank(record.id, "id", at);
    // Exact parity with mapEvent's identity gate (OCR round on the #449
    // review batch): validAuditEventReference generalizes
    // validRouteParameter (routes.ts) — the event id must not be a bare
    // dot segment, or the adapter fails the whole page closed as a
    // malformed event. Inlined (not imported) so the lane's compile graph
    // stays browser-side: the spec imports no ui-core modules.
    expect(
      record.id !== "." && record.id !== "..",
      `${context}: ${at}.id is a bare dot segment — the adapter rejects this record as a malformed event (validAuditEventReference)`,
    ).toBe(true);
    nonblank(record.time, "time", at);
    nonblank(record.action, "action", at);
    nonblank(record.outcome, "outcome", at);
    const actor = record.actor;
    // The SAME non-object parity rule for the actor: a truthy non-object
    // actor (string/number) fails here as the adapter's dereference does.
    const actorIsObject = typeof actor === "object" && actor !== null;
    expect(
      actorIsObject,
      `${context}: ${at}.actor is not an object — the adapter rejects this record as a malformed actor`,
    ).toBe(true);
    if (!actorIsObject) return;
    nonblank((actor as Record<string, unknown>).name, "actor.name", at);
    // Exact parity with mapEvent's malformed-actor rejection: the kind
    // must be one of the two typed values (an object with only a name
    // passes the name check but fails the whole page at the adapter).
    const kind = (actor as Record<string, unknown>).kind;
    expect(
      kind === "human" || kind === "service",
      `${context}: ${at}.actor.kind is "${String(kind)}" — the adapter rejects this record as a malformed actor`,
    ).toBe(true);
  });
}

/** The audit trail read panel: the state-bearing element of the /audit list
 * screen (audit-screen.tsx renders .kn-foundation-read inside the
 * data-audit-screen section). */
const readPanel = (page: Page) => page.locator("[data-audit-screen='list'] .kn-foundation-read");
const eventPanel = (page: Page) => page.locator("[data-audit-screen='event'] .kn-foundation-read");

/**
 * Locates one of the page-level provenance fields (Correlation ID / Case ID /
 * Completeness / Retention / Paging) on the LIST screen. These labels are
 * shared: the same "Correlation ID: <rr>" / "Case ID: <case>" strings also
 * render once per event inside every `li` (mapEvent stamps each event with
 * the page's correlation/case), so a document-wide getByText is a strict-mode
 * multi-match. The page-level fields are direct <p> children of the read
 * panel (event fields are nested inside li), which is the exact scope.
 */
const pageField = (page: Page, text: string) => readPanel(page).locator(":scope > p", { hasText: text });

/**
 * Waits until the audit trail list read settles on `expected` — one bounded
 * poll, never Playwright's default 5s window. Two honest transients are
 * waited through, never accepted:
 *
 * - Audit-event persistence is asynchronous: a read raced against the
 *   DataStorage flush legitimately returns the typed 404 (state missing).
 *   AU-9 forbids automatic retry, so the poll drives the screen's REAL
 *   user-initiated affordance — the Read lifecycle button — at most once per
 *   5s interval, keeping every read an explicit, audited read attempt.
 * - Before App-level session verification completes, ConsoleApp withholds
 *   the host adapter and the route renders the honest not-live-ready screen
 *   (no .kn-foundation-read at all); the poll waits for the live container
 *   to mount rather than treating that transient as a terminal state.
 */
async function waitForTrailReadState(
  page: Page,
  expected: "ready" | "partial" | "forbidden" | "missing",
  options: { resubmit?: boolean } = {},
): Promise<void> {
  const { resubmit = expected === "ready" } = options;
  await expect
    .poll(
      async () => {
        const panel = readPanel(page);
        if (!(await panel.count())) return "not-mounted";
        const state = await panel.getAttribute("data-read-state");
        if (state === expected) return state;
        // A race against the audit flush fails closed as missing: the honest
        // recovery is the user-initiated resubmit (each read is itself an
        // audited read attempt — do not burst).
        if (resubmit && state === "missing") {
          const readButton = page.getByRole("button", { name: "Read lifecycle" });
          if (await readButton.isVisible().catch(() => false)) {
            await readButton.click().catch(() => {});
          }
        }
        return state ?? "none";
      },
      { timeout: 150_000, intervals: [5_000] },
    )
    .toBe(expected);
}

test.describe("Audit lifecycle live read (#214)", () => {
  // The whole file belongs to the disposable Kind lane only (see the
  // disposableKindLane comment). Where CI runs this lane the marker is
  // always set, so this never skips there and the skip-allowlist gate stays
  // untouched — an unexpected skip elsewhere must fail loudly.
  test.skip(
    !disposableKindLane,
    "the audit live read requires the disposable Kind lane's seeded stack (this spec drives its own real remediation; the preserved Dex harness and the v15 OpenShift lanes stage neither its fixture nor its personas)",
  );

  // See startPeriodicScreenshots' doc comment (helpers.ts) — the suite's
  // own screenshot config is all on-failure only, so a passing run would
  // otherwise leave zero visual record to sanity-check against.
  let stopScreenshots: () => void = () => {};
  test.beforeEach(async ({ page }, testInfo) => {
    stopScreenshots = startPeriodicScreenshots(page, testInfo.title.replace(/[^a-z0-9]+/gi, "-").toLowerCase());
  });
  test.afterEach(() => {
    stopScreenshots();
  });

  test("seeds a real remediation lifecycle and captures its correlation ID", async ({ page }) => {
    // This test stages the shared correlation under test: a REAL
    // remediation — investigation, human approval, execution, verification
    // — against the real stack on the dedicated statefulset-pvc fixture.
    // Every later test in this file reads the audit trail of this event
    // chain.
    await openConsole(page);
    await sendChatMessage(page, statefulsetPvcFailureInvestigateMessage(TARGET));

    await test.step("real KubernautAgent investigation completes", async () => {
      await waitForInvestigationSummaryOrFailure(page);
    });

    await test.step("workflow is selected and approved by the human persona", async () => {
      // The Approve click below is the AU-3 anchor asserted later: it is a
      // real human decision by the logged-in sre-user identity, audited
      // with a human actor and the acting user lineage. The canonical
      // approval policy classifies StatefulSet as a sensitive resource and
      // always requires approval (approval-gate.spec.ts's approve path is
      // the established contract), so a missing gate here is a policy or
      // fixture regression — fail loudly instead of surfacing ten minutes
      // later as a missing Approval group in the audit assertions.
      await clickExecuteWorkflow(page, STATEFULSET_PVC_WORKFLOW);
      const requested = await assertApprovalGateReachable(page);
      expect(requested, "StatefulSet is a sensitive resource under the canonical policy and must reach AwaitingApproval; an auto-approved run is a policy or fixture regression").toBe(true);
      await page.getByRole("button", { name: "Approve" }).click();
    });

    await test.step("real Job-based execution reaches the terminal phases", async () => {
      // Same tolerant intermediate phase as approval-gate's approve path:
      // by the time the approval is recorded the workflow may already be
      // Executing or past it.
      await expect(page.locator(".kn-phase-label")).toHaveText(/Executing|Verifying|Complete/, {
        timeout: REAL_EXECUTION_TIMEOUT_MS,
      });
    });

    await test.step("real stabilization window completes with a successful terminal phase", async () => {
      await expect(page.locator(".kn-phase-label")).toHaveText("Complete", {
        timeout: REAL_VERIFICATION_TIMEOUT_MS,
      });
      assertStatefulSetPvcFailureWasRemediated(TARGET.namespace);
    });

    await test.step("the RemediationRequest's name is captured as the audit correlation ID", async () => {
      // DD-AF-019 / #2772: RR.Name IS the audit correlation id. The RR
      // object exists from decision time; poll only for the backend state
      // to be reliably present for the kubectl-backed helper. Later tests
      // in this file re-derive this same name from the cluster ground
      // truth (resolveAuditedCorrelationId) instead of trusting module
      // state — see that helper's doc comment for why.
      let request: ReturnType<typeof getRemediationRequestForTarget> = null;
      await expect
        .poll(async () => {
          request = getRemediationRequestForTarget(TARGET.namespace);
          return request !== null;
        }, { timeout: 60_000, intervals: [5_000] })
        .toBe(true);
      const correlationId = request!.name;
      expect(correlationId.length, "the RR name is a non-empty correlation ID").toBeGreaterThan(0);
      // The terminal phase must be the successful one — a failed
      // remediation would still leave an audit trail, but the acceptance
      // criteria's lifecycle (through Effectiveness) assumes success.
      expect(request!.outcome, `the seeded remediation must complete successfully: ${request!.phase}/${request!.outcome}`).toBe("Remediated");
    });
  });

  test("reconstructs the lifecycle by correlation ID with canonical phases, typed attribution and verbatim provenance (authorized persona)", async ({ page }) => {
    // Cluster-grounded correlation: resilient to the worker-quarantine
    // reset (see resolveAuditedCorrelationId).
    const correlationId = await resolveAuditedCorrelationId();
    // Deep-linked URL-owned read: the URL's correlation is authoritative and
    // the read is effect-driven (audit-live.tsx).
    await page.goto(`/audit?correlation=${encodeURIComponent(correlationId)}`);
    await waitForTrailReadState(page, "ready");

    // Deterministic wire capture for the verbatim-provenance assertions:
    // resubmit once through the screen's real affordance and take THIS
    // read's envelope — the revision guard makes it the read the DOM
    // renders, so wire and DOM cannot drift between capture and assertion
    // (a passive page.on("response") listener would race response.json()
    // against React's render).
    const settled = page.waitForResponse(
      (response) => new URL(response.url()).pathname === LIFECYCLE_PATH && response.status() === 200,
      { timeout: 150_000 },
    ).catch(() => null);
    await page.getByRole("button", { name: "Read lifecycle" }).click();
    // Wait for THIS click's response before trusting the panel again —
    // not for a sampled transient loading state (a fast response can clear
    // it between poll samples, audit-live.tsx has no minimum loading
    // duration). The resubmitted read supersedes any earlier one (the
    // revision guard), so once its envelope has arrived, the next settled
    // ready render is this read's own — wire and DOM cannot drift.
    const settledResponse = await settled;
    await waitForTrailReadState(page, "ready", { resubmit: false });
    expect(settledResponse, "the settled trail read must be a real 200 envelope").not.toBeNull();
    const wireBody = (await settledResponse!.json().catch(() => null)) as
      | {
          state?: string; correlation_id?: string; case_id?: string; completeness?: string; truncated?: boolean;
          retention?: { min_retention_days?: number; has_legal_hold?: boolean };
          paging?: { total?: number; limit?: number; has_more?: boolean };
          events?: Array<{ id?: string; time?: string; phase?: string; actor?: { kind?: string; name?: string }; acting_user?: string }>;
        }
      | null;
    expect(wireBody, "the settled trail read must be typed JSON").not.toBeNull();
    const wire = wireBody!;
    const events = wire.events ?? [];
    const total = wire.paging?.total;
    expect(wire.state, "the settled page state is a data-bearing one (the contract emits success|empty|partial; the read here carries events)").toMatch(/success|partial/);
    expect(wire.correlation_id).toBe(correlationId);
    expect(wire.case_id, "the page carries the resolved case id").toBeTruthy();
    expect(typeof total).toBe("number");
    expect(events.length, "every event of the correlation fits the terminal page (a real remediation is far below the 200 limit)").toBe(total);
    // CodeRabbit #449 compat check: the served projection satisfies the
    // Console's nonblank contract — a blank required field would fail the
    // whole page closed at the adapter (UT-CONSOLE-429-AUD-101), so the
    // incompatibility must fail HERE, naming the field.
    expectNonblankAuditProjection(wire as unknown as Record<string, unknown>, "the settled terminal page");

    // The reconstructed record renders verbatim: correlation and case echo
    // the wire, and the provenance strings are the adapter's honest
    // derivation from the typed fields — never synthesized. The Correlation
    // ID / Case ID lookups go through pageField(): those two labels also
    // render per event inside every li, so a document-wide getByText would
    // be a strict-mode multi-match.
    await expect(pageField(page, `Correlation ID: ${correlationId}`)).toBeVisible();
    await expect(pageField(page, `Case ID: ${wire.case_id ?? ""}`)).toBeVisible();
    const expectedCompleteness = wire.truncated === true ? `${wire.completeness ?? "Unknown"} (truncated)` : (wire.completeness ?? "Unknown");
    await expect(page.getByText(`Completeness: ${expectedCompleteness}`, { exact: true })).toBeVisible();
    const retention = wire.retention;
    const expectedRetention = retention && typeof retention.min_retention_days === "number"
      ? `Minimum ${retention.min_retention_days} days${retention.has_legal_hold === true ? ", legal hold" : ""}`
      : retention?.has_legal_hold === true ? "Legal hold" : "Unknown";
    await expect(page.getByText(`Retention: ${expectedRetention}`, { exact: true })).toBeVisible();
    const expectedPaging = `${total} event${total === 1 ? "" : "s"} on record${wire.paging?.has_more === true ? ", more pages available" : ""}`;
    await expect(page.getByText(`Paging: ${expectedPaging}`, { exact: true })).toBeVisible();

    // Honest terminal page (SI-10): the continuation affordance exists
    // exactly when the wire says more pages remain. On this lane's real
    // remediation the page is terminal, so the visible branch is
    // dead-by-construction here (the containers read limit=200 and a real
    // correlation stays far below it); only a correlation exceeding 200
    // events can exercise it, in which case this assertion is already the
    // honest gate.
    const loadMore = page.getByRole("button", { name: "Load more events" });
    if (wire.paging?.has_more === true) {
      await expect(loadMore).toBeVisible();
    } else {
      await expect(loadMore).toHaveCount(0);
    }

    // Phase groups: canonical vocabulary only, never an invented phase
    // name (BR-AUDIT-005). Every phase heading must be one of the frozen
    // upstream groupings.
    const phaseHeadings = page.locator(".kn-audit-phase > h2");
    const phaseCount = await phaseHeadings.count();
    expect(phaseCount, "at least one phase group renders").toBeGreaterThan(0);
    for (let index = 0; index < phaseCount; index += 1) {
      const phase = await phaseHeadings.nth(index).textContent();
      expect(CANONICAL_PHASES as readonly string[]).toContain(phase);
    }

    // Every rendered event is a wire event, exactly once (CC7.2): the
    // rendered Event ID multiset equals the wire's.
    const renderedEventIds = await page.locator("[data-audit-screen='list'] li").evaluateAll(
      (items) => {
        const ids: string[] = [];
        for (const item of items) {
          const field = Array.from(item.querySelectorAll("p")).find((p) => p.textContent?.startsWith("Event ID: "));
          if (field?.textContent) ids.push(field.textContent.slice("Event ID: ".length));
        }
        return ids;
      },
    );
    expect(renderedEventIds.sort()).toEqual(events.map((event) => event.id ?? "").sort());

    // Newest-first within every phase group (screen-contracts.md): the
    // screen sorts each group with localeCompare on the raw RFC 3339
    // strings (audit-phases.ts), so THIS is what the spec pins —
    // lexicographically non-increasing Time values in DOM order, the exact
    // shipped order, not a re-derivation through Date.parse. (Known edge,
    // kept faithful to the product: Go RFC3339Nano trims trailing
    // fractional-second zeros, so "…:00Z" vs "…:00.5Z" can sort
    // lexicographically opposite to chronological order within one
    // second; the product's documented newest-first contract itself is a
    // string sort, so the spec asserts that and nothing weaker or
    // stronger.)
    const groups = page.locator(".kn-audit-phase");
    const groupCount = await groups.count();
    for (let index = 0; index < groupCount; index += 1) {
      const times = await groups.nth(index).locator("li").evaluateAll((items) =>
        items.flatMap((item) => {
          const field = Array.from(item.querySelectorAll("p")).find((p) => p.textContent?.startsWith("Time: "));
          return field?.textContent ? [field.textContent.slice("Time: ".length)] : [];
        }),
      );
      for (let position = 1; position < times.length; position += 1) {
        expect(
          times[position - 1].localeCompare(times[position]),
          `newest-first (lexicographic, mirroring audit-phases.ts) violation in phase group: ${times.join(", ")}`,
        ).toBeGreaterThanOrEqual(0);
      }
    }

    // AU-3 anchor, aligned to the RATIFIED contract (vendored
    // oas/apifrontend-v1.yaml, audit/lifecycle route description): an
    // actor.kind=human event means actor.name IS the real acting user
    // identity; the acting_user payload lineage takes precedence only when
    // both are present, and is ADDITIONALLY set for service actors acting
    // on a human's behalf. A real human approval decision therefore
    // guarantees the acting identity on the actor field — it does not
    // promise a populated acting_user lineage on that same event: run
    // 49036569198's settled wire rendered the Approval group's `approved`
    // event as Actor kind: human / Actor: sre-user / Acting user: Unknown,
    // exactly as the contract allows, while the delegated
    // `approval_decided` service event recorded Acting user: sre-user.
    // The old combined filter demanded more than the contract guarantees
    // and failed deterministically at every post-ratification pin.
    const approvalGroup = page.locator(".kn-audit-phase", { has: page.locator("h2", { hasText: "Approval" }) });
    await expect(approvalGroup, "the Approval phase group of this suite's own approval renders").toBeVisible();
    const humanApproval = approvalGroup
      .locator("li")
      .filter({ hasText: "Actor kind: human" })
      .first();
    await expect(humanApproval, "an approval decision renders with a human actor (AU-3: the decision is attributable to the acting human)").toBeVisible();
    // Exact text, never a substring accept: the actor field IS the acting
    // identity the contract guarantees for a human-kind decision, so it
    // must equal this lane's approving persona exactly (CodeRabbit #327:
    // toContainText would accept any identity merely containing the
    // username).
    await expect(humanApproval.getByText(/^Actor: /)).toHaveText(`Actor: ${expectedApprovingUsername}`);
    // The acting-user lineage renders as its OWN field, never merged into
    // the actor identity: the delegated approval decision — a service
    // actor acting on the human's behalf — records the acting user the
    // ratified contract promises. The row is anchored to the approval
    // DECISION itself (its wire action, per run 49036569198's settled
    // record), not to any service event that happens to carry the
    // persona; the field then has to equal the persona exactly.
    // Scoped to the reconstructed record, not the Approval group: the
    // phase vocabulary is frozen upstream and the delegated
    // `approval_decided` event groups under "Other".
    const delegatedDecision = page.locator("[data-audit-screen='list'] li")
      .filter({ hasText: "Action: approval_decided" })
      .filter({ hasText: "Actor kind: service" })
      .first();
    await expect(
      delegatedDecision,
      "the delegated approval decision renders the recorded acting-user lineage as a separate field (AU-3)",
    ).toBeVisible();
    await expect(delegatedDecision.getByText(/^Acting user: /)).toHaveText(`Acting user: ${expectedApprovingUsername}`);

    // AU-9: strictly read-only surface — no write/delete/edit/clear/export
    // affordance anywhere on the audit screens, and no raw event payload
    // viewer even though the wire events carry sanitized fields only.
    const auditScreen = page.locator("[data-audit-screen]");
    await expect(auditScreen.getByRole("button", { name: /Delete|Edit|Clear|Export|Download|Purge/i })).toHaveCount(0);
    await expect(page.getByText(/event_data/i)).toHaveCount(0);

    // Typed fields render per event (the adapter's allowlisted projection
    // only): spot-check the approval event carries the attribution triad.
    await expect(humanApproval.getByText(/^Action: /)).toBeVisible();
    await expect(humanApproval.getByText(/^Outcome: /)).toBeVisible();
  });

  test("resolves an event from a later page through the real cursor and returns with the correlation preserved", async ({ page }) => {
    // Paging mechanics against the real service, through the same browser
    // session and same-origin proxy (the SAR runs per request): read the
    // correlation at limit=1 so the trail spans multiple pages, walk the
    // real opaque cursor, and prove the drift-free invariant — the total is
    // identical across the pages of one correlation. limit=1 is legal on
    // the ratified contract (audit/lifecycle bounds are 1..200); the old
    // run-3 400 here was the supplied-but-empty correlation (D2), not the
    // limit — see resolveAuditedCorrelationId.
    const correlationId = await resolveAuditedCorrelationId();
    const first = await requestLifecyclePage(page, correlationId, { limit: 1 });
    expect(first.status, `the authorized first page read must be a 200 (got ${first.status}: ${JSON.stringify(first.body)})`).toBe(200);
    expect(first.body, "the authorized first page read must be typed JSON").not.toBeNull();
    const firstBody = first.body as { state?: string; events?: Array<{ id?: string }>; paging?: { total?: number; has_more?: boolean; next_cursor?: string } };
    expect(["success", "partial", "empty"]).toContain(firstBody.state);
    const total = firstBody.paging?.total;
    expect(typeof total).toBe("number");
    expect(total as number, "a full remediation lifecycle carries at least two audit events").toBeGreaterThanOrEqual(2);
    expect(firstBody.paging?.has_more).toBe(true);
    const cursor = firstBody.paging?.next_cursor;
    expect(cursor, "a has_more page carries the opaque continuation cursor").toBeTruthy();
    expect(firstBody.events?.length).toBe(1);
    const firstPageEventId = firstBody.events?.[0]?.id ?? "";
    // CodeRabbit #449 compat check (multipage arm): every RETAINED record
    // the walk reaches satisfies the Console's nonblank contract — a blank
    // required field on ANY page would fail that page closed at the
    // adapter, so the incompatibility must fail HERE, naming the field and
    // the page, before any user sees an unavailable trail.
    expectNonblankAuditProjection(first.body!, "the multipage walk's first page");

    const second = await requestLifecyclePage(page, correlationId, { limit: 1, cursor });
    expect(second.status, `the cursor continuation read must be a 200 (got ${second.status}: ${JSON.stringify(second.body)})`).toBe(200);
    expect(second.body, "the cursor continuation read must be typed JSON").not.toBeNull();
    const secondBody = second.body as { state?: string; correlation_id?: string; events?: Array<{ id?: string }>; paging?: { total?: number; has_more?: boolean } };
    expect(["success", "partial"]).toContain(secondBody.state);
    expect(secondBody.paging?.total, "the drift-free invariant: the total is identical across cursor pages of the same correlation").toBe(total);
    const laterPageEventId = secondBody.events?.[0]?.id ?? "";
    expect(laterPageEventId, "the later page resolves a distinct event").not.toBe(firstPageEventId);
    // The same compat check on the LATER page: valid sibling events must
    // remain reachable AND contract-clean across the cursor boundary (a
    // blank field on page 2 would strand page 1's retry cursor at the
    // adapter's whole-page rejection).
    expectNonblankAuditProjection(second.body!, "the multipage walk's second page");

    // Drill into the LATER-page event through the deployed cursor-following
    // screen: the deep link makes AuditEventLiveScreen resolve the exact
    // event for the scoped correlation through the real read (a wrong event
    // or a borrowed record's content must never render).
    await page.goto(`/audit/events/${encodeURIComponent(laterPageEventId)}?correlation=${encodeURIComponent(correlationId)}`);
    await expect
      .poll(async () => eventPanel(page).getAttribute("data-read-state"), { timeout: 60_000 })
      .toMatch(/ready|partial/);
    await expect(page.getByRole("heading", { name: "Audit event", level: 1 })).toBeVisible();
    await expect(page.getByText(`Event ID: ${laterPageEventId}`, { exact: true })).toBeVisible();
    await expect(page.getByText(`Correlation ID: ${correlationId}`, { exact: true })).toBeVisible();
    await expect(page.getByText(`Event ID: ${firstPageEventId}`, { exact: true })).toHaveCount(0);
    await expect(eventPanel(page).getByText(/^Actor kind: /)).toBeVisible();
    await expect(eventPanel(page).getByText(/^Outcome: /)).toBeVisible();

    // Back to the scoped list through the screen's own affordance: the
    // href preserves the correlation (formatConsoleRoute keeps the query),
    // and the URL-owned read re-renders the same scoped trail.
    const back = page.getByRole("link", { name: "Back to audit trail" });
    await expect(back).toHaveAttribute("href", `/audit?correlation=${encodeURIComponent(correlationId)}`);
    await back.click();
    await expect(page).toHaveURL(new RegExp(`/audit\\?correlation=${correlationId.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`));
    await waitForTrailReadState(page, "ready");
    // pageField for the shared Correlation ID label (it renders per-event
    // too on this list screen — see pageField's doc comment).
    await expect(pageField(page, `Correlation ID: ${correlationId}`)).toBeVisible();
    await expect(page.getByText(`Event ID: ${laterPageEventId}`, { exact: true })).toBeVisible();
  });

  test("renders the server-authoritative 403 as Access denied for a persona without the audit grant", async ({ browser }) => {
    // Gate this to the Keycloak-provisioned lanes exactly like the #215
    // precedent (the workflow exports LIVE_E2E_KEYCLOAK_USERNAME at job
    // level, so this never skips where CI runs).
    test.skip(
      !process.env.LIVE_E2E_KEYCLOAK_USERNAME,
      "the deny persona requires the Keycloak-provisioned disposable lane (the preserved Dex harness and the v15 OpenShift lane stage no reader-user realm)",
    );

    // reader-user (console-remediation-reader) holds only the remediation-
    // case reader grants, so AF's per-request SAR denies
    // kubernaut_get_audit_trail: the typed 403 {state: forbidden} envelope
    // is the authority (AC-6) and the presentation never bypasses it.
    // The correlation is re-derived from the cluster (not module state):
    // this test must still run after an earlier failure quarantines the
    // worker — the old correlationId=="" skip was itself an unallowlisted
    // skip.
    const correlationId = await resolveAuditedCorrelationId();

    const baseURL = process.env.LIVE_E2E_CONSOLE_URL ?? (process.env.CI ? "" : "https://kubernaut-console.local:8843");
    // Empty storageState override (issue #306 / the #215 and #217
    // precedents): a manual browser.newContext() inherits use.storageState
    // — the logged-in sre session, which HOLDS the audit grant — and the
    // "deny" journey would then silently resolve to the authorized
    // identity and render ready instead of forbidden. The empty override
    // guarantees the context starts unauthenticated and the Keycloak login
    // form is really reached. This test never executed before (run
    // 49036569198 skipped it via the old module-state guard), so without
    // the override its first real run would fail on the inherited session.
    const context = await browser.newContext({
      baseURL,
      ignoreHTTPSErrors: process.env.LIVE_E2E_IGNORE_HTTPS_ERRORS === "true" || !process.env.CI,
      storageState: { cookies: [], origins: [] },
    });
    try {
      const freshPage = await context.newPage();

      // This test drives freshPage, not the worker's default `page` (the
      // deny persona needs a fresh unauthenticated context), so the suite's
      // beforeEach screenshot hook would record only a blank tab here —
      // start the periodic screenshots on the page the journey actually
      // uses (the interactive Keycloak login is where visual state matters
      // most on this lane).
      const stopDenyScreenshots = startPeriodicScreenshots(
        freshPage,
        `audit-lifecycle-deny-${correlationId.replace(/[^a-z0-9]+/gi, "-").toLowerCase()}`,
      );
      try {
        // Wire proof of the typed denial (presentation cannot distinguish 403
        // from 401 — the adapter maps both to forbidden). Registered before
        // navigation so the oauth2-proxy pre-auth redirect (302, on the same
        // path) can never match; .catch(null) turns the event timeout into a
        // named assertion failure without an unhandled rejection.
        const deny403 = freshPage.waitForResponse(
          (response) => new URL(response.url()).pathname === LIFECYCLE_PATH && response.status() === 403,
          { timeout: 150_000 },
        ).catch(() => null);

        await freshPage.goto(`/audit?correlation=${encodeURIComponent(correlationId)}`);

        // The lane's Keycloak login form (same journey as local-auth.setup):
        // a fresh, unauthenticated browser context must re-authenticate.
        const loginField = freshPage.locator("#username");
        try {
          await loginField.waitFor({ state: "visible", timeout: 30_000 });
          await loginField.fill(denyUsername);
          await freshPage.locator("#password").fill(denyPassword);
          await freshPage.locator("#kc-login").click();
        } catch {
          // The catch stays only as a bounded-wait safety net (a stalled
          // login render), never a legitimate already-authenticated path —
          // with the empty storageState override above there is no
          // inherited session. Fall through; the forbidden assertions
          // below then fail loudly rather than proving the deny persona.
        }

        // Post-login route proof (the #215 precedent): if the login
        // round-trip lands off-route, this fails with a targeted URL
        // message instead of the opaque panel-never-settled timeout.
        await expect(freshPage).toHaveURL(/\/audit/, { timeout: 60_000 });

        await waitForTrailReadState(freshPage, "forbidden", { resubmit: false });
        await expect(freshPage.getByText("Audit trail: Access denied")).toBeVisible();

        // The wire-level denial is a typed 403 forbidden envelope, not a 401
        // or a proxy intercept: the capability denial is genuinely
        // server-side.
        const denial = await deny403;
        expect(denial, "the deny persona's lifecycle read never returned a 403 — expected the typed forbidden envelope").not.toBeNull();
        const denialBody = await (denial as Response).json().catch(() => null);
        expect(denialBody, "the denial envelope must be typed JSON").not.toBeNull();
        expect((denialBody as { state?: string }).state).toBe("forbidden");

        // No audit content whatsoever: the browser never receives records it
        // is not authorized for (server-authoritative withhold on 403). The
        // deny persona can still reach the query form — the read is denied,
        // not the surface — but no lifecycle may render.
        await expect(freshPage.getByText("Query by correlation ID")).toBeVisible();
        await expect(freshPage.locator("[data-audit-screen='list'] li")).toHaveCount(0);
        await expect(freshPage.getByText(/^Correlation ID: /)).toHaveCount(0);
        await expect(freshPage.getByText(/^Actor kind: /)).toHaveCount(0);
      } finally {
        stopDenyScreenshots();
      }
    } finally {
      await context.close();
    }
  });

  test("renders the 404 not_found envelope for an unknown correlation as Missing, never a borrowed record", async ({ page }) => {
    // An unknown correlation: AF's whole-correlation scan fails closed to
    // the typed 404 state-only envelope, which the adapter maps to the
    // fail-closed missing state — never a fallback to another record's
    // events, a partial guess, or fixture data. (The old correlationId
    // skip guard was vestigial — this journey is the contrasting negative
    // against the real correlation and never used module state.)
    const unknown = "no-such-correlation-214-live";
    const notFound404 = page.waitForResponse(
      (response) =>
        new URL(response.url()).pathname === LIFECYCLE_PATH
        && response.url().includes(`correlation_id=${encodeURIComponent(unknown)}`)
        && response.status() === 404,
      { timeout: 60_000 },
    ).catch(() => null);

    await page.goto(`/audit?correlation=${encodeURIComponent(unknown)}`);
    await waitForTrailReadState(page, "missing", { resubmit: false });

    const denial = await notFound404;
    expect(denial, "the unknown correlation read never returned a 404 — expected the typed not_found envelope").not.toBeNull();
    const denialBody = await (denial as Response).json().catch(() => null);
    expect(denialBody, "the not_found envelope must be typed JSON").not.toBeNull();
    expect((denialBody as { state?: string }).state).toBe("not_found");

    await expect(page.getByText("Audit trail: Missing or out of scope")).toBeVisible();
    // No record content: zero events, and never another record's events.
    await expect(page.locator("[data-audit-screen='list'] li")).toHaveCount(0);
    await expect(page.getByText(/^Event ID: /)).toHaveCount(0);
    await expect(page.getByText(/^Actor kind: /)).toHaveCount(0);
    await expect(page.getByText(/Completeness|Retention:|Paging:/)).toHaveCount(0);
    await expect(page).toHaveURL(new RegExp(`/audit\\?correlation=${unknown}$`));
  });
});
