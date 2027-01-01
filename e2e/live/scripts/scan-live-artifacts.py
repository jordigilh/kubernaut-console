#!/usr/bin/env python3
"""Fail closed if a live-E2E upload contains credential material.

The workflow never uploads the kubeconfig, LLM credential, or browser auth
state. This scanner is a second boundary for sanitized diagnostics, the JSON
report, and any opt-in Playwright artifacts left under test-results.
It reports only the file and rule that matched, never the matched bytes.
"""

from __future__ import annotations

import argparse
import re
from pathlib import Path
from typing import Iterable


RULES: tuple[tuple[str, re.Pattern[bytes]], ...] = (
    (
        "authorization header",
        re.compile(rb"(?i)\b(?:authorization|proxy-authorization)\s*[:=]\s*(?:bearer|basic)\s+([A-Za-z0-9._~+/=-]{12,})"),
    ),
    (
        "bearer token",
        # Group 1 enables the exact-value dummy exemption: mock-mode
        # artifacts legitimately carry `Authorization: Bearer
        # mock-llm-e2e-key` (the mock provider's documented dummy key).
        re.compile(rb"(?i)\bbearer\s+([A-Za-z0-9._~+/=-]{16,})"),
    ),
    (
        "cookie header",
        re.compile(rb"(?i)\b(?:set-cookie|cookie)\s*[:=]\s*(?!\s*(?:\[\]|\{\}|null|<REDACTED>))(?:[^\r\n]{3,})"),
    ),
    (
        "JWT-like token",
        re.compile(rb"[A-Za-z0-9_-]{12,}\.[A-Za-z0-9_-]{12,}\.[A-Za-z0-9_-]{12,}"),
    ),
    (
        "credential assignment",
        # Same-line only: YAML schema dumps contain legitimate nested keys
        # (e.g. "credentials:" followed by "description:" on the next line)
        # that a newline-spanning \s* would misread as a secret assignment.
        # The negative lookbehind requires a standalone key token: hyphenated
        # NON-credential keys like cert-manager's inject-ca-from-secret
        # annotation (a Secret source reference, not a credential value)
        # must not match, while real hyphenated credential keys stay covered
        # by their own alternatives (client-secret, private-key, ...).
        # The trailing group captures the assigned value so the scan loop
        # can exempt the lane's documented dummy credentials exactly.
        re.compile(
            rb"(?i)(?<![\w-])(?:password|passwd|secret|token|api[_-]?key|client[_-]?secret|private[_-]?key|credential(?:s)?|access[_-]?token|refresh[_-]?token|id[_-]?token)\b"
            rb"[ \t]*[:=][ \t]*[\"']?(?!<REDACTED>|null|none|true|false|\[\]|\{\})([A-Za-z0-9._~+/=-]{8,})"
        ),
    ),
    (
        "kubeconfig credential field",
        # Applied only to files that look like a kubeconfig (see
        # KUBECONFIG_MARKERS below): a bare `token:`/`client-key-data:` line
        # is a legitimate YAML key in must-gather dumps (ServiceAccount
        # refs, event payloads) and must not fail arbitrary diagnostics.
        re.compile(rb"(?im)^\s*(?:token|client-key-data|client-certificate-data|certificate-authority-data)\s*:"),
    ),
    (
        "Kubernetes Secret object",
        re.compile(rb"(?im)^\s*kind\s*:\s*Secret\s*$"),
    ),
)

# Content markers that identify an actual kubeconfig document. The
# kubeconfig-credential-field rule only fires in files containing one of
# these, keeping it strong for real kubeconfig leakage without matching
# unrelated YAML keys in sanitized diagnostics.
KUBECONFIG_MARKERS: tuple[bytes, ...] = (
    b"kind: Config",
    b"kind:config",
    b"current-context:",
    b"client-certificate-data",
)

FORBIDDEN_NAME_PARTS = {
    "credentials",
    "credential",
    "kubeconfig",
    "auth-state",
    "storage-state",
}

# The lane's documented throwaway credentials: the disposable demo realm's
# persona passwords (e2e/live/README.md "Browser login | sre-user / password
# in the disposable demo only"), the direct-grant client secret default
# (e2e-live.yml env steps), and the mock-llm provider's dummy key. These are
# dummies in the pre-commit:allow-sensitive sense, not secrets. Playwright
# error-context.md page snapshots legitimately contain them (the login form's
# filled values), and failing the scan on them withholds ALL diagnostics
# artifacts — the exact blind spot that stalled the kubernaut#2969 round-2
# RCA and run 53012062804. Exemption is by EXACT value, so real-looking
# neighbors ("password123") still fail.
E2E_DUMMY_CREDENTIALS: frozenset[bytes] = frozenset(
    {
        b"password",
        b"e2e-apifrontend-secret",
        b"mock-llm-e2e-key",
    }
)


def iter_files(paths: Iterable[Path]) -> Iterable[Path]:
    for path in paths:
        if not path.exists():
            raise SystemExit(f"artifact scan input does not exist: {path}")
        if path.is_symlink():
            raise SystemExit(f"artifact scan input is a symlink: {path}")
        if path.is_file():
            yield path
            continue
        for child in sorted(path.rglob("*")):
            if child.is_symlink():
                raise SystemExit(f"artifact scan found a symlink: {child}")
            if child.is_file():
                yield child


def read_secret_files(paths: Iterable[Path]) -> list[bytes]:
    secrets: list[bytes] = []
    for path in paths:
        if not path.is_file():
            raise SystemExit(f"secret scan input is not a file: {path}")
        value = path.read_bytes()
        if value:
            secrets.append(value.rstrip(b"\r\n"))
    return secrets


# Exact-value dummy exemption helper. The rule's captured group stops at the
# value char class, so a real value like "password!secret" would truncate to
# the "password" prefix; extending to the full token (up to whitespace,
# quote, or end of data) keeps the exemption EXACT. Comparison is
# case-folded to match the rule's case-insensitive compilation.
_DUMMY_VALUES_LOWER = {value.lower() for value in E2E_DUMMY_CREDENTIALS}


def is_dummy_assignment(data: bytes, match: "re.Match[bytes]") -> bool:
    start = match.start(1)
    end = start
    # Terminate on structural punctuation too, not just whitespace/quotes:
    # aria/error-context snapshots embed values inside parentheses, commas,
    # braces and angle brackets, and a dummy followed by those must still
    # compare as the bare dummy.
    while end < len(data) and data[end] not in b" \t\r\n\"'(){}[]<>,;":
        end += 1
    return data[start:end].lower() in _DUMMY_VALUES_LOWER


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("paths", nargs="+", type=Path)
    parser.add_argument("--secret-file", action="append", type=Path, default=[])
    args = parser.parse_args()

    # Dummy --secret-file values (mock mode's llm-credentials) are skipped
    # by the same exact-value dummy exemption as the rule matches above;
    # real secret files still scan every byte. Receipted by the ci.yml
    # self-test's dummy-pass / real-catch cell pair.
    secret_values = [
        value
        for value in read_secret_files(args.secret_file)
        if value.lower() not in _DUMMY_VALUES_LOWER
    ]
    violations: list[tuple[Path, str]] = []
    violation_details: list[tuple[Path, str, int, str]] = []
    seen: set[Path] = set()

    for path in iter_files(args.paths):
        resolved = path.resolve()
        if resolved in seen:
            continue
        seen.add(resolved)

        name_parts = {part.lower() for part in path.parts}
        forbidden_parts = sorted(name_parts & FORBIDDEN_NAME_PARTS)
        if forbidden_parts:
            violations.append((path, "credential-bearing filename/path"))

        data = path.read_bytes()
        for secret in secret_values:
            if len(secret) >= 6 and secret in data:
                violations.append((path, "configured secret value"))
                break

        for label, pattern in RULES:
            if label == "kubeconfig credential field":
                if not any(marker in data for marker in KUBECONFIG_MARKERS):
                    continue
            matches = list(pattern.finditer(data))
            if label == "credential assignment":
                matches = [
                    match
                    for match in matches
                    if not is_dummy_assignment(data, match)
                ]
            elif label in ("bearer token", "authorization header"):
                # Same exact-value dummy exemption via the full-extent helper:
                # mock-mode artifacts carry `Authorization: Bearer
                # mock-llm-e2e-key`. Comparing the class-bounded capture
                # alone would false-exempt a real token whose prefix is a
                # dummy followed by non-class characters; the full extent
                # keeps the exemption exact.
                matches = [
                    match
                    for match in matches
                    if not is_dummy_assignment(data, match)
                ]
            if matches:
                violations.append((path, label))
                # Diagnostic aid: report the line number and the matched KEY
                # (never the value) so over-broad or novel patterns can be
                # identified from the failure output alone.
                key_extractor = re.compile(
                    rb"(?i)\b(password|passwd|secret|token|api[_-]?key|client[_-]?secret|private[_-]?key|credentials?|access[_-]?token|refresh[_-]?token|id[_-]?token)\b"
                )
                for match in matches:
                    line = data.count(b"\n", 0, match.start()) + 1
                    span = data[match.start():match.end()]
                    key = key_extractor.search(span)
                    key_name = key.group(1).decode(errors="replace") if key else "<pattern>"
                    violation_details.append((path, label, line, key_name))
                break

    if violations:
        print("Live-E2E artifact security scan failed:")
        for path, rule in sorted(set(violations), key=lambda item: (str(item[0]), item[1])):
            print(f" - {path}: {rule}")
        for path, rule, line, key in sorted(set(violation_details), key=lambda item: (str(item[0]), item[1], item[2])):
            print(f"   detail (value never shown): {path.name}:{line} matched key {key!r}")
        raise SystemExit(1)

    print(f"Live-E2E artifact security scan passed: {len(seen)} file(s)")


if __name__ == "__main__":
    main()
