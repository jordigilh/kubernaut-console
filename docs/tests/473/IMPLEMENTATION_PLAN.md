# #473 — Non-string investigationSummary from the approval read throws at render (DD / plan of record)

Closes jordigilh/kubernaut-console#473. Bounded spec; nothing else lives
here. Ratification record goes on the issue.

## Defect

A truthy non-string `investigationSummary` in a
`kubernaut_get_approval_request` read payload passes the blind cast at
`packages/ui-core/src/lib/approval-request-dto.ts:55` into a field typed
`string`, and `ApprovalCard.tsx` renders it as a direct JSX child
(`:172`-`174`, post-#406 fence hoist) — React throws
"Objects are not valid as a React child" and the chat surface crashes.

## Preflight receipts (current origin/main, 3196cb36)

- Cast site: `approval-request-dto.ts:55` —
  `(data.investigationSummary as string) ?? (data.investigation_summary as string) ?? undefined`.
- Crash site: `ApprovalCard.tsx:172`-`174` — the `&&` truthiness guard
  does not reject objects.
- Sibling convention (the issue's REUSE target):
  `approval-live.ts:159` `asNullableString(value: unknown): string | null`
  validates the same wire family (`approval-live.ts:626` already
  normalizes `dto.investigation_summary`).
- Contrast fields (#472's sweep, unchanged on main):
  `decision`/`decidedBy` (`:64`-`65`) render template-coerced and are
  enum-gated downstream — not in the crash class.

## Requirements

- R1 (REUSE, subtractive — home superseded by the ensemble loops): the
  wire family's string validator `asNullableString` (the issue's named
  sibling convention, `approval-live.ts:159` on main) is now exported
  from the domain-neutral `lib/wire-string.ts` (ensemble-2/3 resolution:
  extracting it from the domain module kills the cross-module coupling
  class) and consumed by `toApprovalRequest` for the string-bearing
  fields whose values feed direct JSX children in `ApprovalCard.tsx` —
  the full direct-render matrix, not just the crashing field:
  - `investigationSummary` (`:172`-`174`) — the defect;
  - `whyApprovalRequired` (`:51`) — the issue's named sweep sibling;
  - `reason` (`ApprovalCard.tsx:170`, `<p>{request.reason}</p>`) — same
    crash class, same mapping block;
  - `confidenceLevel` (`ApprovalCard.tsx:161`, direct JSX child) — same
    crash class; the `CONFIDENCE_COLORS` lookup already degrades safely,
    the render does not.
  A truthy non-string normalizes to `undefined` (or the field's
  standing default), the guarded render abstains — matching the file's
  untrusted-payload contract (ASVS render-time input validation).
- R2 (SUPERSEDED by the OCR-loop sibling sweeps, rounds 1-3 — receipts in
  the OCR results; every blind cast in the mapping is now normalized):
  the original carve-out (identity fields, the structured-cast family,
  `requiredBy`/`reviewToken`) held only until the loop's reviewers traced
  each remaining cast to the same untrusted-payload hazard. The final
  scope: EVERY mapped field normalizes — `name`/`namespace`/
  `remediationRequestName` (asNullableString + rarName fallback),
  `confidence` (Number.isFinite, 0 default), `evidenceCollected`
  (asEvidenceCollected: array-of-strings filter, empty/malformed
  abstains), `policyEvaluation` (asPolicyEvaluation: policy-name guard,
  matchedRules string filter, missing decision → the explicit-unknown
  `""` spelling), the recommended trio (asRecommendedWorkflow mapping the
  DTO family's `{ name, version }` id key per the rar-stage-3 matrix;
  asItemList projections for actions/alternatives), `requiredBy` and
  `reviewToken` (asNullableString). `decision`/`decidedBy` keep the
  #472-contrast render behavior and normalize to the abstain spelling.
- R2a (valid-wire behavior receipt, subagent line-trace): `""` is a
  well-formed string that `asNullableString` declines, so four
  previously-pass-through spellings now take their abstain/default
  path for VALID wire data: `metadata.name: ""` falls back to `rarName`
  (identity keys align with the marker ref); `reason: ""` falls through
  to the default text (no empty `<p>`); `requiredBy: ""` maps to
  now+5min (the card expires instead of a permanent NaN countdown);
  `confidenceLevel: ""` maps to `"Medium"`. All land on the
  abstain/default path — intended, receipted here.
- R3: parse-level behavior (`parseApprovalToolResult`) is untouched.

## Acceptance cells

All in a new `packages/ui-core/src/lib/approval-request-dto.test.ts`.

- UT-CONSOLE-473-001 (RED): a read payload with
  `investigationSummary: {}` (truthy non-string, both wire spellings
  probed) maps to `investigationSummary: undefined` — pre-fix the cast
  passes the object through. Control objectives: OWASP ASVS
  V5.1 (render-time input validation on untrusted payloads).
- UT-CONSOLE-473-002 (sweep, whyApprovalRequired): truthy non-string
  `whyApprovalRequired`/`why_approval_required` map to `undefined`.
- UT-CONSOLE-473-003 (sweep, reason): truthy non-string `reason` falls
  through to the standing default string — a default the render can
  always accept; and a valid string passes through verbatim.
- UT-CONSOLE-473-004 (sweep, confidenceLevel): truthy non-string
  `confidence_level` maps to the `"Medium"` default; a valid string
  passes through verbatim.
- UT-CONSOLE-473-005 (no-regression): a well-formed payload maps
  unchanged (string values verbatim, defaults intact).
- UT-CONSOLE-473-006..012 (OCR-loop grown, rounds 1-3): the R2/R2a
  expanded-scope cells — evidenceCollected boundary/mixed-spelling,
  policyEvaluation shape guards, token/decision/decidedBy abstain paths,
  confidence/requiredBy finite-parse defaults, identity-field fallbacks,
  and the recommended trio (wire `{ name, version }` shape pinned).

## Probes

- P1 (RED receipt): UT-CONSOLE-473-001 observed failing pre-fix —
  quoted in the GREEN commit message.
- P2: `ChatContainer.status-stream` / `owner-fences` suites stay green
  (parse-level consumers untouched).

## Gates

vitest (`cd packages/ui-core && pnpm exec vitest run`), repo-root
`pnpm lint` (0 errors), `pnpm exec tsc -b` (zero new-error files vs the
main baseline), coverage ≥90% changed lines/branches, REFACTOR gate per
the standing machine-verified form (Form A or Form B), OCR loop per the
standing exit.

## Residuals

- The empty-string conventions differ BY DESIGN: `decision`/`decidedBy`
  abstain to `undefined` (the consumer's pending/re-open branches key on
  presence), while `recommendedWorkflow.version`/`rationale` and
  `policyEvaluation.decision` map to the explicit-unknown `""` spelling
  (the type requires a string; the rar-stage-3 matrix renders unknown as
  explicit). Both conventions are pinned by cells; a future consumer of
  the recommended trio must treat `""` as "not supplied", never
  "recorded empty" (subagent line-trace receipt).
- Pre-existing, unchanged by this slice (subagent line-trace, named not
  folded): `isApprovalRequest` admits `name: ""`, so a live marker for it
  is stamped and later stripped on restore; `confidence` is unclamped
  (87 renders "8700%").

# Option-selection receipt (ADD path, in-loop order)

The fix ADDS one export (`asNullableString` leaves its private home).
DECLINE cannot serve — the issue mandates the normalization; the
owner-declined alternative is the crash. REUSE carries the validator
itself (the issue's suggested sibling convention); the ADD is only the
`export` keyword on an existing function, demanded by the reuse.
