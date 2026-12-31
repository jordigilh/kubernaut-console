# Implementation Plan: #520 — phase-aware signal selectors in deploy-mock-llm.sh

> Plan **v2** (2026-12-30), rebased onto origin/main `37563881` after #514
> landed mid-flight on branch `fix/520-signal-scenario-phase-split`. Plan of
> record per repo convention; the ratification record is issue #520.

## 0. Bounding (owner directives, standing)

- Owner merges every PR; never force-push, never resolve CodeRabbit threads
  without authorization. Dead-but-tested layering, no dual mode, no flag.
- Merge-ready = every CodeRabbit comment addressed under the
  `coderabbit-review-loop` skill, or escalated; no third path.
- Do-not-reflag residuals stand: #379 retargetKeys contract; #380
  owner-accepted unfenced-deletion residual.
- Gates: this slice touches `e2e/live/scripts/deploy-mock-llm.sh` and its
  regression harness `test-deploy-mock-llm.sh` (bash+python, no ts/vitest
  surface). Gate = the harness green + shellcheck clean; eslint/tsc
  untouched (no TS delta). Cells follow the harness's existing convention
  (plain asserts; the file carries no cell-ID scheme).
- kubernaut#2980 (mock-side belt) is CLOSED unmerged; the kubernaut-side
  phase guard stays defense-in-depth. This fix removes the mismatch at its
  source, per #520's "braces" option 2.

## 1. RCA (receipts)

- `emit_signal_selector` matched by `signal_patterns` only. Two KA
  conversations carry the signal name: the investigator/RCA conversation
  (advertises `submit_result` → inferred `ka/rca`) and the
  workflow-selection conversation (advertises the three list tools + the
  #760 split submits → inferred `ka/workflow_discovery`, never plain
  `submit_result`). Unscoped, the single selector served the scripted
  `submit_result` verbatim to both — KA's phase guard fail-closed on the
  workflow-selection request (run 52682390733: `tool "submit_result" not
  allowed in phase "workflow_selection"`), retries exhausted to
  `no_matching_workflows`, the session completed without input-required,
  no workflow card rendered, and the live lane's approval-gate journeys
  cascade-failed (misread by the helpers' marker-visible + no-card
  heuristic as an RBAC denial; kubernaut#2981 closed as mis-attributed,
  kubernaut#2969 round-2 comments 8226814893 / 8229721962).
- **#514 (landed on main) fixed the stealing half:** the RCA block is now
  scoped `caller: "ka"` / `phase: "rca"`. But that left the
  workflow-selection conversation matching NOTHING — it falls to the
  default registry, which serves a foreign RCA and still never renders a
  workflow card. #520 completes the split with the missing half.
- Only KA conversations hit the mock-LLM for these fixtures (ADR-045 /
  ka-approval.md: AA's AI provider is KA only; AF conversations advertise
  `kubernaut_*` tools and match their own keyword selectors, which are
  registered earlier and win ties). KA validation-phase requests also
  advertise `submit_result` and infer `rca` — behavior-preserving
  (adversarial round 1, note 2).
- Upstream sibling pattern: `phaseIsolationScenarios2498`
  (scenario_history_selection_2496.go:57-79) splits one signal across
  `CallerKA+PhaseRCA` and `CallerKA+PhaseWorkflowDiscovery` selectors.
  DD-TEST-017 documents the `caller`/`phase` selector keys; #2724 the
  typed RCA fields.

## 2. Fix (surgical, at the generator)

`emit_signal_selector` emits per fixture signal, in addition to #514's
RCA block (unchanged): a **workflow-selection block**
(`<sel>_wf_select`): `caller: "ka"`, `phase: "workflow_discovery"`, same
`signal_patterns`, `match_last_only: false` (shape consistency only —
`Match()` gates only keyword matching on that flag; signal patterns read
Content/AllText regardless, selector.go:52-70), the same real
`workflow_id` (fail-closed `workflow_uuid`, shared lookup),
`action_type` (feeds the `list_workflows` planner args, openai.go:317),
typed RCA fields (`root_cause`/`severity`/`contributing_factors`), and
`tool_call: {name: "submit_result_with_workflow"}` with no arguments.
Because `submit_result_with_workflow` is a discovery-tool name
(`isDiscoveryToolName`, tool_policy.go:79-86), `hasDiscoveryOverride`
suppresses the verbatim script serve on three-step requests and routes the
conversation through the three-step planner; the final split submit is
rebuilt from the typed fields by `respondWithSubmitToolCall`. On a
split-only request (no list tools — a shape the live lane never sends),
the configured call is served and `buildToolArguments` synthesizes the
complete `analysisJSON` payload from the typed fields BECAUSE the args
are nil (response/openai.go:185-186) — the no-arguments choice is
load-bearing, and copied-in arguments would shadow the synthesis.
A `phase: workflow_selection` selector would be rejected without
workflow_id upstream (overrides.go:355-364); `workflow_discovery` is
also the scope KA's split-tool requests actually infer.

The three new names join the `scenarios:` `confidence: 0.95` override
loop (BR-KA-016: the submitted workflow's score comes from the override;
zero would trip the AA's low-confidence human-review routing).

Net effect: the workflow-selection conversation matches its own selector,
runs the real discovery protocol, submits `submit_result_with_workflow`
with the catalog UUID, KA holds input-required, and the console renders
the workflow card.

## 3. Acceptance cells (harness, `test-deploy-mock-llm.sh`)

RED pre-fix (verified on main's generator): selector count 24→27 plus the
wf_select key lookups. #514's property sweep is extended, not replaced:
signal-driven selectors stay `caller: "ka"`, with `phase: "rca"` keeping
`submit_result` and `phase: "workflow_discovery"` requiring the
split-submit name plus the planner inputs (workflow_id, action_type,
typed RCA); keyword-driven selectors stay af-gated untouched. A companion
loop pins that each wf_select block shares its signal's pattern and
registered catalog UUID. The scenarios census and confidence-override
assertions grow the three names. Do NOT assert that every post-discovery
turn submits — `DiscoveryComplete` serves the split submit only when
`hasSplit && !resolved` (adversarial round 1, note 4).

The local-mode and fail-closed probes (`--ns-suffix` required,
unregistered workflow, cluster_id omission) are unchanged and stay green.

## 3.1 REFACTOR examination (post-GREEN)

Examined `emit_signal_selector` for restructuring: the only duplication
the batch grew is the typed-fields stanza shared by the two sibling
blocks. **Null — no extraction warranted** (repo precedent 2e95ef6e):
a shared-fragment helper would take 5 positional parameters plus
heredoc interpolation for net-positive line delta; the script's existing
interpolation helpers exist for optional single lines (cluster_id), not
repeated stanzas; the duplicated stanza is explicit and greppable.

## 4. Out of scope

- Any kubernaut-side change (belt #2980 stays closed; phase guard is
  defense-in-depth).
- The #339 evidence run and v1.6.0-rc cut are downstream consumers, not
  part of this slice.
