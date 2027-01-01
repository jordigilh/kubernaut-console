#!/usr/bin/env bash
# Deploy the mock-llm CI provider into a Kind cluster (llm_mode=mock).
#
# Mirrors upstream's DD-TESTING-011 pattern: the stack is already configured
# OpenAI-compatible against http://mock-llm.<ns>.svc.cluster.local:8080 (the
# provision step passes that endpoint to setup-demo-infra); this script makes
# the service actually exist. It runs AFTER catalog seeding so the scenario
# overrides can carry the registered workflows' real IDs, and BEFORE the
# Playwright suite — KubernautAgent only calls the LLM at investigation time.
#
# The image ships with the full default scenario registry
# (scenarios.DefaultRegistryFull); the ConfigMap only overrides the workflow
# IDs of the default scenarios whose counterpart demo workflows are
# registered, so text-mode submissions reference the trusted catalog
# (upstream verifies submitted workflow IDs against catalog status).
set -uo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=kind-command-helpers.sh
# shellcheck disable=SC1091
source "$SCRIPT_DIR/kind-command-helpers.sh"

KUBECONFIG_PATH=""
CLUSTER_NAME=""
IMAGE=""
IMAGE_ARCHIVE=""
NAMESPACE="kubernaut-system"
NS_SUFFIX=""
CLUSTER_ID=""

while [[ $# -gt 0 ]]; do
  case "$1" in
    --kubeconfig) KUBECONFIG_PATH="${2:-}"; shift 2 ;;
    --cluster-name) CLUSTER_NAME="${2:-}"; shift 2 ;;
    --image) IMAGE="${2:-}"; shift 2 ;;
    --image-archive) IMAGE_ARCHIVE="${2:-}"; shift 2 ;;
    --namespace) NAMESPACE="${2:-}"; shift 2 ;;
    --ns-suffix) NS_SUFFIX="${2:-}"; shift 2 ;;
    --cluster-id) CLUSTER_ID="${2:-}"; shift 2 ;;
    *) echo "error: unknown argument $1" >&2; exit 2 ;;
  esac
done

[[ -n "$KUBECONFIG_PATH" ]] || { echo "error: --kubeconfig is required" >&2; exit 2; }
[[ -n "$CLUSTER_NAME" ]] || { echo "error: --cluster-name is required" >&2; exit 2; }
[[ -n "$IMAGE" ]] || { echo "error: --image is required" >&2; exit 2; }
[[ -n "$IMAGE_ARCHIVE" && -f "$IMAGE_ARCHIVE" ]] || { echo "error: --image-archive must name an existing mock-llm tar" >&2; exit 2; }
# The selector keywords are the fixture namespaces, and their no-collision
# guarantee requires the run suffix: without it, "console-e2e-approval" is a
# boundary-match for conversations about "console-e2e-approval-2" (both
# fixtures coexist). A namespace's af and ka selectors now SHARE the
# keyword (#519) — the upstream caller/phase gate disambiguates the lanes,
# so the first-registered tie rule applies within a lane, never across.
[[ -n "$NS_SUFFIX" ]] || { echo "error: --ns-suffix is required (the live lane always runs with r\${GITHUB_RUN_ID})" >&2; exit 2; }

# Default mock-llm scenarios -> demo-scenarios catalog workflow names. Only
# the workflow_id is overridable via the YAML config (config.ScenarioOverride);
# the discovery-based tool protocol returns real catalog workflows regardless.
declare -A SCENARIO_WORKFLOW_MAP=(
  [oomkilled]="increase-memory-limits-v1"
  [crashloop]="crashloop-rollback-v1"
)

# Resolve a registered workflow's catalog UUID. Fail closed: every mapped
# workflow must be registered — a missing ID would silently leave a
# deterministic default UUID that catalog verification rejects.
workflow_uuid() {
  local workflow_name="$1" workflow_id
  workflow_id="$(kubectl_with_timeout --kubeconfig "$KUBECONFIG_PATH" \
    get remediationworkflow "$workflow_name" -n "$NAMESPACE" \
    -o jsonpath='{.status.workflowId}' 2>/dev/null || true)"
  [[ -n "$workflow_id" ]] || {
    echo "error: workflow ${workflow_name} has no registered catalog ID in ${NAMESPACE}" >&2
    exit 1
  }
  printf '%s\n' "$workflow_id"
}

echo "==> Loading ${IMAGE} into Kind cluster ${CLUSTER_NAME}"
run_bounded "$KIND_RUNTIME_PROCESS_TIMEOUT_SECONDS" \
  kind load image-archive --name "$CLUSTER_NAME" "$IMAGE_ARCHIVE"

echo "==> Building scenario overrides from the registered catalog"
overrides_yaml="scenarios:"
for scenario in "${!SCENARIO_WORKFLOW_MAP[@]}"; do
  overrides_yaml+=$'\n'"  ${scenario}:"$'\n'"    workflow_id: $(workflow_uuid "${SCENARIO_WORKFLOW_MAP[$scenario]}")" || exit 1
done
# respondWithSubmitToolCall rebuilds the final submit from typed cfg fields
# (ToolCallArgs are nilled); the AA's human-review routing keys on
# cfg.Confidence, which the scenarios: override map CAN set on
# selector-registered scenarios (registry_default.go:181). Without this,
# analysisJSON emits confidence 0 and the AA marks "Low confidence
# workflow, requires human review".
for selector in console_e2e_signal_statefulset console_e2e_signal_memory console_e2e_signal_crashloop \
  console_e2e_signal_statefulset_wf_select console_e2e_signal_memory_wf_select console_e2e_signal_crashloop_wf_select \
  console_e2e_approval console_e2e_approval_decline console_e2e_approvals_review \
  console_e2e_approvals_review_2 console_e2e_full_remediation console_e2e_lifecycle \
  console_e2e_audit_lifecycle console_e2e_339_a console_e2e_339_b console_e2e_339_p console_e2e_339_q console_e2e_339_r console_e2e_339_s \
  console_e2e_approval_discovery console_e2e_approval_decline_discovery console_e2e_approval_dismiss_discovery \
  console_e2e_approvals_review_discovery console_e2e_approvals_review_2_discovery \
  console_e2e_audit_lifecycle_discovery console_e2e_lifecycle_discovery console_e2e_lifecycle_oom_discovery; do
  overrides_yaml+=$'\n'"  ${selector}:"$'\n'"    confidence: 0.95"
done

# ---------------------------------------------------------------------------
# Scenario selectors: the live specs' chat messages and the signals their
# fixtures produce. The default registry has no scenario for the statefulset
# PVC signal (KubeStatefulSetReplicasMismatch) or the memory-leak fixture's
# predicted-exhaustion signal, and the specs assert exact workflow cards, so
# the ConfigMap must carry console-owned selectors (config.ScenarioSelectorOverride,
# same mechanism as upstream's afKeywordYAML and mock-llm.yaml fixtures).
#
# Interactive flows script the ADR-009 §13 3-deep chain
# (kubernaut_investigate -> kubernaut_discover_workflows ->
# kubernaut_present_decision) so the console renders a real RCA card and
# real catalog workflow options; the autonomous flow scripts
# kubernaut_remediate -> kubernaut_watch (prompt.txt's autonomous mode).
# Keywords are the fixture namespaces: unique per (namespace, caller,
# phase) lane — a fixture's af and ka selectors share the namespace
# keyword and are disambiguated by the upstream caller/phase gate (#519);
# the numeric infixes prevent substring collisions between related
# namespaces, and match_last_only is false so the
# chain keeps matching after tool results join the conversation.
# ---------------------------------------------------------------------------

fixture_ns() {
  local base="$1"
  if [[ -n "$NS_SUFFIX" ]]; then
    printf '%s-%s\n' "$base" "$NS_SUFFIX"
  else
    printf '%s\n' "$base"
  fi
}

cluster_id_arg_yaml() {
  # Fleet journeys target the spoke; local journeys must omit cluster_id.
  # Emits the cluster_id line plus the trailing description line together:
  # command substitution strips trailing newlines, so emitting cluster_id
  # alone on its own heredoc line would splice it onto the next line.
  local description="$1"
  if [[ -n "$CLUSTER_ID" ]]; then
    printf '            cluster_id: "%s"\n' "$CLUSTER_ID"
  fi
  printf '            description: "%s"\n' "$description"
}

cluster_id_line_yaml() {
  # cluster_id only, with no trailing description line — for tool argument
  # blocks that carry no description field (e.g. kubernaut_investigate).
  # Fleet journeys target the spoke; local journeys must omit cluster_id.
  if [[ -n "$CLUSTER_ID" ]]; then
    printf '            cluster_id: "%s"\n' "$CLUSTER_ID"
  fi
}

# emit_interactive_selector <selector-name> <ns> <kind> <name> <api-version>
#   <workflow-name> <severity> <summary> [alternative-workflow ...]
# Renders one investigate -> discover -> present_decision chain. Workflow
# options carry the real catalog UUID and name the specs assert; the
# present_decision payload carries rr_id (resolved from the investigate
# result) because the Console's execute path reads it from the decision
# artifact to drive kubernaut_select_workflow.
# The typed RCA fields (root_cause/severity/contributing_factors, kubernaut#2732)
# and workflow_id matter beyond the chat chain: an INTERACTIVE session's
# discover re-extracts the RCA from the AF conversation (which matches this
# keyword selector, not the signal selector), and respondWithRCAExtraction
# serves rcaOnlyJSON built from these typed cfg fields — without them the
# extraction is empty and select_workflow blocks with "RCA requires human
# review" (runs 46455858181-46482610734: the autonomous path selects fine
# from the stored signal-selector RCA; only the interactive Execute path
# failed). No remediation_target: a hardcoded target fails the
# apiVersionValidationGate across fixtures.
emit_interactive_selector() {
  local sel_name="$1" ns="$2" kind="$3" name="$4" api_version="$5" \
    workflow_name="$6" severity="$7" summary="$8"
  shift 8
  local uuid option_yaml="" alt_name alt_uuid
  uuid="$(workflow_uuid "$workflow_name")" || exit 1
  option_yaml="                - workflow_id: \"${uuid}\"
                  name: \"${workflow_name}\"
                  description: \"Recommended remediation for this fixture\"
                  risk: \"low\"
                  recommended: true"
  for alt_name in "$@"; do
    alt_uuid="$(workflow_uuid "$alt_name")" || exit 1
    option_yaml+=$'\n'"                - workflow_id: \"${alt_uuid}\"
                  name: \"${alt_name}\"
                  description: \"Valid lower-confidence alternative\"
                  risk: \"medium\""
  done
  cat <<YAML
      - name: "${sel_name}"
        caller: "af"
        keywords: ["${ns}"]
        match_last_only: false
        workflow_id: "${uuid}"
        root_cause: "${summary}"
        severity: "${severity}"
        contributing_factors:
          - "Fixture condition intentionally induced for the live lane"
        tool_call:
          name: "kubernaut_investigate"
          arguments:
            namespace: "${ns}"
            kind: "${kind}"
            name: "${name}"
            api_version: "${api_version}"
            # Fleet journeys target the spoke: AF's federated scope checker
            # has no local fallback when Fleet is enabled (DD-FLEET-015), so
            # an investigate without cluster attribution fails closed with
            # missing_cluster_attribution -> "scope validation unavailable"
            # (kubernaut#2787, run 47616757511: every fleet investigation
            # died at RR creation in 6ms). Local journeys must omit it.
$(cluster_id_line_yaml)
            # AF's Mode Detection (prompt.txt): "investigate and present
            # remediations for approval" must declare full_remediation so
            # workflow discovery is available in the same conversation
            # (phase-2 consent only gates the investigate-only default).
            # Phase 3 still requires the user's Execute click — exactly the
            # approval-gate flow the specs assert.
            interaction_mode: "full_remediation"
        next_tool_call:
          name: "kubernaut_discover_workflows"
          arguments:
            rr_id: "\$from_tool:kubernaut_investigate:rr_id"
          next_tool_call:
            name: "kubernaut_present_decision"
            arguments:
              session_id: "console-e2e"
              rr_id: "\$from_tool:kubernaut_investigate:rr_id"
              summary: "${summary}"
              rca:
                severity: "${severity}"
                confidence: 0.95
                causal_chain:
                  - "Signal: ${kind}/${name} in ${ns} is degraded"
                  - "Root cause: scripted console live-E2E fixture condition"
                target: "${kind}/${name} in ${ns}"
                tool_calls_count: 3
                llm_turns: 3
              options:
${option_yaml}
YAML
}

# emit_autonomous_selector <selector-name> <ns> <kind> <name> <api-version> <description>
# Renders the remediate -> watch chain for the "just fix it" flows.
emit_autonomous_selector() {
  local sel_name="$1" ns="$2" kind="$3" name="$4" api_version="$5" description="$6"
  cat <<YAML
      - name: "${sel_name}"
        caller: "af"
        keywords: ["${ns}"]
        match_last_only: false
        tool_call:
          name: "kubernaut_remediate"
          arguments:
            namespace: "${ns}"
            kind: "${kind}"
            name: "${name}"
            api_version: "${api_version}"
$(cluster_id_arg_yaml "${description}")
        next_tool_call:
          name: "kubernaut_watch"
          arguments:
            name: "\$from_tool:kubernaut_remediate:rr_id"
YAML
}

# emit_signal_selector <selector-name> <signal-pattern> <workflow-name>
#   <action-type> <severity> <ns> <kind> <name> <api-version>
# Signal-based selectors steer KubernautAgent's internal investigator loop
# for the fixture signals. Two payload paths must BOTH be complete:
#   - The typed fields (root_cause/severity/contributing_factors, kubernaut#2732
#     / PR #2733) flow into analysisJSON for the split-submit turns
#     (respondWithSubmitToolCall rebuilds those from typed cfg fields).
#   - The scripted tool_call's ARGUMENTS are served verbatim by the DAG on the
#     FIRST turn of every new conversation — including the validation
#     self-correction restarts. Without arguments there, every session burns a
#     parse-level retry and every correction turn fails "empty JSON content" →
#     HumanReviewNeeded → select blocked with "RCA requires human review"
#     (run 46469495396: 2 submit_result + 1 workflow submit per session, the
#     first always parse-failing; selects failing on exactly that flag).
# The arguments carry a complete target-less RCA (a remediation_target
# would fail the apiVersionValidationGate across the fixtures sharing the
# signal) — but NO selected_workflow: run 46251962141 and 46477198690 both
# show a workflow binding in the RCA-phase submit fails selection
# validation before discovery has populated the session allowlist
# (HumanReviewNeeded → select blocked); run 46234907586's workflow-less
# payload parsed clean with no review gate.
# force_text is deliberately NOT set: run 46420471770 showed it breaks the
# discovery turns, which need tool calls for the three-step protocol.
#
# #520: emits TWO phase-scoped blocks per signal. #514 scoped the RCA block
# so it stops stealing KA's discovery-phase requests, but left that
# conversation without a selector (it fell to the default registry, which
# serves a foreign RCA — no workflow card, approval-gate journeys time
# out). The wf_select block completes the split: it matches the
# workflow-selection conversation (inferred ka/workflow_discovery from the
# advertised #760 split submits) and carries the split name, a
# discovery-tool name, so the mock's discoveryOverride routes the
# conversation through the three-step planner and the final submit is
# rebuilt from the typed fields (mirrors upstream
# phaseIsolationScenarios2498, scenario_history_selection_2496.go:57-79).
emit_signal_selector() {
  local sel_name="$1" signal="$2" workflow_name="$3" action_type="$4" severity="$5" ns="$6" kind="$7" name="$8" api_version="$9"
  # ${10} (optional): "no_workflow" switches the discovery companion to the
  # no-workflow shape for DELIBERATELY INERT fixtures (#525) — see the
  # companion block below.
  local companion_mode="${10:-}" uuid rca_identity_lines=""
  # The no-workflow pair must not depend on a catalog workflow the inert
  # fixture is designed never to match — resolve the uuid (a live
  # fail-closed kubectl lookup) and emit the identity lines only for the
  # workflow-bearing shapes. rca_identity_lines is assigned (never
  # declare-only) so the heredoc's expansion stays safe under `set -u`.
  if [ "$companion_mode" != "no_workflow" ]; then
    uuid="$(workflow_uuid "$workflow_name")" || exit 1
    rca_identity_lines=$(printf '        workflow_id: "%s"\n        action_type: "%s"' "$uuid" "$action_type")
  fi
  cat <<YAML
      - name: "${sel_name}"
        # Scoped to the autonomous RCA submission: signal_patterns alone match
        # ANY request whose accumulated conversation carries the signal name
        # (extractSignal greps the stored text, so a prior autonomous
        # investigation's signal_name leaks into interactive discovery-phase
        # requests and steals them, serving a phase-illegal submit_result that
        # KA's trusted phase policy rejects — the lane-wide stall, #514).
        caller: "ka"
        phase: "rca"
        signal_patterns: ["${signal}"]
        match_last_only: false
${rca_identity_lines}
        root_cause: "Scripted console live-E2E root cause for ${kind}/${name} in ${ns} (${signal})."
        severity: "${severity}"
        contributing_factors:
          - "Fixture condition intentionally induced for the live lane"
          - "Signal ${signal} fired from the fixture's Prometheus rule"
        tool_call:
          name: "submit_result"
          arguments:
            root_cause_analysis:
              summary: "Scripted console live-E2E root cause for ${kind}/${name} in ${ns} (${signal})."
              severity: "${severity}"
              signal_name: "${signal}"
              contributing_factors:
                - "Fixture condition intentionally induced for the live lane"
                - "Signal ${signal} fired from the fixture's Prometheus rule"
              causal_chain:
                - "Signal: ${kind}/${name} degraded (${signal})"
                - "Investigation correlated the fixture condition to the alert"
                - "Root cause: scripted console live-E2E fixture condition"
            severity: "${severity}"
            confidence: 0.95
            investigation_outcome: "actionable"
            actionable: true
YAML
  if [ "$companion_mode" = "no_workflow" ]; then
    # #525: the memory fixtures are DELIBERATELY inert (setup-fixtures.sh's
    # inert-fixture contract: namespace environment=development and the alert
    # fires at severity warning, while every memory catalog workflow carries
    # [critical, high] over [production, staging]) — zero candidates at any
    # severity, and the specs that use these fixtures (approval-gate dismiss,
    # cancel, consent-gate, contract) drive the no_matching_workflows path
    # through the "No action needed" escape hatch. The workflow-bearing
    # companion shape is WRONG here: it routes KA's discovery conversation
    # into the mock's three-step planner, which can never establish
    # membership against the inert fixture (mock receipt: "workflow discovery
    # unresolved: workflow target was not returned by list_workflows" ×3) and
    # KA dies in the parse-level retry/self-correction loop
    # (workflow_discovery_failed:llm_parsing_error) before the interactive
    # chain reaches present_decision. This companion scripts the
    # submit_result_no_workflow name with NO workflow_id: because
    # submit_result_no_workflow is not a discovery-tool name
    # (mock-llm tool_policy.go isDiscoveryToolName), hasDiscoveryOverride
    # stays false and the configured call is served on the discovery
    # conversation's FIRST turn — KA's sentinel classifies it as a clean
    # no_matching_workflows (kubernaut investigator_workflow_selection.go
    # classifyWorkflowSubmitToolCall) and the discovery completes without
    # touching the planner or the empty catalog. With nil arguments the mock
    # synthesizes the no-workflow payload from the typed RootCause/Severity/
    # SignalName fields only (kubernaut, test/services/mock-llm/response/
    # openai.go, buildToolArguments's ToolSubmitResultNoWorkflow case —
    # contributing_factors/confidence are not part of that payload shape),
    # hence signal_name below. The mock's selector validator requires a
    # tool_call name on every selector (config/overrides.go
    # validateScenarioSelector), hence the explicit script.
    cat <<YAML
      - name: "${sel_name}_wf_select"
        caller: "ka"
        phase: "workflow_discovery"
        signal_patterns: ["${signal}"]
        match_last_only: false
        signal_name: "${signal}"
        root_cause: "Scripted console live-E2E root cause for ${kind}/${name} in ${ns} (${signal})."
        severity: "${severity}"
        contributing_factors:
          - "Fixture condition intentionally induced for the live lane"
          - "Signal ${signal} fired from the fixture's Prometheus rule"
        tool_call:
          name: "submit_result_no_workflow"
YAML
  else
    cat <<YAML
      - name: "${sel_name}_wf_select"
        caller: "ka"
        phase: "workflow_discovery"
        signal_patterns: ["${signal}"]
        match_last_only: false
        workflow_id: "${uuid}"
        action_type: "${action_type}"
        root_cause: "Scripted console live-E2E root cause for ${kind}/${name} in ${ns} (${signal})."
        severity: "${severity}"
        contributing_factors:
          - "Fixture condition intentionally induced for the live lane"
          - "Signal ${signal} fired from the fixture's Prometheus rule"
        tool_call:
          # Deliberately no arguments. On KA's phase-3 requests (three-step
          # tools advertised, toolDefinitionsForPhase/DD-KA-019),
          # hasDiscoveryOverride suppresses this script and the discovery
          # planner owns the conversation, rebuilding the final submit from
          # the typed fields. On a split-only request (no list tools — a
          # shape the live lane never sends), the configured call IS
          # served, and buildToolArguments then synthesizes the complete
          # analysisJSON payload from the typed fields BECAUSE the args are
          # nil (kubernaut@5208c1e28dda,
          # test/services/mock-llm/response/openai.go, buildToolArguments)
          # — copied-in arguments would shadow that synthesis.
          name: "submit_result_with_workflow"
YAML
  fi
}

# emit_discovery_selector <selector-name> <ns> <workflow-name> <action-type> <severity> <summary>
# KA's internal workflow-discovery completion (caller ka, phase
# workflow_discovery). The interactive journey's conversation carries the
# fixture namespace, but per the upstream selector gate's caller+phase
# matching (kubernaut@6431bfa0 selector.go) the af-gated chat selectors
# cannot match a KA request and the rca-phase signal selectors cannot
# either, so this request fell to the default registry — which serves a
# workflow the fixture never registered, the discovery loop idles, the
# watchdog expires, and no investigation_summary artifact is ever produced
# (the #519 summary-render stall, live-traced on the approval fixture).
# The selector carries the FIXTURE's registered workflow id — exactly what
# the default registry cannot know (upstream 2496 pattern,
# test/services/mock-llm/scenarios/scenario_history_selection_2496.go:73-76).
# Selector-level root_cause/severity/workflow_id/action_type are the
# MINIMUM the discovery-phase submit rebuild is ASSUMED to need (upstream
# 2496 pattern); sufficiency of this thin typed set is a live-validation
# watch-item (#519 plan §1 "What the suite cannot catch", item d) —
# deliberately no contributing_factors, which the interactive and signal
# emitters set for their own rebuild paths. action_type IS carried: the
# discovery planner queries list_workflows by it (the same constraint the
# signal selectors' action_type pin records). The served arguments carry
# confidence/investigation_outcome/actionable in parity with
# emit_signal_selector, the other ka-caller submit on the same rebuild
# path (its both-paths-complete rule, kubernaut#2732/#497 run evidence).
emit_discovery_selector() {
  local sel_name="$1" ns="$2" workflow_name="$3" action_type="$4" severity="$5" summary="$6"
  local uuid
  uuid="$(workflow_uuid "$workflow_name")" || exit 1
  cat <<YAML
      - name: "${sel_name}"
        caller: "ka"
        phase: "workflow_discovery"
        keywords: ["${ns}"]
        match_last_only: false
        workflow_id: "${uuid}"
        action_type: "${action_type}"
        root_cause: "${summary}"
        severity: "${severity}"
        tool_call:
          name: "submit_result_with_workflow"
          arguments:
            workflow_id: "${uuid}"
            root_cause_analysis:
              summary: "${summary}"
              severity: "${severity}"
            confidence: 0.95
            investigation_outcome: "actionable"
            actionable: true
YAML
}

selectors_yaml="scenario_selectors:"
selectors_yaml+=$'\n'"$(emit_interactive_selector console_e2e_approval \
  "$(fixture_ns console-e2e-approval)" StatefulSet kv-store apps/v1 \
  fix-statefulset-pvc-v1 critical \
  "The kv-store StatefulSet has a replica stuck Pending because its PVC cannot bind.")" || exit 1
selectors_yaml+=$'\n'"$(emit_discovery_selector console_e2e_approval_discovery \
  "$(fixture_ns console-e2e-approval)" fix-statefulset-pvc-v1 FixStatefulSetPVC critical \
  "The kv-store StatefulSet has a replica stuck Pending because its PVC cannot bind.")" || exit 1
# #214: the audit-lifecycle spec drives its own full remediation on the
# dedicated statefulset-pvc fixture to seed a real correlation ID — the same
# 3-deep interactive chain and deterministic fix-statefulset-pvc-v1 decision
# as the approval fixture (CodeRabbit: without this selector the namespace
# falls to the default registry, which has no StatefulSet PVC scenario).
selectors_yaml+=$'\n'"$(emit_interactive_selector console_e2e_audit_lifecycle \
  "$(fixture_ns console-e2e-audit-lifecycle)" StatefulSet kv-store apps/v1 \
  fix-statefulset-pvc-v1 critical \
  "The kv-store StatefulSet has a replica stuck Pending because its PVC cannot bind.")" || exit 1
selectors_yaml+=$'\n'"$(emit_discovery_selector console_e2e_audit_lifecycle_discovery \
  "$(fixture_ns console-e2e-audit-lifecycle)" fix-statefulset-pvc-v1 FixStatefulSetPVC critical \
  "The kv-store StatefulSet has a replica stuck Pending because its PVC cannot bind.")" || exit 1
selectors_yaml+=$'\n'"$(emit_interactive_selector console_e2e_approval_decline \
  "$(fixture_ns console-e2e-approval-2)" StatefulSet kv-store apps/v1 \
  fix-statefulset-pvc-v1 critical \
  "The kv-store StatefulSet has a replica stuck Pending because its PVC cannot bind.")" || exit 1
selectors_yaml+=$'\n'"$(emit_discovery_selector console_e2e_approval_decline_discovery \
  "$(fixture_ns console-e2e-approval-2)" fix-statefulset-pvc-v1 FixStatefulSetPVC critical \
  "The kv-store StatefulSet has a replica stuck Pending because its PVC cannot bind.")" || exit 1
# #225/#301 approvals-review: the independent second-operator RAR journeys
# run on their own statefulset-pvc fixtures. Without selectors every
# approvals-review conversation falls to the default registry, which serves
# a memory-eater RCA with an EMPTY summary — and the default registry's RCA
# is not routed through the AF interactive chain, so no decision card ever
# renders and waitForInvestigationSummaryOrFailure can never pass (issue #309 class 1:
# runs 48805765991 and 48844115615, both modes, browser error-context shows
# exactly the default-registry bubble with summary ""). Same kv-store chain
# as the sibling approval fixtures — #301 created fixtures.list entries but
# these two selectors were missed.
selectors_yaml+=$'\n'"$(emit_interactive_selector console_e2e_approvals_review \
  "$(fixture_ns console-e2e-approvals-review)" StatefulSet kv-store apps/v1 \
  fix-statefulset-pvc-v1 critical \
  "The kv-store StatefulSet has a replica stuck Pending because its PVC cannot bind.")" || exit 1
selectors_yaml+=$'\n'"$(emit_interactive_selector console_e2e_approvals_review_2 \
  "$(fixture_ns console-e2e-approvals-review-2)" StatefulSet kv-store apps/v1 \
  fix-statefulset-pvc-v1 critical \
  "The kv-store StatefulSet has a replica stuck Pending because its PVC cannot bind.")" || exit 1
selectors_yaml+=$'\n'"$(emit_discovery_selector console_e2e_approvals_review_discovery \
  "$(fixture_ns console-e2e-approvals-review)" fix-statefulset-pvc-v1 FixStatefulSetPVC critical \
  "The kv-store StatefulSet has a replica stuck Pending because its PVC cannot bind.")" || exit 1
selectors_yaml+=$'\n'"$(emit_discovery_selector console_e2e_approvals_review_2_discovery \
  "$(fixture_ns console-e2e-approvals-review-2)" fix-statefulset-pvc-v1 FixStatefulSetPVC critical \
  "The kv-store StatefulSet has a replica stuck Pending because its PVC cannot bind.")" || exit 1
selectors_yaml+=$'\n'"$(emit_interactive_selector console_e2e_approval_dismiss \
  "$(fixture_ns console-e2e-approval-3)" Deployment memory-eater apps/v1 \
  increase-memory-limits-v1 warning \
  "The memory-eater Deployment is OOMKilled and CrashLoopBackOff.")" || exit 1
selectors_yaml+=$'\n'"$(emit_discovery_selector console_e2e_approval_dismiss_discovery \
  "$(fixture_ns console-e2e-approval-3)" increase-memory-limits-v1 IncreaseMemoryLimits warning \
  "The memory-eater Deployment is OOMKilled and CrashLoopBackOff.")" || exit 1
selectors_yaml+=$'\n'"$(emit_interactive_selector console_e2e_cancel \
  "$(fixture_ns console-e2e-cancel)" Deployment memory-eater apps/v1 \
  increase-memory-limits-v1 warning \
  "The memory-eater Deployment is OOMKilled and CrashLoopBackOff.")" || exit 1
selectors_yaml+=$'\n'"$(emit_interactive_selector console_e2e_contract_sse \
  "$(fixture_ns console-e2e-contract)" Deployment memory-eater apps/v1 \
  increase-memory-limits-v1 warning \
  "The memory-eater Deployment is OOMKilled and CrashLoopBackOff.")" || exit 1
selectors_yaml+=$'\n'"$(emit_interactive_selector console_e2e_contract_rr \
  "$(fixture_ns console-e2e-contract-2)" Deployment memory-eater apps/v1 \
  increase-memory-limits-v1 warning \
  "The memory-eater Deployment is OOMKilled and CrashLoopBackOff.")" || exit 1
selectors_yaml+=$'\n'"$(emit_interactive_selector console_e2e_contract_summary \
  "$(fixture_ns console-e2e-contract-3)" Deployment worker apps/v1 \
  crashloop-rollback-v1 high \
  "The worker Deployment is in CrashLoopBackOff after a bad release." \
  rollback-deployment-v1 crashloop-rollback-risk-v1)" || exit 1
selectors_yaml+=$'\n'"$(emit_interactive_selector console_e2e_full_remediation \
  "$(fixture_ns console-e2e-full-remediation-3)" Deployment worker apps/v1 \
  crashloop-rollback-v1 high \
  "The worker Deployment is in CrashLoopBackOff after a bad release." \
  rollback-deployment-v1 crashloop-rollback-risk-v1)" || exit 1
selectors_yaml+=$'\n'"$(emit_interactive_selector console_e2e_lifecycle \
  "$(fixture_ns console-e2e-lifecycle-3)" Deployment worker apps/v1 \
  crashloop-rollback-v1 high \
  "The worker Deployment is in CrashLoopBackOff after a bad release." \
  rollback-deployment-v1 crashloop-rollback-risk-v1)" || exit 1
selectors_yaml+=$'\n'"$(emit_discovery_selector console_e2e_lifecycle_discovery \
  "$(fixture_ns console-e2e-lifecycle-3)" crashloop-rollback-v1 RollbackDeployment high \
  "The worker Deployment is in CrashLoopBackOff after a bad release.")" || exit 1
selectors_yaml+=$'\n'"$(emit_interactive_selector console_e2e_lifecycle_oom \
  "$(fixture_ns console-e2e-lifecycle-2)" Deployment memory-eater apps/v1 \
  increase-memory-limits-v1 warning \
  "The memory-eater Deployment is OOMKilled and CrashLoopBackOff.")" || exit 1
selectors_yaml+=$'\n'"$(emit_discovery_selector console_e2e_lifecycle_oom_discovery \
  "$(fixture_ns console-e2e-lifecycle-2)" increase-memory-limits-v1 IncreaseMemoryLimits warning \
  "The memory-eater Deployment is OOMKilled and CrashLoopBackOff.")" || exit 1
selectors_yaml+=$'\n'"$(emit_interactive_selector console_e2e_consent_gate \
  "$(fixture_ns console-e2e-consent-gate)" Deployment memory-eater apps/v1 \
  increase-memory-limits-v1 warning \
  "The memory-eater Deployment is OOMKilled and CrashLoopBackOff.")" || exit 1
selectors_yaml+=$'\n'"$(emit_autonomous_selector console_e2e_autonomous_fix \
  "$(fixture_ns console-e2e-autonomous-fix-3)" StatefulSet kv-store apps/v1 \
  "Autonomous console live-E2E fix for the kv-store PVC binding failure")" || exit 1
selectors_yaml+=$'\n'"$(emit_signal_selector console_e2e_signal_statefulset \
  kubestatefulsetreplicasmismatch fix-statefulset-pvc-v1 FixStatefulSetPVC critical \
  "$(fixture_ns console-e2e-autonomous-fix-3)" StatefulSet kv-store apps/v1)" || exit 1
selectors_yaml+=$'\n'"$(emit_signal_selector console_e2e_signal_memory \
  containermemoryexhaustionpredicted increase-memory-limits-v1 IncreaseMemoryLimits warning \
  "$(fixture_ns console-e2e-consent-gate)" Deployment memory-eater apps/v1 no_workflow)" || exit 1
# The no_workflow mode above ignores the workflow/action_type positional
# args (no workflow_uuid lookup, no identity emission) — they are kept here
# only for the shared emitter's arity; the inert pair must not depend on a
# catalog workflow it can never match.
# The default registry's crashloop scenario carries crashloop-config-fix /
# RestartDeployment (upstream test fixtures), which no demo-scenarios
# catalog workflow matches — KA's discovery query would return
# result_count=0 and every crashloop-fixture select would fail
# invalid_workflow. This selector aligns the investigator loop's
# classification with the catalog workflow the console presents.
selectors_yaml+=$'\n'"$(emit_signal_selector console_e2e_signal_crashloop \
  kubepodcrashlooping crashloop-rollback-v1 RollbackDeployment high \
  "$(fixture_ns console-e2e-lifecycle-3)" Deployment worker apps/v1)" || exit 1
# #339 (two-context journey): two independent fixture classes, each in its
# own namespace, keyworded to its own suffixed namespace per the #316
# selector discipline. Pane A (chat-entry leg) investigates the crashloop
# fixture — the same deterministic 3-deep chain and catalog alternatives as
# the contract/lifecycle crashloop fixtures; pane B (workspace leg) the
# StatefulSet PVC fixture — the same chain as the approval fixtures. Both
# selectors exist so J-2..J-7's two concurrent conversations each resolve
# their own RR deterministically instead of racing one selector (#309
# class-1 precedent: a fixture namespace without its selector stalls the
# journey at the 300s investigation wait).
selectors_yaml+=$'\n'"$(emit_interactive_selector console_e2e_339_a \
  "$(fixture_ns console-e2e-339-a)" Deployment worker apps/v1 \
  crashloop-rollback-v1 high \
  "The worker Deployment is in CrashLoopBackOff after a bad release." \
  rollback-deployment-v1 crashloop-rollback-risk-v1)" || exit 1
selectors_yaml+=$'\n'"$(emit_interactive_selector console_e2e_339_b \
  "$(fixture_ns console-e2e-339-b)" StatefulSet kv-store apps/v1 \
  fix-statefulset-pvc-v1 critical \
  "The kv-store StatefulSet has a replica stuck Pending because its PVC cannot bind.")" || exit 1
# #339 P-cells (CodeRabbit round 1, owner option A): two MATRIX-ONLY
# statefulset fixtures so P-1..P-3 can drive real MCP tool dispatches
# (select_workflow / approve) through the per-pane clients — executing a
# workflow heals its target, and the journey's a/b fixtures must stay
# unhealed for two-context-journey.spec.ts, which sorts after this
# matrix. Same deterministic chain and class as the approval fixtures;
# each keyworded to its own suffixed namespace per the #316 discipline.
selectors_yaml+=$'\n'"$(emit_interactive_selector console_e2e_339_p \
  "$(fixture_ns console-e2e-339-p)" StatefulSet kv-store apps/v1 \
  fix-statefulset-pvc-v1 critical \
  "The kv-store StatefulSet has a replica stuck Pending because its PVC cannot bind.")" || exit 1
selectors_yaml+=$'\n'"$(emit_interactive_selector console_e2e_339_q \
  "$(fixture_ns console-e2e-339-q)" StatefulSet kv-store apps/v1 \
  fix-statefulset-pvc-v1 critical \
  "The kv-store StatefulSet has a replica stuck Pending because its PVC cannot bind.")" || exit 1
# #339 P-cells (CodeRabbit round 3): executing a workflow heals its
# target and RecentlyRemediated blocks the same workflow on the same
# target for 5m (setup-fixtures.sh), so each EXECUTING P-cell needs its
# own target: r (P-2's invalidation target), s (P-3's disposed pane;
# select-only) — p/q carry the select-only panes and the survivor
# executions land one-per-fixture across the cell order.
selectors_yaml+=$'\n'"$(emit_interactive_selector console_e2e_339_r \
  "$(fixture_ns console-e2e-339-r)" StatefulSet kv-store apps/v1 \
  fix-statefulset-pvc-v1 critical \
  "The kv-store StatefulSet has a replica stuck Pending because its PVC cannot bind.")" || exit 1
selectors_yaml+=$'\n'"$(emit_interactive_selector console_e2e_339_s \
  "$(fixture_ns console-e2e-339-s)" StatefulSet kv-store apps/v1 \
  fix-statefulset-pvc-v1 critical \
  "The kv-store StatefulSet has a replica stuck Pending because its PVC cannot bind.")" || exit 1

# Golden transcripts (BR-TESTING-001) were tried and deliberately NOT used:
# the replay scenarios outrank the signal selectors at confidence 1.1 but
# only set ExactAnalysisText (served on text responses); the submit-only
# turn always serves a submit_result TOOL CALL built by rcaOnlyJSON from
# the scenario's typed fields (openai.go:110-113), which the replay never
# sets — so the replay hijacked every signal-matched submit turn with an
# empty RCA. The signal selectors below carry their RCA in ToolCallArgs,
# which buildToolArguments returns as-is; that path parses cleanly
# (verified: run 46234907586's KA logs show no RCA parse failures with
# the selector payloads).

echo "==> Applying mock-llm ConfigMap, Deployment, and Service"
manifest="$(mktemp)"
trap 'rm -f "$manifest"' EXIT
cat >"$manifest" <<EOF
apiVersion: v1
kind: ConfigMap
metadata:
  name: mock-llm-scenarios
  namespace: ${NAMESPACE}
  labels:
    app: mock-llm
data:
  scenarios.yaml: |
$(printf '%s\n' "$overrides_yaml" | sed 's/^/    /')
$(printf '%s\n' "$selectors_yaml" | sed 's/^/    /')
---
apiVersion: apps/v1
kind: Deployment
metadata:
  name: mock-llm
  namespace: ${NAMESPACE}
  labels:
    app: mock-llm
spec:
  replicas: 1
  selector:
    matchLabels:
      app: mock-llm
  template:
    metadata:
      labels:
        app: mock-llm
    spec:
      containers:
        - name: mock-llm
          image: ${IMAGE}
          imagePullPolicy: IfNotPresent
          ports:
            - containerPort: 8080
              name: http
          env:
            # Explicit host/port: Kubernetes injects legacy service-link env
            # for the mock-llm Service (MOCK_LLM_PORT=tcp://<ClusterIP>:8080),
            # which would otherwise become the listen port and crash the
            # binary with "too many colons in address". Mirrors upstream's
            # DeployMockLLMInNamespace manifest.
            - name: MOCK_LLM_HOST
              value: "0.0.0.0"
            - name: MOCK_LLM_PORT
              value: "8080"
            - name: MOCK_LLM_MODE
              value: full
            # Upstream's own manifest sets FORCE_TEXT=true: non-discovery
            # turns (including the investigator's validation self-correction
            # prompts, which expect text content) serve the analysis text
            # instead of tool calls. Selector scenarios pin ForceText=false
            # internally, so their discovery turns keep the tool protocol.
            - name: MOCK_LLM_FORCE_TEXT
              value: "true"
            - name: MOCK_LLM_CONFIG_PATH
              value: /etc/mock-llm/scenarios.yaml
          volumeMounts:
            - name: scenarios
              mountPath: /etc/mock-llm
              readOnly: true
          readinessProbe:
            httpGet:
              path: /health
              port: http
            initialDelaySeconds: 2
            periodSeconds: 2
          livenessProbe:
            httpGet:
              path: /health
              port: http
            initialDelaySeconds: 10
            periodSeconds: 10
      volumes:
        - name: scenarios
          configMap:
            name: mock-llm-scenarios
---
apiVersion: v1
kind: Service
metadata:
  name: mock-llm
  namespace: ${NAMESPACE}
  labels:
    app: mock-llm
spec:
  selector:
    app: mock-llm
  ports:
    - name: http
      port: 8080
      targetPort: http
EOF
kubectl_with_timeout --kubeconfig "$KUBECONFIG_PATH" apply -f "$manifest" >/dev/null

# The ConfigMap is volume-mounted and read at process start, but `apply`
# alone never restarts a pod whose Deployment spec is unchanged — a
# redeploy with only selector changes silently keeps serving the previous
# scenario set from memory. Restart unconditionally so the mounted config
# is always the one this script just rendered.
kubectl_with_timeout --kubeconfig "$KUBECONFIG_PATH" \
  rollout restart deployment/mock-llm -n "$NAMESPACE" >/dev/null || exit 1

echo "==> Waiting for mock-llm readiness"
# `rollout status`, NOT `wait --for=condition=Available`: during a rolling
# update (replicas=1, maxUnavailable=0) the OLD pod stays Available and
# Ready while the new revision starts, so the condition wait returns
# immediately and the Service still routes to the old pod with the old
# config. `rollout status` blocks until the new revision is live.
if ! run_bounded "$KIND_KUBECTL_WAIT_PROCESS_TIMEOUT_SECONDS" \
  kubectl --request-timeout="${KIND_KUBECTL_REQUEST_TIMEOUT}" --kubeconfig "$KUBECONFIG_PATH" \
  rollout status deployment/mock-llm -n "$NAMESPACE" --timeout=180s; then
  echo "error: mock-llm's rollout to the new revision did not complete within 180s; the Playwright suite cannot run against it" >&2
  # Surface the pod state and recent events directly in the step log: the
  # diagnostics artifact upload is gated on the credential scan and must
  # not be the only evidence source.
  kubectl_with_timeout --kubeconfig "$KUBECONFIG_PATH" \
    get pods -n "$NAMESPACE" -l app=mock-llm -o wide >&2 || true
  kubectl_with_timeout --kubeconfig "$KUBECONFIG_PATH" \
    describe pod -n "$NAMESPACE" -l app=mock-llm >&2 || true
  kubectl_with_timeout --kubeconfig "$KUBECONFIG_PATH" \
    get events -n "$NAMESPACE" --sort-by=.lastTimestamp 2>/dev/null | tail -20 >&2 || true
  for logpod in $(kubectl_with_timeout --kubeconfig "$KUBECONFIG_PATH" \
    get pods -n "$NAMESPACE" -l app=mock-llm -o jsonpath='{.items[*].metadata.name}' 2>/dev/null); do
    echo "--- logs for ${logpod}:" >&2
    kubectl_with_timeout --kubeconfig "$KUBECONFIG_PATH" logs "$logpod" -n "$NAMESPACE" --tail=30 >&2 || true
  done
  exit 1
fi
echo "mock-llm is ready at http://mock-llm.${NAMESPACE}.svc.cluster.local:8080"
