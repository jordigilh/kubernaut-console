# #496 — #480-surface ensemble tail: whitespace-only refusal reason + followup-test duplication findings

Spec of record for the #496 slice. Ratified on issue #496.

## Preflight (on `fix/496-refusal-ensemble-tail` @ d16a5940, cut from origin/main post-#499)

**Finding 1 [LOW/bug] — REPRODUCES.** `refusalText()` (`followup-transcript.ts:53-57`) treats
only the exact `""` as the empty anomaly and `undefined` as absent; a whitespace-only reason
(`" "`) passes both checks and renders `Refused: ` — the dangling-prefix defect class #480 set
out to fix. Both surfaces consume the single home (`useChat.ts:1474` live, `audit-screen.tsx:343`
audit), so the defect is shared.

**Findings 2 & 3 [LOW/maintainability] — FACT-REFUTED at HEAD.** The findings name the
refusal-ladder cells' repeated ~20-line drive-to-refusal sequence (verbatim test,
`UT-CONSOLE-480-002`, `UT-CONSOLE-480-003`, and the pre-existing sibling). At d16a5940 all
four cells ride the shared `driveRefusedFollowup()` driver
(`ChatContainer.followup.test.tsx:752`) — the exact extraction the findings demand was landed
by PR #498's refactor commits `4a881387` ("deduplicate the refusal-ladder cells onto
driveRefusedFollowup()") and `6693807b` ("convert the sibling refusal cells onto
driveRefusedFollowup()"), which post-date the #494 ensemble's base. Verified against
`3196cb36` (pre-#498), where the duplication exists as described. Disposition: fact-refutation
(#498's refactor commits are the receipt); no code work in this slice. The live-path cell added
below reuses that driver, which is the finding's demanded end-state.

## §1 Design — the trim-aware empty-anomaly arm (finding 1)

The owner-ruling surface (ratified on the issue thread, issuecomment-8187558183): the prior
empty-refusal slice's disposition list item 1 (merged at d8eebe96) states
"whitespace-only `refusal_reason` renders verbatim — the #415 plan §1 names whitespace-only
values as server-owned text." This slice's finding 1 supersedes that disposition for the
refusal-reason RENDER: a whitespace-only reason renders as `Refused: ` — the dangling prefix —
so it joins the `""` anomaly arm at render. The #415 whitespace-as-server-owned-text ruling
REMAINS for every other field it governs (question text, exchange id, and the mcp-client
parser's preservation — `UT-CONSOLE-480-004`'s pin that `" "` is parsed through as text is
untouched). The prior slice's empty-refusal naming convention is reused verbatim, no new
convention: the message stays `"Refused: the refusal reason is empty on the record."`

**Change (one site, the ladder's single home):**

```ts
export function refusalText(refusalReason: string | undefined): string {
  if (refusalReason !== undefined && refusalReason.trim() === "")
    return "Refused: the refusal reason is empty on the record.";
  if (refusalReason === undefined)
    return "Refused: the question is outside the recorded as-of-terminal context.";
  return `Refused: ${refusalReason}`;
}
```

- Exact-`""` falls into the trim-aware arm (same message as #498 — no behavior change for
  the `""` or absent arms).
- A whitespace-only reason (`" "`, `"\t\n"`) renders the anomaly by name, never the dangling
  prefix.
- A reason with any non-whitespace content renders verbatim, unchanged.
- **Amendment (ensemble round 4, 3-cluster parity pass):** the transcript projection's
  `refusalReasonEmptyOnRecord` flag is TRIM-AWARE in lockstep with the render arm
  (`resolvedReason.trim() === ""`), superseding this plan's original ""-only pin — the flag
  and refusalText share one emptiness rule so the flag can never contradict the rendered
  prose. The rendered behavior is identical either way (the flag's sole consumer routes
  through refusalText); the answer arm's `answerEmptyOnRecord` keeps its pre-existing
  undefined-or-`""` semantics (residual 5.3).

## §2 Acceptance cells

| Cell | File | Discriminates |
|---|---|---|
| `UT-CONSOLE-496-001` | `followup-transcript.test.tsx` | `refusalText(" ")` / `("\t\n")` → the empty-on-the-record prose; `" x "` stays verbatim; `undefined` stays the fallback. RED on main: `" "` renders `Refused: `. |
| `UT-CONSOLE-496-002` | `ChatContainer.followup.test.tsx` (live path, via `driveRefusedFollowup`) | parser preserves `" "` → live chat renders the anomaly prose, absent-fallback forbidden. RED on main. |

Control objectives: FedRAMP AU-2/AU-3 (refusals render as refusals, reconstructable),
SI-10 (information-input validation at the display boundary); OWASP ASVS V5.1.
Reuse before add: 496-002 rides the existing `driveRefusedFollowup()` driver (finding 2's
end-state); no new harness code.

## §3 Gates

vitest full ui-core suite green; eslint 0 errors; `tsc -b` zero new-error files vs main
baseline; coverage ≥90% changed lines/branches (the changed condition is exercised both ways
by 496-001/002 and the pre-existing 480-002/003 cells); REFACTOR gate Form B (null receipt —
no batch-grown methods); OCR gate loop to zero new actionable findings (ensemble form), then
preemption/fixture passes; PR `Closes #496`; owner merges.

## §4 Residuals

None new. The prior slice's disposition 1 is superseded per §1 (owner ratified on the issue
thread, issuecomment-8187558183, 2026-12-29). Findings 2/3 closed by fact-refutation (§ Preflight).

`refusalReasonEmptyOnRecord` is a projection-side data-model marker, render-inert by design
(owner-acked 2026-12-29): the render arms key on `isTrimEmptyReason` directly, and the flag
documents the anomaly in the exported `FollowupExchange` API; its consumers are the API and
the pinning cells.
