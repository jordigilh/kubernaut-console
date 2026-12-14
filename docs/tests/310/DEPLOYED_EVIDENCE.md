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

Mock/local-dev/live-e2e (`VITE_LIVE_E2E_TOKEN` harness) lanes keep the
honest not-live note: asserted by existing UT/IT and the PR-CI e2e.yml
lanes (standalone / accessibility / console-foundation /
console-production) — all green on PR
[#349](https://github.com/jordigilh/kubernaut-console/pull/349)
(build-and-test, e2e, live-lane-scripts, security-scan, Trivy, visual:
pass). Live-lane greenness references the nightly main run, not the PR.

## 6. Drift caveat

The kept the deployment host environment is a snapshot at the revisions in §2. It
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
