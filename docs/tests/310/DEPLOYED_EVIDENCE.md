# Deployed Evidence — #310 (deployed LOCAL-mode lane)

> **STATUS: complete (2026-12-21).** Deployment at the origin/main HEADs of
> all repos, programmatic verification green, and the owner's manual AC-2
> acceptance pass completed. **The environment was TEMPORARY and has been
> torn down after acceptance; this document is the record.** Host specifics
> live in the working session, not here.
>
> Supersession note: the original kept environment (run of 2026-12-14,
> recorded below the fold in git history) was destroyed by interactive host
> activity before its manual acceptance pass; the deployment this record
> describes replaced it. It is THE #310 deployment — recorded as one
> coherent run, not a "second" one.

## 1. Decision record

- Head-build spike decision (AC-1 supersession):
  issues/310#issuecomment-7711599415 — RCs blocked on pending pre-RC issues;
  flip evidence produced by a console built from main HEAD on the deployment
  host; formal release pending. AC-1 closed as "flip proven by a head-build
  spike; formal release pending."
- Owner course correction (2026-12-16): the deployment is sourced from the
  **origin/main HEADs of all repos at execution time** — kubernaut via its
  newest green main-push CI run, operator and console built locally from
  their main checkouts where no artifact at HEAD existed.
- Owner lifecycle policy (2026-12-16): the environment is **temporary** —
  no keep-environment closeout; it is torn down after the manual acceptance
  pass and the documentation is the record (in the current runbook,
  teardown is §9, owner-gated).
- Runbook: `DEPLOYED_RUNBOOK.md` §0–§6 sequence executed 2026-12-16 through
  2026-12-21 (multi-day: alert ingestion was blocked on an upstream gateway
  bug, see §3.4) at the superseding revisions recorded in §2 (runbook §0/§1
  pins describe the superseded 2026-12-14 run); §7 closeout, §8 owner pass
  (§4 below), and §9 teardown followed per the amended runbook; §7
  keep-language superseded per the policy above.

## 2. Provenance manifest

| Component | Revision | Artifact | Digest / verification |
|---|---|---|---|
| kubernaut | `439edf196eb39da32c3ce52576a79cb817414b01` | upstream CI run [49707392075](https://github.com/jordigilh/kubernaut/actions/runs/49707392075) `image-<service>-amd64` tars (12 services + db-migrate, must-gather, mock-llm) | 15/15 tar sha256 verified pre/post-scp (0 mismatches); loaded tags `localhost/<service>:main-439edf196e…` |
| kubernaut-operator | `79b8989ef8bdbff41b201a7081801c9ab95e21d6` | **local build from the main checkout**, mirroring the repo's CI (`docker build --build-arg VERSION=ci --build-arg GIT_COMMIT=<sha>`, root Dockerfile); charts staged from the same checkout | image ID `eec6aaebfb3dbe7fc8aa3eadf624e6c8c0979a42f16f5e2a5b537fd394221c41`; image tar sha256 `867a6cb26db3d208a696cf4b8b649e097aafa954d6c95a976ba837ea47b5adf5` |
| kubernaut-console | `1146a518558607ea46df549c1baf77e9d5dd6d0b` | **local head-build** on the deployment host (repo-root `podman build -f packages/standalone/Containerfile .`, node_modules cleaned first) | image ID `6f652ce23301d4ecb033a49ae0f246a30de1f54ebc21139c590151472150f8de`; image tar sha256 `f2eb75df634d70e5371577d90a1be507b7932bdd64d1965086f9438a66f5cbde`; carried the lane tag `main-439edf196e…` (node manifest `sha256:45437af0e30a…`) |
| kubernaut (gateway, lane validation) | `1d259dda9b5511cf98c9f415b63b5e9e56032e30` | local build from the merged main that carries the kubernaut#2863 fix (kubernaut PRs #2864/#2871), built with the repo's `docker/gateway.Dockerfile` | image ID `b6611d4ca8c6…`; deployed under the lane tag `main-439edf196e…` (content = `1d259dda…` build) so the operator image-inventory contract passes |
| kubernaut-demo-scenarios | `0f58764893e25269b80a6a69ac0a796c0c1b28c4` | git clone at HEAD | SHA recorded |
| monitoring TLS | lane-local regeneration | 30-day CA + leaf (the first run's 24h cert expiry recurred on lane age; renewed via the provisioned path with a lane-local validity change) | cert `notAfter 2027-01-20`; upstream fix merged as kubernaut#2902 (720h default + `-monitoring-tls-validity`) |
| oauth2-proxy | pinned digest `sha256:8498b0d0…` (lane pin) | deployed by the operator stack | preflight 27/27 passed |

An operator qualification bundle (`operator-qualification-49707392075`,
operator `759a592c…`, charts.tar.gz sha256
`6e428f2d1cd3bf6a198558141fa4bbc9b5fba8fcbebae607216cf7c6aa740160`) was
fetched and verified first, then superseded: operator main moved before
deployment, so the final operator is the `79b8989e…` local build above.
Both are recorded honestly.

### 2.1 Artifact digests (sha256, from the run's `sha256.txt`)

| Artifact | sha256 |
|---|---|
| aianalysis-amd64.tar | `fb93fec69d0d1131f29481d491d98b96f6b8dfc2a3e77f12a723686a945cdba7` |
| apifrontend-amd64.tar | `a2aee9c7c51dff93c77fbb2f12da331e0f83428f1f978a66704c276b9f49c2fc` |
| authwebhook-amd64.tar | `3358f6174a5ba2601e61b37e29c10ab61910a09742cb33a589f2620b5af2bbc8` |
| datastorage-amd64.tar | `6d6e804ccea62d547db38ee5bfef6ee8fd1db2b40886c3fbe23f787bd2267c15` |
| effectivenessmonitor-amd64.tar | `4a3f97126f25e8b774c0810fc6db45f22983d8fc378173d304062bddf208017b` |
| fleetmetadatacache-amd64.tar | `c1e80dbf0b2a9dc5c86cf6b2c1892308317b9beb13976bacda022517d4667599` |
| gateway-amd64.tar | `e0bccaf5823f6b00783ade0e768741f238a40633a5db25dc503fa04e9fb2aeee` |
| kubernautagent-amd64.tar | `27c1e819c59ad6787955af3777634c9f86ec2bed25f00175bf24bd682bbf6a98` |
| notification-amd64.tar | `d546acbdfed85ca029ca7b42c3a464df0585a2af5221d7ef6d56f5311c6a9e65` |
| remediationorchestrator-amd64.tar | `e8509d8c541c4d45d358dd281f20e1431b84aa7f4d6b87454cde6ca3750dfd27` |
| signalprocessing-amd64.tar | `6ca741c8eab3a7c3630bd71a7d2e69c3556e9450fe2a220b95c885948b6effb4` |
| workflowexecution-amd64.tar | `86ce95f48e54d2b0eb648e7e838446cdbac39c0b1dc7d6b1e94c09603a1fef0e` |
| mock-llm-amd64.tar | `bef89fa198f50eb2a9905191869580e24fa15288626a5e0d46c7d8c8047c24f8` |
| db-migrate-amd64.tar | `eec2f2d9dc362c2accda3f31572c6108c081f97587cbbcf4ca9fece92b180367` |
| must-gather-amd64.tar | `85f4f64ca824ffd8345fe9ecc195ff83f171e33e301fe286d16238a3e40b3b0b` |
| operator-qualification/charts.tar.gz | `6e428f2d1cd3bf6a198558141fa4bbc9b5fba8fcbebae607216cf7c6aa740160` |
| operator-qualification/operator-provenance.json | `27c9cf1d0fa090b36c1e7225484362a14ba347b641619c043d48431fe9146e59` |

Environment: Kind `kubernaut-live-310`, LOCAL mode, podman provider,
fixture suffix `keep310`, catalog 32 workflows / 35 action types seeded,
17 fixture namespaces provisioned. Gateway-driven autonomous ingestion
(`setup-demo-infra -autonomous=true`) so AlertManager-sourced signals
auto-create RemediationRequests; the approval policy still gates execution
of chat-driven journeys.

## 3. Programmatic verification

### 3.1 Preflight

27/27 checks passed (Kubernaut CR conditions, service readiness, console
edge 302, API frontend 200, Keycloak realm, catalogs, required
workflows/ActionTypes registered and Active).

### 3.2 Served-bundle and edge verification

- Authored screen rules present in the served bundle via pod exec:
  `kn-overview` 24, `kn-inv-case` 4, `kn-scope-visual` 7 occurrences
  (closes kubernaut-console #355's deploy step; evidence comment
  issues/355#issuecomment-7774673651, PR #366#issuecomment-7774681470).
- Unauthenticated asset request through the console edge returns
  `200 text/css` (oauth2-proxy `/assets/` exemption, kubernaut-console #363
  via operator #711): PASS.
- Asset responses carry `X-Content-Type-Options: nosniff` but **no CSP** and
  a doubled `Cache-Control` at runtime: the chart-rendered
  `kubernaut-console-nginx` ConfigMap overrides the image conf and its asset
  locations re-declare only nosniff while keeping `expires 1y` — the #365
  header set is masked on deployed lanes. Follow-up:
  kubernaut-operator#713 (partial verification of kubernaut-console #362,
  recorded honestly on issues/362 and PR #365).

### 3.3 Flip verification (programmatic pre-checks)

Session-local Playwright journey (spec deleted after the run; never
committed) through the real Keycloak → oauth2-proxy session (`sre-user`):

| Assertion | Result |
|---|---|
| Flip: the conversation-bound case's workspace presents the live conversation (`[data-conversation-live="true"]`) | ✅ |
| G5 no-replay: zero `/a2a/invoke` sends across chat↔workspace navigation | ✅ (0 sends) |
| Same-principal reload re-presents (AC-2a programmatic pre-check) | ✅ |
| A second case's live conversation presents in ITS workspace | ✅ |
| Cross-case honest line: case A's workspace (case B live) shows the distinct "bound to a different case" note, never a presenter | ✅ |

Lane adaptations of the runbook's §6 template (recorded, all
session-local): conversation-bound RR resolved dynamically at runtime
(autonomous mode cycles RRs for the same fingerprint; inert memory cases
leave `Analyzing` in ~1s; session replay reconnects decision-pending
conversations), case list read at `?limit=200` (the list pages at 50,
oldest-first), and the investigate messages use the live suite's verbatim
phrasing (`e2e/live/helpers.ts` crashloop/memory-eater templates, no
cluster attribution in local mode).

### 3.4 Alert-ingestion blocker and upstream fixes (recorded honestly)

The lane initially produced **zero** RemediationRequests. Two upstream
defects were found, fixed, and validated on the lane:

1. **kubernaut#2863** — the gateway resolved owner chains before the
   managed-scope check, so unmanaged platform-pod alerts (whose chains end
   at the Kubernaut CR, unreadable under least privilege) failed closed and
   poisoned every AlertManager batch. Fixed by kubernaut PRs #2864/#2871
   (scope-before-owner ordering); validated on the lane with a gateway
   rebuilt from the merged main: 15+ RRs auto-created, platform alerts
   rejected cheaply as `unmanaged_resource`, batch independence held.
2. **Monitoring TLS 24h expiry** (the first run's known issue, recurring on
   lane age): AF severity triage verified AlertManager's certificate,
   which had expired, so every chat-initiated investigation died at
   `kubernaut_investigate`. Renewed lane-locally (30-day CA+leaf); fixed
   upstream by kubernaut#2902 (720h default + `-monitoring-tls-validity`
   override, merged).

## 4. Owner manual pass (claimable evidence for AC-2) — completed 2026-12-21

| Scenario | Result |
|---|---|
| Same-principal reload behavior (conversation re-presents) | ✅ |
| Cross-tab sign-out fencing | ✅ |
| Session rotation (re-auth; local transcript swept by design, AC-12) | ✅ |
| No-replay on navigation (G5; zero sends; unsent drafts persist by design) | ✅ |
| Presenter mounts for server-verified relationship | ✅ |

Acceptance-pass UX findings (recorded; not blockers):

- **kubernaut-console#403** — sign-out is reachable only inside the Chat
  surface; session identity belongs in the global banner.
- **Transcript does not rehydrate after re-auth** — the chat presenter
  never replays history to a fresh browser session (fail-closed; the
  server-side InvestigationSession record exists). Upstream work in flight
  (`kubernaut_get_session_transcript`, spec extension approved).
- Autonomous mode repairs crashloop fixtures within minutes; inert memory
  cases are the stable approval-journey surface (observed, by design of the
  fixture environment labels).

## 5. Regression — honest note (AC-3)

Unchanged from the prior record: mock/local-dev/live-e2e lanes keep the
honest not-live note, fail-closed by construction and asserted by the
existing UT/IT (`App.test.tsx`, `auth-providers.test.ts`,
InvestigationsPage integration tests). No CI lane sets
`VITE_LIVE_E2E_TOKEN`. The console image remains a head-build spike — a
formal console release has NOT shipped; non-spike deployments keep the
honest not-live note until one does.

## 6. Teardown (supersedes the drift caveat)

Per the owner's lifecycle policy the environment was **temporary**: after
the acceptance pass it was torn down (`kind delete cluster -n
kubernaut-live-310`, scoped; never `--all`), the LLM credential file
removed, and only documentation-worthy outputs retained. There is **no
kept environment** and no live-environment drift caveat; this document is
the record. The disposable demo realm's credentials referenced above
(`sre-user`/`password`) died with the cluster.

## 7. Sanitization

All posted evidence passed `e2e/live/scripts/scan-live-artifacts.py`
(positional PATH args) and the public-content policy (placeholders for
host specifics). The LLM credential file and the Playwright auth state
were deleted at closeout.

Upstream artifacts of this deployment, for the register:
kubernaut-operator#713 (chart nginx header set), kubernaut#2863 (fixed,
PRs #2864/#2871), kubernaut#2902 (merged), kubernaut-console#403
(sign-out placement), kubernaut-console#355/#362/#363 verification
comments (issues/355#issuecomment-7774673651, PR
#366#issuecomment-7774681470, issues/362 + PR #365 comments).
