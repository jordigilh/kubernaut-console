import { expect, test, type Route } from "@playwright/test";

// Cross-stack validation for #171: the real standalone app (production
// entrypoint, real ConsoleApp routing, the investigations session wiring and
// the scoped MCP seam) against contract-shaped JSON-RPC responses for the
// landed kubernaut reads (kubernaut_list_remediations /
// kubernaut_get_remediation). The network is fully mocked at the /mcp
// surface — no real AF is available in this lane; deployed-stack validation
// belongs to the live lane (#215).

const json = (body: unknown) => JSON.stringify(body);

/** Answers the scoped client's JSON-RPC handshake and tool calls. */
function mcpHandler(toolResult: (name: string, args: Record<string, unknown>) => unknown): (route: Route) => Promise<void> {
  return async (route) => {
    const request = JSON.parse(route.request().postData() ?? "{}") as { id?: number; method?: string };
    const headers = { "content-type": "application/json", "mcp-session-id": "e2e-session" };
    if (request.method === "initialize") {
      await route.fulfill({
        status: 200,
        headers,
        body: json({
          jsonrpc: "2.0",
          id: request.id,
          result: { protocolVersion: "2025-03-26", capabilities: {}, serverInfo: { name: "af-e2e", version: "1.0.0" } },
        }),
      });
      return;
    }
    if (request.method === "notifications/initialized") {
      await route.fulfill({ status: 200, headers, body: "" });
      return;
    }
    if (request.method === "tools/call") {
      const params = (route.request().postDataJSON() as { params?: { name?: string; arguments?: Record<string, unknown> } }).params ?? {};
      await route.fulfill({
        status: 200,
        headers,
        body: json({
          jsonrpc: "2.0",
          id: request.id,
          result: { content: [{ type: "text", text: json(toolResult(params.name ?? "", params.arguments ?? {})) }] },
        }),
      });
      return;
    }
    await route.fulfill({ status: 200, headers, body: json({ jsonrpc: "2.0", id: request.id, result: {} }) });
  };
}

const listPayload = {
  remediations: [
    { id: "rr-e2e-a", namespace: "kubernaut-system", name: "rr-e2e-a", phase: "Investigating", kind: "Deployment", target: "api-server" },
    { id: "rr-e2e-b", namespace: "kubernaut-system", name: "rr-e2e-b", phase: "", kind: null, target: null },
  ],
  count: 2,
};

const casePayload = { id: "rr-e2e-a", namespace: "kubernaut-system", name: "rr-e2e-a", phase: "Investigating", kind: "Deployment", target: "api-server" };

test.beforeEach(({ page }) => {
  // This lane must never reach a real service: unrouted requests fail closed.
  page.route("**/api/**", (route) => route.fulfill({ status: 503, contentType: "application/json", body: json({ state: "unavailable", message: "unrouted" }) }));
  page.route("**/mcp", (route) => route.fulfill({ status: 503, contentType: "application/json", body: json({ error: "unrouted" }) }));
});

test("renders the live recorded-investigations list with honest paging and unknowns", async ({ page }) => {
  await page.route("**/mcp", mcpHandler((name) => (name === "kubernaut_list_remediations" ? listPayload : casePayload)));
  await page.goto("/investigations");
  await expect(page.getByRole("heading", { name: "Recorded remediation cases", level: 1 })).toBeVisible();
  await expect(page.getByText("Loaded cases: 2")).toBeVisible();
  await expect(page.getByText(/one loaded page of authorized rows, not a total/)).toBeVisible();
  await expect(page.getByRole("row", { name: /rr-e2e-a/ }).getByText("Deployment/api-server")).toBeVisible();
  // An empty phase is an explicit marker, never a blank cell.
  await expect(page.getByRole("row", { name: /rr-e2e-b/ }).getByText("Not yet recorded")).toBeVisible();
  // Alert scope is not supplied by the read: no inference from target.
  await expect(page.getByText(/Per-case alert scope: not supplied by this read/)).toBeVisible();
  // No workspace affordance exists.
  await expect(page.getByRole("button", { name: /Open existing workspace/ })).toHaveCount(0);
});

test("drills in to the exact recorded case and states what is not supplied", async ({ page }) => {
  await page.route("**/mcp", mcpHandler((name, args) => (name === "kubernaut_get_remediation" ? casePayload : listPayload)));
  await page.goto("/investigations/case/rr-e2e-a");
  await expect(page.getByRole("heading", { name: "Recorded case", level: 1 })).toBeVisible();
  await expect(page.getByText("RR ID: rr-e2e-a")).toBeVisible();
  await expect(page.getByText("Recorded lifecycle: Investigating")).toBeVisible();
  await expect(page.getByText(/Original alert scope: not supplied by this read/)).toBeVisible();
  await expect(page.getByText(/No verified existing-workspace relationship is supplied/)).toBeVisible();
});

test("maps typed failures to their honest read states with no data leak", async ({ page }) => {
  const errorEnvelope = (message: string) => async (route: Route) => {
    const request = JSON.parse(route.request().postData() ?? "{}") as { id?: number; method?: string };
    if (request.method === "initialize") {
      await route.fulfill({ status: 200, contentType: "application/json", headers: { "mcp-session-id": "e2e-session" }, body: json({ jsonrpc: "2.0", id: request.id, result: { protocolVersion: "2025-03-26", capabilities: {}, serverInfo: { name: "af-e2e", version: "1.0.0" } } }) });
      return;
    }
    if (request.method === "notifications/initialized") {
      await route.fulfill({ status: 200, headers: { "mcp-session-id": "e2e-session" }, body: "" });
      return;
    }
    await route.fulfill({ status: 200, contentType: "application/json", headers: { "mcp-session-id": "e2e-session" }, body: json({ jsonrpc: "2.0", id: request.id, error: { code: -32000, message } }) });
  };
  // permission denied (checkRBAC marker): forbidden, nothing rendered.
  await page.route("**/mcp", errorEnvelope("permission denied: role lacks access to kubernaut_list_remediations"));
  await page.goto("/investigations");
  await expect(page.getByText(/Access denied/)).toBeVisible();
  await expect(page.getByText(/rr-e2e-|Loaded cases:/)).toHaveCount(0);

  // not found (verified marker): missing, no fallback row.
  await page.route("**/mcp", errorEnvelope("not found: the requested resource does not exist"));
  await page.goto("/investigations/case/rr-gone");
  await expect(page.getByText(/Missing or out of scope/)).toBeVisible();
  await expect(page.getByText(/RR ID:/)).toHaveCount(0);
});

test("keeps browser history semantics between list and case", async ({ page }) => {
  await page.route("**/mcp", mcpHandler((name) => (name === "kubernaut_list_remediations" ? listPayload : casePayload)));
  await page.goto("/investigations");
  await page.getByRole("button", { name: "Open case rr-e2e-a" }).click();
  await expect(page.getByRole("heading", { name: "Recorded case", level: 1 })).toBeVisible();
  await page.goBack();
  await expect(page.getByRole("heading", { name: "Recorded remediation cases", level: 1 })).toBeVisible();
});
