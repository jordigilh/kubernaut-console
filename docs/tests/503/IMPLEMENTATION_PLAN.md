# #503 — The #497 out-of-table sibling blind casts in useChat.ts (DD / plan of record)

Closes jordigilh/kubernaut-console#503. Bounded spec; nothing else lives
here. Ratification record goes on the issue.

## Defect

Same class as #473/#497: blind `as` casts on untrusted wire payloads
(`Record<string, unknown>` per `a2a-types.ts:7,9`) feeding typed
`ChatMessage` fields and rendered surfaces — the siblings #497
deferred to this issue (its R4 carve-out), all in
`packages/ui-core/src/hooks/useChat.ts`.

## Preflight receipts (re-verified at HEAD 15b090f0 = origin/main, branch fix/503-usechat-sibling-casts)

| Site (current lines) | Cast | Feeds |
|---|---|---|
| `useChat.ts:1638` | `event.artifact.metadata?.rr_id as string \| undefined` | `updates.rrId` + `recordLiveRrId` (typed `ChatMessage.rrId`) |
| `useChat.ts:1733-1739` | whole `execution_progress` payload `dataPart.data as {current_phase; rr_name?; started_at?; completed_at?; cluster_id?}` | `rr_name`→`updates.rrId`+`recordLiveRrId`; `cluster_id`→typed `clusterId`; `current_phase`→mapped phase; `started_at`→`new Date` |
| `useChat.ts:2040-2048` | `step as VerificationStepName` / `step_status as VerificationStepStatus` / `detail as string \| undefined` | typed `VerificationStep` rendered in chat (union-typed fields never validated) |
| `useChat.ts:2187-2194` | `o.ruled_out_reason as string \| undefined`, `o.parameters as Record<string, string> \| undefined`; untyped `o.name`/`o.description`/`o.risk`/`o.workflow_id` | rendered workflow options (`updates.workflowOptions`) |
| `useChat.ts:1765`, `:1898` | `swRaw as string \| number` → `parseDuration` | `stabilizationWindow` — **TypeError crash class**: a truthy non-string/non-number reaches `value.match` (`useChat.ts:440`) and throws, killing the dispatch |
| `useChat.ts:2222-2224` | output-branch `swRaw` (untyped `any` from `JSON.parse`, no cast — same crash path) | `parseDuration` → `stabilizationWindow` — same TypeError class |

Excluded (per the issue): `ChatContainer.tsx` `approval_request_name`
(normalized by #499), internal-state/test/fetch-mock casts (out of class
per #497). The `:1838-` rr_update block and `:2128` decision
`cluster_id` are already asNullableString-normalized by #497 — verified,
no change.

## Requirements

- **R1 (REUSE):** consume `asNullableString` from
  `packages/ui-core/src/lib/wire-string.ts` for every string field
  (truthy non-string AND empty string abstain), matching the #497
  contract: typed `ChatMessage` fields never carry an unvalidated value.
- **R2 (parseDuration — the crash class, RED):** extend `parseDuration`
  to abstain on a non-string/non-number input (return 0, its existing
  invalid spelling) instead of throwing, and DELETE the three site-level
  `as string | number` / any-flow casts (subtractive: one guard replaces
  three casts). Signature widens to `(value: unknown)`.
- **R3 (execution_progress):** replace the whole-payload `as` cast with
  per-field normalization: `rr_name`/`cluster_id` via
  `asNullableString`; `current_phase` via `asNullableString` (an
  abstained/invalid phase keeps today's "remediation" default and
  non-terminal reading); `started_at` via `asNullableString` gate before
  `new Date` (parity with the rr_update pattern at `:1903`).
  `completed_at` is dead (never read) — removed with the cast.
- **R4 (verification_step):** `step` and `step_status` validate by
  membership against the AF emitter's contract
  (`pkg/apifrontend/tools/verification_step.go` +
  `BR-KA-OBSERVABILITY-002`; the OAS does not cover A2A status-update
  metadata — the kubernaut#2971 gap, receipted as a residual).
  Contract: `step` ∈ six names (`stabilization_elapsed`,
  `spec_hash_computed`, `alert_check`, `health_check`,
  `metrics_check`, `phase_transition`); `step_status` ∈ three
  (`completed` | `in_progress` | `failed` — the console union is
  already correct). `VerificationStepName` widens to the six
  contract names so the gate's post-validation narrowing is
  truthful; `STEP_LABELS` gains the two missing labels.
  A non-member abstains the whole update (today's
  `!step || !stepStatus` return). `detail` via `asNullableString ??
  undefined` — a truthy non-string reaches
  `VerificationTimer.tsx:95-97` as a JSX child today (the #473
  React-child crash class).
  `elapsed_s`/`retry_count` already typeof-guarded — verified, no
  change.
- **R5 (decision options + its artifact-branch parity sibling):**
  `o.name`/`o.description`/`o.ruled_out_reason` via
  `asNullableString ?? undefined`; `o.parameters` gated by
  `isRecord && !Array.isArray` (the a2a-status-client
  precedent); value-level typing stays the residual.
  `o.workflow_id`/`o.risk`/`o.recommended` keep their existing
  spellings. The AMENDED scope: the artifact-branch mapping
  (`:1704-1713` pre-image) joins the batch as the decision
  mapping's parity sibling (the R6 hazard-keyed sweep — fixing one
  mapping while leaving its twin identical-blind is a
  pre-committed fix-induced finding). `WorkflowOption.name`/
  `.description` widen to optional: the truthful absent-key
  spelling the render path already handles (the progressive
  schema never guaranteed them per-message).
- **R6 (post-fix sibling re-enumeration):** after each minimal fix,
  re-enumerate every field/mechanism the SAME untrusted payload feeds
  at the fixed surface, before the batch commits; sibling sweeps key
  on the HAZARD, never the finding's surface. A sibling that validates
  is receipted as examined; one that fails joins the same batch.

## Acceptance cells

Cell ID prefix `UT-CONSOLE-503-`, test home
`packages/ui-core/src/hooks/useChat.stream-arms.test.tsx` (each arm's
existing dispatch-path home).

- **UT-CONSOLE-503-001 (RED, artifact rr_id):** investigation_summary
  artifact with truthy non-string `metadata.rr_id` → `updates.rrId`
  abstains, `recordLiveRrId` not called; a valid string passes verbatim.
- **UT-CONSOLE-503-002 (RED, execution_progress):** payload with
  non-string `rr_name`/`cluster_id` → typed fields abstain; non-string
  `current_phase` keeps the remediation default; non-string
  `started_at` stamps no `verifyingStartedAt`.
- **UT-CONSOLE-503-003 (RED, stabilization_window crash):** a truthy
  object `stabilization_window` (all three sites: execution_progress,
  rr_update Verifying/Executing arm, output branch) — the dispatch does
  NOT throw and `stabilizationWindow` abstains; a valid `"30s"`/number
  parses through verbatim.
- **UT-CONSOLE-503-004 (RED, verification_step):** non-member
  `step`/`step_status` values (near-miss string AND truthy object)
  abstain the whole update; non-string `detail` abstains the field;
  valid contract pairs pass verbatim, including `metrics_check` and
  `phase_transition`.
- **UT-CONSOLE-503-005 (RED, decision options):** options with
  non-string `name`/`description`/`ruled_out_reason` abstain to
  undefined; non-record `parameters` abstains; valid values pass
  verbatim.
- **UT-CONSOLE-503-006 (no-regression):** valid wire strings pass
  through unchanged at every touched site (verbatim mapping control).

Control objectives pinned in cell comments: OWASP ASVS V5.1
(render-time input validation on untrusted payloads), SOC2 CC6.1.

## Probes

- P1 (RED receipts): cells 001–005 observed failing pre-fix — the
  TypeError at `parseDuration`'s `value.match` is the crash-class
  receipt — quoted in the GREEN commit message (commit 8dff4961:
  7 RED — 001/002/003/003b/004/005/006; 3 no-regression pins GREEN
  pre-fix — 003c/003d/004b).
- P2: full existing suites for the touched files stay green
  (3550 passed). Two stale fixtures updated to contract values
  ("retrying"→"in_progress", "checks"→"health_check" — neither was
  in the emitter vocabulary; the tests' discriminating intent is
  preserved).

## Gates

vitest (`cd packages/ui-core && pnpm exec vitest run`), repo-root
lint 0 errors, `tsc -b` zero new-error files vs the main baseline,
coverage ≥90% changed lines/branches, REFACTOR pass after GREEN,
pre-push review fan-out plus a decline-consequence census (the diff
adds abstaining guards), OCR gate loop to zero new actionable
findings, push only at zero actionable items, CodeRabbit findings
triaged on their threads after the PR opens.

## Residuals

- `o.parameters` VALUE-level typing (`Record<string, string>` values)
  is not per-key validated — a record whose values are non-strings
  passes the R5 gate. Receipted triage: the backend contract retains
  `map[string]string` (kubernaut #2575 — KA converts non-string values
  to JSON text before handoff), and the sole console consumer is
  `WorkflowCards.tsx:267` template interpolation (render-only; worst
  case a cosmetic `[object Object]`, not the crash class). The #90
  plausibility-check precedent rejects strict per-key gates for this
  payload family. Owner-arbitratable at ratification: validate
  per-value, or receipt as residual (render-only consumers).
- `o.workflow_id`/`o.risk`/`o.recommended` spellings untouched (same
  class as the #497 in-table treatment of `:1704-1713`).
- `completed_at` removal receipt: declared only inside the
  execution_progress cast (`:1736`), zero reads repo-wide (pattern
  sweep); dead shape removed with the cast per line-level economy.
  EXECUTED as ratified.
- The `parsed.rca.*` / `payload.rca.*` aggregate fields (severity,
  confidence, target, causal_chain) remain unvalidated any-flows
  feeding typed fields — examined during the R6 sweep and NOT
  joined: the artifact branch sits behind the #90 owner-precedented
  plausibility gate, and tightening either is an ADD to the
  ratified validation design (owner-gated). Candidate follow-up.
  (AMENDED after the fan-out census: the `rr_id`/`signal_name`/
  `cluster_id` STRING fields of both branches DID join the batch —
  the rr_id flow reached kubernaut_cancel via the live-set
  reference; the aggregate rca fields alone remain the follow-up.)
- `parsed.completed` truthiness on the output branch maps a truthy
  object to "complete" — comparison-only semantics, out of the
  cast class; examined, not joined.
- `epData` (DataPart.data) is dereferenced before the abstain — a
  null data part throws at the property access; pre-existing
  behavior parity, examined, not joined.
- Cell 006 is the empty-string boundary cell; the verbatim
  pass-through controls are distributed across 001/002/003d/004b/
  005 valid arms (DD wording amended to match the implementation).
- `step_status` union: CONFIRMED CORRECT as declared (three values)
  against the AF emitter constants; the earlier `pending` claim came
  from superseded #1426/#1427 proposal prose — retracted.
- OAS gap: A2A status-update event metadata (verification_step and
  siblings) is absent from the AF OpenAPI specs — kubernaut#2971.
  Source of truth for this slice is the emitter code + BR doc; when
  the OAS gap closes, the gate sets should be re-derived from it.
  In flight: kubernaut#2971 is being implemented in parallel
  (worktree ../kubernaut-2971, branch feat/2971-oas-status-sse-frames);
  at RED time re-check whether its OAS enums for step/step_status
  match the emitter sets this slice gates on, and align if they
  have landed first.
