# CodeRabbit disposition plan — PR #359 (#357 guard) + PR #349 (#310 docs)

> Consolidated triage of CodeRabbit's 10 inline comments on PR #359
> (2026-12-15 review). Each was verified against the current tree before
> being accepted; anchors note where the fix lands. Comments 1–6 target
> `docs/tests/310/*` files that left #359's diff in the rebase onto
> `aea00df` — those files belong to PR #349, so their fixes land on
> `openchamber/deploy-310-helios08-acceptance` and are cross-referenced in
> the #359 replies. Comments 7–10 target the guard script and land on
> `feat/357-screen-style-guard`.

## A. Guard fixes — branch `feat/357-screen-style-guard` (#359)

| # | Comment (id) | Severity | Finding (verified) | Action |
|---|---|---|---|---|
| 7 | 4934361635 | Minor | `selector_rules` lookahead `{ , : . [ \s` misses minified combinators: `.kn-overview>.child{}` counts 0 — a styled screen can fail the check once it leaves `pending` | ✅ Done in e337337: lookahead extended to `[{,:.\[\s>+~)#]` (including the `#` id-selector boundary) with self-tests |
| 8 | 4934361657 | Minor | `mounted()` matches the hook anywhere in source text — a `data-testid="kn-x"` or a comment keeps a dead hook green | Addressed across e337337 (className scoping), 3762d8e (comment stripping, exactly-one-literal braces), b3f67cb (inline comments), b3d4af8 (literal-aware scanner, shared + stories contracts) and the follow-up (interpolation comments); awaiting CodeRabbit's confirmation on the thread |
| 9 | 4934361672 | Major | `reachable_css` extracts `@import`s from raw text — a commented-out import still marks its file reachable, escaping both the unreachable-file check and the zero-rule gate | ✅ Done in e337337: `strip_css_comments()` applied to every visited stylesheet before extracting imports, with a self-test |
| 10 | 4934361686 | Minor | `unbundled` entries skip the integer tracking-issue check — `null`/string entries keep the exemption | ✅ Done in e337337: same `type(x) is int` rule as `pending`, with self-tests |

## B. Docs fixes — branch `openchamber/deploy-310-helios08-acceptance` (#349)

| # | Comment (id) | Severity | Finding (verified) | Action |
|---|---|---|---|---|
| 1 | 4934361471 | Minor | `DEPLOYED_EVIDENCE.md` records that digests matched but not the values; a reviewer cannot compare | Record the full SHA-256 of all 15 image tars, `charts.tar.gz`, and `kubernaut-operator-amd64.tar` (values captured from the run's `sha256.txt` and the operator sidecar) |
| 2 | 4934361501 | Minor | `UPSTREAM_RUN_ID` is exported only for host shells; the workstation download block runs with it empty | Add the export to the workstation block in §1 |
| 3 | 4934361524 | Minor | The checksum loop covers image tars only — `charts.tar.gz` and `operator-provenance.json` transfer unverified | Add both to `sha256.txt` before the copy (the post-transfer `sha256sum -c` then covers them before extraction) |
| 4 | 4934361592 | Major | The host-name sanitization pass mangled the copy command into `scp -r . the deployment host:...` — broken shell | Use the placeholder form `scp -r . <deploy-host>:keep-310-images/`, consistent with the other commands |
| 5 | 4934361600 | Minor | The `/etc/hosts` guard skips when `kubernaut-console.local` exists even if `keycloak` is missing | Check both names independently and append the missing entry |
| 6 | 4934361617 | Minor | §6 runs a Playwright check with no install steps | Add the install steps (`pnpm install --frozen-lockfile` + `pnpm exec playwright install chromium`) and state the script runs from the console checkout on the deployment host, resolving Playwright from that checkout |

## Process

Plan review (adversarial, Engram-grounded) → implement → implementation
review (adversarial, Engram-grounded) → both loops until no actionable
findings and confidence >90% → commit + push → inline replies on each
comment with the action taken → CodeRabbit re-review; resolution stays
with the owner.

## Digests (comment 1 data; captured from the run's checksum file and the operator bundle)

image tars (sha256, listed as `<service>` → digest): aianalysis
31e626cb…851680, apifrontend f0d326e7…5cec5d, authwebhook 8ba20334…a5fb3,
datastorage dcea4d95…dea632, effectivenessmonitor 7652a2bd…418ee,
fleetmetadatacache 10dcf27e…d3d9ac, gateway 3f44bc36…59847, kubernautagent
2d0fa869…fb72a, notification e188aaee…9cbd, remediationorchestrator
dd292ca7…dadef4b, signalprocessing d9959c20…f7573f8, workflowexecution
0a80d48e…680b4, mock-llm 6dd2d736…02fbbd, db-migrate fdeba08e…da57661,
must-gather 6adbd309…39aaa8a; charts.tar.gz
d866615627e1dcb7c9b654bc47fba3259a7f557b5d65b9e3dbce43e8885a9fad;
kubernaut-operator-amd64.tar
669376f01debe544fde7614e6f4eb7538374834aa957c44541d22f7caf1ab030
(matches its `.sha256` sidecar).
