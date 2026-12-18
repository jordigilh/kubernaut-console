#!/usr/bin/env python3
"""Location/auth/config-activation assertions for the console nginx copies (#381).

The three server-level copies (deploy/kind/oauth2-proxy.yaml ConfigMap,
deploy/nginx.conf, deploy/nginx-server.conf — deploy/nginx-http.conf is
http-context directives only and carries no location blocks) must route the
execution-history GETs to API Frontend with the same authenticated boundary
as every other console API location, on a DEDICATED history rate zone (so
history paging cannot exhaust the shared api zone that also carries the
page-exit investigation cancellation). scripts/validate-nginx-configs.sh
enforces security-header parity only, so this script pins the routing
contract: per copy, both history locations must exist and, INSIDE each
block, proxy to the AF upstream, forward the oauth2-proxy bearer identity,
and share the history rate-limit zone. A deleted block or a dropped
Authorization line fails the check.

Kind-only extras:
- the oauth2-proxy args must include --pass-access-token=true (without it,
  X-Forwarded-Access-Token never reaches nginx and the Authorization header
  expands to an empty bearer on every authenticated API location);
- the console pod template carries kubernaut.ai/console-config-revision,
  a content-derived revision (sha256 prefix of the embedded nginx
  default.conf): a config change MUST change the pod template, so a plain
  re-apply rolls the deployment instead of leaving a running pod on stale
  config. The derivation is verified here — an existence-only or stale
  annotation fails.
"""
from pathlib import Path
import hashlib
import re
import sys

ROOT = Path(__file__).resolve().parents[1]

SERVER_COPIES = [
    "deploy/kind/oauth2-proxy.yaml",
    "deploy/nginx.conf",
    "deploy/nginx-server.conf",
]

UPSTREAM = re.compile(r"proxy_pass http://apifrontend")
AUTH = 'proxy_set_header Authorization "Bearer $http_x_forwarded_access_token"'
LIMIT = "limit_req zone=history"

LOCATIONS = [
    "location = /api/v1/console/execution-history {",
    "location ^~ /api/v1/console/execution-history/ {",
]

KIND = "deploy/kind/oauth2-proxy.yaml"
REVISION_ANNOTATION = re.compile(r'kubernaut\.ai/console-config-revision:\s*"([0-9a-f]+)"')


def block_at(text: str, start: int) -> str:
    """The text from `start` to the matching closing brace."""
    depth = 0
    opened = False
    for i in range(start, len(text)):
        if text[i] == "{":
            depth += 1
            opened = True
        elif text[i] == "}":
            depth -= 1
            if opened and depth == 0:
                return text[start:i]
    raise AssertionError("unbalanced braces")


def kind_default_conf(text: str) -> str:
    """The embedded nginx default.conf ConfigMap content (4-space indent stripped)."""
    m = re.search(r"default\.conf: \|\n(.*?)(?=\n---|\n  [A-Za-z]|\Z)", text, re.S)
    assert m, "default.conf block not found"
    out = []
    for line in m.group(1).split("\n"):
        if line.startswith("    "):
            out.append(line[4:])
        elif line.strip() == "":
            out.append("")
        else:
            break
    return "\n".join(out).rstrip("\n") + "\n"


def main() -> int:
    failed = False
    for copy in SERVER_COPIES:
        text = (ROOT / copy).read_text()
        for location in LOCATIONS:
            idx = text.find(location)
            if idx < 0:
                print(f"FAIL {copy}: missing `{location}`")
                failed = True
                continue
            block = block_at(text, idx)
            problems = []
            if not UPSTREAM.search(block):
                problems.append("proxy_pass AF upstream")
            if AUTH not in block:
                problems.append("Authorization bearer header")
            if LIMIT not in block:
                problems.append("limit_req zone=history")
            if problems:
                print(f"FAIL {copy}: `{location}` missing {problems}")
                failed = True
            else:
                print(f"OK {copy}: `{location}` proxy_pass+auth+history-zone")
    http_conf = (ROOT / "deploy/nginx-http.conf").read_text()
    if "location" in http_conf:
        print("FAIL deploy/nginx-http.conf: http-context copy must carry no location blocks")
        failed = True
    elif "zone=history" not in http_conf:
        print("FAIL deploy/nginx-http.conf: history rate zone missing (mirror pair http context)")
        failed = True
    else:
        print("OK deploy/nginx-http.conf: history zone defined, no location blocks")
    nginx_conf = (ROOT / "deploy/nginx.conf").read_text()
    if "zone=history:10m" not in nginx_conf:
        print("FAIL deploy/nginx.conf: history rate zone missing (inline http context)")
        failed = True
    else:
        print("OK deploy/nginx.conf: history zone defined inline")

    kind_text = (ROOT / KIND).read_text()
    # The history zone must be DECLARED in the kind http context too — a
    # location referencing an undefined zone makes nginx refuse to start,
    # so a deleted declaration must fail this check, not the container boot.
    if "limit_req_zone $binary_remote_addr zone=history:10m" not in kind_text:
        print("FAIL kind ConfigMap: history rate zone declaration missing (history locations reference it)")
        failed = True
    else:
        print("OK kind ConfigMap: history rate zone declared")
    # The flag must sit in the oauth2-proxy container's args block, not
    # merely appear somewhere in the file (e.g. inside a comment). Scope to
    # the CONTAINER list item (the secret's labels share the name string).
    args_match = re.search(r"- name: oauth2-proxy\s*\n(?:[^\n]*\n){0,3}?\s*args:\n((?:\s+(?:-[^\n]*|#)[^\n]*\n)+)", kind_text)
    if args_match is None or "--pass-access-token=true" not in args_match.group(1):
        print("FAIL kind oauth2-proxy args: --pass-access-token=true missing from the container args (Authorization would be an empty bearer)")
        failed = True
    else:
        print("OK kind oauth2-proxy args: --pass-access-token=true present in the args block")
    annotation = REVISION_ANNOTATION.search(kind_text)
    if annotation is None:
        print("FAIL kind deployment: kubernaut.ai/console-config-revision annotation missing")
        failed = True
    else:
        expected = hashlib.sha256(kind_default_conf(kind_text).encode()).hexdigest()[:16]
        if annotation.group(1) != expected:
            print(f"FAIL kind deployment: config-revision annotation {annotation.group(1)} != derived {expected} (stale or not content-derived)")
            failed = True
        else:
            print(f"OK kind deployment: config-revision annotation matches derived sha256 ({expected})")

    return 1 if failed else 0


if __name__ == "__main__":
    sys.exit(main())
