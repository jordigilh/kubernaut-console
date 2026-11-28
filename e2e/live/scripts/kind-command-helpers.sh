#!/usr/bin/env bash
# Shared bounded command wrappers for the disposable Kind lane.
#
# kubectl's request timeout only bounds an API request. The process wrapper is
# also required because a broken client, exec plugin, or local container
# runtime can hang outside the API request itself. The fallback implementation
# keeps the scripts usable on macOS, where GNU `timeout` is not installed by
# default.

export KIND_KUBECTL_REQUEST_TIMEOUT="30s"
export KIND_KUBECTL_PROCESS_TIMEOUT_SECONDS=45
export KIND_KUBECTL_WAIT_PROCESS_TIMEOUT_SECONDS=240
export KIND_DIAGNOSTIC_PROCESS_TIMEOUT_SECONDS=90
export KIND_RUNTIME_PROCESS_TIMEOUT_SECONDS=120

run_bounded() {
  local timeout_seconds="$1"
  shift
  local command_pid watchdog_pid status

  # Explicitly preserve stdin: Bash otherwise redirects asynchronous commands
  # from /dev/null, which would break `kubectl apply -f -` pipelines.
  "$@" <&0 &
  command_pid=$!
  (
    # Poll in short increments instead of one long sleep so a finished
    # command never leaves an orphaned `sleep` behind (macOS has no
    # `setsid`, so per-process signaling is the portable option).
    local elapsed=0
    while (( elapsed < timeout_seconds )); do
      sleep 1
      (( elapsed += 1 ))
      kill -0 "$command_pid" 2>/dev/null || exit 0
    done
    if kill -0 "$command_pid" 2>/dev/null; then
      echo "command exceeded ${timeout_seconds}s: $*" >&2
      # Signal the command's children too: TERM on a wrapper process (for
      # example `bash seed-action-types.sh …`) alone would orphan an
      # in-flight kubectl that can keep mutating the cluster.
      pkill -TERM -P "$command_pid" 2>/dev/null || true
      kill -TERM "$command_pid" 2>/dev/null || true
      sleep 5
      pkill -KILL -P "$command_pid" 2>/dev/null || true
      kill -KILL "$command_pid" 2>/dev/null || true
    fi
  ) &
  watchdog_pid=$!

  if wait "$command_pid"; then
    status=0
  else
    status=$?
  fi
  kill "$watchdog_pid" 2>/dev/null || true
  wait "$watchdog_pid" 2>/dev/null || true
  return "$status"
}

kubectl_with_timeout() {
  run_bounded "$KIND_KUBECTL_PROCESS_TIMEOUT_SECONDS" \
    kubectl "--request-timeout=${KIND_KUBECTL_REQUEST_TIMEOUT}" "$@"
}

kubectl_with_wait_timeout() {
  run_bounded "$KIND_KUBECTL_WAIT_PROCESS_TIMEOUT_SECONDS" \
    kubectl "--request-timeout=${KIND_KUBECTL_REQUEST_TIMEOUT}" "$@"
}
