# Implementation Plan — #173: administration and ownership read views

Worktree `feat/173-admin-read-views` from `origin/main`. Ephemeral plan; the
PR description and test evidence below are the durable record.

## 0. Preflight verdict

- The #162/#166 fixture waves landed the administration/settings fixture
  screens (`fixture-governance.tsx`) — fixture-only, unmounted in standalone.
  Production routes `administration`, `settings.console`, `settings.platform`,
  `settings.access` currently render the honest `NotLiveReadyScreen` fallback.
- Upstream surfaces (OpenAPI `apifrontend-v1.yaml` on kubernaut main, verified
  2026-12-05): **no** administration / platform-settings / access-context read
  exists. The **policy-context read is now frozen and merged**
  (kubernaut#2775 / issue #2772 / DD-AF-021, merged 2026-12-05):
  `GET /api/v1/console/policies/context`, GET-only, any query parameter ⇒ 400,
  capability `kubernaut_read_policy_context` (granted by the operator's
  `kubernaut-console-reader` role, operator PR #705), `PolicyContextPage`
  camelCase envelope with `engines[2]`, capped Rego disclosure, bounded
  evaluations with server-issued case links. #232 aligned the screen contract;
  #233 (route rename) stays open — the `policies.approval` screen ID is kept
  (documented design decision in screen-contracts.md).
- Host seam for identity: `App.tsx` verifies through
  `createSingleFlightAuthProvider` (`getUser()` ⇒ host-verified
  `KubernautUser` with non-credential `principalKey` and optional `authSession`).
  No trusted capability source exists yet (#168).

## 1. Scope decisions

| Decision | Choice | Rationale |
| --- | --- | --- |
| Policy-context live wiring | **In scope** (this PR) | Issue #173 is the umbrella for the two-engine policy context; #232 delivered the fixture alignment and explicitly flagged the live read for the #173 PR; the frozen upstream contract landed before this branch started. The policies hub's "no upstream read exists" copy is now stale and must turn into a live link. |
| Route rename `policies.approval` → `policies.context` | **Not folded in** (#233 stays open) | screen-contracts.md records the rename as an explicit follow-up owner decision touching routes/registry/e2e broadly; leave the seam, note in PR. |
| `administration` hub | Purpose-built renderer, always mounted with the administration context (access + navigate) | Screen contract: "Ownership overview distinguishing browser preferences, operator/platform config and trusted access context; read-only destinations; not credentials/role management." No server read exists or is needed for the hub itself; forbidden state when the host grants no `administration` visibility. |
| `settings.console` | Purpose-built screen rendering the host's in-memory theme preview + not-recorded notes | Contract: "Current in-memory theme preview and UTC/reduced-motion notes. Appearance change is not platform mutation." Browser-local ownership stated on-screen; no persistence claim. |
| `settings.platform` | Purpose-built screen with a host-injected `readPlatformSettings` seam; **no seam wired in standalone** — honest unavailable naming the gap | No upstream sanitized configuration read exists. The screen renders the full honest state machine when a host supplies a qualified read (operator/GitOps ownership, unknown ≠ default/healthy, no save/restart/rollback), and fail-closed unavailable otherwise. Never a fixture fallback. |
| `settings.access` | Purpose-built screen reading a host-injected `readAccessContext` seam wired in standalone to the verified auth provider | Trusted identity = host-verified principalKey/session-generation presence; display name/email/avatar rendered only as explicitly-not-identity-evidence; capabilities honestly "unknown — no trusted capability source (#168)". Distinct safe states for loading, denied (not verified), unavailable (auth dependency failure) and ready. No token/role management, no logout claim. |
| Platform writes / credential / role management | All absent; no mutating control anywhere | FedRAMP AC-6/CM-5, acceptance criterion 4. |
| Case links from policy-context evaluations | Render provenance text + navigate via the console route `/audit?case={caseId}` when `caseId` is present | inventoryLink precedent in policies-scope-page: the server-issued link is provenance; navigation stays on the one console transport, and the audit read enforces `kubernaut_get_audit_trail` independently (least-privilege direct-link behavior). |
| Persona scoping note | On-screen honesty: visibility is capability-scoped, not per-user | DD-AF-021 accepted risk (per-user scoping deferred to kubernaut#2600). |
| Transport | Same seam as #172/#173 policy-scope: `fetchFn` + AbortController deadline, `createPolicyContextRead({ getToken })` factory, Bearer when supplied, `credentials: same-origin`, `cache: no-store`, no retry/cache/fallback | Consistency with `policy-scope-read.ts`. |
| Envelope validation | Strict per-field fail-closed (consts, enums, sha256 pattern, engines exactly 2 with one `aiAnalysis` + one `signalProcessing`, threshold only on aiAnalysis, SP recentEvaluations explicit empty, ≤20 evaluations, ≤16 matched rules) | OWASP ASVS 5.4/12.5: validate all inputs; never render unvalidated server data. |

## 2. Files

**New (ui-core, `packages/ui-core/src/console/`):**
1. `policy-context-read.ts` — strict DD-AF-021 adapter + host factory.
2. `policy-context-page.tsx` — `PolicyContextScreen` (route `policies.approval`).
3. `administration-page.tsx` — `AdministrationScreen` (ownership hub).
4. `settings-screens.tsx` — `SettingsConsoleScreen`, `SettingsPlatformScreen`,
   `SettingsAccessScreen` + shared record types.
5. Tests `*.test.ts(x)` beside each.

**Modified (ui-core):**
6. `screen-renderers.tsx` — append renderers + context groups
   (`policyContext`, `administration`).
7. `policies-hub.tsx` — policy-context card becomes a live link when the host
   supplies the read; honest gap copy otherwise.
8. `screen-content.ts` — headings/readiness reasons updated for the four
   screens that now mount purpose-built renderers.
9. `index.ts` — exports.

**Modified (standalone):**
10. `App.tsx` — `createPolicyContextRead` wiring; `readAccessContext` from the
    verified auth provider (rejection-classified, fail-closed).
11. `ConsoleApp.tsx` — new props and context wiring (theme controls for the
    console-settings screen).

**e2e (`e2e/console-foundation/`):**
12. `policy-context.production.spec.ts` — fail-closed lane: routed `/api`
    503 ⇒ honest unavailable; no request without the host read is impossible
    here (the read is wired), so the lane proves fail-closed mapping and
    forbidden mapping; hub link assertion.
13. `administration.production.spec.ts` — routing/direct-link behavior, the
    three settings destinations, honest unavailable/unknown copy, no mutation
    controls anywhere.
14. `resources.production.spec.ts` — update the hub assertion (the
    "no upstream policy-context read exists" copy is replaced).

## 3. Test pyramid

- **Unit (dominant)**: adapter contract matrix (every HTTP status, every
  invalid-shape branch, invariants: no-params GET, SP empty evaluations,
  threshold placement, truncation flag, revision pattern, caseId/caseLink);
  screen state matrices (loading/ready/empty/partial/stale/unavailable/
  forbidden/missing + retry); hub link gating; renderer/context gating;
  ConsoleApp prop pass-through.
- **Integration-ish component tests** in the existing vitest jsdom lane only
  where they carry business weight (route-key guard, retry nonce).
- **e2e (few)**: production-lane fail-closed and navigation behavior only —
  the cross-stack happy paths already have the `resources.spec.ts` /
  `policy-scope.spec.ts` source-only fixture lane pattern; deployed-stack
  validation stays in the live lane (#215).
- Control objectives: AC-6 (least privilege, deny-by-default, separate
  capabilities), AU-9/read-only (no mutation surface), CM-5/CM-3 (no config
  mutation; ownership separation), ASVS 5.4 (input validation), ASVS 14.4
  (no secrets/tokens in the browser; principalKey is non-credential).

## 5. Addendum — #233 folded in (user directive, supersedes separate-PR)

The route rename `policies.approval` → `policies.context`
(`/policies/approval` → `/policies/context`) lands **on this same branch**
as its own commit, sequenced LAST (the in-flight #173 diff used the old
IDs). Multi-issue PR precedent: #224.

- Decision 1 (old URL): **hard 404** on `/policies/approval` — consistent
  with exact-match fail-closed routing and the no-silent-redirect
  precedent. Flagged in the PR for owner confirmation.
- Touch points per the #233 issue body: registry.ts screenIds, routes.ts
  pattern + sectionForScreen, screen-content.ts keys, fixture-governance
  union + governance-fixtures consumers, screen-contracts.md row,
  screen-inventory.json, governance-stage-5-fixtures.md, tests
  (routes.test.ts, fixture-governance.test.tsx, console-screens tests,
  policies-hub tests, e2e routing/production specs).
- Acceptance: no `policies.approval` remnants in production paths; old-URL
  404 explicitly tested; PR body references #173 scope and "Closes #233".

## 4. Coverage target


≥ 90% lines/branches on every new ui-core file (vitest --coverage per
package); no padding tests — each case maps to a contract fact or control
objective above.
