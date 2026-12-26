# #421 — audit-screen polish: follow-up detail sweep pinning

Parent: #397 (PR #407 review tail), part of the OCR-gate round-#4 breakdown.

## Triage against origin/main (47a40fe)

| Finding | Status on main | Evidence |
|---|---|---|
| Low, audit-screen.css:63-69 — `kn-audit-followup` has no CSS rule | **Already fixed** (Grounded round-5) | `packages/ui-core/src/console/audit-screen.css:71-92` — stacked-card rule present, attribute-selector per #354 owner ruling §5-C |
| Low, audit-screen.css:63-65 — paging-note comment vs duplicate rule | **Already fixed** (OCR round-4 / Grounded round-8) | `audit-screen.css:52-64` — ONE grouped rule, comment states the shared #381 treatment; pinned by `governance-family.css.test.ts:88-93` |
| Low, audit-screen.tsx:262-263 — duplicate exchange-kind ladder | **Already fixed** (OCR round-4) | `audit-screen.tsx:243-248` single `followupExchangeKind` helper; `renderFollowupAnswer` switches on it (`audit-screen.tsx:317`) |
| Round-4 sweep: pin the new payload Fields (question/answer/contextAsOf/mcpSessionId/refusalReason/boundPrincipal/requestedRrId) with a screen-level test | **Partial — the slice of record** | Two gaps. (1) `audit-screen.test.tsx:156-190` (UT-CONSOLE-114-AUD3) pins question/answer/contextAsOf/mcpSessionId/refusalReason/followupExchangeId but the fixture supplies `boundPrincipal: "operator-b"` and `requestedRrId: "rr-42"` with **no assertions**; no test anywhere asserts the `Bound principal` / `Requested RR ID` Fields rendered at `audit-screen.tsx:131-132`. (2) The transcript section's own `Context as of` / `Follow-up session` Fields (`audit-screen.tsx:299-300`) have no screen-level pins — the only pins for those labels are on the event-detail screen (`audit-screen.test.tsx:185-186`); `followup-transcript.test.tsx:186-188` asserts only `Answer:` and refusal prose at render level |

## Scope of record (the only remaining work)

Four pinning assertions, zero production-code change: the rendering paths
exist and are exercised; only the assertions are missing, so the sweep
cannot regress silently.

1. In the existing UT-CONSOLE-114-AUD3 sweep cell
   (`audit-screen.test.tsx:156-190`): assert `Bound principal: operator-b`
   and `Requested RR ID: rr-42` (verbatim arm — the fixture keeps them
   non-empty; `followupValue` at `audit-screen.tsx:96` is the same path for
   all eight columns, already pinned for the empty-string anomaly by the
   refusal-reason arm).
2. In the existing transcript render cell
   (`followup-transcript.test.tsx:173-192`): assert the rendered
   exchange's `Context as of` and `Follow-up session` Fields (extend the
   fixture to carry `contextAsOf` and reuse its `sess-fu-1`).

## Acceptance

- Assertions pin `Bound principal: operator-b`, `Requested RR ID: rr-42`,
  and the transcript's `Context as of` / `Follow-up session` values.
- New assertions live inside the existing cells — same control objectives
  (AU-3 sanitized-but-complete attribution, SOC2 CC7.2 projection parity).
- Gates: vitest green, eslint 0 errors, `tsc -b` zero new-error files vs the
  main baseline. No a11y cells land (assertions only), so no WCAG note.

## Discriminating failure

Removing any of the four pinned Fields (`audit-screen.tsx:131-132`,
`:299-300`) must flip the new assertions RED while the existing suite stays
green — the named defect each assertion catches is the silent loss of a
payload column the adapter now preserves (#397 sweep). The
`followupValue`-to-`|| "Unknown"` regression is caught by the cell's
existing empty-string arms, not these pins (the fixture values are
non-empty; a fallback would still render them verbatim).

## Residuals

None. The three already-fixed findings carry their receipts in-code
(Grounded round-5/round-8, OCR round-4); nothing here re-flags them.
