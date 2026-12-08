#!/usr/bin/env bash
# Create fresh, per-run fault fixtures from the pinned demo-scenario source.
# The hub owns the application; fleet fixtures are deliberately created only
# on the spoke so a later successful WorkflowExecution proves remote routing.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=kind-command-helpers.sh
# shellcheck disable=SC1091
source "$SCRIPT_DIR/kind-command-helpers.sh"

MODE=""
HUB_KUBECONFIG=""
SPOKE_KUBECONFIG=""
SCENARIOS_DIR=""
STATE_FILE=""
SUFFIX=""
FIXTURES_LIST="$SCRIPT_DIR/fixtures.list"
# Fleet cluster id the fixture rules' static `cluster` label must carry
# (thanos#7327 — see bake-fleet-cluster-labels.py). Explicit arg wins;
# the lane env var is the fallback for manual drivers.
FLEET_CLUSTER_ID="${LIVE_E2E_FLEET_CLUSTER_ID:-}"

usage() {
  echo "usage: $0 --mode local|fleet --hub-kubeconfig PATH [--spoke-kubeconfig PATH] --scenarios-dir PATH --state-file PATH --suffix SUFFIX [--fleet-cluster-id ID]" >&2
  exit 2
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --mode) MODE="${2:-}"; shift 2 ;;
    --hub-kubeconfig) HUB_KUBECONFIG="${2:-}"; shift 2 ;;
    --spoke-kubeconfig) SPOKE_KUBECONFIG="${2:-}"; shift 2 ;;
    --scenarios-dir) SCENARIOS_DIR="${2:-}"; shift 2 ;;
    --state-file) STATE_FILE="${2:-}"; shift 2 ;;
    --suffix) SUFFIX="${2:-}"; shift 2 ;;
    --fleet-cluster-id) FLEET_CLUSTER_ID="${2:-}"; shift 2 ;;
    *) usage ;;
  esac
done

[[ "$MODE" == "local" || "$MODE" == "fleet" ]] || usage
[[ -s "$HUB_KUBECONFIG" ]] || { echo "error: hub kubeconfig is missing" >&2; exit 1; }
[[ -d "$SCENARIOS_DIR/scenarios" ]] || { echo "error: scenario manifests are missing" >&2; exit 1; }
[[ -n "$STATE_FILE" && -n "$SUFFIX" ]] || usage
if [[ "$MODE" == "fleet" && ! -s "$SPOKE_KUBECONFIG" ]]; then
  echo "error: fleet mode requires a spoke kubeconfig" >&2
  exit 1
fi
if [[ "$MODE" == "fleet" && -z "$FLEET_CLUSTER_ID" ]]; then
  echo "error: fleet mode requires --fleet-cluster-id (or LIVE_E2E_FLEET_CLUSTER_ID) — without it the fixture rules cannot carry the static cluster label the AF severity triager's fleet-mode correlation requires (thanos#7327)" >&2
  exit 1
fi
if [[ ! "$SUFFIX" =~ ^[a-z0-9][a-z0-9-]{0,24}[a-z0-9]$ ]]; then
  echo "error: fixture suffix must be a short DNS label: $SUFFIX" >&2
  exit 1
fi

for command in kubectl jq python3; do
  command -v "$command" >/dev/null 2>&1 || { echo "error: $command is required" >&2; exit 1; }
done

if [[ "$MODE" == "fleet" ]]; then
  TARGET_KUBECONFIG="$SPOKE_KUBECONFIG"
else
  TARGET_KUBECONFIG="$HUB_KUBECONFIG"
fi

target_kubectl() { kubectl_with_timeout --kubeconfig "$TARGET_KUBECONFIG" "$@"; }
target_kubectl_wait() { kubectl_with_wait_timeout --kubeconfig "$TARGET_KUBECONFIG" "$@"; }

# Fleet mode runs two kind clusters on one runner and the memory-eater
# fixtures consume real node memory as they ramp; rollouts that come
# after several of them can starve (run 47580448701 fleet: the LAST
# crashloop fixture timed out at the 180s bound while the same fixture
# passes on the local cluster every run). Widen the rollout bound in
# fleet mode.
if [[ "$MODE" == "fleet" ]]; then
  ROLLOUT_TIMEOUT=600s
else
  ROLLOUT_TIMEOUT=180s
fi
# The kubectl process watchdog must exceed the rollout bound or it kills a
# legitimately waiting rollout first (run 47611382058 fleet: the memory-eater
# rollout was killed at the 240s process bound while its --timeout was 600s).
export KIND_KUBECTL_WAIT_PROCESS_TIMEOUT_SECONDS=$(( ${ROLLOUT_TIMEOUT%s} + 60 ))

create_namespace() {
  # $2 (optional): kubernaut.ai/environment value for selection-capable
  # fixtures. Omit it for inert fixtures: SP then classifies environment
  # Unknown, no catalog workflow matches (labels are [production, staging]
  # with no wildcard), and candidates are deterministically zero at any
  # severity (demo-scenarios #473 coordination: inert-fixture contract).
  local namespace="$1" environment="${2:-}"
  target_kubectl create namespace "$namespace" --dry-run=client -o yaml | target_kubectl apply -f - >/dev/null
  target_kubectl label namespace "$namespace" kubernaut.ai/managed=true --overwrite >/dev/null
  if [[ -n "$environment" ]]; then
    target_kubectl label namespace "$namespace" "kubernaut.ai/environment=${environment}" --overwrite >/dev/null
  else
    # A reused suffix can carry the label from a pre-inert-fixture run;
    # remove it so inertness does not depend on cluster freshness
    # (CodeRabbit: apply does not remove labels previously set).
    target_kubectl label namespace "$namespace" kubernaut.ai/environment- >/dev/null 2>&1 || true
  fi
}

apply_retargeted() {
  local source_file="$1" source_namespace="$2" namespace="$3"
  sed "s/${source_namespace}/${namespace}/g" "$source_file" | target_kubectl apply -f - >/dev/null
}

# Fleet mode: bake the fleet cluster id into every fixture rule's static
# labels AFTER apply. thanos#7327: the hub querier's /api/v1/alerts and
# /api/v1/rules — the Rules-API proxy the AF severity triager queries —
# do not carry the Prometheus CR's external_labels, so the triager's
# fleet-mode cluster correlation (matchesCluster) drops every alert whose
# rule lacks a static cluster label, and every kubernaut_investigate dies
# at RR creation with "cannot determine severity" (first fleet suite run,
# 2026-12-08: all 11 investigation specs). The demo-scenarios fleet
# monitoring manifest bakes cluster into its own demo-alerts rules; the
# retargeted fixture rules must match. JSON round-trip via the cluster's
# own API (no YAML parsing dependency), idempotent.
bake_fleet_cluster_labels() {
  local namespace="$1"
  [[ "$MODE" == "fleet" ]] || return 0
  # An empty List (no rules in the namespace) would make the final
  # `kubectl apply -f -` fail with "no objects passed to apply" and read
  # as a bake bug — skip rule-less namespaces instead.
  local rules_json
  rules_json="$(target_kubectl get prometheusrules -n "$namespace" -o json)"
  jq -e '.items | length > 0' <<<"$rules_json" >/dev/null || return 0
  printf '%s' "$rules_json" \
    | python3 "$SCRIPT_DIR/bake-fleet-cluster-labels.py" "$FLEET_CLUSTER_ID" \
    | target_kubectl apply -f - >/dev/null
}

wait_deployment() {
  local namespace="$1" name="$2"
  target_kubectl_wait rollout status "deployment/${name}" -n "$namespace" --timeout="$ROLLOUT_TIMEOUT" >/dev/null
}

setup_crashloop() {
  local namespace="$1"
  create_namespace "$namespace" production
  apply_retargeted "$SCENARIOS_DIR/scenarios/crashloop/manifests/configmap.yaml" demo-checkout "$namespace"
  apply_retargeted "$SCENARIOS_DIR/scenarios/crashloop/manifests/deployment.yaml" demo-checkout "$namespace"
  apply_retargeted "$SCENARIOS_DIR/scenarios/crashloop/manifests/prometheus-rule.yaml" demo-checkout "$namespace"
  bake_fleet_cluster_labels "$namespace"
  wait_deployment "$namespace" worker
  target_kubectl patch deployment worker -n "$namespace" --type=json \
    -p='[{"op":"add","path":"/spec/template/spec/containers/0/command","value":["sh","-c","echo fatal: bad release 1.1.0 -- aborting && exit 1"]}]' >/dev/null

  for _ in $(seq 1 60); do
    if target_kubectl get pods -n "$namespace" -l app=worker -o json \
      | jq -e '[.items[].status.containerStatuses[]?.state.waiting.reason] | any(. == "CrashLoopBackOff")' >/dev/null; then
      return
    fi
    sleep 2
  done
  echo "error: crashloop fixture did not reach CrashLoopBackOff: $namespace" >&2
  exit 1
}

setup_memory_eater() {
  local namespace="$1"
  # Inert fixture (demo-scenarios #473 coordination, revised after run
  # 46724114348): managed + kubernaut.ai/environment=development. SP's
  # environment policy accepts Development as a valid classification, and no
  # registered catalog workflow lists development in its environment labels
  # ([production, staging] only), so candidates are deterministically zero at
  # any severity. Do NOT omit the environment label entirely: SP then
  # classifies Unknown, which its policy rejects as unusable
  # ("environment policy returned unusable classification \"Unknown\"") and
  # the RR fails at SignalProcessing — dead, not inert (run 46724114348's
  # cancellation regression: the terminal RR hid the Cancel button). This
  # keeps cancellation/consent/contract tests stable regardless of
  # increase-memory-limits-v1's severity labels (widened to include warning
  # by demo-scenarios#473).
  create_namespace "$namespace" development
  # The pinned repository calls this scenario memory-leak. The Console suite's
  # long-standing target contract is memory-eater, so retarget the validated
  # source manifest without inventing a workload or image.
  sed -e "s/demo-telemetry/${namespace}/g" -e 's/data-service/memory-eater/g' \
    "$SCENARIOS_DIR/scenarios/memory-leak/manifests/deployment.yaml" \
    | target_kubectl apply -f - >/dev/null
  # NOTE: do NOT raise this rule's severity to critical, and keep the
  # namespace environment at development: either makes the fixture
  # selection-capable once demo-scenarios#473 widens
  # increase-memory-limits-v1's severity labels to include warning.
  sed "s/demo-telemetry/${namespace}/g" \
    "$SCENARIOS_DIR/scenarios/memory-leak/manifests/prometheus-rule.yaml" \
    | target_kubectl apply -f - >/dev/null
  bake_fleet_cluster_labels "$namespace"
  # Fleet mode runs two kind clusters on one runner and the memory-eaters
  # are the dominant load (run 47611382058 fleet: with 2 replicas x 5-6
  # namespaces, the node ran out of memory to START containers and the
  # last eater's rollout could never complete — RunContainerError in the
  # spoke kubelet log). One replica still fires the Prometheus prediction
  # (the rule keys on the pod's utilization trend, not replica count).
  if [[ "$MODE" == "fleet" ]]; then
    target_kubectl scale deployment memory-eater -n "$namespace" --replicas=1 >/dev/null
  fi
  wait_deployment "$namespace" memory-eater
}

setup_statefulset() {
  local namespace="$1" source_namespace=demo-keystore storage_size
  apply_retargeted "$SCENARIOS_DIR/scenarios/statefulset-pvc-failure/manifests/namespace.yaml" "$source_namespace" "$namespace"
  apply_retargeted "$SCENARIOS_DIR/scenarios/statefulset-pvc-failure/manifests/statefulset.yaml" "$source_namespace" "$namespace"
  apply_retargeted "$SCENARIOS_DIR/scenarios/statefulset-pvc-failure/manifests/prometheus-rule.yaml" "$source_namespace" "$namespace"
  bake_fleet_cluster_labels "$namespace"
  target_kubectl_wait rollout status statefulset/kv-store -n "$namespace" --timeout=180s >/dev/null
  storage_size="$(target_kubectl get pvc data-kv-store-2 -n "$namespace" -o jsonpath='{.spec.resources.requests.storage}')"
  [[ -n "$storage_size" ]] || { echo "error: statefulset fixture PVC has no storage request" >&2; exit 1; }
  target_kubectl scale statefulset kv-store -n "$namespace" --replicas=2 >/dev/null
  target_kubectl_wait rollout status statefulset/kv-store -n "$namespace" --timeout=90s >/dev/null
  target_kubectl_wait delete pvc data-kv-store-2 -n "$namespace" --wait=true --timeout=60s >/dev/null
  cat <<EOF | target_kubectl create -f - >/dev/null
apiVersion: v1
kind: PersistentVolumeClaim
metadata:
  name: data-kv-store-2
  namespace: ${namespace}
  labels:
    app: kv-store
spec:
  accessModes: ["ReadWriteOnce"]
  storageClassName: broken-storage-class
  resources:
    requests:
      storage: ${storage_size}
EOF
  target_kubectl scale statefulset kv-store -n "$namespace" --replicas=3 >/dev/null
  target_kubectl get pvc data-kv-store-2 -n "$namespace" -o jsonpath='{.spec.storageClassName}' | grep -qx broken-storage-class
}

mkdir -p "$(dirname "$STATE_FILE")"
: > "$STATE_FILE"
chmod 600 "$STATE_FILE"
{
  echo "# Generated by kind-setup-fixtures.sh; namespace names only."
  echo "export LIVE_E2E_NS_SUFFIX=${SUFFIX}"
  echo "export LIVE_E2E_FIXTURE_MODE=${MODE}"
} >> "$STATE_FILE"

# Two passes over the fixture list: memory-eaters ramp node memory
# consumption continuously once started, so provision them LAST — every
# other fixture rolls out first on a quiet node (run 47580448701 fleet:
# a crashloop rollout timed out after four memory-eaters had ramped).
provision_fixture() {
  local base="$1" type="$2" namespace="${1}-${SUFFIX}"
  case "$type" in
    crashloop)
      echo "==> Provisioning crashloop fixture ${namespace}"
      setup_crashloop "$namespace"
      ;;
    memory-eater)
      echo "==> Provisioning memory fixture ${namespace}"
      setup_memory_eater "$namespace"
      ;;
    statefulset-pvc-failure)
      echo "==> Provisioning StatefulSet/PVC fixture ${namespace}"
      setup_statefulset "$namespace"
      ;;
    none)
      echo "==> No fixture required for ${namespace}"
      return
      ;;
    *)
      echo "error: unknown fixture type ${type} for ${base}" >&2
      exit 1
      ;;
  esac
  echo "# ${base} -> ${namespace}" >> "$STATE_FILE"
}

while IFS='|' read -r base type; do
  [[ -z "$base" || "$base" == \#* ]] && continue
  [[ "$type" == "memory-eater" ]] && continue
  provision_fixture "$base" "$type"
done < "$FIXTURES_LIST"

while IFS='|' read -r base type; do
  [[ -z "$base" || "$base" == \#* ]] && continue
  [[ "$type" == "memory-eater" ]] || continue
  provision_fixture "$base" "$type"
done < "$FIXTURES_LIST"

echo "Fixtures ready on ${MODE} target cluster; state file: ${STATE_FILE}"
