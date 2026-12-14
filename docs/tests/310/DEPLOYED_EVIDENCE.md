# Deployed Evidence — #310 (helios08, LOCAL mode)

> **STATUS: template — populated by the run recorded below.** This file is
> the claimable deployed-lane evidence for issue #310; mocked/component
> lanes do not count. Until every section below carries the run's recorded
> values, nothing here is claimable.

## 1. Decision record

- Head-build spike decision (AC-1 supersession):
  issues/310#issuecomment-7711599415 — RCs blocked on pending pre-RC issues;
  flip evidence produced by a console built from main HEAD on helios08;
  formal release pending. AC-1 closed as "flip proven by a head-build
  spike; formal release pending."

## 2. Provenance manifest

| Component | Revision | Artifact | Digest / verification |
|---|---|---|---|
| kubernaut | `0086417375052d098cbadc967bf7924bb30adaeb` | upstream CI run [49369782014](https://github.com/jordigilh/kubernaut/actions/runs/49369782014) `image-<service>-amd64` tars (12 services + db-migrate, must-gather) | tar sha256 recorded pre/post-scp; image IDs via `podman inspect` |
| mock-llm | same run | `image-mock-llm-amd64` | tar sha256 + `podman inspect` |
| kubernaut-operator | *(from operator-provenance.json)* | `operator-qualification-49369782014` (image tar + charts.tar.gz) | sha256 sidecar verified; digest from provenance JSON |
| kubernaut-console | `ccde7eacadfb1fb187d49aacf2e26afd1a004c80` | **head-build spike** on helios08 (`packages/standalone/Containerfile`, built from repo root, no `VITE_LIVE_E2E_TOKEN`/`VITE_MOCK_A2A` build-args) | build command + image ID recorded; NOT the CI artifact — `dnf -y upgrade --refresh` makes it non-byte-identical to a CI build of the same commit (build-path validation, not artifact identity) |
| kubernaut-demo-scenarios | *(recorded at run)* | git clone at HEAD | SHA recorded |
| oauth2-proxy | pinned digest `sha256:8498b0d0…` | lane pin | *(record ingress path: node pull vs kind load)* |

Environment: Kind `kubernaut-live-310`, LOCAL mode, `KIND_EXPERIMENTAL_PROVIDER=podman`,
fixture suffix `keep310`. **KEPT** (no teardown) as the owner's
manual-validation snapshot; drift caveat §6.

## 3. Flip verification (programmatic)

*(Populate: the transcript + screenshots of the session-local Playwright
check — conversation presents for the server-verified case; G5 zero-sends
on navigation; distinct honest line for the other case; reload pre-check.
Record the seeded case identity from the fixtures state file.)*

## 4. Owner manual pass (claimable evidence for AC-2)

| Scenario | Result | Date |
|---|---|---|
| Same-principal reload behavior | *(pending)* | |
| Cross-tab sign-out fencing | *(pending)* | |
| Session rotation (sid change re-derives) | *(pending)* | |
| No-replay on navigation/relationship change (G5) | *(pending)* |

## 5. Regression — honest note (AC-3)

Mock/local-dev/live-e2e (`VITE_LIVE_E2E_TOKEN` harness) lanes keep the
honest not-live note: asserted by existing UT/IT and the PR-CI e2e.yml
lanes (standalone / accessibility / console-foundation /
console-production). PR run: *(record run URL + status)*. Live-lane
greenness references the nightly main run, not the PR.

## 6. Drift caveat

The kept helios08 environment is a snapshot at the revisions in §2. It
carries the disposable demo realm's credentials (`sre-user`/`password`),
must not be internet-exposed, and must not be used as a test bed for later
work. The console image is a head-build spike — a formal console release
containing PR #308 has NOT shipped; non-spike deployments keep the honest
not-live note until one does.

## 7. Sanitization

*(pending — populated at run closeout)* All artifacts posted to issue #310
must pass `e2e/live/scripts/scan-live-artifacts.py` (positional PATH args);
the LLM credential file must be deleted at closeout. Decision record
verified posted: issues/310#issuecomment-7711599415.
