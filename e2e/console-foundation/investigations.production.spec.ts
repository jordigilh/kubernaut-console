import { expect, test, type Route } from "@playwright/test";

// Cross-stack validation for #171 / kubernaut#2763 (merged from issue #2757):
// the real standalone app (production entrypoint, real ConsoleApp routing,
// the createInvestigationsReadService wiring) against contract-shaped API
// Frontend responses for the three REST console reads. The network is fully
// mocked at the frozen-contract surface — no real AF is available in this
// lane; the deployed-stack validation runs in the live lane (#215).

const CASES = "/api/v1/console/remediation-cases";
const observedAt = "2026-12-04T12:00:00Z";

const fulfill = (route: Route, status: number, body: unknown) =>
  route.fulfill({ status, contentType: "application/json", body: JSON.stringify(body) });

const contractCase = (overrides: Record<string, unknown> = {}): Record<string, unknown> => ({
  id: "rr-e2e-a",
  namespace: "kubernaut-system",
  name: "rr-e2e-a",
  spec: {
    target: { kind: "Deployment", name: "api-server", namespace: "kubernaut-system" },
    cluster_id: "cluster-e2e",
    alert: { signal_name: "HighErrorRate", severity: "warning", signal_type: "prometheus" },
  },
  lifecycle: {
    overall_phase: "Analyzing",
    phase_progress: { processing_start_time: observedAt },
    conditions: [{ type: "Progressing", status: "True" }],
    completion_status: {},
  },
  attribution: {
    operator_audit: { last_modified_by: "operator-a", last_modified_at: observedAt },
    audit_recorded: { acting_users: ["operator-a"], truncated: false },
    not_recorded: [],
  },
  ...overrides,
});

// The list row schema is flat (ConsoleRemediationCaseSummary), unlike the
// nested case detail; build rows separately for clarity.
const listRow = (overrides: Record<string, unknown> = {}): Record<string, unknown> => ({
  id: "rr-e2e-a",
  name: "rr-e2e-a",
  namespace: "kubernaut-system",
  phase: "Analyzing",
  target: "Deployment/api-server",
  alert: { signal_name: "HighErrorRate", severity: "warning" },
  started_at: observedAt,
  ...overrides,
});

const listEnvelope = (overrides: Record<string, unknown> = {}): Record<string, unknown> => ({
  state: "success",
  source: "remediation-request",
  observed_at: observedAt,
  completeness: "complete",
  cases: [listRow(), listRow({ id: "rr-e2e-b", name: "rr-e2e-b", phase: undefined, target: undefined, alert: { signal_name: "DiskPressure" }, started_at: undefined })],
  paging: { limit: 50, has_more: false },
  ...overrides,
});

const detailEnvelope = (overrides: Record<string, unknown> = {}): Record<string, unknown> => ({
  state: "success",
  source: "remediation-request",
  observed_at: observedAt,
  freshness: { state: "fresh", as_of: observedAt },
  completeness: "complete",
  case: contractCase(),
  ...overrides,
});

const workspaceEnvelope = (overrides: Record<string, unknown> = {}): Record<string, unknown> => ({
  state: "success",
  source: "remediation-request",
  observed_at: observedAt,
  rr_id: "rr-e2e-a",
  verification: { outcome: "verified", method: "owner-reference-gvk-name-uid" },
  workspace: { session_name: "is-rr-e2e-a", phase: "Active", created_at: observedAt },
  ...overrides,
});

test.beforeEach(({ page }) => {
  // This lane must never reach a real service: every /api request is routed.
  page.route("**/api/**", (route) => fulfill(route, 503, { state: "unavailable", message: "unrouted" }));
});

test("renders the live recorded-investigations list with honest paging", async ({ page }) => {
  await page.route(`**${CASES}`, (route) => fulfill(route, 200, listEnvelope()));
  await page.goto("/investigations");
  await expect(page.getByRole("heading", { name: "Recorded remediation cases", level: 1 })).toBeVisible();
  await expect(page.getByText("Loaded cases: 2")).toBeVisible();
  await expect(page.getByText(/not a total; no paging total exists/)).toBeVisible();
  await expect(page.getByRole("row", { name: /rr-e2e-a/ }).getByText(/HighErrorRate/)).toBeVisible();
  // An absent phase is an explicit marker, never a blank cell.
  await expect(page.getByRole("row", { name: /rr-e2e-b/ }).getByText("Not yet recorded")).toBeVisible();
  // No workspace affordance on the list.
  await expect(page.getByRole("button", { name: /Open existing workspace/ })).toHaveCount(0);
});

test("appends continuation pages through the opaque cursor only", async ({ page }) => {
  // Registration order matters (most recent wins): the cursor-specific route
  // is registered last so it takes precedence over the bare first-page one.
  await page.route(`**${CASES}`, (route) => fulfill(route, 200, listEnvelope({ cases: [listRow(), listRow({ id: "rr-e2e-b", name: "rr-e2e-b", alert: { signal_name: "DiskPressure" } })], paging: { limit: 2, has_more: true, next_cursor: "v1:2" } })));
  await page.route(`**${CASES}?cursor=v1%3A2`, (route) => fulfill(route, 200, listEnvelope({ cases: [listRow({ id: "rr-e2e-c", name: "rr-e2e-c" })], paging: { limit: 2, has_more: false } })));
  await page.goto("/investigations");
  await expect(page.getByText("Loaded cases: 2")).toBeVisible();
  await expect(page.getByText(/More cases may exist/)).toBeVisible();
  await page.getByRole("button", { name: "Load more cases" }).click();
  await expect(page.getByText("Loaded cases: 3")).toBeVisible();
});

test("drills in to the exact recorded case and renders the verified workspace affordance", async ({ page }) => {
  await page.route(`**${CASES}/rr-e2e-a`, (route) => fulfill(route, 200, detailEnvelope()));
  await page.route(`**${CASES}/rr-e2e-a/workspace`, (route) => fulfill(route, 200, workspaceEnvelope()));
  await page.goto("/investigations/case/rr-e2e-a");
  await expect(page.getByRole("heading", { name: "Recorded case", level: 1 })).toBeVisible();
  await expect(page.getByText("RR ID: rr-e2e-a")).toBeVisible();
  await expect(page.getByText("Recorded lifecycle: Analyzing")).toBeVisible();
  await expect(page.getByText("HighErrorRate")).toBeVisible();
  await expect(page.getByText(/operator-a at 2026-12-04T12:00:00Z \(mutation attribution only\)/)).toBeVisible();
  await expect(page.getByText(/Related records: not supplied by this read/)).toBeVisible();
  await expect(page.getByText(/Verified existing workspace: is-rr-e2e-a/)).toBeVisible();
  await page.getByRole("button", { name: "Open existing workspace rr-e2e-a" }).click();
  await expect(page.getByRole("heading", { name: "Interactive workspace", level: 1 })).toBeVisible();
});

test("renders no workspace affordance for unverified outcomes", async ({ page }) => {
  await page.route(`**${CASES}/rr-e2e-a`, (route) => fulfill(route, 200, detailEnvelope()));
  await page.route(`**${CASES}/rr-e2e-a/workspace`, (route) => fulfill(route, 200, workspaceEnvelope({ verification: { outcome: "unverified", method: "owner-reference-gvk-name-uid" }, workspace: undefined })));
  await page.goto("/investigations/case/rr-e2e-a");
  await expect(page.getByText(/No verified existing-workspace relationship/)).toBeVisible();
  await expect(page.getByRole("button", { name: /Open existing workspace/ })).toHaveCount(0);
});

test("maps typed failures to their honest read states with no data leak", async ({ page }) => {
  // 403 forbidden: capability not granted (the pending operator ClusterRole
  // follow-up renders exactly this state) — nothing is shown.
  await page.route(`**${CASES}`, (route) => fulfill(route, 403, { state: "forbidden", message: "Capability not granted.", request_id: "r-1" }));
  await page.goto("/investigations");
  await expect(page.getByText(/Access denied/)).toBeVisible();
  await expect(page.getByText(/rr-e2e-|Loaded cases:/)).toHaveCount(0);

  // 404 on detail: never another record or the list.
  await page.route(`**${CASES}/rr-gone`, (route) => fulfill(route, 404, { state: "not_found", message: "Unknown reference.", request_id: "r-2" }));
  await page.goto("/investigations/case/rr-gone");
  await expect(page.getByText(/Missing or out of scope/)).toBeVisible();
  await expect(page.getByText(/RR ID:/)).toHaveCount(0);

  // 503 unavailable (endpoint not wired in this deployment): explicit retry,
  // no fixture fallback.
  await page.route(`**${CASES}`, (route) => fulfill(route, 503, { state: "unavailable", message: "Not wired.", request_id: "r-3" }));
  await page.goto("/investigations");
  await expect(page.getByText(/Unavailable/)).toBeVisible();
  await expect(page.getByRole("button", { name: "Retry Investigation" })).toBeVisible();
  await expect(page.getByText(/rr-e2e-|Loaded cases:|Synthetic fixture/)).toHaveCount(0);
});

test("renders the workspace route's verified context with an honest conversation note", async ({ page }) => {
  await page.route(`**${CASES}/rr-e2e-a/workspace`, (route) => fulfill(route, 200, workspaceEnvelope()));
  await page.goto("/investigations/workspace/rr-e2e-a");
  await expect(page.getByRole("heading", { name: "Interactive workspace", level: 1 })).toBeVisible();
  await expect(page.getByText("RR ID: rr-e2e-a")).toBeVisible();
  await expect(page.getByText("Workspace session: is-rr-e2e-a")).toBeVisible();
  await expect(page.getByText("Session phase: Active")).toBeVisible();
  await expect(page.getByText("Verification method: owner-reference-gvk-name-uid")).toBeVisible();
  await expect(page.getByText(/Source: remediation-request · Observed: 2026-12-04T12:00:00Z/)).toBeVisible();
  // The conversation surface is honestly not-live-ready; no second chat mounts.
  // #238/#358 (ADR-014 §5): this VITE_MOCK_A2A=true lane's mock user carries
  // no server session id, so the host's fail-closed qualification yields no
  // binding here — the runtime assertion below IS the honest gate-closed
  // state: the workspace offers no open affordance, and with no pane opened
  // there is NO composer document-wide (the dock is the single conversation
  // surface; its FAB is the only entry). The conversation did not move.
  await expect(page.getByText(/interactive conversation surface is not live-ready/)).toBeVisible();
  const workspaceScreen = page.locator('.kn-investigations-live[data-screen="investigations.workspace"]');
  await expect(workspaceScreen.getByLabel("Type your message")).toHaveCount(0);
  await expect(workspaceScreen.getByRole("log", { name: "Conversation" })).toHaveCount(0);
  await expect(page.getByLabel("Type your message")).toHaveCount(0);
  // #373 cutover (rule 1): the session entry lives on the Investigations
  // LIST only — a case-less open on the workspace route would strand (no
  // qualified binding ⇒ no seat; the raw gate blocks the window). The
  // dock-era FAB assertion went with the dock composition.
  await expect(page.getByRole("button", { name: /new investigation/i })).toHaveCount(0);
  await expect(page.getByRole("link", { name: "Back to case rr-e2e-a" })).toHaveAttribute("href", "/investigations/case/rr-e2e-a");
});

test("withholds all session data on the workspace route for unverified outcomes", async ({ page }) => {
  await page.route(`**${CASES}/rr-e2e-a/workspace`, (route) => fulfill(route, 200, workspaceEnvelope({ verification: { outcome: "unverified", method: "owner-reference-gvk-name-uid" }, workspace: undefined })));
  await page.goto("/investigations/workspace/rr-e2e-a");
  await expect(page.getByText(/No verified existing-workspace relationship/)).toBeVisible();
  await expect(page.getByText(/Workspace session:|Session phase:|Verification method:/)).toHaveCount(0);
});

test("fails the workspace route closed on denied and missing reads", async ({ page }) => {
  await page.route(`**${CASES}/rr-secret/workspace`, (route) => fulfill(route, 403, { state: "forbidden", message: "Capability not granted.", request_id: "r-4" }));
  await page.goto("/investigations/workspace/rr-secret");
  await expect(page.getByText(/Access denied/)).toBeVisible();
  await expect(page.getByText(/Workspace session:|RR ID:/)).toHaveCount(0);

  await page.route(`**${CASES}/rr-gone/workspace`, (route) => fulfill(route, 404, { state: "not_found", message: "Unknown reference.", request_id: "r-5" }));
  await page.goto("/investigations/workspace/rr-gone");
  await expect(page.getByText(/Missing or out of scope/)).toBeVisible();
  await expect(page.getByText(/Workspace session:|RR ID:/)).toHaveCount(0);
});

test("fails the workspace route closed on a mismatched rr_id echo (exact-identity binding)", async ({ page }) => {
  // The envelope echoes a different rr_id than the request: the adapter
  // fails closed as missing — never another record's session data.
  await page.route(`**${CASES}/rr-e2e-a/workspace`, (route) => fulfill(route, 200, workspaceEnvelope({ rr_id: "rr-other" })));
  await page.goto("/investigations/workspace/rr-e2e-a");
  await expect(page.getByText(/Missing or out of scope/)).toBeVisible();
  await expect(page.getByText(/Workspace session:|Verification method:/)).toHaveCount(0);
});

test("renders the honest unavailable state with explicit retry on the workspace route", async ({ page }) => {
  await page.route(`**${CASES}/rr-e2e-a/workspace`, (route) => fulfill(route, 503, { state: "unavailable", message: "Not wired.", request_id: "r-6" }));
  await page.goto("/investigations/workspace/rr-e2e-a");
  await expect(page.getByText(/Unavailable/)).toBeVisible();
  await expect(page.getByRole("button", { name: "Retry Investigation" })).toBeVisible();
  await expect(page.getByText(/Workspace session:|RR ID:|Verification method:/)).toHaveCount(0);
});

test("keeps browser history semantics between list and case", async ({ page }) => {
  await page.route(`**${CASES}`, (route) => fulfill(route, 200, listEnvelope()));
  await page.route(`**${CASES}/rr-e2e-a`, (route) => fulfill(route, 200, detailEnvelope()));
  await page.route(`**${CASES}/rr-e2e-a/workspace`, (route) => fulfill(route, 200, workspaceEnvelope()));
  await page.goto("/investigations");
  await page.getByRole("button", { name: "Open case rr-e2e-a" }).click();
  await expect(page.getByRole("heading", { name: "Recorded case", level: 1 })).toBeVisible();
  await page.goBack();
  await expect(page.getByRole("heading", { name: "Recorded remediation cases", level: 1 })).toBeVisible();
});

test("keeps browser history semantics through the workspace route", async ({ page }) => {
  await page.route(`**${CASES}/rr-e2e-a`, (route) => fulfill(route, 200, detailEnvelope()));
  await page.route(`**${CASES}/rr-e2e-a/workspace`, (route) => fulfill(route, 200, workspaceEnvelope()));
  await page.goto("/investigations/case/rr-e2e-a");
  await page.getByRole("button", { name: "Open existing workspace rr-e2e-a" }).click();
  await expect(page.getByRole("heading", { name: "Interactive workspace", level: 1 })).toBeVisible();
  await page.goBack();
  await expect(page.getByRole("heading", { name: "Recorded case", level: 1 })).toBeVisible();
  await page.goForward();
  await expect(page.getByRole("heading", { name: "Interactive workspace", level: 1 })).toBeVisible();
});

test("fails a malformed rrId reference closed with no session data", async ({ page }) => {
  // A malformed reference never reaches the network (the adapter rejects it
  // before fetching); the catch-all route proves no request is attempted.
  let requested = false;
  await page.route("**/api/**", async (route) => {
    requested = true;
    fulfill(route, 503, { state: "unavailable", message: "unrouted" });
  });
  await page.goto("/investigations/workspace/BAD_ID");
  await expect(page.getByText(/Missing or out of scope/)).toBeVisible();
  await expect(page.getByText(/Workspace session:|RR ID:|Verification method:/)).toHaveCount(0);
  expect(requested).toBe(false);
});
