#!/usr/bin/env bash
# Background watcher: capture kubernaut-workflows (WFE job) pod logs while the
# Playwright suite runs. The WorkflowExecution controller deletes failed Jobs
# before the post-suite diagnostics collection (runs 46430292251/46437595951:
# BackoffLimitExceeded with no pod log retained), so the container's actual
# failure output is otherwise unrecoverable. Terminated-container logs stay
# readable while the pod object exists; a short poll interval catches them.
#
# Usage:
#   watch-wf-job-logs.sh --kubeconfig <path> --output-dir <dir> [--interval 2]
#
# Runs until killed; safe to run several instances (one per cluster).
set -uo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=kind-command-helpers.sh
# shellcheck disable=SC1091
source "$SCRIPT_DIR/kind-command-helpers.sh"

KUBECONFIG_PATH=""
OUTPUT_DIR=""
INTERVAL=2

while [[ $# -gt 0 ]]; do
  case "$1" in
    --kubeconfig) KUBECONFIG_PATH="${2:-}"; shift 2 ;;
    --output-dir) OUTPUT_DIR="${2:-}"; shift 2 ;;
    --interval) INTERVAL="${2:-2}"; shift 2 ;;
    *) echo "error: unknown argument $1" >&2; exit 2 ;;
  esac
done

[[ -n "$KUBECONFIG_PATH" && -n "$OUTPUT_DIR" ]] || { echo "error: --kubeconfig and --output-dir are required" >&2; exit 2; }
mkdir -p "$OUTPUT_DIR"
chmod 700 "$OUTPUT_DIR"

# Same redaction contract as collect-kind-diagnostics.sh.
redact() {
  sed -E \
    -e 's/(Bearer[[:space:]]+)[A-Za-z0-9._~+\/-]+/\1<REDACTED>/Ig' \
    -e 's/(^|[^[:alnum:]_-])((private[_-]?key|credentials?)[[:space:]]*[:=][[:space:]]*)[^[:space:],}"]+/\1\2<REDACTED>/Ig' \
    -e 's/(^|[^[:alnum:]_-])((api[_-]?key|password|passwd|secret|token|client[_-]?secret|authorization|credentials?|access[_-]?token|refresh[_-]?token|id[_-]?token)[[:space:]]*[:=][[:space:]]*)[^,[:space:]"'"'"']+/\1\2<REDACTED>/Ig' \
    -e 's/(^|[^[:alnum:]_-])((api[_-]?key|password|passwd|secret|token|client[_-]?secret|authorization|credentials?|access[_-]?token|refresh[_-]?token|id[_-]?token)[[:space:]]*[:=][[:space:]]*)"[^"]{8,}"/\1\2"<REDACTED>"/Ig' \
    -e 's/("(api[_-]?key|password|passwd|secret|token|client[_-]?secret|authorization|credentials?|access[_-]?token|refresh[_-]?token|id[_-]?token)"[[:space:]]*:[[:space:]]*")[^"]*(")/\1<REDACTED>\3/Ig' \
    -e 's/[A-Za-z0-9_-]{12,}\.[A-Za-z0-9_-]{12,}\.[A-Za-z0-9_-]{12,}/<REDACTED>/g'
}

capture_pod() {
  local pod="$1" dest tmp
  dest="$OUTPUT_DIR/${pod}.log"
  [[ -z "$pod" || "$pod" =~ [^a-zA-Z0-9.-] ]] && return 0
  tmp="$(mktemp)"
  {
    kubectl_with_timeout --kubeconfig "$KUBECONFIG_PATH" logs "$pod" -n kubernaut-workflows \
      --all-containers=true --timestamps=true 2>&1 || echo "command exited non-zero: logs $pod"
    echo "--- previous terminated attempt (if any) ---"
    kubectl_with_timeout --kubeconfig "$KUBECONFIG_PATH" logs "$pod" -n kubernaut-workflows \
      --all-containers=true --timestamps=true --previous 2>&1 || true
  } >"$tmp"
  redact <"$tmp" >"$dest"
  rm -f "$tmp"
}

# Marker file so the artifact scan knows this directory is pod-log content.
echo "watcher started $(date -u +%FT%TZ), kubeconfig=${KUBECONFIG_PATH##*/}" >"$OUTPUT_DIR/README.txt"

while true; do
  pods="$(kubectl_with_timeout --kubeconfig "$KUBECONFIG_PATH" get pods -n kubernaut-workflows \
    -o jsonpath='{range .items[*]}{.metadata.name}{"\n"}{end}' 2>/dev/null || true)"
  while IFS= read -r pod; do
    [[ -z "$pod" ]] && continue
    capture_pod "$pod"
  done <<<"$pods"
  sleep "$INTERVAL"
done
