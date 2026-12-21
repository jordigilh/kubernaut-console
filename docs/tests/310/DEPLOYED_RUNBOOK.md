# Deployed Runbook — #310 LOCAL-mode lane (fetch-and-pin + head-build spike)

> Operational companion to [IMPLEMENTATION_PLAN.md](IMPLEMENTATION_PLAN.md).
> Executes the plan's §4 run sequence as concrete commands. Everything runs
> on the deployment host unless a step says *workstation*. The host address,
> port-forwards, and credentials live in the working session — not here
> (public-content policy). **The environment is TEMPORARY** —
> deployed, verified, manually accepted, then torn down (scoped
> `kind delete cluster -n <name>`); the documentation is the record.
> (Supersedes this runbook's original keep-environment policy, changed by
> the owner on 2026-12-16: "we won't be keeping the env when we close the
> issue, only the documentation as record.")
>
> Owner decision record: issues/310#issuecomment-7711599415 (head-build
> spike; formal release pending the pre-RC issues).

## 0. Constants (export once per shell)

> The constants below describe the **superseded 2026-12-14 run** (upstream
> run 49369782014). **THE** #310 deployment was executed at the revisions
> and deviations recorded in `DEPLOYED_EVIDENCE.md` §2–§3 (fresh upstream
> run 49707392075, locally built operator and console,
> `setup-demo-infra -autonomous=true`). Step bodies are kept unchanged as
> the historical companion to the superseded run. The environment is
> **temporary** (owner policy, 2026-12-16 — see the preamble above).

```bash
# All shells on the deployment host:
export KUBERNAUT_SHA=0086417375052d098cbadc967bf7924bb30adaeb   # upstream kubernaut main HEAD (run 49369782014)
export UPSTREAM_RUN_ID=49369782014
export CONSOLE_SHA=ccde7eacadfb1fb187d49aacf2e26afd1a004c80     # kubernaut-console main HEAD (PR #308 wiring)
export SCENARIOS_SHA=""   # fill the 40-char requal pin (record into the §1 manifest); the superseded 2026-12-14 run recorded HEAD at clone time - §2 aborts while this is empty
export IMAGE_TAG="main-${KUBERNAUT_SHA}"
export RUN_ROOT="$HOME/keep-310"                                 # TEMPORARY — torn down after acceptance (see preamble)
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
40-char SHAs (`KUBERNAUT_SHA`, `CONSOLE_SHA`, `SCENARIOS_SHA` (§0)).

## 2. Checkouts on the deployment host

```bash
cd "${RUN_ROOT}"
# The three SHA pins come from §0; abort before building if any is unset.
for v in KUBERNAUT_SHA CONSOLE_SHA SCENARIOS_SHA; do
  [ -n "${!v:-}" ] || { echo "ERROR: $v is unset - re-run §0"; exit 1; }
done
# NOTE: this block ABORTS THE SHELL on failure (exit 1) - intended: a
# failed fetch or checkout must never fall through to the old working
# tree, and re-running §0 restores the exported pins.
# Fresh host: the clones below create the checkouts. Reused checkout
# (a requalification shape): the guards skip the clone - a plain
# clone fails on the existing directory.
if [ ! -d kubernaut/.git ]; then git clone https://github.com/jordigilh/kubernaut.git; fi
if [ ! -d kubernaut-demo-scenarios/.git ]; then git clone https://github.com/jordigilh/kubernaut-demo-scenarios.git; fi
if [ ! -d kubernaut-console/.git ]; then git clone https://github.com/jordigilh/kubernaut-console.git; fi
# A dirty reused tree would build local modifications at the pinned SHA -
# abort per repo before fetching.
for repo in kubernaut kubernaut-demo-scenarios kubernaut-console; do
  [ -z "$(git -C "$repo" status --porcelain)" ] || { echo "ERROR: $repo has uncommitted changes"; exit 1; }
done
# Fetch the pinned revisions (a reused clone may not contain the new SHAs),
# check them out, VERIFY HEAD, and abort BEFORE building (see the note
# above).
git -C kubernaut fetch origin "${KUBERNAUT_SHA}" \
  || { echo "ERROR: fetch of KUBERNAUT_SHA failed"; exit 1; }
git -C kubernaut checkout --detach "${KUBERNAUT_SHA}" \
  || { echo "ERROR: kubernaut checkout failed"; exit 1; }
[ "$(git -C kubernaut rev-parse HEAD)" = "${KUBERNAUT_SHA}" ] \
  || { echo "ERROR: kubernaut HEAD != pinned SHA"; exit 1; }
git -C kubernaut-demo-scenarios fetch origin \
  || { echo "ERROR: scenarios fetch failed"; exit 1; }
git -C kubernaut-demo-scenarios checkout --detach "${SCENARIOS_SHA}" \
  || { echo "ERROR: scenarios checkout failed"; exit 1; }
[ "$(git -C kubernaut-demo-scenarios rev-parse HEAD)" = "${SCENARIOS_SHA}" ] \
  || { echo "ERROR: scenarios HEAD != recorded manifest SHA"; exit 1; }
git -C kubernaut-console fetch origin "${CONSOLE_SHA}" \
  || { echo "ERROR: fetch of CONSOLE_SHA failed"; exit 1; }
git -C kubernaut-console checkout --detach "${CONSOLE_SHA}" \
  || { echo "ERROR: kubernaut-console checkout failed"; exit 1; }
[ "$(git -C kubernaut-console rev-parse HEAD)" = "${CONSOLE_SHA}" ] \
  || { echo "ERROR: kubernaut-console HEAD != pinned SHA"; exit 1; }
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
NOT run the full live suite via `playwright.live-kind.config.ts` against a
live deployment; this pass is a focused assertion script only)
asserts, for a server-verified case relationship from the fixtures state
file:

> **#389 requalification (2026-12-19):** the journeys below target a console
> image built at `CONSOLE_SHA >= a386985` (the #373 chat-surface cutover:
> `/chat` hard-404s, the investigation panel + single popover are the chat
> surface). They are NOT executable against the superseded kept environment
> (2026-12-14 run, `ccde7eac`, PR #308 wiring — pre-cutover): §0's temporary-environment
> policy forbids using a live lane as a test bed, and the pre-cutover §6
> journeys remain the executable record of that environment (preserved in
> git history). Re-run the §4
> head-build step at the new SHA on the NEXT deployment before this pass.
> The journeys require the #389/#392 strand-1 surface - the per-case Chat
> action, the terminal-history view, and the "Remediation phase:" line the
> terminal-history journey uses as its case-read settle marker - i.e. a
> CONSOLE_SHA at or beyond the #392 squash merge on main (27acc3f), not
> merely the a386985 cutover.
> For a requalification pass, RE-EXPORT the §0 pins before §2/§4:
> `CONSOLE_SHA` at the qualifying SHA (≥ 27acc3f) and `SCENARIOS_SHA`
> (pinned in §0 below) - the §0 values on record remain the superseded
> 2026-12-14 run's and are not what this pass builds.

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
4. **No unintended cancels**: one `pagehide` → one keepalive cancellation
   POST per armed RR (abandonment fence), zero cancels on SPA
   navigation, asserted per armed RR identity.
5. **Reload pre-check**: AFTER journey 4's deliberate pagehide (which
   may have canceled case A's armed RR), a full reload of the primary
   case's workspace re-presents per rule 3 - the restored saved
   conversation, via the live seat if the session survived or via the
   read-only history view if the case is now terminal - and the step
   asserts the restored surface carries case A's saved prompt (the
   owner's manual pass is the claimable evidence for the live-seat
   shape).
6. **Terminal history** (REQUIRED - a lane with no terminal-phase case
   cannot produce this evidence; drive one case to terminal - a prior
   pass's deliberate investigation completing - before the pass): a
   terminal-state case (server phase Completed/Failed/TimedOut/Skipped/
   Cancelled) with no live session at its route shows the read-only chat
   history view (`[data-terminal-history]`, its DISABLED read-only
   composer); a live session at the route keeps the
   ENABLED panel composer (rule 11) and the step records that shape.

Screenshots are optional operator captures → `${RUN_ROOT}/diagnostics/`; the journey's own record is the test's pass/fail plus its `test.info()` annotations.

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
const INVESTIGATE_B = process.env.FLIP_CHECK_MSG_B!;
type CaseSummary = { id: string; target?: string; alert?: { signal_name?: string }; phase?: string };
const TERMINAL_PHASES: readonly string[] = ["Completed", "Failed", "TimedOut", "Skipped", "Cancelled"];
// Follow the server's forward cursor to exhaustion (paging.next_cursor):
// the seeded lane provisions all 16 fixtures from fixtures.list and prior
// passes add RRs - the default page size (50) is never assumed.
async function fetchAllCases(page: Page): Promise<CaseSummary[]> {
  const all: CaseSummary[] = [];
  const seenCursors = new Set<string>();
  let cursor: string | undefined;
  do {
    const resp = await page.request.get(cursor === undefined
      ? "/api/v1/console/remediation-cases"
      : `/api/v1/console/remediation-cases?cursor=${encodeURIComponent(cursor)}`);
    expect(resp.ok()).toBeTruthy();
    const body = (await resp.json()) as { cases: CaseSummary[]; paging: { next_cursor?: string } };
    all.push(...body.cases);
    cursor = body.paging.next_cursor ?? undefined;
    if (cursor !== undefined) {
      // No-progress guard: the server contract says a continuation always
      // advances at least one row - a repeated cursor would otherwise
      // loop to the test timeout. (JSON null normalizes to undefined.)
      expect(seenCursors.has(cursor), `case-list cursor made no progress: ${cursor}`).toBe(false);
      seenCursors.add(cursor);
    }
  } while (cursor !== undefined);
  return all;
}


test("deployed flip focused check (#389 panel/popover requalification)", async ({ page }) => {
  test.setTimeout(1_800_000); // 30 min: the explicit 180s waits sum to ~21 min worst case, plus login and pagination
  // The two deliberate messages must be distinct: the walk's
  // not.toContainText isolation assertions break on identical prompts
  // (substring overlap is a documented residual).
  expect(INVESTIGATE_A).not.toBe(INVESTIGATE_B);
  // NOTE: the deliberate sends below start NEW investigations - run this
  // against a lane deployment whose fixtures have fired and whose case
  // list shows the two fixture cases this check drives (§5 seeding, then
  // wait for alert ingestion; the lane provisions all 16 fixtures from
  // fixtures.list - this check deliberately drives two of them); never
  // against a live lane before the owner's acceptance pass is done, where it
  // would create new cases and violate §0's temporary-environment policy.

  // 1. Sign in through the real Keycloak → oauth2-proxy session
  //    (same selectors as the live suite's loginAtIdp).
  await page.goto("/");
  await page.locator("#username").fill(process.env.LIVE_E2E_KEYCLOAK_USERNAME!);
  await page.locator("#password").fill(process.env.LIVE_E2E_KEYCLOAK_PASSWORD!);
  await page.locator("#kc-login").click();
  // Invoke counter: installed right after login, BEFORE any open, so the
  // pre-walk baseline below sees exactly the deliberate sends and
  // nothing navigational (G5: opens/navigations perform zero
  // /a2a/invoke; the seeded draft is not a send).
  let invokeCount = 0;
  page.on("request", (req) => {
    if (req.url().endsWith("/a2a/invoke")) invokeCount++;
  });

  // 2. Resolve the seeded cases' rrIds at run time — the fixtures state
  //    file records fixture identities, not rrIds. Read the SAME-ORIGIN
  //    path the app itself uses (baseURL + /api/v1/console/*, proxied by
  //    the console's nginx to the API frontend): the oauth2-proxy session
  //    cookie is scoped to the console origin, so a direct API-frontend
  //    request carries no identity. Match each case by its fixture
  //    identity (target / alert.signal_name) - never by list order. The
  //    read follows the server's forward cursor to exhaustion
  //    (paging.next_cursor) - the seeded lane provisions all 16 fixtures
  //    from fixtures.list and prior passes add RRs, so the default page
  //    size (50) is never assumed.
  const allCases = await fetchAllCases(page);
  expect(allCases.length).toBeGreaterThanOrEqual(2);
  const matchCase = (needle: string): CaseSummary => {
    const hit = allCases.find(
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
  const rowA = page.locator(`tr:has-text("${rrId}")`);
  await expect(rowA).toHaveCount(1); // a substring-sibling id would multi-match: fail loudly BEFORE the click
  await rowA.locator("button.kn-inv-chat-action").click();
  const seatComposer = page.locator(
    ".kn-chat-panel-seat textarea[aria-label='Type your message']",
  );
  await expect(seatComposer).toBeVisible({ timeout: 180_000 }); // mock-llm open latency, like B's below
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
  // Cancel listener (F5): installed BEFORE B's open so the zero-cancel
  // assertion below covers the A→B navigation too; captures the rrId per
  // POST (the console REST cancel route - NOT an /a2a/ route).
  const cancelUrls: string[] = [];
  page.on("request", (req) => {
    const m = req.url().match(/\/api\/v1\/console\/investigations\/([^/]+)\/cancel/);
    if (m && req.method() === "POST") cancelUrls.push(decodeURIComponent(m[1]));
  });
  await spaGoto(page, "/investigations");
  const rowB = page.locator(`tr:has-text("${otherRrId}")`);
  await expect(rowB).toHaveCount(1); // a substring-sibling id would multi-match: fail loudly BEFORE the click
  await rowB.locator("button.kn-inv-chat-action").click();
  const bComposer = page.locator(
    ".kn-chat-panel-seat textarea[aria-label='Type your message']",
  );
  await expect(bComposer).toBeVisible({ timeout: 180_000 });
  await bComposer.fill(INVESTIGATE_B);
  const invokeB = page.waitForResponse((r) => r.url().endsWith("/a2a/invoke") && r.request().method() === "POST");
  await page.locator("button[aria-label='Send message']").click();
  await invokeB; // B's deliberate send SETTLES before the zero-invoke walk
  const beforeWalk = invokeCount;
  // Exactly the two deliberate sends (A's and B's) - the listener was
  // installed before A's open, and opens/navigations/seedDraft perform
  // no /a2a/invoke. An app-level retry lands here as 3+ and fails
  // loudly - intended (the baseline must not absorb stray sends).
  expect(beforeWalk).toBe(2);
  const seat = page.locator(".kn-chat-panel-seat");
  await spaGoto(page, `/investigations/workspace/${rrId}`);        // A's workspace
  await expect(seat).toContainText(INVESTIGATE_A, { timeout: 180_000 });
  await expect(seat).not.toContainText(INVESTIGATE_B);
  await spaGoto(page, "/investigations");                          // the list
  await spaGoto(page, `/investigations/workspace/${otherRrId}`);   // B's workspace
  await expect(seat).toContainText(INVESTIGATE_B, { timeout: 180_000 });
  await expect(seat).not.toContainText(INVESTIGATE_A);
  expect(invokeCount).toBe(beforeWalk);

  // 5. No unintended cancels (per ARMED RR). SPA navigation performs zero
  //    cancels - asserted across the WHOLE walk including the A→B
  //    navigation (the listener above was installed before B's open; the
  //    walk keeps both panes mounted, so a pane-close abandonment would
  //    also land here and fail - none is expected). One pagehide → one
  //    keepalive cancellation POST per ARMED RR: armed-ness is established
  //    from a FRESH case-list read immediately before pagehide (the server
  //    phase proxies the client's abandonmentArmed gate, which follows the
  //    RR status stream); a phase flipping inside the window is re-checked
  //    after pagehide.
  const phaseOf = (id: string, pages: CaseSummary[]): string | undefined =>
    pages.find((c) => c.id === id)?.phase;
  const preHide = await fetchAllCases(page);
  expect(cancelUrls).toEqual([]);
  const armed = [rrId, otherRrId].filter((id) => !TERMINAL_PHASES.includes(phaseOf(id, preHide) ?? ""));
  await page.evaluate(() => { window.dispatchEvent(new Event("pagehide")); });
  await page.waitForTimeout(2_000);
  const cancelsPer = (id: string): number => cancelUrls.filter((u) => u === id).length;
  const postHide = await fetchAllCases(page);
  for (const id of armed) {
    const flippedInWindow = TERMINAL_PHASES.includes(phaseOf(id, postHide) ?? "") && cancelsPer(id) === 0;
    if (flippedInWindow) {
      test.info().annotations.push({ type: "note", description: `RR ${id} flipped terminal inside the pagehide window after the fresh pre-pagehide read; its zero-cancel shape recorded as the #340 client-side no-op` });
      continue;
    }
    expect(cancelsPer(id), `one cancellation POST expected for armed RR ${id}`).toBe(1);
  }
  for (const id of [rrId, otherRrId]) {
    if (!armed.includes(id)) {
      expect(cancelsPer(id), `no cancellation POST expected for terminal RR ${id}`).toBe(0);
    }
  }
  if (armed.length === 0) {
    test.info().annotations.push({ type: "note", description: "both deliberate investigations already terminal at pagehide - zero cancels is the #340 client-side no-op shape" });
  }

  // 6. Reload pre-check: AFTER step 5's deliberate pagehide (which may
  //    have canceled A's armed RR), a full reload of the primary case's
  //    workspace re-presents per rule 3 - the restored saved conversation,
  //    via the live seat if the session survived or via the read-only
  //    history view if the case is now terminal.
  await spaGoto(page, `/investigations/workspace/${rrId}`);
  await page.reload();
  await expect(
    page.locator(".kn-chat-panel-seat textarea[aria-label='Type your message'], [data-terminal-history]"),
  ).toBeVisible({ timeout: 180_000 });
  // ...plus the CONTENT check: the restored surface must carry case A's
  // saved prompt - A's conversation was saved in THIS browser session (the
  // deliberate send above), so the restored transcript contains it; an
  // empty composer or an empty history container cannot satisfy this.
  await expect(
    page.locator(".kn-chat-panel-seat, [data-terminal-history]"),
  ).toContainText(INVESTIGATE_A, { timeout: 180_000 });

  // 7. Terminal history (REQUIRED on this lane - §6's evidence): a case
  //    the server reports terminal with NO LIVE SESSION at its route shows
  //    the read-only history view. The seeded fixtures alone may never
  //    reach terminal (mock-llm scenario selectors key on conversation
  //    keywords, fixtures.list:11-17), so completing a prior pass's
  //    deliberate investigation is the pre-step that produces the case.
  const journeyCases = await fetchAllCases(page); // fresh: a case reaching terminal during this pass must be visible
  const terminalCase = journeyCases.find((c) =>
    TERMINAL_PHASES.includes(c.phase ?? "")
    && c.id !== rrId && c.id !== otherRrId,
  );
  expect(terminalCase, "no terminal-phase case in the case list - §6's terminal-history journey requires one; drive a case to terminal on this lane (e.g. let a prior pass's deliberate investigation complete) before requalifying").toBeDefined();
  if (terminalCase) {
    await spaGoto(page, `/investigations/workspace/${terminalCase.id}`);
    // Settle the case read BEFORE classifying the surface: the workspace
    // renders "Remediation phase:" unconditionally, showing "Not yet
    // recorded" until the case read settles (#392's RR-phase authority) -
    // wait for a REAL phase value, else an empty seat below is
    // misclassified as a live session.
    const phaseLine = page.locator('div[data-workspace-verified="true"] > p', { hasText: "Remediation phase:" });
    await expect(phaseLine).toBeVisible({ timeout: 180_000 });
    await expect(phaseLine).not.toContainText("Not yet recorded", { timeout: 180_000 });
    const history = page.locator("[data-terminal-history] textarea");
    const seatComposer2 = page.locator(".kn-chat-panel-seat textarea[aria-label='Type your message']");
    const which = await Promise.race([
      history.waitFor({ state: "visible", timeout: 180_000 }).then(() => "history"),
      seatComposer2.waitFor({ state: "visible", timeout: 180_000 }).then(() => "seat"),
    ]).catch(() => "neither");
    if (which === "history") {
      await expect(history).toBeVisible();
      await expect(history).toBeDisabled();
    } else if (which === "seat") {
      // A live session presents (rule 11) - the ENABLED panel composer.
      await expect(seatComposer2).toBeEnabled();
      test.info().annotations.push({ type: "note", description: `terminal case ${terminalCase.id}: kept its live session (rule 11)` });
    } else {
      // Neither surface rendered after the case read settled: selector
      // drift (check [data-terminal-history] textarea / .kn-chat-panel-seat
      // textarea against the deployed image) or an unverified workspace
      // relationship (the withheld branch renders neither composer). Both
      // need operator investigation - a green pass must not omit the
      // REQUIRED journey's evidence.
      throw new Error(`terminal case ${terminalCase.id}: neither the history view nor a seat composer rendered after the case read settled - check selector drift or the case's workspace-relationship verification`);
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

## 7. Closeout and sanitization (environment is TEMPORARY — see §0)

```bash
cd "${RUN_ROOT}/kubernaut-console"   # the scanner runs from the console checkout
rm -f "${RUN_ROOT}/llm-credentials"     # never kept, never committed; consumed only at provisioning (§5), so deleting before §8 is safe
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
A clean scan is a prerequisite for the §9 teardown — §9 re-runs this
scanner and deletes only if it passes. Any scanner failure or missing
input must be fixed (or the flagged artifact removed) and the scan
re-run before teardown; live diagnostics cannot be recollected once the
cluster is gone.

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

## 9. Teardown (only on the owner's confirmation)

Two prerequisites, both required: (i) the owner has confirmed the manual
acceptance pass (§8) is done, and (ii) §7's evidence collection and scan
verification are clean. The evidence record (`DEPLOYED_EVIDENCE.md`) is the
durable record — no kept environment, no drift caveat; leave only
documentation-worthy outputs under `RUN_ROOT`.

```bash
cd "${RUN_ROOT}/kubernaut-console"   # the scanner runs from the console checkout
python3 e2e/live/scripts/scan-live-artifacts.py "${RUN_ROOT}/diagnostics" "${RUN_ROOT}/artifacts" \
  && [ -n "$(ls -A "${RUN_ROOT}/diagnostics" 2>/dev/null)" ] \
  && KIND_EXPERIMENTAL_PROVIDER=podman kind delete cluster -n "${CLUSTER}"   # scoped; NEVER --all
```

Deletion runs only if the scan passes AND the diagnostics directory is
non-empty — the evidence-presence gate mirrors §7's requirement that
evidence be collected before teardown. If the scan fails, fix or remove the
flagged artifact and rescan before deleting. If the `cd` fails, re-run §2's
checkout steps first.
