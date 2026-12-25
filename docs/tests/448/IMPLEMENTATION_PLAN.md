# Implementation Plan: #448 — explicit oauth2-proxy session duration on the kind demo lane

Status: plan of record, revision 2 (pre-implementation; owner scope decision taken
2026-12-25: "fix here + re-triage nightly", §1 row 1; round-1 adversarial review
findings 1-6 folded in).
Session worktree: `kubernaut-console-448`, branch `fix/448-oauth2-proxy-session-ttl`,
base `origin/main` @ `8607615`.
Confidence score: 0.85 (one unprobed Dex-side premise, named probe P-1).

## 0. Preflight conclusions (evidence-grounded, this checkout @ `8607615`)

- **The failing nightly and this manifest are on different lanes (owner-confirmed
  scope split, §1 row 1).** Run 51549313456 is `e2e-live.yml` (workflow name
  "Live E2E (local and fleet Kind)", verified via `gh run view`): Keycloak IDP
  (`LIVE_E2E_KEYCLOAK_URL=…realms/kubernaut-demo`), console at
  `https://kubernaut-console.local:8843`, oauth2-proxy rendered by the
  **kubernaut-operator chart** (image pinned by digest in
  `charts/kubernaut-operator/values.yaml`; e2e-live.yml tracks it in env
  `OAUTH2_PROXY_IMAGE`). `grep oauth2-proxy.yaml|deploy/kind` over
  `.github/workflows/e2e-live.yml` returns **zero references** — the lane never
  applies this repo's manifest. `deploy/kind/oauth2-proxy.yaml` is the local Dex
  demo lane only (Makefile `setup` target, `scripts/setup-demo.sh`,
  `scripts/demo-setup.sh`, `docs/deployment.md`). **Consequence: the change in
  this repo cannot deliver the issue's nightly outcome; the nightly fix needs a
  cross-repo change (operator chart / kubernaut dependency chart) and is posted
  back to #448 for re-triage.**
- **oauth2-proxy v7.9.0 semantics (verified from the tagged source and docs;
  scout receipts, 2026-12-25):**
  - `--cookie-expire` defaults to **168h** — the issue's "add 4h" only *shortens*
    it. The ~68-min nightly 401 is not cookie-lifetime-driven: the session's
    `ExpiresOn` is derived from the **IDP token expiry**, not the cookie.
  - Refresh fires only when `--cookie-refresh > 0` AND session age exceeds it
    (`pkg/middleware/stored_session.go` v7.9.0); with the current `0` (unset)
    default, no refresh ever happens even with a valid refresh token.
  - The `oidc` provider does **NOT** request `offline_access` automatically
    (`providers/oidc.go` v7.9.0); with the current
    `--scope=openid email profile groups`, Dex issues **no refresh token** and
    a configured refresh would silently no-op (upstream issue #3326).
  - `--skip-jwt-bearer-tokens=true`: bearer-carrying requests bypass the cookie
    session loader entirely and never trigger refresh — relevant to the e2e
    harness shape on the nightly lane; on this lane the browser path is
    cookie-based, so the fix targets the session loader.
- **Dex (this lane):** refresh tokens are issued only when the client requests
  `offline_access` (dexidp docs); the upstream connector must support refresh.
  This lane's Dex ConfigMap is runtime state from the upstream kubernaut
  deployment and the console client is patched `public: true`
  (`scripts/demo-setup.sh:41-64`) — **unprobed premises, see P-1.**

## 1. Scope decisions

| # | Decision | Choice | Rationale |
| --- | --- | --- | --- |
| 1 | Scope split (owner, 2026-12-25) | Fix the Dex demo-lane manifest here with the **effective** fix shape; post the lane-mismatch evidence + nightly re-triage findings on #448 | The nightly lane never applies this file (§0); the outcome "nightly survives ~68 min" is deliverable only cross-repo. Owner chose "fix here + re-triage nightly" over implement-as-scoped, findings-only, and chase-the-live-lane |
| 2 | Fix shape on `deploy/kind/oauth2-proxy.yaml` | (a) append `offline_access` to `--scope`; (b) add `--cookie-refresh=30m`; (c) add explicit `--cookie-expire=4h` | (a)+(b) are the only levers that refresh tokens/sessions (§0); 30m refresh window < any plausible IDP token lifetime with margin, keeps a live browser session continuously refreshed; (c) is explicit-sizing documentation of the issue's own headroom rationale (168h default → 4h covers an 85-min suite plus a longer qualification journey). No weakening: `cookie-secure=false`, `cookie-samesite=lax`, and all auth strictness untouched |
| 3 | helios08 manual nightly run | **Probe for the nightly lane, not validation for this change** (owner note, 2026-12-25) | The manual e2e-live run exercises the Keycloak/operator lane; it never applies this manifest. Use it to (i) pin the live lane's actual proxy args + Keycloak token lifetimes from a running cluster (`kubectl get deploy -o yaml`, realm config), converting the cross-repo re-triage from static analysis to an empirical receipt, and (ii) later validate the operator-chart fix. Latest kubernaut/operator images: console tar artifacts exist per-merge (`console-image.tar`, `operator-image.tar` in the provenance manifest, e2e-live.yml lines ~500-805); pull the operator image from the merge commit's workflow artifacts or its registry reference, not ghcr guesses — verify against the manifest's recorded `sourceSHA`/`reference` |
| 4 | Validation for THIS change | Local demo lane (`scripts/demo-setup.sh`) empirical probes P-2/P-3, **time-compressed analogs** of the 68-min boundary | No nightly lane touches this file; evidence must come from the lane that does. The real-duration survival claim transfers to the nightly lane only via the cross-repo fix — the #448 re-triage post must not imply the 68-min survival was demonstrated here |
| 5 | Unit-test cells | **None** — YAML args only; no test surface | The change touches no executable code; UT/coverage gates don't apply. The discriminating evidence is the lane probes (§3), per the pyramid invariant |

## 2. Files (owned)

1. `deploy/kind/oauth2-proxy.yaml` — args block (v7.9.0 oauth2-proxy container):
   `--scope=openid email profile groups offline_access`, `--cookie-refresh=30m`,
   `--cookie-expire=4h`, as one `#448:`-prefixed multi-line comment block above
   the three args (the #381 comment style at :246-250 is this block's only
   precedent — one issue-numbered block per concern, not one line per flag;
   line-level economy). **P-1 condition:** if the P-1 fallback triggers, only
   (c) `--cookie-expire=4h` is committed; (a)+(b) move to the #448 residual.
   The nginx ConfigMap is untouched, so the
   `kubernaut.ai/console-config-revision` annotation and
   `scripts/check-console-api-locations.py` derivation stay valid.
2. `docs/tests/448/IMPLEMENTATION_PLAN.md` — this plan (ratified on the issue).

**Not owned / out of scope:** the e2e-live lane's oauth2-proxy (operator chart,
cross-repo — re-triage on #448); Dex server-side config (upstream runtime state);
no security-flag changes on this manifest.

## 3. Probes (empirical; RED→GREEN analog for a config change)

- **P-1 (pre-implementation, gates the fix shape):** on the local demo lane,
  confirm Dex actually issues a refresh token to this `public: true` client when
  `offline_access` is requested. Mechanism: enable oauth2-proxy debug logging
  (or inspect the token exchange) after applying the scope change; a missing
  refresh token = the refresh path silently no-ops (upstream #3326 shape).
  **Fallback if Dex refuses offline_access for public clients or the upstream
  connector lacks refresh support:** the lane fix reduces to (c) the explicit
  cookie-expire alone, and the refresh-path premise is posted to #448 as a named
  residual for the cross-repo triage — do NOT force it with server-side hacks.
- **P-2 (RED analog):** pre-change, on the demo lane with a live browser
  session, outlive the IDP token lifetime and observe the 401/cookie-clear at
  `ExpiresOn` (mirrors the nightly's cascade, on the lane this file owns). If
  the lane's Dex tokens outlive the demo budget, downscale the probe by patching
  the Dex ConfigMap expiry only in the probe run (probe-only; not committed).
- **P-3 (GREEN):** post-change, same setup survives the same boundary with the
  refresh **actually observed**: oauth2-proxy debug logs show the token refresh
  at the 30m window **AND** userinfo keeps returning 200 past the pre-change
  expiry point **AND** the session cookie is the same one (creation vs.
  last-seen recorded in the probe). Userinfo-200 alone is explicitly
  **insufficient** — a silent Dex re-auth (fresh cookie issued at
  `/oauth2/start`) also yields 200 while the refresh path stays dead, which is
  exactly the upstream-#3326 no-op shape P-3 exists to discriminate against.

## 4. Execution gates

1. `bash scripts/validate-nginx-configs.sh` — still green (ConfigMap untouched).
2. `python3 scripts/check-console-api-locations.py` — still green (revision
   annotation derivation unchanged; the script's scope is the nginx config, not
   the proxy args).
3. K8s schema + flag-name validity, separately:
   `kubectl apply --dry-run=client` on the manifest validates the Kubernetes
   object schema only — it knows nothing about oauth2-proxy flags. Flag names
   are checked against the binary itself:
   `docker run --rm quay.io/oauth2-proxy/oauth2-proxy:v7.9.0 --help | grep -E -- '--cookie-(refresh|expire)'`.
   The live backstop during P-2/P-3 is `demo-setup.sh:72`'s
   `kubectl rollout status`, which fails on a crashlooping pod (a typo'd flag
   kills the container at start).
4. `.githooks/pre-commit` sensitive-data scan (installed via
   `scripts/setup-githooks.sh`; there is no `.pre-commit-config.yaml`): the
   only repo gate that scans this manifest's arg lines; green by construction
   — the new args contain no secret-shaped values.
5. eslint / tsc / full suite: untouched by this change, baseline state; no run
   required beyond the repo's standing gates on PR (CI).
6. Pre-implementation adversarial review loop on this plan (fresh-context
   subagent) until no new addressable findings; post-implementation the same;
   then the OCR pass; then PR (owner merges).

## 5. Risks / named residuals

- **Dex-side refresh support unprobed (P-1):** public-client offline_access and
  the upstream connector's refresh capability are premises from docs, not this
  lane's runtime. Fallback receipted in §3 P-1.
- **Dex refresh-token rotation vs cookie session store:** concurrent requests
  with the same cookie can clobber rotated refresh tokens (upstream-known,
  cookie-store limitation). A single-browser e2e/demo workload makes this
  low-risk; named residual, not a Redis-store migration (dev lane).
- **`--cookie-expire=4h` is a *reduction* from the 168h default:** any real user
  with a >4h demo session now re-authenticates at the cookie boundary even with
  refresh working. This is the issue's own explicit-sizing instruction; receipted
  here so it is not later flagged as a regression.
- **Nightly outcome explicitly NOT delivered here:** cross-repo; #448 carries
  the re-triage findings. Do not claim the nightly risk closed by this PR.
