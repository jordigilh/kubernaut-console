# Plan — PR #349 unresolved CodeRabbit comments (round 2, 2026-12-15)

PR #349 has 7 unresolved inline CodeRabbit threads (all verified against
current code at HEAD 56dadd8 unless noted). Comments 1602/1611/1620 were
already fixed in commit 56dadd8 (replies pending); 1562/1632/1643/1655
are new fixes.

## A. Already fixed — verify + reply only (branch `openchamber/deploy-310-helios08-acceptance`)

| Comment id | Finding | Status |
|---|---|---|
| 4921061602 (Major) | `UPSTREAM_RUN_ID` empty in workstation shell | Fixed in 56dadd8: runbook §1 workstation block exports it — PLUS one residual edit this round, see fix B5 below |
| 4921061611 (Major) | mangled scp destination | Fixed in 56dadd8: `scp -r . <deploy-host>:keep-310-images/` |
| 4921061620 (Minor) | /etc/hosts guard gates both names on one grep | Fixed in 56dadd8: two independent grep/append pairs |

## B. Fixes to implement now

### 1. 4921061562 (Minor) — token-harness attribution in DEPLOYED_EVIDENCE.md §5

Current text (lines 105-111) says the honest not-live note is "asserted
by existing UT/IT and the PR-CI e2e.yml lanes ... under the
`VITE_LIVE_E2E_TOKEN` harness". Verified facts:

- No PR lane sets `VITE_LIVE_E2E_TOKEN`. e2e.yml: standalone/accessibility
  run `VITE_MOCK_A2A=true`; console-foundation/console-production boot
  without the token (their spec comments say so:
  e2e/console-foundation/workflows.production.spec.ts:10).
- No CI lane at all sets the variable: the nightly live-kind lanes run
  `playwright.live-kind.config.ts` (e2e-live.yml:1452) and build the
  console WITHOUT the token (IMPLEMENTATION_PLAN.md:123). The token is
  set only by the local live-e2e launcher
  `e2e/live/scripts/start-console-with-token.mjs` (webServer command in
  `playwright.live.config.ts:45`, `pnpm test:e2e:live` per package.json:20
  and ADR-009) — a local/dev harness, not wired to any CI lane.
- Token-harness coverage lives in UT/IT: `packages/standalone/src/App.test.tsx`
  (`renderAppWithToken` stubs `VITE_LIVE_E2E_TOKEN`, asserts provider
  selection), `packages/standalone/src/auth-providers.test.ts` (token set /
  not-set paths), plus the InvestigationsPage/ChatContainer integration
  tests asserting the presenter's fail-closed surfaces
  (`packages/ui-core/src/console/investigations-page.test.tsx`: distinct
  line + `data-conversation-live`).

Edit: rewrite §5's FIRST sentence (lines 105-110) to attribute (a) the honest not-live
note in the PR lanes to their mock-A2A / no-token modes, (b) token-harness
coverage to UT/IT only, (c) state that no PR lane sets
`VITE_LIVE_E2E_TOKEN` — its only setter is the local live-e2e launcher
(`pnpm test:e2e:live`), not wired to any CI lane. Do NOT mention
"nightly main run" next to the token launcher: the nightly live lanes
build without the token; live-lane greenness referencing the nightly run
stays in its existing separate sentence. Keep the "all green on PR #349"
facts — they are true, just re-attributed. The final sentence
("Live-lane greenness references the nightly main run, not the PR") is
already correct and stays untouched.

### 2. 4921061632 (Major, heavy) — runnable focused check in DEPLOYED_RUNBOOK.md §6

§6 demands an ad-hoc script but gives neither contents nor invocation
(the recorded one was deleted; evidence §3 says session-local, never
committed — that policy stays). Fix: add a concrete, runnable procedure
after the existing numbered assertions — enough for a later operator to
construct and run the same focused check. Grounded in repo facts:

- Env contract: already in §6 (LIVE_E2E_* variables).
- Login: mirror the live suite's `loginAtIdp` pattern
  (approvals-review.spec.ts:161-181): `#username`, `#password`,
  `#kc-login`, wait for return to console origin.
- rrId acquisition: the fixtures state file (`LIVE_E2E_STATE_FILE`,
  `fixtures.env`) records fixture identities (Deployment/fixture names),
  not the `rr-…` IDs. The sketch resolves rrIds at run time — list the
  seeded investigations via the API frontend (or read the case identity
  from the UI's investigation list) — and cites evidence §3's rrIds only
  as an example of the shape.
- Presenter selector: `.kn-inv-workspace-conversation[data-conversation-live="true"]`
  (investigations-page.tsx:622).
- Cross-case line: text /bound to a different case than this workspace/
  (investigations-page.tsx:633; asserted in investigations-page.test.tsx).
- G5 counting: track `page.on('request')` for URLs ending `/a2a/invoke`,
  but scope the counter to the NAVIGATION segments only — start/zero it
  after the deliberate send of the second investigation completes (that
  send is itself an `/a2a/invoke`, a2a-client.ts:155); expect zero across
  chat↔workspace navigation. A naive always-on "expect zero" counter
  would fail on its own step.
- Workspace URL: `/investigations/workspace/{rrId}`.

Provide a ~30-line ad-hoc Playwright sketch (run from the console
checkout) + invocation, with wording that distinguishes the committed
TEMPLATE (env-var contract, placeholders — this runbook) from the
INSTANCE the operator writes under `${RUN_ROOT}/` and never commits
(§6's existing "never committed" language stays intact and applies to
the instance). The sketch is the same journey the recorded run used.
Public-content policy: env vars and placeholders only; the demo-realm
persona (`sre-user`/`password`) already appears in §0/§6 and is the
seeded disposable realm credential, acceptable to reference.

### 3. 4921061643 (Minor) — navigation condition for the distinct-line check

In §6 item 3, state the condition explicitly: the other case's live
conversation must stay mounted — the check uses SPA navigation only, and
the second investigation is sent from the workspace page's own chat input;
a full reload of a completed RR mounts a fresh empty conversation and
renders the generic honest note (also fail-closed, not a defect — matches
evidence §3's method note). The reload pre-check (item 4) is performed
separately after it. (The §6 script sketch from fix 2 encodes this; the
item text gets one clarifying sentence.)

### 4. 4921061655 (Minor, security) — manual visual check of screenshots

In §7, after the `scan-live-artifacts.py` step, add: the scanner matches
byte patterns and does not decode image pixels, so it cannot catch a
secret visible in a screenshot; require opening and visually inspecting
every screenshot for visible credentials/tokens before posting anything
to issue #310.

### 5. Residual of 4921061602 (Minor) — reword the §1 explanatory comment

The 56dadd8 fix added a false comment: "UPSTREAM_RUN_ID is not exported
by §0" — §0 line 19 DOES export it (for deployment-host shells); the
workstation download runs in a different shell. Reword the runbook §1
comment (lines 45-47) to: "UPSTREAM_RUN_ID is re-exported here because §0
covers deployment-host shells; the workstation download runs in a
different shell."

## C. Process

Adversarial plan review (subagent, Engram-grounded) → implement →
implementation review (subagent, adversarial, Engram-grounded) → loops
until no actionable findings and confidence >90% →
`scripts/check-console-design.py` must pass → commit, push →
inline replies on all 7 comment threads (actions + landing commit) →
DO NOT resolve; the owner resolves → watch for CodeRabbit re-review and
loop on any new comments.

## Constraints

- Public-content policy: no host names, credentials beyond the seeded
  demo persona, port-forwards beyond the documented §8 contract, absolute
  local paths, or session specifics; placeholders only.
- Comments 7-10 from PR #359's review (guard script) remain out of scope.
- The register §#238 rev-4 banner stays "in progress" until the owner's
  manual acceptance pass (AC-2).
