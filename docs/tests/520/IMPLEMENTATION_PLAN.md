# Implementation Plan: #520 — phase-correct submit tool names in the signal-scenario scripts

> v1 (2026-12-30), against main `37563881`, branch `fix/520-signal-selector-split-submit`.
> Ratification: the owner's kubernaut#2980 closing comment — "kubernaut-console#520
> carries the one-time fixture translation (emit_signal_selector emitting phase-correct
> submit tool names); the mock-side translation added here would mask fixture defects a
> high-fidelity double should surface." Issue #520's shape (b) bullet: "Split the
> scenario so the RCA-phase entry keeps `submit_result` and the workflow-selection
> phase carries the split variant."

## The defect

`emit_signal_selector` (deploy-mock-llm.sh:285) writes `tool_call: name: "submit_result"`
into every signal-scenario block. That name is correct only for KA's investigator-phase
requests (which advertise plain `submit_result` alone). The same signal pattern also
matches KA's workflow-selection conversation (its requests advertise the #760 split-submit
tools `submit_result_with_workflow`/`submit_result_no_workflow` and never the legacy
name). Wire receipt (run 52682390733, in-cluster proxy capture; kubernaut#2969 comment
8229721962): the mock's configured-tool path served the scripted name verbatim,
`handleOpenAIConfiguredToolCall` bypassing the split-tool builder; KA's phase guard
correctly fail-closed — `tool "submit_result" not allowed in phase "workflow_selection"`
— so the selection never completed, `present_decision` carried no options, and every
approval-gate journey rendered as a missing-workflow-card timeout.

#514/#515 already scoped the signal selectors to `caller: "ka"` + `phase: "rca"`,
which blocks the steal — but by STARVING the workflow-selection conversation of the
console-authored scenario: those requests now fall to the default registry, whose
workflow targets (e.g. crashloop-config-fix) match no demo-scenarios catalog workflow,
so the discovery planner ends `workflow discovery unresolved: workflow target was not
returned by list_workflows` (kubernaut#2969 comment 8226814893's repro receipt) and the
card still never renders. #520 asks the generator to serve that conversation its
phase-correct scenario instead.

## The fix — split each signal selector into two phase-scoped entries

`emit_signal_selector` emits TWO selectors per signal (the kubernaut-native split
precedent: `phaseIsolationScenarios2498` in kubernaut's
`test/services/mock-llm/scenarios/scenario_history_selection_2496.go` registers
`phase_isolation_rca_2498` at `Scope{Caller: ka, Phase: rca}` with
`ToolCallName = submit_result`, and `phase_isolation_2498` at
`Scope{Caller: ka, Phase: workflow_discovery}` driving the catalog planner):

1. **The RCA-phase entry (existing, unchanged shape):** `caller: "ka"`, `phase: "rca"`,
   `signal_patterns`, typed RCA fields, `workflow_id`, `action_type`, and the scripted
   `tool_call: submit_result` with its full `root_cause_analysis` arguments. Served on
   submit-only requests by the mock's `respondWithRCAExtraction` (the tool NAME is
   forced to `submit_result` there; the scripted arguments are served verbatim) —
   exactly the "signal flow intact" regression #514 validated.

2. **The workflow-discovery entry (new):** `caller: "ka"`, `phase: "workflow_discovery"`
   (the phase the mock infers for any request advertising the split tools —
   `InferRequestScope` maps them to `workflow_discovery`; the phase guard's
   "workflow_selection" is KA's own vocabulary), the SAME `signal_patterns`, the same
   typed RCA fields plus `signal_name` (the analysisJSON builder reads
   `cfg.SignalName`; kubernaut#2732 field contract), the same `workflow_id`/
   `action_type`, and `tool_call: name: "submit_result_with_workflow"` with NO
   scripted arguments. Two serving shapes, both phase-correct:
   - Three-step requests (the wire-receipt shape: `list_available_actions`,
     `list_workflows`, `get_workflow`, `todo_write`, both splits): the name is a
     `isDiscoveryToolName` match, so `discoveryOverride` suppresses the configured
     call and the discovery planner drives the catalog protocol, completing via
     `respondWithSubmitToolCall` — which nils scripted args and rebuilds
     `submit_result_with_workflow` from the typed fields with `selected_workflow`
     carrying the real registered catalog UUID (the `confidence: 0.95` override is
     required or the AA routes low-confidence → human review).
   - Split-only requests (no three-step tools): the configured call serves the name
     and `buildToolArguments` synthesizes the full `analysisJSON` payload from the
     typed fields — the same payload shape IT-MOCK-2732-009 pins.

The two entries are phase-disjoint (a scoped selector never matches another phase, nor
an unknown-scope request), so no request can match both.

### Why not the issue's other bullet (scoping alone)

#515 already shipped it; scoping alone starves the workflow-selection conversation
(the default registry's workflow targets match no catalog workflow — the "unresolved"
receipt above). The owner's #2980 closing comment names this issue as carrying the
fixture translation, i.e. shape (b).

### Why not one entry named `submit_result_with_workflow` without scoping

The rca-phase submit must NOT carry a workflow binding (runs 46251962141, 46477198690:
a workflow binding in the RCA-phase submit fails selection validation before discovery
populates the session allowlist), and one unscoped entry would re-open the #514 steal
class the owner validated the scoping against. The split keeps every #515 guarantee.

## Discriminating cells (test-deploy-mock-llm.sh, the live-lane-scripts CI job)

RED-first: the new assertions fail against the unmodified generator.

1. **The split exists and is phase-correct:** every `signal_patterns` selector is
   `caller: "ka"` with phase `rca` or `workflow_discovery`; per signal pattern there
   is exactly one of each; the rca entry scripts `submit_result` with its complete
   verbatim RCA arguments; the wf entry scripts `submit_result_with_workflow`, carries
   `signal_name`/`workflow_id`/`action_type`/typed RCA fields, and carries NO
   `selected_workflow` in scripted arguments (there are none — the mock rebuilds).
2. **Name is never cross-phase:** no `phase: "rca"` entry scripts a split name; no
   `phase: "workflow_discovery"` entry scripts the legacy name (the #520 mismatch
   class, mechanically excluded).
3. **The confidence override covers the wf entries** (both entries need 0.95:
   `respondWithSubmitToolCall` rebuilds signal submits from typed fields).
4. **Existing pins unchanged:** selector count 24 → 27; the scenarios-override census
   grows by the three `_wf` names; every pre-existing assertion (interactive chains,
   autonomous chain, fleet cluster_id, fail-closed) stays green.

## Probes

- P1 (RED): run `bash e2e/live/scripts/test-deploy-mock-llm.sh` against the unmodified
  generator — the new split assertions fail (no `_wf` selectors exist).
  **Receipt:** `AssertionError: expected 27 selectors (24 + the three #520 _wf split
  entries), got 24`, EXIT=1.
- P2 (GREEN): same command post-fix — PASS, including the fail-closed and local-mode
  legs. **Receipt:** `PASS: deploy-mock-llm.sh selector generation`, EXIT=0, all four
  legs. shellcheck clean on both scripts.
- P3: serving-mechanism trace against kubernaut @ a17fc63a (the mock source the image
  builds): `handleOpenAIDiscoveryIfNeeded` requires `cfg.WorkflowID != ""` ✓ (real
  UUID), `HasThreeStepTools` ✓ (wire shape), `isDiscoveryToolName(submit_result_with_workflow)`
  ✓; `respondWithSubmitToolCall` → `analysisJSON` → `selected_workflow{workflow_id,
  confidence 0.95}`. No kubernaut-side change required.
- P4 (adversarial round 1, finding 1 — the text-inference widening): the wf entry's
  phase IS text-inferable (`phaseFromText` maps "workflow discovery"/"discover
  workflows"; `rca` never is), so a KA request advertising NO submit tool could
  text-infer `workflow_discovery`, match the wf entry, and get a verbatim
  `submit_result_with_workflow` on a non-discovery request (the #514 stall class).
  STRUCTURALLY UNREACHABLE in this lane: kubernaut's `toolDefinitionsForPhase`
  (internal/kubernautagent/investigator/investigator_tools.go:253-274) appends a
  submit sentinel to EVERY phase's advertised toolset — RCA/validation requests
  carry `submit_result`, workflow-discovery requests carry the splits — and the
  mock's `InferRequestScope` prefers tool evidence over text (detection.go:108-121:
  the text fallback runs only when the tool loop left the phase Unknown). Every KA
  request in the lane therefore infers its phase from tools; the wf entry can only
  match split-tools requests. The RCA-extraction call (submit_result only →
  `HasSubmitResultOnly`) short-circuits to `respondWithRCAExtraction` before any
  configured-call path (handlers/openai.go:110-114).
- P5 (live-router probe, post-fix): the generated scenarios.yaml served through the
  REAL kubernaut mock router (`DefaultRegistryWithOverrides` + `handlers.NewRouter`,
  forceText=true, ModeFull — the lane's env) with six request shapes, the signal
  text in `extractSignal`'s wire format (`signal_name: KubeStatefulSetReplicasMismatch`):
  1. investigator turn (kubectl_get + submit_result) → scenario
     `console_e2e_signal_statefulset`, verbatim `submit_result`, full args
     (`investigation_outcome: actionable`), NO `selected_workflow` ✓
  2. RCA-extraction (submit_result only) → same scenario, forced legacy name ✓
  3. workflow-selection (the 6-tool wire shape) → scenario
     `console_e2e_signal_statefulset_wf`; the planner drives `list_available_actions`
     → `list_workflows(FixStatefulSetPVC)` → `get_workflow` →
     `submit_result_with_workflow` with `selected_workflow.workflow_id` = the
     registered catalog UUID, confidence 0.95, complete RCA; the legacy name is
     never served on any turn ✓
  4. split-only request → configured call serves `submit_result_with_workflow` with
     the synthesized `analysisJSON` payload (selected_workflow present) ✓
  5. AF-caller request carrying the signal text → no signal entry matches (caller
     gate), no steal ✓
  6. validation correction (todo_write + submit_result) → legacy name, legal in
     phase ✓
  Receipt: `PROBE PASS: all six request shapes phase-legal`.
- P6 (consumer-axis sweep, Q1): `git grep -l "console_e2e_signal"` outside the two
  scripts matches only docs/tests/514/IMPLEMENTATION_PLAN.md (historical prose) —
  no code consumer of the selector names beyond the generator, the regression
  test, and the mock's own `scenarios:` override map (extended).

## Implementation record (2026-12-30)

- `emit_signal_selector` emits both entries from one heredoc sharing
  `uuid`/`root_cause`/`contributing` locals, so rca/wf parity is structural.
  The rca entry is byte-equivalent to the pre-change emission (the args
  `summary` now interpolates the same `root_cause` local); the wf entry adds
  `signal_name` and scripts `submit_result_with_workflow` with no arguments.
- REFACTOR examination (Form B, partially taken): the contributing_factors
  block is shared via the `contributing` local at the two selector-level sites;
  the args-internal copy keeps its literal 16-space indentation (one variable
  cannot serve both indents — the extraction attempt was reverted as
  not-behavior-identical). Test suite green between each step.
- Q1 consumer axes (named searches): `git grep "console_e2e_signal"` and
  `git grep "signal_statefulset|signal_memory|signal_crashloop"` outside the
  two scripts → docs/tests/514 prose only (P6). Q2: the emitter mirrors the
  existing heredoc discipline incl. the #514 inline-comment convention. Q3: the
  new python assertions follow the file's assert-with-message convention.

## Adversarial round-1 amendments (2026-12-30)

- **Finding 2 (minor), wf-submit payload omits `investigation_outcome`/`actionable`:**
  `ScenarioSelectorOverride` has no YAML field for either, and `analysisJSON` only
  emits them when set — the wf entry's synthesized submit carries
  `root_cause_analysis`/`severity`/`confidence`/`selected_workflow` only. KA
  tolerates absence (parser-derived outcome routing, BR-KA-200; katypes omitempty +
  UT-KA-433-TYP-007 pin). The rca entry's scripted args keep
  `investigation_outcome: actionable`/`actionable: true` unchanged. Accepted as a
  fixture-fidelity limitation of the override schema, not a behavioral risk.
- **Finding 3 (minor), cell wording:** "every pre-existing assertion stays green"
  excludes the #514 property sweep, which is RELAXED by design — signal selectors
  are now `caller: "ka"` with phase `rca` OR `workflow_discovery` (the sweep's
  intent — no signal selector unscoped, no keyword selector ka-scoped — is
  preserved and tightened with the split-pair and cross-phase-name assertions).
- **Finding 4 (nit), stale prose:** deploy-mock-llm.sh:89 cites
  `registry_default.go:181` for the confidence-override wiring; at kubernaut main
  it is `registry_default.go:199-201`. Corrected in the same diff (the comment
  sits inside the loop this slice extends).

## OCR gate round 1 (2026-12-30, ocr-gate-run.sh; run JSON .opencodereview/rounds/round-1798677561.json)

3 findings, all classified NEW (first recorded round; every flagged line was
added by this slice; no standing dispositions). All three fixed in the
regression test — the generator's emitted YAML is byte-identical (test-only
batch plus one comment pin):

- [low] test:263-266 — the split invariant was weaker than its comment and
  cell 1: the count check passed a broken pair (a _wf slot reshaped into a
  second rca entry keeps 6 entries over 3 patterns), and the rca-side peer
  mirror was vacuous (removesuffix returns the entry itself). Fixed: the
  per-pattern phase multiset (`sorted(phases) == ["rca", "workflow_discovery"]`),
  and the peer mirror runs wf-side only.
- [medium] test:260-262 — _wf typed-field checks were truthiness-only; no
  tie to the rca peer's concrete pins (FixStatefulSetPVC /
  IncreaseMemoryLimits / RollbackDeployment) or the entry's own pattern.
  Fixed: the wf-side mirror extends to action_type, root_cause, severity,
  contributing_factors (wf action_type concretely pinned via parity), and
  `[signal_name] == signal_patterns` for every _wf entry.
- [low] deploy:306-307 — the rca entry's scripted args carried a hand-typed
  contributing_factors copy beside the shared `contributing` local; drift
  between the verbatim-served args and the typed-field rebuild was
  invisible. Fixed per the finding's second remedy: a per-pair payload tie
  in the rca branch of the signal loop (summary, severity, signal_name,
  contributing_factors, plus the args-level twins outside
  root_cause_analysis: arguments.severity and arguments.confidence — a
  drifted args confidence routes rca-phase submits to human review while
  wf submits stay auto). Per-pair, not sig-pinned: a receipted
  counterexample (M11) showed a per-family-conditional args drift evades
  any single-entry pin. The args copy's 16-space literal stays (the
  extraction was reverted as not-behavior-identical, implementation record
  above); the tie makes drift loud instead.

Findings-claim corrections (both adversarial reviewers and the probes agree):
F1's statefulset repro and F3's signal_name repro are caught TODAY by the
statefulset_wf name-pins — their "every assertion still passes" holds only
scoped to the per-entry loop. The open gaps were the fully-unpinned
memory/crashloop _wf fields and action_type/args drift, which this batch
closes; the M2 mutation post-fix fails at the first _wf entry in
by.values() order.

Mutation receipts (copy-based harness; pre-fix holes PASS, post-fix FAIL
at the named catcher; every run quoted against tree content identical to
the frozen commit — log paths are temp-dir provenance):

| mutant | pre-fix | post-fix catcher |
|---|---|---|
| M1 memory pair broken, count-preserving (dup rca under a new name) | PASS | per-pattern multiset |
| M2 wf action_type := severity | PASS | peer parity (action_type term, statefulset_wf named) |
| M3 wf signal_name := kind, statefulset kept correct | PASS | signal_name list equality (memory_wf named) |
| M4 args contributing_factors wording | PASS | rca-branch per-pair payload tie |
| M5 memory rca peer renamed | FAIL (existing mirror) | same peer lookup, message preserved — regression anchor |
| M6 memory root_cause emptied on both entries | FAIL (wf truthiness) | wf truthiness (parity alone passes empty==empty — truthiness stays) |
| M7 wf match_last_only := true | PASS | match_last_only is-False pin (all signal entries; a both-true flip escapes parity, hence the value pin) |
| M8 args summary := divergent literal | PASS (manual pre-fix run) | rca-branch per-pair payload tie |
| M9 args-level confidence := 0.5 | PASS | rca-branch per-pair payload tie |
| M10 args-level severity := divergent literal | PASS | rca-branch per-pair payload tie |
| M11 per-family-conditional args signal_name drift (statefulset kept correct) | PASS at the sig-only-tie state (own run + adv520-81Bb7U/m3run.log corroboration) | rca-branch per-pair payload tie (memory named) |

Harness integrity notes: three mutants needed construction corrections —
each first single-line anchor matched the wrong surface (M3's 8-space
pattern substring-matched the 14-space args line; M9's bare confidence
line matched an earlier emitter's options block; the ORIGINAL M3 bug
accidentally built the M11 counterexample above). The corrected mutants
anchor on unique 2-line adjacencies. A first post-fix M2 run was killed
mid-flight by a concurrent process (not a receipt); the receipt is the
isolated re-run. The malformed first M4 attempt (mutation text outside
the quotes, YAML parse failure) is not a receipt either; the in-quotes
construction is. GREEN: unmutated generator, strengthened suite, all four
legs; shellcheck clean both scripts. Examined and cleared:
investigation_outcome/actionable are literal-valued single-source args
fields (no two-path drift hazard; the wf-side absence is the receipted
residual above); the two-level severity (root_cause_analysis.severity +
arguments.severity) is the payload's intended shape, both levels pinned
by the tie's two severity terms.

Absorbed, receipted to the escalated sibling branch
(fix/520-signal-scenario-phase-split @ 8ec89d0b, rounds 3-4, frozen pending
owner ack): sel.get() + named-message diagnostics on phase accesses; the
upstream pin kubernaut@a17fc63a on the registry_default.go:199-201 citation
(deploy-mock-llm.sh) — one dissent received (an undemanded addition under
the addition budget; kept on the escalated branch's round-4 demand, the
disagreement surfaced to the owner). Its round-3 property-keyed companion
suggestion is satisfied by the multiset design (name tables kept only for
the concrete UUID/pattern pins). Also absorbed: the args-level
severity/confidence twins and the per-pair placement (a sibling
incarnation's adversarial reviewer, M9-M11 receipts). Probes P1-P6 above
are unaffected (byte-identical YAML).

## Residuals

- **Cross-fixture wf-phase matches** (a conversation carrying another fixture's
  signal name matching the wf entry): same class as #514 plan §4's owner-scoped
  rca-phase residual. The wf match set is WIDER than the rca entry's in one
  respect — `workflow_discovery` is text-inferable while `rca` is not — but the
  P4 trace shows the text arm is unreachable for this lane's KA requests (every
  request advertises a submit sentinel, so phase is always tool-inferred).
- **The mock image contract** (#514 fresh-eyes finding 3, owner-scoped): a mock-llm
  image predating `phase`/`discoveryOverride` support is invisible to this suite. The
  mechanism trace (P3/P4) is against kubernaut main; pinning the lane's image tag is
  beyond this slice.
- **Lane-green verification:** the lane is red at the summary-render predicate (#519,
  separate slice) — per the #514 discipline this fix is verified by the generated-YAML
  cells and the mechanism trace, not a green live run.

## Out of scope

- kubernaut#2981 (a2a input-required hold): downstream symptom, kubernaut-side slice.
- Any mock-side (kubernaut repo) change: the owner closed #2980; the mock's verbatim
  serve is correct fidelity.
