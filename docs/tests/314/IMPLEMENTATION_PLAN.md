# Implementation Plan: Issue #314 — Console #199 follow-ups

Two residuals from the #199 review loop on PR #311 (branch floor 88 → 90):
the undeclared `ApprovalListItem.reviewer` emission, and the branch-cushion
budgeting note.

## Preflight findings (verified against this worktree, branch `fix/approval-list-item-reviewer-emission`, head `10b9c4a` = #338)

| Question | Finding | Evidence |
| --- | --- | --- |
| Is the `reviewer: undefined` emission load-bearing? | No. `FIXTURE_LIST` rows are built by an explicit `Object.values(FIXTURE_REVIEWS).map(...)` that never sets a `reviewer` key, so the data-state branch's `reviewer: undefined` adds a key whose value is always `undefined`. It has been present unchanged since the original fixture slice (commit `255a6a6`), i.e. it is vestigial, not a deliberate clearing of a value that can exist. | `approval-review.ts:593-606,669-674`; `git log -S "reviewer: undefined"` |
| What does the live list contract emit? | The live adapter's `mapList` emits no `reviewer` on list rows: attribution (`decided_by`) is a review-read field, and the file header records the invariant "the browser never asserts decision attribution". | `approval-live.ts:173-206`; `approval-review.ts:1-9` |
| Does anything consume a list-row `reviewer`? | No consumer in the repo reads `.reviewer` off an `ApprovalListItem` (components take `reviewer` as a prop; `ApprovalReview.reviewer` is the detail read). | repo-wide search, `ApprovalConsole`, `ApprovalsPage`, `ApprovalReviewPage` |
| Baseline health | ui-core suite green; package branches **90.23% (8183/9069)** at the #338 head — the ~59-branch cushion recorded in `vitest.config.ts` (90.74%, 7271/8013 at #311) is now only **~20 branches** (8183 − ceil(0.9 × 9069) = 8183 − 8163). The measured corpus grew ~1050 branches since #311 without the note tracking it. | `pnpm --filter @kubernaut/ui-core test`, coverage summary |
| Where is the next natural branch work? | Measured branch coverage at head: `console/screen-renderers.tsx` 50.94% (largest single deficit), `KubernautChat.tsx` 75.87%, `console/rest-client/client.ts` 76.47%, `approvals-session.ts` 84.13%, `ApprovalReviewPage.tsx` 84.77% (advisory presentation tier per audit round 2). | coverage table |

## Decisions

| # | Decision | Rationale |
| --- | --- | --- |
| D1 | **Remove** the `reviewer: undefined` emission (`{ ...item, status: ... }` only) rather than declaring `reviewer?: unknown` on `ApprovalListItem`. | The issue allows either; removal is the honest contract. The list read is not an attribution surface: the live adapter emits no reviewer on list rows, the file header says the browser never asserts decision attribution, and `ApprovalReview` is where attribution lives. Declaring the field would publish a vestigial, always-`undefined` key into the public type instead of retiring it. |
| D2 | Convert the partial/stale `it.each` cast assertion into a cast-free key-absence assertion (`expect(item && "reviewer" in item).toBe(false)`), retitle it from "clears the list reviewer" to "emits no reviewer key", and update its comment to cite #314. Also assert key absence on the raw-fallback row in the adjacent not-reviewable test. | The behavior now verified is the real contract: the list row never carries a reviewer key, in both branches (mirrored and raw fallback). No cast needed — the type is honest again. |
| D3 | Refresh the branch-cushion budgeting note in `packages/ui-core/vitest.config.ts` with measured numbers (measured at the #338 head, re-verified unchanged at the #314 branch head): 90.23% (8183/9069), ~20-branch cushion (down from ~59 at #311; corpus +~1050 branches), and name where the next natural coverage work is (`screen-renderers.tsx`, `KubernautChat.tsx`, `rest-client/client.ts`, `approvals-session.ts`, `ApprovalReviewPage.tsx`) so the floor is not raised blindly. | The note's purpose is budgeting honesty; its numbers are stale and overstate the cushion by ~3×. |
| D4 | No new tests beyond D2's assertion changes. | The it.each already verifies the business-level behavior (mirrored decision status on partial/stale reads); this change tightens the type contract and the note. Tests-for-coverage's-sake are excluded by methodology. |

## Files (production)

1. `packages/ui-core/src/lib/approval-review.ts` — D1.
2. `packages/ui-core/vitest.config.ts` — D3 (comment only).

## Files (tests)

3. `packages/ui-core/src/lib/approval-review.test.ts` — D2.

## Control objectives

The list read staying attribution-free is the same fail-closed boundary the
#163/#180 approval contract enforces (FedRAMP AU-2/AU-3-adjacent: attribution
is only what the server recorded on the review read; the console never
synthesizes or asserts it client-side). The budgeting note keeps the SA-11 /
ASVS V1.7 coverage floor a measured, deliberately-spent budget.

## Confidence

0.9 — both items are small, fully evidenced, and the baseline is green; the
only judgment call (remove vs declare) is resolved from the live adapter's
shape and the file's own header contract.
