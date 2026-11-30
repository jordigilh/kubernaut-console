#!/usr/bin/env bash
# Prove that at least one successful Job-backed WorkflowExecution selected the
# remote cluster and ran on the spoke. A completed hub CR alone is insufficient.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=kind-command-helpers.sh
# shellcheck disable=SC1091
source "$SCRIPT_DIR/kind-command-helpers.sh"

HUB_KUBECONFIG=""
SPOKE_KUBECONFIG=""
SUFFIX=""
CLUSTER_ID=""
TIMEOUT_SECONDS=180
OUTPUT=""

while [[ $# -gt 0 ]]; do
  case "$1" in
    --hub-kubeconfig) HUB_KUBECONFIG="${2:-}"; shift 2 ;;
    --spoke-kubeconfig) SPOKE_KUBECONFIG="${2:-}"; shift 2 ;;
    --suffix) SUFFIX="${2:-}"; shift 2 ;;
    --cluster-id) CLUSTER_ID="${2:-}"; shift 2 ;;
    --timeout-seconds) TIMEOUT_SECONDS="${2:-}"; shift 2 ;;
    --output) OUTPUT="${2:-}"; shift 2 ;;
    *) echo "error: unknown argument $1" >&2; exit 2 ;;
  esac
done

[[ -s "$HUB_KUBECONFIG" && -s "$SPOKE_KUBECONFIG" ]] || { echo "error: both kubeconfigs are required" >&2; exit 1; }
[[ "$SUFFIX" =~ ^[a-z0-9][a-z0-9-]{0,24}[a-z0-9]$ ]] || { echo "error: invalid fixture suffix" >&2; exit 1; }
[[ "$CLUSTER_ID" =~ ^[a-z0-9][a-z0-9-]{0,62}[a-z0-9]$ ]] || { echo "error: invalid remote cluster ID" >&2; exit 1; }
command -v kubectl >/dev/null 2>&1 || { echo "error: kubectl is required" >&2; exit 1; }
command -v jq >/dev/null 2>&1 || { echo "error: jq is required" >&2; exit 1; }

deadline=$((SECONDS + TIMEOUT_SECONDS))
proof=""
while (( SECONDS < deadline )); do
  if ! wfes="$(kubectl_with_timeout --kubeconfig "$HUB_KUBECONFIG" get workflowexecutions -n kubernaut-system -o json 2>/dev/null)"; then
    echo "error: hub WorkflowExecution lookup failed; refusing to treat an API or authentication error as an empty result" >&2
    exit 1
  fi
  candidates="$(jq -r --arg suffix "$SUFFIX" --arg cluster_id "$CLUSTER_ID" '
    .items[]?
    | select(.spec.clusterID == $cluster_id)
    | select(.status.phase == "Completed")
    | select((.spec.targetResource // "") | contains($suffix))
    | [.metadata.name, .spec.targetResource, .spec.workflowRef.serviceAccountName, (.status.executionRef.name // "")] | @tsv
   ' <<<"$wfes")"

  while IFS=$'\t' read -r wfe_name target_resource service_account execution_ref; do
    [[ -z "$wfe_name" || -z "$execution_ref" ]] && continue
    [[ "$service_account" == *-runner ]] || continue
    if ! jobs="$(kubectl_with_timeout --kubeconfig "$SPOKE_KUBECONFIG" get jobs -n kubernaut-workflows -o json 2>/dev/null)"; then
      echo "error: spoke Job lookup failed; refusing to treat an API or authentication error as an empty result" >&2
      exit 1
    fi
    job="$(jq -r --arg wfe "$wfe_name" --arg execution "$execution_ref" '
      .items[]?
      | select((.metadata.labels["kubernaut.ai/workflow-execution"] // "") == $wfe or .metadata.name == $execution)
      | select((.status.succeeded // 0) >= 1)
       | [.metadata.name, (.status.succeeded // 0), (.spec.template.spec.serviceAccountName // ""), (.metadata.annotations["kubernaut.ai/target-resource"] // .metadata.labels["kubernaut.ai/target-resource"] // "")] | @tsv
     ' <<<"$jobs" | head -1)"
    [[ -n "$job" ]] || continue

    IFS=$'\t' read -r job_name succeeded job_service_account job_target_resource <<<"$job"
    [[ "$job_service_account" == "$service_account" ]] || continue
    [[ "$job_target_resource" == "$target_resource" ]] || continue
    hub_job_error="$(mktemp)"
    if kubectl_with_timeout --kubeconfig "$HUB_KUBECONFIG" get job "$job_name" -n kubernaut-workflows -o name >/dev/null 2>"$hub_job_error"; then
      rm -f -- "$hub_job_error"
      echo "error: execution Job ${job_name} also exists on the hub; remote execution was not proven" >&2
      exit 1
    fi
    if ! grep -Eqi 'Error from server \(NotFound\):' "$hub_job_error"; then
      rm -f -- "$hub_job_error"
      echo "error: hub Job absence lookup failed; only an explicit Kubernetes NotFound proves the Job is absent from the hub" >&2
      exit 1
    fi
    rm -f -- "$hub_job_error"
    proof="$(jq -n \
      --arg wfe "$wfe_name" \
      --arg target "$target_resource" \
      --arg execution "$execution_ref" \
       --arg job "$job_name" \
       --arg service_account "$job_service_account" \
       --arg cluster_id "$CLUSTER_ID" \
      --argjson succeeded "$succeeded" \
      '{clusterID:$cluster_id,workflowExecution:$wfe,targetResource:$target,executionRef:$execution,spokeJob:$job,serviceAccount:$service_account,succeeded:$succeeded}')"
    break 2
  done <<<"$candidates"

  [[ -n "$proof" ]] && break
  sleep 5
done

if [[ -z "$proof" ]]; then
  echo "error: no successful remote-cluster WorkflowExecution Job was found on the spoke" >&2
  exit 1
fi

if [[ -n "$OUTPUT" ]]; then
  mkdir -p "$(dirname "$OUTPUT")"
  umask 077
  printf '%s\n' "$proof" >"$OUTPUT"
fi
printf '%s\n' "$proof"
