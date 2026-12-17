# Deployed Evidence — #310 (deployed LOCAL-mode lane)

> **STATUS: programmatic evidence recorded (2026-12-14).** The owner's
> manual acceptance pass (§4) remains the claimable evidence for AC-2 and
> is pending. Mocked/component lanes do not count; every fact below is from
> the deployed lane (host specifics live in the working session, not here).

## 1. Decision record

- Head-build spike decision (AC-1 supersession):
  issues/310#issuecomment-7711599415 — RCs blocked on pending pre-RC issues;
  flip evidence produced by a console built from main HEAD on the deployment host;
  formal release pending. AC-1 closed as "flip proven by a head-build
  spike; formal release pending."
- Runbook: `DEPLOYED_RUNBOOK.md` (executed 2026-12-14, zero deviations
  beyond the two spec-sequence corrections recorded in §3).

## 2. Provenance manifest

| Component | Revision | Artifact | Digest / verification |
|---|---|---|---|
| kubernaut | `0086417375052d098cbadc967bf7924bb30adaeb` | upstream CI run [49369782014](https://github.com/jordigilh/kubernaut/actions/runs/49369782014) `image-<service>-amd64` tars (12 services + db-migrate, must-gather) | 15/15 tar sha256 verified pre/post-scp (0 mismatches); loaded tags `localhost/<service>:main-0086417375…` |
| mock-llm | same run | `image-mock-llm-amd64` | tar sha256 verified; `podman load` OK |
| kubernaut-operator | `aca5b216743f33bfb79dac29a8ac32a7ee1126f3` | `operator-qualification-49369782014` (image tar + charts.tar.gz) | `kubernaut-operator-amd64.tar.sha256` verified; digest `sha256:669376f01de…` per operator-provenance.json |
| kubernaut-console | `ccde7eacadfb1fb187d49aacf2e26afd1a004c80` | **head-build spike** on the deployment host (`podman build -f packages/standalone/Containerfile .` from repo root; no `VITE_LIVE_E2E_TOKEN`/`VITE_MOCK_A2A` build-args) | image ID `49b7fd4583fb5b9d0eeda6d4c332cacb2ea9633208c25c9f978091d170e3dcda`; build-path validation, NOT the CI artifact (runtime `dnf -y upgrade --refresh`) |
| kubernaut-demo-scenarios | `0f58764893e25269b80a6a69ac0a796c0c1b28c4` | git clone at HEAD | SHA recorded |
| oauth2-proxy | pinned digest `sha256:8498b0d0…` (lane pin) | deployed by the operator stack | preflight 27/27 passed incl. Keycloak realm + console deployment |

### 2.1 Artifact digests (sha256, from the run's `sha256.txt` and the operator bundle)

| Artifact | sha256 |
|---|---|
| aianalysis-amd64.tar | `31e626cbc8a03e5422c73629b860f9a4f6d4cacd3067d585eb4681e483851680` |
| apifrontend-amd64.tar | `f0d326e77792b6770880a136db35d9acc02d30c3339fa67ac1bce3fad65cec5d` |
| authwebhook-amd64.tar | `8ba20334c12f47becac30b468ef6436b53e4d624f7c6d4e002acc9d2819a5fb3` |
| datastorage-amd64.tar | `dcea4d957a4ef2af64b6b25f7dcd115efea8e2e17c6deb8dc0cfbea7bade6a32` |
| effectivenessmonitor-amd64.tar | `7652a2bdb25b57c9e1535e9b4c52a6686aa3dff78708078a49a06890376418ee` |
| fleetmetadatacache-amd64.tar | `10dcf27e9fb44095ef2160ce23004632d580370f4a6f6c0b3b2d5eeec4d3d9ac` |
| gateway-amd64.tar | `3f44bc361efce2c5e75f3f15f5dbb0a3f76f1e1236357ff92bb919cb48569847` |
| kubernautagent-amd64.tar | `2d0fa869804d895c1b2eed92c32a53913c1298ea391306f121adc887f42fb72a` |
| notification-amd64.tar | `e188aeeee6056da74de71f97a6e0e53af4d63143c83f1cbc31e2a57ed1109cbd` |
| remediationorchestrator-amd64.tar | `dd292ca7b4bc64801d2ed76576c5df8ca59b7c1caf2007f1b776de2abdadef4b` |
| signalprocessing-amd64.tar | `d9959c20627448aaf70076d64b1a435c6025cd60da778fb5cec317db0f7573f8` |
| workflowexecution-amd64.tar | `0a80d48e6d0aad161282d8249539f1955f4ef26896d9e220fed6aa1f41c680b4` |
| mock-llm-amd64.tar | `6dd2d736f89c79e3b82bdaf43cf6b23f1ff7ac069617d032a5332e5cdb02fbbd` |
| db-migrate-amd64.tar | `fdeba08e9522ed419ca933efb1f0e09d6010de1e34abf229213cb1b65da57661` |
| must-gather-amd64.tar | `6adbd309e4a49bc28d65aed75b5768a26fb4e332efa194a804a68fa6939aaa8a` |
| charts.tar.gz | `d866615627e1dcb7c9b654bc47fba3259a7f557b5d65b9e3dbce43e8885a9fad` |
| kubernaut-operator-amd64.tar | `669376f01debe544fde7614e6f4eb7538374834aa957c44541d22f7caf1ab030` |

`kubernaut-operator-amd64.tar`'s file sha256 above is from its
`.sha256` sidecar; separately, the operator *image* digest is
`sha256:669376f01debe544fde7614e6f4eb7538374834aa957c44541d22f7caf1ab030`
(the `amd64` entry in `operator-provenance.json`). The two quantities
are recorded independently; they coincide here.

Environment: Kind `kubernaut-live-310`, LOCAL mode, podman provider,
fixture suffix `keep310`, catalog 32 workflows / 35 action types seeded,
4 fixtures created. **KEPT** (no teardown) as the owner's
manual-validation snapshot; drift caveat §6.

## 3. Flip verification (programmatic, 2026-12-14)

Session-local Playwright journey (spec deleted after the run; never
committed) through the real Keycloak → oauth2-proxy session (verified
principal + sid; `sre-user`):

| Assertion | Result | Screenshot |
|---|---|---|
| Flip: `/investigations/workspace/{rrId}` presents the live conversation (`[data-conversation-live="true"]`) for the server-verified case | ✅ (reloads and SPA navigation both) | `02`, `03`, `04`, `10` |
| G5 no-replay: zero `/a2a/invoke` sends across chat↔workspace navigation (page reloads and SPA) | ✅ (0 sends) | `02`–`04`, `10` |
| Same-principal reload re-presents (AC-2a programmatic pre-check) | ✅ | `04` |
| A second case's live conversation presents in ITS workspace | ✅ | `05` |
| Cross-case honest line: case A's workspace (case B live) shows the distinct "bound to a different case" note, never a presenter | ✅ | `11` |

Case identities: case A `rr-010b860a5e71-f975b09897ff` (crashloop fixture
`console-e2e-lifecycle-2-keep310`, worker Deployment), case B
`rr-d39d7acb0f86-e2948a9a4fe7` (oomkill fixture
`console-e2e-contract-2-keep310`, memory-eater Deployment). Evidence for
the reload-journey passes was additionally recorded on the earlier
same-day run (screenshots `01`–`05`; case identities
`rr-010b860a5e71-6b9cf73bea51` / `rr-010b860a5e71-e07c726b5a5f` —
recorded honestly: two runs; the SPA-journey run supersedes).

Method note (spec-sequence corrections, both session-local): the
cross-case distinct line requires the OTHER case's conversation still
mounted — a full page reload on a completed RR mounts a fresh empty
conversation (the generic honest note, also fail-closed). The final
journey uses SPA navigation only and sends the second investigation from
the workspace page's own chat input, keeping the live conversation
mounted. This is the surface behaving as designed (T1/T3 lineage rules),
not a defect.

## 4. Owner manual pass (claimable evidence for AC-2)

| Scenario | Result | Date |
|---|---|---|
| Same-principal reload behavior | *(pending owner pass)* | |
| Cross-tab sign-out fencing | *(pending owner pass)* | |
| Session rotation (sid change re-derives) | *(pending owner pass)* | |
| No-replay on navigation/relationship change (G5) | *(pending owner pass)* | |

## 5. Regression — honest note (AC-3)

Mock/local-dev/live-e2e lanes keep the honest not-live note: fail-closed
by construction and asserted by the existing UT/IT — `App.test.tsx`
asserts provider selection with and without `VITE_LIVE_E2E_TOKEN`,
`auth-providers.test.ts` covers the token set/not-set paths, and the
InvestigationsPage integration tests assert the presenter's honest
surfaces (distinct line, `data-conversation-live`). No CI lane sets
`VITE_LIVE_E2E_TOKEN`: its only setter is the local live-e2e launcher
(`pnpm test:e2e:live`, `playwright.live.config.ts`), not wired to any CI
lane; the nightly live lanes build without it. The PR-CI e2e.yml lanes
(standalone / accessibility / console-foundation / console-production)
run mock-A2A or no-token modes and assert the no-token fail-closed
surfaces (e.g. console-foundation's workspace-route honest-note test);
the `VITE_LIVE_E2E_TOKEN` harness itself is covered only by the UT/IT
above — all green on PR
[#349](https://github.com/jordigilh/kubernaut-console/pull/349)
(build-and-test, e2e, live-lane-scripts, security-scan, Trivy, visual:
pass). Live-lane greenness references the nightly main run, not the PR.

## 6. Drift caveat

The kept environment is a snapshot at the revisions in §2. It
carries the disposable demo realm's credentials (`sre-user`/`password`),
must not be internet-exposed, and must not be used as a test bed for
later work. The console image is a head-build spike — a formal console
release containing PR #308 has NOT shipped; non-spike deployments keep
the honest not-live note until one does.

## 7. Sanitization

All 7 diagnostic screenshots passed
`e2e/live/scripts/scan-live-artifacts.py` (positional PATH args). The LLM
credential file and the Playwright auth state were deleted at closeout.
Decision record verified posted: issues/310#issuecomment-7711599415.
