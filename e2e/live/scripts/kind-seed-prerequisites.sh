#!/usr/bin/env bash
# Seed the user-owned catalog and verify the exact policy inputs used by the
# live Kind lane. This intentionally fails on the first seed error; a partial
# catalog is not a valid E2E environment.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=kind-command-helpers.sh
# shellcheck disable=SC1091
source "$SCRIPT_DIR/kind-command-helpers.sh"

MODE=""
HUB_KUBECONFIG=""
SPOKE_KUBECONFIG=""
SCENARIOS_DIR=""
CATALOG_TIMEOUT_SECONDS="${CATALOG_TIMEOUT_SECONDS:-300}"

usage() {
  echo "usage: $0 --mode local|fleet --hub-kubeconfig PATH [--spoke-kubeconfig PATH] --scenarios-dir PATH" >&2
  exit 2
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --mode) MODE="${2:-}"; shift 2 ;;
    --hub-kubeconfig) HUB_KUBECONFIG="${2:-}"; shift 2 ;;
    --spoke-kubeconfig) SPOKE_KUBECONFIG="${2:-}"; shift 2 ;;
    --scenarios-dir) SCENARIOS_DIR="${2:-}"; shift 2 ;;
    *) usage ;;
  esac
done

[[ "$MODE" == "local" || "$MODE" == "fleet" ]] || usage
[[ -s "$HUB_KUBECONFIG" ]] || { echo "error: hub kubeconfig is missing" >&2; exit 1; }
[[ -d "$SCENARIOS_DIR/scripts" ]] || { echo "error: scenario scripts are missing" >&2; exit 1; }
[[ "$CATALOG_TIMEOUT_SECONDS" =~ ^[1-9][0-9]*$ ]] || { echo "error: CATALOG_TIMEOUT_SECONDS must be a positive integer" >&2; exit 1; }
if [[ "$MODE" == "fleet" && ! -s "$SPOKE_KUBECONFIG" ]]; then
  echo "error: fleet mode requires a spoke kubeconfig" >&2
  exit 1
fi

for command in kubectl jq sha256sum cmp; do
  command -v "$command" >/dev/null 2>&1 || { echo "error: $command is required" >&2; exit 1; }
done

PLATFORM_NS="kubernaut-system"
export PLATFORM_NS
export WE_NAMESPACE="kubernaut-workflows"
export KUBECONFIG="$HUB_KUBECONFIG"

if [[ "$MODE" == "fleet" ]]; then
  export HUB_KUBECONFIG="$HUB_KUBECONFIG"
  export SPOKE_KUBECONFIG="$SPOKE_KUBECONFIG"
  export FLEET_EXECUTION_CLUSTER_ID="hub"
fi

# The workflow job env exports HUB/SPOKE kubeconfig paths unconditionally
# (the spoke path names a cluster that only exists in fleet mode). The
# demo-scenarios seed scripts switch to fleet semantics when either
# variable is set — and a blanked-but-still-exported SPOKE_KUBECONFIG trips
# their "fleet seeding requires both" validation — so scrub both from the
# local-mode seed invocations only (run 46177349332).
seed_env=()
if [[ "$MODE" != "fleet" ]]; then
  seed_env=(env -u HUB_KUBECONFIG -u SPOKE_KUBECONFIG)
fi

echo "==> Seeding ActionType catalog"
run_bounded 180 "${seed_env[@]}" bash "$SCENARIOS_DIR/scripts/seed-action-types.sh" --timeout 120

# Bind the operator-rendered coarse console-access gate (#1919) to the
# approver persona's IdP group. The demo's own SOP binding covers only the
# demo's primary group (BindDemoConsoleRBAC binds "sre" — see kubernaut's
# demo_operator.go), and the persona tool ClusterRoles grant the approver
# the approval-decision TOOLS but not the coarse console gate, which is
# deny-by-default — so the independent reviewer of #163/#225's journey hits
# "permission denied: no console access" at the approvals inbox before any
# tool ACL is even consulted (helios08 live run 2026-12-12, first Phase B
# ever reached after the #309 class-1 selector fix unmasked it). The gate
# is intentionally the ONLY grant added: the approver keeps exactly the
# persona tool ACL (approve/list/get approval requests) and deliberately
# does NOT receive console-reader or console-inventory-reader, preserving
# the least-privilege posture (AC-6) upstream pins for this persona
# (kubernaut's investigative-only #2757 qualification stays unbroken).
bind_kubectl() { kubectl_with_timeout --kubeconfig "$HUB_KUBECONFIG" "$@"; }
# The operator renders the ClusterRole asynchronously after reconciliation;
# "operator pod up" does not guarantee the RBAC landed yet, and this lane's
# history is flake-shaped — poll for it instead of failing instantly
# (#309 round-3 review: a loaded runner must not die here with a misleading
# message).
gate_deadline=$((SECONDS + 120))
until bind_kubectl get clusterrole kubernaut-console-access >/dev/null 2>&1; do
  if (( SECONDS >= gate_deadline )); then
    echo "error: operator-rendered ClusterRole kubernaut-console-access not found; either the operator has not reconciled yet or the resolved operator pin does not render it" >&2
    exit 1
  fi
  sleep 5
done
if ! bind_kubectl auth reconcile -f - <<'GATE_RBAC'
---
apiVersion: rbac.authorization.k8s.io/v1
kind: ClusterRoleBinding
metadata:
  name: console-e2e-remediation-approver-console-access-binding
  labels:
    app.kubernetes.io/part-of: kubernaut-e2e
    kubernaut.ai/console-live-e2e-approver-gate: "309"
roleRef:
  apiGroup: rbac.authorization.k8s.io
  kind: ClusterRole
  name: kubernaut-console-access
subjects:
  - kind: Group
    name: remediation-approver
    apiGroup: rbac.authorization.k8s.io
GATE_RBAC
then
  echo "error: failed to reconcile the approver console-access gate binding" >&2
  exit 1
fi
echo "==> Approver console-access gate bound to group remediation-approver"

echo "==> Seeding RemediationWorkflow catalog"
run_bounded 180 "${seed_env[@]}" bash "$SCENARIOS_DIR/scripts/seed-workflows.sh"

echo "==> Waiting for required catalog resources to become registered and Active"
catalog_deadline=$((SECONDS + CATALOG_TIMEOUT_SECONDS))
catalog_ready=false
while (( SECONDS < catalog_deadline )); do
  action_json="$(kubectl_with_timeout --kubeconfig "$HUB_KUBECONFIG" get actiontypes -n "$PLATFORM_NS" -o json 2>/dev/null || true)"
  workflow_json="$(kubectl_with_timeout --kubeconfig "$HUB_KUBECONFIG" get remediationworkflows -n "$PLATFORM_NS" -o json 2>/dev/null || true)"

  if [[ -n "$action_json" && -n "$workflow_json" ]] \
    && jq -e '
      any(.items[]?;
        .metadata.name == "rollback-deployment"
        and .spec.name == "RollbackDeployment"
        and .status.registered == true
        and .status.catalogStatus == "Active"
      )
      and any(.items[]?;
        .metadata.name == "fix-stateful-set-pvc"
        and .spec.name == "FixStatefulSetPVC"
        and .status.registered == true
        and .status.catalogStatus == "Active"
      )
    ' <<<"$action_json" >/dev/null 2>&1 \
    && jq -e '
      any(.items[]?;
        .metadata.name == "crashloop-rollback-v1"
        and .spec.actionType == "RollbackDeployment"
        and .spec.execution.engine == "job"
        and .spec.execution.serviceAccountName == "crashloop-rollback-v1-runner"
        and ((.status.workflowId // "") != "")
        and .status.catalogStatus == "Active"
      )
      and any(.items[]?;
        .metadata.name == "fix-statefulset-pvc-v1"
        and .spec.actionType == "FixStatefulSetPVC"
        and .spec.execution.engine == "job"
        and .spec.execution.serviceAccountName == "fix-statefulset-pvc-v1-runner"
        and ((.status.workflowId // "") != "")
        and .status.catalogStatus == "Active"
      )
    ' <<<"$workflow_json" >/dev/null 2>&1; then
    catalog_ready=true
    break
  fi
  sleep 5
done

if [[ "$catalog_ready" != true ]]; then
  echo "error: required ActionTypes and RemediationWorkflows did not become registered and Active within ${CATALOG_TIMEOUT_SECONDS}s" >&2
  exit 1
fi

workflow_count="$(jq -r '.items | length' <<<"$workflow_json")"
action_count="$(jq -r '.items | length' <<<"$action_json")"

for workflow in crashloop-rollback-v1 fix-statefulset-pvc-v1 increase-memory-limits-v1 rollback-deployment-v1 crashloop-rollback-risk-v1; do
  kubectl_with_timeout --kubeconfig "$HUB_KUBECONFIG" get remediationworkflow "$workflow" -n "$PLATFORM_NS" >/dev/null
done

if [[ "$MODE" == "fleet" ]]; then
  for service_account in crashloop-rollback-v1-runner fix-statefulset-pvc-v1-runner; do
    kubectl_with_timeout --kubeconfig "$SPOKE_KUBECONFIG" get serviceaccount "$service_account" -n "$WE_NAMESPACE" >/dev/null
  done
fi

tmp_dir="$(mktemp -d)"
trap 'rm -rf "$tmp_dir"' EXIT

canonical_sp="$SCENARIOS_DIR/deploy/defaults/signalprocessing-policy.rego"
canonical_aa="$SCENARIOS_DIR/deploy/defaults/approval-policy.rego"
[[ -f "$canonical_sp" && -f "$canonical_aa" ]] || { echo "error: canonical policies are missing" >&2; exit 1; }

kubectl_with_timeout --kubeconfig "$HUB_KUBECONFIG" get configmap signalprocessing-policy -n "$PLATFORM_NS" -o json \
  | jq -jer '.data["policy.rego"]' > "$tmp_dir/signalprocessing-policy.rego"
kubectl_with_timeout --kubeconfig "$HUB_KUBECONFIG" get configmap aianalysis-policy -n "$PLATFORM_NS" -o json \
  | jq -jer '.data["approval.rego"]' > "$tmp_dir/approval-policy.rego"
cmp -s "$canonical_sp" "$tmp_dir/signalprocessing-policy.rego" || {
  echo "error: signalprocessing-policy differs from the pinned scenario policy" >&2
  exit 1
}
cmp -s "$canonical_aa" "$tmp_dir/approval-policy.rego" || {
  echo "error: aianalysis-policy differs from the pinned scenario policy" >&2
  exit 1
}

echo "Catalog verified: ${workflow_count} RemediationWorkflow(s), ${action_count} ActionType(s)"
echo "Canonical SignalProcessing and AIAnalysis policies verified"
