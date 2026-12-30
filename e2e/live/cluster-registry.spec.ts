import { test, expect, type Page } from "@playwright/test";

// issue #215 / kubernaut#2750 (DD-AF-020, BR-API-021): the Clusters screen's
// live fleet-registry read, validated end to end against the real browser →
// real API Frontend → real fleet-registry chain in this disposable Kind lane.
//
// This suite asserts the *browser-side* journey only — the upstream API-level
// contract journey (typed envelopes, wire hygiene, persona SARs) is pinned by
// kubernaut's own test/e2e/fleet/console_cluster_read_test.go (E2E-AF-2750),
// and the console-side adapter/composition behavior by PR #212's unit and
// integration suites (clusters-read.test.ts, clusters-page.test.tsx,
// ConsoleApp.test.tsx). What only this lane can prove is the composed
// production seam: the deployed ConsoleApp's `clustersRead` wiring through
// the same-origin reverse proxy and the real oauth2-proxy identity reaching
// AF's per-request SAR authorization against the deployed fleet registry.
//
// Control objectives carried by the assertions below (framed for the
// browser side of this contract; the upstream API-level registry is
// AC-4/AC-6/AU-3/SI-10/CC7.2, kubernaut E2E-AF-2750):
//   FedRAMP AC-4  — the fleet-only information flow (list/detail read served
//                   only from the fleet registry; a local deployment's typed
//                   503 is rendered as its honest state, never widened)
//   FedRAMP AC-6  — the deny persona (reader-user, group
//                   console-remediation-reader, no kubernaut_list_fleet_clusters
//                   binding) gets the server-authoritative 403 forbidden
//                   envelope rendered as Access denied with every registry
//                   record withheld; the console's nav/access props are
//                   presentation-only and never the authorization boundary
//   FedRAMP SI-10 — honest fail-closed states: the 404 not_found envelope
//                   renders Missing with no fallback record, and a null
//                   classification is never coerced
//   SOC2 CC7.2    — the exact registry record renders, never another
//                   record's, and provenance (source, observed_at,
//                   completeness) is presented verbatim from the typed
//                   backend response, not synthesized
//   OWASP ASVS V4.x/V5 — authorization is enforced server-side per request;
//                   the browser never receives registry content for the deny
//                   persona, and the no-health-inference presentation cannot
//                   leak operational claims the contract does not carry.
//
// Exact test conditions (live-lane conventions — see e2e/live/README.md):
//   - Kubernaut, operator and demo-scenarios images resolve to their main
//     HEAD at run time; the exact SHAs are recorded in the run's provenance
//     manifest (live-e2e-provenance-<run_id> artifact). The contract under
//     test is kubernaut PR #2753 (spec api/apifrontend/openapi/
//     apifrontend-v1.yaml, paths /api/v1/console/clusters and
//     /api/v1/console/clusters/{clusterID}).
//   - The browser persona is the lane's shared Keycloak sre-user (group
//     /sre), which the harness's BindConsoleClusterReaderRBAC
//     (kubernaut#2782, test/infrastructure/console_cluster_rbac.go) binds to
//     kubernaut_list_fleet_clusters, kubernaut_get_fleet_cluster and
//     kubernaut_read_policy_context. The deny persona is the same realm's
//     reader-user (group console-remediation-reader), which holds only the
//     remediation-case read grants (kubernaut#2757) — no fleet-cluster
//     capability, so AF denies fail-closed by default.
//   - Fleet mode (matrix.mode=fleet) sets LIVE_E2E_FLEET_CLUSTER_ID to the
//     seeded spoke registry identity ("remote-cluster"); the registry also
//     carries the EAIGW Backend fixtures "prod-east" and "prod-west" without
//     an `environment` label (explicitly unassessed classification, rendered
//     as the exact "Unknown" treatment, never coerced) and the spoke Backend
//     itself carries the bare `environment: production` label (BR-FLEET-003)
//     — see kubernaut test/infrastructure/fleet_e2e.go
//     deployEnvoyAIGatewayRegistrations. Local mode (matrix.mode=local) runs
//     no fleet registry: AF's clusterread registry is nil and every console
//     cluster read fails closed as the typed 503 state-only unavailable
//     envelope ("fleet topology required") — the authoritative topology
//     signal consistent with AC-4's fleet-only flow.
//   - Browser-level baseline: the 2026-12-03 joint console↔AF validation on
//     helios08 (console main 3752c0b → real HEAD AF) rendered
//     hub/prod-east/prod-west/remote-cluster with the unassessed treatment
//     asserted here; this spec pins those conditions in CI. The helios08
//     cluster itself was later torn down (kubernaut#2817 RCA evidence
//     unaffected), so this disposable lane is the ongoing proof.

/** Fleet mode marker: the spoke registry identity, set only in fleet mode. */
const fleetClusterId = process.env.LIVE_E2E_FLEET_CLUSTER_ID ?? "";
const fleetMode = fleetClusterId !== "";
/** The spoke id is manifest-driven, not a literal — escape it before it
 * lands in any toHaveURL regex. */
const fleetClusterIdPattern = fleetClusterId.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const fleetDetailUrlPattern = new RegExp(`/clusters/${fleetClusterIdPattern}$`);

/** Live-cluster reads are one AF hop, but a freshly provisioned fleet
 * registry may legitimately still be syncing: AF fails such reads closed as
 * typed 503 unavailable (a distinct tested state), and the page's retry
 * affordance is the honest way to re-read — mirroring upstream's bounded
 * waitForConsoleClusterList poll (2 minutes) without weakening any
 * assertion. */
const CLUSTER_READ_TIMEOUT_MS = 180_000;

/** The deny persona: reader-user holds only the remediation-case reader
 * grants, so the fleet-registry capabilities are denied by the backend
 * SAR (fail-closed default without the sre-group binding). Persona
 * independence (#444): the deny password never falls back to the sre
 * OWNER persona's LIVE_E2E_KEYCLOAK_PASSWORD — a drifted
 * LIVE_E2E_DENY_PASSWORD must fail loud at token mint (reader-user + the
 * owner's password → 401), never silently borrow the owner persona's
 * credential (AC-6). */
const denyUsername = process.env.LIVE_E2E_DENY_USERNAME ?? "reader-user";
const denyPassword = process.env.LIVE_E2E_DENY_PASSWORD ?? "password";

const readPanel = (page: Page) => page.locator(".kn-foundation-read");
const registryRoot = (page: Page) => page.locator("[data-variant]");
const retryButton = (page: Page) => page.getByRole("button", { name: "Retry Cluster registry read" });

/**
 * Waits until the clusters registry read panel settles on `expected` —
 * one bounded poll, never Playwright's default 5s window:
 *
 * - A freshly provisioned fleet registry may legitimately still be syncing:
 *   AF fails such reads closed as the typed 503 unavailable envelope (a
 *   distinct, tested state), and the page's explicit retry affordance is
 *   the honest way to re-read. While `expected` is "ready", the poll
 *   clicks the real retry button at most once per 5s interval — mirroring
 *   upstream's bounded waitForConsoleClusterList poll
 *   (kubernaut test/e2e/fleet/console_cluster_read_test.go, 2-minute
 *   ceiling) — so a slow sync neither bursts AF with requests
 *   (each read is an AU-2/AU-3 audit event) nor fails the run. The final
 *   assertion is unchanged.
 * - The transient `loading` state between a retry click and the refetch
 *   outcome is an intermediate value the poll simply waits through; it
 *   never terminates the wait.
 * - Before App-level verification completes, ConsoleApp withholds the host
 *   read and ClustersPage renders its fixture-backed branch — a legitimate
 *   settled panel with data-variant="fixture" (state `ready` under fleet,
 *   `unavailable` under local). Requiring data-variant="live" in the same
 *   poll prevents that transient from satisfying (or shadowing) the real
 *   read's state, so the full budget always covers the live read.
 * - After an in-page route change (list ↔ detail), a URL assertion can
 *   pass before React re-renders, and the panel still shows the previous
 *   route's state (clusters-page.tsx renders `loading` only in the new
 *   route's first commit, because the list/detail request kinds differ).
 *   Passing the destination `screen` first gates on the registry root's
 *   data-screen attribute, so the state poll observes the new route's own
 *   read.
 */
async function waitForClusterReadState(
  page: Page,
  expected: "ready" | "unavailable" | "forbidden" | "missing",
  options: { screen?: "clusters.list" | "clusters.detail"; clickRetry?: boolean } = {},
): Promise<void> {
  const { screen, clickRetry = expected === "ready" } = options;
  if (screen !== undefined) {
    await expect
      .poll(async () => registryRoot(page).getAttribute("data-screen"), { timeout: 30_000 })
      .toBe(screen);
  }
  await expect
    .poll(
      async () => {
        if ((await registryRoot(page).getAttribute("data-variant")) !== "live") return "fixture-transient";
        const state = await readPanel(page).getAttribute("data-read-state");
        if (state === expected) return state;
        // Bounded refetch while the deployment's registry syncs: the retry
        // button is visible in exactly the unavailable live state, and a
        // click mid-transition (loading) is skipped by the visibility probe.
        if (clickRetry && state === "unavailable") {
          if (await retryButton(page).isVisible().catch(() => false)) {
            await retryButton(page).click().catch(() => {});
          }
        }
        return state ?? "none";
      },
      { timeout: CLUSTER_READ_TIMEOUT_MS, intervals: [5_000] },
    )
    .toBe(expected);
}

test.describe("Clusters live fleet-registry read (#215)", () => {
  test("renders the registry list with bare-label classification, honest provenance and no health inference (authorized persona)", async ({ page }) => {
    test.skip(!fleetMode, "the fleet registry list exists only in the fleet lane (LIVE_E2E_FLEET_CLUSTER_ID unset in local mode)");

    const listReads: string[] = [];
    page.on("request", (request) => {
      if (request.url().includes("/api/v1/console/clusters")) listReads.push(request.url());
    });

    await page.goto("/clusters");
    await waitForClusterReadState(page, "ready");

    // Live read, never the fixture-backed presentation: a fallback to
    // fixture data would carry data-fixture="true" and the synthetic note.
    await expect(page.locator('[data-fixture="true"]')).toHaveCount(0);
    await expect(page.locator('[data-variant="live"]')).toBeVisible();
    await expect(
      page.getByText("Registry read — identity and classification only; operational health is not assessed."),
    ).toBeVisible();

    // Honest provenance, rendered verbatim from the typed envelope
    // (source, observed_at RFC 3339, completeness) — never synthesized.
    await expect(page.getByText(/^Source: fleet-cluster-registry · Observed: \d{4}-\d{2}-\d{2}T/)).toBeVisible();
    await expect(page.getByText("Completeness: complete")).toBeVisible();
    await expect(page.getByText("Fleet registry read", { exact: true })).toBeVisible();

    // Registry identities: the seeded spoke (from the lane's setup manifest)
    // and the two unlabeled EAIGW fixtures must project as records.
    const spokeItem = page.locator("li").filter({ hasText: `Registry ID: ${fleetClusterId}` });
    await expect(spokeItem).toBeVisible();
    const prodEastItem = page.locator("li").filter({ hasText: "Registry ID: prod-east" });
    await expect(prodEastItem).toBeVisible();
    await expect(page.locator("li").filter({ hasText: "Registry ID: prod-west" })).toBeVisible();

    // Classification from the bare environment label (BR-FLEET-003): the
    // spoke Backend carries `environment: production`, rendered verbatim…
    await expect(spokeItem.getByText("Classification: production")).toBeVisible();
    // …and an absent label is explicitly unassessed — the exact "Unknown"
    // treatment, never a coerced default, never blank.
    await expect(prodEastItem.getByText("Classification: Unknown")).toBeVisible();

    // No-health-inference presentation (screen-contracts.md), scoped to the
    // registry list itself: the contract carries no
    // provider/version/node/last-seen/health fields and the list must not
    // invent any. (The chat pane stays mounted-hidden on every route and
    // getByText matches hidden text, so a document-wide negation would span
    // content this screen does not own.)
    await expect(readPanel(page).getByText(/Healthy|Health:|Provider:|Version:|Node count:|Last seen:/)).toHaveCount(0);

    // Wire hygiene (SI-10): the list read is parameterless — exactly the
    // contract path, never a query string.
    expect(listReads.length).toBeGreaterThan(0);
    for (const url of listReads) {
      expect(url, `clusters read must carry no query parameters: ${url}`).not.toContain("?");
    }
    expect(
      listReads.some((url) => url.endsWith("/api/v1/console/clusters")),
      "the list read must target the contract list path",
    ).toBe(true);
  });

  test("renders the exact registry record with the explicitly-unassessed operational set on fleet detail", async ({ page }) => {
    test.skip(!fleetMode, "the fleet registry detail exists only in the fleet lane (LIVE_E2E_FLEET_CLUSTER_ID unset in local mode)");

    const detailReads: string[] = [];
    page.on("request", (request) => {
      if (request.url().includes(`/api/v1/console/clusters/${encodeURIComponent(fleetClusterId)}`)) detailReads.push(request.url());
    });

    await page.goto("/clusters");
    await waitForClusterReadState(page, "ready");
    await page.locator("li").filter({ hasText: `Registry ID: ${fleetClusterId}` }).getByRole("button", { name: `Open cluster ${fleetClusterId}` }).click();

    await expect(page).toHaveURL(fleetDetailUrlPattern);
    await expect(page.locator("h1", { hasText: "Cluster context" })).toBeVisible();
    await waitForClusterReadState(page, "ready", { screen: "clusters.detail" });

    // The EXACT registry record — drilled-in identity, its own bare-label
    // classification, and exactly one record's content, never another's.
    const registryIds = page.getByText(/^Registry ID: /);
    await expect(registryIds).toHaveCount(1);
    await expect(registryIds).toHaveText(`Registry ID: ${fleetClusterId}`);
    await expect(page.getByText("Classification: production", { exact: true })).toBeVisible();
    await expect(page.getByText("Registry ID: prod-east")).toHaveCount(0);
    await expect(page.getByText("Registry ID: prod-west")).toHaveCount(0);

    // Explicitly-unassessed operational set: the contract names every absent
    // field (provider, kubernetes_version, node_count, last_seen, health per
    // missing_fields) and the screen presents that explicitly — no invented
    // operational claims.
    await expect(
      page.getByText("Operational health, version, provider, node count and last seen: not assessed or recorded."),
    ).toBeVisible();

    // Wire hygiene: the detail read targets the nested-record path.
    expect(detailReads.length).toBeGreaterThan(0);
    for (const url of detailReads) {
      expect(url, `the detail read must carry no query parameters: ${url}`).not.toContain("?");
    }
  });

  test("renders the 404 not-found envelope as Missing and never falls back", async ({ page }) => {
    test.skip(!fleetMode, "an unknown fleet cluster id exists only in the fleet lane (LIVE_E2E_FLEET_CLUSTER_ID unset in local mode)");

    await page.goto(`/clusters/no-such-cluster-215-live`);
    // AF's typed 404 {state: not_found} maps to the fail-closed missing
    // state: never a fallback to the list, another record, or fixture data.
    // (The screen's own "Cluster context" heading renders — the record
    // content must not.)
    await waitForClusterReadState(page, "missing");
    await expect(page.getByText("Cluster registry read: Missing or out of scope")).toBeVisible();
    await expect(page.getByText(/^Registry ID: /)).toHaveCount(0);
    await expect(page.locator("h2", { hasText: "Registry context" })).toHaveCount(0);
    await expect(page.getByRole("button", { name: /^Open resources for / })).toHaveCount(0);
    // Provenance renders only with data: no source line on a missing read.
    await expect(page.getByText(/^Source: fleet-cluster-registry/)).toHaveCount(0);
    await expect(page).toHaveURL(/\/clusters\/no-such-cluster-215-live$/);
  });

  test("renders the server-authoritative 403 as Access denied for a persona without the grant", async ({ browser }) => {
    // Gate this to the Keycloak-provisioned lanes: the preserved fullpipeline
    // harness (playwright.live.config.ts, pnpm test:e2e:live) runs against a
    // Dex-token dev console and the v15 OpenShift lane (fetch-creds.sh) stages
    // no reader-user realm or deny binding — only the disposable Kind lane
    // imports keycloak-realm-demo.json and binds the console cluster-reader
    // capabilities to the sre group. The workflow exports
    // LIVE_E2E_KEYCLOAK_USERNAME at job level for both matrix modes, so this
    // test never skips where CI runs (and the skip-allowlist gate stays
    // untouched — an unexpected skip elsewhere must fail loudly).
    test.skip(
      !process.env.LIVE_E2E_KEYCLOAK_USERNAME,
      "the deny persona requires the Keycloak-provisioned disposable lane (the preserved Dex harness and the v15 OpenShift lane stage no reader-user realm)",
    );

    // reader-user (console-remediation-reader) holds only the remediation-case
    // reader grants in the fleet lane (and none at all in the local lane,
    // where the qualification RBAC phase does not run), so in either topology
    // AF's per-request SAR denies kubernaut_list_fleet_clusters: the typed
    // 403 {state: forbidden} envelope is the authority (AC-6) and the
    // console's nav/access presentation never bypasses it. AF checks the
    // capability before the registry, so the denial holds in both lane topologies.
    const baseURL = process.env.LIVE_E2E_CONSOLE_URL ?? (process.env.CI ? "" : "https://kubernaut-console.local:8843");
    // Empty storageState override (issue #306, same as the #217 spec's 83b070d):
    // a manual browser.newContext() inherits use.storageState — the logged-in
    // sre session (verified empirically against playwright 1.65 in this repo) —
    // and oauth2-proxy would then never present the Keycloak login form, so
    // the deny persona would silently resolve to the authorized identity
    // (sre-user, who holds the cluster-reader capability) instead of
    // reader-user. The empty override guarantees the context starts
    // unauthenticated and the IdP login form is really reached (AC-6: the
    // deny persona must be the real persona, never an inherited session).
    const context = await browser.newContext({
      baseURL,
      ignoreHTTPSErrors: process.env.LIVE_E2E_IGNORE_HTTPS_ERRORS === "true" || !process.env.CI,
      storageState: { cookies: [], origins: [] },
    });
    try {
      const freshPage = await context.newPage();

      // Wire proof of the typed denial (CodeRabbit: presentation cannot
      // distinguish 403 from 401 — the adapter maps both to forbidden).
      // waitForResponse with a status-403 predicate is registered before
      // navigation so the oauth2-proxy pre-auth redirect (302, on the same
      // path) can never match; the predicate sidesteps its non-JSON body.
      // The .catch(null) converts the event timeout into a named
      // assertion failure and leaves no unhandled rejection behind.
      const listPath = "/api/v1/console/clusters";
      const list403 = freshPage.waitForResponse(
        (response) => new URL(response.url()).pathname === listPath && response.status() === 403,
        { timeout: CLUSTER_READ_TIMEOUT_MS },
      ).catch(() => null);

      await freshPage.goto("/clusters");

      // The lane's Keycloak login form (same journey as local-auth.setup):
      // with the empty storage state the context is genuinely
      // unauthenticated, so the form MUST appear. waitFor (unlike isVisible,
      // which ignores timeouts) makes this a real bounded wait.
      const loginField = freshPage.locator("#username");
      try {
        await loginField.waitFor({ state: "visible", timeout: 30_000 });
        await loginField.fill(denyUsername);
        await freshPage.locator("#password").fill(denyPassword);
        await freshPage.locator("#kc-login").click();
      } catch {
        // The catch stays only as a bounded-wait safety net (a stalled login
        // render), not a legitimate already-authenticated path — with the
        // empty storageState override above there is no inherited session.
        // Fall through; the identity and forbidden assertions below then
        // fail loudly rather than proving the deny persona.
      }
      await expect(freshPage).toHaveURL(/\/clusters/, { timeout: 60_000 });

      // The identity proof (the inheritance bug's lesson): a context that
      // silently carried another session's cookies would read as that user.
      // reader-user holds no console/chat gate (KubernautChat's /a2a/access
      // preflight is the RBAC-mediated mount gate), so the access-denied
      // phase renders the children WITHOUT an AuthContext — the chat
      // presenter never mounts, and the banner chip (the page-mounted
      // identity element that replaced the retired .kn-header-avatar)
      // renders nothing without a verified principal, on ANY route
      // (run 49036569198: "element(s) not found" while the forbidden read
      // rendered). The identity authority for the session is therefore
      // asserted at the wire: oauth2-proxy's /oauth2/userinfo serves the
      // identity of the very session cookie this context holds (the proxy
      // registers the route unconditionally, same origin as the console),
      // so the deny persona's session is proven from the server's record —
      // independent of the read's outcome, which matters in local mode
      // where sre-user's cluster read is also forbidden, making identity
      // the only persona discriminator. (AC-6 / ASVS V3.3.)
      const userinfo = await freshPage.request.get("/oauth2/userinfo");
      expect(userinfo.status(), "the proxy's identity endpoint must serve the fresh session").toBe(200);
      const claims = (await userinfo.json().catch(() => null)) as { preferredUsername?: string } | null;
      expect(claims, "the session identity must be typed JSON").not.toBeNull();
      expect(
        claims!.preferredUsername ?? "",
        `the session the browser holds must be the deny persona (expected ${denyUsername}, got ${JSON.stringify(claims)})`,
      ).toBe(denyUsername);

      await waitForClusterReadState(freshPage, "forbidden", { clickRetry: false });
      await expect(freshPage.getByText("Cluster registry read: Access denied")).toBeVisible();

      // The wire-level denial is a typed 403 forbidden envelope, not a 401 or
      // a proxy intercept: the capability denial is genuinely server-side.
      const denial = await list403;
      expect(denial, "the deny persona's list read never returned a 403 — expected the typed forbidden envelope").not.toBeNull();
      const denialBody = await (denial as import("@playwright/test").Response).json().catch(() => null);
      expect(denialBody, "the denial envelope must be typed JSON").not.toBeNull();
      expect((denialBody as { state?: string }).state).toBe("forbidden");

      // No registry content whatsoever: the browser never receives records
      // it is not authorized for (server-authoritative withhold on 403).
      await expect(freshPage.getByText(/^Registry ID: /)).toHaveCount(0);
      await expect(freshPage.getByText(/^Source: fleet-cluster-registry/)).toHaveCount(0);
      await expect(freshPage.locator('[data-variant="live"]')).toBeVisible();

      // The deny persona's identity really is the deny persona: a grant-less
      // login that silently resolved to sre-user would render ready instead.
      if (fleetMode) {
        const detailPath = `${listPath}/${encodeURIComponent(fleetClusterId)}`;
        const detail403 = freshPage.waitForResponse(
          (response) => new URL(response.url()).pathname === detailPath && response.status() === 403,
          { timeout: CLUSTER_READ_TIMEOUT_MS },
        ).catch(() => null);
        await freshPage.goto(`/clusters/${fleetClusterId}`);
        await waitForClusterReadState(freshPage, "forbidden", { clickRetry: false });
        const detailDenial = await detail403;
        expect(detailDenial, "the deny persona's detail read never returned a 403 — expected the typed forbidden envelope").not.toBeNull();
        const detailDenialBody = await (detailDenial as import("@playwright/test").Response).json().catch(() => null);
        expect(detailDenialBody, "the detail denial envelope must be typed JSON").not.toBeNull();
        expect((detailDenialBody as { state?: string }).state).toBe("forbidden");
        await expect(freshPage.getByText(/^Registry ID: /)).toHaveCount(0);
      }
    } finally {
      await context.close();
    }
  });

  test("renders the typed 503 fleet-only gate as Unavailable with an explicit retry affordance (local deployment)", async ({ page }) => {
    test.skip(fleetMode, "the 503 fleet-only gate is the local deployment's honest state (LIVE_E2E_FLEET_CLUSTER_ID is set in fleet mode)");

    const listReads: string[] = [];
    page.on("request", (request) => {
      if (request.url().includes("/api/v1/console/clusters")) listReads.push(request.url());
    });
    // Response-side captures (CodeRabbit: presentation cannot distinguish a
    // typed 503 from a list-404 — the adapter maps list 404 to unavailable
    // too). The invariant below proves every observed response on this exact
    // path is itself the typed 503 unavailable envelope. Bodies are parsed
    // defensively: a stray non-JSON response (proxy error page) is a
    // non-match that fails the invariant, never a thrown poll.
    const listResponses: import("@playwright/test").Response[] = [];
    page.on("response", (response) => {
      if (new URL(response.url()).pathname === "/api/v1/console/clusters") listResponses.push(response);
    });
    const everyResponseIsTypedUnavailable = async (): Promise<boolean> => {
      if (listResponses.length === 0) return false;
      for (const response of listResponses) {
        // A wrong status is a proven defect — fail immediately with the
        // offending URL (a thrown poll callback is fatal, which is the
        // desired diagnostic here; only a not-yet-readable body re-polls).
        if (response.status() !== 503) {
          throw new Error(`clusters list read on ${response.url()} returned HTTP ${response.status()} — expected the typed 503 fleet-only gate`);
        }
        const body = await response.json().catch(() => null);
        if ((body as { state?: string } | null)?.state !== "unavailable") return false;
      }
      return true;
    };

    await page.goto("/clusters");
    // A local deployment runs no fleet registry: AF fails every console
    // cluster read closed as the typed 503 state-only unavailable envelope
    // ("fleet topology required") — the authoritative topology signal, and
    // never fixture data (AC-4's fleet-only flow). The helper's data-variant="live" gate
    // waits through the pre-verification fixture-backed transient, so the
    // asserted unavailable is the live read's own state. No retry clicking
    // here: unavailable is this test's expected terminal state and its
    // retry-refetch is asserted below.
    await waitForClusterReadState(page, "unavailable", { clickRetry: false });
    await expect(page.getByText("Cluster registry read: Unavailable")).toBeVisible();
    await expect(page.getByText(/^Registry ID: /)).toHaveCount(0);
    await expect(page.locator('[data-variant="live"]')).toBeVisible();
    await expect(page.locator('[data-fixture="true"]')).toHaveCount(0);
    await expect
      .poll(everyResponseIsTypedUnavailable, { timeout: 10_000 })
      .toBe(true);

    // The explicit retry affordance: a nonce-refetch, and the failed read
    // stays failed — still unavailable, never a silent fallback. Clicking
    // it must issue a real re-read of the same contract path. Counts are
    // snapshot-relative, not absolute: the App-level verification
    // lifecycle legitimately remounts live screens when the session key
    // settles (unverified → active generation), so the first settled
    // unavailable can already carry several honest reads.
    const readsBeforeRetry = listReads.length;
    const responsesBeforeRetry = listResponses.length;
    const retry = retryButton(page);
    await expect(retry).toBeVisible();
    await retry.click();
    await expect(page.locator(".kn-foundation-read")).toHaveAttribute("data-read-state", "unavailable");
    await expect
      .poll(async () => listReads.length, { timeout: 5_000 })
      .toBeGreaterThan(readsBeforeRetry);
    // The retry's response must itself be the typed 503: wait for it to
    // arrive (the request-side count above fires before the response lands)
    // and re-run the all-reads wire invariant.
    await expect
      .poll(async () => listResponses.length, { timeout: 10_000 })
      .toBeGreaterThan(responsesBeforeRetry);
    await expect
      .poll(everyResponseIsTypedUnavailable, { timeout: 10_000 })
      .toBe(true);
    for (const url of listReads) {
      expect(url, `clusters read must carry no query parameters: ${url}`).not.toContain("?");
    }
  });

  test("renders browser history semantics across list, detail, direct links and the filtered-resources destination", async ({ page }) => {
    test.skip(!fleetMode, "the fleet registry history journey exists only in the fleet lane (LIVE_E2E_FLEET_CLUSTER_ID unset in local mode)");

    await page.goto("/clusters");
    await waitForClusterReadState(page, "ready");
    await expect(page.locator("h1", { hasText: "Clusters" })).toBeVisible();

    // List → detail through the in-page affordance, then Back/Forward keep
    // the #169 History-API semantics (each route re-reads honestly). The
    // screen gate in each wait pins the new route's own read, not a stale
    // pre-transition panel.
    await page.locator("li").filter({ hasText: `Registry ID: ${fleetClusterId}` }).getByRole("button", { name: `Open cluster ${fleetClusterId}` }).click();
    await expect(page).toHaveURL(fleetDetailUrlPattern);
    await waitForClusterReadState(page, "ready", { screen: "clusters.detail" });
    await expect(page.getByText(`Registry ID: ${fleetClusterId}`, { exact: true })).toBeVisible();

    await page.goBack();
    await expect(page).toHaveURL(/\/clusters$/);
    await waitForClusterReadState(page, "ready", { screen: "clusters.list" });
    await expect(page.locator("h1", { hasText: "Clusters" })).toBeVisible();

    await page.goForward();
    await expect(page).toHaveURL(fleetDetailUrlPattern);
    await waitForClusterReadState(page, "ready", { screen: "clusters.detail" });
    await expect(page.getByText(`Registry ID: ${fleetClusterId}`, { exact: true })).toBeVisible();

    // A direct deep link renders the drill-in record — never a fallback to
    // the list or another record.
    await page.goto("/clusters/prod-east");
    await waitForClusterReadState(page, "ready", { screen: "clusters.detail" });
    await expect(page.locator("h1", { hasText: "Cluster context" })).toBeVisible();
    await expect(page.getByText("Classification: Unknown", { exact: true })).toBeVisible();
    await expect(page.getByText("Registry ID: prod-east", { exact: true })).toBeVisible();

    // The detail's own back affordance navigates through the host router.
    await page.getByRole("button", { name: "Back to clusters" }).click();
    await expect(page).toHaveURL(/\/clusters$/);
    await waitForClusterReadState(page, "ready", { screen: "clusters.list" });
    await expect(page.locator("h1", { hasText: "Clusters" })).toBeVisible();

    // Detail → /resources?cluster=: the honest managed-resources
    // destination with the filter echoed; the destination screen owns its
    // own read state and never invents one from this screen's data.
    await page.locator("li").filter({ hasText: `Registry ID: ${fleetClusterId}` }).getByRole("button", { name: `Open cluster ${fleetClusterId}` }).click();
    await expect(page).toHaveURL(fleetDetailUrlPattern);
    await waitForClusterReadState(page, "ready", { screen: "clusters.detail" });
    await page.getByRole("button", { name: `Open resources for ${fleetClusterId}` }).click();
    await expect(page).toHaveURL(new RegExp(`/resources\\?cluster=${fleetClusterIdPattern}$`));
    await expect(page.getByText(`Cluster filter: ${fleetClusterId}`, { exact: true })).toBeVisible();
    await expect(readPanel(page)).toBeVisible();
  });
});
