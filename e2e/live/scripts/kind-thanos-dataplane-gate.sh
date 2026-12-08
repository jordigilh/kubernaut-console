#!/usr/bin/env bash
# Thanos data-plane readiness gate for the fleet live-E2E lane
# (kubernaut#2787 mechanism 2, runs 47735398055 / 47973106772).
#
# WHAT THIS GATES: the spoke's fixture alerts only reach AF's severity
# triager through the hub's thanos-querier (sidecar -> store -> querier).
# The bridge ENDPOINT can be correctly wired (preflight proves that) while
# the spoke's alert data has not propagated into the querier's view — every
# triager query still succeeds (zero transport errors) and every
# investigate dies at severity triage with "no correlated alert or rule".
# This gate bounds that wait so the suite starts only after the data
# pipeline has demonstrably caught up.
#
# WHY IT RUNS AFTER THE FIXTURES STEP, NOT INSIDE PREFLIGHT (run
# 47973106772's lesson): fleet fixtures are created only on the spoke, by
# kind-setup-fixtures.sh, which runs after preflight. The gate's success
# signal is a FIRED fixture alert (labels.namespace startswith
# "console-e2e-") — the namespace label lives on the matched series and
# therefore on the fired alert, never on the rule definition (neither the
# spoke's demo-alerts rule nor the retargeted demo-app-alerts fixture rules
# define a rule-level namespace label). Before the fixtures exist, no
# alert can fire, so a preflight-time gate was unfalsifiable: it failed
# every fleet run with a false "rules not loading on the spoke" diagnosis
# while the real state was "fixtures not created yet".
#
# WHY THE QUERIER-SIDE NAMESPACE MATCH PROVES CROSS-CLUSTER PROPAGATION:
# fleet fixtures exist only on the spoke (kind-setup-fixtures.sh targets
# the spoke kubeconfig in fleet mode, so a later successful
# WorkflowExecution proves remote routing). A console-e2e-* namespace
# therefore cannot exist on the hub; the hub querier serving an alert for
# one proves it crossed the thanos bridge.
#
# Query mechanism: port-forward the service and curl the Prometheus API —
# kubectl --raw --server against the in-cluster service fails on TLS
# (service cert not verifiable with the kubeconfig CA) and would silently
# look like "no rules found" (run 47771863272's false failure).
#
# Usage (fleet mode only):
#   e2e/live/scripts/kind-thanos-dataplane-gate.sh \
#     --hub-kubeconfig PATH --spoke-kubeconfig PATH [--timeout-seconds N]
set -euo pipefail

MODE_USAGE="usage: $0 --hub-kubeconfig PATH --spoke-kubeconfig PATH [--timeout-seconds N]"
HUB_KUBECONFIG=""
SPOKE_KUBECONFIG=""
TIMEOUT_SECONDS=300

while [[ $# -gt 0 ]]; do
  case "$1" in
    --hub-kubeconfig) HUB_KUBECONFIG="${2:-}"; shift 2 ;;
    --spoke-kubeconfig) SPOKE_KUBECONFIG="${2:-}"; shift 2 ;;
    --timeout-seconds) TIMEOUT_SECONDS="${2:-}"; shift 2 ;;
    *) echo "$MODE_USAGE" >&2; exit 2 ;;
  esac
done

[[ -s "$HUB_KUBECONFIG" ]] || { echo "error: hub kubeconfig is missing" >&2; exit 2; }
[[ -s "$SPOKE_KUBECONFIG" ]] || { echo "error: spoke kubeconfig is missing (fleet-only gate)" >&2; exit 2; }
for command in kubectl jq curl; do
  command -v "$command" >/dev/null 2>&1 || { echo "error: $command is required" >&2; exit 2; }
done

# True when the Prometheus rules API at $1 serves at least one FIRED alert
# for a console-e2e-* fixture namespace. Rules never carry the namespace
# label themselves (see header) — fired alerts do.
fixture_alerts_visible() {
  local api_url="$1"
  curl -sf "$api_url/api/v1/rules" 2>/dev/null \
    | jq -e '[.data.groups[]?.rules[]?.alerts[]?
        | select(.labels.namespace // "" | startswith("console-e2e-"))]
      | length > 0' >/dev/null 2>&1
}

QUERIER_API="http://127.0.0.1:19099"
SPOKE_PROM_API="http://127.0.0.1:19098"
querier_pf_pid=""
spoke_pf_pid=""
cleanup() {
  for pid in "$querier_pf_pid" "$spoke_pf_pid"; do
    [[ -z "$pid" ]] || kill "$pid" 2>/dev/null || true
    [[ -z "$pid" ]] || wait "$pid" 2>/dev/null || true
  done
}
trap cleanup EXIT

kubectl --kubeconfig "$HUB_KUBECONFIG" port-forward -n monitoring svc/thanos-querier-svc 19099:9090 >/dev/null 2>&1 &
querier_pf_pid=$!
kubectl --kubeconfig "$SPOKE_KUBECONFIG" port-forward -n monitoring svc/prometheus-svc 19098:9090 >/dev/null 2>&1 &
spoke_pf_pid=$!
sleep 2

querier_ok="no"
spoke_ok="no"
deadline=$(( SECONDS + TIMEOUT_SECONDS ))
while (( SECONDS < deadline )); do
  if [[ "$spoke_ok" == "no" ]] && fixture_alerts_visible "$SPOKE_PROM_API"; then
    spoke_ok="yes"
  fi
  if fixture_alerts_visible "$QUERIER_API"; then
    querier_ok="yes"
    break
  fi
  sleep 5
done

if [[ "$querier_ok" == "yes" ]]; then
  echo "[PASS] Thanos querier serves spoke fixture alerts (data plane propagated)"
  exit 0
fi

if [[ "$spoke_ok" == "yes" ]]; then
  echo "[FAIL] Thanos querier has no spoke fixture alerts after ${TIMEOUT_SECONDS}s — SPOKE Prometheus HAS them: the thanos bridge (sidecar->store->querier) is not propagating cross-cluster (kubernaut#2787 mechanism 2)" >&2
else
  echo "[FAIL] Thanos querier has no spoke fixture alerts after ${TIMEOUT_SECONDS}s — SPOKE Prometheus ALSO lacks them: fixture PrometheusRules are not loading or their alerts are not firing on the spoke (kubernaut#2787 mechanism 2, rule-loading issue)" >&2
fi
exit 1
