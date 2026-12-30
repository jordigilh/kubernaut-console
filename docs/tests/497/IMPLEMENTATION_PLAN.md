# #497 — Sweep the remaining untrusted-wire blind casts (DD / plan of record)

Closes jordigilh/kubernaut-console#497. Bounded spec; nothing else lives
here. Ratification record goes on the issue.

## Defect

Blind `as string` / `as string[]` casts on untrusted wire payloads
(`event.metadata`, `statusMetadata`, JSON-RPC error `data`, artifact
metadata) feed typed `ChatMessage` fields and render surfaces. A truthy
non-string passes the cast at runtime: template interpolation renders
`[object Object]`, `new Date(object)` stamps NaN, and JSX-rendered fields
reach the React-child crash class (#473's family).

## Preflight receipts (rebased HEAD 24b102a3 = origin/main d16a5940 + this slice's doc commits; branch rebased onto main at owner request, unpushed, no force-push)

### Live blind casts — in scope

| Site (current lines) | Cast | Feeds |
|---|---|---|
| `ChatContainer.tsx:269-281` | `statusMetadata?.{alert_name,signal_name,namespace,target_namespace,target,resource,cluster_id} as string \| undefined` (7 casts) | chat-surface display fields |
| `ChatContainer.tsx:882-884` | `meta.{kind,target,resource,alert_name,signal_name}` → `buildDeferredContext` target/resource/alert_name | next-session deferred context |
| `useChat.ts:1832-1834` | `event.metadata.{alert_name,namespace,cluster_id} as string` → `rrUpdate` | typed `ChatMessage` fields |
| `useChat.ts:1837-1838` | `event.metadata.{kind,target}` → `formatResourceDisplay` | `ChatMessage.resource` |
| `useChat.ts:1857` | `phaseMap[event.metadata.phase as string]` | `ChatMessage.phase` |
| `useChat.ts:1866-1868` | `event.metadata.started_at as string` → `new Date` | `verifyingStartedAt` (NaN stamp path) |
| `useChat.ts:2069-2071` | `event.metadata.cluster_id as string` → decision `updates.clusterId` | typed `ChatMessage` field |
| `a2a-client.ts:208` | `data?.error as string` → `detail` | auth-rejection / transient detection + error text |
| `PhaseIndicator.tsx:71-74` | `metadata.{ea_phase,stabilization_deadline,started_at} as string \| undefined` | rendered sub-status string |

All `event.metadata` / `statusMetadata` sources are
`Record<string, unknown> | undefined` (`a2a-types.ts:10`,
`useRRStatus.ts:14`) — the casts are the only "validation".

### Already guarded on main — verified, NO change (the issue's table rows are stale for these)

- `policy-scope-read.ts:339` — `body.state` typeof-validated at `:307`;
  `:164` matchedRules element-validated at `:158-163` (guards date to the
  file's #224 origin commit; not a recent merge).
- `policy-context-read.ts:349` — validated at `:331`; `:179` validated at
  `:169-174`.
- `executions-read.ts:591-592` — `validOptionalDate` gate at `:559`
  (string + RFC3339, fail-closed).
- `execution-history-read.ts:1129` — inline `typeof body.message === "string"`
  at `:1128`.
- `workflows-read.ts:110` — `typeof actionType.description !== "string"`
  fail-closed at `:109`.

These are post-validation narrowing casts, not blind casts; the defect
class cannot fire there. Churn-free by line-level economy.

## Requirements

- R1 (REUSE): consume `asNullableString` from
  `packages/ui-core/src/lib/wire-string.ts` — the validator the issue
  names. **Post-merge note:** PR #499 merged (d16a5940) BEFORE
  ratification, so `wire-string.ts` now ships on main and this branch
  imports it directly — the original "carry the file verbatim from
  pr-499" decision is resolved by the merge (superseded, no action).
- R2: every in-scope site normalizes — a truthy non-string AND an empty
  string abstain to the field's default/undefined spelling. `a2a-client`
  abstains `detail` to `""` (its standing falsy spelling); the
  auth-rejection and transient regexes then test the envelope message
  only, exactly as they do today for an absent `detail`.
- R2a (cell dispositions, discovered during RED):
  - UT-CONSOLE-497-002 (deferred context) — **no cell**: the terminal
    deferred-context stash has NO live consumer post-#397 (the follow-up
    branch skips the pendingContext merge by design,
    `useChat.ts:1327-1335`; a remount mints a fresh in-memory page
    session, `ChatContainer.tsx:2359`; `clearHistory` wipes the stash).
    The `:882-884` casts are normalized for invariant uniformity per the
    ratified plan; forcing a cell would pin internal state (synthetic —
    forbidden). The dead stash is an owner-visible finding on the PR.
  - UT-CONSOLE-497-005 (a2a-client) — **guard cells, not RED**: the
    pre-fix cast has no reachable behavioral delta (the appended
    "[object Object]" never matches the auth/transient vocabulary, and
    the `msg || detail` fallback is unreachable with a falsy `msg`
    because the match itself requires the keyword in `msg`). The fix is
    invariant uniformity; the cells pin the valid-string pass-through
    and the abstain path against regressions.
- R3 (N/A, receipted): the matchedRules array-of-strings filter — both
  matchedRules sites are already element-validated (preflight); no
  filter is added where validation exists.
- R4 (decline-first default): same-class siblings NOT in the issue's
  table route to a follow-up issue, one line each, no owner ping needed
  beyond this plan's ratification:
  - `useChat.ts:1618` (artifact `rr_id`), `:1713-1741` (execution_progress
    payload cast), `:1981-1988` (verification_step step/detail),
    `:2126-2134` (decision options mapping), `:1745`/`:1863`
    (`swRaw as string | number`), and `:2171` (output-branch `swRaw`,
    added by the OCR round-1 sibling sweep).
  - `ChatContainer.tsx` `approval_request_name` casts are GONE — #499
    merged and normalized them; verified absent at the merged HEAD.
  - AMENDED in-loop (owner ack, round-3 escalation, "ok to round 4"):
    `a2a-status-client.ts:~132` — the status-stream error envelope
    (`parsed.error as {code; message}`) is normalized in this slice with
    the same subtractive `asNullableString` reuse as its streamA2A
    twin; it is NOT part of the #503 carve-out.
- R5 (AMENDED in-loop — the a2a-status-client full-envelope sweep and
  adjacent hardening, each owner-acked at its escalation checkpoint or
  covered by the standing >90% continuation):
  - The `status/closing` params: `reason` abstains to `""`; `reconnect`
    strict-boolean abstains to false (complete). Owner disposition
    requested: the Go backend marshals real booleans — the non-boolean
    near-miss shapes are unreachable on the wire.
  - The `status/update` metadata: `isRecord && !Array.isArray` guard;
    `final` strict-boolean (same backend-contract disposition).
  - A non-record frame abstains to `"continue"` (long-lived
    subscription semantics — deliberately asymmetric with streamA2A's
    single-response fatal).
  - `StatusStreamError.code` widened to `number | undefined` (no
    production consumer reads it; tests pin the abstain).
  - The error-envelope auth probe includes the nested `data.error`
    detail (`${msg} ${detail}`) — parity with the streamA2A twin
    (ensemble-5 finding).
- R6 (AMENDED in-loop): the transient probe reads `${msg} ${detail}` —
  separator parity with the auth probe (its standing spelling since
  pre-#497); R2's "exactly as they do today" wording is superseded for
  the transient probe. The split-phrase classification is intended
  (pinned by UT-CONSOLE-497-005k).
- R7 (AMENDED in-loop): `Object.hasOwn` own-property guards on
  `phaseMap` (useChat) and `PHASE_MAP` (ChatContainer x3) — the
  prototype-chain near-miss keys ("toString", "__proto__") previously
  stamped inherited truthy garbage into typed phase fields; the same
  hazard class the rr_update fix closes. Pinned by UT-CONSOLE-497-003d
  and 008.

## Acceptance cells

Cell ID prefix `UT-CONSOLE-497-`, in each file's existing test home:
`ChatContainer.status-stream.test.tsx`, `useChat.stream-arms.test.tsx`
(+ `useChat.integration.test.ts` where the arm lives there),
`a2a-client.test.ts`, `PhaseIndicator.test.tsx`.

- UT-CONSOLE-497-001 (RED, ChatContainer display fallbacks): a status
  event whose metadata carries truthy non-string
  `alert_name`/`namespace`/`target`/`cluster_id` — the derived display
  values abstain (undefined), never the object; a valid string passes
  verbatim. Control objectives: OWASP ASVS V5.1 (render-time input
  validation on untrusted payloads).
- UT-CONSOLE-497-002 (ChatContainer terminal deferred context): terminal
  phase with non-string `meta.kind/target/resource/alert_name` →
  `buildDeferredContext` receives the abstain spelling.
- UT-CONSOLE-497-003 (RED, useChat rr_update): `rr_update` metadata with
  non-string `alert_name`/`namespace`/`cluster_id`/`kind`/`target` →
  `rrUpdate` fields abstain; non-string `phase` maps to
  `"investigation"` (the standing default); non-string `started_at`
  stamps no `verifyingStartedAt`.
- UT-CONSOLE-497-004 (useChat decision): decision event with non-string
  `cluster_id` → `updates.clusterId` abstains.
- UT-CONSOLE-497-005 (a2a-client): JSON-RPC error with
  `data.error: {}` → auth/transient tests see no detail text (abstain
  `""`); a valid string detail passes into the rejection/transient
  regexes verbatim.
- UT-CONSOLE-497-006 (PhaseIndicator): `verifying` phase with non-string
  `ea_phase` (and non-string `stabilization_deadline`/`started_at`) →
  sub-status falls back to the elapsed string; valid strings render the
  `ea_phase · elapsed / total` form.
- UT-CONSOLE-497-007 (no-regression): valid wire strings pass through
  unchanged at every touched site (verbatim mapping).

## Probes

- P1 (RED receipts): UT-CONSOLE-497-001/-003/-005/-006 observed failing
  pre-fix (the objects/NaN stamp through today) — quoted in the GREEN
  commit message.
- P2: full existing suites for the four touched files stay green.

## Gates

vitest (`cd packages/ui-core && pnpm exec vitest run`), repo-root
`pnpm lint` (0 errors), `pnpm exec tsc -b` (zero new-error files vs the
main baseline), coverage ≥90% changed lines/branches, REFACTOR gate per
the standing machine-verified form, OCR gate loop to the standing exit,
push only at zero actionable items.

## Residuals

- R4's follow-up issue holds the out-of-table siblings (decline-first,
  receipted).
- Merge note superseded by the owner-requested rebase: this branch now
  sits linearly on d16a5940 (PR #499's changes carried; branch unpushed,
  rebase involves no force-push). All in-scope sites re-verified
  unchanged at the rebased HEAD; the three `approval_request_name`
  casts are gone (normalized by #499).
