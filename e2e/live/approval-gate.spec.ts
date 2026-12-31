import { test, expect } from "@playwright/test";
import {
  openConsole,
  sendChatMessage,
  waitForInvestigationSummaryOrFailure,
  clickExecuteWorkflow,
  assertApprovalGateReachable,
  REAL_EXECUTION_TIMEOUT_MS,
  oomkillTarget,
  oomkillInvestigateMessage,
  statefulsetPvcFailureTarget,
  statefulsetPvcFailureInvestigateMessage,
  STATEFULSET_PVC_WORKFLOW,
  fixtureNamespace,
  parseMcpResponseBody,
  assertStatefulSetPvcFailureWasRemediated,
  getPersistentVolumeClaimState,
  getWorkflowExecutionNamesForRemediationRequest,
  getRemediationRequestForTarget,
  REAL_VERIFICATION_TIMEOUT_MS,
  startPeriodicScreenshots,
  waitForNoActionButton,
} from "./helpers";

// One dedicated target per test (see helpers.ts's `oomkillTarget` doc
// comment) — the "approve" test actually executes a real remediation
// workflow against its target, so sharing one across approve/decline/dismiss
// would leave later tests investigating a resource whose state a prior test
// already mutated, on top of the session/dedup collision risk.
//
// approve/decline use the upstream StatefulSet/PVC fixture: StatefulSet is a
// sensitive resource under the canonical policy, so approval is required
// regardless of confidence or environment. dismiss never reaches workflow
// selection (see its test below), so it remains on the memory-eater fixture.
//
// The fixture setup retains the upstream production/business labels, but the
// gate does not depend on them: the canonical policy's sensitive-resource
// branch is unconditional for StatefulSet.
// fixtureNamespace() appends LIVE_E2E_NS_SUFFIX (set by
// scripts/setup-fixtures.sh) so repeated fixture-provisioning runs don't
// trip RemediationOrchestrator's own circuit breakers on a stale, previously
// remediated namespace — see fixtureNamespace's doc comment in helpers.ts.
const TARGETS: Record<string, { kind: string; namespace: string; name: string }> = {
  approve: statefulsetPvcFailureTarget(fixtureNamespace("console-e2e-approval")),
  decline: statefulsetPvcFailureTarget(fixtureNamespace("console-e2e-approval-2")),
  dismiss: oomkillTarget(fixtureNamespace("console-e2e-approval-3")),
};

function targetForTest(title: string) {
  if (title.startsWith("approve path")) return TARGETS.approve;
  if (title.startsWith("decline path")) return TARGETS.decline;
  if (title.startsWith("dismiss path")) return TARGETS.dismiss;
  throw new Error(`No dedicated E2E target mapped for test title: "${title}" — add one to TARGETS above.`);
}

function investigateMessageForTest(title: string): string {
  const target = targetForTest(title);
  // dismiss is the only test still on the synthetic memory-eater fixture —
  // see TARGETS' doc comment above.
  return target.name === "memory-eater" ? oomkillInvestigateMessage(target) : statefulsetPvcFailureInvestigateMessage(target);
}

/**
 * MCP tool calls (docs/integration-guide.md's kubernaut_approve /
 * kubernaut_complete_no_action) against the real AF, real Dex-issued JWT,
 * real per-persona SAR authorization.
 *
 * Scope note (updated 2026-12-09, supersedes the #1827-era claim below):
 * upstream kubernaut's test/e2e/apifrontend/ suite now covers AF's own
 * MCP surface with real Dex persona JWTs (fetchDEXTokenForPersona, all 21
 * tools via the SRE persona, per-persona RBAC denial matrices,
 * kubernaut_complete_no_action dismiss+escalate, present_decision incl.
 * its IsLongRunning semantics). The console-consumed contract flows that
 * remained uncovered upstream are tracked in kubernaut#2817
 * (session-join replay, the orchestrated SSE journey, status-event RR
 * context metadata) — see kubernaut#1827 for the original August gap
 * report, since closed by that work. This suite's remaining unique value
 * is the browser side: driving AF's real MCP endpoint from the production
 * UI and asserting what the operator actually sees.
 *
 * Confirmed RBAC gap (2026-08-02, via live reproduction on this cluster —
 * not just a values.yaml read): charts/kubernaut/values.yaml's (and the
 * operator's internal/resources/rbac.go's) `rbac.personas.sre` /
 * `tool-sre` list — the persona our test Dex user (sre@kubernaut.ai)
 * authenticates as — has kubernaut_approve and kubernaut_complete, but is
 * missing both kubernaut_complete_no_action (the tool ChatContainer.tsx
 * calls for Dismiss/Escalate — see "dismiss path" below) and
 * kubernaut_get_approval_request (the tool ChatContainer.tsx calls to fetch
 * full RAR details once `/a2a/status` reports `AwaitingApproval` — see
 * "approve path"/"decline path" below and `assertApprovalGateReachable`).
 * Filed upstream as jordigilh/kubernaut-operator#278 (v1.5, the operator —
 * the only supported production deployment path for 1.5) and
 * jordigilh/kubernaut#1869 (v1.6, the Helm chart, which only becomes a
 * supported production option in 1.6); both supersede the "don't yet know if
 * intentional" framing in jordigilh/kubernaut#1827 with a confirmed
 * reproduction. The console's own handling of both gaps is intentionally
 * graceful (a friendly denied message, not a silent hang or crash) — these
 * tests assert that shipped behavior and fail loudly with the issue numbers
 * above if the underlying ACL gap is still open, rather than silently
 * skipping it.
 *
 * Both #278 and #1869 are now closed/shipped (v1.5.8-rc1's operator build)
 * and confirmed live on the shared dev cluster via direct ClusterRole
 * inspection (2026-08-08, kubernaut-console#71) — `kubernaut_get_approval_request`
 * and `kubernaut_complete_no_action` are both present on `tool-sre` today. If
 * these tests fail with the denied-message error below, re-verify live RBAC
 * state before assuming this specific gap has recurred; as of this writing
 * the tests that reach this point instead fail/hang on an unrelated upstream
 * bug (jordigilh/kubernaut#1995, #2003 — KA's workflow-discovery result isn't
 * reliably delivered back to AF/the console).
 *
  * The live lane uses a configured real LLM. A missing investigation summary
  * is reported as a backend/provider failure with sanitized diagnostics rather
  * than being attributed to a scripted fixture.
 */
test.describe("Approval gate — real MCP calls", () => {
  // See startPeriodicScreenshots' doc comment (helpers.ts) — this suite's own
  // screenshot/video/trace config is all on-failure only, so a passing run
  // would otherwise leave zero visual record to sanity-check against.
  let stopScreenshots: () => void = () => {};
  test.beforeEach(async ({ page }, testInfo) => {
    stopScreenshots = startPeriodicScreenshots(page, testInfo.title.replace(/[^a-z0-9]+/gi, "-").toLowerCase());
    await openConsole(page);
    await sendChatMessage(page, investigateMessageForTest(testInfo.title));
    await waitForInvestigationSummaryOrFailure(page);
  });
  test.afterEach(() => {
    stopScreenshots();
  });

  test("approve path: real kubernaut_approve executes and completes the remediation", async ({ page }) => {
    // See TARGETS' doc comment: this triggers the real kubernaut_select_workflow
    // call, which is what actually makes RO evaluate ApprovalRequired and
    // place. RO's reconcile loop is asynchronous after the MCP call, before
    // AF's watch surfaces the approval_request SSE event to the console — the
    // default 5s isApprovalRequested timeout can read false if checked too
    // early, not because the sensitive-resource policy was bypassed.
    await clickExecuteWorkflow(page, STATEFULSET_PVC_WORKFLOW);
    await expect(
      await assertApprovalGateReachable(page),
      "StatefulSet is a sensitive resource under the canonical policy and must reach AwaitingApproval; an auto-approved run is a policy or fixture regression.",
    ).toBe(true);

    const mcpToolCall = page.waitForResponse(
      (res) => res.url().endsWith("/mcp") && res.request().postData()?.includes("kubernaut_approve") === true,
    );
    await page.getByRole("button", { name: "Approve" }).click();
    const mcpRes = await mcpToolCall;
    const mcpBody = await parseMcpResponseBody(await mcpRes.text());
    expect(mcpBody.error, `kubernaut_approve should succeed for the sre persona: ${JSON.stringify(mcpBody.error)}`).toBeUndefined();

    await expect(page.locator(".kn-phase-label")).toHaveText(/Executing|Verifying|Complete/, {
      timeout: REAL_EXECUTION_TIMEOUT_MS,
    });

    // Previously stopped here — reaching "Executing" alone was treated as a
    // full test pass, even if the workflow subsequently failed or never
    // reached a terminal state. Continue through to a genuine successful
    // terminal phase and verify the real backend/cluster state (RR/WFE CRDs,
    // rollout history, pod health) — not just the UI's rendering of it — the
    // same ground truth kubernaut-demo-scenarios' validate.sh checks. See
    // assertCrashloopWasRemediated's doc comment (kubernaut-console#64
    // follow-up: "are the test outcomes validated?").
    await expect(page.locator(".kn-phase-label")).toHaveText("Complete", {
      timeout: REAL_VERIFICATION_TIMEOUT_MS,
    });
    assertStatefulSetPvcFailureWasRemediated(TARGETS.approve.namespace);
  });

  test("decline path: real kubernaut_approve(Rejected) reaches a terminal state", async ({ page }) => {
    // Capture the injected broken PVC before the decline interaction. A
    // decline must not let the workflow delete/recreate it or otherwise alter
    // the real target state.
    const pvcBefore = getPersistentVolumeClaimState(TARGETS.decline.namespace);

    // See the approve path's comment: RO's RAR creation is asynchronous after
    // this click.
    await clickExecuteWorkflow(page, STATEFULSET_PVC_WORKFLOW);
    await expect(
      await assertApprovalGateReachable(page),
      "StatefulSet is a sensitive resource under the canonical policy and must reach AwaitingApproval; an auto-approved run is a policy or fixture regression.",
    ).toBe(true);

    await page.getByRole("button", { name: "Decline" }).click();
    // Scoped to the two resolution surfaces the UI mints for a recorded
    // decision — the transcript's approval-ref resolution line and the side
    // card's resolved row — with the REJECTION pinned by text: both surfaces
    // render an approval's "Approved by" under the same testids, so a
    // testid-only assertion would pass on a misrecorded approval. A page-wide
    // text pattern would additionally match model-authored thinking-panel
    // text that legitimately contains "rejected" before any decision is
    // recorded.
    await expect(
      page.getByTestId("approval-ref-resolution").or(page.getByTestId("approval-card-resolution")).first(),
    ).toContainText(/Declined by|Rejected/i, { timeout: 15_000 });

    // The UI rejection is only an intermediate signal. Wait for the real RR
    // to settle in the backend before checking that execution never started.
    await expect
      .poll(() => getRemediationRequestForTarget(TARGETS.decline.namespace), {
        timeout: REAL_VERIFICATION_TIMEOUT_MS,
        intervals: [1_000],
        message: "declined StatefulSet remediation should reach Failed/Approval in the backend",
      })
      .toMatchObject({ phase: "Failed", failurePhase: "Approval" });

    const declinedRr = getRemediationRequestForTarget(TARGETS.decline.namespace);
    expect(declinedRr).not.toBeNull();
    expect(declinedRr!.failureReason, "the declined RR should record an approval failure reason").not.toBe("");
    expect(
      getWorkflowExecutionNamesForRemediationRequest(declinedRr!.name),
      `RemediationRequest ${declinedRr!.name} was declined and must not create a WorkflowExecution`,
    ).toEqual([]);

    // A decline that the UI reports correctly but the backend executes anyway
    // would be a serious safety regression a UI-text-only assertion can't
    // catch — verify the PVC identity and state stayed untouched rather than
    // trusting the "Declined" message alone.
    const pvcAfter = getPersistentVolumeClaimState(TARGETS.decline.namespace);
    expect(
      pvcAfter,
      `PVC data-kv-store-2 in ${TARGETS.decline.namespace} should remain broken after a decline`,
    ).toEqual(pvcBefore);
  });

  test("dismiss path: real kubernaut_complete_no_action, no workflow executed", async ({ page }) => {
    const dismissButton = page.getByRole("button", { name: "No action needed" });
    // Only offered while still in the decision phase, before an approval
    // gate is reached (see ChatContainer's isPastDecisionPhase gating).
    // The button renders one discover_workflows + present_decision hop
    // AFTER the investigation_summary that this file's beforeEach waits on
    // (~5.4s observed on the fleet lane) — an instant isVisible() guard
    // raced that hop and self-skipped (the skip-allowlist then laundered
    // the race into silence). Wait with a real budget and fail loudly on
    // a genuine stale-session/phase case instead of skipping: the
    // skip-allowlist is empty now, so fleet runs must exercise all 14
    // tests and a skip would trip the CI gate with a misleading reason.
    try {
      await waitForNoActionButton(page, 60_000);
    } catch (err) {
      throw new Error(
        `Not in a dismissible phase for this run — "No action needed" not visible within 60s ` +
          `(${err instanceof Error ? err.message : String(err)}).`,
        { cause: err },
      );
    }

    // The real MCP round-trip itself (not the parallel, best-effort audit
    // POST) is the actual authorization check this test cares about — see
    // the file-level doc comment on the sre persona's ACL gap.
    const mcpToolCall = page.waitForResponse(
      (res) => res.url().endsWith("/mcp") && res.request().postData()?.includes("kubernaut_complete_no_action") === true,
    );
    await dismissButton.click();
    const mcpRes = await mcpToolCall;
    const mcpBody = await parseMcpResponseBody(await mcpRes.text());

    if (mcpBody.error) {
      // Documents the failure mode precisely rather than a bare assertion
      // failure, so a real denial is self-explanatory in CI output.
      throw new Error(
        `kubernaut_complete_no_action denied for sre persona: ${JSON.stringify(mcpBody.error)}. ` +
          "See charts/kubernaut/values.yaml rbac.personas.sre — confirms the ACL gap flagged in this file's header comment.",
      );
    }

    await expect(page.locator(".kn-error")).not.toBeVisible();
    await expect(page.locator(".kn-phase-label")).toHaveText("Complete", { timeout: 15_000 });
  });
});
