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
# 25 base selectors + 18 per-cell #339 v3 fixtures (2 crashloop + 16
# statefulset), replacing the two shared a/b pane fixtures.
assert len(sels) == 43, f"expected 43 selectors, got {len(sels)}"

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
NO_WORKFLOW_COMPANIONS = {"console_e2e_signal_memory_wf_select"}
# An entry whose selector no longer exists (a fixture rename in the
# emitter) would silently pin nothing.
assert NO_WORKFLOW_COMPANIONS <= set(by), (
    f"NO_WORKFLOW_COMPANIONS names missing from the emitted set: {NO_WORKFLOW_COMPANIONS - set(by)}"
)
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
# #339 v3 (owner maximal-isolation ruling, first-run triage): per-cell
# fixture namespaces replace the two shared pane fixtures. Every M-cell
# flow crosses the case list, whose row exists only while the seeded
# case is non-terminal — the statefulset tuple shape (kv-store
# StatefulSet, approval-gated) covers all 15 M-cells plus j3b; the
# crashloop tuple shape stays ONLY on the journey legs (j1a, j3a) for
# the two-context class diversity their premise requires.
for name, ns, kind, target, workflow, alts in (
    *[
        (f"console_e2e_339_{cell}", f"console-e2e-339-{cell}-r999", "Deployment", "worker",
         "crashloop-rollback-v1", ["rollback-deployment-v1", "crashloop-rollback-risk-v1"])
        for cell in ("j1a", "j3a")
    ],
    *[
        (f"console_e2e_339_{cell}", f"console-e2e-339-{cell}-r999", "StatefulSet", "kv-store",
         "fix-statefulset-pvc-v1", None)
        for cell in ("m1", "m2", "m3", "m4a", "m4b", "m5a", "m5b", "m5c",
                     "m6", "m7", "m8a", "m8b", "m9a", "m9b", "m10",
                     "j3b", "p", "q", "r", "s")
    ],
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
# Scoped to the autonomous RCA submission (kubernaut@6431bfa0 scenarios/selector.go
# gates caller+phase): signal_patterns alone match ANY request whose accumulated
# conversation carries the signal name, so an unscoped selector steals KA's
# interactive discovery requests and serves a phase-illegal submit_result (#514).
# Every signal-driven selector is phase-gated and every keyword-driven
# selector af-gated — either losing its gate can steal KA requests.
# #520 splits the signal-driven pair per phase: the rca block keeps the
# phase-legal submit_result, and each signal gains a workflow_discovery
# companion carrying the split name that phase advertises (#760) — without
# it the workflow-selection conversation fell to the default registry after
# #514 and no workflow card ever rendered. The sweep is property-keyed on
# signal_patterns/keywords, the discriminator fields the current emitters
# set; a selector carrying NEITHER property is a loud failure below (it
# would fall outside the caller/phase sweep).
# The call-site-specific fields stay name-pinned: sig/mem for pattern,
# action_type, tool_call; cl for pattern, action_type, tool_call — the
# shared emitter's payload shape is pinned via sig.
for sel_name, sel in by.items():
    assert "signal_patterns" in sel or "keywords" in sel, (
        f"{sel_name}: selector carries neither discriminator; it would fall "
        "outside the caller/phase sweep (#514)"
    )
    if "signal_patterns" in sel:
        assert sel["caller"] == "ka", sel_name
        assert "keywords" not in sel, sel_name
        # A signal-driven selector without a phase gate steals KA requests
        # (the #514 regression) — name it instead of raising a bare KeyError.
        phase = sel.get("phase")
        assert phase in ("rca", "workflow_discovery"), (
            f"{sel_name}: signal-driven selector lost its phase gate (the #514 regression); got {phase!r}"
        )
        if phase == "workflow_discovery":
            # #525: the deliberately inert memory fixture's companion scripts
            # the CLEAN no-match instead of driving the planner into an
            # unresolvable membership search. Pinned by name
            # (NO_WORKFLOW_COMPANIONS above) so a future inert fixture must
            # extend this set consciously.
            if sel_name in NO_WORKFLOW_COMPANIONS:
                # submit_result_no_workflow is not a discovery-tool name
                # (mock-llm tool_policy.go isDiscoveryToolName), so
                # hasDiscoveryOverride stays false and the configured call
                # serves on the discovery conversation's FIRST turn; KA
                # classifies it as a clean no_matching_workflows. No
                # workflow_id/action_type by design (the fixture must not
                # depend on a catalog workflow it can never match). No
                # arguments is load-bearing: with nil args the mock
                # synthesizes the payload from the typed RootCause/Severity/
                # SignalName fields (buildToolArguments's
                # ToolSubmitResultNoWorkflow case).
                assert sel["tool_call"]["name"] == "submit_result_no_workflow", sel_name
                assert "arguments" not in sel["tool_call"], sel_name
                assert "workflow_id" not in sel and "action_type" not in sel, (
                    f"{sel_name}: the inert-fixture companion must not depend on a catalog workflow"
                )
                assert "next_tool_call" not in sel, (
                    sel_name, "a chained call would serve the planner-owned conversation the companion must end"
                )
                assert "force_text" not in sel, (
                    sel_name, "force_text breaks the discovery turns (run 46420471770): the companion is the discovery-turn selector"
                )
                assert sel["root_cause"] and sel["severity"] and sel["contributing_factors"] and sel["signal_name"], sel_name
            else:
                # #520: the workflow-selection companion must carry the split
                # name that phase advertises, plus the planner inputs
                # (list_workflows queries by action_type; the rebuilt submit
                # needs the workflow_id). No arguments is load-bearing: with a
                # nil args map the mock synthesizes the complete analysisJSON
                # payload from the typed fields on split-only requests
                # (kubernaut@5208c1e28dda, buildToolArguments); a copied-in
                # RCA argument block would shadow that synthesis.
                assert sel["tool_call"]["name"] == "submit_result_with_workflow", sel_name
                assert "arguments" not in sel["tool_call"], sel_name
                assert "next_tool_call" not in sel, (
                    sel_name, "a chained call would alter the planner-owned conversation the companion exists to serve"
                )
                assert "force_text" not in sel, (
                    sel_name, "force_text breaks the discovery turns (run 46420471770): the companion is the discovery-turn selector"
                )
                assert sel["workflow_id"] and sel["action_type"], sel_name
                assert sel["root_cause"] and sel["severity"] and sel["contributing_factors"], sel_name
        else:
            assert sel["tool_call"]["name"] == "submit_result", sel_name
    if "keywords" in sel:
        assert sel["caller"] == "af", sel_name
        assert "phase" not in sel, sel_name
mem = by["console_e2e_signal_memory"]
assert mem["signal_patterns"] == ["containermemoryexhaustionpredicted"], mem
assert mem["tool_call"]["name"] == "submit_result", mem
# The inert-fixture RCA block carries no catalog identity (#525): the
# fixture is designed to match nothing, and the mock's selector validator
# rejects an explicit-empty workflow_id.
assert "workflow_id" not in mem and "action_type" not in mem, mem
# #520: the companion pairing loop — fully derived from the emitted set,
# both directions. Forward: every rca-phase signal selector must have a
# _wf_select companion (else the workflow-selection conversation falls
# back to the default registry — the #520 defect this split exists to
# fix). Reverse: every workflow_discovery selector must be a companion
# (an orphan serves a signal whose RCA block is gone). Drifted UUID or
# action_type still serves but submits the wrong workflow — caught by
# the field-equality asserts against the RCA sibling.
# Workflow-bearing signal patterns only; the inert memory pair registers no
# catalog workflow.
EXPECTED_SIGNAL_UUIDS = {
    "kubestatefulsetreplicasmismatch": "aaaaaaaa-0000-0000-0000-000000000003",
    "kubepodcrashlooping": "aaaaaaaa-0000-0000-0000-000000000002",
}
for sel_name, sel in by.items():
    if sel.get("phase") == "rca" and "signal_patterns" in sel:
        companion_name = sel_name + "_wf_select"
        assert companion_name in by, (
            f"{sel_name}: missing its {companion_name} companion — the "
            "workflow-selection conversation falls back to the default "
            "registry (the #520 defect this split exists to fix)"
        )
    if sel.get("phase") == "workflow_discovery":
        rca_name = sel_name.removesuffix("_wf_select")
        assert sel_name.endswith("_wf_select") and rca_name in by and by[rca_name].get("phase") == "rca", (
            f"{sel_name}: orphaned companion — no rca-phase signal selector backs it"
        )
        rca_sel = by[rca_name]
        assert sel["match_last_only"] is False and rca_sel["match_last_only"] is False, (
            f"{sel_name}: the pair must keep matching after tool results join the conversation"
        )
        assert sel["signal_patterns"] == rca_sel["signal_patterns"], (
            f"{sel_name}: companion must share its signal's pattern"
        )
        if sel_name in NO_WORKFLOW_COMPANIONS:
            # The inert pair carries no catalog identity on either side: the
            # fixture can never match, and a stale workflow_id/action_type on
            # the RCA sibling would silently serve a wrong-identity payload.
            assert "workflow_id" not in rca_sel and "action_type" not in rca_sel, (
                f"{sel_name}: the inert pair's RCA sibling must stay identity-free"
            )
            for field in ("severity", "root_cause", "contributing_factors"):
                assert sel[field] == rca_sel[field], (f"{sel_name}: drifted {field}")
        else:
            pattern = sel["signal_patterns"][0]
            assert pattern in EXPECTED_SIGNAL_UUIDS, (
                f"{sel_name}: signal pattern {pattern!r} has no pinned stub UUID — extend EXPECTED_SIGNAL_UUIDS"
            )
            assert sel["workflow_id"] == rca_sel["workflow_id"] == EXPECTED_SIGNAL_UUIDS[pattern], (
                f"{sel_name}: the pair must share the signal's registered catalog workflow"
            )
            for field in ("action_type", "severity", "root_cause", "contributing_factors"):
                assert sel[field] == rca_sel[field], (f"{sel_name}: drifted {field}")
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
assert rca["summary"] and rca["severity"] and rca["causal_chain"], "the scripted submit's arguments must carry a complete RCA (the DAG serves them verbatim on first/correction turns)"
assert "remediation_target" not in rca, "a hardcoded target fails the apiVersionValidationGate for RRs from other fixture namespaces"
assert "selected_workflow" not in args, "a workflow binding in the RCA-phase submit fails selection validation before discovery populates the session allowlist (runs 46251962141, 46477198690)"
assert "force_text" not in sig, "force_text breaks discovery turns: the three-step protocol needs tool calls (run 46420471770)"
assert sig["action_type"] == "FixStatefulSetPVC", "signal selectors must carry the workflow's real action type (the discovery planner queries list_workflows by it)"
cl = by["console_e2e_signal_crashloop"]
assert cl["signal_patterns"] == ["kubepodcrashlooping"], cl
assert cl["tool_call"]["name"] == "submit_result", cl
assert cl["action_type"] == "RollbackDeployment", "default registry crashloop is RestartDeployment (crashloop-config-fix) which no catalog workflow matches"
assert sig["workflow_id"] == "aaaaaaaa-0000-0000-0000-000000000003"

assert sorted(cfg["scenarios"]) == sorted([
    *[f"console_e2e_339_{cell}" for cell in (
        "m1", "m10", "m2", "m3", "m4a", "m4b", "m5a", "m5b", "m5c", "m6",
        "m7", "m8a", "m8b", "m9a", "m9b", "j1a", "j3a", "j3b",
        "p", "q", "r", "s",
    )],
    "console_e2e_approval", "console_e2e_approval_decline",
    "console_e2e_approvals_review", "console_e2e_approvals_review_2",
    "console_e2e_audit_lifecycle", "console_e2e_full_remediation",
    "console_e2e_lifecycle", "console_e2e_signal_crashloop",
    "console_e2e_signal_crashloop_wf_select", "console_e2e_signal_memory",
    "console_e2e_signal_memory_wf_select", "console_e2e_signal_statefulset",
    "console_e2e_signal_statefulset_wf_select",
    "crashloop", "oomkilled",
]), "scenario overrides"
for sel in ("console_e2e_signal_statefulset", "console_e2e_signal_memory", "console_e2e_signal_crashloop", "console_e2e_signal_statefulset_wf_select", "console_e2e_signal_memory_wf_select", "console_e2e_signal_crashloop_wf_select", "console_e2e_approval", "console_e2e_approval_decline", "console_e2e_approvals_review", "console_e2e_approvals_review_2", "console_e2e_audit_lifecycle", "console_e2e_full_remediation", "console_e2e_lifecycle",
            *[f"console_e2e_339_{cell}" for cell in (
                "m1", "m10", "m2", "m3", "m4a", "m4b", "m5a", "m5b", "m5c",
                "m6", "m7", "m8a", "m8b", "m9a", "m9b", "j1a", "j3a", "j3b",
                "p", "q", "r", "s")]):
    assert cfg["scenarios"][sel]["confidence"] == 0.95, "confidence override required (respondWithSubmitToolCall rebuilds signal submits from typed fields; interactive chat selectors need it for the AF-conversation match)"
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
