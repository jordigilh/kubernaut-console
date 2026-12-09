#!/usr/bin/env bash
# Thanos data-plane readiness gate for the fleet live-E2E lane
# (kubernaut#2787 mechanism 2, runs 47735398055 / 47973106772).
#
# WHAT THIS GATES: the spoke's fixture alerts only reach AF's severity
# triager through the hub's thanos-querier. The bridge ENDPOINT can be
# correctly wired (preflight proves that) while the spoke's alert data
# has not propagated into the querier's view — every triager query still
# succeeds (zero transport errors) and every investigate dies at severity
# triage with "no correlated alert or rule". This gate bounds that wait
# so the suite starts only after the data pipeline has demonstrably
# caught up.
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
# TWO INDEPENDENT PROBES, EITHER OF WHICH PASSES (belt-and-braces): the
# thanos querier's rules endpoint only aggregates endpoints registered
# via its --rule flag (Rules gRPC API — a live proxy through the sidecar,
# SEPARATE from the --store path that carries series). Preflight proves
# only the store wiring, so relying on the rules endpoint alone could
# fail every run with a false "bridge broken" if the rules endpoint is
# not configured. The second probe instant-queries the ALERTS series
# (ALERTS{namespace=~"console-e2e-.*",alertstate="firing"}), which rides
# the store path preflight already proved and matches the data path AF's
# severity triager actually queries.
#
# Query mechanism: port-forward the service and curl the Prometheus API —
# kubectl --raw --server against the in-cluster service fails on TLS
# (service cert not verifiable with the kubeconfig CA) and would silently
# look like "no rules found" (run 47771863272's false failure). The
# port-forwards are SUPERVISED: kubectl port-forward can drop mid-wait,
# and an unsupervised dead forward makes a connection-refused curl
# indistinguishable from "no alerts", reproducing the false-diagnosis
# class this gate exists to kill (review round 2, finding 2). Each poll
# restarts any forward whose process has died, and the failure message
# reports how often that happened.
#
# THE PROBES SPEAK HTTPS (run 48086973580 + helios08 live repro,
# 2026-12-08): the fleet monitoring stack serves its web ports over TLS —
# the spoke Prometheus CR sets web.tlsConfig, and kubernaut's own
# infrastructure configures every client with https://prometheus-svc...:9090
# (test/infrastructure/demo_operator.go, monitoring_tls.go's
# tls_server_config covers prometheus-svc AND thanos-querier-svc). A
# plain-http request against those ports is answered with HTTP 400, so a
# `curl -sf http://...` fails on every cycle while the data plane is
# perfectly healthy — the exact false-diagnosis class this gate exists to
# kill, and the one every fleet run reported until now ("SPOKE Prometheus
# ALSO lacks them", runs 48055157113 and 48086973580; the helios08
# reproduction of 48086973580 showed http:// -> 400 from both endpoints
# while https:// served 6 firing console-e2e alerts on the spoke AND
# through the hub querier). Verification is skipped (-k) by the same
# division of labor as kind-preflight.sh's `curl -ksS` edge probes: this
# gate tests the DATA PLANE, endpoint identity is preflight's job — and
# the port-forward presents the in-cluster service cert, whose SANs
# (prometheus-svc, thanos-querier-svc) do not include 127.0.0.1, so
# verification would need --resolve gymnastics for no extra signal.
#
# The jq filters are extracted into pure functions over a JSON file so
# test-kind-thanos-dataplane-gate.sh can regress them cluster-free (same
# convention as test-deploy-mock-llm.sh, wired into ci.yml's
# live-lane-scripts job).
#
# Usage (fleet mode only):
#   e2e/live/scripts/kind-thanos-dataplane-gate.sh \
#     --hub-kubeconfig PATH --spoke-kubeconfig PATH [--timeout-seconds N]
set -euo pipefail

MODE_USAGE="usage: $0 --hub-kubeconfig PATH --spoke-kubeconfig PATH [--timeout-seconds N]"

# FIRED alerts for a console-e2e-* fixture namespace, from a Prometheus
# /api/v1/rules response. Rules never carry the namespace label
# themselves (see header) — fired alerts do; pending alerts do not count.
RULES_FILTER='[.data.groups[]?.rules[]?.alerts[]?
    | select(.state == "firing")
    | select(.labels.namespace // "" | startswith("console-e2e-"))]
  | length > 0'

# Fired fixture alerts from a Prometheus /api/v1/query response for
# ALERTS{namespace=~"console-e2e-.*",alertstate="firing"}.
QUERY_FILTER='[.data.result[]?] | length > 0'

ALERTS_QUERY='ALERTS{namespace=~"console-e2e-.*",alertstate="firing"}'

# Every network probe is transfer-bounded (CodeRabbit finding on PR #278,
# and the lane's own convention — see KIND_KUBECTL_WAIT_PROCESS_TIMEOUT_
# SECONDS in kind-command-helpers.sh, run 47611382058's process-bound
# lesson): a wedged-but-alive port-forward or API server must cost its
# bounded slice and fail its condition, never stall the loop. Worst-case
# gate wall time is therefore the 300s deadline plus up to ~50s of
# in-flight bounded probes (first cycle ~49s: 2x ensure_pf restart, up to
# 4 curls x 10s across both endpoints, sleep 5; ~25s per later cycle once
# the spoke is confirmed, up to ~45s while it isn't) — bounded and
# CI-acceptable, but not a hard 300s wall.
PROBE_TIMEOUT_SECONDS=10
KUBECTL_REQUEST_TIMEOUT=30s

# Pure helpers (JSON file in, exit status out) — regression-tested.
fixture_alerts_in_rules_json() {
  jq -e "$RULES_FILTER" "$1" >/dev/null 2>&1
}

fixture_alerts_in_query_json() {
  jq -e "$QUERY_FILTER" "$1" >/dev/null 2>&1
}

main() {
  local HUB_KUBECONFIG="" SPOKE_KUBECONFIG="" TIMEOUT_SECONDS=300 DIAGNOSTICS_DIR=""
  while [[ $# -gt 0 ]]; do
    case "$1" in
      --hub-kubeconfig) HUB_KUBECONFIG="${2:-}"; shift 2 ;;
      --spoke-kubeconfig) SPOKE_KUBECONFIG="${2:-}"; shift 2 ;;
      --timeout-seconds) TIMEOUT_SECONDS="${2:-}"; shift 2 ;;
      --diagnostics-dir) DIAGNOSTICS_DIR="${2:-}"; shift 2 ;;
      *) echo "$MODE_USAGE" >&2; exit 2 ;;
    esac
  done

  [[ -s "$HUB_KUBECONFIG" ]] || { echo "error: hub kubeconfig is missing" >&2; exit 2; }
  [[ -s "$SPOKE_KUBECONFIG" ]] || { echo "error: spoke kubeconfig is missing (fleet-only gate)" >&2; exit 2; }
  local command
  for command in kubectl jq curl; do
    command -v "$command" >/dev/null 2>&1 || { echo "error: $command is required" >&2; exit 2; }
  done

  local QUERIER_API="https://127.0.0.1:19099"
  local SPOKE_PROM_API="https://127.0.0.1:19098"
  local querier_pf_pid="" spoke_pf_pid="" pf_restarts=0

  # shellcheck disable=SC2329  # invoked via trap
  cleanup() {
    local pid
    for pid in "$querier_pf_pid" "$spoke_pf_pid"; do
      [[ -z "$pid" ]] && continue
      kill "$pid" 2>/dev/null || true
      wait "$pid" 2>/dev/null || true
    done
  }
  trap cleanup EXIT

  # (Re)establish a port-forward if its process died. kubectl port-forward
  # drops often enough mid-wait that an unsupervised forward is its own
  # false-diagnosis vector.
  ensure_pf() {
    local var="$1" kubeconfig="$2" service="$3" port="$4"
    if [[ -n "${!var}" ]] && kill -0 "${!var}" 2>/dev/null; then
      return 0
    fi
    if [[ -n "${!var}" ]]; then
      kill "${!var}" 2>/dev/null || true
      wait "${!var}" 2>/dev/null || true
      pf_restarts=$((pf_restarts + 1))
    fi
    kubectl --kubeconfig "$kubeconfig" port-forward -n monitoring "svc/${service}" "${port}:9090" >/dev/null 2>&1 &
    printf -v "$var" '%s' "$!"
    sleep 2
  }

  # True when the endpoint at $1 shows a fired fixture alert through
  # either probe (rules API, or an instant ALERTS query through the
  # store path).
  fixture_signal_visible() {
    local api_url="$1"
    if curl -s -k -f --max-time "$PROBE_TIMEOUT_SECONDS" "${api_url}/api/v1/rules" -o /tmp/thanos-gate-rules.$$ 2>/dev/null \
      && fixture_alerts_in_rules_json "/tmp/thanos-gate-rules.$$"; then
      rm -f "/tmp/thanos-gate-rules.$$"
      return 0
    fi
    rm -f "/tmp/thanos-gate-rules.$$"
    if curl -s -k -f --max-time "$PROBE_TIMEOUT_SECONDS" -G "${api_url}/api/v1/query" --data-urlencode "query=${ALERTS_QUERY}" -o /tmp/thanos-gate-query.$$ 2>/dev/null \
      && fixture_alerts_in_query_json "/tmp/thanos-gate-query.$$"; then
      rm -f "/tmp/thanos-gate-query.$$"
      return 0
    fi
    rm -f "/tmp/thanos-gate-query.$$"
    return 1
  }

  ensure_pf querier_pf_pid "$HUB_KUBECONFIG" thanos-querier-svc 19099
  ensure_pf spoke_pf_pid "$SPOKE_KUBECONFIG" prometheus-svc 19098

  # Run 48055157113 postmortem hook: a failure leaves nothing to inspect
  # (the lane tears its clusters down), so dump the raw evidence both
  # endpoints served plus the spoke's rule objects. Without this, a
  # "spoke also lacks them" verdict cannot distinguish rules-not-loaded
  # from alerts-not-firing from a dead port-forward after the fact.
  dump_evidence() {
    [[ -n "$DIAGNOSTICS_DIR" ]] || return 0
    mkdir -p "$DIAGNOSTICS_DIR" 2>/dev/null || return 0
    local d="$DIAGNOSTICS_DIR/thanos-gate"
    mkdir -p "$d" 2>/dev/null || return 0
    # The forwards can die on the final poll cycle — the same supervision
    # gap the poll loop guards against — so re-establish them before
    # dumping, or the probes below test a dead tunnel instead of the
    # endpoints (review finding on the TLS fix, run 48086973580's dump
    # wrote no JSON at all and hid why).
    local status="$d/probe-status.txt" rc
    {
      echo "# probe exit codes: 0=ok 7=connection refused (dead forward?) 22=HTTP>=400 28=timeout 35/52/56=TLS/protocol/empty-reply"
    } > "$status"
    local pf_before="$pf_restarts"
    ensure_pf querier_pf_pid "$HUB_KUBECONFIG" thanos-querier-svc 19099
    ensure_pf spoke_pf_pid "$SPOKE_KUBECONFIG" prometheus-svc 19098
    # ensure_pf gives a restarted forward only a 2s bind window; give a
    # fresh restart a short grace so a slow bind is not recorded as
    # "connection refused" — a misleading class for the postmortem the
    # dump exists for (review round 2).
    (( pf_restarts > pf_before )) && sleep 5
    rc=0; curl -s -k -f --max-time "$PROBE_TIMEOUT_SECONDS" "${SPOKE_PROM_API}/api/v1/rules" -o "$d/spoke-rules.json" 2>/dev/null || rc=$?; echo "spoke-rules curl_exit=${rc}" >> "$status"
    rc=0; curl -s -k -f --max-time "$PROBE_TIMEOUT_SECONDS" -G "${SPOKE_PROM_API}/api/v1/query" --data-urlencode "query=${ALERTS_QUERY}" -o "$d/spoke-alerts-query.json" 2>/dev/null || rc=$?; echo "spoke-alerts-query curl_exit=${rc}" >> "$status"
    rc=0; curl -s -k -f --max-time "$PROBE_TIMEOUT_SECONDS" "${QUERIER_API}/api/v1/rules" -o "$d/querier-rules.json" 2>/dev/null || rc=$?; echo "querier-rules curl_exit=${rc}" >> "$status"
    rc=0; curl -s -k -f --max-time "$PROBE_TIMEOUT_SECONDS" -G "${QUERIER_API}/api/v1/query" --data-urlencode "query=${ALERTS_QUERY}" -o "$d/querier-alerts-query.json" 2>/dev/null || rc=$?; echo "querier-alerts-query curl_exit=${rc}" >> "$status"
    kubectl --request-timeout="$KUBECTL_REQUEST_TIMEOUT" --kubeconfig "$SPOKE_KUBECONFIG" get prometheusrules -A -o yaml > "$d/spoke-prometheusrules.yaml" 2>"$d/spoke-prometheusrules.error" || true
    kubectl --request-timeout="$KUBECTL_REQUEST_TIMEOUT" --kubeconfig "$SPOKE_KUBECONFIG" -n monitoring get prometheus -o yaml > "$d/spoke-prometheus-cr.yaml" 2>"$d/spoke-prometheus-cr.error" || true
    echo "querier_ok=${querier_ok} spoke_ok=${spoke_ok} pf_restarts=${pf_restarts}" > "$d/gate-state.txt"
    echo "gate evidence written to $d" >&2
  }

  local querier_ok="no" spoke_ok="no"
  local deadline=$(( SECONDS + TIMEOUT_SECONDS ))
  while (( SECONDS < deadline )); do
    ensure_pf querier_pf_pid "$HUB_KUBECONFIG" thanos-querier-svc 19099
    ensure_pf spoke_pf_pid "$SPOKE_KUBECONFIG" prometheus-svc 19098
    if [[ "$spoke_ok" == "no" ]] && fixture_signal_visible "$SPOKE_PROM_API"; then
      spoke_ok="yes"
    fi
    if fixture_signal_visible "$QUERIER_API"; then
      querier_ok="yes"
      break
    fi
    sleep 5
  done

  local pf_note=""
  if [[ "$querier_ok" == "yes" ]]; then
    echo "[PASS] Thanos querier serves spoke fixture alerts (data plane propagated)"
    exit 0
  fi

  dump_evidence

  # Computed AFTER dump_evidence: the dump's own ensure_pf calls can
  # restart a forward that died on the final poll cycle, and the message
  # must not claim "restarted 0x" while gate-state.txt records a restart
  # (review round 2).
  (( pf_restarts > 0 )) && pf_note=" (port-forwards restarted ${pf_restarts}x during the wait — treat a failure with restarts>0 as suspect before trusting the diagnosis)"

  if [[ "$spoke_ok" == "yes" ]]; then
    echo "[FAIL] Thanos querier has no spoke fixture alerts after ${TIMEOUT_SECONDS}s — SPOKE Prometheus HAS them: the thanos bridge (sidecar->store->querier) is not propagating cross-cluster (kubernaut#2787 mechanism 2)${pf_note}" >&2
  else
    echo "[FAIL] Thanos querier has no spoke fixture alerts after ${TIMEOUT_SECONDS}s — SPOKE Prometheus ALSO lacks them: fixture PrometheusRules are not loading, their alerts are not firing, or the probe itself failed — raw evidence and probe exit codes are in ${DIAGNOSTICS_DIR:-the diagnostics dir}/thanos-gate (kubernaut#2787 mechanism 2, rule-loading issue)${pf_note}" >&2
  fi
  exit 1
}

# Only run when executed directly; test-kind-thanos-dataplane-gate.sh
# sources this file to regress the pure filter functions.
if [[ "${BASH_SOURCE[0]}" == "$0" ]]; then
  main "$@"
fi
