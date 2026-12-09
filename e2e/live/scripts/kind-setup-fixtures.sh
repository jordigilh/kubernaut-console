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
# Fleet cluster id for the alert-rule cluster label upstream's
# fleet-helper.sh stamps (thanos#7327). Explicit arg wins; the lane env
# var is the fallback for manual drivers.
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

for command in kubectl jq; do
  command -v "$command" >/dev/null 2>&1 || { echo "error: $command is required" >&2; exit 1; }
done

if [[ "$MODE" == "fleet" ]]; then
  TARGET_KUBECONFIG="$SPOKE_KUBECONFIG"
else
  TARGET_KUBECONFIG="$HUB_KUBECONFIG"
fi

target_kubectl() { kubectl_with_timeout --kubeconfig "$TARGET_KUBECONFIG" "$@"; }
target_kubectl_wait() { kubectl_with_wait_timeout --kubeconfig "$TARGET_KUBECONFIG" "$@"; }

# Fleet mode consumes the pinned demo-scenarios fleet helpers verbatim
# (workload/monitoring deployment split + the alert-rule cluster label
# thanos#7327 requires) instead of reimplementing them — the lane keeps
# only what is genuinely its own: per-fixture namespaces (upstream's own
# e2e pattern — E2E-FLEET-015: "workload namespace unique to this test
# so it cannot race") and fault induction.
if [[ "$MODE" == "fleet" ]]; then
  export HUB_KUBECONFIG SPOKE_KUBECONFIG FLEET_CLUSTER_ID
  # shellcheck disable=SC1090,SC1091  # pinned demo-scenarios helper; path comes from --scenarios-dir
  source "$SCENARIOS_DIR/scripts/fleet-helper.sh"
fi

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

# Deploy a rendered fixture dir. Fleet mode goes through upstream's own
# fleet helpers: fleet_deploy_workload applies the workload documents,
# fleet_deploy_monitoring applies the monitoring CRDs AND stamps the
# fleet cluster id into every alert rule's static labels — thanos#7327:
# federation drops Prometheus external labels from the alert path, so
# the cluster attribution must live on the rule itself (first fleet
# suite run, 2026-12-08: every investigation died at severity triage
# without it). Local mode has no fleet attribution and applies the
# rendered kustomization directly.
deploy_fixture_dir() {
  local dir="$1"
  if [[ "$MODE" == "fleet" ]]; then
    # Bounded like every other lane-invoked process (run 47611382058): a
    # hung kubectl inside the upstream helpers must cost its bounded
    # slice, never stall the fixtures step (CodeRabbit review finding).
    run_bounded 300 fleet_deploy_workload "$dir" >/dev/null
    run_bounded 300 fleet_deploy_monitoring "$dir" >/dev/null
  else
    target_kubectl apply -k "$dir" >/dev/null
  fi
  rm -rf "$dir"
}

wait_deployment() {
  local namespace="$1" name="$2"
  target_kubectl_wait rollout status "deployment/${name}" -n "$namespace" --timeout="$ROLLOUT_TIMEOUT" >/dev/null
}

setup_crashloop() {
  local namespace="$1" dir
  create_namespace "$namespace" production
  # Render the pinned scenario's manifests into a per-fixture dir with
  # the namespace retargeted; the generated kustomization lists exactly
  # the documents this fixture consumes (namespace creation is ours —
  # its labels encode the inert/selection contract, not the scenario's).
  dir="$(mktemp -d)"
  local f
  for f in configmap.yaml deployment.yaml prometheus-rule.yaml; do
    sed "s/demo-checkout/${namespace}/g" \
      "$SCENARIOS_DIR/scenarios/crashloop/manifests/$f" > "$dir/$f"
  done
  printf 'apiVersion: kustomize.config.k8s.io/v1beta1\nkind: Kustomization\nresources:\n  - configmap.yaml\n  - deployment.yaml\n  - prometheus-rule.yaml\n' > "$dir/kustomization.yaml"
  deploy_fixture_dir "$dir"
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
  local namespace="$1" dir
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
  # NOTE: do NOT raise this rule's severity to critical, and keep the
  # namespace environment at development: either makes the fixture
  # selection-capable once demo-scenarios#473 widens
  # increase-memory-limits-v1's severity labels to include warning.
  dir="$(mktemp -d)"
  local f
  for f in deployment.yaml prometheus-rule.yaml; do
    sed -e "s/demo-telemetry/${namespace}/g" -e 's/data-service/memory-eater/g' \
      "$SCENARIOS_DIR/scenarios/memory-leak/manifests/$f" > "$dir/$f"
  done
  printf 'apiVersion: kustomize.config.k8s.io/v1beta1\nkind: Kustomization\nresources:\n  - deployment.yaml\n  - prometheus-rule.yaml\n' > "$dir/kustomization.yaml"
  deploy_fixture_dir "$dir"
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
  local namespace="$1" source_namespace=demo-keystore storage_size dir
  # The scenario's own namespace.yaml carries the SP-relevant labels
  # (environment, business-unit, criticality...), so this fixture uses it
  # verbatim — retargeted — instead of create_namespace.
  dir="$(mktemp -d)"
  local f
  for f in namespace.yaml statefulset.yaml prometheus-rule.yaml; do
    sed "s/${source_namespace}/${namespace}/g" \
      "$SCENARIOS_DIR/scenarios/statefulset-pvc-failure/manifests/$f" > "$dir/$f"
  done
  printf 'apiVersion: kustomize.config.k8s.io/v1beta1\nkind: Kustomization\nresources:\n  - namespace.yaml\n  - statefulset.yaml\n  - prometheus-rule.yaml\n' > "$dir/kustomization.yaml"
  deploy_fixture_dir "$dir"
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
