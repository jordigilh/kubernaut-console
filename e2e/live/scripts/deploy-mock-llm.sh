#!/usr/bin/env bash
# Deploy the mock-llm CI provider into a Kind cluster (llm_mode=mock).
#
# Mirrors upstream's DD-TESTING-011 pattern: the stack is already configured
# OpenAI-compatible against http://mock-llm.<ns>.svc.cluster.local:8080 (the
# provision step passes that endpoint to setup-demo-infra); this script makes
# the service actually exist. It runs AFTER catalog seeding so the scenario
# overrides can carry the registered workflows' real IDs, and BEFORE the
# Playwright suite — KubernautAgent only calls the LLM at investigation time.
#
# The image ships with the full default scenario registry
# (scenarios.DefaultRegistryFull); the ConfigMap only overrides the workflow
# IDs of the default scenarios whose counterpart demo workflows are
# registered, so text-mode submissions reference the trusted catalog
# (upstream verifies submitted workflow IDs against catalog status).
set -uo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=kind-command-helpers.sh
# shellcheck disable=SC1091
source "$SCRIPT_DIR/kind-command-helpers.sh"

KUBECONFIG_PATH=""
CLUSTER_NAME=""
IMAGE=""
IMAGE_ARCHIVE=""
NAMESPACE="kubernaut-system"

while [[ $# -gt 0 ]]; do
  case "$1" in
    --kubeconfig) KUBECONFIG_PATH="${2:-}"; shift 2 ;;
    --cluster-name) CLUSTER_NAME="${2:-}"; shift 2 ;;
    --image) IMAGE="${2:-}"; shift 2 ;;
    --image-archive) IMAGE_ARCHIVE="${2:-}"; shift 2 ;;
    --namespace) NAMESPACE="${2:-}"; shift 2 ;;
    *) echo "error: unknown argument $1" >&2; exit 2 ;;
  esac
done

[[ -n "$KUBECONFIG_PATH" ]] || { echo "error: --kubeconfig is required" >&2; exit 2; }
[[ -n "$CLUSTER_NAME" ]] || { echo "error: --cluster-name is required" >&2; exit 2; }
[[ -n "$IMAGE" ]] || { echo "error: --image is required" >&2; exit 2; }
[[ -n "$IMAGE_ARCHIVE" && -f "$IMAGE_ARCHIVE" ]] || { echo "error: --image-archive must name an existing mock-llm tar" >&2; exit 2; }

# Default mock-llm scenarios -> demo-scenarios catalog workflow names. Only
# the workflow_id is overridable via the YAML config (config.ScenarioOverride);
# the discovery-based tool protocol returns real catalog workflows regardless.
declare -A SCENARIO_WORKFLOW_MAP=(
  [oomkilled]="increase-memory-limits-v1"
  [crashloop]="crashloop-rollback-v1"
)

echo "==> Loading ${IMAGE} into Kind cluster ${CLUSTER_NAME}"
run_bounded "$KIND_RUNTIME_PROCESS_TIMEOUT_SECONDS" \
  kind load image-archive --name "$CLUSTER_NAME" "$IMAGE_ARCHIVE"

echo "==> Building scenario overrides from the registered catalog"
overrides_yaml="scenarios:"
for scenario in "${!SCENARIO_WORKFLOW_MAP[@]}"; do
  workflow_name="${SCENARIO_WORKFLOW_MAP[$scenario]}"
  workflow_id="$(kubectl_with_timeout --kubeconfig "$KUBECONFIG_PATH" \
    get remediationworkflow "$workflow_name" -n "$NAMESPACE" \
    -o jsonpath='{.status.workflowId}' 2>/dev/null || true)"
  if [[ -n "$workflow_id" ]]; then
    overrides_yaml+=$'\n'"  ${scenario}:"$'\n'"    workflow_id: ${workflow_id}"
  else
    echo "warning: workflow ${workflow_name} has no registered ID; leaving scenario ${scenario} at its default" >&2
  fi
done

echo "==> Applying mock-llm ConfigMap, Deployment, and Service"
manifest="$(mktemp)"
trap 'rm -f "$manifest"' EXIT
cat >"$manifest" <<EOF
apiVersion: v1
kind: ConfigMap
metadata:
  name: mock-llm-scenarios
  namespace: ${NAMESPACE}
  labels:
    app: mock-llm
data:
  scenarios.yaml: |
$(printf '%s\n' "$overrides_yaml" | sed 's/^/    /')
---
apiVersion: apps/v1
kind: Deployment
metadata:
  name: mock-llm
  namespace: ${NAMESPACE}
  labels:
    app: mock-llm
spec:
  replicas: 1
  selector:
    matchLabels:
      app: mock-llm
  template:
    metadata:
      labels:
        app: mock-llm
    spec:
      containers:
        - name: mock-llm
          image: ${IMAGE}
          imagePullPolicy: IfNotPresent
          ports:
            - containerPort: 8080
              name: http
          env:
            - name: MOCK_LLM_MODE
              value: full
            - name: MOCK_LLM_CONFIG_PATH
              value: /etc/mock-llm/scenarios.yaml
          volumeMounts:
            - name: scenarios
              mountPath: /etc/mock-llm
              readOnly: true
          readinessProbe:
            httpGet:
              path: /health
              port: http
            initialDelaySeconds: 2
            periodSeconds: 2
          livenessProbe:
            httpGet:
              path: /health
              port: http
            initialDelaySeconds: 10
            periodSeconds: 10
      volumes:
        - name: scenarios
          configMap:
            name: mock-llm-scenarios
---
apiVersion: v1
kind: Service
metadata:
  name: mock-llm
  namespace: ${NAMESPACE}
  labels:
    app: mock-llm
spec:
  selector:
    app: mock-llm
  ports:
    - name: http
      port: 8080
      targetPort: http
EOF
kubectl_with_timeout --kubeconfig "$KUBECONFIG_PATH" apply -f "$manifest" >/dev/null

echo "==> Waiting for mock-llm readiness"
if ! run_bounded "$KIND_KUBECTL_WAIT_PROCESS_TIMEOUT_SECONDS" \
  kubectl --request-timeout="${KIND_KUBECTL_REQUEST_TIMEOUT}" --kubeconfig "$KUBECONFIG_PATH" \
  wait --namespace "$NAMESPACE" deployment/mock-llm --for=condition=Available --timeout=180s; then
  echo "error: mock-llm did not become Available within 180s; the Playwright suite cannot run against it" >&2
  exit 1
fi
echo "mock-llm is ready at http://mock-llm.${NAMESPACE}.svc.cluster.local:8080"
