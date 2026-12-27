# Implementation Plan: #469 — approval-gate probe-budget race + doc contract

> v1 (2026-12-26), against main `40fadab`, branch `fix/469-probe-budget-race`.
> Finding of record: issue #469 (probe receipt carried in the issue body;
> #406 round-4 exit ensemble `406-exit-ensemble-6`, dispositioned by the owner
> as an e2e-infra follow-up). Ratification: issue #469.

## §0 Finding verification against main (findings are spec, probed)

- The issue names `readApprovalGate` with a 10s card-side re-probe. That
  symbol existed only in the #406 branch's round-4 review state (not
  verifiable in-repo — the branch's current HEAD has no such symbol);
  its current HEAD carries the 10s fix for its own instance with the
  receipt "A 2s marker budget was too tight for the SSE artifact to land
  after the 30s gate wait". **Main's instance of the same race** is
  `assertApprovalGateReachable` (`e2e/live/helpers.ts:296`): the
  Approve-card probe gets the caller's full `timeout` (default 30s) while
  the denied-symptom re-probe gets a hardcoded **2s** (`helpers.ts:299`).
- Both probes race the same delivery: `ChatContainer.tsx`'s fetch effect
  (fires on `AwaitingApproval` + `approval_request_name`) renders either
  the Approve card or the `.kn-approval-denied` card from one
  `kubernaut_get_approval_request` call — there is no second, slower
  delivery the 2s tail could be waiting for, and no receipt anywhere
  justifies 2s. The asymmetry is **not load-bearing**; it is the pre-fix
  state of the race the #406 round-4 probe already adjudicated.
- Misclassification modes (the false-verdict risk): a delivery landing
  after `timeout` renders the denied card outside the 2s window → the
  helper returns `false` and a real RBAC denial misreads as an
  auto-approve (missed alarm). A delivery landing in `(timeout+2s, ∞)`
  with an allowed fetch likewise abstains `false` — conflation the doc
  contract must state.
- Impact confirmed as **e2e test infrastructure only**: helpers.ts and its
  spec consumers; zero product-code impact.

## §1 Fix — unify the denied-symptom probe's budget at the receipted width

`assertApprovalGateReachable`'s denied re-probe: `isApprovalDenied(page,
2_000)` → `isApprovalDenied(page, 10_000)`, with a main-accurate
rationale comment (the denied **card**, not the 406 branch's marker).
The core call line matches the #406 branch's ratified shape for the same
race, so the inevitable #406-merge conflict in this region has an
obvious resolution; the surrounding code still differs (its
`isApprovalDenied` is absence-based with mount guards) and will be
reworked at that merge. The 10s is a grace **tail** after the main wait,
not a second full wait: a denial landing inside the main window is
already rendered when the tail starts and is caught on the tail's first
poll (pinned by IT-CONSOLE-469-02); the tail only covers the delivery's
late-landing window beyond `timeout`.

**Poll-interval semantics (loop rounds 2-3, findings accepted):** with
`intervals: [1_000]`, a budget-B probe's last poll starts at ≈B−1s and
the probe returns then (Playwright's `pollAgainstDeadline` breaks before
sleeping past the deadline) — each probe's effective window ends one
interval before its budget, and the NEXT probe starts at that effective
end, not at the nominal budget. Composed helper-relative figures (the
only ones the doc contract may claim): the Approve probe abstains at
≈`timeout − 1s`; the denied tail's deadline is therefore ≈`timeout + 9s`
and its last poll ≈`timeout + 8s`, so the helper's abstention return is
≈`timeout + 8s` — the documented coverage window ends there, not at the
nominal `timeout + 10s` (an unreachable upper bound). The trade: a ~1s
late-landing dead zone at each probe boundary (a card landing in the
final ~1s of a probe's budget waits for the next probe's poll) replaces
the unbounded #73 never-resolve flake — bounded and documented beats
pathological; at live-lane budgets (30s+) the 1s is immaterial. An
in-window denial landing before ≈`timeout − 1s` is caught on the tail's
first poll; one landing in the final ~1s of the main window is caught on
a later tail poll (cell -02 pins the property §3 states: an in-window
denial is never lost).

**Probe mechanism (loop round 1, finding 1 — accepted):** widening the
budget fixes only the budget axis. Both approval probes
(`isApprovalRequested`'s Approve button, `isApprovalDenied`'s denied
card) still use `toBeVisible()` on the churned ChatContainer transcript
surface — the exact mechanism kubernaut-console#73 documents as
intermittently never resolving while the element is present and rendered,
i.e. a live-lane denial can still abstain `false` and reproduce the
misclassification this PR closes. Lens-3 sweep: the hazard class hits
BOTH probes; hardening one would mint a sibling-parity defect. Both move
to the #73 mitigation already receipted in this file
(`waitForNoActionButton`'s `toPass` + point-in-time `.count()`,
helpers.ts:325-330) — repairs to existing lines, no new surface.
`.count() > 0` is also robust to strict-mode multiplicity that would
make `toBeVisible()` throw into the catch and misclassify (probe verdict
only — `approveIfRequested`'s downstream `.click()` on the same locator
would fail loudly on multiplicity, which is preferable to a silent skip;
unreachable in current callers). **Locator-semantics asymmetry (loop
round 2, finding 2 — accepted):** the Approve probe's role selector
excludes hidden elements; the denied probe's raw CSS locator does not —
`.count() > 0` can see a hidden-but-present denied card where
`toBeVisible` abstained. Unreachable today (the card is conditionally
rendered, always visible when mounted, ChatContainer.tsx:2471) and
verdict-correct in the gate when it flips (it fires the alarm for a real
denial); recorded so the #406 merge's marker-based rework does not
silently drop the distinction.

## §2 Doc contract alignment (the helper's, not the callers')

1. `assertApprovalGateReachable`: state the budget accounting (sequential
   probes, `timeout` then a fixed 10s tail; nominal worst case
   `timeout + 10s`, effective abstention return ≈`timeout + 8s` at the
   1s poll cadence — each probe ends up to one interval before its
   budget) and the **abstention semantics** of `false`: "no approval
   surface converged within the combined window" — conflation of
   genuine auto-approve with a slower-than-window delivery; callers must
   not read `false` as a confirmed auto-approve.
2. `isApprovalDenied`: state the default budget (5s), the #73-hardened
   poll mechanism (`toPass` + `.count()`, not `toBeVisible`), and that
   `false` abstains ("not denied within budget"), never confirms
   non-denial.
3. `isApprovalRequested`: same mechanism + abstention note (`false`
   conflates auto-approved with not-yet-delivered).

## §3 Discriminating cells (source-only, PR-gated via the console-foundation lane)

Home: `e2e/console-foundation/approval-gate-probe.spec.ts`, importing the
live helper. **Lane deviation, noted (loop round 1, finding 3):** this is
the foundation lane's first `setContent`-driven spec (existing specs use
served pages); nothing in the lane config forbids it, the page is fully
self-contained (no fixture file, no cluster), and the cross-lane import
is safe (helpers.ts has no module-level side effects beyond env reads).
The production lane cannot pick the file up (`testMatch:
**/*.production.spec.ts`) and the root/live configs exclude the dir.

The page is fully controlled via `setContent` + a scheduled card
render — no live cluster, deterministic.

- **IT-CONSOLE-469-01 (RED):** the denied card lands 3.5s after helper
  start (Approve budget 100ms) → the helper must throw the RBAC alarm.
  Pre-fix: returns `false` — a real RBAC denial misread as auto-approve
  (the named line-level defect: the 2s hardcode at `helpers.ts:299`).
- **IT-CONSOLE-469-02 (pin):** the denied card lands during the main
  window (helper budget 5s, card at 2s) → the helper throws (sequential
  probes never lose an in-window denial at any tail width).
- **IT-CONSOLE-469-03 (pin):** nothing lands within the combined window
  (helper budget 2s → the 10s tail abstains) → the helper returns
  `false` and never throws.

Cell budgets are pinned small deliberately: the foundation lane sets no
per-test timeout, so Playwright's 30s default applies and its
`deadlineForMatcher` clips every toPass deadline to testDeadline−250ms —
a default-budget (30s) cell would never exercise the documented combined
window and would run razor-thin against the runner's interruption. The
pinned budgets keep every probe far inside the 30s envelope (~10s worst
cell wall clock).

Control objectives (pinned in the spec header): **AU-2/AU-3** (an RBAC
denial must not be misclassified — the alarm both fires when due and
abstains honestly when not), **AC-6** (the denied card is the
least-privilege symptom the helper exists to surface).

## §4 Gates

eslint 0 errors; `tsc -b` zero new-error files vs main baseline (e2e is
outside `tsc -b` scope — recorded, not a gap: the lane type-checks at
run time); `pnpm build`; `pnpm test`; foundation lane green locally
(`npx playwright test --config playwright.console-foundation.config.ts`).
Coverage floors unaffected (packages untouched). The live lane carries
the helper change at its nightly cadence (not PR-gated by design).

## §5 Sibling sweep and residuals

- `approveIfRequested`'s 5s default: every live caller runs it after
  `assertApprovalGateReachable` confirmed the gate — not the same race;
  unchanged. The 3s `isVisible` probes in `clickExecuteWorkflow` read
  interactively-clicked buttons, not SSE-delivered cards — different
  hazard class; unchanged.
- **Residual (stated, not waived):** an interactive-path delivery slower
  than the combined window still abstains `false`; at the 1s poll
  cadence the helper's effective abstention return is ≈`timeout + 8s`
  (nominal budgets `timeout` + 10s, each probe ending up to one interval
  early). The doc contract makes the abstention explicit instead of
  pretending convergence. Widening the tail further trades every
  miss-path caller's wall clock for a diminishing class; the receipted
  10s stands.
- **#73 residual after the mechanism hardening:** the `toPass`+`.count()`
  mitigation is receipted in-file as the fix for the churn-flake family;
  a residual churn-induced abstention would be a NEW instance of #73
  (probe mechanism), not of this budget race — re-file against #73, not
  #469.
- The #406 merge will rework this region (its `isApprovalDenied` is
  absence-based with mount guards); the matching core call line minimizes
  the conflict. #457's `.last()` marker-scoping limit is 406-branch
  territory and stays out of this slice.

## §6 REFACTOR phase — EXECUTED

The twin `toPass`+`.count()` bodies the fix batch grew across the two
boolean probes folded into one named predicate, `pollUntilPresent`
(behavior-identical; the #73 rationale lives there once; the probes keep
their abstention contracts and locator-specific notes). Cells 3/3 green
after the fold (4.4s/4.4s/10.4s). `waitForNoActionButton` is
deliberately NOT folded: it rethrows on timeout (void contract) while
the probes abstain `false` — a different function contract, not a
duplicate. Commit `ccb9f6f`.
