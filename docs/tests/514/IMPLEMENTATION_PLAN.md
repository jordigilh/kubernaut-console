# #514 — scoped mock-llm signal selectors: caller/phase scope stops the interactive-request steal

Spec of record for the #514 slice. Ratified on issue #514.

## Preflight (on `fix/514-mock-llm-signal-selector-scope` @ dbadb6ac, cut from origin/main)

Root cause (issue #514, validated live on the lab cluster, reused — not re-derived here):
`deploy-mock-llm.sh`'s `emit_signal_selector` emits the signal selectors with
`signal_patterns` only. The mock service (kubernaut@6431bfa0 `scenarios/match_helpers.go`
`extractSignal`) greps `signal_name` from the accumulated conversation text, so once a
fixture's autonomous signal investigation has run on the same mock instance, the interactive
journey inherits the stored RCA and any KA request whose conversation carries the signal
name matches — any caller, any phase. The scripted `submit_result` is phase-illegal in
`workflow_discovery` (kubernaut@6431bfa0 `investigator_tools.go:397`), KA's trusted phase
policy rejects it, the session tears down, AA gets nothing, the console's 300s waits time
out (runs 52613349925, 52635981177).

Validation receipts for the fix (lab cluster helios08, prior session — carried from the
issue, not re-run here):

1. **Cross-match probe:** a KA-shaped discovery-phase request whose conversation carries
   `signal_name: KubeStatefulSetReplicasMismatch` flipped from `submit_result`
   (`console_e2e_signal_statefulset` scenario — the failure) to
   `submit_result_with_workflow` (default registry — legal) once scoped.
2. **Signal-flow regression:** a KA rca-phase submission still gets the signal scenario's
   `submit_result` with the full scripted RCA.
3. **Spec run:** zero fresh phase rejections in the KA log against the fixed cluster where
   the pre-fix run had two dead sessions.

Reference implementation: the prior session's working patch (uncommitted working-tree diff
in the `kubernaut-console-489` checkout on `fix/mock-llm-signal-selector-scope`) — consulted,
re-implemented under this loop.

## §1 Design — scope the signal selectors to the autonomous RCA moment

The signal selectors script the autonomous RCA submission and nothing else. The mock
service provides caller/phase scoping fields (kubernaut@6431bfa0 `scenarios/selector.go`
`Match` gates both); our config just does not use them. The phase vocabulary
(`"rca"`) is the upstream selector gate's own — same source as the issue's
`investigator_tools.go:397` phase-policy citation, and pinned by the carried lab-cluster
receipts (cross-match probe + signal-flow regression), not re-derived here.

**Change (one site, `emit_signal_selector`'s YAML heredoc,
`e2e/live/scripts/deploy-mock-llm.sh` ~line 290):** add

```yaml
        caller: "ka"
        phase: "rca"
```

above `signal_patterns`, with a comment stating the contract (signal_patterns alone is a
catch-all over the accumulated conversation; caller+phase restrict the match to the
KA-driven RCA moment). All three signal selectors
(`console_e2e_signal_statefulset`, `console_e2e_signal_memory`,
`console_e2e_signal_crashloop`) flow through the single emitter, so one edit scopes all
three.

No other field changes: `tool_call` stays `submit_result` (rca-phase-legal), the
arguments payload is untouched (the existing test pins its shape), `force_text` stays
unset.

## §2 Acceptance cells (extend `test-deploy-mock-llm.sh`, existing convention: plain asserts)

The suite already pins the signal selectors' generated ConfigMap
(`sig = by["console_e2e_signal_statefulset"]` block). Extend that block:

1. **Scope pin (RED pre-fix):** an explicit loop over all three signal selectors
   (`console_e2e_signal_statefulset`, `console_e2e_signal_memory`,
   `console_e2e_signal_crashloop`) asserting `sel["caller"] == "ka"` and
   `sel["phase"] == "rca"` — a loop, not the existing `sig`/`cl` variables, so the
   implementation cannot shortcut to the two selectors that already have pin blocks.
   RED is observable by running the suite at dbadb6ac + test change without the fix
   (`sel["caller"]` raises KeyError → suite exits non-zero).
2. **New pin block for `console_e2e_signal_memory`:** it has zero structural pins today
   (appears only in the overrides lists); create a block pinning its
   `signal_patterns == ["containermemoryexhaustionpredicted"]` alongside the caller/phase
   loop.
3. **Sibling sweep — the unpinned `af` gate:** `by["console_e2e_autonomous_fix"]["caller"]
   == "af"` — every keyword-based selector family carries `caller: "af"`
   (deploy-mock-llm.sh:185, 244) but the autonomous selector's gate is the one no test
   pins; the interactive selectors' gates are already pinned
   (test-deploy-mock-llm.sh:81, 105, 129, 177). This cell guards the hazard "a selector
   family that can match KA requests loses its gate."

## §3 Gates

- `shellcheck e2e/live/scripts/*.sh`
- `bash e2e/live/scripts/test-deploy-mock-llm.sh` (RED observed pre-fix, GREEN post-fix)
- OCR gate (`ocr-gate-run.sh`, then the ensemble form) before the PR is created

## §4 Residuals (carried from the issue; owner-scoped)

- The summary-render defect keeps the lane red — out of scope here; verify this fix by
  the KA log (zero fresh phase rejections), not a green run.
- KA rca-phase cross-matches from OTHER fixtures' conversations remain possible by design
  (the selector legally matches any KA rca-phase request carrying the signal name). Not
  widened beyond the validated scoping without owner authorization.
- The test pins verify the emitted YAML, not the deployed image's phase-gate behavior: a
  mock-llm image predating `phase` support (or strict-decoding on unknown keys) is
  invisible to this suite. The lab receipts cover kubernaut@6431bfa0; pinning the image
  tag/contract to that ref is beyond this slice (fresh-eyes finding 3, owner-scoped).
