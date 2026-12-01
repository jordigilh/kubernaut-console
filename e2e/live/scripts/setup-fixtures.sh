#!/usr/bin/env bash
# Provisions all e2e/live fixture namespaces needed by playwright.live-v15.config.ts
# (the release/v1.5 / shared-OpenShift-dev-cluster suite) with a fresh, random
# suffix, then prints an env file to `source` before running the suite.
#
# Why randomized namespaces (2026-08-05): RemediationOrchestrator has three
# independent safety mechanisms that key off the *target resource identity*,
# not the test name, and all three fire on a namespace that's already been
# remediated (or failed to remediate) a few times earlier in the same
# session/day:
#   - ConsecutiveFailures (BR-ORCH-042): 3 consecutive Failed/Blocked RRs for
#     the same signal-target fingerprint block *all* new RRs on it for 1h.
#   - RecentlyRemediated (DD-WE-001): blocks re-running the *same* workflow
#     on the same target within 5m of a prior success.
#   - IneffectiveChain (issue #214, BR-ORCH-042.5): 3 consecutive ineffective
#     remediations (hash-chain match) within a 4h lookback escalates to
#     manual review instead of retrying.
# Before this script, the workaround was hand-bumping the namespace's numeric
# suffix (console-e2e-lifecycle -> -2 -> -3, see full-remediation-lifecycle.spec.ts's
# TARGETS comment) every time one fouled — this script does the equivalent
# automatically, on every run, so it never needs to happen by hand again.
#
# Credentials handling: this script never writes secrets into the workspace.
# The only file it writes lives under $HOME (KUBERNAUT_E2E_STATE_DIR, default
# ~/.config/kubernaut-console-e2e/), and it contains namespace names only —
# no credentials. See fetch-creds.sh for the (separate) Keycloak credential
# cache, also $HOME-based.
#
# Usage:
#   e2e/live/scripts/setup-fixtures.sh [suffix]
#   source ~/.config/kubernaut-console-e2e/fixtures.env
#   npx playwright test --config=playwright.live-v15.config.ts
#
# Prerequisites: KUBECONFIG pointed at the shared OpenShift dev cluster, and
# a local checkout of kubernaut-demo-scenarios (see DEMO_SCENARIOS_DIR below)
# for the crashloop, memory-escalation, and statefulset-pvc-failure scenarios'
# manifests.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
STATE_DIR="${KUBERNAUT_E2E_STATE_DIR:-$HOME/.config/kubernaut-console-e2e}"
FIXTURES_ENV_FILE="$STATE_DIR/fixtures.env"
DEMO_SCENARIOS_DIR="${KUBERNAUT_DEMO_SCENARIOS_DIR:-$HOME/go/src/github.com/jordigilh/kubernaut-demo-scenarios}"
# openshift-monitoring is OpenShift's built-in monitoring stack namespace, not
# a Kubernetes standard — vanilla k8s + Prometheus Operator installs commonly
# use "monitoring" (or something else entirely, operator-chosen). Override for
# non-OpenShift clusters; the PrometheusRule CRD itself (monitoring.coreos.com/v1)
# is still required either way — this only affects which namespace it's created in.
MONITORING_NAMESPACE="${MONITORING_NAMESPACE:-openshift-monitoring}"
CONFIGMAP_MANIFEST="$DEMO_SCENARIOS_DIR/scenarios/crashloop/manifests/configmap.yaml"
DEPLOYMENT_MANIFEST="$DEMO_SCENARIOS_DIR/scenarios/crashloop/manifests/deployment.yaml"
PROMETHEUS_RULE_MANIFEST="$DEMO_SCENARIOS_DIR/scenarios/crashloop/manifests/prometheus-rule.yaml"
MEMORY_DEPLOYMENT_MANIFEST="$DEMO_SCENARIOS_DIR/scenarios/memory-leak/manifests/deployment.yaml"
MEMORY_PROMETHEUS_RULE_MANIFEST="$DEMO_SCENARIOS_DIR/scenarios/memory-leak/manifests/prometheus-rule.yaml"
STATEFULSET_MANIFEST="$DEMO_SCENARIOS_DIR/scenarios/statefulset-pvc-failure/manifests/statefulset.yaml"
STATEFULSET_NAMESPACE_MANIFEST="$DEMO_SCENARIOS_DIR/scenarios/statefulset-pvc-failure/manifests/namespace.yaml"
STATEFULSET_PROMETHEUS_RULE_MANIFEST="$DEMO_SCENARIOS_DIR/scenarios/statefulset-pvc-failure/manifests/prometheus-rule.yaml"
FIXTURES_LIST="$SCRIPT_DIR/fixtures.list"

if ! command -v oc >/dev/null 2>&1; then
  echo "error: 'oc' not found on PATH" >&2
  exit 1
fi
if [[ ! -f "$CONFIGMAP_MANIFEST" || ! -f "$DEPLOYMENT_MANIFEST" || ! -f "$PROMETHEUS_RULE_MANIFEST" ]]; then
  echo "error: kubernaut-demo-scenarios crashloop manifests not found under $DEMO_SCENARIOS_DIR" >&2
  echo "       set KUBERNAUT_DEMO_SCENARIOS_DIR if your checkout lives elsewhere" >&2
  exit 1
fi
if [[ ! -f "$MEMORY_DEPLOYMENT_MANIFEST" || ! -f "$MEMORY_PROMETHEUS_RULE_MANIFEST" ]]; then
  echo "error: kubernaut-demo-scenarios memory-leak manifests not found under $DEMO_SCENARIOS_DIR" >&2
  echo "       (the memory-escalation scenario was deleted 2026-09-22; memory-leak is its" >&2
  echo "        replacement, same shape as the kind lane's kind-setup-fixtures.sh)" >&2
  echo "       set KUBERNAUT_DEMO_SCENARIOS_DIR if your checkout lives elsewhere" >&2
  exit 1
fi
if [[ ! -f "$STATEFULSET_MANIFEST" || ! -f "$STATEFULSET_NAMESPACE_MANIFEST" || ! -f "$STATEFULSET_PROMETHEUS_RULE_MANIFEST" ]]; then
  echo "error: kubernaut-demo-scenarios statefulset-pvc-failure manifests not found under $DEMO_SCENARIOS_DIR" >&2
  echo "       set KUBERNAUT_DEMO_SCENARIOS_DIR if your checkout lives elsewhere" >&2
  exit 1
fi

SUFFIX="${1:-$(openssl rand -hex 3 2>/dev/null || printf '%06x' "$RANDOM")}"
echo "Fixture run suffix: $SUFFIX"

mkdir -p "$STATE_DIR"
chmod 700 "$STATE_DIR"

# Shared, cluster-wide PrometheusRule (openshift-monitoring) that fires the
# crashloop, OOM, and StatefulSet replica-mismatch alerts for every
# console-e2e-* namespace regardless of run suffix. Idempotent/self-healing:
# re-sources its annotation text from
# kubernaut-demo-scenarios' own crashloop prometheus-rule.yaml on every run
# instead of hand-copying it once, so it can never silently drift from the
# text the golden transcripts were actually captured against.
#
# Why this matters (found 2026-08-07 live validation): this rule's `summary`
# annotation had drifted to a hand-written approximation ("...is in
# CrashLoopBackOff.") instead of the demo-scenario's actual text ("...is
# restarting repeatedly (N restarts in 5m)."), which is part of the alert
# content a real LLM's RCA sees. Two consecutive crashloopTarget runs
# concluded no_matching_workflows instead of the documented
# crashloop-rollback-v1 while this drift was live — reverted immediately
# once caught, but the *drift itself* (a hand-authored rule silently
# diverging from its source of truth) was the actual defect, independent of
# whether that specific text difference was the proximate cause. This
# function is the fix: never hand-author this text again.
ensure_console_e2e_alerts_rule() {
  local crashloop_summary crashloop_description oom_summary oom_description stateful_summary stateful_description
  crashloop_summary=$(oc create --dry-run=client -f "$PROMETHEUS_RULE_MANIFEST" -o jsonpath='{.spec.groups[0].rules[0].annotations.summary}')
  crashloop_description=$(oc create --dry-run=client -f "$PROMETHEUS_RULE_MANIFEST" -o jsonpath='{.spec.groups[0].rules[0].annotations.description}')
  oom_summary=$(oc create --dry-run=client -f "$MEMORY_PROMETHEUS_RULE_MANIFEST" -o jsonpath='{.spec.groups[0].rules[0].annotations.summary}')
  oom_description=$(oc create --dry-run=client -f "$MEMORY_PROMETHEUS_RULE_MANIFEST" -o jsonpath='{.spec.groups[0].rules[0].annotations.description}')
  stateful_summary=$(oc create --dry-run=client -f "$STATEFULSET_PROMETHEUS_RULE_MANIFEST" -o jsonpath='{.spec.groups[0].rules[0].annotations.summary}')
  stateful_description=$(oc create --dry-run=client -f "$STATEFULSET_PROMETHEUS_RULE_MANIFEST" -o jsonpath='{.spec.groups[0].rules[0].annotations.description}')
  cat <<EOF | oc apply -f - >/dev/null
apiVersion: monitoring.coreos.com/v1
kind: PrometheusRule
metadata:
  name: console-e2e-alerts
  namespace: $MONITORING_NAMESPACE
  labels:
    console-e2e: "true"
spec:
  groups:
  - name: console-e2e
    rules:
    - alert: KubePodCrashLooping
      expr: |
        max_over_time(
          kube_pod_container_status_waiting_reason{
            namespace=~"console-e2e-.*",
            reason="CrashLoopBackOff"
          }[2m]
        ) > 0
      for: 30s
      labels:
        severity: critical
      annotations:
        summary: |
          $crashloop_summary
        description: |
          $crashloop_description
    - alert: ContainerOOMKilling
      expr: |
        kube_pod_container_status_last_terminated_reason{
          namespace=~"console-e2e-.*",
          reason="OOMKilled"
        } > 0
      for: 10s
      labels:
        severity: critical
      annotations:
        summary: |
          $oom_summary
        description: |
          $oom_description
    - alert: KubeStatefulSetReplicasMismatch
      expr: |
        kube_statefulset_status_replicas_ready{
          namespace=~"console-e2e-.*"
        }
        <
        kube_statefulset_replicas{
          namespace=~"console-e2e-.*"
        }
      for: 30s
      labels:
        severity: critical
      annotations:
        summary: |
          $stateful_summary
        description: |
          $stateful_description
EOF
}

echo "Ensuring console-e2e-alerts PrometheusRule matches kubernaut-demo-scenarios' text..."
ensure_console_e2e_alerts_rule

create_namespace() {
  local ns="$1" env_label="$2"
  oc create namespace "$ns" --dry-run=client -o yaml | oc apply -f - >/dev/null
  oc label namespace "$ns" kubernaut.ai/managed=true --overwrite >/dev/null
  if [[ "$env_label" == "production" ]]; then
    # Required for crashloop-rollback-v1 (and every sibling rollback
    # workflow) to match at all: the catalog registers them with
    # labels.environment: ["production"], no wildcard (confirmed via direct
    # remediation_workflow_catalog query, 2026-08-05). Without this label,
    # workflow discovery returns zero candidates regardless of confidence.
    oc label namespace "$ns" kubernaut.ai/environment=production --overwrite >/dev/null
  else
    # A reused suffix can carry the label from a pre-inert-fixture run;
    # remove it so inertness does not depend on cluster freshness
    # (CodeRabbit: apply does not remove labels previously set).
    oc label namespace "$ns" kubernaut.ai/environment- >/dev/null 2>&1 || true
  fi
}

# crashloop: kubernaut-demo-scenarios' `worker` Deployment (a real
# demo-http-server), retargeted per-namespace, then faulted with a bad
# release command override — same shape as
# kubernaut-demo-scenarios/scenarios/crashloop/inject-bad-release.sh.
#
# The source namespace placeholder is read from the manifest itself rather
# than hardcoded, for the same reason ensure_console_e2e_alerts_rule() reads
# its annotation text dynamically: kubernaut-demo-scenarios has renamed this
# placeholder before without notice (demo-checkout -> demo-crashloop,
# 2026-08-27, found when this script broke against a fresh checkout) and a
# hardcoded literal here silently drifts out of sync again the next time it
# does.
setup_crashloop() {
  local ns="$1" src_ns
  create_namespace "$ns" "production"
  src_ns=$(grep -m1 '^\s*namespace:' "$CONFIGMAP_MANIFEST" | awk '{print $2}')
  sed "s/namespace: $src_ns/namespace: $ns/" "$CONFIGMAP_MANIFEST" | oc apply -f - >/dev/null
  sed "s/namespace: $src_ns/namespace: $ns/" "$DEPLOYMENT_MANIFEST" | oc apply -f - >/dev/null
  # The upstream manifest's nginx:1.27-alpine container has no writable temp
  # dirs — fine under a permissive/anyuid SCC, but crash-loops ("mkdir
  # /var/cache/nginx/client_temp: permission denied") under OpenShift's
  # default restricted-v2 SCC's random non-root UID (found 2026-08-27 on a
  # fresh strict SNO cluster; likely masked on clusters with a broader
  # default SCC binding).
  #
  # Fix is emptyDir mounts only, deliberately with NO securityContext block.
  # This must work identically on vanilla Kubernetes too (no SCC there at
  # all): an earlier version of this patch added `runAsNonRoot: true`, which
  # happened to work on OpenShift only because its SCC admission controller
  # auto-injects a concrete non-root runAsUser to satisfy it — but nginx's
  # own image defaults to UID 0, so on vanilla k8s (no SCC, no auto-inject)
  # the kubelet would refuse to start the container at all ("has
  # runAsNonRoot and image will run as root"). The actual defect is the
  # unwritable baked-in directory, not which UID runs the process — emptyDir
  # mounts fix that directly and work under any UID on any platform, since
  # kubelet creates emptyDir mount points world-writable by default. Patched
  # here rather than in the upstream manifest since it's a portability gap,
  # not a scenario-content change — filed as a gap for kubernaut-demo-scenarios
  # to fix at the source; remove this patch once that lands.
  oc patch deployment worker -n "$ns" --type=json -p '[
    {"op":"add","path":"/spec/template/spec/containers/0/volumeMounts/-","value":{"name":"nginx-cache","mountPath":"/var/cache/nginx"}},
    {"op":"add","path":"/spec/template/spec/containers/0/volumeMounts/-","value":{"name":"nginx-run","mountPath":"/var/run"}},
    {"op":"add","path":"/spec/template/spec/volumes/-","value":{"name":"nginx-cache","emptyDir":{}}},
    {"op":"add","path":"/spec/template/spec/volumes/-","value":{"name":"nginx-run","emptyDir":{}}}
  ]' >/dev/null
  oc rollout status "deployment/worker" -n "$ns" --timeout=120s >/dev/null
  oc patch deployment worker -n "$ns" --type=json \
    -p '[{"op":"add","path":"/spec/template/spec/containers/0/command","value":["sh","-c","echo fatal: bad release 1.1.0 -- aborting && exit 1"]}]' \
    >/dev/null
}

# memory-eater: kubernaut-demo-scenarios' `data-service` Deployment
# (scenarios/memory-leak — the replacement for the scenario deleted as
# memory-escalation on 2026-09-22), retargeted per-namespace, same shape as
# setup_crashloop().
#
# This used to be a hand-rolled manifest kept only in this script, which is
# how it accumulated a nodeAffinity anti-affining a single hostname
# (dev-worker-1.redhat-internal.com — a node on the now-retired shared
# `apps.dev` cluster with a known CRI-O bug, kubernaut-console live-suite
# incident 2026-08-02) that provided zero protective value on any other
# cluster (a `NotIn` a hostname that doesn't exist there is a silent no-op),
# and a throttled memory-fill rate tuned around that same incident. Neither
# was a real scenario requirement, just cluster-specific debris nobody had
# reason to revisit once that cluster was retired. Migrated to reuse
# kubernaut-demo-scenarios' own validated `memory-leak` manifest
# instead (no nodeAffinity, no cluster-specific tuning) —
# same principle as setup_crashloop(), and it eliminates this whole class of
# bug at the source rather than patching around it here.
#
# Inert fixture (demo-scenarios #473 coordination, revised after run
# 46724114348): managed + kubernaut.ai/environment=development. SP's policy
# accepts Development as valid, and no registered workflow lists development
# (labels are [production, staging] only), so candidates are deterministically
# zero at any severity. Do NOT omit the label: Unknown is rejected by SP's
# policy as unusable and the RR fails at SignalProcessing (dead, not inert).
setup_memory_eater() {
  local ns="$1" src_ns
  create_namespace "$ns" "development"
  src_ns=$(grep -m1 '^\s*namespace:' "$MEMORY_DEPLOYMENT_MANIFEST" | awk '{print $2}')
  # Rename the upstream `data-service` workload to the suite's long-standing
  # `memory-eater` target contract, exactly like the kind lane's
  # kind-setup-fixtures.sh — tests look up Deployment/memory-eater in the
  # fixture namespace (CodeRabbit: without the rename the OCP lane creates
  # data-service and the lookups fail). The namespace placeholder is read
  # dynamically from the manifest because demo-scenarios renamed it before.
  sed -e "s/${src_ns}/${ns}/g" -e 's/data-service/memory-eater/g' \
    "$MEMORY_DEPLOYMENT_MANIFEST" | oc apply -f - >/dev/null
}

# statefulset-pvc-failure: kubernaut-demo-scenarios' StatefulSet/PVC fixture,
# retargeted per namespace and faulted with its canonical broken StorageClass
# replacement. StatefulSet is a sensitive resource under the canonical policy,
# so approval is required regardless of confidence or environment.
setup_statefulset_pvc_failure() {
  local ns="$1" src_ns namespace_src storage_size
  create_namespace "$ns" "production"
  src_ns=$(grep -m1 '^\s*namespace:' "$STATEFULSET_MANIFEST" | awk '{print $2}')
  namespace_src=$(grep -m1 '^  name:' "$STATEFULSET_NAMESPACE_MANIFEST" | awk '{print $2}')
  sed "s/name: $namespace_src/name: $ns/" "$STATEFULSET_NAMESPACE_MANIFEST" | oc apply -f - >/dev/null
  sed "s/namespace: $src_ns/namespace: $ns/g" "$STATEFULSET_MANIFEST" | oc apply -f - >/dev/null
  # The source PrometheusRule is harmless when present; the shared rule above
  # is the portable rule that also covers the randomized console-e2e namespace.
  sed "s/namespace: $src_ns/namespace: $ns/g" "$STATEFULSET_PROMETHEUS_RULE_MANIFEST" | oc apply -f - >/dev/null
  oc rollout status statefulset/kv-store -n "$ns" --timeout=180s >/dev/null

  storage_size=$(oc get pvc data-kv-store-2 -n "$ns" -o jsonpath='{.spec.resources.requests.storage}')
  oc scale statefulset kv-store -n "$ns" --replicas=2 >/dev/null
  oc rollout status statefulset/kv-store -n "$ns" --timeout=60s >/dev/null
  oc delete pvc data-kv-store-2 -n "$ns" --wait=true --timeout=30s >/dev/null
  oc create -f - >/dev/null <<EOF
apiVersion: v1
kind: PersistentVolumeClaim
metadata:
  name: data-kv-store-2
  namespace: $ns
  labels:
    app: kv-store
spec:
  accessModes: ["ReadWriteOnce"]
  storageClassName: broken-storage-class
  resources:
    requests:
      storage: $storage_size
EOF
  oc scale statefulset kv-store -n "$ns" --replicas=3 >/dev/null
}

: > "$FIXTURES_ENV_FILE"
echo "# Generated by setup-fixtures.sh on $(date -u +%FT%TZ). Namespace names only — no credentials." >> "$FIXTURES_ENV_FILE"
echo "export LIVE_E2E_NS_SUFFIX=$SUFFIX" >> "$FIXTURES_ENV_FILE"

while IFS='|' read -r base type; do
  [[ -z "$base" || "$base" == \#* ]] && continue
  ns="${base}-${SUFFIX}"
  case "$type" in
    crashloop)
      echo "Provisioning $ns (crashloop)..."
      setup_crashloop "$ns"
      ;;
    memory-eater)
      echo "Provisioning $ns (memory-eater)..."
      setup_memory_eater "$ns"
      ;;
    statefulset-pvc-failure)
      echo "Provisioning $ns (statefulset-pvc-failure)..."
      setup_statefulset_pvc_failure "$ns"
      ;;
    none)
      echo "Skipping $ns (no fixture needed, text-only reference)"
      ;;
    *)
      echo "warning: unknown fixture type '$type' for $base, skipping" >&2
      continue
      ;;
  esac
  echo "# $base -> $ns" >> "$FIXTURES_ENV_FILE"
done < "$FIXTURES_LIST"

chmod 600 "$FIXTURES_ENV_FILE"

echo ""
echo "All fixtures provisioned under suffix '$SUFFIX'."
echo "Next steps:"
echo "  source $FIXTURES_ENV_FILE"
echo "  npx playwright test --config=playwright.live-v15.config.ts"
echo ""
echo "When done, tear down with:"
echo "  e2e/live/scripts/teardown-fixtures.sh"
