#!/usr/bin/env bash
# #362: cluster-free validation of every nginx config copy in deploy/.
#
# The console's nginx server config exists in three copies that must stay
# behaviorally identical:
#   - deploy/nginx-http.conf + deploy/nginx-server.conf — the mirror pair
#     kubernaut-operator renders into the console ConfigMap and subPath-
#     mounts into the image (kubernaut-operator#638); the Containerfile's
#     build-time probe validates this pair against the real built dist.
#   - deploy/nginx.conf — the standalone full-server drop-in copy.
#   - deploy/kind/oauth2-proxy.yaml (console-nginx-config ConfigMap) — the
#     kind/live-e2e local deploy copy.
#
# This script starts each copy in the pinned ubi10/nginx-126 runtime image
# with a dummy docroot and asserts, per copy, the OWASP ASVS V3.4/V14.4
# control objectives that #362 restored: the SPA shell, a hashed-style
# asset and /healthz all carry Content-Security-Policy and
# X-Content-Type-Options: nosniff, the asset carries exactly one
# Cache-Control header ("public, max-age=31536000, immutable"), and the
# shell carries "no-cache". It also fails on invalid directive context
# (nginx refuses to start, e.g. limit_req_zone inside server{}) and on
# any drift of the security-header lines between the copies.
#
# Usage: scripts/validate-nginx-configs.sh
#   CONTAINER_ENGINE  docker (default) or podman
set -euo pipefail

root="$(cd "$(dirname "$0")/.." && pwd)"
engine="${CONTAINER_ENGINE:-docker}"

# #381: routing/auth contract for the console API locations (pure-python,
# no container needed): both execution-history locations must exist in each
# server-level copy with the AF upstream, the oauth2-proxy bearer identity
# and the dedicated history rate-limit zone. Security-header parity below cannot
# see a deleted block or a dropped Authorization line — this can.
python3 "$root/scripts/check-console-api-locations.py"

# Keep in sync with the runtime stage base image in
# packages/standalone/Containerfile.
image="registry.access.redhat.com/ubi10/nginx-126:1796943336@sha256:0a6486c5dcfcb2824e964c4e5115de5882b7ce90d850e1d43816af2d6f138627"

# Work dir under the repo root (not mktemp -d): podman on macOS only
# forwards mounts from the home subtree, so /tmp and /var/folders are not
# visible to the VM. Removed on exit either way.
work="$(mktemp -d "${root}/.nginx-validate.XXXXXX")"
container=""

cleanup() {
    local rc=0
    if [ -n "$container" ]; then
        "$engine" rm --force "$container" >/dev/null 2>&1 \
            || { echo "::error::could not remove container ${container}; stop it manually" >&2; rc=1; }
    fi
    rm -rf "$work"
    return "$rc"
}
trap 'cleanup || exit 1' EXIT

# stop_container removes only the running pass container (the work dir must
# survive between passes; the EXIT trap owns its removal). A container
# confirmed absent counts as removed; any other removal failure keeps the
# ID for the EXIT trap to retry and aborts the run — otherwise the next
# pass would overwrite the ID and leak the still-running container.
stop_container() {
    [ -n "$container" ] || return 0
    if "$engine" rm --force "$container" >/dev/null 2>&1; then
        container=""
        return 0
    fi
    # Absent only when the listing succeeds and matches no ID: an engine
    # error (unreachable daemon) must keep the ID for the EXIT trap.
    local listed
    if listed="$("$engine" ps -aq --no-trunc --filter "id=${container}" 2>/dev/null)" \
        && [ -z "$listed" ]; then
        container=""
        return 0
    fi
    echo "::error::failed to remove container ${container}" >&2
    fail=1
    return 1
}

fail=0

# Minimal replacement main config: same include points as the base image
# (/opt/app-root/etc/nginx.d at http level) but without the base image's
# inline default server block, so a config under test is the only server.
cat >"$work/nginx-main.conf" <<'EOF'
worker_processes auto;
error_log /dev/stderr notice;
pid /run/nginx.pid;
include /usr/share/nginx/modules/*.conf;
events { worker_connections 1024; }
http {
    include /etc/nginx/mime.types;
    default_type application/octet-stream;
    access_log off;
    include /opt/app-root/etc/nginx.d/*.conf;
}
EOF

# Dummy docroot with the three probe targets.
mkdir -p "$work/docroot/assets"
printf '<!doctype html><html><body><div id="root"></div></body></html>' >"$work/docroot/index.html"
printf 'body { margin: 0 }' >"$work/docroot/assets/probe.css"
printf 'window.__KUBERNAUT_CONFIG__ = {};' >"$work/docroot/runtime-config.js"

# assert_headers <label> <base_url> <path> <expected_cache_control|->
# Asserts the full six-header security set (OWASP ASVS V3.4/V14.4), not
# just CSP/nosniff, so a copy dropping any single header from any of the
# three add_header-owning locations fails here.
assert_headers() {
    local label="$1" base="$2" path="$3" want_cc="$4"
    local headers cc_count cc_value rc=0
    # --noproxy: an ambient http_proxy must never intercept the loopback probe.
    if ! headers="$(curl -fsS --noproxy 127.0.0.1 --retry 10 --retry-connrefused --retry-all-errors --retry-delay 1 \
        --retry-max-time 30 -o /dev/null -D - "${base}${path}")"; then
        echo "::error::${label}: GET ${path} failed" >&2
        fail=1
        return 1
    fi
    local header
    for header in \
        '^content-security-policy:' \
        '^x-content-type-options: nosniff' \
        '^x-frame-options: DENY' \
        '^referrer-policy: strict-origin-when-cross-origin' \
        '^permissions-policy: camera=\(\), microphone=\(\), geolocation=\(\)' \
        '^strict-transport-security: max-age=31536000; includeSubDomains'; do
        printf '%s\n' "$headers" | grep -qiE "$header" \
            || { echo "::error::${label}: ${path} missing ${header}" >&2; fail=1; rc=1; }
    done
    cc_count="$(printf '%s\n' "$headers" | grep -ci '^cache-control:')"
    cc_value="$(printf '%s\n' "$headers" | grep -i '^cache-control:' | head -n1 | cut -d' ' -f2- | tr -d '\r')"
    if [ "$want_cc" = "-" ]; then
        [ "$cc_count" -eq 0 ] \
            || { echo "::error::${label}: ${path} must not carry Cache-Control (found: ${cc_value})" >&2; fail=1; rc=1; }
    else
        [ "$cc_count" -eq 1 ] && [ "$cc_value" = "$want_cc" ] \
            || { echo "::error::${label}: ${path} Cache-Control must be exactly '${want_cc}' (count=${cc_count}, value='${cc_value}')" >&2; fail=1; rc=1; }
    fi
    return "$rc"
}

# run_pass <label> <upstream_host> <docroot_mount>
# The config under test is expected pre-staged under "$work/<label>/nginx.d".
# No --rm: a container whose nginx dies on a config error must survive until
# the log dump below, and cleanup/stop_container own removal either way. The
# mounts carry Z so SELinux-enforcing hosts relabel the generated scratch
# files (podman); on non-SELinux hosts (CI docker, macOS podman) the flag is
# inert. The published port is engine-assigned (fixed ports collide with
# other tooling, e.g. the live-lane diagnostics port-forward).
run_pass() {
    local label="$1" upstream="$2" docroot="$3"
    shift 3
    local dir="$work/$label"
    mkdir -p "$dir/nginx.d"
    container="$("$engine" run --detach \
        --add-host "${upstream}:127.0.0.1" \
        --publish 127.0.0.1::8080 \
        -v "$work/nginx-main.conf:/etc/nginx/nginx.conf:ro,Z" \
        -v "$dir/nginx.d:/opt/app-root/etc/nginx.d:ro,Z" \
        -v "$work/docroot:${docroot}:ro,Z" \
        "$image" nginx -g "daemon off;")"
    # A container whose nginx dies at config load can release its port
    # mapping before this lookup; without the guard the set -e abort would
    # remove the container via the EXIT trap before any log is printed.
    local address port
    address="$("$engine" port "$container" 8080/tcp 2>/dev/null || true)"
    if [ -z "$address" ]; then
        echo "::error::${label}: container exited before publishing a port" >&2
        "$engine" logs "$container" 2>&1 | sed "s/^/${label}: /" >&2 || true
        fail=1
        stop_container || true
        return 1
    fi
    port="${address##*:}"
    local base="http://127.0.0.1:${port}"
    local pass_ok=0
    assert_headers "$label" "$base" "/" "no-cache, must-revalidate" || pass_ok=1
    assert_headers "$label" "$base" "/assets/probe.css" "public, max-age=31536000, immutable" || pass_ok=1
    assert_headers "$label" "$base" "/healthz" "-" || pass_ok=1
    if [ "$pass_ok" -ne 0 ] && [ -n "$container" ]; then
        # Surface the nginx startup error ([emerg] lines) that caused the
        # failures — the container is otherwise removed silently.
        "$engine" logs "$container" 2>&1 | sed "s/^/${label}: /" >&2 || true
    fi
    if ! stop_container; then
        # Retain the ID for the EXIT trap and stop: a later pass would
        # overwrite the variable and leak this container.
        echo "::error::${label}: aborting (container ${container} retained for EXIT cleanup)" >&2
        exit 1
    fi
    if [ "$pass_ok" -eq 0 ]; then
        echo "${label}: security headers verified on / , asset and /healthz"
    fi
}

# --- Pass 1: operator-mirror pair (http conf + server conf in one server) --
mkdir -p "$work/operator-mirror/nginx.d"
cp "$root/deploy/nginx-http.conf" "$work/operator-mirror/nginx.d/console-http.conf"
# nginx-server.conf is server-level content: wrap it in the server block the
# operator's mount provides (the base image includes nginx.default.d inside
# its default server block; our minimal main config has no such block, so
# the wrapper reproduces the same context). The wrapper is a *minimal*
# reproduction — if the base image's default server block ever gains
# directives, this wrapper silently diverges; keep it in sync with
# /etc/nginx/nginx.conf in the pinned base image.
{
    echo "server {"
    echo "    listen 8080;"
    echo "    server_name _;"
    echo "    root /opt/app-root/src;"
    echo "    index index.html;"
    sed 's/^/    /' "$root/deploy/nginx-server.conf"
    echo "}"
} >"$work/operator-mirror/nginx.d/console-server.conf"
run_pass operator-mirror apifrontend.kubernaut-system.svc /opt/app-root/src

# --- Pass 2: standalone drop-in (deploy/nginx.conf, own server block) -----
mkdir -p "$work/standalone/nginx.d"
cp "$root/deploy/nginx.conf" "$work/standalone/nginx.d/console-standalone.conf"
run_pass standalone apifrontend.kubernaut-system.svc /opt/app-root/src

# --- Pass 3: kind ConfigMap copy --------------------------------------------
# awk extraction keeps the CI job dependency-free (PyYAML is not guaranteed
# on the runner images): the block is the value of the `default.conf:` key
# — every following line indented by 4 spaces, until the next key.
kind_conf="$work/kind/nginx.d/console-kind.conf"
mkdir -p "$(dirname "$kind_conf")"
awk '
    /^  default\.conf: \|$/ { found = 1; next }
    found && (/^---/ || /^  [^ ]/) { exit }
    found { sub(/^    /, ""); print }
' "$root/deploy/kind/oauth2-proxy.yaml" >"$kind_conf"
grep -q '^server {' "$kind_conf" \
    || { echo "::error::failed to extract console-nginx-config default.conf" >&2; exit 1; }
run_pass kind apifrontend-service.kubernaut-system.svc /usr/share/nginx/html

# --- Parity: security-header declarations identical per scope -------------
# A count comparison cannot catch scope drift (a server-level declaration
# moved into /healthz keeps the count while proxy locations lose CSP).
# Instead every declaration is emitted as <scope>\t<line> via brace-depth
# tracking — "server" for anything outside a location block, otherwise the
# location matcher — and the three copies must produce byte-identical
# multisets. That enforces, per copy, that each header is declared at every
# expected scope with the same value, and flags duplication as well as
# omission or relocation.
# Cache-Control is excluded: its two per-location values (asset immutable /
# SPA no-cache) are asserted per-path by the passes above.
scope_lines() {
    awk '
    function reset() { ctx = "server" }
    BEGIN { depth = 0; ctx = "server" }
    {
        line = $0
        t = line; opens = gsub(/\{/, "{", t)
        t = line; closes = gsub(/\}/, "}", t)
        if (line ~ /^[[:space:]]*location[[:space:]]/ && opens > 0) {
            m = line
            sub(/^[[:space:]]*location[[:space:]]*/, "", m)
            sub(/\{.*/, "", m)
            gsub(/[[:space:]]+/, " ", m)
            ctx = "location " m
            locdepth = depth + opens - closes
        }
        depth += opens - closes
        if (ctx != "server" && depth < locdepth) reset()
        if (line ~ /^[[:space:]]*add_header[[:space:]]+(Content-Security-Policy|X-Content-Type-Options|X-Frame-Options|Referrer-Policy|Permissions-Policy|Strict-Transport-Security)[[:space:]]/) {
            h = line
            sub(/^[[:space:]]*/, "", h)
            sub(/[[:space:]]+$/, "", h)
            print ctx "\t" h
        }
    }' "$1"
}
extracted_kind="$work/kind/nginx.d/console-kind.conf"
scope_lines "$root/deploy/nginx-server.conf" | sort >"$work/scope-operator-mirror.txt"
scope_lines "$root/deploy/nginx.conf" | sort >"$work/scope-standalone.txt"
scope_lines "$extracted_kind" | sort >"$work/scope-kind.txt"
for copy in standalone kind; do
    if ! diff -u "$work/scope-operator-mirror.txt" "$work/scope-$copy.txt" >"$work/scope-diff.txt"; then
        echo "::error::security-header scope drift between the operator-mirror copy and the ${copy} copy:" >&2
        sed 's/^/    /' "$work/scope-diff.txt" >&2
        fail=1
    fi
done
if [ ! -s "$work/scope-operator-mirror.txt" ]; then
    echo "::error::no security-header declarations found in the operator-mirror copy" >&2
    fail=1
fi

[ "$fail" -eq 0 ] || exit 1
echo "nginx config copies: headers, context and parity OK"
