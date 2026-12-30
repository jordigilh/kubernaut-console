import { execFileSync } from "node:child_process";
import { test, expect, type Page } from "@playwright/test";

// issue #217 / kubernaut#2751 (DD-AF-020, #699): the Workflows screen's live
// catalog read, validated end to end against the real browser → real API
// Frontend → real etcd RemediationWorkflow/ActionType CRD chain in this
// disposable Kind lane.
//
// This suite asserts the browser-side journey only — the upstream API-level
// contract journey (typed envelopes, filter/paging validation, wire hygiene,
// SA rejection, persona SARs) is pinned by kubernaut's own
// console_workflowread_*_test.go suites (kubernaut#2752), the adapter and
// composition behavior by PR #211's unit suites (workflows-read.test.ts,
// workflows-page.test.tsx, ConsoleApp.test.tsx) and the PR-blocking mocked
// browser tier (e2e/console-foundation/workflows.production.spec.ts,
// e2e/accessibility.spec.ts). What only this lane can prove is the composed
// production seam: the deployed ConsoleApp's `workflowsRead` wiring
// (packages/standalone/src/App.tsx, createWorkflowsRead through the
// same-origin reverse proxy) reaching AF's per-request named-capability SAR
// authorization against the seeded catalog CRs.
//
// Control objectives carried by the assertions below (framed for the
// browser side of this contract; the upstream API-level registry is the
// same AC-6/SI-10/CC7.2 set as #215's clusters lane):
//   FedRAMP AC-6  — the granted persona reads only what its explicitly
//                   staged external ClusterRoleBinding authorizes; the deny
//                   persona (reader-user, group console-remediation-reader)
//                   gets the server-authoritative 403 forbidden envelope
//                   rendered as Access denied with every catalog record
//                   withheld, and a Kubernetes service-account identity is
//                   rejected on this human-console surface (upstream
//                   rejectServiceAccount, kubernaut#2752)
//   FedRAMP SI-10 — honest fail-closed states: the 404 not_found envelope
//                   renders Missing with no fallback record, filters only
//                   ever narrow the loaded read (a no-match combination is
//                   a valid empty inside a ready read, never a widened
//                   list), and a truncated default page (nextCursor) is
//                   presented as the honest Partial read state with its
//                   loaded-page counts, never as the whole catalog
//   SOC2 CC7.2    — the exact seeded record renders (content-hash id,
//                   version, stored whenNotToUse/preconditions) verbatim
//                   from the typed backend response, with authoritative
//                   provenance (source, observedAt RFC 3339) that is
//                   never synthesized
//   OWASP ASVS V4.2/V5 — authorization is enforced server-side per request
//                   (per-read named-capability SARs); the browser never
//                   receives catalog content for the deny persona, and the
//                   page mounts zero operational controls (no select/run/
//                   parameter editing) even for the granted persona
//
// Exact test conditions (live-lane conventions — see e2e/live/README.md):
//   - Kubernaut, operator and demo-scenarios images resolve to their main
//     HEAD at run time; the exact SHAs are recorded in the run's provenance
//     manifest (live-e2e-provenance-<run_id> artifact). The contract under
//     test is kubernaut#2752 (spec api/apifrontend/openapi/
//     apifrontend-v1.yaml, paths /api/v1/console/workflows and
//     /api/v1/console/workflows/{workflowID}; id-only detail resolution per
//     the 2026-12-02 maintainer decision — a `?version=` query hard-fails
//     400 by design and this spec asserts none is ever sent). No pin bump:
//     resolve-pins picks the merged contract up automatically.
//   - The seeded catalog is kubernaut-demo-scenarios'
//     deploy/remediation-workflows/** applied to kubernaut-system by the
//     lane's kind-seed-prerequisites.sh, which also waits for registration
//     (status.workflowId + Active), and kind-preflight.sh pins the exact
//     crashloop-rollback-v1 → RollbackDeployment fixture facts this spec
//     asserts against. The catalog is hub-global, so every test runs in
//     BOTH lane topologies (local and fleet) — unlike #215's clusters
//     lane, there is no fleet-only branch to skip.
//   - Persona grant (the open kubernaut-operator#662 persona-mapping
//     dependency, staged explicitly per the lane's seeding conventions):
//     DD-662's permanent model is deny-by-default with NO implicit persona
//     binding — the operator renders the coarse `kubernaut-console-reader`
//     ClusterRole (8 capabilities since #704, including
//     kubernaut_list_workflows / kubernaut_get_workflow per #699) and the
//     only supported bind path is an administrator-owned external
//     ClusterRoleBinding. This spec applies that exact sanctioned path in
//     its file-scoped beforeAll: a harness-owned ClusterRole mirroring
//     upstream's BuildConsoleClusterReaderRBACManifest shape
//     (kubernaut test/infrastructure/console_cluster_rbac.go — a
//     harness-owned role so the lane stays independent of operator bundle
//     timing) granting only the two workflow read capabilities, bound to
//     the demo IdP group (default `sre`; override
//     LIVE_E2E_WORKFLOW_READER_GROUP for other realms), then proves both
//     SARs allow for the demo user before any test runs. Idempotent via
//     `kubectl auth reconcile`; removed again in the file-scoped afterAll.
//     Ad-hoc non-Kind runs with no kube access must provision the grant
//     documented above (or `oc apply` the same manifest) — the suite fails
//     loudly rather than skipping, per the skip-allowlist philosophy.
//     Tiering: the core seam tests (catalog/filters/action-types/detail/
//     404/deny-403) fail loudly on env-absence because a lane that silently
//     skipped them would pass while proving nothing; the paging group and
//     the SA wire probe are additive lane-shaped extensions and declare
//     their skips, which the skip-allowlist gate keeps visible.
//   - The deny persona is the same realm's reader-user (group
//     console-remediation-reader), which holds only the remediation-case
//     reader grants (kubernaut#2757) — no workflow capability, so AF
//     denies fail-closed by the per-request SAR.
//   - completeness=partial honest rendering: NOT stageable on this lane.
//     The projection skips a source record only when it has no resolvable
//     identity (no status.workflowId / spec.version), but the
//     RemediationWorkflow CRD marks spec.version Required with a semver
//     pattern, and the admission webhook registers every CRD-valid CR
//     immediately (authwebhook sets status.workflowId in
//     updateCRDStatus) — so an unresolvable-identity record cannot be
//     created. The skipped-record → partial path stays covered upstream
//     (console_workflowread service tests) and adapter-side
//     (workflows-read.test.ts maps completeness=partial to the Partial
//     state). What this lane DOES stage live is the other partial signal:
//     a default read truncated by nextCursor (below).
//   - Paging (limit/cursor, nextCursor continuation): the lane stages the
//     "catalog exceeds the default page" condition deterministically in
//     the paging test's own beforeAll — 100 additional valid
//     RemediationWorkflow CRs (exact copies of the seeded
//     crashloop-rollback-v1 manifest with unique metadata.name, so the CRD
//     schema and the admission webhook accept them), pushing the ready
//     catalog past the upstream default limit of 100
//     (workflowread.DefaultLimit). The default browser read then carries
//     nextCursor → the page renders the honest Partial state with exactly
//     the loaded page, and the same browser identity walks the
//     limit/cursor continuation at the wire to prove no record is silently
//     dropped. The probe CRs are deleted in the test's afterAll, and this
//     file runs last in the lane's alphabetical spec order (workers=1,
//     serial), so no other suite ever observes them.
//
// Baseline: the browser-level mechanics were first validated live in the
// #113/#215 joint console↔AF sessions (2026-12-03, helios08); this spec
// pins them in CI on the disposable lane, which is the ongoing proof.

// ── Lane kube access (extends helpers.ts's ground-truth contract —
// LIVE_E2E_KUBE_TOOL / LIVE_E2E_HUB_KUBECONFIG / HUB_KUBECONFIG, plus a
// plain-KUBECONFIG fallback and a kubectl default for lanes without oc) ────

const KUBE_PROCESS_TIMEOUT_MS = 45_000;

/** True when the lane's kube tool + kubeconfig contract is available. */
function kubeAvailable(): boolean {
  const kubeconfig = process.env.LIVE_E2E_HUB_KUBECONFIG ?? process.env.HUB_KUBECONFIG ?? process.env.KUBECONFIG;
  return kubeconfig !== undefined && kubeconfig !== "";
}

function execKube(args: string[], options: { input?: string } = {}): string {
  const tool = process.env.LIVE_E2E_KUBE_TOOL ?? "kubectl";
  const kubeconfig = process.env.LIVE_E2E_HUB_KUBECONFIG ?? process.env.HUB_KUBECONFIG ?? process.env.KUBECONFIG;
  return execFileSync(
    tool,
    ["--request-timeout", "30s", ...(kubeconfig ? ["--kubeconfig", kubeconfig] : []), ...args],
    {
      encoding: "utf-8",
      timeout: KUBE_PROCESS_TIMEOUT_MS,
      killSignal: "SIGKILL",
      // Full-collection listings (-o json over every RemediationWorkflow CR,
      // managedFields included) are multiples of the 1 MB child-process
      // default — a healthy cluster must not fail the capture on
      // ERR_CHILD_PROCESS_STDIO_MAXBUFFER.
      maxBuffer: 16 * 1024 * 1024,
      ...(options.input !== undefined ? { input: options.input } : {}),
    },
  );
}

/** The granted persona's IdP group (kind lane Keycloak: `sre`). */
const readerGroup = process.env.LIVE_E2E_WORKFLOW_READER_GROUP ?? "sre";
/** The granted persona's username for the impersonated SAR probe. */
const sarProbeUser = process.env.LIVE_E2E_KEYCLOAK_USERNAME ?? "sre-user";
/** The deny persona: reader-user holds only the remediation-case reader
 * grants. Persona independence (#444): the deny password never falls
 * back to the sre OWNER persona's LIVE_E2E_KEYCLOAK_PASSWORD — a drifted
 * LIVE_E2E_DENY_PASSWORD must fail loud at token mint (reader-user + the
 * owner's password → 401), never silently borrow the owner persona's
 * credential (AC-6). */
const denyUsername = process.env.LIVE_E2E_DENY_USERNAME ?? "reader-user";
const denyPassword = process.env.LIVE_E2E_DENY_PASSWORD ?? "password";

/** Read states settle within the adapter's own 10s deadline; the poll budget
 * only covers slow login redirects (deny persona) and the first read after
 * navigation. */
const WORKFLOWS_READ_TIMEOUT_MS = 120_000;

// ── Grant staging (explicit, idempotent, DD-662's sanctioned path) ────────

const WORKFLOW_READ_CAPABILITIES = ["kubernaut_list_workflows", "kubernaut_get_workflow"] as const;

function buildWorkflowReaderRBACManifest(group: string): string {
  // Harness-owned role + external binding, mirroring upstream's
  // BuildConsoleClusterReaderRBACManifest (same apiGroups/resources/verbs —
  // a harness-owned role so the lane stays independent of operator bundle
  // timing); grants nothing else — no tool calls, no target resources.
  let manifest = `---
apiVersion: rbac.authorization.k8s.io/v1
kind: ClusterRole
metadata:
  name: kubernaut-console-workflow-reader
  labels:
    app.kubernetes.io/part-of: kubernaut-e2e
    kubernaut.ai/demo-rbac: "2751"
rules:
- apiGroups: ["kubernaut.ai"]
  resources: ["tools"]
  verbs: ["use"]
  resourceNames:
`;
  for (const capability of WORKFLOW_READ_CAPABILITIES) manifest += `  - ${capability}\n`;
  manifest += `---
apiVersion: rbac.authorization.k8s.io/v1
kind: ClusterRoleBinding
metadata:
  name: kubernaut-console-workflow-reader-${group}-binding
  labels:
    app.kubernetes.io/part-of: kubernaut-e2e
    kubernaut.ai/demo-rbac: "2751"
roleRef:
  apiGroup: rbac.authorization.k8s.io
  kind: ClusterRole
  name: kubernaut-console-workflow-reader
subjects:
  - kind: Group
    name: ${group}
    apiGroup: rbac.authorization.k8s.io
`;
  return manifest;
}

/** Probes one capability SAR with explicit resource attributes — not
 * `kubectl auth can-i`, whose `use tools/<name>` form cannot name the
 * synthetic resource's API group and would submit an empty-group review
 * that never matches the operator's kubernaut.ai rule (CodeRabbit round 4).
 * SubjectAccessReview with explicit user + groups mirrors upstream's
 * client-go SAR discipline; returns status.allowed. */
function probeCapabilityAllowed(capability: string): boolean {
  const review = `---
apiVersion: authorization.k8s.io/v1
kind: SubjectAccessReview
spec:
  user: ${sarProbeUser}
  groups:
    - ${readerGroup}
  resourceAttributes:
    group: kubernaut.ai
    resource: tools
    verb: use
    name: ${capability}
`;
  const raw = execKube(["create", "-f", "-", "-o", "json"], { input: review });
  const { status } = JSON.parse(raw) as { status?: { allowed?: boolean } };
  return status?.allowed === true;
}

/** Bounded poll until both capability SARs allow for the demo user —
 * upstream's own waitForConsoleClusterReaderRBAC discipline (60s ceiling):
 * a binding that never takes effect fails here with the probe output, not
 * as a confusing 403 inside a business test. */
async function waitForWorkflowReaderRBAC(): Promise<void> {
  await expect
    .poll(
      async () => {
        let allowed = 0;
        for (const capability of WORKFLOW_READ_CAPABILITIES) {
          if (probeCapabilityAllowed(capability)) allowed += 1;
        }
        return allowed;
      },
      { timeout: 60_000, intervals: [2_000] },
    )
    .toBe(WORKFLOW_READ_CAPABILITIES.length);
}

function removeWorkflowReaderRBAC(): void {
  execKube([
    "delete", "clusterrolebinding", `kubernaut-console-workflow-reader-${readerGroup}-binding`,
    "--ignore-not-found", "--wait=false",
  ]);
  // The ClusterRole stays if anything else references it; nothing does on a
  // disposable lane, but --ignore-not-found keeps this a no-op re-run.
  execKube(["delete", "clusterrole", "kubernaut-console-workflow-reader", "--ignore-not-found", "--wait=false"]);
}

// ── Page-discrimination and state-wait helpers ────────────────────────────

/** The production WorkflowsPage root (only the live read-owner branch renders
 * it; the pre-verification presentation is NotLiveReadyScreen). */
const livePage = (page: Page) => page.locator("section.kn-workflows-page");
const readPanel = (page: Page) => livePage(page).locator(".kn-foundation-read");

/**
 * Waits until the workflows read panel settles on `expected`.
 *
 * The screen gate (h1) mirrors the clusters lane's data-screen gate: after
 * an in-page list ↔ detail route change a URL assertion can pass before
 * React re-renders, so the state poll must observe the destination screen's
 * own read, not the previous route's panel.
 */
async function waitForWorkflowsReadState(
  page: Page,
  expected: "ready" | "partial" | "forbidden" | "missing" | "unavailable",
  options: { screen?: "catalog" | "detail" } = {},
): Promise<void> {
  if (options.screen !== undefined) {
    const heading = options.screen === "catalog" ? "Workflows" : "Workflow detail";
    await expect
      .poll(async () => page.locator("h1", { hasText: heading }).isVisible().catch(() => false), { timeout: 30_000 })
      .toBe(true);
  }
  await expect
    .poll(
      async () => {
        if ((await livePage(page).count()) === 0) return "not-live-transient";
        return (await readPanel(page).getAttribute("data-read-state")) ?? "none";
      },
      { timeout: WORKFLOWS_READ_TIMEOUT_MS, intervals: [2_000] },
    )
    .toBe(expected);
}

/** The seeded fixture fact kind-preflight.sh pins on every lane run. */
const SEED_WORKFLOW = "crashloop-rollback-v1";
const SEED_ACTION_TYPE = "RollbackDeployment";
/** Canonical publication/lifecycle labels the adapter accepts (a live row
 * must render one of these exactly — anything else fails the whole read
 * upstream, so the filtered rows carry the canonical vocabulary only). */
const CANONICAL_STATUSES = ["Active", "Invalid", "Pending", "Deprecated", "Archived", "Disabled", "Superseded"];

// ── The suite ─────────────────────────────────────────────────────────────

test.describe("Workflows live catalog read (#217)", () => {
  test.beforeAll(async () => {
    // The kubernaut-operator#662 dependency, staged explicitly (see header):
    // DD-662's administrator-owned external ClusterRoleBinding path.
    if (!kubeAvailable()) {
      throw new Error(
        "the #217 workflow-catalog suite must stage its capability grant via the lane kube contract " +
          "(LIVE_E2E_KUBE_TOOL + LIVE_E2E_HUB_KUBECONFIG/HUB_KUBECONFIG/KUBECONFIG). Non-Kind runs: provision " +
          "kubernaut_list_workflows / kubernaut_get_workflow through an external ClusterRoleBinding per DD-662, " +
          "or run with the lane's kube env. Deny-default remains the honest state on unbound installs.",
      );
    }
    // kubectl auth reconcile is idempotent here because this suite's own
    // binding always references the same fixed roleRef (a changed roleRef on
    // an existing binding would make reconcile error, not replace it —
    // delete-first would be needed in that case, which this fixed pair never
    // triggers).
    execKube(["auth", "reconcile", "-f", "-"], { input: buildWorkflowReaderRBACManifest(readerGroup) });
    await waitForWorkflowReaderRBAC();
  });

  test.afterAll(() => {
    if (kubeAvailable()) removeWorkflowReaderRBAC();
  });

  test("renders the seeded catalog from real CRD data with authoritative provenance and the stored action-type column (granted persona)", async ({ page }) => {
    const listReads: string[] = [];
    page.on("request", (request) => {
      if (request.url().includes("/api/v1/console/workflows")) listReads.push(request.url());
    });

    await page.goto("/workflows");
    await waitForWorkflowsReadState(page, "ready", { screen: "catalog" });

    // Live read-owner branch, never the pre-verification presentation.
    await expect(page.locator('[data-fixture="true"]')).toHaveCount(0);
    await expect(livePage(page)).toBeVisible();
    await expect(page.getByRole("heading", { name: "Workflows", level: 1 })).toBeVisible();

    // Authoritative provenance, rendered verbatim from the typed envelope:
    // the read's source and an RFC 3339 observed-at — never synthesized.
    await expect(readPanel(page).getByText(/^Source: Kubernaut workflow catalog read · Observed: \d{4}-\d{2}-\d{2}T/)).toBeVisible();

    // A positive loaded count that matches the rendered rows exactly.
    await expect(readPanel(page).getByText(/^Loaded workflow versions: /)).toBeVisible();
    const loaded = Number((await readPanel(page).getByText(/^Loaded workflow versions: /).textContent())!.replace(/\D+/g, ""));
    expect(loaded).toBeGreaterThan(0);
    const rows = livePage(page).locator("tbody tr");
    await expect(rows).toHaveCount(loaded);

    // The seeded fixture row renders from real CRD data: the stored
    // spec.actionType column, not a derived verdict.
    const seedRow = rows.filter({ hasText: SEED_WORKFLOW });
    await expect(seedRow).toHaveCount(1);
    await expect(seedRow.getByText(SEED_ACTION_TYPE, { exact: true })).toBeVisible();

    // Canonical catalogStatus labels only: every rendered Status cell is from
    // the contract's lifecycle vocabulary, and the seeded catalog is
    // registered Active (kind-seed waits for it; kind-preflight re-pins it).
    const statusCells = rows.locator("td:nth-child(4)");
    const statuses = await statusCells.allTextContents();
    expect(statuses.length).toBe(loaded);
    for (const status of statuses) {
      expect(CANONICAL_STATUSES).toContain(status);
    }
    expect(statuses).toContain("Active");

    // Wire hygiene: the page's own list read is parameterless — exactly the
    // contract path, never a query string (legacy ?version= hard-fails 400
    // by design; the page must not send one).
    expect(listReads.length).toBeGreaterThan(0);
    for (const url of listReads) {
      expect(url, `workflows list read must carry no query parameters: ${url}`).not.toContain("?");
    }
    expect(
      listReads.some((url) => url.endsWith("/api/v1/console/workflows")),
      "the list read must target the contract list path",
    ).toBe(true);

    // Read-only surface: no operational control exists on this screen even
    // for the granted persona (ASVS V4.2 accessibility of action).
    await expect(livePage(page).getByRole("button", { name: /run|select|execute|approve|edit|delete|deploy/i })).toHaveCount(0);
  });

  test("narrows the catalog by status and text filters without ever broadening; a no-match combination is a valid empty inside a ready read", async ({ page }) => {
    await page.goto("/workflows");
    await waitForWorkflowsReadState(page, "ready", { screen: "catalog" });

    const rows = livePage(page).locator("tbody tr");
    const unfilteredCount = await rows.count();
    expect(unfilteredCount).toBeGreaterThan(1);

    // Status filter: narrows (or holds) the loaded read; every remaining row
    // carries the selected canonical label.
    await page.getByLabel("Status").selectOption("Active");
    const activeRows = livePage(page).locator("tbody tr");
    const activeCount = await activeRows.count();
    expect(activeCount).toBeLessThanOrEqual(unfilteredCount);
    for (const cell of await activeRows.locator("td:nth-child(4)").allTextContents()) {
      expect(cell).toBe("Active");
    }

    // Text filter over ID/name/action-type narrows to the exact seeded
    // workflow — strictly fewer rows than the unfiltered read, never more.
    await page.getByLabel("Filter by ID, name or action type").fill(SEED_WORKFLOW);
    await expect(activeRows).toHaveCount(1);
    expect(activeCount).toBeLessThanOrEqual(unfilteredCount);
    await expect(activeRows.filter({ hasText: SEED_WORKFLOW })).toHaveCount(1);

    // No-match combination: the valid-empty message inside the SAME ready
    // read — the read state never changes and the list never widens.
    await page.getByLabel("Filter by ID, name or action type").fill("no-such-workflow-217-live");
    await expect(livePage(page).getByText("No workflow versions match the current filters.")).toBeVisible();
    await expect(readPanel(page)).toHaveAttribute("data-read-state", "ready");
    await expect(readPanel(page).getByText(/^Loaded workflow versions: /)).toBeVisible();
    await expect(livePage(page).locator("tbody tr")).toHaveCount(0);

    // Clearing the text filter restores the status-narrowed rows: filters
    // compose client-side over the loaded page and remain honest to it.
    await page.getByLabel("Filter by ID, name or action type").fill("");
    await expect(livePage(page).locator("tbody tr")).toHaveCount(activeCount);
  });

  test("summarizes the Action types tab from the loaded page's stored action types", async ({ page }) => {
    await page.goto("/workflows");
    await waitForWorkflowsReadState(page, "ready", { screen: "catalog" });

    // The summary must derive from the loaded page's stored action types:
    // collect the catalog's Action type column first, then compare the tab's
    // declared distinct count against it. The seeded workflow's content-hash
    // id is captured here too — the Action types tab renders supplying
    // workflows as `id · version` pairs only (never metadata names), so the
    // seed row must be identified by its captured id, not by name.
    const actionTypes = await livePage(page).locator("tbody tr td:nth-child(5)").allTextContents();
    expect(actionTypes.length).toBeGreaterThan(0);
    // Every loaded record carries a stored action type on this lane (the CRD
    // requires spec.actionType): a `Not recorded` cell here would mean the
    // adapter admitted an unstored column, and would poison the distinct-
    // count comparison below with a UI placeholder string.
    for (const cell of actionTypes) expect(cell).not.toBe("Not recorded");
    const distinctActionTypes = new Set(actionTypes);
    expect(distinctActionTypes.size).toBeGreaterThan(0);

    const seedRow = livePage(page).locator("tbody tr").filter({ hasText: SEED_WORKFLOW });
    await expect(seedRow).toHaveCount(1);
    const seedIdentity = (await seedRow.locator("small").textContent())!;
    expect(seedIdentity).toMatch(/^[0-9a-f-]{36} · version \d+\.\d+\.\d+/);
    const [seedId, seedVersion] = seedIdentity.split(" · version ");

    await page.getByRole("tab", { name: "Action types" }).click();
    await expect(page.getByRole("tabpanel", { name: "Action types" })).toBeVisible();

    const summary = page.getByText(/^Distinct action types in the loaded catalog page: /);
    await expect(summary).toBeVisible();
    const declaredCount = Number((await summary.textContent())!.replace(/\D+/g, ""));
    expect(declaredCount).toBe(distinctActionTypes.size);

    // The seeded ActionType CR supplies the name and its description; the
    // row is anchored on its header cell so a future description that merely
    // mentions the action type can never capture the wrong row. NOTE
    // (Playwright locator mechanics, pinned by run 49036569198): the inner
    // locator of filter({ has }) is matched within each OUTER row's
    // subtree — an inner chain carrying its own section prefix
    // (livePage(page) = section.kn-workflows-page) would demand a <section>
    // INSIDE the <tr> and resolve to zero elements even though the row
    // renders (verified against playwright 1.65.2: section-prefixed inner
    // = 0 matches, relative inner = 1). The inner locator stays relative.
    const seedActionRow = livePage(page)
      .locator("tbody tr")
      .filter({ has: page.locator("th", { hasText: new RegExp(`^${SEED_ACTION_TYPE}$`) }) });
    await expect(seedActionRow).toBeVisible();
    await expect(seedActionRow.getByText(SEED_ACTION_TYPE, { exact: true })).toBeVisible();
    const description = await seedActionRow.locator("td:nth-child(2)").textContent();
    expect(description, "the ActionType CR's stored description must render").toBeTruthy();
    expect(description).not.toBe("Not recorded");
    await expect(seedActionRow.getByText(`${seedId} · version ${seedVersion}`, { exact: true })).toBeVisible();
  });

  test("drills into the exact content-hash id, renders the resolved version and stored guardrails, and Back returns to the catalog", async ({ page }) => {
    const detailReads: string[] = [];
    page.on("request", (request) => {
      if (request.url().includes("/api/v1/console/workflows/")) detailReads.push(request.url());
    });

    await page.goto("/workflows");
    await waitForWorkflowsReadState(page, "ready", { screen: "catalog" });
    const seedRow = livePage(page).locator("tbody tr").filter({ hasText: SEED_WORKFLOW });
    await expect(seedRow).toHaveCount(1);

    // The row link targets the exact content-hash id (a UUID), and the row
    // states the version the detail view must echo — captured before the
    // navigation so the detail assertions hold against the resolved record.
    const seedLink = seedRow.getByRole("link", { name: new RegExp(`^Open workflow [0-9a-f-]+ version `) });
    const href = await seedLink.getAttribute("href");
    expect(href).toMatch(/^\/workflows\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
    const workflowId = href!.slice("/workflows/".length);
    const rowVersion = (await seedRow.locator("small").textContent())!.replace(/^.* · version /, "");
    expect(rowVersion).toMatch(/^\d+\.\d+\.\d+/);

    await seedLink.click();
    await expect(page).toHaveURL(new RegExp(`/workflows/${workflowId}$`));
    await waitForWorkflowsReadState(page, "ready", { screen: "detail" });

    // The exact resolved record: id and version from the record itself.
    await expect(readPanel(page).getByText(`Workflow ID: ${workflowId}`, { exact: true })).toBeVisible();
    await expect(readPanel(page).getByText(`Workflow version: ${rowVersion}`, { exact: true })).toBeVisible();
    await expect(readPanel(page).getByText(`Name: ${SEED_WORKFLOW}`, { exact: true })).toBeVisible();
    await expect(readPanel(page).getByText("Status: Active", { exact: true })).toBeVisible();

    // Stored guardrails render when supplied (the seeded manifest stores
    // both): the labels render with real content, never Not recorded.
    await expect(readPanel(page).getByText(/^When not to use: /)).toBeVisible();
    await expect(readPanel(page).getByText(/^When not to use: Not recorded$/)).toHaveCount(0);
    await expect(readPanel(page).getByText(/^Preconditions: /)).toBeVisible();
    await expect(readPanel(page).getByText(/^Preconditions: Not recorded$/)).toHaveCount(0);

    // The stored action type with its description (ASVS V5: display-only).
    await expect(readPanel(page).getByText(new RegExp(`^${SEED_ACTION_TYPE} — `))).toBeVisible();

    // Wire hygiene: the detail read resolves by the id alone — parameterless
    // (kubernaut#2752 rejects every query parameter with 400 by design).
    expect(detailReads.length).toBeGreaterThan(0);
    for (const url of detailReads) {
      expect(url, `the detail read must carry no query parameters: ${url}`).not.toContain("?");
    }
    expect(
      detailReads.some((url) => url.endsWith(`/api/v1/console/workflows/${encodeURIComponent(workflowId)}`)),
      "the detail read must target the contract detail path for the exact id",
    ).toBe(true);

    // Back above the title returns to the catalog through the host router.
    const back = page.getByRole("link", { name: "Back to catalog" });
    await expect(back).toBeVisible();
    await expect(page.getByRole("heading", { name: "Workflow detail", level: 1 })).toBeVisible();
    await back.click();
    await expect(page).toHaveURL(/\/workflows$/);
    await waitForWorkflowsReadState(page, "ready", { screen: "catalog" });
  });

  test("renders the unknown workflow id as the 404 not_found envelope: Missing, never a fallback record (fail-closed detail)", async ({ page }) => {
    const unknownId = "21721717-2172-4217-8217-217217217217";
    // Response-side proof (presentation cannot distinguish a 404 from a
    // wrong-record 200): registered before navigation, parsed defensively.
    const detail404 = page
      .waitForResponse(
        (response) => new URL(response.url()).pathname === `/api/v1/console/workflows/${unknownId}` && response.status() === 404,
        { timeout: WORKFLOWS_READ_TIMEOUT_MS },
      )
      .catch(() => null);

    await page.goto(`/workflows/${unknownId}`);
    await waitForWorkflowsReadState(page, "missing", { screen: "detail" });

    await expect(readPanel(page).getByText("Workflow definition read: Missing or out of scope")).toBeVisible();
    // No record content whatsoever — never another record, never the list.
    await expect(readPanel(page).getByText(/^Workflow ID: /)).toHaveCount(0);
    await expect(readPanel(page).getByText(/^Workflow version: /)).toHaveCount(0);
    await expect(readPanel(page).getByText(/^Source: Kubernaut workflow catalog read/)).toHaveCount(0);
    await expect(readPanel(page).locator("h2", { hasText: "Definition" })).toHaveCount(0);
    await expect(page).toHaveURL(new RegExp(`/workflows/${unknownId}$`));

    // The wire-level denial is the typed not_found envelope.
    const missing = await detail404;
    expect(missing, "the unknown-id detail read never returned a 404 — expected the typed not_found envelope").not.toBeNull();
    const body = await (missing as import("@playwright/test").Response).json().catch(() => null);
    expect(body, "the not_found envelope must be typed JSON").not.toBeNull();
    expect((body as { state?: string }).state).toBe("not_found");
  });

  test("renders the server-authoritative 403 forbidden envelope as Access denied for a persona without the grant (AC-6)", async ({ browser }) => {
    // Same Keycloak-provisioned-lane gate as the #215 clusters deny test: the
    // preserved Dex harness and the v15 OpenShift lane stage no reader-user
    // realm. The disposable lane exports LIVE_E2E_KEYCLOAK_USERNAME at job
    // level for both matrix modes, so this never skips where CI runs, and the
    // one documented skip stays allowlisted.
    test.skip(
      !process.env.LIVE_E2E_KEYCLOAK_USERNAME,
      "the deny persona requires the Keycloak-provisioned disposable lane (the preserved Dex harness and the v15 OpenShift lane stage no reader-user realm)",
    );

    const baseURL = process.env.LIVE_E2E_CONSOLE_URL ?? (process.env.CI ? "" : "https://kubernaut-console.local:8843");
    // Empty storageState override (CodeRabbit round 4): a manual
    // browser.newContext() inherits use.storageState — the logged-in sre
    // session (verified empirically against playwright 1.65 in this repo) —
    // and oauth2-proxy would then never present the Keycloak login form, so
    // the deny persona would silently resolve to the authorized identity
    // instead of reader-user.
    const context = await browser.newContext({
      baseURL,
      ignoreHTTPSErrors: process.env.LIVE_E2E_IGNORE_HTTPS_ERRORS === "true" || !process.env.CI,
      storageState: { cookies: [], origins: [] },
    });
    try {
      const freshPage = await context.newPage();

      // Wire proof, registered before navigation (oauth2-proxy pre-auth
      // redirects can never match; .catch(null) turns the event timeout into
      // a named assertion failure with no unhandled rejection).
      const listPath = "/api/v1/console/workflows";
      const list403 = freshPage
        .waitForResponse(
          (response) => new URL(response.url()).pathname === listPath && response.status() === 403,
          { timeout: WORKFLOWS_READ_TIMEOUT_MS },
        )
        .catch(() => null);

      await freshPage.goto("/workflows");

      // The lane's Keycloak login form (same journey as local-auth.setup): an
      // empty-session context must re-authenticate as the deny persona.
      // The catch stays only as a bounded-wait safety net (a stalled login
      // render), not a legitimate already-authenticated path — with the
      // empty storageState override there is no inherited session.
      const loginField = freshPage.locator("#username");
      try {
        await loginField.waitFor({ state: "visible", timeout: 30_000 });
        await loginField.fill(denyUsername);
        await freshPage.locator("#password").fill(denyPassword);
        await freshPage.locator("#kc-login").click();
      } catch {
        // The form did not render in time — fall through; the forbidden wait
        // below then fails loudly rather than proving the deny persona.
      }
      await expect(freshPage).toHaveURL(/\/workflows/, { timeout: 60_000 });

      await waitForWorkflowsReadState(freshPage, "forbidden");
      await expect(freshPage.getByText("Workflow catalog read: Access denied")).toBeVisible();

      // Server-authoritative typed denial, not a 401 or a proxy intercept.
      const denial = await list403;
      expect(denial, "the deny persona's list read never returned a 403 — expected the typed forbidden envelope").not.toBeNull();
      const denialBody = await (denial as import("@playwright/test").Response).json().catch(() => null);
      expect(denialBody, "the denial envelope must be typed JSON").not.toBeNull();
      expect((denialBody as { state?: string }).state).toBe("forbidden");

      // No catalog content whatsoever: the browser never receives records it
      // is not authorized for, and the loaded-count line renders only with
      // data. The live read-owner branch is what rendered the denial — the
      // pre-verification presentation is not a substitute for it.
      await expect(freshPage.getByText(/^Loaded workflow versions: /)).toHaveCount(0);
      await expect(freshPage.locator("section.kn-workflows-page tbody")).toHaveCount(0);
      await expect(freshPage.getByText(/^Source: Kubernaut workflow catalog read/)).toHaveCount(0);
      await expect(freshPage.locator("section.kn-workflows-page")).toBeVisible();

      // The per-request SAR holds on the detail read too: the same persona is
      // denied for an arbitrary exact-id read, never served a record.
      const anyId = "21721717-2172-4217-8217-217217217217";
      const detailPath = `${listPath}/${anyId}`;
      const detail403 = freshPage
        .waitForResponse(
          (response) => new URL(response.url()).pathname === detailPath && response.status() === 403,
          { timeout: WORKFLOWS_READ_TIMEOUT_MS },
        )
        .catch(() => null);
      await freshPage.goto(`/workflows/${anyId}`);
      await waitForWorkflowsReadState(freshPage, "forbidden", { screen: "detail" });
      const detailDenial = await detail403;
      expect(detailDenial, "the deny persona's detail read never returned a 403 — expected the typed forbidden envelope").not.toBeNull();
      await expect(freshPage.getByText(/^Workflow ID: /)).toHaveCount(0);
    } finally {
      await context.close();
    }
  });

  test("rejects service-account identities on the human-console surface (server-authoritative, AC-6)", async ({ browser }) => {
    // The console browser journey cannot present a Kubernetes SA identity; a
    // K8s SA token is rejected before any catalog content is served (upstream
    // workflowread.Service.authorize → StateForbidden, kubernaut#2752). This
    // wire-level probe uses AF's direct URL (exported by the disposable kind
    // lane's runtime manifest; ad-hoc preserved lanes without it skip). Fail
    // closed on ANY outcome that would serve the catalog.
    test.skip(
      !process.env.LIVE_E2E_API_FRONTEND_URL || !kubeAvailable(),
      "the SA-rejection wire probe needs LIVE_E2E_API_FRONTEND_URL and the lane kube contract (unset on the preserved-lane harness)",
    );

    const token = execKube(["-n", "kubernaut-system", "create", "token", "default"]).trim();
    expect(token.length).toBeGreaterThan(0);

    // A dedicated request context without storageState: browser.newContext()
    // otherwise inherits use.storageState (the Keycloak session), and the
    // probes must carry no session identity — only the SA bearer token or
    // nothing at all (CodeRabbit round 4). The kind lane's self-signed AF
    // certificate is tolerated by the same ignoreHTTPSErrors flag the pages
    // use.
    const url = `${process.env.LIVE_E2E_API_FRONTEND_URL!.replace(/\/+$/, "")}/api/v1/console/workflows`;
    const probeContext = await browser.newContext({
      ignoreHTTPSErrors: process.env.LIVE_E2E_IGNORE_HTTPS_ERRORS === "true" || !process.env.CI,
      storageState: { cookies: [], origins: [] },
    });
    try {
      const [noAuthResponse, saResponse] = await Promise.all([
        probeContext.request.get(url, { headers: { Accept: "application/json" } }),
        probeContext.request.get(url, { headers: { Accept: "application/json", Authorization: `Bearer ${token}` } }),
      ]);

      // No identity: 401 before any authorization consideration.
      expect(noAuthResponse.status(), "an unauthenticated catalog read must never succeed").toBe(401);

      // A service-account identity is rejected on this human-console surface:
      // either the transport domain rejects the token class (401) or AF's
      // typed capability layer denies it (403 forbidden) — but the catalog is
      // never served and no item content ever reaches the caller.
      expect([401, 403], `an SA-identity catalog read must fail closed (got HTTP ${saResponse.status()})`).toContain(saResponse.status());
      const body = await saResponse.text().catch(() => "");
      expect(body).not.toContain('"items"');
      expect(body).not.toContain('"workflow"');
      // A 401 (transport-domain rejection) carries no typed state envelope —
      // auth rejects with RFC 7807 {type,title,status,detail,request_id}
      // (httputil.ProblemDetail) or plain text, and only the content
      // withholding above applies. A 403 must be AF's typed forbidden
      // envelope: SA-identity denial at the capability layer.
      if (saResponse.status() === 403) {
        let parsed: { state?: string } | null = null;
        try {
          parsed = JSON.parse(body) as { state?: string };
        } catch {
          parsed = null;
        }
        expect(parsed, "the SA-identity 403 must be a typed JSON envelope").not.toBeNull();
        expect(parsed!.state).toBe("forbidden");
      }
    } finally {
      await probeContext.close();
    }
  });

  // ── Paging: the staged catalog-exceeds-default-page condition ──────────
  test.describe("default-page truncation, nextCursor continuation (limit/cursor)", () => {
    // Declare-time skip: staging the >100-record catalog is a kube-backed
    // precondition, and skip semantics at declaration are unambiguous (the
    // CI lane always exports the kube env, so this never skips there).
    test.skip(
      !kubeAvailable(),
      "staging the catalog-exceeds-default-page condition needs the lane kube contract (unset on the preserved-lane harness)",
    );

    const PROBE_LABEL = "kubernaut.ai/live-e2e-paging-probe";
    const PROBE_COUNT = 100;
    const PROBE_VERSION = "1.217.0";

    /** A CRD-valid spec — an exact copy of the seeded crashloop-rollback-v1
     * manifest (description block, actionType, labels, execution and
     * parameters) with a unique metadata.name — so the admission webhook
     * registers each probe (status.workflowId) exactly like a real workflow.
     * Unique probes share crashloop's registered runner references, so they
     * pass any admission validation verbatim; none is ever executed. */
    function probeManifest(index: number): string {
      const name = `live-217-paging-probe-${String(index).padStart(4, "0")}`;
      return `---
apiVersion: kubernaut.ai/v1alpha1
kind: RemediationWorkflow
metadata:
  name: ${name}
  namespace: kubernaut-system
  labels:
    app.kubernetes.io/part-of: kubernaut-e2e
    ${PROBE_LABEL}: "217"
spec:
  version: "${PROBE_VERSION}"
  description:
    what: "Synthetic live-lane paging probe workflow (kubernaut-console#217): staged only to push the seeded catalog past the console catalog read's default page so limit/cursor paging is exercised against the real AF. Never selected for execution by any scenario."
    whenToUse: "Never: this is a live-lane staging probe, not a remediation workflow."
    whenNotToUse: "Any real remediation."
  actionType: RollbackDeployment
  labels:
    severity: [critical, info]
    environment: [production]
    component: [apps/v1/Deployment]
    priority: "*"
    cluster: ["*"]
  execution:
    engine: job
    serviceAccountName: crashloop-rollback-v1-runner
    bundle: quay.io/kubernaut-cicd/test-workflows/crashloop-rollback-job@sha256:a93bc19e5c6caf16c12396180cfa41b9c1e4e5a232ab0b493d42205ef2cb3827
  parameters:
    - name: TARGET_RESOURCE_NAMESPACE
      type: string
      required: true
      description: "Namespace of the affected deployment"
    - name: TARGET_RESOURCE_NAME
      type: string
      required: true
      description: "Name of the deployment to roll back"
    - name: TARGET_RESOURCE_KIND
      type: string
      required: true
      description: "Must be Deployment"
`;
    }

    /** The probes' registered id@version identities, collected during the
     * registration poll so the continuation walk can prove none of them is
     * dropped: every expected key must appear in the walked union
     * (CodeRabbit round 4 — a union of unique ids alone cannot detect a
     * silently skipped record). */
    const probeIdentityKeys = new Set<string>();

    test.beforeAll(async () => {
      const manifest = Array.from({ length: PROBE_COUNT }, (_, index) => probeManifest(index + 1)).join("");
      execKube(["apply", "-f", "-"], { input: manifest });
      // Bounded registration wait (mirrors kind-seed-prerequisites): AF
      // projects a record only once the admission webhook has written
      // status.workflowId, so poll until every probe is registered —
      // capturing each registered identity for the no-drop proof below.
      await expect
        .poll(
          async () => {
            const raw = execKube([
              "get", "remediationworkflows", "-n", "kubernaut-system",
              "-l", `${PROBE_LABEL}=217`, "-o", "json",
            ]);
            const { items } = JSON.parse(raw) as { items?: Array<{ status?: { workflowId?: string } }> };
            probeIdentityKeys.clear();
            for (const item of items ?? []) {
              if (item.status?.workflowId) probeIdentityKeys.add(`${item.status.workflowId}@${PROBE_VERSION}`);
            }
            return probeIdentityKeys.size;
          },
          { timeout: 120_000, intervals: [5_000] },
        )
        .toBe(PROBE_COUNT);
    });

    test.afterAll(() => {
      if (kubeAvailable()) {
        execKube([
          "delete", "remediationworkflows", "-n", "kubernaut-system",
          "-l", `${PROBE_LABEL}=217`, "--ignore-not-found", "--wait=false",
        ]);
      }
    });

    test("renders the truncated default read as the honest Partial state and walks the nextCursor continuation without dropping records", async ({ page }) => {
      // After staging, the catalog exceeds the upstream default page
      // (workflowread.DefaultLimit = 100): the page's own parameterless read
      // carries nextCursor and must surface as the honest Partial state —
      // the loaded page presented as what it is, never as the whole catalog.
      await page.goto("/workflows");
      await waitForWorkflowsReadState(page, "partial", { screen: "catalog" });
      await expect(page.getByText("Workflow catalog read: Partial")).toBeVisible();
      await expect(readPanel(page).getByText(/^Loaded workflow versions: 100$/)).toBeVisible();
      await expect(livePage(page).locator("tbody tr")).toHaveCount(100);

      // Provenance still renders verbatim together with the partial data:
      // honest source and observed-at, never a headline-shaped total. The
      // truncated page is a completeness=complete read (upstream sets
      // completeness=partial only when a source record is skipped), so the
      // loaded-page completeness line must NOT render (it appears only for a
      // non-complete completeness).
      await expect(readPanel(page).getByText(/^Source: Kubernaut workflow catalog read · Observed: \d{4}-\d{2}-\d{2}T/)).toBeVisible();
      await expect(page.getByText(/^Loaded page completeness: /)).toHaveCount(0);

      // Complete-catalog ground truth (CodeRabbit round 5): the catalog's
      // only source is the cluster-wide RemediationWorkflow CRs
      // (workflowread.KubernetesSource.ListWorkflows is hub-side,
      // all-namespaces), so enumerating them with kubectl on the hub
      // kubeconfig yields exactly the population the walk must reproduce —
      // an enumeration path independent of the AF read API under test, and
      // now the "expected set for the seeded fixtures" the review required.
      // The captures bracket the walk: a record registered between the first
      // capture and the final walked page lands in the after-capture and
      // cannot false-fail the phantom direction; a record absent from BOTH
      // captures still fails it.
      const captureCatalogKeys = (): Set<string> => {
        // --show-managed-fields=false: the ground truth needs only the
        // identity fields; skipping the per-manager applied-config blobs
        // keeps the listing far inside the child-process buffer budget.
        const raw = execKube(["get", "remediationworkflows", "-A", "-o", "json", "--show-managed-fields=false"]);
        const { items } = JSON.parse(raw) as { items?: Array<{ spec?: { version?: string }; status?: { workflowId?: string } }> };
        const keys = new Set<string>();
        for (const item of items ?? []) {
          if (item.status?.workflowId && item.spec?.version) keys.add(`${item.status.workflowId}@${item.spec.version}`);
        }
        return keys;
      };
      const expectedBefore = captureCatalogKeys();
      expect(expectedBefore.size).toBeGreaterThan(PROBE_COUNT);
      for (const identity of probeIdentityKeys) {
        expect(expectedBefore.has(identity), `a staged probe's registration is missing from the catalog ground truth: ${identity}`).toBe(true);
      }

      // The continuation walk, from the same browser identity (same-origin,
      // oauth2-proxy session): replicate the page's default read explicitly
      // (limit=100), then follow nextCursor until exhausted. Every id appears
      // exactly once across pages — no silent drops, no duplication, and the
      // first page the UI rendered is byte-identical to walk page one.
      const walk = await page.evaluate(async () => {
        const pages: Array<{
          state: string | undefined;
          completeness: string | undefined;
          observedAt: string | undefined;
          nextCursor: string | null;
          entries: string[];
        }> = [];
        let cursor = "";
        for (let guard = 0; guard < 20; guard += 1) {
          const url = cursor === ""
            ? "/api/v1/console/workflows?limit=100"
            : `/api/v1/console/workflows?limit=100&cursor=${encodeURIComponent(cursor)}`;
          const response = await fetch(url, { headers: { Accept: "application/json" }, credentials: "same-origin" });
          const body = (await response.json()) as {
            state?: string; completeness?: string; observedAt?: string; nextCursor?: string;
            items?: Array<{ id: string; version: string }>;
          };
          pages.push({
            state: body.state,
            completeness: body.completeness,
            observedAt: body.observedAt,
            nextCursor: body.nextCursor ?? null,
            entries: (body.items ?? []).map((item) => `${item.id}@${item.version}`),
          });
          if (!body.nextCursor) break;
          cursor = body.nextCursor;
        }
        return pages;
      });

      expect(walk.length).toBeGreaterThanOrEqual(2);
      expect(walk[0].entries).toHaveLength(100);
      expect(walk[0].nextCursor, "a page exactly at the limit must advertise nextCursor").toBeTruthy();
      const finalPage = walk[walk.length - 1];
      expect(finalPage.nextCursor).toBeNull();
      expect(finalPage.entries.length).toBeGreaterThan(0);
      // "success" is the wire value of inventory.StateSuccess (the console
      // adapter treats any 200 items-bearing envelope as a data read).
      for (const walked of walk) {
        expect(walked.state).toBe("success");
        expect(walked.completeness).toBe("complete");
        expect(walked.observedAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);
      }

      // No record dropped, none duplicated: the continuation covers the whole
      // catalog beyond the staged probes (the seeded fixtures are there too).
      const union = walk.flatMap((walked) => walked.entries);
      expect(new Set(union).size).toBe(union.length);
      const unionIds = new Set(union);
      expect(unionIds.size).toBeGreaterThan(PROBE_COUNT);
      // The no-drop proof (CodeRabbit round 4): every probe identity the
      // beforeAll registration poll observed on the CRs must appear in the
      // walked union — a dropped record fails, not just a short count.
      expect(probeIdentityKeys.size).toBe(PROBE_COUNT);
      for (const identity of probeIdentityKeys) {
        expect(unionIds.has(identity), `the paging continuation dropped staged probe ${identity}`).toBe(true);
      }
      // The complete-catalog proof (CodeRabbit round 5): set equality against
      // the etcd-enumerated expected population, seeded fixtures included.
      // Drop direction: every key registered before the walk appears in the
      // union (a dropped seeded fixture fails by name). Phantom direction:
      // every walked key is a registered CR in the capture sandwich — a
      // fabricated record absent from both captures fails, while a record
      // legitimately registered mid-walk lands in expectedAfter and cannot
      // false-fail. This proves set equality as of the capture instants;
      // identity keys themselves cannot mutate in place (any content edit —
      // version included — re-hashes to a new workflowId at admission), so
      // keys only appear or disappear.
      const expectedAfter = captureCatalogKeys();
      for (const identity of expectedBefore) {
        expect(unionIds.has(identity), `the paging continuation dropped the seeded record ${identity}`).toBe(true);
      }
      const allowedKeys = new Set([...expectedBefore, ...expectedAfter]);
      for (const identity of unionIds) {
        expect(allowedKeys.has(identity), `the walk returned an unregistered record ${identity}`).toBe(true);
      }

      // The UI's rendered default page is exactly the first wire page — the
      // browser presentation never fabricated or reordered records.
      const uiEntries = await livePage(page).locator("tbody tr th[scope='row'] small").allTextContents();
      expect(uiEntries).toHaveLength(100);
      const uiSet = new Set(uiEntries.map((text) => text.replace(" · version ", "@")));
      expect(uiSet.size).toBe(100);
      expect([...uiSet].every((entry) => walk[0].entries.includes(entry))).toBe(true);
      for (const staged of walk[0].entries) expect(uiSet.has(staged)).toBe(true);

      // The probes' own drill-in discipline holds through the live path: one
      // staged probe row resolves its exact record server-side (detail is
      // never paginated and never returns a different record's content).
      // The probe is picked from the RENDERED page — the catalog's hash-keyed
      // sort order (status.workflowId) decides which ~100 of the >130 records
      // the default page carries, so a hard-coded probe name could lie beyond
      // the truncated page where the client-side filter can never reach it.
      const renderedNames = await livePage(page).locator("tbody tr th[scope='row'] strong").allTextContents();
      const probeName = renderedNames.find((name) => /^live-217-paging-probe-\d{4}$/.test(name));
      expect(probeName, "at least one staged paging probe must be in the loaded default page").toBeTruthy();
      await page.getByLabel("Filter by ID, name or action type").fill(probeName!);
      await expect(livePage(page).locator("tbody tr")).toHaveCount(1);
      await livePage(page).getByRole("link", { name: /Open workflow / }).click();
      await waitForWorkflowsReadState(page, "ready", { screen: "detail" });
      await expect(readPanel(page).getByText(`Name: ${probeName}`, { exact: true })).toBeVisible();
      await expect(readPanel(page).getByText(`Workflow version: ${PROBE_VERSION}`, { exact: true })).toBeVisible();
    });
  });
});
