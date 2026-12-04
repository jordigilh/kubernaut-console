#!/usr/bin/env bash
# Collect failure diagnostics without reading Kubernetes Secret data or the
# runner's credential file. Every text stream is redacted before it is written.
set -uo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=kind-command-helpers.sh
# shellcheck disable=SC1091
source "$SCRIPT_DIR/kind-command-helpers.sh"

MODE=""
HUB_KUBECONFIG=""
SPOKE_KUBECONFIG=""
OUTPUT=""
HUB_CLUSTER_NAME=""
SPOKE_CLUSTER_NAME=""
MUST_GATHER_IMAGE=""
GATEWAY_TYPE="eaigw"

while [[ $# -gt 0 ]]; do
  case "$1" in
    --mode) MODE="${2:-}"; shift 2 ;;
    --hub-kubeconfig) HUB_KUBECONFIG="${2:-}"; shift 2 ;;
    --spoke-kubeconfig) SPOKE_KUBECONFIG="${2:-}"; shift 2 ;;
    --output) OUTPUT="${2:-}"; shift 2 ;;
    --hub-cluster-name) HUB_CLUSTER_NAME="${2:-}"; shift 2 ;;
    --spoke-cluster-name) SPOKE_CLUSTER_NAME="${2:-}"; shift 2 ;;
    --must-gather-image) MUST_GATHER_IMAGE="${2:-}"; shift 2 ;;
    --gateway-type) GATEWAY_TYPE="${2:-}"; shift 2 ;;
    *) echo "error: unknown argument $1" >&2; exit 2 ;;
  esac
done

[[ "$MODE" == "local" || "$MODE" == "fleet" ]] || { echo "error: invalid mode" >&2; exit 2; }
[[ -n "$OUTPUT" ]] || { echo "error: --output is required" >&2; exit 2; }
mkdir -p "$OUTPUT"
chmod 700 "$OUTPUT"

redact() {
  sed -E \
    -e 's/(Bearer[[:space:]]+)[A-Za-z0-9._~+\/-]+/\1<REDACTED>/Ig' \
    -e 's/(^|[^[:alnum:]_-])((private[_-]?key|credentials?)[[:space:]]*[:=][[:space:]]*)[^[:space:],}"]+/\1\2<REDACTED>/Ig' \
    -e 's/(^|[^[:alnum:]_-])((api[_-]?key|password|passwd|secret|token|client[_-]?secret|authorization|credentials?|access[_-]?token|refresh[_-]?token|id[_-]?token)[[:space:]]*[:=][[:space:]]*)[^,[:space:]"'"'"']+/\1\2<REDACTED>/Ig' \
    -e 's/(^|[^[:alnum:]_-])((api[_-]?key|password|passwd|secret|token|client[_-]?secret|authorization|credentials?|access[_-]?token|refresh[_-]?token|id[_-]?token)[[:space:]]*[:=][[:space:]]*)"[^"]{8,}"/\1\2"<REDACTED>"/Ig' \
    -e 's/("(api[_-]?key|password|passwd|secret|token|client[_-]?secret|authorization|credentials?|access[_-]?token|refresh[_-]?token|id[_-]?token)"[[:space:]]*:[[:space:]]*")[^"]*(")/\1<REDACTED>\3/Ig' \
    -e 's/[A-Za-z0-9_-]{12,}\.[A-Za-z0-9_-]{12,}\.[A-Za-z0-9_-]{12,}/<REDACTED>/g'
}

capture() {
  local output_file="$1"; shift
  local temp_file
  temp_file="$(mktemp)"
  run_bounded "$KIND_DIAGNOSTIC_PROCESS_TIMEOUT_SECONDS" "$@" >"$temp_file" 2>&1 \
    || echo "command exited non-zero: $*" >>"$temp_file"
  redact <"$temp_file" >"$output_file"
  rm -f "$temp_file"
}

capture_kube() {
  local kubeconfig="$1" output_file="$2"; shift 2
  capture "$output_file" kubectl_with_timeout --kubeconfig "$kubeconfig" "$@"
}

collect_cluster() {
  local cluster_name="$1" kubeconfig="$2"
  local directory="$OUTPUT/$cluster_name"
  mkdir -p "$directory"
  capture_kube "$kubeconfig" "$directory/client-version.txt" version --client=true
  capture_kube "$kubeconfig" "$directory/cluster-info.txt" cluster-info
  capture_kube "$kubeconfig" "$directory/nodes.txt" get nodes -o wide
  capture_kube "$kubeconfig" "$directory/pods.txt" get pods --all-namespaces -o wide
  capture_kube "$kubeconfig" "$directory/deployments.txt" get deployments --all-namespaces
  capture_kube "$kubeconfig" "$directory/statefulsets.txt" get statefulsets --all-namespaces
  capture_kube "$kubeconfig" "$directory/jobs.txt" get jobs --all-namespaces -o json
  capture_kube "$kubeconfig" "$directory/events.txt" get events --all-namespaces --sort-by=.lastTimestamp
  capture_kube "$kubeconfig" "$directory/secrets-names.txt" get secrets --all-namespaces -o name
  capture_kube "$kubeconfig" "$directory/kubernaut-cr.json" get kubernaut kubernaut -n kubernaut-system -o json
  capture_kube "$kubeconfig" "$directory/remediationrequests.json" get remediationrequests -n kubernaut-system -o json
  capture_kube "$kubeconfig" "$directory/workflowexecutions.json" get workflowexecutions -n kubernaut-system -o json
  capture_kube "$kubeconfig" "$directory/investigationsessions.json" get investigationsessions -n kubernaut-system -o json

  # Logs are useful for controller failures but are the highest-risk diagnostic
  # stream. Restrict collection to platform pods and redact before persistence.
  local pods pod
  pods="$(kubectl_with_timeout --kubeconfig "$kubeconfig" get pods -n kubernaut-system -o jsonpath='{range .items[*]}{.metadata.name}{"\n"}{end}' 2>/dev/null || true)"
  while IFS= read -r pod; do
    [[ -z "$pod" || "$pod" =~ [^a-zA-Z0-9.-] ]] && continue
    capture_kube "$kubeconfig" "$directory/log-${pod}.txt" logs "$pod" --all-containers=true --tail=250 --timestamps=true
  done <<<"$pods"

  # WFE job pods (kubernaut-workflows) run the actual remediation Jobs; their
  # container output is the only evidence for BackoffLimitExceeded failures
  # (run 46430292251: the WorkflowExecution failed with no pod log captured).
  # Terminated-pod logs remain retrievable while the Job object exists.
  pods="$(kubectl_with_timeout --kubeconfig "$kubeconfig" get pods -n kubernaut-workflows -o jsonpath='{range .items[*]}{.metadata.name}{"\n"}{end}' 2>/dev/null || true)"
  while IFS= read -r pod; do
    [[ -z "$pod" || "$pod" =~ [^a-zA-Z0-9.-] ]] && continue
    capture_kube "$kubeconfig" "$directory/wf-log-${pod}.txt" logs "$pod" --all-containers=true --tail=250 --timestamps=true
  done <<<"$pods"
}

# Capture mock-llm's verification API (/api/test/*, the same endpoints
# upstream's integration tests drive through test/testutil/mockllm.Client):
# every tool call the mock SERVED with its full arguments — the response
# payloads that the per-request log line omits. The production image is
# scratch (no shell), so the endpoints are reached through a runner-side
# port-forward. Read-only GETs; redaction applies like every other stream.
capture_mockllm_verification() {
  local kubeconfig="$1" directory="$2" pod pf_pid ep ready=false
  command -v curl >/dev/null 2>&1 || return 0
  pod="$(kubectl_with_timeout --kubeconfig "$kubeconfig" get pods -n kubernaut-system -l app=mock-llm -o jsonpath='{.items[0].metadata.name}' 2>/dev/null || true)"
  [[ -n "$pod" && ! "$pod" =~ [^a-zA-Z0-9.-] ]] || return 0
  # Raw kubectl, NOT kubectl_with_timeout: the request-timeout flag and the
  # run_bounded wrapper both kill a long-lived port-forward (run 46449723734:
  # "verification API not reachable" with the forward dying immediately).
  # Capture the forward's own output for diagnosis (run 46455858181: still
  # unreachable with raw kubectl; the marker file now includes the reason).
  kubectl --kubeconfig "$kubeconfig" port-forward --address=127.0.0.1 \
    -n kubernaut-system "pod/${pod}" 18080:8080 >"$directory/mock-llm-portforward.log" 2>&1 &
  pf_pid=$!
  for _ in $(seq 1 20); do
    if curl -sf --max-time 2 http://127.0.0.1:18080/health >/dev/null 2>&1; then ready=true; break; fi
    sleep 0.5
  done
  if [[ "$ready" == true ]]; then
    for ep in tool-calls scenario dag-path request-count headers; do
      capture "$directory/mock-llm-${ep}.json" curl -sf --max-time 10 "http://127.0.0.1:18080/api/test/${ep}"
    done
  else
    {
      echo "mock-llm verification API not reachable via port-forward (pod ${pod})"
      echo "--- port-forward output ---"
      cat "$directory/mock-llm-portforward.log" 2>/dev/null
      kill "$pf_pid" 2>/dev/null || true
    } >"$directory/mock-llm-verification-unreachable.txt"
  fi
  kill "$pf_pid" 2>/dev/null || true
  wait "$pf_pid" 2>/dev/null || true
}

# Must-gather collection mirrors upstream's DD-TESTING-003 invocation
# (kubernaut test/infrastructure/must_gather_image.go): the image runs as a
# local podman container joined to the cluster's own "kind" network with an
# internal ("kind get kubeconfig --internal") kubeconfig — the run kubeconfig
# targets 127.0.0.1:<mapped-port>, which is unreachable from a container on
# the kind network. The image sanitizes its own output; the lane's credential
# scan still covers it because it lands under $OUTPUT.
KIND_MUST_GATHER_TIMEOUT_SECONDS=600
KIND_LOGS_TIMEOUT_SECONDS=180

# kind may print provider banner lines ("using podman due to
# KIND_EXPERIMENTAL_PROVIDER") ahead of the kubeconfig YAML on the same
# stream; drop everything before the first apiVersion: line (mirrors
# upstream's stripKindProviderBanner) so kubectl inside must-gather can
# parse the file.
write_internal_kubeconfig() {
  local cluster_name="$1" dest="$2"
  run_bounded "$KIND_KUBECTL_PROCESS_TIMEOUT_SECONDS" \
    kind get kubeconfig --name "$cluster_name" --internal \
    | awk 'found {print} /^apiVersion:/ {print; found=1}' >"$dest"
  [[ -s "$dest" ]] || return 1
  chmod 600 "$dest"
}

gateway_extra_namespaces() {
  # Mirror kubernaut cmd/must-gather: mesh/gateway infra namespaces that
  # DeployFleetCoreInfra creates outside kubernaut-system/kubernaut-workflows
  # exist only in fleet topology.
  [[ "$MODE" == "fleet" ]] || return 0
  case "$GATEWAY_TYPE" in
    eaigw) printf '%s\n' envoy-gateway-system envoy-ai-gateway-system ;;
    kuadrant) printf '%s\n' mcp-system gateway-system istio-system ;;
    *) return 0 ;;
  esac
}

collect_must_gather() {
  local cluster_name="$1" directory="$2" extra_ns
  command -v podman >/dev/null 2>&1 || { echo "podman unavailable; skipping must-gather for ${cluster_name}" >&2; return 0; }
  command -v kind >/dev/null 2>&1 || { echo "kind unavailable; skipping must-gather for ${cluster_name}" >&2; return 0; }
  mkdir -p "$directory"

  local kubeconfig_file
  kubeconfig_file="$(mktemp "${directory}/kubeconfig-internal-XXXXXX.yaml")"
  if ! write_internal_kubeconfig "$cluster_name" "$kubeconfig_file"; then
    echo "kind get kubeconfig --internal failed for ${cluster_name}; falling back to kind logs" >&2
    rm -f "$kubeconfig_file"
    collect_kind_logs "$cluster_name" "$directory"
    return 0
  fi

  local args=(
    run --rm
    --network kind
    -e KUBECONFIG=/kubeconfig/kubeconfig-internal.yaml
    -v "${kubeconfig_file}:/kubeconfig/kubeconfig-internal.yaml:ro,Z"
    -v "${directory}:/must-gather:Z"
    "$MUST_GATHER_IMAGE"
    --dest-dir=/must-gather
    --namespace=kubernaut-system
    --workflow-namespace=kubernaut-workflows
  )
  while IFS= read -r extra_ns; do
    [[ -n "$extra_ns" ]] && args+=("--extra-namespace=${extra_ns}")
  done < <(gateway_extra_namespaces)

  run_bounded "$KIND_MUST_GATHER_TIMEOUT_SECONDS" podman "${args[@]}" \
    >"${directory}/must-gather-run.log" 2>&1
  local status=$?
  rm -f "$kubeconfig_file"

  # The image writes kubernaut-must-gather-<timestamp>/ (and a .tar.gz) at
  # the mount root. Treat "no collection and non-zero exit" as a hard miss
  # and fall back to kind export logs (mirrors upstream ci-pipeline.yml).
  if [[ $status -ne 0 ]] && ! ls "${directory}"/kubernaut-must-gather-* >/dev/null 2>&1; then
    echo "must-gather produced no collection for ${cluster_name} (exit ${status}); falling back to kind logs" >&2
    collect_kind_logs "$cluster_name" "$directory"
  else
    # Always export node logs too: the kind nodes' /var/log/pods retains
    # container output for pods the WorkflowExecution controller already
    # deleted (failed WFE job pods, runs 46430292251-46443835595) — the
    # only surviving copy of the remediation job's failure output.
    collect_kind_logs "$cluster_name" "$directory"
  fi
}

collect_kind_logs() {
  local cluster_name="$1" directory="$2"
  command -v kind >/dev/null 2>&1 || return 0
  run_bounded "$KIND_LOGS_TIMEOUT_SECONDS" \
    kind export logs --name "$cluster_name" "${directory}/kind-logs" \
    >"${directory}/kind-logs-export.log" 2>&1 \
    || echo "kind export logs failed for ${cluster_name}" >&2
  # The must-gather already covers platform-namespace logs; keep only the
  # kubernaut-workflows pod logs (the WFE jobs) from the node export so the
  # artifact does not duplicate the must-gather's content. kind export logs
  # writes one directory per node (kind-logs/<node>/pods/<ns>_<pod>_<uid>/…
  # and kind-logs/<node>/containers/<pod>_<ns>_<container>-<id>.log), so the
  # prune must run inside each node directory, not at kind-logs/pods (run
  # 46770457059: that path never existed, the prune was a no-op, and raw
  # mcp-system logs reached the artifact scan).
  local node_dir
  for node_dir in "${directory}/kind-logs"/*/; do
    [[ -d "${node_dir}pods" ]] || continue
    find "${node_dir}pods" -maxdepth 1 -mindepth 1 -type d \
      ! -name 'kubernaut-workflows_*' -exec rm -rf {} + 2>/dev/null || true
    if [[ -d "${node_dir}containers" ]]; then
      find "${node_dir}containers" -maxdepth 1 -mindepth 1 -type f \
        ! -name '*_kubernaut-workflows_*' -exec rm -f {} + 2>/dev/null || true
    fi
  done
}

# must-gather runs its own sanitizer, but the lane's upload scan is
# deliberately stricter: observed residuals are JWTs in service logs and
# credential-shaped assignments in webhook/CRD config dumps, and the
# sanitizer keeps *.pre-sanitize backups that hold the unredacted
# originals. Delete the backups and apply the lane's redaction (which
# mirrors scan-live-artifacts.py's rules) to every remaining text file
# before the scan sees the output.
redact_must_gather_output() {
  local directory file
  for directory in "$OUTPUT"/must-gather-hub "$OUTPUT"/must-gather-spoke; do
    [[ -d "$directory" ]] || continue
    find "$directory" -type f -name "*.pre-sanitize" -delete
    while IFS= read -r -d '' file; do
      # Skip binaries and oversized files; sed on them would corrupt or stall.
      if [[ "$(wc -c <"$file")" -gt 2097152 ]]; then
        printf 'redaction skipped (oversize): %s\n' "$file" >&2
        continue
      fi
      if ! grep -Iq . "$file" 2>/dev/null; then
        printf 'redaction skipped (binary): %s\n' "$file" >&2
        continue
      fi
      redact <"$file" >"${file}.redacted" 2>/dev/null && mv "${file}.redacted" "$file"
      # Post-redaction audit aid: if a credential-assignment shape survives
      # redaction, log the file, line, and KEY (never the value) so the
      # failure is diagnosable from the step log even when the upload is
      # blocked by the scan.
      grep -inE "(^|[^[:alnum:]_-])(password|passwd|secret|token|api[_-]?key|client[_-]?secret|private[_-]?key|credentials?|access[_-]?token|refresh[_-]?token|id[_-]?token)[[:space:]]*[:=][[:space:]]*[^[:space:],}][^[:space:],}]*" "$file" 2>/dev/null \
        | grep -viE "<REDACTED>|:[[:space:]]*(null|none|true|false)([[:space:],}]|$)" \
        | while IFS= read -r match; do
            printf 'post-redaction credential-shape survivor: %s (value masked)\n' \
              "$(printf '%s' "$match" | sed -E 's/(:[[:space:]]*).+$/\1<VALUE-MASKED>/')" >&2
          done
    done < <(find "$directory" -type f -print0)
  done
}

collect_cluster hub "$HUB_KUBECONFIG"
capture_mockllm_verification "$HUB_KUBECONFIG" "$OUTPUT/hub"
if [[ "$MODE" == "fleet" && -s "$SPOKE_KUBECONFIG" ]]; then
  collect_cluster spoke "$SPOKE_KUBECONFIG"
  capture_mockllm_verification "$SPOKE_KUBECONFIG" "$OUTPUT/spoke"
fi

if [[ -n "$MUST_GATHER_IMAGE" && -n "$HUB_CLUSTER_NAME" ]]; then
  collect_must_gather "$HUB_CLUSTER_NAME" "$OUTPUT/must-gather-hub"
  if [[ "$MODE" == "fleet" && -n "$SPOKE_CLUSTER_NAME" ]]; then
    collect_must_gather "$SPOKE_CLUSTER_NAME" "$OUTPUT/must-gather-spoke"
  fi
  redact_must_gather_output
fi

if command -v podman >/dev/null 2>&1; then
  capture "$OUTPUT/podman-containers.txt" podman ps -a
  capture "$OUTPUT/podman-images.txt" podman images --format '{{.Repository}}:{{.Tag}} {{.ID}}'
fi
if command -v kind >/dev/null 2>&1; then
  capture "$OUTPUT/kind-clusters.txt" kind get clusters
fi

cat >"$OUTPUT/README.txt" <<EOF
Diagnostics are sanitized and contain no Kubernetes Secret values.
Mode: ${MODE}
Hub kubeconfig: ${HUB_KUBECONFIG}
Must-gather image: ${MUST_GATHER_IMAGE:-not configured}
EOF
if [[ "$MODE" == "fleet" ]]; then
  echo "Spoke kubeconfig: ${SPOKE_KUBECONFIG}" >>"$OUTPUT/README.txt"
fi
chmod -R go-rwx "$OUTPUT"
