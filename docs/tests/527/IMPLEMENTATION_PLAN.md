# #527: cut e2e-live build retry burn — pre-pull the pinned Kubernaut base images once per run

Slice: stop the 13-job "Build Kubernaut image" matrix from each re-pulling the
pinned base images from Red Hat registries inside its (expensive) 3× build
retry loop. The retry loop itself is kept exactly as is — it remains the soak
for the Go-module-proxy class (issue #527 recommendation 1).

Out of scope (owner-gated): recommendation 3, vendoring / hermetic builds.

## 1. Preflight receipts (origin/main @ 63f94958)

- `.github/workflows/e2e-live.yml` `build-kubernaut-images` (lines 512–615):
  13-service matrix, fresh `ubuntu-latest` runners, default docker driver,
  `--pull=false`, no layer/registry cache, no buildx `cache-from`; 3× retry
  with fixed 20s delay (lines 576–589) covers every non-zero exit.
- Base references actually pulled per matrix job (kubernaut main HEAD, pinned
  by digest, dependabot re-resolves weekly):
  - 11 service Dockerfiles — `ARG BUILDER_IMAGE=registry.access.redhat.com/ubi10/go-toolset:1.26@sha256:ad1d5e19…`,
    `ARG BASE_IMAGE=registry.access.redhat.com/ubi10/ubi-minimal:latest@sha256:b217fa65…`.
  - `apifrontend.Dockerfile` + `db-migrate.Dockerfile` — literal
    `ubi10/go-toolset:10.3@sha256:11d57ab8…` and
    `ubi10/ubi-minimal:latest@sha256:370f1ad9…`.
  - 4 distinct references total; every matrix job builds the default
    (`development`) target, so it pulls its builder AND runtime base.
- Evidence class (kubernaut#2828 verdict): 6 of 7 observed failures are
  base-image pulls (5× truncated `registry.access.redhat.com` blobs in one
  7-second window, 1× registry 401); 1 is proxy.golang.org. None implicate
  kubernaut code.

## 2. Option selection (receipted per the staged decline-first order)

**Chosen — recommendation 2, pre-pull arm:** a `prefetch-kubernaut-base-images`
job runs once per run, resolves the base references from the checked-out
pinned kubernaut SHA, pulls each with its own 3×/20s retry, and ships them as
a run artifact; each matrix job `docker load`s them before building. Because
the builds already pass `--pull=false`, the heavy base-layer downloads leave
the build retry loop's blast radius — what remains for it to absorb is the
small manifest/token request BuildKit still makes (probed; see §3) plus the
builder-stage module/dnf fetches.

- **Why derive refs from the pinned SHA instead of hardcoding digests:**
  dependabot re-pins these digests weekly; a hardcoded list would silently
  desync (protection lost, not the build broken). Derivation keeps one source
  of truth (the same Dockerfiles the matrix builds).
- **Why not per-job pre-pull:** each of 13 jobs would still hit the Red Hat
  CDN — the correlated-CDN incident class (5 jobs failing in one window)
  fans out 26 pulls per run instead of 4.
- **Why not buildx + GHA cache-from (recommendation 2's other arm):** it does
  not help the observed within-run failure mode — matrix jobs run in parallel
  and race the first cache export; cross-run caching adds the 10 GB GHA cache
  pressure of 13 services' go-mod layers and changes build semantics
  (docker → buildx) for no within-run benefit on this evidence. Declined for
  this slice; revisit only if prefetch proves insufficient.
- **Failure-semantics trade-off (accepted):** the matrix gains
  `needs: prefetch-kubernaut-base-images`, so a prefetch failure fails the run
  early instead of letting 13 jobs burn independently. The prefetch has the
  same per-ref 3×/20s soak, and the observed failure class is correlated, not
  independent — under it the 13 "independent" jobs fail together anyway
  (receipt: the 7-second window in the #527 evidence). Fail-fast here is
  cheaper, not less resilient.
- **Artifact-transfer cost (accepted):** ~2 GB compressed (`docker save |
  gzip -1`) uploaded once, downloaded by 13 jobs (~10–30 s each on
  GH-hosted runners). This replaces 26 registry pulls from a CDN that
  demonstrably truncates under load.

## 3. Scope boundary

- Touched: `build-kubernaut-images` (new prefetch dependency + load step) and
  one new job. Nothing else in the workflow changes.
- Untouched on purpose (receipt: the #527 evidence names only the
  Kubernaut-service matrix): `build-console-image`, `build-operator-artifacts`,
  `build-support-images` (must-gather/mock-llm), `resolve-auxiliary-images`.
- Known residual, inherent to kubernaut's Dockerfiles (not ours to change):
  all 13 builder stages run `dnf update -y`, which still hits the Red Hat CDN
  inside builds; the 3× build retry remains its soak, unchanged.
- Known residual (dind offline probes P1/P2, clean-room dockerd 27): BuildKit
  with `--pull=false` still HEADs the registry manifest for a digest-pinned
  FROM even when every layer is preloaded locally — a blocked-registry build
  fails at the metadata HEAD. Preloading therefore removes the heavy
  blob-download exposure (5/7 evidenced failures) but NOT the small
  manifest/token request (the 401 class, 1/7), which the untouched 3× retry
  now soaks cheaply. Layers themselves demonstrably come from the local
  content store (preloaded 369 MB go-toolset built in ~0.1 s).

## 4. Design

1. New job `prefetch-kubernaut-base-images` (`needs: resolve-pins`,
   `timeout-minutes: 20`):
   - Checkout kubernaut at `needs.resolve-pins.outputs.kubernaut_sha`
     (same pinned action SHA as the matrix checkouts).
   - Extract the unique base references from the 13 matrix Dockerfiles:
     `ARG BUILDER_IMAGE=…` / `ARG BASE_IMAGE=…` defaults plus literal
     `FROM` lines, skipping `FROM scratch` and stage-alias FROMs
     (`FROM … AS name` with a non-image first token). Fail loudly if the
     extraction yields zero refs.
   - For each ref: `docker pull` with the same 3×/20s retry shape as the
     build loop (the "correct soak" moves to the cheap operation), then
     `docker save | gzip -1` to `artifact/`.   - Write `base-images.json` manifest
     `{kind:"kubernaut-base-images", images:[{reference, imageID, archive}]}`
     into the artifact and upload as `kubernaut-base-images-<run_id>` (2-day
     retention). The name deliberately avoids the `live-e2e-*` prefix:
     `publish-provenance` and `live-kind-e2e` download that pattern
     wholesale, and build inputs are not deployed artifacts.
   - Fail-closed extraction guards: the 13-Dockerfile list is parity-checked
     against `kubernaut/docker/*.Dockerfile` (non-runtime) so matrix drift
     fails loudly; extraction runs through a status-checked temp file; every
     FROM (and `COPY --from=<image>` / `RUN --mount=from=<image>`) resolves
     per-file through ARG defaults and stage aliases — `scratch`, stage
     references, renamed ARGs, and case-insensitive instruction spellings
     pass; host-less, unresolvable, or non-digest-pinned shapes (including
     composite `${VAR}` references, validated on the composed string) abort
     the job.
2. `build-kubernaut-images`:
   - Add the prefetch job to `needs:`.
   - New step after the kubernaut checkout: download the
     `kubernaut-base-images-*` artifact, `docker load` each tar, and
     `docker image inspect` each manifest **image ID** as a presence guard
   (probed on dockerd 27 in dind: `docker load` restores content but not
   the digest reference, so the digest ref is not inspectable post-load —
   the image ID is the guardable handle; a missing base would otherwise
   surface only as an opaque build failure). The entries are materialized
   before the loop so a jq failure fails the step instead of silently
   skipping the load.
   - The build step and its 3× retry are untouched.
3. `publish-provenance` untouched: the base-image artifact is a build input,
   not a deployed artifact, so it is not added to the provenance manifest
   (that manifest enumerates images the live lane deploys; bases never load
   into the Kind cluster).

## 4a. Owner-added scope: credential-scan false positive (run 53012062804)

The "Scan diagnostics and browser artifacts for credentials" step fails on
the lane's own throwaway credentials appearing in Playwright
error-context.md page snapshots (`Password: password` — the disposable demo
realm fixture), which withholds ALL diagnostics artifacts (the
kubernaut#2969 round-2 RCA blind spot, recurring in run 53012062804 on both
legs).

- `e2e/live/scripts/scan-live-artifacts.py` gains `E2E_DUMMY_CREDENTIALS`
  (the realm fixture's persona password, the direct-grant client secret
  default, the mock-llm dummy key — all documented dummies in the
  `pre-commit:allow-sensitive (dummy dev value)` sense). Exemption is by
  EXACT captured value — full token, through the closing quote for quoted
  values — so `password123`, `password!real`, and quoted
  `"password, <real>"` shapes all still fail. The kubeconfig, JWT, cookie,
  and forbidden-name rules are untouched; the credential-assignment,
  bearer, and authorization-header rules carry the exemption; and
  `--secret-file` values in the dummy set (mock mode) are skipped while
  real secret files still scan.
- The ci.yml scanner self-test step gains the discriminating cells: aria
  dummy passes, exact-value boundary fails (`password123`), dummy
  secret-file skipped, real secret-file catch pinned. RED confirmed
  pre-fix on the aria fixture (scanner exit 1), GREEN post-fix.
- Not chosen: redact-and-keep — redacting inside Playwright artifacts would
  alter evidence the RCA needs (aria snapshots must stay verbatim); exact-
  value recognition keeps the artifact intact and the scan fail-closed for
  everything real.

## 5. Gates

- `actionlint` (with its shellcheck pass) on the changed workflows — clean;
  no Go/TS source delta exists in console code (the workflow files, the
  scanner helper, and this doc are the whole delta), so the eslint/tsc
  baselines hold by absence of a delta.
- Empirical probes (all run at implementation HEAD):
  - Reference extraction: the exact sed/grep pipeline from the prefetch step
    run against kubernaut main HEAD Dockerfiles yields exactly the 4 expected
    digest-pinned refs — no `scratch`, no unresolved `${BUILDER_IMAGE}`,
    db-migrate's `--platform=$BUILDPLATFORM` literal captured.
  - Save/load/build chain, probed on real dockerd 27 (docker-in-dind; the
    lane's runner runtime, not podman): `pull --platform` → `save | gzip -1`
    (369 MB for go-toolset) → `rmi` → `load` → image-ID guard →
    `docker build --pull=false` FROM `tag@digest` — **build exits 0**.
    Finding that shaped the design: `docker load` restores content but does
    NOT re-register the digest reference (inspect-by-digest-ref fails
    post-load); the guard therefore checks the recorded image ID.
    Counter-probe under podman confirmed the failure mode is real
    (digest-ref inspect AND FROM tag@digest both fail post-load), so the
    dockerd-verified image-ID guard is load-bearing.
  - jq manifest assembly/consumption roundtrip validated locally.
- Before/after reasoning receipts (§2) showing the flake exposure is reduced:
  base-image registry blob pulls go from 26 per run (inside expensive build
  attempts) to 4 per run (in a dedicated cheap-retry job); the build retry
  loop's remaining exposure is the manifest/token HEAD class, the
  proxy.golang.org class it was kept for, and the builder-stage dnf fetches.
- No UT cells: no repo helper changes (the lane has no JS/Go surface here);
  a synthetic test for workflow YAML would violate the no-synthetic-coverage
  rule.

## 6. Ratification

Owner ratifies on issue #527; this plan is the sequencing record only.
