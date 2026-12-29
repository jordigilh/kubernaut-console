# Deployment Guide

This document covers all deployment options for Kubernaut Console.

## Deployment Options

| Method | Use Case | Prerequisites |
|--------|----------|---------------|
| **kubernaut-operator** | Production / OpenShift | `Kubernaut` CR, OIDC provider |
| **kubernaut's Helm chart** | Production / vanilla Kubernetes | Kubernetes cluster, OIDC provider |
| **Kind manifests** | Testing / local demos | Kind cluster, Kubernaut deployed |
| **Vite dev server** | Frontend development | Node.js 22+, AF port-forwarded |

---

## Production Deployment

This repository does not own or ship either production deployment. For the
upstream `kubernaut` `v1.6.0-rc24` platform release, use one of these paths:

1. **`kubernaut-operator`** for OpenShift: set `spec.console.enabled: true`
   (plus `spec.console.auth.*` for OIDC) on the cluster's `Kubernaut` CR. See
   the [operator documentation](https://github.com/jordigilh/kubernaut-operator)
   for the full field reference.
2. **`kubernaut`'s Helm chart** for vanilla Kubernetes: set
   `console.enabled: true` when installing the
   [`v1.6.0-rc24` chart](https://github.com/jordigilh/kubernaut/tree/v1.6.0-rc24/charts/kubernaut).

The manifests in this repository provide an easy deployment path for testing
and local demos; they are not production deployment templates.

The sections below (Nginx Configuration, Container Image, Health Checks)
describe what's baked into this repo's own image and apply regardless of
which supported upstream deployment path deployed it.

### Production OAuth2 Proxy ownership

This repository does **not** provide a production OAuth2 Proxy manifest or
overlay. Do not promote `deploy/kind/oauth2-proxy.yaml`: it is a local HTTP
demo and intentionally uses `--cookie-secure=false` plus oauth2-proxy's
default encrypted-cookie session store.

The production deployment owners must provide and validate the session-store
configuration. The current
[`kubernaut-operator` implementation](https://github.com/jordigilh/kubernaut-operator/blob/main/internal/resources/console.go)
and the upstream
[`v1.6.0-rc24` Helm template](https://github.com/jordigilh/kubernaut/blob/v1.6.0-rc24/charts/kubernaut/templates/console/console.yaml)
set `--cookie-secure=true`, but neither configures
`--session-store-type=redis` (or an equivalent Redis/Valkey connection) yet.
This repository does not own either deployment's topology, Redis/Valkey
lifecycle, or credentials, so it must not invent a production overlay that
could contradict the upstream owner. Track the production reference and
revocation evidence
in [kubernaut-console#91](https://github.com/jordigilh/kubernaut-console/issues/91);
the earlier [#36](https://github.com/jordigilh/kubernaut-console/issues/36)
consideration is closed and superseded by #91.

---

## Kind Demo Deployment

For local demos using Kind (Kubernetes in Docker).

### Prerequisites

1. A running Kind cluster with Kubernaut deployed via [kubernaut-demo-scenarios](https://github.com/jordigilh/kubernaut-demo-scenarios)
2. Dex and API Frontend running in the cluster
3. Node.js 22+ for building the SPA

### Deploy

```bash
# 1. Build the Console SPA
pnpm install --frozen-lockfile && pnpm build

# 2. Apply Kind manifests
kubectl apply -f deploy/kind/oauth2-proxy.yaml

# 3. Wait for the rollout the apply may have triggered: the pod template
#    carries a content-derived config-revision annotation, so a config
#    change rolls the deployment. The html volume is an emptyDir — the SPA
#    copy below MUST target the READY pod, never a terminating one.
kubectl -n kubernaut-system rollout status deployment/kubernaut-console

# 4. Copy static files into the running nginx container. The Kind nginx
#    SERVES from /usr/share/nginx/html, but that mount is read-only; the
#    same console-html emptyDir is also mounted WRITABLE at
#    /console-html-inbox for population (a copy into the inbox is served
#    immediately). The dist/. trailing form copies the directory CONTENTS
#    (kubectl cp nests the source basename otherwise), and pnpm build
#    emits packages/standalone/dist — demo-setup.sh and the Makefile use
#    this same command.
CONSOLE_POD=$(kubectl get pod -n kubernaut-system -l app.kubernetes.io/name=kubernaut-console --field-selector=status.phase=Running --sort-by=.status.startTime -o jsonpath='{.items[*].metadata.name}' | awk '{print $NF}')
# (Newest Running pod: the sort is ascending by start time, so the LAST name
# is the replacement — never the outgoing pod.)
kubectl cp packages/standalone/dist/. kubernaut-system/$CONSOLE_POD:/console-html-inbox/ -c nginx

#    NOTE: any later config-revision bump, drain or image change replaces
#    the pod and EMPTIES the console-html emptyDir — re-run this step (the
#    rollout wait above, then the copy) after every such change.

# 5. Access the console
open http://localhost:30418
# Login: e2e-user@kubernaut.ai / password
```

### Kind Manifest Structure

| File | Purpose |
|------|---------|
| `deploy/kind/oauth2-proxy.yaml` | Full deployment: Secret, ConfigMap (nginx), Deployment, NodePort Service |
| `deploy/kind/console-deployment.yaml` | Comments for `kubectl cp` workflow |
| `deploy/kind/dex-client.yaml` | Dex redirect URI configuration |

### Dex Configuration

Ensure Dex has the console's redirect URI registered — the client the
Kind proxy Secret carries is `kubernaut-apifrontend` and the redirect is
the proxy's `--redirect-url` (see `deploy/kind/dex-client.yaml` and the
[Local/Kind deployment with an IdP](#localkind-deployment-with-an-idp)
section below for the full guide):

```yaml
staticClients:
  - id: kubernaut-apifrontend
    name: Kubernaut API Frontend
    secret: e2e-client-secret
    redirectURIs:
      - http://localhost:4180/oauth2/callback
```

---

## Local/Kind deployment with an IdP

The console has **no supported auth path in a Kind/local cluster without an
OIDC identity provider** — and this fail-closed behavior is by design
([ADR-009](adr/009-live-e2e-real-cluster-strategy.md): the API Frontend has
no dev/test auth bypass). Every browser-to-AF path terminates in a real
user JWT: `deploy/kind/oauth2-proxy.yaml` runs oauth2-proxy with
`--provider=oidc --oidc-issuer-url=http://dex.kubernaut-system.svc:5556/dex`,
so without Dex the OIDC discovery fails, the proxy cannot authenticate
anyone (readiness `/oauth2/ping` fails), and
`--skip-jwt-bearer-tokens=true` validates against the same issuer's JWKS —
equally dead without Dex. No IdP → no user identities → no console.

The Kubernetes API server **cannot substitute**: it verifies identities but
does not issue them to browser users (no `/authorize`, no `/token` a user
can complete; ServiceAccount tokens are workload identity without user
claims, and per-user audit attribution — FedRAMP AU-2/AU-3 — keys off user
claims). Standing up an IdP is therefore the prerequisite, not an option.

The sections below take a bare Kind cluster from zero to a working console
login. Everything here is **dev-only**: synthetic secrets,
`--cookie-secure=false`, static password connectors — not a production
template.

### 1. Deploy Dex into the cluster

Apply a minimal Dex deployment (Service on port 5556 in
`kubernaut-system`) with a static password connector carrying the synthetic
dev users. The upstream reference fixture is
[`deploy/apifrontend/overlays/e2e/dex.yaml`](https://github.com/jordigilh/kubernaut/blob/main/deploy/apifrontend/overlays/e2e/dex.yaml)
(the `kubernaut` repo); the demo lane in
[kubernaut-demo-scenarios](https://github.com/jordigilh/kubernaut-demo-scenarios)
applies the same shape. Its essential ConfigMap:

```yaml
issuer: http://dex.kubernaut-system.svc:5556/dex
staticClients:
  - id: kubernaut-apifrontend        # the client the Kind proxy Secret uses
    name: Kubernaut API Frontend
    secret: e2e-client-secret
    redirectURIs:
      - http://localhost:4180/oauth2/callback
enablePasswordDB: true
staticPasswords:
  - email: "e2e-user@kubernaut.ai"
    hash: "$2a$10$..."                # bcrypt of "password"
    username: "e2e-user"
    userID: "e2e-user-id"
```

Register the console redirect exactly as
[`deploy/kind/dex-client.yaml`](../deploy/kind/dex-client.yaml) documents:
add `http://localhost:4180/oauth2/callback` to the
`kubernaut-apifrontend` client's `redirectURIs` (the client id the proxy
Secret carries; the oauth2-proxy `--redirect-url` flag names the same URI),
then `kubectl rollout restart deployment/dex -n kubernaut-system`.

### Alternative: Keycloak

Deploy Keycloak instead of Dex (the live-e2e fleet uses this lane; see
`e2e/live/scripts/preflight-fleet.sh`): a realm with the console client
(`kubernaut-apifrontend`, confidential, redirect
`http://localhost:4180/oauth2/callback`), a synthetic user, and **the
`offline_access` scope available to the client**. The offline_access
lesson is load-bearing (kubernaut#2945, kubernaut-operator#727): without a
refresh token the oauth2-proxy session's `ExpiresOn` follows the IdP
token, and long sessions hard-expire mid-run. The Kind proxy therefore
requests `--scope=openid email profile groups offline_access` with
`--cookie-refresh=30m` — mirror that in the Keycloak client's optional
scopes.

Swapping Dex for Keycloak also means re-pointing every issuer reference
at the realm, or the proxy still discovers the absent Dex service and
its readiness `/oauth2/ping` never passes:

- `deploy/kind/oauth2-proxy.yaml`: `--oidc-issuer-url` becomes the realm
  URL (e.g. `http://keycloak.kubernaut-system.svc:8080/realms/<realm>`),
  and the `oauth2-proxy-secret`'s `client-secret` becomes the Keycloak
  client's credential (the client id stays `kubernaut-apifrontend`).
- The Kubernaut CR's `spec.console.auth.issuerUrl` and
  `spec.apiFrontend.jwtProviders[].issuerUrl`/`jwksURL` (step 3 below)
  use the same realm URL and the Keycloak JWKS path
  (`.../realms/<realm>/protocol/openid-connect/certs`).

### 2. (Optional) Connect kube-apiserver to the IdP

**Not a console prerequisite.** The console chain (oauth2-proxy → API
Frontend) never passes through the kube-apiserver; AF validates JWTs via
its own `jwtProviders[].jwksURL`. The apiserver's `--oidc-*` flags matter
only if you also want `kubectl` to accept Dex/Keycloak logins.

**Inapplicable to this HTTP-only dev setup:** kube-apiserver's
`--oidc-issuer-url` requires an **HTTPS** issuer whose CA the apiserver
trusts (`--oidc-ca-file`). Pointing it at the plain-HTTP Dex or Keycloak
above makes the apiserver fail at startup, so the recreated Kind cluster
cannot come up. Use this step only with a TLS-fronted IdP (e.g. behind a
reverse proxy with a trusted CA), as `extraArgs` in the cluster config:

```yaml
kind: Cluster
apiVersion: kind.x-k8s.io/v1alpha4
kubeadmConfigPatches:
  - |
    apiVersion: kubeadm.k8s.io/v1beta3
    kind: ClusterConfiguration
    apiServer:
      extraArgs:
        oidc-issuer-url: "https://<tls-fronted-idp>/realms/<realm>"
        oidc-client-id: "kubernaut-apifrontend"
        oidc-username-claim: "email"
        oidc-ca-file: "/etc/kubernetes/pki/idp-ca.crt"
```

(Recreate the cluster to apply — Kind cannot patch apiserver flags on a
running cluster.)

### 3. Deploy the Kubernaut CR pointing at the IdP

On the operator path, set the console and AF auth blocks (see the
[operator documentation](https://github.com/jordigilh/kubernaut-operator)
for the full field reference):

```yaml
spec:
  console:
    enabled: true
    auth:
      issuerUrl: http://dex.kubernaut-system.svc:5556/dex
      clientId: kubernaut-apifrontend
      clientSecret: e2e-client-secret
  apiFrontend:
    jwtProviders:
      - issuerUrl: http://dex.kubernaut-system.svc:5556/dex
        jwksURL: http://dex.kubernaut-system.svc:5556/dex/keys
```

**Known silent-failure mode:** an empty `jwksURL` makes AF fall back to
fetching JWKS from the bare issuer URL — which is not a JWKS document — and
every token then fails signature verification silently at INFO level
(diagnosed in `e2e/live/scripts/preflight-fleet.sh`; bump
`spec.apiFrontend.logging.level` to `DEBUG` to see "malformed token:
signature verification failed"). Always set the explicit JWKS path (Dex:
`.../dex/keys`; Keycloak: `.../realms/<realm>/protocol/openid-connect/certs`).

### 4. Verify

Host access first: Dex listens on the in-cluster Service
(`dex.kubernaut-system.svc:5556`), so both the token request below and the
browser's round-trip through Dex need a port-forward, and the callback
lands on the proxy's `--redirect-url` port (4180), which the NodePort does
not cover:

```bash
kubectl -n kubernaut-system port-forward svc/dex 5556:5556 &
kubectl -n kubernaut-system port-forward svc/kubernaut-console 4180:4180 &
```

(The issuer URL bakes `dex.kubernaut-system.svc` into the browser flow;
add a `127.0.0.1 dex.kubernaut-system.svc` /etc/hosts entry, or use the
[kubernaut-demo-scenarios](https://github.com/jordigilh/kubernaut-demo-scenarios)
setup, which wires host access for the demo lane.)

```bash
# An id_token from Dex (ROPC against /token): Dex's access_token is
# OPAQUE — request the openid scope and use the returned id_token, the
# JWT the proxy's --skip-jwt-bearer-tokens check validates:
TOKEN=$(curl -s -X POST http://localhost:5556/dex/token \
  -d grant_type=password \
  -d client_id=kubernaut-apifrontend \
  -d client_secret=e2e-client-secret \
  -d username=e2e-user@kubernaut.ai \
  -d password=password \
  -d scope="openid email profile groups" | jq -r .id_token)

# Through the forwarded proxy port, the console's access check
# (GET /a2a/access, as packages/ui-core/src/lib/access-check.ts sends):
curl -H "Authorization: Bearer $TOKEN" \
  http://localhost:4180/a2a/access

# Browser login at the console — via the same forwarded port (the
# NodePort 30418 is host-reachable only with Kind extraPortMappings,
# which the demo-scenarios cluster config adds):
open http://localhost:4180
# Login: e2e-user@kubernaut.ai / password
```

If the browser login loops or 502s, check the Dex client's redirect URIs
first (the troubleshooting table's "OIDC redirect loop" row), then the AF
`jwksURL` (step 3).

## Nginx Configuration

### Security Headers

The nginx configuration copies — `deploy/nginx.conf` (standalone) and the
`deploy/nginx-http.conf` + `deploy/nginx-server.conf` pair mirrored into the
operator-rendered ConfigMap for cluster installs — include:

```nginx
add_header Content-Security-Policy "default-src 'self'; script-src 'self'; ..." always;
add_header X-Content-Type-Options "nosniff" always;
add_header X-Frame-Options "DENY" always;
add_header Referrer-Policy "strict-origin-when-cross-origin" always;
add_header Permissions-Policy "camera=(), microphone=(), geolocation=()" always;
add_header Strict-Transport-Security "max-age=31536000; includeSubDomains" always;
```

nginx cancels inherited `add_header` directives in any block that declares
its own `add_header`, so every location that adds a header (the asset cache
location, the SPA fallback, `/healthz`) re-declares the full set — otherwise
asset responses ship without CSP and nosniff (#362). The container build
asserts this at image build time: the Containerfile's probe wires the
operator-mirror config, curls the SPA shell, a hashed asset and `/healthz`,
and fails the build if any response lacks the full six-header set or carries
more than one Cache-Control. `scripts/validate-nginx-configs.sh` (CI
`nginx-config` job) extends the same assertions to the standalone and kind
copies and enforces byte parity of the header lines across all three.

### Rate Limiting

| Zone | Rate | Burst | Endpoint |
|------|------|-------|----------|
| `api` | 30 req/s | 50 | `/a2a/` (SSE streaming) |
| `mcp` | 10 req/s | 20 | `/mcp` (tool calls) |

### Proxy Routes

| Location | Target | Timeout | Notes |
|----------|--------|---------|-------|
| `/a2a/` | API Frontend | 3600s | SSE streaming, buffering disabled |
| `/mcp` | API Frontend | 30s | JSON-RPC tool calls |
| `/.well-known/` | API Frontend | default | Agent card discovery |
| `/healthz` | local 200 | — | Liveness/readiness probe |
| `/` | static files | — | SPA fallback to index.html |

### SSE Streaming Configuration

For long-lived SSE connections, the following timeouts are critical:

```nginx
proxy_buffering off;
proxy_cache off;
proxy_read_timeout 3600s;
proxy_send_timeout 3600s;
send_timeout 3600s;
keepalive_timeout 3600s;
```

---

## Container Image

### Build

```bash
docker build -f packages/standalone/Containerfile -t kubernaut-console:latest .
```

The multi-stage Containerfile uses:
The multi-stage Containerfile uses:
- **Build stage**: `registry.access.redhat.com/ubi9/nodejs-22-minimal:1795236167` (pnpm install + pnpm build)
- **Runtime stage**: `registry.access.redhat.com/ubi10/nginx-126:1795479895` (serves static files; moved from ubi9 to ubi10 on 2026-12-01 — the ubi10 image ships `sqlite-libs 3.46.1-6.el10_2` and scans clean, while no published ubi9 tag carried the sqlite-libs errata fix)

Both UBI images are pinned by manifest digest in `packages/standalone/Containerfile`;
the timestamped tags above document the corresponding Red Hat releases. Bump
the tag and digest together when refreshing the base images. The runtime
stage additionally upgrades installed packages to the newest versions in the
image's public UBI repositories at build time, so rebuilds consume advisory
fixes between vendor image refreshes (see the Containerfile's runtime-stage
comments).

The runtime stage also applies build-time `dnf upgrade --refresh` to the
curl/glibc/util-linux package families. On the UBI 10 runtime the image ships
full `curl` (not `curl-minimal`) and has no `glibc-locale-source` subpackage,
so the el9 package list was adapted accordingly.
Only this build-time patch uses root; the final image still runs as `USER 1001`.
Revalidate both architecture repositories and the image scan when changing these
RPM pins; do not remove the patches just because the base-image HIGH/CRITICAL
scan passes.

#### Safely bumping base-image digests

When updating a Red Hat base image, use `docker buildx imagetools inspect` (or an
equivalent registry manifest tool) to verify that the intended human-readable
tag is the UBI Node.js or UBI Nginx image and that its manifest list includes
both `linux/amd64` and `linux/arm64`. Update the tag and its `@sha256:` digest
together in `packages/standalone/Containerfile`, using the manifest-list digest
rather than an architecture-specific child digest. Then build the image and
smoke-test `GET /` for a successful static response; retain `USER 1001` in the
runtime stage.

### Registry

Production images are published to:
```
quay.io/kubernaut-ai/demo-console:<tag>
```

Tags follow semver: `v0.5.12` → image tag `0.5.12`.

### Security

- Runs as non-root user (UBI9 default)
- No shell or package manager in runtime image
- `seccompProfile: RuntimeDefault` in pod security context

---

## Environment Variables

### Build-time (Vite)

| Variable | Default | Description |
|----------|---------|-------------|
| `VITE_API_UPSTREAM` | `http://localhost:8443` | Dev proxy target for AF |
| `VITE_MOCK_A2A` | `false` | Enable mock A2A responses |

### Runtime

No runtime environment variables are needed — all routing is handled by the nginx configuration baked into the container image. The OAuth2 Proxy is configured via its command-line flags by the `kubernaut-operator` in production, the upstream [`kubernaut` v1.6.0-rc24 Helm chart](https://github.com/jordigilh/kubernaut/tree/v1.6.0-rc24/charts/kubernaut), or the repository's Kind testing manifest.

---

## Health Checks

| Probe | Endpoint | Expected |
|-------|----------|----------|
| Liveness | `GET /healthz` | 200 "ok" |
| Readiness | `GET /healthz` | 200 "ok" |

Configure in your deployment:

```yaml
livenessProbe:
  httpGet:
    path: /healthz
    port: 8080
  initialDelaySeconds: 5
  periodSeconds: 10
readinessProbe:
  httpGet:
    path: /healthz
    port: 8080
  initialDelaySeconds: 3
  periodSeconds: 5
```

---

## Troubleshooting

### Common Issues

| Symptom | Cause | Fix |
|---------|-------|-----|
| 502 on `/a2a/` | AF not reachable | Check AF service DNS and port |
| 405 on `/mcp` | Missing nginx location | Ensure `/mcp` proxy block exists |
| OIDC redirect loop | Incorrect redirect URI | Verify Dex/Keycloak client config |
| Stale UI after deploy | Image pull policy `IfNotPresent` | Use `Always` or pin by digest |
| SSE disconnects | Proxy timeout too low | Ensure 3600s timeouts on SSE route |
| Rate limited (503) | Burst exceeded | Increase `burst` in nginx config |
