#!/usr/bin/env python3
"""Location/auth assertions for the console nginx config copies (issue #381).

The three server-level copies (deploy/kind/oauth2-proxy.yaml ConfigMap,
deploy/nginx.conf, deploy/nginx-server.conf — deploy/nginx-http.conf is
http-context directives only and carries no location blocks) must route the
execution-history GETs to API Frontend with the same authenticated boundary
as every other console API location. scripts/validate-nginx-configs.sh
enforces security-header parity only, so this script pins the routing
contract: per copy, both history locations must exist and, INSIDE each
block, proxy to the AF upstream, forward the oauth2-proxy bearer identity,
and share the api rate-limit zone. A deleted block or a dropped
Authorization line fails the check.
"""
from pathlib import Path
import re
import sys

ROOT = Path(__file__).resolve().parents[1]

COPIES = [
    "deploy/kind/oauth2-proxy.yaml",
    "deploy/nginx.conf",
    "deploy/nginx-server.conf",
]

UPSTREAM = re.compile(r"proxy_pass http://apifrontend")
AUTH = 'proxy_set_header Authorization "Bearer $http_x_forwarded_access_token"'
LIMIT = "limit_req zone=api"

LOCATIONS = [
    "location = /api/v1/console/execution-history {",
    "location ^~ /api/v1/console/execution-history/ {",
]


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


def main() -> int:
    failed = False
    for copy in COPIES:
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
                problems.append("limit_req zone=api")
            if problems:
                print(f"FAIL {copy}: `{location}` missing {problems}")
                failed = True
            else:
                print(f"OK {copy}: `{location}` proxy_pass+auth+limit_req")
    http_conf = (ROOT / "deploy/nginx-http.conf").read_text()
    if "location" in http_conf:
        print("FAIL deploy/nginx-http.conf: http-context copy must carry no location blocks")
        failed = True
    else:
        print("OK deploy/nginx-http.conf: no location blocks (http-context only)")
    return 1 if failed else 0


if __name__ == "__main__":
    sys.exit(main())
