#!/usr/bin/env bash
# Regression test for deploy-mock-llm.sh's generated mock-llm ConfigMap.
#
# Runs the deploy script against stubbed kubectl/kind (no cluster needed)
# and asserts the generated scenario selectors are well-formed YAML with
# unique, collision-free keywords, real workflow IDs, correct chain shapes,
# fleet-only cluster_id, caller/phase scoping, and fail-closed behavior on
# missing registrations.
# Executed by ci.yml's live-lane-scripts job so the selector-generation
# logic cannot silently regress between live runs.
set -uo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT

fail() { echo "FAIL: $*" >&2; exit 1; }

mkdir -p "${WORK}/bin"
cat >"${WORK}/bin/kind" <<'EOF'
#!/usr/bin/env bash
exit 0
EOF
cat >"${WORK}/bin/kubectl" <<EOF
#!/usr/bin/env bash
# Capture the applied manifest, then answer workflow-ID lookups.
prev=""
for a in "\$@"; do
  [[ "\$prev" == "-f" ]] && { cat "\$a" > "${WORK}/manifest.yaml"; }
  prev="\$a"
done
for a in "\$@"; do
  [[ "\$a" == increase-memory-limits-v1 ]] && { echo "aaaaaaaa-0000-0000-0000-000000000001"; exit 0; }
  [[ "\$a" == crashloop-rollback-v1 ]] && { echo "aaaaaaaa-0000-0000-0000-000000000002"; exit 0; }
  [[ "\$a" == fix-statefulset-pvc-v1 ]] && { echo "aaaaaaaa-0000-0000-0000-000000000003"; exit 0; }
  [[ "\$a" == rollback-deployment-v1 ]] && { echo "aaaaaaaa-0000-0000-0000-000000000004"; exit 0; }
  [[ "\$a" == crashloop-rollback-risk-v1 ]] && { echo "aaaaaaaa-0000-0000-0000-000000000005"; exit 0; }
done
exit 0
EOF
chmod +x "${WORK}/bin/kind" "${WORK}/bin/kubectl"
echo fake >"${WORK}/mock-llm.tar"

run_deploy() {
  PATH="${WORK}/bin:$PATH" bash "${SCRIPT_DIR}/deploy-mock-llm.sh" \
    --kubeconfig /dev/null \
    --cluster-name test-cluster \
    --image localhost/mock-llm:test \
    --image-archive "${WORK}/mock-llm.tar" \
    --ns-suffix r999 \
    "$@" >/dev/null 2>&1
}

echo "==> fleet-mode generation"
run_deploy --cluster-id remote-cluster || fail "fleet-mode run exited non-zero"
[[ -s "${WORK}/manifest.yaml" ]] || fail "no manifest was applied"

python3 - "${WORK}/manifest.yaml" <<'PY' || exit 1
import sys, yaml

docs = [d for d in yaml.safe_load_all(open(sys.argv[1])) if d]
assert [d["kind"] for d in docs] == ["ConfigMap", "Deployment", "Service"], "manifest docs"
cfg = yaml.safe_load(docs[0]["data"]["scenarios.yaml"])
sels = cfg["scenario_selectors"]
assert len(sels) == 27, f"expected 27 selectors (24 + the three #520 _wf split entries), got {len(sels)}"

by = {s["name"]: s for s in sels}
assert len(by) == len(sels), "duplicate selector names"

# Keyword uniqueness and no boundary-collision (upstream matches keywords
# with letter/digit/underscore boundaries, so a keyword must not be a
# substring of another).
kws = [s["keywords"][0] for s in sels if s.get("keywords")]
assert len(kws) == len(set(kws)), "duplicate keywords"
for k in kws:
    for k2 in kws:
        assert k == k2 or k not in k2, f"keyword collision: {k} in {k2}"

# Interactive chain shape (ADR-009 §13).
i = by["console_e2e_approval"]
assert i["match_last_only"] is False
assert i["caller"] == "af", "chat selectors must be scoped to the AF agent (KA's loop must not be hijacked)"
assert i["tool_call"]["arguments"]["interaction_mode"] == "full_remediation", "investigate must declare full_remediation (prompt.txt Mode Detection) or discovery is consent-gated"
assert [i["tool_call"]["name"],
        i["next_tool_call"]["name"],
        i["next_tool_call"]["next_tool_call"]["name"]] == [
    "kubernaut_investigate", "kubernaut_discover_workflows", "kubernaut_present_decision"]
assert i["next_tool_call"]["arguments"]["rr_id"] == "$from_tool:kubernaut_investigate:rr_id"
pd = i["next_tool_call"]["next_tool_call"]["arguments"]
assert pd["rr_id"] == "$from_tool:kubernaut_investigate:rr_id", "present_decision must carry rr_id for the execute path"
c = by["console_e2e_lifecycle"]
lc_opts = c["next_tool_call"]["next_tool_call"]["arguments"]["options"]
assert [o["name"] for o in lc_opts] == ["crashloop-rollback-v1", "rollback-deployment-v1", "crashloop-rollback-risk-v1"], lc_opts
assert lc_opts[0]["recommended"] is True and not lc_opts[1].get("recommended")

assert pd["options"][0]["name"] == "fix-statefulset-pvc-v1"
assert pd["options"][0]["workflow_id"] == "aaaaaaaa-0000-0000-0000-000000000003"
assert pd["options"][0]["recommended"] is True
assert sorted(pd["rca"]) == ["causal_chain", "confidence", "llm_turns", "severity", "target", "tool_calls_count"]

# #214: the audit-lifecycle fixture's selector — same deterministic
# StatefulSet PVC chain as the approval fixture (the audit spec's seeding
# remediation depends on it), keyworded to its own suffixed namespace.
aud = by["console_e2e_audit_lifecycle"]
assert aud["keywords"] == ["console-e2e-audit-lifecycle-r999"], aud["keywords"]
assert aud["caller"] == "af"
assert [aud["tool_call"]["name"],
        aud["next_tool_call"]["name"],
        aud["next_tool_call"]["next_tool_call"]["name"]] == [
    "kubernaut_investigate", "kubernaut_discover_workflows", "kubernaut_present_decision"]
assert aud["tool_call"]["arguments"]["interaction_mode"] == "full_remediation"
assert aud["tool_call"]["arguments"]["cluster_id"] == "remote-cluster", (
    "the audit seeding investigation is fleet-attributed like every other interactive selector"
)
assert aud["root_cause"] and aud["severity"] and aud["contributing_factors"] and aud["workflow_id"]
aud_opts = aud["next_tool_call"]["next_tool_call"]["arguments"]["options"]
assert aud_opts[0]["name"] == "fix-statefulset-pvc-v1", aud_opts
assert aud_opts[0]["recommended"] is True

# #309 class 1: #225/#301's approvals-review fixtures must have their own
# interactive selectors — without them every approvals-review conversation
# fell to the default registry, whose RCA carries an empty summary, so
# waitForInvestigationSummary could never pass (runs 48805765991/48844115615,
# both modes). Same deterministic StatefulSet PVC chain as the sibling
# approval fixtures, keyworded to each spec fixture namespace.
for name, ns in (("console_e2e_approvals_review", "console-e2e-approvals-review-r999"),
                 ("console_e2e_approvals_review_2", "console-e2e-approvals-review-2-r999")):
    ar = by[name]
    assert ar["keywords"] == [ns], (name, ar["keywords"])
    assert ar["caller"] == "af", name
    assert ar["match_last_only"] is False, name
    assert [ar["tool_call"]["name"],
            ar["next_tool_call"]["name"],
            ar["next_tool_call"]["next_tool_call"]["name"]] == [
        "kubernaut_investigate", "kubernaut_discover_workflows", "kubernaut_present_decision"], name
    assert ar["tool_call"]["arguments"]["interaction_mode"] == "full_remediation", name
    assert ar["tool_call"]["arguments"]["cluster_id"] == "remote-cluster", (
        f"{name}: interactive investigate must carry fleet cluster attribution (DD-FLEET-015, kubernaut#2787)"
    )
    # The investigate target must match the fixture the keyword names — a
    # selector keyworded to one approvals-review namespace but investigating
    # a sibling fixture's target would pass every structural check above and
    # still stall the journey at the same 300s wait (#309 review finding).
    args = ar["tool_call"]["arguments"]
    assert (args["namespace"], args["kind"], args["name"], args["api_version"]) == (ns, "StatefulSet", "kv-store", "apps/v1"), (
        name, args)
    assert ar["root_cause"] and ar["severity"] and ar["contributing_factors"] and ar["workflow_id"], (
        f"{name}: interactive chat selectors need typed RCA + workflow_id (rcaOnlyJSON builds the discover re-extraction from them)"
    )
    ar_opts = ar["next_tool_call"]["next_tool_call"]["arguments"]["options"]
    assert ar_opts[0]["name"] == "fix-statefulset-pvc-v1", (name, ar_opts)
    assert ar_opts[0]["recommended"] is True, name

# #339 (two-context journey): the two pane fixtures — each selector must
# resolve its OWN conversation's RR deterministically. Same structural
# contract as the approvals-review pair above: keyworded to its own suffixed
# namespace, AF-scoped, full_remediation, 3-deep chain, fleet-attributed
# investigate whose target tuple names the fixture the keyword points at
# (a selector keyworded to one #339 namespace but investigating the sibling
# fixture's target would pass every structural check and still cross the
# two RRs — exactly what J-4 exists to catch).
for name, ns, kind, target, workflow, alts in (
    ("console_e2e_339_a", "console-e2e-339-a-r999", "Deployment", "worker",
     "crashloop-rollback-v1", ["rollback-deployment-v1", "crashloop-rollback-risk-v1"]),
    ("console_e2e_339_b", "console-e2e-339-b-r999", "StatefulSet", "kv-store",
     "fix-statefulset-pvc-v1", None),
    ("console_e2e_339_p", "console-e2e-339-p-r999", "StatefulSet", "kv-store",
     "fix-statefulset-pvc-v1", None),
    ("console_e2e_339_q", "console-e2e-339-q-r999", "StatefulSet", "kv-store",
     "fix-statefulset-pvc-v1", None),
    ("console_e2e_339_r", "console-e2e-339-r-r999", "StatefulSet", "kv-store",
     "fix-statefulset-pvc-v1", None),
    ("console_e2e_339_s", "console-e2e-339-s-r999", "StatefulSet", "kv-store",
     "fix-statefulset-pvc-v1", None),
):
    t = by[name]
    assert t["keywords"] == [ns], (name, t["keywords"])
    assert t["caller"] == "af", name
    assert t["match_last_only"] is False, name
    assert [t["tool_call"]["name"],
            t["next_tool_call"]["name"],
            t["next_tool_call"]["next_tool_call"]["name"]] == [
        "kubernaut_investigate", "kubernaut_discover_workflows", "kubernaut_present_decision"], name
    assert t["tool_call"]["arguments"]["interaction_mode"] == "full_remediation", name
    assert t["tool_call"]["arguments"]["cluster_id"] == "remote-cluster", (
        f"{name}: the pane investigate must carry fleet cluster attribution (DD-FLEET-015, kubernaut#2787)"
    )
    args = t["tool_call"]["arguments"]
    assert (args["namespace"], args["kind"], args["name"], args["api_version"]) == (ns, kind, target, "apps/v1"), (
        name, args)
    assert t["root_cause"] and t["severity"] and t["contributing_factors"] and t["workflow_id"], (
        f"{name}: typed RCA + workflow_id required (the interactive discover re-extraction builds from them)"
    )
    t_opts = t["next_tool_call"]["next_tool_call"]["arguments"]["options"]
    assert [o["name"] for o in t_opts] == ([workflow] + (alts or [])), (name, t_opts)
    assert t_opts[0]["recommended"] is True, name

# Kubernetes service-link env injection must not become the listen port.
d = docs[1]["spec"]["template"]["spec"]["containers"][0]
env = {e["name"]: e["value"] for e in d["env"]}
assert env["MOCK_LLM_HOST"] == "0.0.0.0" and env["MOCK_LLM_PORT"] == "8080", env
assert env["MOCK_LLM_CONFIG_PATH"] == "/etc/mock-llm/scenarios.yaml"
print("deployment env pinned")

# Autonomous chain with fleet cluster_id.
a = by["console_e2e_autonomous_fix"]
assert a["caller"] == "af", "the autonomous selector must stay af-gated or it can match KA requests (#514 sibling pin)"
assert a["tool_call"]["name"] == "kubernaut_remediate"
assert a["tool_call"]["arguments"]["cluster_id"] == "remote-cluster"
assert a["next_tool_call"]["arguments"]["name"] == "$from_tool:kubernaut_remediate:rr_id"

# Signal-based selectors carry registered workflow IDs.
sig = by["console_e2e_signal_statefulset"]
assert sig["signal_patterns"] == ["kubestatefulsetreplicasmismatch"]
# Scoped per phase (kubernaut@6431bfa0 scenarios/selector.go gates caller+phase):
# signal_patterns alone match ANY request whose accumulated conversation carries
# the signal name, so an unscoped selector steals KA's interactive discovery
# requests and serves a phase-illegal submit_result (#514). #520 splits each
# signal into an rca entry (legacy submit_result) and a _wf entry
# (submit_result_with_workflow, the #760 split variant KA's workflow-selection
# requests advertise) — every signal-driven selector is caller-ka and
# phase-scoped to one of the two, and every keyword-driven selector af-gated;
# either losing its gate can steal KA requests. The sweep is property-keyed on
# signal_patterns/keywords, the discriminator fields the current emitters set;
# a selector carrying NEITHER property is a loud failure below (it would fall
# outside the caller/phase sweep). The call-site-specific fields stay
# name-pinned: sig/mem for pattern, action_type, tool_call; cl for pattern,
# action_type, tool_call — the shared emitter's payload shape is pinned via sig.
for sel_name, sel in by.items():
    assert "signal_patterns" in sel or "keywords" in sel, (
        f"{sel_name}: selector carries neither discriminator; it would fall "
        "outside the caller/phase sweep (#514)"
    )
    if "signal_patterns" in sel:
        assert sel.get("caller") == "ka" and sel.get("phase") in ("rca", "workflow_discovery"), sel_name
        assert "keywords" not in sel, sel_name
    if "keywords" in sel:
        assert sel["caller"] == "af", sel_name
        assert "phase" not in sel, sel_name
# #520 split invariant: per signal pattern exactly one rca entry and one _wf
# entry, phase-correct tool names, and never the cross-phase name (the
# run 52682390733 mismatch class this issue exists to remove). The phase
# multiset is asserted per pattern, not as a global count: a broken pair
# keeps 6 entries over 3 patterns and passes the per-entry loop.
signal_entries = [s for s in by.values() if "signal_patterns" in s]
patterns = sorted(tuple(s["signal_patterns"]) for s in signal_entries)
assert len(patterns) == 6 and len(set(patterns)) == 3, patterns
by_pattern = {}
for s in signal_entries:
    by_pattern.setdefault(tuple(s["signal_patterns"]), []).append(s)
for pat, group in by_pattern.items():
    assert sorted(e.get("phase") for e in group) == ["rca", "workflow_discovery"], (
        f"{pat}: per signal pattern exactly one rca entry and one _wf entry"
    )
for s in signal_entries:
    assert s.get("match_last_only") is False, s["name"]
    if s.get("phase") == "rca":
        assert s["tool_call"]["name"] == "submit_result", s["name"]
        assert "signal_name" not in s, s["name"]
        # Per-pair payload tie: the scripted args and the typed fields must
        # carry the same content for EACH entry — a per-family-conditional
        # args drift evades any single-entry pin.
        rca_args = s["tool_call"]["arguments"]["root_cause_analysis"]
        assert (rca_args["summary"] == s["root_cause"]
                and rca_args["severity"] == s["severity"]
                and rca_args["signal_name"] == s["signal_patterns"][0]
                and rca_args["contributing_factors"] == s["contributing_factors"]
                and s["tool_call"]["arguments"]["severity"] == s["severity"]
                and s["tool_call"]["arguments"]["confidence"] == 0.95), (
            f"{s['name']}: the scripted args and the typed fields must carry "
            "the same payload — the rca entry serves the args verbatim on "
            "every matched turn while its _wf sibling's submit is rebuilt "
            "from the typed fields via analysisJSON; drift desynchronizes "
            "the split pair (a drifted args-level confidence or severity "
            "routes rca-phase submits to human review while wf stays auto)"
        )
        continue
    # From here the checks are wf-entry-only: an rca entry's own
    # removesuffix lookup returns the entry itself, so a loop-level peer
    # mirror would compare it to itself.
    assert s["name"].endswith("_wf"), s["name"]
    assert s["tool_call"]["name"] == "submit_result_with_workflow", s["name"]
    assert "arguments" not in s["tool_call"], (
        f"{s['name']}: the wf submit is rebuilt from typed fields; scripted "
        "args would leak stale payloads into the split submit (IT-MOCK-2732-009)"
    )
    assert s["signal_name"] and s["root_cause"] and s["severity"] and s["contributing_factors"], (
        f"{s['name']}: analysisJSON rebuilds the wf submit from these typed fields (kubernaut#2732)"
    )
    assert s["workflow_id"] and s["action_type"], (
        f"{s['name']}: the discovery planner keys on workflow_id/action_type"
    )
    rca_peer = by.get(s["name"].removesuffix("_wf"))
    assert rca_peer and (
        rca_peer["signal_patterns"] == s["signal_patterns"]
        and rca_peer["workflow_id"] == s["workflow_id"]
        and rca_peer["action_type"] == s["action_type"]
        and rca_peer["root_cause"] == s["root_cause"]
        and rca_peer["severity"] == s["severity"]
        and rca_peer["contributing_factors"] == s["contributing_factors"]
    ), (
        f"{s['name']}: every _wf entry must mirror its rca peer's pattern, catalog "
        "workflow, action_type and typed RCA fields — a drifted wf block makes "
        "the planner query the wrong action type ('workflow target was not "
        "returned by list_workflows')"
    )
    assert [s["signal_name"]] == s["signal_patterns"], (
        f"{s['name']}: the wf entry's signal_name must equal its own signal "
        "pattern (kubernaut#2732: analysisJSON reads cfg.SignalName)"
    )
wf = by["console_e2e_signal_statefulset_wf"]
assert wf["signal_name"] == "kubestatefulsetreplicasmismatch", wf
assert wf["workflow_id"] == "aaaaaaaa-0000-0000-0000-000000000003", wf
mem = by["console_e2e_signal_memory"]
assert mem["signal_patterns"] == ["containermemoryexhaustionpredicted"], mem
assert mem["action_type"] == "IncreaseMemoryLimits" and mem["tool_call"]["name"] == "submit_result", mem
assert sig["tool_call"]["name"] == "submit_result", "signal selectors must propose the RCA-phase tool or the trusted phase policy rejects them (~75s retry cycles)"
assert sig["root_cause"] and sig["severity"] and sig["contributing_factors"], "kubernaut#2732 selector RCA fields must be set (analysisJSON rebuilds the final submit from them)"
ap = by["console_e2e_approval"]
assert ap["root_cause"] and ap["severity"] and ap["contributing_factors"] and ap["workflow_id"], "interactive chat selectors need typed RCA + workflow_id: the interactive-session discover re-extracts the RCA from the AF conversation, which matches the chat selector, and rcaOnlyJSON builds it from these typed fields"
# Interactive investigate must carry the fleet cluster attribution: AF's
# federated scope checker has no local fallback when Fleet is enabled
# (DD-FLEET-015), so an unattributed investigate fails closed with
# missing_cluster_attribution ("scope validation unavailable",
# kubernaut#2787, run 47616757511: every fleet investigation died at RR
# creation in 6ms).
assert ap["tool_call"]["name"] == "kubernaut_investigate"
assert ap["tool_call"]["arguments"]["cluster_id"] == "remote-cluster", (
    "interactive investigate must carry cluster_id in fleet mode: "
    "an unattributed investigate fails AF's scope check before the RR exists"
)
assert "description" not in ap["tool_call"]["arguments"], (
    "the investigate arg block has no description field; cluster_id "
    "emission must not splice one in"
)
args = sig["tool_call"]["arguments"]
rca = args["root_cause_analysis"]
assert rca["summary"] and rca["severity"] and rca["causal_chain"], "the scripted submit's arguments must carry a complete RCA (served verbatim on every matched turn)"
assert "remediation_target" not in rca, "a hardcoded target fails the apiVersionValidationGate for RRs from other fixture namespaces"
assert "selected_workflow" not in args, "a workflow binding in the RCA-phase submit fails selection validation before discovery populates the session allowlist (runs 46251962141, 46477198690)"
assert "force_text" not in sig, "force_text breaks discovery turns: the three-step protocol needs tool calls (run 46420471770)"
assert sig["action_type"] == "FixStatefulSetPVC", "signal selectors must carry the workflow's real action type (the discovery planner queries list_workflows by it)"
cl = by["console_e2e_signal_crashloop"]
assert cl["signal_patterns"] == ["kubepodcrashlooping"], cl
assert cl["tool_call"]["name"] == "submit_result", cl
assert cl["action_type"] == "RollbackDeployment", "default registry crashloop is RestartDeployment (crashloop-config-fix) which no catalog workflow matches"
assert sig["workflow_id"] == "aaaaaaaa-0000-0000-0000-000000000003"

assert sorted(cfg["scenarios"]) == [
    "console_e2e_339_a", "console_e2e_339_b", "console_e2e_339_p", "console_e2e_339_q", "console_e2e_339_r", "console_e2e_339_s",
    "console_e2e_approval", "console_e2e_approval_decline",
    "console_e2e_approvals_review", "console_e2e_approvals_review_2",
    "console_e2e_audit_lifecycle", "console_e2e_full_remediation",
    "console_e2e_lifecycle", "console_e2e_signal_crashloop",
    "console_e2e_signal_crashloop_wf", "console_e2e_signal_memory",
    "console_e2e_signal_memory_wf", "console_e2e_signal_statefulset",
    "console_e2e_signal_statefulset_wf",
    "crashloop", "oomkilled",
], "scenario overrides"
for sel in ("console_e2e_signal_statefulset", "console_e2e_signal_statefulset_wf", "console_e2e_signal_memory", "console_e2e_signal_memory_wf", "console_e2e_signal_crashloop", "console_e2e_signal_crashloop_wf", "console_e2e_approval", "console_e2e_approval_decline", "console_e2e_approvals_review", "console_e2e_approvals_review_2", "console_e2e_audit_lifecycle", "console_e2e_full_remediation", "console_e2e_lifecycle", "console_e2e_339_a", "console_e2e_339_b", "console_e2e_339_p", "console_e2e_339_q", "console_e2e_339_r", "console_e2e_339_s"):
    assert cfg["scenarios"][sel]["confidence"] == 0.95, "confidence override required (respondWithSubmitToolCall rebuilds signal submits from typed fields; the #520 _wf entries need it for the rebuilt split submit; interactive chat selectors need it for the AF-conversation match)"
print("fleet manifest OK")
PY

echo "==> local-mode generation omits cluster_id"
run_deploy || fail "local-mode run exited non-zero"
if grep -q "cluster_id" "${WORK}/manifest.yaml"; then
  fail "local-mode manifest contains cluster_id"
fi

echo "==> fail-closed on unregistered workflow"
cat >"${WORK}/bin/kubectl" <<'EOF'
#!/usr/bin/env bash
exit 1
EOF
chmod +x "${WORK}/bin/kubectl"
if run_deploy; then
  fail "missing workflow registration did not fail the run"
fi
if grep -q 'workflow_id: ""' "${WORK}/manifest.yaml" 2>/dev/null; then
  fail "empty workflow_id leaked into the manifest"
fi

echo "==> --ns-suffix is required"
if PATH="${WORK}/bin:$PATH" bash "${SCRIPT_DIR}/deploy-mock-llm.sh" \
  --kubeconfig /dev/null --cluster-name c --image i \
  --image-archive "${WORK}/mock-llm.tar" >/dev/null 2>&1; then
  fail "missing --ns-suffix was accepted"
fi

echo "PASS: deploy-mock-llm.sh selector generation"
