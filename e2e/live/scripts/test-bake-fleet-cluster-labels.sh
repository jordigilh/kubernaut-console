#!/usr/bin/env bash
# Regression test for bake-fleet-cluster-labels.py.
#
# The bake is the difference between a fleet-mode investigation dying at
# RR creation ("cannot determine severity", first fleet suite run
# 2026-12-08: all 11 investigation specs) and correlating: thanos#7327
# strips external labels from the Rules-API alert instances the AF
# severity triager reads, so the cluster attribution must live in each
# rule's STATIC labels. Cluster-free, same convention as
# test-kind-thanos-dataplane-gate.sh; wired into ci.yml's
# live-lane-scripts job.
set -uo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT

failures=0
expect() {
  local description="$1" expect="$2" actual="$3"
  if [[ "$expect" == "$actual" ]]; then
    return 0
  fi
  echo "FAIL: ${description}: expected ${expect}, got ${actual}" >&2
  failures=$((failures + 1))
}

cat >"$WORK/rules-list.json" <<'EOF'
{
  "kind": "List",
  "items": [
    {
      "apiVersion": "monitoring.coreos.com/v1",
      "kind": "PrometheusRule",
      "metadata": {"name": "demo-app-alerts", "namespace": "console-e2e-a-r1"},
      "spec": {"groups": [
        {"name": "demo-app", "rules": [
          {"alert": "A", "labels": {"severity": "critical"}},
          {"alert": "B"}
        ]}
      ]}
    },
    {
      "apiVersion": "monitoring.coreos.com/v1",
      "kind": "PrometheusRule",
      "metadata": {"name": "demo-app-alerts", "namespace": "console-e2e-b-r1"},
      "spec": {"groups": [
        {"name": "demo-app", "rules": [
          {"alert": "C", "labels": {"severity": "warning", "cluster": "stale-cluster"}}
        ]}
      ]}
    }
  ]
}
EOF

cat >"$WORK/rules-single.json" <<'EOF'
{
  "apiVersion": "monitoring.coreos.com/v1",
  "kind": "PrometheusRule",
  "metadata": {"name": "demo-app-alerts", "namespace": "console-e2e-c-r1"},
  "spec": {"groups": [
    {"name": "demo-app", "rules": [
      {"alert": "D", "labels": {"severity": "critical"}}
    ]}
  ]}
}
EOF

echo "==> bakes every rule in a List, creates missing labels, overwrites stale ones"
python3 "$SCRIPT_DIR/bake-fleet-cluster-labels.py" remote-cluster <"$WORK/rules-list.json" >"$WORK/out-list.json"
expect "List kind preserved" "List" "$(jq -r .kind "$WORK/out-list.json")"
expect "rule A cluster" "remote-cluster" "$(jq -r '.items[0].spec.groups[0].rules[0].labels.cluster' "$WORK/out-list.json")"
expect "rule B cluster (labels created)" "remote-cluster" "$(jq -r '.items[0].spec.groups[0].rules[1].labels.cluster' "$WORK/out-list.json")"
expect "rule C cluster (stale overwritten)" "remote-cluster" "$(jq -r '.items[1].spec.groups[0].rules[0].labels.cluster' "$WORK/out-list.json")"
expect "rule A severity preserved" "critical" "$(jq -r '.items[0].spec.groups[0].rules[0].labels.severity' "$WORK/out-list.json")"

echo "==> bakes a single PrometheusRule object"
python3 "$SCRIPT_DIR/bake-fleet-cluster-labels.py" remote-cluster <"$WORK/rules-single.json" >"$WORK/out-single.json"
expect "single rule cluster" "remote-cluster" "$(jq -r '.spec.groups[0].rules[0].labels.cluster' "$WORK/out-single.json")"

echo "==> idempotent (second bake changes nothing)"
python3 "$SCRIPT_DIR/bake-fleet-cluster-labels.py" remote-cluster <"$WORK/out-list.json" >"$WORK/out-list2.json"
if diff -q "$WORK/out-list.json" "$WORK/out-list2.json" >/dev/null; then
  expect "idempotent" "same" "same"
else
  expect "idempotent" "same" "changed"
fi

echo "==> rejects a missing cluster id"
if python3 "$SCRIPT_DIR/bake-fleet-cluster-labels.py" <"$WORK/rules-single.json" >/dev/null 2>&1; then
  expect "missing cluster id exits nonzero" "nonzero" "zero"
else
  expect "missing cluster id exits nonzero" "nonzero" "nonzero"
fi

echo "==> normalizes a JSON null labels value instead of skipping it"
cat >"$WORK/rules-null-labels.json" <<'EOF'
{
  "apiVersion": "monitoring.coreos.com/v1",
  "kind": "PrometheusRule",
  "metadata": {"name": "demo-app-alerts", "namespace": "console-e2e-e-r1"},
  "spec": {"groups": [
    {"name": "demo-app", "rules": [
      {"alert": "E", "labels": null}
    ]}
  ]}
}
EOF
python3 "$SCRIPT_DIR/bake-fleet-cluster-labels.py" remote-cluster <"$WORK/rules-null-labels.json" >"$WORK/out-null.json"
expect "null labels normalized and baked" "remote-cluster" "$(jq -r '.spec.groups[0].rules[0].labels.cluster' "$WORK/out-null.json")"

echo "==> rejects unparseable JSON with a clean nonzero exit"
if echo 'not json' | python3 "$SCRIPT_DIR/bake-fleet-cluster-labels.py" remote-cluster >/dev/null 2>&1; then
  expect "unparseable JSON exits nonzero" "nonzero" "zero"
else
  expect "unparseable JSON exits nonzero" "nonzero" "nonzero"
fi

if (( failures > 0 )); then
  echo "FAIL: ${failures} bake regression(s)" >&2
  exit 1
fi

echo "PASS: bake-fleet-cluster-labels.py"
