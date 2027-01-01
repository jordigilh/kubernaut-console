#!/usr/bin/env bash
# Raises kubelet maxPods on a Kind control-plane node POST-INSTALL.
#
# Why: kubelet's default maxPods=110 caps the lane's full fixture set
# (~43 fixtures x ~3 workload pods + the service stack ~= 165 pods). Past
# the ceiling, later fixtures' pods sit Pending forever and
# kind-setup-fixtures.sh dies at the first affected rollout wait
# ("timed out waiting for the condition" / "crashloop fixture did not
# reach CrashLoopBackOff" — run-exact receipts on the 339 lane,
# kubernaut-console issue 339 first-run triage).
#
# Settled console-side (owner ruling on kubernaut#2987): the generic
# upstream install must not carry this lane's capacity requirement. The
# kubelet's static config lives inside the Kind node container; patching
# it and restarting kubelet is a bounded, verifiable post-install step —
# the allocatable.pods readback at the end fails loudly if the node shape
# ever changes. Static control-plane pods keep running under containerd
# across the kubelet restart; the lane's next steps gate on rollouts.
set -euo pipefail

KUBECONFIG_PATH=""
CLUSTER=""
MAX_PODS=500

usage() {
  echo "usage: $0 --kubeconfig PATH --cluster-name NAME [--max-pods N]" >&2
  exit 2
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --kubeconfig) KUBECONFIG_PATH="${2:-}"; shift 2 ;;
    --cluster-name) CLUSTER="${2:-}"; shift 2 ;;
    --max-pods) MAX_PODS="${2:-}"; shift 2 ;;
    *) usage ;;
  esac
done
[[ -n "$KUBECONFIG_PATH" && -s "$KUBECONFIG_PATH" ]] || usage
[[ -n "$CLUSTER" ]] || usage
[[ "$MAX_PODS" =~ ^[0-9]+$ ]] || usage

NODE="${CLUSTER}-control-plane"

if command -v docker >/dev/null 2>&1 && docker ps --format '{{.Names}}' 2>/dev/null | grep -qx "$NODE"; then
  RT=docker
elif command -v podman >/dev/null 2>&1 && podman ps --format '{{.Names}}' 2>/dev/null | grep -qx "$NODE"; then
  RT=podman
else
  echo "error: node container ${NODE} not found via docker or podman" >&2
  exit 1
fi

# Idempotent: replace an existing maxPods line, or append one.
"$RT" exec "$NODE" sh -c "grep -q '^maxPods:' /var/lib/kubelet/config.yaml \
  && sed -i 's/^maxPods:.*/maxPods: ${MAX_PODS}/' /var/lib/kubelet/config.yaml \
  || echo 'maxPods: ${MAX_PODS}' >> /var/lib/kubelet/config.yaml"
"$RT" exec "$NODE" systemctl restart kubelet

# Verify from the API: the node's allocatable.pods must report the new
# ceiling before the caller proceeds to provision fixtures.
last=""
for _ in $(seq 1 30); do
  last="$(kubectl --kubeconfig "$KUBECONFIG_PATH" get node "$NODE" -o jsonpath='{.status.allocatable.pods}' 2>/dev/null || true)"
  if [[ "$last" == "$MAX_PODS" ]]; then
    echo "maxPods raised to ${last} on ${NODE} (${RT})"
    exit 0
  fi
  sleep 2
done
echo "error: node ${NODE} allocatable.pods never reached ${MAX_PODS} (last: ${last})" >&2
exit 1
