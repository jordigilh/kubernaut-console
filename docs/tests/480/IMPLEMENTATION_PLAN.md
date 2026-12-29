# Implementation Plan: #480 live-path empty-refusal-reason naming + #454 Kind IdP guide

Bundle: one PR. #480 is a fix; #454 is documentation only (no test plan —
docs carry no code surface to discriminate).

## 1. #480 preflight (exact receipts, current origin/main @ 3196cb36)

- The issue's cited shape (`useChat.ts:1372`, "renders 'Refused: ' with a
  trailing space") is stale twice over: on current main the render sits at
  `useChat.ts:1470` (`Refused: ${parsed.refusalReason ?? "the question is
  outside the recorded as-of-terminal context."}`), and the `??` fallback
  never sees `""` because the live parser coerces it away first.
- Actual defect on current main (`packages/ui-core/src/lib/mcp-client.ts:207`):
  `refusalReason = typeof value.refusal_reason === "string" &&
  value.refusal_reason.length > 0 ? value.refusal_reason : undefined`.
  A live `refused: true` with `refusal_reason: ""` therefore renders
  **"Refused: the question is outside the recorded as-of-terminal
  context."** — a fabricated reason the record does not carry. Worse than
  blank: misnamed.
- Ruling applied (#415, `docs/tests/415/IMPLEMENTATION_PLAN.md` §1): an
  empty-string payload column is a **preserved record anomaly**, consumed
  by name — "Refused: the refusal reason is empty on the record." The
  audit-side transcript already does this (`refusalReasonEmptyOnRecord`,
  `audit-screen.tsx:341-345`); the live chat path is the residual §5.5
  sibling, filed as this issue.
- Consumer census (decline-consequence): `parseFollowupQueryResult` has
  exactly one production consumer — `useChat.ts:1457` — whose only
  `refusalReason` read is the render line. Preserving `""` cannot
  propagate anywhere else. The malformed gate (`!refused && answer ===
  undefined`) is untouched: `refusal_reason: ""` without `refused: true`
  still fails closed to malformed.

## 2. #480 design (consumption-side repair, net ~2 changed lines)

1. `mcp-client.ts:207` — presence-based preservation for `refusal_reason`:
   `typeof value.refusal_reason === "string" ? value.refusal_reason :
   undefined`. This is the ruling's preserve half on the live wire
   (repair of an existing line, not an addition; `answer` and
   `as_of_terminal` keep their length gates — the server contract rejects
   empty answers, and only `refusal_reason` carries the #415 ruled
   anomaly class).
2. `useChat.ts:1470` — the naming arm before the `??` fallback (the
   issue's candidate fix, now reachable): `parsed.refusalReason === "" ?
   "the refusal reason is empty on the record." : parsed.refusalReason ??
   "the question is outside the recorded as-of-terminal context."`.

## 3. #480 acceptance cells (UT-CONSOLE-480-; control objectives FedRAMP AU-2/AU-3, SI-10; SOC2 CC7.2; ASVS V5.1)

- `UT-CONSOLE-480-001` (RED, parser): `textResult({ refused: true,
  refusal_reason: "" })` → `{ refused: true, refusalReason: "" }` (not
  `undefined`). Defect caught: the length-gate masquerade. Fails on main.
- `UT-CONSOLE-480-002` (RED, render): a live follow-up answering
  `{ refused: true, refusal_reason: "" }` renders "Refused: the refusal
  reason is empty on the record." — never the out-of-context prose.
  Defect caught: the misnamed fallback. Fails on main.
- Regression guards (existing cells, must not flip): the AC-6 verbatim
  render cells in `ChatContainer.followup.test.tsx` (non-empty reason
  renders verbatim; composer stays enabled), the parser boundary cells in
  `mcp-client.followup.test.ts` (`answer: ""` malformed; `refusal_reason`
  without `refused` malformed; wrong-typed `refused` malformed).

## 4. #480 probes

- Pre-fix RED run of 001/002 with failure output quoted in the PR body.
- Post-fix: full `packages/ui-core` vitest, eslint 0 errors, `tsc -b`
  zero new-error files vs the main baseline, coverage ≥90% changed lines
  and branches.

## 5. #454 design (docs only)

New section in `docs/deployment.md` after "Kind Demo Deployment":
"Local/Kind deployment with an IdP" — zero-to-login guide covering:
fail-closed framing (no IdP → no user identities → no console, by
design per ADR-009); Dex deployment (static-connector ConfigMap +
Service, port 5556, `kubernaut-system`); console client registration
aligned with the ACTUAL current fixtures (`client-id: kubernaut-apifrontend`,
redirect `http://localhost:4180/oauth2/callback` per
`deploy/kind/oauth2-proxy.yaml` + `dex-client.yaml`); the Keycloak
alternative (realm import, the preflight-fleet.sh Keycloak fallback
lane); the optional kube-apiserver `--oidc-*` extraArgs path, marked
NOT a console prerequisite (console chain: oauth2-proxy → AF
`jwtProviders[].jwksURL`; apiserver is only for `kubectl` login); the
Kubernaut CR shape (`spec.console.enabled`, `spec.console.auth.*`,
`spec.apiFrontend.jwtProviders[].jwksURL`) with the empty-jwksURL
silent-failure warning (preflight-fleet.sh:254 receipt); offline_access
scope + cookie-refresh lessons (kubernaut#2945 / operator#727 — session
ExpiresOn follows the IdP token; without a refresh token long sessions
hard-expire mid-run); verification (ROPC token against Dex `/token`,
`/a2a/access` through the proxy, load `http://localhost:30418`); and the
dev-only caveats (`--cookie-secure=false`, synthetic secrets — not a
production template).

## 6. Sequencing

1. RED cells 001/002 committed observation → fix (parser + render) →
   GREEN + full suite.
2. #454 guide section.
3. Gates: eslint, `tsc -b`, targeted UT, full UT.
4. Adversarial line-trace + OCR gate loop to zero new actionable
   findings.
5. PR: "fix(#480), docs(#454): ..." with Closes #480 / Closes #454.
