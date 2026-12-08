#!/usr/bin/env python3
"""Bake the fleet cluster id into every PrometheusRule's static labels.

thanos#7327: a thanos querier's /api/v1/alerts and /api/v1/rules (the
Rules-API proxy the AF severity triager queries) do not carry the
Prometheus CR's external_labels, so a fleet-mode triage drops every
alert whose rule lacks a static `cluster` label matching the
investigate call's cluster_id. The demo-scenarios fleet monitoring
manifest bakes `cluster` into its own demo-alerts rules; the console
lane's retargeted fixture rules must do the same (first fleet suite
run, 2026-12-08: all 11 investigation specs failed at RR creation with
"cannot determine severity" until the label was baked).

Input: a PrometheusRule JSON object or a Kubernetes List of them on
stdin. Output: the same shape on stdout, with every rule's labels
gaining cluster=<cluster id>. Idempotent.

Usage:
  bake-fleet-cluster-labels.py CLUSTER_ID < rules.json > rules.json.out
"""
import json
import sys


def bake(document: object, cluster_id: str) -> object:
    if isinstance(document, dict) and document.get("kind") == "List":
        for item in document.get("items", []):
            bake(item, cluster_id)
        return document
    if not isinstance(document, dict):
        return document
    for group in document.get("spec", {}).get("groups", []):
        for rule in group.get("rules", []):
            # A JSON null (or malformed) labels value normalizes to an
            # empty map — the PrometheusRule CRD would reject it anyway,
            # and silently skipping would leave the alert unbaked.
            labels = rule.get("labels")
            if not isinstance(labels, dict):
                labels = {}
            rule["labels"] = labels
            labels["cluster"] = cluster_id
    return document


def main() -> int:
    if len(sys.argv) != 2 or not sys.argv[1]:
        print("usage: bake-fleet-cluster-labels.py CLUSTER_ID < rules.json", file=sys.stderr)
        return 2
    try:
        document = json.load(sys.stdin)
    except json.JSONDecodeError as exc:
        print(f"error: rules JSON is not parseable: {exc}", file=sys.stderr)
        return 1
    json.dump(bake(document, sys.argv[1]), sys.stdout)
    print()
    return 0


if __name__ == "__main__":
    sys.exit(main())
