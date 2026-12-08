#!/usr/bin/env bash
# Regression test for kind-thanos-dataplane-gate.sh's alert-match filters.
#
# The gate's jq programs decide when the fleet lane's thanos data plane
# has propagated spoke fixture alerts. They encode hard-won invariants
# from runs 47973106772 (rules never carry the namespace label — only
# FIRED alerts do) and the review round that added the state and dual-probe
# requirements. This test runs them against fixture JSON, cluster-free,
# per the same convention as test-deploy-mock-llm.sh; wired into ci.yml's
# live-lane-scripts job so the filters cannot silently regress.
set -uo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=kind-thanos-dataplane-gate.sh
# shellcheck disable=SC1091
source "${SCRIPT_DIR}/kind-thanos-dataplane-gate.sh"

WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT

failures=0
expect_match() {
  local filter_fn="$1" fixture="$2" expect="$3"
  if "$filter_fn" "$fixture"; then
    [[ "$expect" == "match" ]] && return 0
    echo "FAIL: $filter_fn matched $(basename "$fixture") (expected no-match)" >&2
  else
    [[ "$expect" == "nomatch" ]] && return 0
    echo "FAIL: $filter_fn did not match $(basename "$fixture") (expected match)" >&2
  fi
  failures=$((failures + 1))
}

cat >"$WORK/rules-firing.json" <<'EOF'
{"status":"success","data":{"groups":[{"name":"demo-app","rules":[
  {"name":"KubePodCrashLooping","state":"firing","labels":{"severity":"critical"},
   "alerts":[{"state":"firing","labels":{"alertname":"KubePodCrashLooping","namespace":"console-e2e-approval-abc123","severity":"critical"}}]}
]}]}}
EOF

cat >"$WORK/rules-pending.json" <<'EOF'
{"status":"success","data":{"groups":[{"name":"demo-app","rules":[
  {"name":"KubeStatefulSetReplicasMismatch","state":"pending","labels":{"severity":"critical"},
   "alerts":[{"state":"pending","labels":{"alertname":"KubeStatefulSetReplicasMismatch","namespace":"console-e2e-lifecycle-abc123","severity":"critical"}}]}
]}]}}
EOF

cat >"$WORK/rules-mixed.json" <<'EOF'
{"status":"success","data":{"groups":[{"name":"demo-app","rules":[
  {"name":"KubeStatefulSetReplicasMismatch","state":"pending","labels":{"severity":"critical"},
   "alerts":[
     {"state":"pending","labels":{"alertname":"KubeStatefulSetReplicasMismatch","namespace":"console-e2e-lifecycle-abc123","severity":"critical"}},
     {"state":"firing","labels":{"alertname":"KubePodCrashLooping","namespace":"console-e2e-contract-abc123","severity":"critical"}}
   ]}
]}]}}
EOF

cat >"$WORK/rules-other-namespace.json" <<'EOF'
{"status":"success","data":{"groups":[{"name":"demo-app","rules":[
  {"name":"KubePodCrashLooping","state":"firing","labels":{"severity":"critical","cluster":"remote-cluster"},
   "alerts":[{"state":"firing","labels":{"alertname":"KubePodCrashLooping","namespace":"demo-checkout","cluster":"remote-cluster","severity":"critical"}}]}
]}]}}
EOF

cat >"$WORK/rules-no-alerts.json" <<'EOF'
{"status":"success","data":{"groups":[{"name":"demo-app","rules":[
  {"name":"KubePodCrashLooping","state":"inactive","labels":{"severity":"critical"}}
]}]}}
EOF

cat >"$WORK/rules-empty.json" <<'EOF'
{"status":"success","data":{"groups":[]}}
EOF

cat >"$WORK/rules-rule-labels-only.json" <<'EOF'
{"status":"success","data":{"groups":[{"name":"console-e2e","rules":[
  {"name":"KubePodCrashLooping","state":"firing","labels":{"severity":"critical"}}
]}]}}
EOF

cat >"$WORK/query-hits.json" <<'EOF'
{"status":"success","data":{"result":[
  {"metric":{"__name__":"ALERTS","alertname":"KubePodCrashLooping","alertstate":"firing","namespace":"console-e2e-cancel-abc123","severity":"critical"},"value":[1796730000,"1"]}
]}}
EOF

cat >"$WORK/query-empty.json" <<'EOF'
{"status":"success","data":{"result":[]}}
EOF

echo "==> rules-API filter: fired fixture alerts"
expect_match fixture_alerts_in_rules_json "$WORK/rules-firing.json" match
expect_match fixture_alerts_in_rules_json "$WORK/rules-pending.json" nomatch
expect_match fixture_alerts_in_rules_json "$WORK/rules-mixed.json" match
expect_match fixture_alerts_in_rules_json "$WORK/rules-other-namespace.json" nomatch
expect_match fixture_alerts_in_rules_json "$WORK/rules-no-alerts.json" nomatch
expect_match fixture_alerts_in_rules_json "$WORK/rules-empty.json" nomatch
expect_match fixture_alerts_in_rules_json "$WORK/rules-rule-labels-only.json" nomatch

echo "==> ALERTS-query filter"
expect_match fixture_alerts_in_query_json "$WORK/query-hits.json" match
expect_match fixture_alerts_in_query_json "$WORK/query-empty.json" nomatch
expect_match fixture_alerts_in_query_json "$WORK/rules-empty.json" nomatch

if (( failures > 0 )); then
  echo "FAIL: ${failures} filter regression(s)" >&2
  exit 1
fi
echo "PASS: kind-thanos-dataplane-gate.sh alert-match filters"
