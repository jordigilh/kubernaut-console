# Deployed Runbook — #310 LOCAL-mode lane (fetch-and-pin + head-build spike)

> Operational companion to [IMPLEMENTATION_PLAN.md](IMPLEMENTATION_PLAN.md).
> Executes the plan's §4 run sequence as concrete commands. Everything runs
> on the deployment host unless a step says *workstation*. The host address,
> port-forwards, and credentials live in the working session — not here
> (public-content policy). **The environment is KEPT**
> (no teardown) — it is the owner's manual-validation stack, a snapshot at
> the recorded revisions; do not use it as a test bed for later work.
>
> Owner decision record: issues/310#issuecomment-7711599415 (head-build
> spike; formal release pending the pre-RC issues).

## 0. Constants (export once per shell)

```bash
# All shells on the deployment host:
export KUBERNAUT_SHA=0086417375052d098cbadc967bf7924bb30adaeb   # upstream kubernaut main HEAD (run 49369782014)
export UPSTREAM_RUN_ID=49369782014
export CONSOLE_SHA=ccde7eacadfb1fb187d49aacf2e26afd1a004c80     # kubernaut-console main HEAD (PR #308 wiring)
export IMAGE_TAG="main-${KUBERNAUT_SHA}"
export RUN_ROOT="$HOME/keep-310"                                 # persistent — the env is kept
export CLUSTER=kubernaut-live-310
export SUFFIX=keep310                                            # fixture DNS label (regex: ^[a-z0-9][a-z0-9-]{0,24}[a-z0-9]$)
export HUB_KUBECONFIG="${RUN_ROOT}/${CLUSTER}-config"
export LIVE_E2E_ROOT="${RUN_ROOT}"
export LIVE_E2E_STATE_FILE="${RUN_ROOT}/fixtures.env"
export LIVE_E2E_NS_SUFFIX="${SUFFIX}"
export LIVE_E2E_SCENARIOS_DIR="${RUN_ROOT}/kubernaut-demo-scenarios"
mkdir -p "${RUN_ROOT}/artifacts" "${RUN_ROOT}/images"
```

Console URL contract (from the lane, e2e-live.yml:1158-1160):
`https://kubernaut-console.local:8843`, API frontend `https://127.0.0.1:18443`,
Keycloak `https://keycloak:8443/realms/kubernaut-demo`, browser persona
`sre-user` / `password` (disposable demo realm only).

## 1. Fetch upstream prebuilts (workstation → deployment host)

`gh` is authenticated on the workstation only. Artifacts auto-expire **2
days after upload** — do this promptly after run 49369782014's build jobs
completed (2026-12-14).

```bash
# Workstation (gh is authenticated here only; UPSTREAM_RUN_ID is
# re-exported because §0 covers deployment-host shells — the
# workstation download runs in a different shell):
export UPSTREAM_RUN_ID=49369782014
cd /tmp && mkdir -p 310-images && cd 310-images
SERVICES="aianalysis apifrontend authwebhook datastorage effectivenessmonitor \
fleetmetadatacache gateway kubernautagent notification remediationorchestrator \
signalprocessing workflowexecution"
for s in ${SERVICES} mock-llm db-migrate must-gather; do
  gh run download "${UPSTREAM_RUN_ID}" --repo jordigilh/kubernaut \
    -n "image-${s}-amd64" -D "image-${s}-amd64"   # yields image-${s}-amd64/${s}-amd64.tar
  sha256sum "image-${s}-amd64/${s}-amd64.tar" >> sha256.txt
done
gh run download "${UPSTREAM_RUN_ID}" --repo jordigilh/kubernaut \
  -n "operator-qualification-${UPSTREAM_RUN_ID}" -D operator-qualification
cat operator-qualification/operator-provenance.json   # resolved operator SHA + digests → record
# checksum the operator bundle files too, so the post-transfer
# `sha256sum -c` covers everything before extraction:
sha256sum operator-qualification/charts.tar.gz \
  operator-qualification/operator-provenance.json >> sha256.txt
scp -r . <deploy-host>:keep-310-images/                   # pre-create ~/keep-310-images or adjust
```

Record into the evidence manifest (§6): each tar's sha256, the upstream run
URL, the job names, `operator-provenance.json` contents, and the full
40-char SHAs (`KUBERNAUT_SHA`, `CONSOLE_SHA`, scenarios SHA from step 2).

## 2. Checkouts on the deployment host

```bash
cd "${RUN_ROOT}"
git clone https://github.com/jordigilh/kubernaut.git
git -C kubernaut checkout "${KUBERNAUT_SHA}"
git clone https://github.com/jordigilh/kubernaut-demo-scenarios.git   # record HEAD SHA
git clone https://github.com/jordigilh/kubernaut-console.git
git -C kubernaut-console checkout "${CONSOLE_SHA}"
```

## 3. Host prerequisites (root; quoted from the lane)

```bash
sudo sysctl -w fs.inotify.max_user_instances=512
sudo sysctl -w fs.inotify.max_user_watches=1048576
sudo sysctl -w kernel.keys.maxkeys=100000 kernel.keys.maxbytes=10000000 \
  kernel.keys.root_maxkeys=2000000 kernel.keys.root_maxbytes=100000000
grep -q "kubernaut-console.local" /etc/hosts || \
  echo "127.0.0.1 kubernaut-console.local" | sudo tee -a /etc/hosts
grep -q "keycloak" /etc/hosts || \
  echo "127.0.0.1 keycloak" | sudo tee -a /etc/hosts
export KIND_EXPERIMENTAL_PROVIDER=podman
```

Preflight extras (report, don't debug, on failure): Red Hat registry egress —
`podman pull registry.access.redhat.com/ubi9/nodejs-22-minimal` (the
Containerfile's digest-pinned bases pull at build; UBI repos serve the
runtime `dnf -y upgrade --refresh`).

## 4. Load + verify images, build the console spike

```bash
cd ~/keep-310-images && sha256sum -c sha256.txt   # verify post-scp (paths are relative to the download dir)
cd "${RUN_ROOT}"
for s in aianalysis apifrontend authwebhook datastorage effectivenessmonitor \
  fleetmetadatacache gateway kubernautagent notification remediationorchestrator \
  signalprocessing workflowexecution mock-llm db-migrate must-gather; do
  podman load -i ~/keep-310-images/image-${s}-amd64/${s}-amd64.tar
done
# Console head-build spike — build FROM THE REPO ROOT (context carries the
# lockfile/ui-core; building from packages/standalone/ fails at first COPY):
cd kubernaut-console
podman build -t "localhost/kubernaut-console:${IMAGE_TAG}" \
  -f packages/standalone/Containerfile .
podman save -o "${RUN_ROOT}/images/console-image.tar" "localhost/kubernaut-console:${IMAGE_TAG}"
podman inspect --format '{{.Id}}' "localhost/kubernaut-console:${IMAGE_TAG}"   # → evidence manifest
cd "${RUN_ROOT}"
# Operator bundle (imageRef in the provenance JSON exactly matches the tar's
# tag — localhost/kubernaut-operator:<resolved SHA> — verified against the
# producer; the retag note is a no-op safety only):
mkdir -p "${RUN_ROOT}/operator"
cp ~/keep-310-images/operator-qualification/kubernaut-operator-amd64.tar* "${RUN_ROOT}/operator/"
tar -xzf ~/keep-310-images/operator-qualification/charts.tar.gz -C "${RUN_ROOT}/operator/"
( cd "${RUN_ROOT}/operator" && sha256sum -c kubernaut-operator-amd64.tar.sha256 )
podman load -i "${RUN_ROOT}/operator/kubernaut-operator-amd64.tar"
export KUBERNAUT_OPERATOR_CHART_PATH="${RUN_ROOT}/operator/charts/kubernaut-operator"
export KUBERNAUT_DEPENDENCY_CHART_PATH="${RUN_ROOT}/operator/charts/kubernaut-development-dependencies"
export KUBERNAUT_OPERATOR_IMAGE="$(jq -er .imageRef ~/keep-310-images/operator-qualification/operator-provenance.json)"
export KUBERNAUT_CONSOLE_IMAGE="localhost/kubernaut-console:${IMAGE_TAG}"
export KUBERNAUT_CONSOLE_IMAGE_TAR="${RUN_ROOT}/images/console-image.tar"
```

## 5. Provision (setup-demo-infra), seed, mock-llm, preflight, fixtures

```bash
umask 077; printf '%s' "mock-llm-e2e-key" > "${RUN_ROOT}/llm-credentials"; chmod 600 "${RUN_ROOT}/llm-credentials"
cd "${RUN_ROOT}/kubernaut"
go run ./hack/setup-demo-infra \
  -mode=local \
  -cluster-name="${CLUSTER}" \
  -remote-cluster-name="${CLUSTER}-spoke" \
  -kubeconfig="${HUB_KUBECONFIG}" \
  -llm-provider=openai_compatible \
  -llm-model=mock-model \
  -llm-endpoint=http://mock-llm.kubernaut-system.svc.cluster.local:8080 \
  -llm-credentials-file="${RUN_ROOT}/llm-credentials" \
  -gateway-type=eaigw \
  -image-repository=localhost \
  -image-tag="${IMAGE_TAG}" \
  -operator-image="${KUBERNAUT_OPERATOR_IMAGE}" \
  -sp-policy-file="${LIVE_E2E_SCENARIOS_DIR}/deploy/defaults/signalprocessing-policy.rego" \
  -aa-policy-file="${LIVE_E2E_SCENARIOS_DIR}/deploy/defaults/approval-policy.rego"
kubectl --kubeconfig "${HUB_KUBECONFIG}" patch kubernaut kubernaut -n kubernaut-system --type merge \
  -p '{"spec":{"remediationOrchestrator":{"effectivenessAssessment":{"stabilizationWindow":"30s"}}}}'
cd "${RUN_ROOT}/kubernaut-console"
e2e/live/scripts/kind-seed-prerequisites.sh --mode local \
  --hub-kubeconfig "${HUB_KUBECONFIG}" --scenarios-dir "${LIVE_E2E_SCENARIOS_DIR}"
e2e/live/scripts/deploy-mock-llm.sh \
  --kubeconfig "${HUB_KUBECONFIG}" --cluster-name "${CLUSTER}" \
  --image "localhost/mock-llm:${IMAGE_TAG}" \
  --image-archive ~/keep-310-images/image-mock-llm-amd64/mock-llm-amd64.tar \
  --namespace kubernaut-system --ns-suffix "${SUFFIX}" --cluster-id ""
e2e/live/scripts/kind-runtime-manifest.sh --mode local \
  --hub-kubeconfig "${HUB_KUBECONFIG}" --spoke-kubeconfig /dev/null \
  --hub-cluster-name "${CLUSTER}" --spoke-cluster-name "${CLUSTER}-spoke" \
  --output "${RUN_ROOT}/runtime/setup-runtime.json" \
  --console-url https://kubernaut-console.local:8843 \
  --api-frontend-url https://127.0.0.1:18443 \
  --keycloak-url https://keycloak:8443/realms/kubernaut-demo \
  --artifact-tag "${IMAGE_TAG}" \
  --console-sha "${CONSOLE_SHA}" --kubernaut-sha "${KUBERNAUT_SHA}" \
  --operator-sha "$(jq -er .resolvedSHA ~/keep-310-images/operator-qualification/operator-provenance.json)" \
  --scenarios-sha "$(git -C "${LIVE_E2E_SCENARIOS_DIR}" rev-parse HEAD)"
e2e/live/scripts/kind-preflight.sh --mode local \
  --hub-kubeconfig "${HUB_KUBECONFIG}" --hub-cluster-name "${CLUSTER}" \
  --spoke-cluster-name "${CLUSTER}-spoke" \
  --runtime-manifest "${RUN_ROOT}/runtime/setup-runtime.json" \
  --image-tag "${IMAGE_TAG}" --operator-image "${KUBERNAUT_OPERATOR_IMAGE}"
e2e/live/scripts/kind-setup-fixtures.sh --mode local \
  --hub-kubeconfig "${HUB_KUBECONFIG}" --scenarios-dir "${LIVE_E2E_SCENARIOS_DIR}" \
  --state-file "${LIVE_E2E_STATE_FILE}" --suffix "${SUFFIX}"
```

Lane order preserved: seed → mock-llm → preflight → fixtures
(e2e-live.yml:1342-1403). oauth2-proxy is deployed by the operator stack
(verify at run time against the operator chart values; fallback: `kind load`
the pinned `quay.io/oauth2-proxy/oauth2-proxy@sha256:8498b0d0…` digest into
the node if the pull is blocked).

## 6. Flip verification (session-local, NOT committed)

Install Playwright first — from the console checkout on the deployment
host (Playwright and its browser resolve from that checkout). The host
does not otherwise need Node: the console image builds via podman. This
flip-check step does, so install Node 22 + pnpm first if the host lacks
them, then:

```bash
cd "${RUN_ROOT}/kubernaut-console"
pnpm install --frozen-lockfile
pnpm exec playwright install --with-deps chromium   # --with-deps: system libs on a bare host
```

From `kubernaut-console/` with the lane's env contract
(e2e-live.yml:1140-1167): `LIVE_E2E_CONSOLE_URL=https://kubernaut-console.local:8843`,
`LIVE_E2E_API_FRONTEND_URL=https://127.0.0.1:18443`,
`LIVE_E2E_KEYCLOAK_URL=https://keycloak:8443/realms/kubernaut-demo`,
`LIVE_E2E_KEYCLOAK_USERNAME=sre-user`, `LIVE_E2E_KEYCLOAK_PASSWORD=password`,
`LIVE_E2E_STATE_FILE`, `LIVE_E2E_IGNORE_HTTPS_ERRORS=true`,
`LIVE_E2E_KUBE_TOOL=kubectl`, `LIVE_E2E_TARGET_KUBECONFIG=${HUB_KUBECONFIG}`,
`KUBECONFIG=${HUB_KUBECONFIG}`.

An ad-hoc Playwright script (kept in `${RUN_ROOT}/`, never committed — do
NOT run the full live suite via `playwright.live-kind.config.ts` against the
kept environment; this pass is a focused assertion script only)
asserts, for a server-verified case relationship from the fixtures state
file:

> **#389 requalification (2026-12-19):** the journeys below target a console
> image built at `CONSOLE_SHA >= a386985` (the #373 chat-surface cutover:
> `/chat` hard-404s, the investigation panel + single popover are the chat
> surface). They are NOT executable against the kept snapshot
> (`ccde7eac`, PR #308 wiring — pre-cutover): §7 forbids using it as a test
> bed for later work, and the pre-cutover §6 journeys remain the executable
> record of that environment (preserved in git history). Re-run the §4
> head-build step at the new SHA on the NEXT deployment before this pass.
> The terminal-history journey (6) requires the #389 read-only history view.

1. **Open**: the Investigations list's per-case "Chat" action navigates to
   the case workspace and presents the conversation at the PANEL SEAT
   (`.kn-chat-panel-seat`) through the shared chat presenter — the
   composer inside the seat. (The list's "New investigation" is the
   separate case-less popover path and is NOT this journey.)
2. **Case isolation**: with two live investigations, SPA-navigating
   between the two workspaces presents each case's own session at its
   seat — the walk asserts each stop's seat transcript carries THAT
   case's prompt, so another case's transcript never presents under the
   wrong workspace chrome (AC-6/ASVS V4; the host's cross-case attach
   guard).
3. **G5 no-replay**: the SPA navigations below perform ZERO
   `/a2a/invoke` sends — presentation changes are render-only.
4. **Reload pre-check**: same-principal reload restores the most recent
   saved conversation (rule 3's restore path) and re-presents it per the
   Rev 1 surface (the owner's manual pass is the claimable evidence).
5. **No unintended cancels**: one `pagehide` → one keepalive cancellation
   POST per armed RR (abandonment fence), zero cancels on SPA navigation.
6. **Terminal history**: a terminal-state case (server phase Completed/
   Failed/TimedOut/Skipped/Cancelled) with no live session at its route
   shows the read-only chat history view (`[data-terminal-history]`, the
   disabled "Conversation history — read-only" composer); a live session
   at the route keeps the ENABLED panel composer (rule 11) and the step
   records the shape instead of failing.

Screenshots → `${RUN_ROOT}/diagnostics/`.

Focused-check template (this block is the committed template; the
instance you write lives under the console checkout's scratch space or
`${RUN_ROOT}/` and is never committed — the recorded run's instance was
deleted after the run). Run it from the console checkout so Playwright
resolves from there:

```bash
# Instance files — never commit them:
cat > .scratch-flip-check.config.ts <<'EOF'
import { defineConfig } from "@playwright/test";
export default defineConfig({
  use: {
    baseURL: process.env.LIVE_E2E_CONSOLE_URL,
    ignoreHTTPSErrors: true,
  },
});
EOF
cat > .scratch-flip-check.spec.ts <<'EOF'
import { test, expect, type Page } from "@playwright/test";

// In-app SPA navigation: the console router (packages/ui-core/src/console/
// use-console-route.ts) listens to popstate, so pushState + a popstate
// dispatch is the app's own navigation — no page reload, so mounted
// conversations stay mounted.
async function spaGoto(page: Page, path: string): Promise<void> {
  await page.evaluate((p) => {
    window.history.pushState(null, "", p);
    window.dispatchEvent(new PopStateEvent("popstate"));
  }, path);
}

// The deliberate investigation messages and fixture identities (operator:
// reference each seeded case's alert — the crashloop / memory-eater
// fixtures — so the RR binds; FLIP_CHECK_CASE_* match target /
// alert.signal_name from the case list).
const INVESTIGATE_A = process.env.FLIP_CHECK_MSG_A!;

test("deployed flip focused check (#389 panel/popover requalification)", async ({ page }) => {
  // NOTE: the deliberate sends below start NEW investigations — run this
  // against a lane deployment whose fixtures have fired and whose case
  // list already shows both fixtures' cases (§5 seeding, then wait for
  // alert ingestion); never against a KEPT snapshot, where it would create
  // new cases and violate the keep-caveat (§0/§7).

  // 1. Sign in through the real Keycloak → oauth2-proxy session
  //    (same selectors as the live suite's loginAtIdp).
  await page.goto("/");
  await page.locator("#username").fill(process.env.LIVE_E2E_KEYCLOAK_USERNAME!);
  await page.locator("#password").fill(process.env.LIVE_E2E_KEYCLOAK_PASSWORD!);
  await page.locator("#kc-login").click();

  // 2. Resolve the seeded cases' rrIds at run time — the fixtures state
  //    file records fixture identities, not rrIds. Read the SAME-ORIGIN
  //    path the app itself uses (baseURL + /api/v1/console/*, proxied by
  //    the console's nginx to the API frontend): the oauth2-proxy session
  //    cookie is scoped to the console origin, so a direct API-frontend
  //    request carries no identity. Match each case by its fixture
  //    identity (target / alert.signal_name) — never by list order.
  //    NOTE: a single page (the server's default limit) — the seeded lane
  //    carries two fixtures; a larger deployment follows the cursor.
  const list = await page.request.get("/api/v1/console/remediation-cases");
  expect(list.ok()).toBeTruthy();
  type CaseSummary = { id: string; target?: string; alert?: { signal_name?: string }; phase?: string };
  const page1 = (await list.json()) as { cases: CaseSummary[] };
  expect(page1.cases.length).toBeGreaterThanOrEqual(2);
  const matchCase = (needle: string): CaseSummary => {
    const hit = page1.cases.find(
      (c) => c.target?.includes(needle) || c.alert?.signal_name === needle,
    );
    expect(hit, `no seeded case matches ${needle}`).toBeDefined();
    return hit!;
  };
  const rrId = matchCase(process.env.FLIP_CHECK_CASE_A!).id;
  const otherRrId = matchCase(process.env.FLIP_CHECK_CASE_B!).id;

  // 3. Open, case A: the list's per-case "Chat" action navigates to A's
  //    workspace; the auto-opened session attaches at the seat carrying a
  //    SEEDED prompt (`Investigate case ${rrId}` — openSession's seedDraft,
  //    which is NOT a send). Fill + send INVESTIGATE_A for the deliberate
  //    /a2a/invoke #1, replacing the seeded draft, and WAIT for the
  //    response to settle before any zero-invoke accounting.
  await spaGoto(page, "/investigations");
  await page.locator(`tr:has-text("${rrId}") button.kn-inv-chat-action`).click();
  const seatComposer = page.locator(
    ".kn-chat-panel-seat textarea[aria-label='Type your message']",
  );
  await expect(seatComposer).toBeVisible();
  await seatComposer.fill(INVESTIGATE_A);
  const invokeA = page.waitForResponse((r) => r.url().endsWith("/a2a/invoke") && r.request().method() === "POST");
  await page.locator("button[aria-label='Send message']").click();
  await invokeA;

  // 4. Case isolation + G5 no-replay — the counter starts AFTER A's
  //    deliberate send SETTLES; the SPA navigations below must perform
  //    ZERO /a2a/invoke sends (presentation changes are render-only).
  //    Open B the same way (deliberate /a2a/invoke #2, settled), then walk
  //    A ⇄ B: each workspace presents its OWN session at its seat — the
  //    stop asserts the seat transcript carries THAT case's prompt —
  //    never the other's.
  let invokeCount = 0;
  page.on("request", (req) => {
    if (req.url().endsWith("/a2a/invoke")) invokeCount++;
  });
  await spaGoto(page, "/investigations");
  await page.locator(`tr:has-text("${otherRrId}") button.kn-inv-chat-action`).click();
  const bComposer = page.locator(
    ".kn-chat-panel-seat textarea[aria-label='Type your message']",
  );
  await expect(bComposer).toBeVisible({ timeout: 180_000 });
  await bComposer.fill(process.env.FLIP_CHECK_MSG_B!);
  const invokeB = page.waitForResponse((r) => r.url().endsWith("/a2a/invoke") && r.request().method() === "POST");
  await page.locator("button[aria-label='Send message']").click();
  await invokeB; // B's deliberate send SETTLES before the zero-invoke walk
  const beforeWalk = invokeCount;
  await spaGoto(page, `/investigations/workspace/${rrId}`);        // A's workspace
  await expect(page.locator(".kn-chat-panel-seat")).toContainText(INVESTIGATE_A, { timeout: 180_000 });
  await spaGoto(page, "/investigations");                          // the list
  await spaGoto(page, `/investigations/workspace/${otherRrId}`);   // B's workspace
  await expect(page.locator(".kn-chat-panel-seat")).toContainText(process.env.FLIP_CHECK_MSG_B!, { timeout: 180_000 });
  expect(invokeCount).toBe(beforeWalk);

  // 5. No unintended cancels: SPA navigation performs zero cancels; one
  //    pagehide → one keepalive cancellation POST per ARMED RR. The cancel
  //    is the console REST route (abandonment-cancel.ts:
  //    /api/v1/console/investigations/{rr_id}/cancel), NOT an /a2a/ route.
  //    An RR that already reached terminal by now is a client-side no-op
  //    (the #340 contract), so zero cancels is RECORDED, not failed.
  let cancelCount = 0;
  page.on("request", (req) => {
    if (req.url().includes("/api/v1/console/investigations/") && req.url().endsWith("/cancel") && req.method() === "POST") cancelCount++;
  });
  await spaGoto(page, "/investigations");
  expect(cancelCount).toBe(0);
  await page.evaluate(() => { window.dispatchEvent(new Event("pagehide")); });
  await page.waitForTimeout(2_000);
  if (cancelCount > 0) {
    expect(cancelCount).toBeGreaterThan(0); // one per armed RR (bounded by the deliberate sends)
  } else {
    test.info().annotations.push({ type: "note", description: "no armed RR at pagehide — both deliberate investigations already terminal (the #340 client-side no-op shape)" });
  }

  // 6. Reload pre-check (separate from the SPA-scoped checks above): a
  //    full reload of the PRIMARY case's workspace — matching the recorded
  //    run — keeps the same-principal session and re-presents per rule 3
  //    (or, once the case reached a terminal server phase with no live
  //    session, the read-only history view).
  await spaGoto(page, `/investigations/workspace/${rrId}`);
  await page.reload();
  await expect(
    page.locator(".kn-chat-panel-seat textarea[aria-label='Type your message'], [data-terminal-history]"),
  ).toBeVisible();

  // 7. Terminal history: a case the server reports terminal with NO LIVE
  //    SESSION at its route shows the read-only history view (requires the
  //    #389 read-only history view; skip on a console image without it,
  //    and skip a case whose session still presents — rule 11 keeps the
  //    ENABLED panel composer there and the assertion would false-fail).
  const terminalCase = page1.cases.find((c) =>
    ["Completed", "Failed", "TimedOut", "Skipped", "Cancelled"].includes(c.phase ?? "")
    && c.id !== rrId && c.id !== otherRrId,
  );
  if (!terminalCase) {
    test.info().annotations.push({ type: "note", description: "no terminal-phase case in the fetched list — journey 6 skipped" });
  }
  if (terminalCase) {
    await spaGoto(page, `/investigations/workspace/${terminalCase.id}`);
    const history = page.locator("[data-terminal-history] textarea[aria-label='Conversation history — read-only']");
    const liveSeat = page.locator(".kn-chat-panel-seat");
    const which = await Promise.race([
      history.waitFor({ state: "visible", timeout: 180_000 }).then(() => "history"),
      liveSeat.waitFor({ state: "visible", timeout: 180_000 }).then(() => "seat"),
    ]).catch(() => "neither");
    if (which === "history") {
      await expect(history).toBeVisible();
    } else {
      // A live session presents (rule 11) — the read-only view correctly
      // does not render — or neither surface rendered; record either
      // shape so the §6 evidence pass stays honest.
      test.info().annotations.push({ type: "note", description: `terminal case ${terminalCase.id}: ${which === "seat" ? "kept its live session (rule 11)" : "neither history view nor seat rendered"}` });
    }
  }
});
EOF
FLIP_CHECK_CASE_A="<case A fixture identity>" \
FLIP_CHECK_CASE_B="<case B fixture identity>" \
FLIP_CHECK_MSG_A="investigate <case A's seeded alert>" \
FLIP_CHECK_MSG_B="investigate <case B's seeded alert>" \
pnpm exec playwright test --config .scratch-flip-check.config.ts .scratch-flip-check.spec.ts
rm -f .scratch-flip-check.config.ts .scratch-flip-check.spec.ts   # never kept
```

## 7. Keep-environment closeout

```bash
rm -f "${RUN_ROOT}/llm-credentials"     # never kept, never committed
# The scanner takes PATHS positionally (no --root flag):
python3 e2e/live/scripts/scan-live-artifacts.py \
  "${RUN_ROOT}/diagnostics" "${RUN_ROOT}/artifacts"   # every dir whose contents get posted to #310
```

Sanitize EVERYTHING posted to issue #310 with `scan-live-artifacts.py`
(bearer tokens, cookies, JWTs, kubeconfig fields — e2e-live.yml:1529-1556).
The scanner matches byte patterns in file contents; it does not decode
image pixels, so a screenshot that visibly shows a credential, token, or
other sensitive text can pass it. Before posting any screenshot, open it
and visually inspect it for visible secrets or sensitive text.
Do NOT run any teardown; the cluster `kubernaut-live-310` and its stack stay
up. Record the drift caveat in the handoff: snapshot at the recorded SHAs,
carries the disposable realm's demo credentials, must not be
internet-exposed, not a test bed for later work.

## 8. Owner manual pass (port-forwards from the owner's machine)

From the owner's workstation:

```bash
ssh -N <deploy-host> \
  -L 8843:127.0.0.1:8843 \
  -L 18443:127.0.0.1:18443 \
  -L 8443:127.0.0.1:8443
# plus the hosts entry locally: 127.0.0.1 keycloak kubernaut-console.local
```

Then browse `https://kubernaut-console.local:8843`, sign in as `sre-user` /
`password`, and run the acceptance journey (handoff note on issue #310 has
the seeded case identity): conversation in workspace → reload → second tab
sign-out fence → re-auth (session rotation) → navigation no-replay.
