# Implementation Plan: #310 — deployed flip + acceptance evidence for the workspace conversation surface

> Ephemeral plan for a DEPLOYED-LANE + HUMAN-ACCEPTANCE task on the owner's
> server `the deployment host` (the owner's deployment host; address held in the working session), local mode only. No production console
> code changes are in scope; the deliverables are the runbook, the evidence
> record, and the readiness-register update. Upstream references verified
> before drafting: kubernaut#2812 (mock-LLM consumable entrypoint) CLOSED,
> kubernaut#2785 (browser-safe abandonment cancellation) MERGED 2026-12-06,
> kubernaut#857 CLOSED, kubernaut-operator#703 (deploymentMode templating)
> MERGED 2026-12-04.

## 0. Bounding (owner directive)

- Preflight is a checklist; no deployment-host infrastructure debugging.
- LOCAL mode only; fleet/thanos/registry machinery untouched.
- Evidence scope is exactly #310's four ACs, mapped 1:1 in §2; nothing else
  re-qualifies.
- No production-code changes; a perceived code change ⇒ stop and ask.
- Owner decisions (ask, one at a time, with a recommendation): the
  head-build-spike decision-record wording confirmation (§1.0/§7),
  real-LLM manual pass, anything preflight surfaces. Time-box spikes at
  ~30 minutes.

## 1. Preflight findings (verified 2026-12-14)

### 1.0 AC-1 release decision record (owner decision — see §7)

Issue #310 AC-1 as written requires "a console **release** containing PR #308
ships." The owner's confirmed direction (2026-12-14): RCs are blocked on
pending issues, so the flip evidence is produced by a **head-build spike** —
the console image is built from main HEAD (`ccde7ea`, containing #308) on
the deployment host, validating the exact path a future RC takes. Per the #294
decision-record pattern
(implementation-readiness.md:320-321), this supersession must be recorded as
a decision on issue #310 before closure — the owner confirms the wording
(§7); the evidence doc and register rev 4 cite that link. Until a release
actually ships, AC-1 is delivered as "flip proven by a head-build spike;
formal release pending the pre-RC issues" — stated, never papered over.

### 1.1 Deployment host — all clear

| Check | Result |
|---|---|
| Kind | v0.32.0 (matches lane pin) |
| kubectl / helm | v1.36.1 / v3.18.6 (match lane pins) |
| Runtime | podman 5.8.8; lane runs kind with `KIND_EXPERIMENTAL_PROVIDER=podman` (e2e-live.yml:999). Rootless podman networking drives the kind port mappings (8843/18443/8443) — verified working via the host's existing kind clusters |
| Host | x86_64, 40 cores, 251 GB RAM (89 GB available), 2.0 TB free on `/` |
| git | 2.56.0, github egress OK |
| gh | 2.87.3 present but **not authenticated** — artifacts are downloaded on the workstation (authenticated) and scp'd to the deployment host |
| Go / node / pnpm | **VERIFIED 2026-12-14**: go1.26.9, node v22.22.2, pnpm 11.7.0. Go runs `hack/setup-demo-infra` (kubernaut go.mod toolchain); node/pnpm are needed for the Playwright verification pass (`pnpm install --frozen-lockfile` + `playwright install chromium`) — the console bundle itself builds inside the Containerfile (corepack/pnpm@11.7.0, Containerfile:11-18) |
| Red Hat registry/repo egress | **To verify before the spike build**: `podman pull` of the Containerfile's digest-pinned base images at `registry.access.redhat.com` (ubi9/nodejs-22-minimal, Containerfile:2; ubi10/nginx-126, Containerfile:23) and the runtime stage's `dnf -y upgrade --refresh` against UBI repos (Containerfile:30). Missing ⇒ report, not debug |
| Root access | Required for the sysctl and /etc/hosts steps below; the owner's account has it |
| Existing clusters | `vpe-konflux-spike` and others present — the lane uses its own uniquely-named cluster and leaves them untouched |

### 1.2 Host prerequisites the runbook must apply (quoted from the lane)

- `sysctl fs.inotify.max_user_instances=512`, `fs.inotify.max_user_watches=1048576` (e2e-live.yml:1057-1061 — 13 services exhaust the default watcher quota).
- `sysctl kernel.keys.maxkeys=100000 maxbytes=10000000 root_maxkeys=2000000 root_maxbytes=100000000` (e2e-live.yml:1114-1126, issue #309 class 2 — restart-heavy fixtures exhaust per-UID keyring quotas).
- `/etc/hosts`: `127.0.0.1 keycloak kubernaut-console.local` (e2e-live.yml:1098 — the console URL is `https://kubernaut-console.local:8843`).

### 1.3 Image sourcing (owner directive: fetch upstream prebuilts; console via head-build spike)

| Component | Source | Status |
|---|---|---|
| Console | **Head-build spike (owner decision, confirmed 2026-12-14): built on the deployment host from main HEAD `ccde7ea`** via the repo's own `packages/standalone/Containerfile` (self-contained: corepack/pnpm build in-container), tagged `localhost/kubernaut-console:${IMAGE_TAG}`. Validates the exact path a future RC takes, ahead of RCs (pending pre-RC issues). Build provenance (checkout SHA, build command, image ID) recorded in the evidence manifest | not yet executed — runbook step |
| 12 kubernaut services + mock-llm, db-migrate, must-gather | Upstream ci-pipeline tar artifacts `image-<name>-amd64` from main-push run **49369782014** (head `0086417375052d098cbadc967bf7924bb30adaeb`, post-#2837): tag inside each tar is `localhost/<service>:main-<sha>`; raw tars, no sha256 sidecars; retention 2 days from upload | all Build jobs incl. `workflowexecution/amd64` verified SUCCESS (the previous main run's workflowexecution build failure is resolved) |
| Operator + charts | `operator-qualification-49369782014` artifact: `kubernaut-operator-amd64.tar` + sha256, `charts.tar.gz` (charts/kubernaut-operator + charts/kubernaut-development-dependencies + v1alpha2 sample), `operator-provenance.json` (resolved operator SHA, digests) | verified SUCCESS |
| oauth2-proxy | Pinned digest already recorded by the lane (`quay.io/oauth2-proxy/oauth2-proxy@sha256:8498b0d0…`) | verified |
| demo-scenarios | `git clone jordigilh/kubernaut-demo-scenarios` at default-branch HEAD on the deployment host; SHA recorded in the provenance manifest (the lane resolves it the same way, e2e-live.yml resolve-pins) | clone at run time |

### 1.4 Artifact verification contract (replaces the lane's verify-live-artifacts.py)

The lane's `verify-live-artifacts.py` hard-rejects this layout (it expects
`kind == "kubernaut-console-live-e2e-artifacts"`, archive sidecars, and a
`fixture-source` archive — verify-live-artifacts.py:200-326), so the runbook
defines its own equivalent, recorded in the evidence manifest:

1. For every downloaded artifact: `sha256sum` captured locally on download,
   re-verified after scp to the deployment host; digests recorded in the provenance
   manifest together with the run URL
   (`https://github.com/jordigilh/kubernaut/actions/runs/49369782014`), the
   upstream job names, and the source SHAs (`operator-provenance.json`
   supplies the operator's resolved SHA; console SHA in full 40-char form;
   kubernaut SHA `0086417375052d098cbadc967bf7924bb30adaeb`; scenarios SHA
   from the clone).
2. `podman load` each tar (preserves the `localhost/<service>:main-<sha>`
   tags — `sha` is the **full 40-char** `0086417375052d098cbadc967bf7924bb30adaeb`,
   the producer's exact tag: ci-pipeline.yml:505). Tar sha256s are verified
   pre/post-scp; image IDs are recorded via `podman inspect` post-load as
   provenance and cross-checked against `operator-provenance.json` where the
   bundle carries digests (upstream service tars ship no image-digest
   sidecars).
3. Console (head-build spike, owner decision): checkout kubernaut-console
   at `ccde7ea` on the deployment host and build **from the repo root** (the context
   root carries `pnpm-lock.yaml`/`package.json`/`packages/ui-core/` the
   Containerfile copies — building from `packages/standalone/` fails at the
   first COPY; Makefile:22's own target is
   `docker build -t <tag> -f packages/standalone/Containerfile .`):
   `podman build -t localhost/kubernaut-console:${IMAGE_TAG}
   -f packages/standalone/Containerfile .` — the Containerfile is
   self-contained (corepack/pnpm@11.7.0 run the pnpm builds in-container,
   Containerfile:11-18); **no host pnpm build precedes it** and no
   `VITE_LIVE_E2E_TOKEN`/`VITE_MOCK_A2A` build-arg is passed, so the
   deployed bundle takes ProxyAuthProvider's real oauth2-proxy path
   (e2e-live.yml:465-487; the Containerfile declares neither as ARG/ENV).
   One shared
   `IMAGE_TAG=main-0086417375052d098cbadc967bf7924bb30adaeb` for everything,
   so kind-preflight's exact-pod assertion
   `localhost/kubernaut-console:${IMAGE_TAG}` holds,
   kind-preflight.sh:219-221), `podman save` to `console-image.tar`, and
   export **both** `KUBERNAUT_CONSOLE_IMAGE=localhost/kubernaut-console:${IMAGE_TAG}`
   and `KUBERNAUT_CONSOLE_IMAGE_TAR=<path>` — upstream kind-loads the console
   only via the tar (demo_helm.go:294-301; e2e-live.yml:1216-1222).
4. Operator: extract `charts.tar.gz`; export
   `KUBERNAUT_OPERATOR_CHART_PATH`/`KUBERNAUT_DEPENDENCY_CHART_PATH` and
   `KUBERNAUT_OPERATOR_IMAGE` (+ tar) — operator_deployment.go:2879-2886
   errors without them.

## 2. Evidence map — #310's ACs, 1:1

| #310 AC (as written) | Mechanism in the deployed stack | Evidence artifact |
|---|---|---|
| **AC-1 flip**: a release containing #308 ships + deployed install with real oauth2-proxy presents the live conversation through the shared chat presenter | Console head-build spike from main HEAD `ccde7ea` (PR #308 host wiring) + operator deploymentMode templating (#703) + real oauth2-proxy/Keycloak session (principal + sid; the kind-lane console builds without `VITE_LIVE_E2E_TOKEN`, so ProxyAuthProvider's real path is what deploys) ⇒ `qualifiedWorkspaceConversationHost` supplies the binding ⇒ ChatPresenter renders in `investigations.workspace`. Release wording resolved by the §1.0 decision record | Programmatic flip check (§4 step 5) + screenshots + provenance manifest |
| **AC-2a same-principal reload** | Reload keeps the oauth2-proxy session cookie; binding re-derived; conversation restored honestly | Owner manual pass (browser), with programmatic pre-check |
| **AC-2b cross-tab sign-out fencing** | Sign-out withdraws the binding in one tab; the other tab's presenter degrades (never another case's transcript) | Owner manual pass |
| **AC-2c session rotation** | oauth2-proxy re-auth changes sid ⇒ host re-keys the binding | Owner manual pass |
| **AC-2d no-replay on navigation/relationship change (G5)** | Presenter swap is render-only; zero sends on navigation; distinct honest line for another case's transcript | Programmatic check + owner pass |
| **AC-3 regression**: mock/local-dev/live-e2e lanes keep the honest not-live note | No qualified identity parts in those modes ⇒ fail closed | Existing UT/IT + the **e2e.yml** PR-CI lanes (standalone / accessibility / console-foundation / console-production — e2e-live.yml never runs on pull_request; its trigger set is schedule/workflow_call/workflow_dispatch only, e2e-live.yml:8-84). The live-e2e lane named here is the `VITE_LIVE_E2E_TOKEN` harness (LiveE2EAuthProvider's fixed identity carries no sid, LiveE2EAuthProvider.ts:40); the deployed kind lane is a *different* lane and, on main HEAD, is the one that flips. Live-lane greenness, if cited, references the nightly main run, not the PR |
| **AC-4 register §#238** | Rev 4 pointing at #310's closure state | implementation-readiness.md §#238 rev 4 |

Mocked/component lanes are already complete and do not count; only the
deployed lane's evidence is claimable, per the issue.

## 3. Deliverables (the PR — docs only)

1. `docs/tests/310/DEPLOYED_RUNBOOK.md` — the fetch-and-pin the deployment host runbook:
   §1.2 host prerequisites, §1.3/§1.4 artifact fetch + verification, the full
   provisioning invocation (`setup-demo-infra -mode=local -cluster-name
   kubernaut-live-310 -kubeconfig <path> -image-repository=localhost
   -image-tag=main-0086417375052d098cbadc967bf7924bb30adaeb -operator-image <ref> -llm-provider=openai_compatible
   -llm-model=mock-model -llm-endpoint=http://mock-llm.kubernaut-system.svc.cluster.local:8080
   -llm-credentials-file=<0600 file with the dummy mock key> -gateway-type=eaigw
   -sp-policy-file/-aa-policy-file from the scenarios clone`), the
   post-provision `stabilizationWindow: 30s` CR patch (e2e-live.yml:1297-1300),
   seed prerequisites + fixtures steps (kind-seed-prerequisites.sh,
   kind-setup-fixtures.sh `--suffix <s> --state-file <path>` with the
   `LIVE_E2E_NS_SUFFIX` state file; the suffix is shared), mock-llm deploy
   mapping (`image-mock-llm-amd64.tar` →
   `deploy-mock-llm.sh --image localhost/mock-llm:${IMAGE_TAG}
   --image-archive <tar> --kubeconfig <hub> --cluster-name kubernaut-live-310
   --ns-suffix <same s>` — the script hard-requires --kubeconfig,
   --cluster-name and --ns-suffix; `--cluster-id` stays empty in local mode;
   lane order: after seeding, before the fixtures consumers,
   e2e-live.yml:1352-1403), oauth2-proxy ingress assumption (the kind node
   pulls the pinned quay.io digest refs over egress — preflight-verified;
   explicit `kind load` fallback documented if the pull is blocked),
   **keep-environment instructions (no teardown)**,
   and the full `LIVE_E2E_*` env block (e2e-live.yml:1140-1167, 997-998) for
   the verification pass.
2. `docs/tests/310/DEPLOYED_EVIDENCE.md` — the evidence record: exact SHAs,
   registry refs + digests + upstream run URL, the flip verification
   transcript, the honest-note regression citation (PR-CI e2e.yml lanes),
   the drift caveat (§4 step 8), the §1.0 decision-record link, and the
   owner-handoff block.
3. `docs/design/console/implementation-readiness.md` §#238 — rev 4: deployed
   flip evidence recorded against the head-build spike (console `ccde7ea`,
   built on the deployment host — build-path validation, not the CI artifact);
   release-tag supersession cited via the issue-#310 decision record (§1.0);
   pointer to #310's closure state.
4. This plan (with review-loop records appended).

The handoff note for the owner's manual pass (console URL, port-forwards to
the kind node's oauth2-proxy ingress, credentials/persona setup, seeded case
identity, provenance SHAs, drift caveat) is posted to issue #310 as the
session deliverable and mirrored in the evidence doc.

## 4. Run sequence (session, not CI)

1. Owner confirms the §1.0 decision-record wording (§7).
2. Download artifacts on the workstation (gh authenticated; run 49369782014),
   verify + scp to the deployment host; clone kubernaut @ `0086417375052d098cbadc967bf7924bb30adaeb` and
   kubernaut-demo-scenarios on the deployment host.
3. Apply §1.2 host prerequisites; verify Go/node/pnpm presence.
4. Execute the runbook: build the console image per §1.4.3 (the run's
   newest, never-executed step), then provision `kubernaut-live-310`
   local-mode Kind
   topology, patch the CR stabilization window, seed prerequisites, deploy
   mock-llm with the fixtures-shared suffix, **then create fixtures**
   (kind-setup-fixtures.sh `--suffix <s> --state-file <path>`;
   at least two cases — one for the live conversation, one for the
   distinct-honest-line check) — lane order: mock-llm after seeding,
   before the fixtures consumers (e2e-live.yml:1352-1403; functionally the
   order is safe either way, deploy-mock-llm.sh:7-9 depends only on catalog
   seeding, but the runbook follows the lane). Mock-LLM provider mode; the
   real-LLM manual pass remains an owner option, never wired into anything
   persistent or committed.
5. Programmatic flip verification: an ad-hoc, **session-local (not
   committed)** Playwright script run from the console checkout on the deployment host
   with the lane's env block — asserts the workspace conversation presents
   for a server-verified relationship (seeded case), zero sends on
   navigation, and the distinct honest line for a different case.
6. Capture the provenance manifest; **delete the LLM credential file**;
   keep the environment (no teardown).
7. Sanitize all evidence: run `e2e/live/scripts/scan-live-artifacts.py` over
   every artifact before anything is posted to issue #310 (bearer
   tokens/cookies/JWTs/kubeconfig fields; e2e-live.yml:1529-1556).
8. Drift caveat recorded in evidence + handoff: the kept environment is a
   snapshot at the recorded revisions, carries the disposable realm's
   demo credentials (`sre-user`/`password`), must not be internet-exposed,
   and is not a test bed for later work.
9. Regression: the PR's CI runs the e2e.yml lanes; the honest-note
   assertions must stay green. Live-lane greenness cites the nightly main
   run, not the PR.

## 5. Review loops (project methodology)

Adversarial/Coderabbit-style full review by a fresh subagent, grounded in
Engram + repo facts, before implementation; loop until no new addressable
findings. A second independent review loop after the deliverables land,
before PR. UT coverage target applies to production code; this task ships
docs and a runbook, so the pyramid invariant is preserved by NOT touching
code and by citing existing green lanes for the regression AC.

### Loop 1 record (2026-12-14)

12 findings (2 blockers, 7 majors, 3 nits), all addressed in this revision:
AC-1 release-decision record (§1.0, §7); artifact verification contract +
demo-scenarios sourcing + charts/env exports (§1.3, §1.4); host sysctls and
/etc/hosts (§1.2); Go/node preflight + full provisioning flags (§1.1, §3.1);
console retag/save + both env vars (§1.4); mock-llm/must-gather mapping +
fixtures steps (§3.1, §4 step 4); PR-CI claim corrected to e2e.yml lanes
(§2, §4 step 9); verification script scoped as session-local with the
LIVE_E2E_* contract (§4 step 5); sanitization scan + credential-file cleanup
+ demo-credential caveat (§4 steps 6-8); AC mapping made 1:1 (§2); confidence
claim lowered to match §1.4's designed-not-yet-executed verification (§6).

### Loop 2 record (2026-12-14)

All nine loop-1 findings verified genuinely fixed (reviewer's per-finding
check). New findings addressed in this pass: New-1 full 40-char SHA for the
shared `IMAGE_TAG` (producer writes `main-${{ github.sha }}`, a truncated tag
would fail every `LoadImageToKind` at provisioning — fatal, now the full
`main-0086417375052d098cbadc967bf7924bb30adaeb` everywhere); New-2 fixtures
step added to the run sequence + complete deploy-mock-llm argument list
(`--kubeconfig`/`--cluster-name`/`--ns-suffix` hard-required, suffix shared
with fixtures); New-3 digest-verification claim reworded to tar sha256 +
`podman inspect` provenance (upstream tars carry no image-digest sidecars);
New-4 cross-reference drift fixed (§1.0 vs §1.1, §3 item 1); New-5 AC-3
disambiguation (the live-e2e honest-note lane is the
`VITE_LIVE_E2E_TOKEN` harness, distinct from the deployed kind lane that
flips on main HEAD); New-6 oauth2-proxy ingress assumption stated with a
`kind load` fallback (verify against operator chart values at run time).
Positive verifications recorded by the reviewer: the flip chain
(ProxyAuthProvider `additionalClaims.{iss,sub,sid}` from same-origin
`/oauth2/userinfo`, no `VITE_LIVE_E2E_TOKEN` in the deployed build,
qualifiedWorkspaceConversationHost, workspacePresentsConversation) holds
against source.

### Loop 2 addendum — head-build spike (owner decision, after loop 2)

The owner reconsidered the console image sourcing (in-session, 2026-12-14):
RCs are blocked on pending pre-RC issues, so the deployed run's console
image is **built from HEAD** (`ccde7ea`) on the deployment host as a spike — validating
the exact path a future RC takes — replacing the fetch of the CI merge
image (same commit). §1.0, §1.1, §1.3, §1.4.3, §2 and §7.1 were updated;
node/pnpm moved from optional to required preflight. The release decision
record (§7.1) closes AC-1 as "flip proven by a head-build spike; formal
release pending."

### Loop 3 record (2026-12-14)

Loop-2 fixes verified landed (full-SHA tag, fixtures + mock-llm args, AC-3
disambiguation, oauth2-proxy assumption, digest wording). Addressed in this
pass: the console build command corrected to run **from the repo root**
(podman defaults the context to the Containerfile's directory, which lacks
the lockfile/ui-core the build copies — fatal at first COPY) and the
redundant host `pnpm build` dropped (the Containerfile is self-contained;
the host step deviated from the "exact RC path" the spike validates); a
Red Hat registry/repo egress preflight row added (digest-pinned ubi9/ubi10
bases + `dnf -y upgrade` against UBI repos); build-time nondeterminism
stated (dnf refresh ⇒ not byte-identical to a CI build of the same commit
— the spike validates the build path, not the CI artifact); mock-llm
order aligned to the lane (after seeding, before fixtures); stale
"merge-commit image" wording replaced with the head-build-spike wording in
§1.0/§3; the §1.1→§1.0 cross-reference regression fixed; the last
short-SHA form replaced. Reviewer's positive verifications: no
`VITE_LIVE_E2E_TOKEN`/`VITE_MOCK_A2A` build-args exist in the Containerfile
(real ProxyAuthProvider path deploys); no BuildKit-only syntax (buildah
compatible); provenance split (local build vs fetched tars) coherent.

### Loop 4 record (2026-12-14)

Verification pass. All loop-3 majors confirmed fixed against source;
verdict **ready for implementation**. Five NITs addressed in the same
sweep: the last stale §0 cross-reference (§1.1 → §1.0/§7, correcting the
Loop-3 record's claim); §1.3 retitled to match the head-build console row;
the console head-build step named explicitly in the §4 run sequence; the
duplicated VITE_LIVE_E2E_TOKEN sentence removed from §1.4.3; and
kind-preflight.sh scheduled as the post-provision topology gate (the
constraint the shared IMAGE_TAG exists to satisfy). No new majors or
blockers. Standing gate: the §7.1 decision record must be posted to
issue #310 before DEPLOYED_EVIDENCE.md cites it.

## 6. Confidence score

**0.78** — high. Grounded: preflight all green with exact lane-pinned
tooling; every needed upstream artifact verified built in run 49369782014
(workflowexecution included); the provisioning entry, its prebuilt-image
inputs, and the console tar/env contract are the lane's own documented
mechanism; the flip mechanism chain (ProxyAuthProvider sid →
qualifiedWorkspaceConversationHost → workspacePresentsConversation) verified
against source. Held below 0.85 because the fetch-and-verify path
(§1.4) is designed but not yet executed (the spike's base-image pulls and
dnf refresh add build-time variance the evidence will state); deploymentMode templating (#703)
has never been exercised in this Kind topology — the flip check must confirm
it before evidence is claimable; and session-rotation/cross-tab fencing are
owner-browser claims by design (the runbook pre-checks, the owner attests).

## 7. Open owner decisions

1. **Decision-record wording on issue #310** (blocking the evidence doc's
   AC-1 citation, not the deployed run itself) — superseded wording per the
   owner's head-build decision (2026-12-14): *"Per in-session direction
   (2026-12-14): RCs are blocked on pending issues, so #310's flip evidence
   is produced by a head-build spike — the console image is built from main
   HEAD (`ccde7ea`, containing PR #308) on the deployment host, validating the exact
   path a future RC takes. Cutting the formal release remains a separate
   owner action once the pre-RC issues land. AC-1 is closed as 'flip proven
   by a head-build spike; formal release pending.'"*
2. **Real-LLM manual pass** (optional, owner's browser, local/manual only):
   offered in the handoff; never wired into anything persistent or committed.
