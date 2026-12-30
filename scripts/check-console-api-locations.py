#!/usr/bin/env python3
"""Location/auth/config-activation assertions for the console nginx copies (#381).

The three server-level copies (deploy/kind/oauth2-proxy.yaml ConfigMap,
deploy/nginx.conf, deploy/nginx-server.conf — deploy/nginx-http.conf is
http-context directives only and carries no location blocks) must route the
execution-history GETs and the #402 session-transcript reads to API Frontend
with the same authenticated boundary as every other console API location, each
on a DEDICATED rate zone (history: so history paging cannot exhaust the shared
api zone that also carries the page-exit investigation cancellation; sessions:
so transcript reads cannot either — the same isolation class, #447 review).
scripts/validate-nginx-configs.sh enforces security-header parity only, so
this script pins the routing contract: per copy, every pinned location must
exist and, INSIDE each block, proxy to the AF upstream, forward the
oauth2-proxy bearer identity, and carry its pinned rate-limit zone. A deleted
block or a dropped Authorization line fails the check.

Kind-only extras:
- the oauth2-proxy args must include --pass-access-token=true (without it,
  X-Forwarded-Access-Token never reaches nginx and the Authorization header
  expands to an empty bearer on every authenticated API location);
- the nginx container must mount the console-html volume TWICE: read-only
  at /usr/share/nginx/html (the serving root — the hardening stays) and
  writable at /console-html-inbox (the population path: kubectl cp cannot
  write the read-only mount, and a config-driven rollout replaces the pod
  with an empty emptyDir that must be repopulated);
- all FOUR procedure sites (docs/deployment.md, scripts/demo-setup.sh
  including its existence guard, Makefile, deploy/kind/console-deployment.yaml)
  must copy packages/standalone/dist/. (the CONTENTS form — kubectl cp nests
  the source basename otherwise) into the writable inbox — a stale repo-root
  dist/ or a read-only destination fails here;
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

# (location opener, required rate zone). OCR round, #447 review: the #402
# sessions location carries the SAME authenticated-boundary contract (AF
# upstream + Authorization bearer rewrite) as the execution-history pair,
# so a future edit dropping its Authorization line or pointing it at the
# wrong upstream must fail this drift check. Its zone is sessions — the
# CodeRabbit (#447 review) isolation class: transcript reads must not
# consume the api bucket that carries the page-exit investigation
# cancellation, exactly as history reads got their own bucket (#381).
LOCATIONS = [
    ("location = /api/v1/console/execution-history {", "limit_req zone=history"),
    ("location ^~ /api/v1/console/execution-history/ {", "limit_req zone=history"),
    ("location ^~ /api/v1/console/sessions/ {", "limit_req zone=sessions"),
]

KIND = "deploy/kind/oauth2-proxy.yaml"
REVISION_ANNOTATION = re.compile(r'kubernaut\.ai/console-config-revision:\s*"([0-9a-f]+)"')


def block_at(text: str, start: int) -> str:
    """An nginx config block from `start` to its matching closing brace
    (nginx conf IS brace-structured, unlike the YAML manifests)."""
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


def container_block(text: str, container: str) -> str:
    """The container's stanza from a Kind YAML, WITHOUT brace matching
    (YAML has no braces to match reliably; the old brace matcher swallowed
    the whole volumes list and accepted commented-out mounts). Slices from
    the container's `- name:` line to the next sibling key at the same
    indent (another `- name:` or the `volumes:` section), strips comment
    lines, and returns the surviving text."""
    start = text.find(f"- name: {container}")
    if start < 0:
        return ""
    lines = text[start:].split("\n")
    out = [lines[0]]
    for line in lines[1:]:
        # Sibling container or the pod spec's volumes: the stanza ends.
        if line.startswith("      - name: ") or line.startswith("      volumes:"):
            break
        # Strip comment-only lines so a commented-out mount never matches.
        if line.lstrip().startswith("#"):
            continue
        out.append(line)
    return "\n".join(out)


def mount_readonly(block: str, mount_path: str) -> bool | None:
    """True/False for a mount's readOnly flag inside a container stanza;
    None when the mount is absent. The flag lives on the 1-3 lines AFTER
    the mountPath line (or before the next mount stanza)."""
    idx = block.find(f"mountPath: {mount_path}")
    if idx < 0:
        return None
    # The window starts at the line AFTER the mountPath (the mountPath
    # line itself must not trigger the stanza-boundary break).
    after = block.find("\n", idx) + 1
    window = block[after:after + 400]
    for line in window.split("\n"):
        stripped = line.strip()
        if stripped.startswith("readOnly:"):
            return stripped.endswith("true")
        if stripped.startswith("- name:") or stripped.startswith("mountPath:"):
            break
    return False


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
        for location, limit in LOCATIONS:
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
            if limit not in block:
                problems.append(limit)
            if problems:
                print(f"FAIL {copy}: `{location}` missing {problems}")
                failed = True
            else:
                print(f"OK {copy}: `{location}` proxy_pass+auth+{limit}")
    http_conf = (ROOT / "deploy/nginx-http.conf").read_text()
    if "location" in http_conf:
        print("FAIL deploy/nginx-http.conf: http-context copy must carry no location blocks")
        failed = True
    elif "zone=history" not in http_conf:
        print("FAIL deploy/nginx-http.conf: history rate zone missing (mirror pair http context)")
        failed = True
    elif "zone=sessions" not in http_conf:
        print("FAIL deploy/nginx-http.conf: sessions rate zone missing (mirror pair http context)")
        failed = True
    else:
        print("OK deploy/nginx-http.conf: history+sessions zones defined, no location blocks")
    nginx_conf = (ROOT / "deploy/nginx.conf").read_text()
    if "zone=history:10m" not in nginx_conf:
        print("FAIL deploy/nginx.conf: history rate zone missing (inline http context)")
        failed = True
    elif "zone=sessions:10m" not in nginx_conf:
        print("FAIL deploy/nginx.conf: sessions rate zone missing (inline http context)")
        failed = True
    else:
        print("OK deploy/nginx.conf: history+sessions zones defined inline")

    kind_text = (ROOT / KIND).read_text()
    # Zone definitions in the ConfigMap's http context (OCR round, #447
    # review): BOTH directives are pinned in FULL — a location referencing
    # an undefined zone makes nginx refuse to start, so the drift check
    # must catch a dropped definition before deploy. History was
    # previously unpinned here (asymmetric with the nginx.conf/http.conf
    # checks above); the single kind_text read serves both checks.
    if "limit_req_zone $binary_remote_addr zone=history:10m" not in kind_text:
        print("FAIL deploy/kind/oauth2-proxy.yaml: history rate zone missing (ConfigMap http context)")
        failed = True
    elif "limit_req_zone $binary_remote_addr zone=sessions:10m" not in kind_text:
        print("FAIL deploy/kind/oauth2-proxy.yaml: sessions rate zone missing (ConfigMap http context)")
        failed = True
    else:
        print("OK deploy/kind/oauth2-proxy.yaml: history+sessions zones defined")
    # G1: the writable inbox mount must sit on the nginx container ALONGSIDE
    # the readOnly serving mount (same console-html volume, two mounts).
    nginx_block = container_block(kind_text, "nginx")
    inbox_ro = mount_readonly(nginx_block, "/console-html-inbox")
    serving_ro = mount_readonly(nginx_block, "/usr/share/nginx/html")
    if inbox_ro is not False or serving_ro is not True:
        print("FAIL kind nginx container: writable /console-html-inbox mount missing (or readOnly) or the serving mount lost its readOnly hardening")
        failed = True
    else:
        print("OK kind nginx container: writable inbox mount + readOnly serving mount")
    # G1: all four procedure sites must copy the dist CONTENTS (the `/.`
    # form) from packages/standalone/dist into the writable inbox — a stale
    # repo-root dist/ or the read-only serving path fails here (including
    # demo-setup.sh's existence guard).
    for site in ["docs/deployment.md", "scripts/demo-setup.sh", "Makefile", "deploy/kind/console-deployment.yaml"]:
        site_text = (ROOT / site).read_text()
        if "/console-html-inbox" not in site_text or ":/usr/share/nginx/html" in site_text:
            print(f"FAIL {site}: kubectl cp must target the writable inbox (no :/usr/share/nginx/html copy destination; prose mentions are fine)")
            failed = True
        elif "standalone/dist/." not in site_text:
            print(f"FAIL {site}: source must be packages/standalone/dist/. (the CONTENTS form)")
            failed = True
        else:
            print(f"OK {site}: packages/standalone/dist/. -> /console-html-inbox")
    guard_ok = 'if [ -d "$PROJECT_DIR/packages/standalone/dist" ]' in (ROOT / "scripts/demo-setup.sh").read_text()
    if not guard_ok:
        print("FAIL scripts/demo-setup.sh: existence guard still checks the nonexistent repo-root dist/")
        failed = True
    else:
        print("OK scripts/demo-setup.sh: existence guard checks packages/standalone/dist")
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
