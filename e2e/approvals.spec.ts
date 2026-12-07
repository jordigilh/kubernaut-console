import { test, expect, type Page } from "@playwright/test";

// #163: live independent RAR review journey against the name-based contract.
// The mocked e2e dev server runs unflagged, so ProxyAuthProvider really
// fetches /oauth2/userinfo and the approvals scoped client really speaks
// MCP to /mcp — both are stubbed here at the network layer with the landed
// kubernaut PR #2589 wire shapes. The chat stays mounted behind the
// approvals screens; its A2A endpoints are stubbed as in standalone.spec.

const AUTH_NOTIFICATION_CHANNEL = "kubernaut-console-auth-lifecycle";

interface UserInfo {
  preferredUsername: string;
  additionalClaims: { iss: string; sub: string; sid: string };
}

function userInfo(overrides: Partial<UserInfo> = {}): UserInfo {
  return {
    preferredUsername: "op-e2e",
    additionalClaims: { iss: "https://issuer.example", sub: "op-e2e-sub", sid: "sid-e2e-1" },
    ...overrides,
  };
}

/** Deadline relative to the test clock so the journey never expires. */
function futureDeadline(): string {
  return new Date(Date.now() + 60 * 60 * 1000).toISOString();
}

/**
 * kubernaut#2760: the read carries the reviewed-content binding that
 * kubernaut_approve requires. Opaque shape `v1:<64 hex>`; the console must
 * forward it verbatim, so this mock pins the exact value the write must carry.
 */
const REVIEW_TOKEN = `v1:${"e2".repeat(32)}`;

function rarListResult() {
  return {
    approval_requests: [
      {
        name: "rar-rr-e2e",
        namespace: "kubernaut-system",
        decision: "Pending",
        remediation_request: "rr-e2e",
        workflow_confidence: 0.92,
        rca_confidence: 0.61,
        confidence_level: "High",
        time_remaining: "4m",
        required_by: futureDeadline(),
      },
    ],
    count: 1,
  };
}

function approvalDetail(decided: boolean) {
  return {
    name: "rar-rr-e2e",
    namespace: "kubernaut-system",
    remediation_request: "rr-e2e",
    // The reviewed-content binding (kubernaut#2760). A read without it cannot
    // legitimately produce a decision, so the stub always supplies one.
    review_token: REVIEW_TOKEN,
    ai_analysis: "ai-e2e",
    reason: "Policy requires human approval",
    investigation_summary: "OOMKilled restarts recorded for checkout-api",
    why_approval_required: "Policy requires human approval",
    recommended_workflow: { name: "increase-container-memory", version: "1.0.7" },
    workflow: { workflowId: "wf-e2e-memory", version: "1.0.7", displayName: "increase-container-memory" },
    parameters: {},
    parameter_schema: [],
    recommended_actions: [],
    evidence_collected: ["restarts"],
    alternatives_considered: [],
    required_by: futureDeadline(),
    decision: decided ? "Approved" : "Pending",
    decided_by: decided ? "op-e2e" : "",
    decided_at: decided ? "2026-12-02T00:01:00Z" : "",
    time_remaining: "4m",
    expired: false,
    rca_confidence: 0.61,
    workflow_confidence: 0.92,
    confidence_level: "High",
    parent_evidence: {
      state: "complete",
      complete: true,
      truncated: false,
      parent: {
        name: "rr-e2e",
        namespace: "kubernaut-system",
        uid: "uid-rr-e2e",
        overall_phase: "AwaitingApproval",
        signal_source: "prometheus",
        cluster_id: "spoke-e2e",
        target_resource: { kind: "Deployment", name: "checkout-api", namespace: "payments", api_version: "apps/v1" },
        approval: {
          required_by: futureDeadline(),
          decision: null,
          decided_by: null,
          decided_via: null,
          decided_at: null,
          expired: false,
        },
      },
    },
  };
}

async function stubApprovalsBackend(page: Page, options: { user?: UserInfo; decided?: () => boolean; onApprove?: (args: Record<string, unknown>) => void } = {}) {
  let currentUser = options.user ?? userInfo();
  const decided = options.decided ?? (() => false);

  await page.route("**/oauth2/userinfo", async (route) => {
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ preferredUsername: currentUser.preferredUsername, email: "op-e2e@example.com", additionalClaims: currentUser.additionalClaims }),
    });
  });
  // Re-verification is driven by auth lifecycle notifications, not by refetching userinfo.
  await page.exposeFunction("__e2eSetUserInfo", (next: UserInfo) => {
    currentUser = next;
  });

  await page.route("**/mcp", async (route) => {
    const body = JSON.parse(String(route.request().postData())) as { id?: number; method: string; params?: { name?: string; arguments?: Record<string, unknown> } };
    const headers: Record<string, string> = {
      "Content-Type": "application/json",
      "x-kubernaut-backend-incarnation": "e2e-approvals-incarnation",
    };
    if (body.method === "initialize") {
      headers["mcp-session-id"] = "e2e-mcp-session";
      await route.fulfill({
        status: 200,
        headers,
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: body.id,
          result: { protocolVersion: "2025-03-26", capabilities: {}, serverInfo: { name: "e2e-af", version: "1.0.0" } },
        }),
      });
      return;
    }
    if (body.method === "notifications/initialized") {
      await route.fulfill({ status: 202, headers, body: "" });
      return;
    }
    if (body.method === "tools/call") {
      const tool = body.params?.name;
      let payload: unknown;
      if (tool === "kubernaut_list_approval_requests") payload = rarListResult();
      else if (tool === "kubernaut_get_approval_request") payload = approvalDetail(decided());
      else if (tool === "kubernaut_approve") {
        options.onApprove?.(body.params?.arguments ?? {});
        payload = { status: "Approved", message: "Remediation approval Approved by op-e2e" };
      }
      else payload = {};
      await route.fulfill({
        status: 200,
        headers,
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: body.id,
          result: { content: [{ type: "text", text: JSON.stringify(payload) }] },
        }),
      });
      return;
    }
    await route.fulfill({ status: 200, headers, body: JSON.stringify({ jsonrpc: "2.0", id: body.id, result: {} }) });
  });

  // Chat endpoints (mounted behind the approvals screens), as in standalone.spec.
  await page.route("**/a2a/access", async (route) => {
    await route.fulfill({ status: 200 });
  });
  await page.route("**/.well-known/kubernaut-console-contract.json", async (route) => {
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ backend_incarnation: "e2e-process" }),
    });
  });
  await page.route("**/a2a/invoke", async (route) => {
    await route.fulfill({
      status: 200,
      headers: { "Content-Type": "text/event-stream", "x-kubernaut-backend-incarnation": "e2e-process" },
      body: `data: ${JSON.stringify({
        jsonrpc: "2.0",
        id: "e2e-invoke",
        result: {
          kind: "status-update",
          taskId: "e2e-task",
          contextId: "e2e-context",
          status: { state: "working", message: { role: "agent", parts: [{ kind: "text", text: "Working..." }] } },
        },
      })}\n\n`,
    });
  });
  await page.route("**/a2a/status", async (route) => {
    await route.fulfill({ status: 200, contentType: "application/json", body: "{}" });
  });
}

test.describe("Independent RAR approval review (#163)", () => {
  test("an independent reviewer discovers, reviews and approves a RAR without the originating chat", async ({ page }) => {
    let decided = false;
    const approveArgs: Record<string, unknown>[] = [];
    await stubApprovalsBackend(page, { decided: () => decided, onApprove: (args) => approveArgs.push(args) });

    await page.goto("/approvals");
    // Live inbox: the name-based list read, no fixture badge.
    await expect(page.getByRole("heading", { name: "Approvals", level: 1 })).toBeVisible();
    await expect(page.getByText("rar-rr-e2e")).toBeVisible();
    await expect(page.getByText("Live", { exact: true })).toBeVisible();
    await expect(page.getByText("Fixture data")).toHaveCount(0);

    // Open the review: the URL must follow (route is the single source of truth).
    await page.getByRole("button", { name: "Review rar-rr-e2e" }).click();
    await expect(page).toHaveURL(/\/approvals\/review\/rar-rr-e2e$/);
    await expect(page.getByRole("heading", { name: "Review and decide" })).toBeVisible();
    // Exact workflow identity from the recorded snapshot; never the compact recommendation.
    await expect(page.getByText("wf-e2e-memory")).toBeVisible();
    await expect(page.getByText("1.0.7")).toBeVisible();
    // Bounded parent evidence projection.
    await expect(page.getByTestId("approval-parent-evidence")).toBeVisible();
    await expect(page.getByText("spoke-e2e").first()).toBeVisible();
    // No browser-facing RAR UID row.
    await expect(page.getByText("RAR UID")).toHaveCount(0);

    // Decide: reason, confirm, live copy.
    await page.getByLabel("Decision reason").fill("Investigated and justified.");
    await page.getByRole("button", { name: "Approve" }).click();
    await expect(page.getByRole("dialog")).toContainText("before this decision is recorded");
    await expect(page.getByRole("dialog")).toContainText("This submits the recorded decision");
    decided = true;
    await page.getByRole("button", { name: "Confirm Approved" }).click();
    // Accepted via the authoritative reread: server-recorded attribution.
    await expect(page.getByText("Approved by op-e2e")).toBeVisible();
    await expect(page.getByText("Reason not returned by the read")).toBeVisible();
    // The write carried the reviewed-content binding from the read, verbatim
    // (kubernaut#2760 / console #2783).
    expect(approveArgs).toHaveLength(1);
    expect(approveArgs[0]).toMatchObject({ rar_name: "rar-rr-e2e", decision: "Approved", review_token: REVIEW_TOKEN });

    // Back to the inbox navigates the URL and re-renders the list.
    await page.getByRole("button", { name: "← Back to Approvals" }).click();
    await expect(page).toHaveURL(/\/approvals$/);
    await expect(page.getByText("rar-rr-e2e")).toBeVisible();
    await expect(page.getByRole("heading", { name: "Review and decide" })).toHaveCount(0);
  });

  test("a reload starts a fresh session: no prior draft, receipt or late read reappears", async ({ page }) => {
    await stubApprovalsBackend(page);
    await page.goto("/approvals/review/rar-rr-e2e");
    await expect(page.getByRole("heading", { name: "Review and decide" })).toBeVisible();
    await page.getByLabel("Decision reason").fill("A draft reason that must not survive reload.");

    await page.reload();
    await expect(page.getByRole("heading", { name: "Review and decide" })).toBeVisible();
    // The reason draft was in-memory only: it cannot reappear.
    await expect(page.getByLabel("Decision reason")).toHaveValue("");
    await expect(page.getByText("A draft reason that must not survive reload.")).toHaveCount(0);
  });

  test("a sign-out notification fences the approvals session without losing the deep link", async ({ page }) => {
    await stubApprovalsBackend(page);
    await page.goto("/approvals/review/rar-rr-e2e");
    await expect(page.getByRole("heading", { name: "Review and decide" })).toBeVisible();

    // Broadcast a sign-out notification from a second same-origin page, as
    // another tab would: storage events and BroadcastChannel messages never
    // fire in the page that originated them.
    const other = await page.context().newPage();
    await other.goto("/");
    await other.evaluate((channelName: string) => {
      const channel = new BroadcastChannel(channelName);
      channel.postMessage({ type: "kubernaut-console-auth-changed", action: "signout-started" });
      channel.close();
    }, AUTH_NOTIFICATION_CHANNEL);
    await other.close();

    await expect(page.getByRole("heading", { name: "Approvals", level: 1 })).toBeVisible();
    await expect(page.getByText(/fenced until it is re-verified/i)).toBeVisible();
    await expect(page.getByRole("link", { name: "Sign in" })).toHaveAttribute("href", "/oauth2/sign_in");
    // No decision form remains reachable from the prior session.
    await expect(page.getByRole("button", { name: "Approve" })).toHaveCount(0);
  });
});
