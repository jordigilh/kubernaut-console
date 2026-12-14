import { test, expect, type Browser, type Page, type Response } from "@playwright/test";
import {
  openConsole,
  sendChatMessage,
  waitForInvestigationSummaryOrFailure,
  clickExecuteWorkflow,
  assertApprovalGateReachable,
  statefulsetPvcFailureInvestigateMessage,
  statefulsetPvcFailureTarget,
  STATEFULSET_PVC_WORKFLOW,
  fixtureNamespace,
  parseMcpResponseBody,
  assertStatefulSetPvcFailureWasRemediated,
  getRemediationRequestForTarget,
  getRemediationApprovalRequestState,
  getRemediationWorkflowId,
  remediationApprovalRequestName,
  REAL_VERIFICATION_TIMEOUT_MS,
  startPeriodicScreenshots,
} from "./helpers";

// issue #225 (v1.6) / #163's deliberately-deferred acceptance criterion: the
// independent RAR approval review as a REAL authenticated browser journey on
// the #184 live lane, against the real name-based contract — not the mocked
// e2e/approvals.spec.ts wire stubs, which pin the contract shape but cannot
// establish live integration.
//
// What only this lane can prove: the composed production seam — the deployed
// console's approvals session (packages/ui-core/src/lib/approvals-session.ts)
// speaking real MCP tool calls through the oauth2-proxy identity to the real
// API Frontend's per-request SAR authorization, against a real
// RemediationOrchestrator-created RAR, with the decision actually gating real
// execution. The console-side adapter/composition behavior is pinned by the
// approval-live.ts / ApprovalReviewPage unit and integration suites, and the
// mocked browser journey by e2e/approvals.spec.ts; neither covers the live
// seam.
//
// The journey (#163 AC, the parts fixture tests cannot establish):
//   1. The originating operator (the lane's sre-user) drives a real
//      investigation to a real RAR through the chat and leaves it pending —
//      their approval gate proves RO created the request; they never decide.
//   2. An INDEPENDENT second operator (approver-user, Keycloak group
//      /remediation-approver) — a different identity with no session in the
//      originating chat — discovers the RAR by its server-scoped
//      deterministic name through the inbox's live list read
//      (kubernaut_list_approval_requests), reviews it
//      (kubernaut_get_approval_request {name, include_parent_evidence}) and
//      decides it (kubernaut_approve {rar_name, decision, reason,
//      review_token}), with the reviewed-content binding (#2760) carried on
//      the write and server-verified (the wire-equality check is AF's
//      conformance-owned assertion per the review-read ruling below), and
//      the server-recorded attribution rendered from
//      the authoritative reread.
//   3. At least one session boundary (logout + reauthentication of the
//      reviewer) fences prior-session review state: no draft, receipt or
//      late read crosses the boundary, and the reviewer change is visible to
//      the originating operator as the server's record — never a decision
//      form they could re-decide from.
//
// Control objectives carried by the assertions:
//   FedRAMP AC-3 (approval separation of duty) — the decision is recorded
//       against a second, independent human identity; the originator's
//       post-decision view renders the server record with no re-decision
//       surface, and the write carried the reviewed-content binding of the
//       exact content the reviewer saw (#2760)
//   FedRAMP AC-6 — the reviewer persona holds only the approval-gate grants
//       (kubernaut_approve / kubernaut_list_approval_requests /
//       kubernaut_get_approval_request, bound by setup-demo-infra's
//       BindAFPersonaRBAC from kubernaut's LoadPersonaTools contract); AF's
//       per-request SAR stays the authority and the console's presentation
//       never widens it
//   FedRAMP AU-3 — attribution is the server's record (RAR status.decidedBy,
//       rendered via the authoritative reread), never a browser-synthesized
//       actor; the backend RAR CRD is the ground truth the wire assertions
//       are cross-checked against
//   SOC2 CC6.6 / OWASP ASVS V3.3 — the logout → IdP → reauthentication
//       boundary fences prior-session drafts and receipts: the fresh session
//       re-reads the authoritative request and renders only post-boundary
//       state
//
// Exact test conditions (live-lane conventions — see e2e/live/README.md):
//   - Kubernaut, operator and demo-scenarios images resolve to their main
//     HEAD at run time; the exact SHAs are recorded in the run's provenance
//     manifest (live-e2e-provenance-<run_id> artifact). The contract under
//     test is the name-based RAR review: kubernaut_list_approval_requests /
//     kubernaut_get_approval_request {name, include_parent_evidence} /
//     kubernaut_approve {rar_name, review_token} (kubernaut #2564/#2565/#2760;
//     approach pinned wire-shape in e2e/approvals.spec.ts).
//   - Personas: the originator is the lane's shared Keycloak sre-user
//     (group /sre, LIVE_E2E_KEYCLOAK_USERNAME at job level — never skipped in
//     CI); the independent reviewer is the same realm's approver-user (group
//     /remediation-approver, holding the approval-gate capability set via
//     BindAFPersonaRBAC's kubernaut-tool-remediation-approver ClusterRole —
//     see kubernaut test/infrastructure/apifrontend_e2e.go LoadPersonaTools).
//     approver-user deliberately holds NO investigative capability: the
//     review is reachable without the originating chat session by contract.
//   - The RAR is created deterministically: StatefulSet is a sensitive
//     resource under the canonical approval policy, so kubernaut_select_workflow
//     on the statefulset-pvc-failure fixture always reaches AwaitingApproval
//     (the same recipe approval-gate.spec.ts's approve path uses), and
//     RemediationOrchestrator names the RAR `rar-{RR name}` (creator/approval.go).
//   - Backend timeout budget: RO's ADR-040 default approval timeout is 15
//     minutes; the reviewer journey must complete inside it in real-LLM runs
//     (the mock-llm CI default leaves large headroom).
//
// Local/preserved-harness note: both tests are gated on the Keycloak
// provisioned lane exactly like cluster-registry.spec.ts's deny-persona test
// — the preserved Dex harness stages no approver-user identity, and a skip
// there is not laundered into CI silence (the skip-allowlist gate only runs
// on the disposable lane's report, where these tests never skip).

const consoleURL = process.env.LIVE_E2E_CONSOLE_URL ?? (process.env.CI ? "" : "https://kubernaut-console.local:8843");
const consoleOrigin = consoleURL ? new URL(consoleURL).origin : "";

/** The independent reviewer persona: the demo realm's approver-user. */
const approverUsername = process.env.LIVE_E2E_APPROVER_USERNAME ?? "approver-user";
const approverPassword = process.env.LIVE_E2E_APPROVER_PASSWORD ?? "password";

/** Bounded budget for a live approvals MCP read (list or review) to settle. */
const APPROVALS_READ_TIMEOUT_MS = 180_000;

/**
 * The review page's own decision section — the chat pane stays mounted-hidden
 * on every route (and the ORIGINATING operator's chat sits at its own
 * approval gate, whose "Approve" button still matches a document-wide role
 * query), so decision-form assertions are scoped to
 * section[aria-labelledby="review-decide-heading"] and never span content the
 * reviews screen does not own.
 */
const decideSection = (page: Page) => page.locator("section[aria-labelledby='review-decide-heading']");

/** The decided-state attribution block the page renders after a decision. */
const decisionResult = (page: Page) => page.locator(".kn-approval-decision-result");

/**
 * Open a fresh, unauthenticated browser context for the second operator.
 * Empty storageState override (issue #306, same as the #217 spec's 83b070d):
 * a manual browser.newContext() inherits use.storageState — the logged-in sre
 * session — and the "independent" reviewer would silently resolve to the
 * originator's identity, defeating the independent-reviewer assertion
 * (ASVS V3, Session Management: session handling cannot escalate into
 * another identity). The empty override guarantees the reviewer journey
 * really starts unauthenticated.
 */
async function newReviewerContext(browser: Browser) {
  return await browser.newContext({
    baseURL: consoleURL || undefined,
    ignoreHTTPSErrors: process.env.LIVE_E2E_IGNORE_HTTPS_ERRORS === "true" || !process.env.CI,
    storageState: { cookies: [], origins: [] },
  });
}

/**
 * The lane's Keycloak login form, same journey as local-auth.setup: a fresh
 * context navigating to a guarded console URL is redirected to the IdP; fill
 * the named credentials and return to the console. Returns whether a login
 * form was actually filled — callers that must PROVE a fresh IdP login (the
 * session-boundary journey) assert on the returned value, so a silently
 * reused SSO session can never make the reauthentication leg pass vacuously.
 */
async function loginAtIdp(page: Page, username: string, password: string): Promise<boolean> {
  const loginField = page.locator("#username");
  let filledForm = false;
  try {
    await loginField.waitFor({ state: "visible", timeout: 30_000 });
    await loginField.fill(username);
    await page.locator("#password").fill(password);
    await page.locator("#kc-login").click();
    filledForm = true;
  } catch {
    // The form did not render in time — a stalled-login safety net, not a
    // legitimate already-authenticated path: fresh contexts carry the empty
    // storageState override, and the callers that must PROVE a fresh IdP
    // login assert on the returned value, so this can never let a session
    // leak masquerade as a passed login.
  }
  if (consoleOrigin) {
    await page.waitForURL((url) => url.origin === consoleOrigin, { timeout: 60_000 });
  }
  return filledForm;
}

interface McpToolCall {
  tool: string;
  args: Record<string, unknown>;
}

/** The tools/call frame of a raw /mcp request body, or null. Shared by the
 * request-event and response-event listeners so the two parsers cannot
 * drift. */
function parseToolCallFrame(raw: string): McpToolCall | null {
  let body: { method?: string; params?: { name?: string; arguments?: Record<string, unknown> } };
  try {
    body = JSON.parse(raw);
  } catch {
    return null;
  }
  if (body.method !== "tools/call" || !body.params?.name) return null;
  return { tool: body.params.name, args: body.params.arguments ?? {} };
}

/** The tools/call request on a /mcp response, or null for non-tool frames. */
async function mcpToolCall(response: Response): Promise<McpToolCall | null> {
  if (!response.url().endsWith("/mcp")) return null;
  const raw = response.request().postData();
  if (!raw) return null;
  return parseToolCallFrame(raw);
}

/** One capture-outcome stage, so the wire diagnostics can distinguish the
 * diverging layer (run 49135556696's lesson: a merged payloadParseFailures
 * counter could not adjudicate body-read-timeout vs parse-throw). */
type PayloadCaptureStage =
  | "captured"
  // The bounded read lost its race against the stream's closure:
  | "bodyReadTimeout" // the body never completed within the bound
  | "bodyReadError" // response.text() rejected (context/navigation teardown)
  | "frameParseError" // the SSE/JSON-RPC frame could not be parsed
  | "toolError" // a JSON-RPC error or result.isError tool failure
  | "noToolText" // the frame carries no text content item
  | "payloadParseError"; // the tool text is not parseable JSON

/** The discriminated capture outcome: a "captured" stage always pairs a
 * non-null payload; every other stage always pairs null. */
type PayloadCapture =
  | { stage: "captured"; payload: Record<string, unknown>; snippet: string }
  | { stage: Exclude<PayloadCaptureStage, "captured">; payload: null; snippet: string };

/**
 * Reads the tool payload out of one MCP result frame (SSE-unwrapped), plus
 * the capture's outcome stage and a bounded, redacted body snippet for
 * diagnostics.
 *
 * The body read is BOUNDED at 60s: the live /mcp transport answers with
 * SSE responses, and a POST whose stream the server keeps open would
 * otherwise leave this fire-and-forget response handler pending forever —
 * a wire-capture listener must never depend on a server-side stream's
 * lifetime. The bound stays well inside the callers' 180s poll horizon,
 * so a body that completes slowly but genuinely is still classified
 * "captured" in time to satisfy the poll; only a stream that never stops
 * or dies (timeout vs error, distinguished above) lands on the body-read
 * stages. On a bounded skip the read is simply not recorded (the
 * recorded-reads assertions fail loudly, but the test process never
 * strands).
 */
async function mcpToolPayload(response: Response): Promise<PayloadCapture> {
  const read = response.text().then(
    (value: string): { ok: true; value: string } | { ok: false; value: string } => ({ ok: true, value }),
    (error: unknown): { ok: true; value: string } | { ok: false; value: string } => ({
      // The measured rejection message is the adjudication evidence for
      // #225's tooling finding (two consecutive local legs rejected on
      // exactly this read frame): keep it, bounded, in the snippet so the
      // failure message names the Playwright error class.
      ok: false,
      value: `text() rejected: ${String((error as { message?: unknown })?.message ?? error).slice(0, 120)}`,
    }),
  );
  const raced = await Promise.race([
    read,
    new Promise<null>((resolve) => setTimeout(() => resolve(null), 60_000)),
  ]);
  if (raced === null) return { stage: "bodyReadTimeout", payload: null, snippet: "" };
  if (!raced.ok) {
    // Redundant redaction by evidence (Playwright read-error messages carry
    // the error class + URL at most), applied anyway to future-proof
    // against a Playwright version that embeds body excerpts.
    const snippet = raced.value.slice(0, 200).replace(/(\\?"review_token\\?"\s*:\s*\\?")((?:[^"\\]|\\.)*?)(?=\\"|"|$)/g, "$1[redacted]");
    return { stage: "bodyReadError", payload: null, snippet };
  }
  const bodyText = raced.value;
  // Bounded diagnostic snippet with the decision-binding token redacted:
  // the review_token is a server-issued single-use credential-shaped value
  // and never belongs in a published artifact, even sanitized ones (the
  // lane's credential scanner gates uploads on its absence). The payload
  // travels as JSON inside the frame's content[].text JSON string, so the
  // RAW frame encodes the token with escaped quotes (\"review_token\":
  // \"…\") — the redaction matches both escaped and unescaped forms, and
  // still redacts when the 200-char slice truncates the value mid-stream
  // (the end-of-input alternative) or the value itself carries escapes.
  const snippet = bodyText
    .slice(0, 200)
    .replace(/(\\?"review_token\\?"\s*:\s*\\?")((?:[^"\\]|\\.)*?)(?=\\"|"|$)/g, "$1[redacted]");
  let body: Awaited<ReturnType<typeof parseMcpResponseBody>>;
  try {
    body = await parseMcpResponseBody(bodyText);
  } catch {
    return { stage: "frameParseError", payload: null, snippet };
  }
  if (body.error) return { stage: "toolError", payload: null, snippet };
  const content = (body.result as { content?: Array<{ type?: string; text?: string }> } | undefined)?.content;
  const text = content?.find((item) => item.type === "text")?.text;
  if (!text) return { stage: "noToolText", payload: null, snippet };
  try {
    const parsed = JSON.parse(text);
    if (typeof parsed !== "object" || parsed === null) {
      return { stage: "payloadParseError", payload: null, snippet };
    }
    return { stage: "captured", payload: parsed as Record<string, unknown>, snippet };
  } catch {
    return { stage: "payloadParseError", payload: null, snippet };
  }
}

interface ReviewRead {
  args: McpToolCall["args"];
  payload: Record<string, unknown>;
}

interface ReviewWire {
  reads: ReviewRead[];
  /** Observed kubernaut_get_approval_request CALLS (request args), recorded
   * even when the response payload cannot be captured — the request side
   * (postData) is synchronous and cannot hang, unlike a streaming SSE
   * response body. */
  calls: McpToolCall[];
  /** Classification counters for the read-capture diagnostics. Each
   * kubernaut_get_approval_request response is classified into exactly one
   * stage so a failing run adjudicates WHICH layer diverged (run
   * 49135556696: with reads captured in fleet but not local, and
   * payloadParseFailures conflated, the body-read-timeout vs parse-throw
   * question stayed open — the stages close it). */
  diagnostics: {
    mcpResponses: number;
    responsesWithPostData: number;
    toolCallFrames: number;
    /** Per-stage count of get_approval_request response-capture outcomes. */
    captureStages: Partial<Record<PayloadCaptureStage, number>>;
    /** Bounded body snippets of the responses whose capture did not reach
     * "captured" (first 3, 200 chars each, review_token redacted) — the
     * frame shape at the divergence point. */
    snippets: string[];
  };
}

/**
 * Records the reviewer context's kubernaut_get_approval_request reads
 * (request args + response payload) so wire assertions can run against every
 * observed read — the pre-decision read and the post-decision authoritative
 * reread — without consuming single-use waitForResponse handles (the
 * mocked-lane's #297 finding: one Response cannot be awaited twice).
 *
 * Diagnostics (run 49115028325's RCA): AF's server log proves the review
 * read fires and succeeds, the console parses and renders it, yet this
 * listener once classified NOTHING on the live lane within 180 s — and the
 * identical mechanism passes against a canonical single-data-line SSE mock
 * on the lane's exact Playwright pin (1.65.2). The counters below are the
 * adjudication evidence for the next run: when a wire assertion fails, the
 * failure message reports how many /mcp responses were seen, how many had
 * readable postData, how many decoded as tools/call frames, and per-stage
 * response-capture outcomes with bounded body snippets — naming the layer
 * that diverges instead of leaving another bare "Received: 0".
 */
function recordReviewReads(page: Page): ReviewWire {
  const wire: ReviewWire = {
    reads: [],
    calls: [],
    diagnostics: {
      mcpResponses: 0,
      responsesWithPostData: 0,
      toolCallFrames: 0,
      captureStages: {},
      snippets: [],
    },
  };
  page.on("response", (response) => {
    void (async () => {
      if (!response.url().endsWith("/mcp")) return;
      wire.diagnostics.mcpResponses += 1;
      if (response.request().postData() !== null) wire.diagnostics.responsesWithPostData += 1;
      const call = await mcpToolCall(response);
      if (!call) return;
      wire.diagnostics.toolCallFrames += 1;
      if (call.tool !== "kubernaut_get_approval_request") return;
      // The request side is durable evidence even when the SSE response
      // body cannot be read or parsed: record the observed call first.
      wire.calls.push(call);
      const captured = await mcpToolPayload(response);
      wire.diagnostics.captureStages[captured.stage] = (wire.diagnostics.captureStages[captured.stage] ?? 0) + 1;
      if (captured.stage !== "captured") {
        if (wire.diagnostics.snippets.length < 3 && captured.snippet) {
          wire.diagnostics.snippets.push(captured.snippet);
        }
        return;
      }
      wire.reads.push({ args: call.args, payload: captured.payload });
    })();
  });
  return wire;
}

/**
 * Durably records every kubernaut_get_approval_request REQUEST (args only)
 * from request events — the request side of /mcp (postData) is synchronous
 * in Playwright (the event fires when the request ships and postData is
 * immediately available), so this capture never depends on streamed
 * response-body plumbing, which runs 49135556696 and 49148441456 proved
 * flaky in composition while the wire itself (AF's tool log, the proxy's
 * response completions, the console's own parser and render) was fully
 * healthy on both. Those runs proved the postData side through the
 * response-event path (7/7 readable in 49135556696); this request-event
 * listener shares the same synchronous postData underneath.
 */
function recordApprovalReadRequests(page: Page): McpToolCall[] {
  const requests: McpToolCall[] = [];
  page.on("request", (request) => {
    if (!request.url().endsWith("/mcp")) return;
    const raw = request.postData();
    if (!raw) return;
    const call = parseToolCallFrame(raw);
    if (!call || call.tool !== "kubernaut_get_approval_request") return;
    requests.push(call);
  });
  return requests;
}

function asString(value: unknown): string {
  return typeof value === "string" ? value : "";
}

/** getRemediationApprovalRequestState, or null while the RAR is not yet created. */
function rarStateOrNull(rarName: string) {
  try {
    return getRemediationApprovalRequestState(rarName);
  } catch {
    return null;
  }
}

/**
 * Drives the ORIGINATING operator's chat to a real, pending RAR on a fresh
 * per-run StatefulSet/PVC fixture namespace, returns the server-side RAR
 * name (`rar-{RR name}`, creator/approval.go) and asserts the backend record
 * exists and is pending. The originator never decides — the whole point of
 * the journey is that the decision belongs to someone else.
 */
async function originatePendingRar(page: Page, namespace: string): Promise<{ rrName: string; rarName: string }> {
  const target = statefulsetPvcFailureTarget(namespace);
  await openConsole(page);
  await sendChatMessage(page, statefulsetPvcFailureInvestigateMessage(target));
  await waitForInvestigationSummaryOrFailure(page);
  await clickExecuteWorkflow(page, STATEFULSET_PVC_WORKFLOW);
  await expect(
    await assertApprovalGateReachable(page),
    "StatefulSet is a sensitive resource under the canonical policy and must reach AwaitingApproval; an auto-approved run is a policy or fixture regression.",
  ).toBe(true);

  // RO creates the RAR asynchronously after select_workflow; the backend CRD
  // is the proof the chat gate alone cannot give.
  await expect
    .poll(() => getRemediationRequestForTarget(namespace)?.name ?? "", { timeout: REAL_VERIFICATION_TIMEOUT_MS, intervals: [2_000] })
    .not.toBe("");
  const rrName = getRemediationRequestForTarget(namespace)?.name ?? "";
  expect(rrName, `no RemediationRequest found for the ${namespace} StatefulSet target`).not.toBe("");
  const rarName = remediationApprovalRequestName(rrName);
  await expect
    // The CRD's status.decision is EMPTY while pending (upstream's enum is
    // "" | Approved | Rejected | Expired | Cancelled — crd_tools.go maps ""
    // to the "Pending" display value only in the tool DTO, never in the
    // stored status), so the pending-state ground truth here is "".
    .poll(() => rarStateOrNull(rarName)?.decision ?? "missing", { timeout: 60_000, intervals: [2_000] })
    .toBe("");
  return { rrName, rarName };
}

test.describe("Independent RAR approval review — live browser journey (#225)", () => {
  let stopScreenshots: () => void = () => {};
  test.beforeEach(async ({ page }, testInfo) => {
    test.skip(
      !process.env.LIVE_E2E_KEYCLOAK_USERNAME,
      "the independent reviewer persona requires the Keycloak-provisioned disposable lane (the preserved Dex harness and the v15 OpenShift lane stage no approver-user identity)",
    );
    stopScreenshots = startPeriodicScreenshots(
      page,
      `approvals-review-${testInfo.title.replace(/[^a-z0-9]+/gi, "-").toLowerCase()}`,
    );
  });
  test.afterEach(() => {
    stopScreenshots();
  });

  test("approve path: an independent second operator discovers, reviews and decides the RAR the originator left pending", async ({ page, browser }) => {
    // ── Phase A: the originating operator (sre-user) leaves a real RAR pending.
    const namespace = fixtureNamespace("console-e2e-approvals-review");
    const { rarName } = await originatePendingRar(page, namespace);

    // ── Phase B: the independent reviewer (approver-user) decides it.
    const reviewerContext = await newReviewerContext(browser);
    try {
      const reviewer = await reviewerContext.newPage();
      const reviewWire = recordReviewReads(reviewer);
      const readRequests = recordApprovalReadRequests(reviewer);

      await reviewer.goto("/approvals");
      await expect(
        await loginAtIdp(reviewer, approverUsername, approverPassword),
        "a fresh unauthenticated context must be sent through the IdP login form",
      ).toBe(true);
      await expect(reviewer).toHaveURL(/\/approvals/, { timeout: 60_000 });

      // The live inbox: the name-based list read, never the fixture branch.
      await expect(reviewer.getByRole("heading", { name: "Approvals", level: 1 })).toBeVisible();
      await expect(reviewer.locator(".kn-approval-badge[data-live='true']")).toBeVisible();
      await expect(reviewer.getByText("Fixture data")).toHaveCount(0);

      // Discovery is by the server-scoped deterministic name the list read
      // returned — the reviewer never saw the originating chat.
      const row = reviewer.locator("tr").filter({ hasText: rarName });
      await expect(row.first()).toBeVisible({ timeout: APPROVALS_READ_TIMEOUT_MS });

      await reviewer.getByRole("button", { name: `Review ${rarName}` }).click();
      await expect(reviewer).toHaveURL(new RegExp(`/approvals/review/${rarName}$`));
      await expect(reviewer.getByRole("heading", { name: "Review and decide" })).toBeVisible();

      // The exact recorded workflow identity renders: the reviewed-content
      // binding carries the content-hash Workflow ID of the workflow the
      // originator's policy recorded — resolved here from the backend
      // ground truth (the RemediationWorkflow's status.workflowId, the
      // same identity the catalog rows link by). The name-based
      // parent-evidence read does NOT supply the workflow's metadata name
      // (run 49036569198's settled wire rendered Name: "Not supplied by
      // this read"); whether that read must ALSO expose the display name
      // is #225's own parent-evidence exposure triage, not this spec's to
      // loosen or tighten. The ID is the stronger, unambiguous identity
      // either way (a display name is not unique across versions).
      const reviewedWorkflowId = getRemediationWorkflowId(STATEFULSET_PVC_WORKFLOW);
      expect(reviewedWorkflowId, `the seeded workflow ${STATEFULSET_PVC_WORKFLOW} must carry its operator-assigned workflow id`).not.toBe("");
      const proposedWorkflow = reviewer.getByRole("region", { name: "Proposed workflow · read only" });
      await expect(proposedWorkflow).toBeVisible();
      await expect(
        proposedWorkflow,
        "the reviewed evidence renders the exact recorded workflow identity (the frozen workflow snapshot)",
      ).toContainText(reviewedWorkflowId);

      // Wire: the review read is the name-based contract, with the bounded
      // parent-evidence request. Its proof is the DURABLE REQUEST side: the
      // read's args observed from request events (synchronous postData). The
      // read's response PAYLOAD equality assertions (review_token and
      // decision === "Pending" read off the wire) are waived to AF's own
      // conformance suites — the terminal ruling of the #332 option tree,
      // taken on three consecutive runs' evidence (49148441456: reread
      // payload missed in both legs; 49160438876 + 49173912901: the local
      // leg's first-read capture failed twice with the identical machine
      // signature captureStages {"bodyReadError": 1} — Playwright's
      // response.text() REJECTING on exactly that ~13 KB streamed frame —
      // while the console's own fetch of the same response succeeded every
      // time: the review page rendered from it in all three runs, and the
      // fleet leg captured the same frame fine). Playwright's streamed-SSE
      // response-body plumbing is the one proven-flaky layer; the ruled
      // boundary is recorded on #225.
      //
      // #2760's business guarantee is preserved TRANSITIVELY and more
      // honestly than a harness-limited wire equality: the server VALIDATES
      // the review_token on the write (kubernaut's contract check: a missing
      // or wrong token rejects the write) — so asserting the write carried a
      // token (request side, below) AND that the decided outcome actually
      // rendered and recorded (DOM + RAR CRD at journey end) proves the
      // forwarded token was the right one, because a wrong token can never
      // produce a decided state. Pending-ness is equally server-enforced: an
      // already-decided or expired RAR rejects or conflicts the write, and
      // the decided render then never appears.
      await expect(async () => {
        if (readRequests.find((call) => asString(call.args.name) === rarName) === undefined) {
          throw new Error(
            `no live review read observed for ${rarName}; durable read requests: ${JSON.stringify(readRequests)}, response-capture diagnostics (evidence only, nothing asserts on it): ${JSON.stringify(reviewWire.diagnostics)}`,
          );
        }
      }).toPass({ timeout: APPROVALS_READ_TIMEOUT_MS });
      // The request-side evidence pins the contract shape of the issued read.
      const observedRead = readRequests.find((call) => asString(call.args.name) === rarName);
      expect(
        observedRead,
        `a kubernaut_get_approval_request for ${rarName} was issued and observed (diagnostics: ${JSON.stringify(reviewWire.diagnostics)})`,
      ).toBeDefined();
      expect(observedRead!.args).toMatchObject({ name: rarName, include_parent_evidence: true });

      // The server-resolved parent projection renders as bounded evidence.
      await expect(reviewer.getByTestId("approval-parent-evidence").first()).toBeVisible({ timeout: APPROVALS_READ_TIMEOUT_MS });

      // No browser-facing RAR UID anywhere: identity is the name.
      await expect(reviewer.getByText("RAR UID")).toHaveCount(0);

      // Decide: reason, live confirmation copy, then the conditional write.
      const decisionReason = "Independent second-operator review: the recorded workflow and evidence justify approval.";
      await reviewer.getByLabel("Decision reason").fill(decisionReason);
      const approveRequests: Record<string, unknown>[] = [];
      reviewer.on("request", (request) => {
        const data = request.postData();
        if (request.url().endsWith("/mcp") && data?.includes("kubernaut_approve")) {
          try {
            const body = JSON.parse(data) as { params?: { name?: string; arguments?: Record<string, unknown> } };
            if (body.params?.name === "kubernaut_approve") approveRequests.push(body.params.arguments ?? {});
          } catch {
            // A non-JSON frame is not a tool call; ignore.
          }
        }
      });
      await reviewer.getByRole("button", { name: "Approve", exact: true }).click();

      const dialog = reviewer.getByRole("dialog");
      await expect(dialog).toContainText("before this decision is recorded");
      await expect(dialog).toContainText("This submits the recorded decision");
      await expect(dialog).toContainText(approverUsername);
      // Snapshot the durable read-request count BEFORE the decision is
      // submitted: no write (and therefore no reconcile reread) can exist
      // before this click, so any get observed beyond this count is issued
      // after the write — the exact property the reread proof below pins.
      // (Snapshotting after the write poll instead would race the write's
      // ~100ms response-to-reread window, jeopardizing the bound.)
      const readsBeforeConfirm = readRequests.filter((call) => asString(call.args.name) === rarName).length;
      await reviewer.getByRole("button", { name: "Confirm Approved" }).click();

      // Wire: exactly one write, binding the reviewed content — the
      // decision names the reviewed instance (rar_name) and carries A
      // server-issued review_token (the read the reviewer actually saw
      // returned one, or the write would be rejected server-side; the exact
      // token equality is AF's conformance-owned check per the ruling
      // above); no automatic replay is ever sent.
      await expect
        .poll(() => approveRequests.length, { timeout: APPROVALS_READ_TIMEOUT_MS })
        .toBe(1);
      expect(approveRequests[0]).toMatchObject({ rar_name: rarName, decision: "Approved", reason: decisionReason });
      expect(
        asString(approveRequests[0].review_token),
        "the decision write must carry the server-issued reviewed-content binding (#2760: the server rejects a write without it)",
      ).not.toBe("");

      // Acceptance is the authoritative reread, not the write's ack: a
      // post-decision read re-reads the server record. (AU-3)
      //
      // Design ruling (PR #332's pre-reviewed option tree, taken on runs
      // 49135556696 + 49148441456's evidence): the reread's WIRE proof is
      // asserted from the durable REQUEST side — a
      // kubernaut_get_approval_request for this RAR observed beyond the
      // pre-confirm count, i.e. issued after the write — and the reread's
      // OUTCOME from what the operator actually
      // sees (the server-attributed decided render below) plus the RAR
      // CRD's ground truth at the end of this journey. The response-
      // payload equality (decided_by read off the wire) is waived to
      // AF's own conformance suites: Playwright's streamed-SSE
      // response-body capture is the one layer two runs proved flaky in
      // composition — run 49148441456's reread was served in 72 ms with
      // a 77 ms proxy completion yet was not payload-capturable within
      // 180 s — while AF's tool log, the proxy durations, the console's
      // parser and render are all proven, and the request side (postData)
      // proved reliable on both runs — request events share that same
      // synchronous postData. The ruled boundary is recorded on #225.
      await expect(async () => {
        if (readRequests.filter((call) => asString(call.args.name) === rarName).length <= readsBeforeConfirm) {
          throw new Error(
            `no post-decision reread observed for ${rarName}; durable read requests: ${JSON.stringify(readRequests)}, reads before confirm: ${readsBeforeConfirm}, response-capture diagnostics: ${JSON.stringify(reviewWire.diagnostics)}`,
          );
        }
      }).toPass({ timeout: APPROVALS_READ_TIMEOUT_MS });

      // The decided review renders the server record — attribution comes from
      // the read, never a browser-synthesized actor. This is the reread's
      // OPERATOR-VISIBLE acceptance: the server-attributed decision result
      // names the reviewer through the authoritative reread the console
      // performed above. The reread poll above resolves on DISPATCH (the
      // request event), not on the read's completion — the render assertion
      // carries the read budget explicitly (CodeRabbit: the default 5s
      // expect window would fail a reread that honestly completes slower
      // than 5 seconds on a loaded lane).
      await expect(decisionResult(reviewer)).toContainText(/Approved by .*approver-user/, {
        timeout: APPROVALS_READ_TIMEOUT_MS,
      });

      // The reader-facing URL stays the deep link; heading shows the decided view.
      await expect(reviewer).toHaveURL(new RegExp(`/approvals/review/${rarName}$`));
      await expect(reviewer.getByRole("heading", { name: "Review remediation" })).toBeVisible();

      // CodeRabbit: re-check the write count after the authoritative reread
      // and decided UI have settled — the initial poll above could in
      // principle race a delayed reconciliation replay into passing.
      expect(approveRequests, "exactly one kubernaut_approve write across the whole decide path").toHaveLength(1);
    } finally {
      await reviewerContext.close();
    }

    // ── Backend ground truth: the reviewer's decision gates real execution.
    // Not just the UI: the RR the originator created completes the real
    // workflow against the real cluster, exactly as approval-gate.spec.ts's
    // approve path proves for the chat-side decision.
    await expect
      .poll(() => getRemediationRequestForTarget(namespace), {
        timeout: REAL_VERIFICATION_TIMEOUT_MS,
        intervals: [5_000],
        message: "the independently-approved RR should reach Completed/Remediated in the backend",
      })
      .toMatchObject({ phase: "Completed", outcome: "Remediated" });
    assertStatefulSetPvcFailureWasRemediated(namespace);

    // The RAR CRD itself records the second operator's decision.
    const rar = getRemediationApprovalRequestState(rarName);
    expect(rar.decision).toBe("Approved");
    expect(rar.decidedBy).toContain(approverUsername);
    expect(rar.decidedAt).not.toBe("");
    expect(rar.expired).toBe(false);
    expect(rar.remediationRequest).not.toBe("");

    // ── Reviewer change, visible in the ORIGINATOR's session: the originator
    // (still the sre-user session that created the RAR) sees the server's
    // record — the attribution of the other operator — and no surface to
    // re-decide an already-decided request. (AC-3)
    await page.goto(`/approvals/review/${rarName}`);
    await expect(page.getByRole("heading", { name: "Review remediation" })).toBeVisible();
    await expect(decisionResult(page)).toContainText(/Approved by .*approver-user/);
    // Scoped to the review's own decision section: the originator's hidden
    // chat still sits at its own approval gate, so a document-wide negation
    // would span content this screen does not own.
    await expect(decideSection(page).getByRole("button", { name: "Approve", exact: true })).toHaveCount(0);
    await expect(decideSection(page).getByRole("button", { name: "Reject", exact: true })).toHaveCount(0);
  });

  test("session boundary: reviewer logout and reauthentication fence prior-session review state", async ({ page, browser }) => {
    // A second, independently created pending RAR: this journey leaves the
    // request undecided, so the fresh session must find it still pending.
    const namespace = fixtureNamespace("console-e2e-approvals-review-2");
    const { rarName } = await originatePendingRar(page, namespace);
    const deepLink = `/approvals/review/${rarName}`;
    const draftReason = "Boundary draft that must not survive the re-verified session.";

    const reviewerContext = await newReviewerContext(browser);
    try {
      const reviewer = await reviewerContext.newPage();

      // Reviewer session #1: open the deep link directly (URL navigation is
      // route-authoritative; the inbox is not required to reach a review).
      await reviewer.goto(deepLink);
      await expect(
        await loginAtIdp(reviewer, approverUsername, approverPassword),
        "a fresh unauthenticated context must be sent through the IdP login form",
      ).toBe(true);
      await expect(reviewer).toHaveURL(new RegExp(`/approvals/review/${rarName}$`), { timeout: 60_000 });
      await expect(reviewer.getByRole("heading", { name: "Review and decide" })).toBeVisible();
      await expect(decideSection(reviewer).getByRole("button", { name: "Approve", exact: true })).toBeVisible();

      // An in-session draft exists (in-memory by design — #163's memory-only
      // ownership).
      await reviewer.getByLabel("Decision reason").fill(draftReason);

      // A reload is already a session boundary for drafts: the memory-only
      // draft cannot reappear, and the request re-reads honestly.
      await reviewer.reload();
      await expect(reviewer.getByRole("heading", { name: "Review and decide" })).toBeVisible();
      await expect(reviewer.getByLabel("Decision reason")).toHaveValue("");
      await expect(reviewer.getByText(draftReason)).toHaveCount(0);

      // CodeRabbit: refill the draft so the logout leg starts from a
      // POPULATED in-session draft — otherwise the post-login empty-value
      // assertion below would not independently prove draft isolation across
      // the logout boundary (the reload already emptied it).
      await reviewer.getByLabel("Decision reason").fill(draftReason);

      // The true session boundary: sign out through the console's own
      // sign-out destination. The chat avatar — the conventional anchor —
      // is href="/oauth2/sign_out", but on this non-chat route it lives
      // inside the mount-hidden chat slot (run 49036569198: resolved
      // hidden 13×), so the direct navigation performs the identical wire
      // journey (oauth2-proxy sign_out → provider logout → Keycloak
      // session ended) without depending on a hidden element. The
      // reviewer's in-session draft is #163 memory-only state that the
      // navigation itself destroys; the chat's sign-out sweep that the
      // avatar click would have run touches chat-local transcript state,
      // not the decision draft — nothing is lost by navigating directly.
      // (CC6.6 / ASVS V3.3)
      await reviewer.goto("/oauth2/sign_out");
      await expect(reviewer).toHaveURL(/\/protocol\/openid-connect\/auth/, { timeout: 60_000 });
      // The IdP must demand credentials again (logout.spec.ts's own proof:
      // the provider logout with id_token_hint ends the Keycloak session too,
      // and the console app is gone). Without this, a surviving SSO session
      // would make the "reauthentication" leg below pass vacuously.
      await expect(reviewer.locator("#username")).toBeVisible({ timeout: 30_000 });
      await expect(reviewer.locator(".kn-approval-decision-form")).toHaveCount(0);
      await expect(reviewer.locator(".kn-chat")).toHaveCount(0);

      // Reauthenticate: the post-boundary console session is a fresh
      // generation — the reviewer re-establishes identity through the very
      // login form asserted above, then re-reads the authoritative request
      // at the preserved deep link.
      await expect(
        await loginAtIdp(reviewer, approverUsername, approverPassword),
        "the post-logout reauthentication must go through the IdP login form",
      ).toBe(true);
      await reviewer.goto(deepLink);
      await expect(reviewer).toHaveURL(new RegExp(`/approvals/review/${rarName}$`));
      await expect(reviewer.getByRole("heading", { name: "Review and decide" })).toBeVisible();

      // No prior-session review state crosses the fence: the draft is gone,
      // the request re-read from the fresh session is still pending, and the
      // decision form is reachable again exactly because the fresh read is
      // eligible — nothing was replayed or restored from session #1.
      await expect(reviewer.getByLabel("Decision reason")).toHaveValue("");
      await expect(reviewer.getByText(draftReason)).toHaveCount(0);
      await expect(decideSection(reviewer).getByRole("button", { name: "Approve", exact: true })).toBeVisible();
      await expect(decisionResult(reviewer)).toHaveCount(0);

      // The backend agrees: nobody decided — no write ever crossed the
      // boundary, and the request is still pending within its deadline (the
      // stored status.decision is "" while pending; "Pending" is only the
      // tool DTO's display value).
      const rar = getRemediationApprovalRequestState(rarName);
      expect(rar.decision).toBe("");
      expect(rar.decidedBy).toBe("");
      expect(rar.expired).toBe(false);
    } finally {
      await reviewerContext.close();
    }
  });
});
