# Disposition Plan: PR #292 CodeRabbit findings — comment resolution

Ephemeral plan for closing out the CodeRabbit review threads on PR #292
at head `67f00d7`. Triage source: Engram issue/PR corpus recall (this
session's recall returned the PR #190 Engram-grounded CodeRabbit
fact-check and the PR #2569/#2763 per-finding inline dispositions closed
with `@coderabbitai full review` — the same pattern this plan follows).

## 1. Thread state (GitHub, fetched fresh)

| # | Finding | Severity | Thread state | Fixed in |
| --- | --- | --- | --- | --- |
| T1 | Transcript lineage (investigations-page.tsx:569) — mixed-case history could present under a single-case binding | **Major** | **UNRESOLVED** (never replied) | `a8d3ffb` + `67f00d7` |
| T2 | Binding without `scope` throws instead of fail-closed (chat-surface.tsx:182) | Minor | auto-resolved, no reply on record | `a8d3ffb` |
| T3 | First send closes the gate / transcript vanishes (chat-surface.tsx:198) | Minor | auto-resolved, no reply on record | `a8d3ffb` |
| T4 | `Presenter` exposed pre-verified-source (KubernautChat.tsx:559) | Minor | auto-resolved, no reply on record | `a8d3ffb` |
| T5 | Standalone activation claim overclaims "no console reissue" (implementation-readiness.md:269) | Minor | auto-resolved, no reply on record | `a8d3ffb` |

## 2. Per-thread action record (to be verified against HEAD before replying)

| Thread | Action taken | Tests/evidence | Inline reply |
| --- | --- | --- | --- |
| T1 | The conversation snapshot now carries the transcript's live-case lineage (`rrIds` from `ChatConversation.isLiveRrId`, newly exposed on the owner's returned shape); `matchesLiveConversation` requires EVERY live rrId in the retained history to equal the binding's case — mixed A-then-B transcripts never present under either case. The canonical chat history is never cleared. The snapshot producer bug this surfaced (`isLiveRrId` never returned by `useChatOwner` — crashed the owner layer on the first populated transcript in CI) is fixed in `67f00d7`. | UT-CONSOLE-238-115b (mixed-case → distinct honest line, no presenter); IT-CONSOLE-238-161 (real `investigation_summary` stream through the real owner — fails on pre-fix code via the ChatOwnerBoundary degradation); full validation battery incl. the CI-mirrored e2e lanes | Reply + resolve |
| T2 | `bindingQualifiesRoute` now guards a missing/`null` `scope` object and fails closed (no render-time `TypeError` from the slot predicate); scope fields checked via the guarded reference. | UT-CONSOLE-238-B01c (missing and null `scope` → `false`) | Reply |
| T3 | `matchesLiveConversation` now qualifies a transcript with NO live case yet (fresh, first-send window before the live rrId resolves, or case-less Q&A): no case-scoped content can leak. Once a case engages, the lineage rule (T1) applies. The distinct "bound to a different case" line triggers only on actual other-case content in the transcript. | UT-CONSOLE-238-115c (non-empty, rrId unresolved → presenter mounts, no wrong honest-line) | Reply |
| T4 | The surface's `Presenter` and reported `phase` are gated on the full owner-ready condition (phase ready ∧ live lifecycle ∧ verified source matches provider/backendUrl — the same condition the children-branch uses); the ready-but-unbound transient now reports the loading surface, identical to the children-less path semantics. | UT-CONSOLE-238-K08 (provider swap mid-ready → no presenter, loading surface, no boundary error) | Reply |
| T5 | Corrected in all three places: the readiness amendment, the stage-4 matrix paragraph, and the CHANGELOG — opening the deployed gate requires #184 qualification PLUS standalone host wiring (`App.tsx` binding input) and a release; "no console reissue" applies only to hosts already supplying `workspaceConversation`. | Doc diff; cited `App.tsx` facts unchanged | Reply |

## 3. Reply strategy (repo precedent: PRs #190/#2569/#2763)

1. One inline reply per thread, terse, factual: the action, the commit,
   the test that pins it. No restating the finding back to the bot.
2. Resolve T1's thread (the only unresolved one) after replying.
3. One consolidated summary comment listing the per-finding dispositions
   and the CI-loop postmortem (the `isLiveRrId` owner-layer crash found
   by the standalone e2e lane, fixed and regression-pinned in
   `67f00d7`), then `@coderabbitai full review`. **Accuracy guard:** the
   summary must explicitly note that CodeRabbit's own incremental review
   of the fix commits has NOT yet run (rate-limited at `94f331`; its
   last run predates the fixes) — nothing may imply CodeRabbit validated
   them; the `@coderabbitai full review` request IS the invitation for
   that validation on the final head.

## 4. Verification before/at implementation

- Ground-truth check: every §2 action claim re-verified line-level
  against HEAD (`git diff origin/main...HEAD`) before any reply is
  posted — Engram-grounded fact-check discipline per the PR #190
  precedent.
- Full battery re-run only if any CODE file changes — the disposition
  itself is docs-only; `67f00d7`'s code state is already validated green
  by CI (loop postmortem in §2/§5), so doc-only commits add nothing to
  re-verify.
- The plan doc itself lands with the disposition (§7 of this plan
  points to the #238 plan's record; this file is the record).

## 5. Exact reply bodies (posted after the review loop; the commit hashes and claims they contain are part of this review's scope)

**T1 (inline, `investigations-page.tsx:569`):**
> Addressed. The conversation snapshot now carries the transcript's live-case lineage (`rrIds`, derived via the owner's `isLiveRrId` — newly exposed on `useChatOwner`'s returned shape in `67f00d7`), and `matchesLiveConversation` requires every live rrId in the retained history to equal the binding's case: a mixed A-then-B transcript never presents under either case (UT-CONSOLE-238-115b). The canonical chat history is never cleared — only the presentation gates. Adopting this surfaced that `isLiveRrId` was never returned by `useChatOwner`, crashing the owner layer on the first populated transcript in the standalone e2e lane; fixed in `67f00d7` with a real-stream regression (IT-CONSOLE-238-161, which fails on the pre-fix code via the `ChatOwnerBoundary` degradation). Commits: `a8d3ffb`, `67f00d7`.

**T2 (inline, `chat-surface.tsx:182`):**
> Addressed. `bindingQualifiesRoute` now guards a missing or null `scope` object and fails closed — no render-time `TypeError` from the slot predicate (UT-CONSOLE-238-B01c: missing and null `scope` → `false`). Commit: `a8d3ffb`.

**T3 (inline, `chat-surface.tsx:198`):**
> Addressed by a rule change: a transcript with no live case yet (fresh, the first-send window before the live rrId resolves, or case-less Q&A) has no case-scoped content that can leak and now presents; once a case engages, the live-case lineage of the retained history decides (see the reply on the transcript-lineage thread). The "bound to a different case" line now triggers only on actual other-case content in the transcript (UT-CONSOLE-238-115c). Commit: `a8d3ffb`.

**T4 (inline, `KubernautChat.tsx:559`):**
> Addressed. The surface's `Presenter` and reported `phase` are now gated on the full owner-ready condition (phase ready ∧ live lifecycle ∧ verified source matches provider/backendUrl — the same condition the children branch uses); the ready-but-unbound transient reports the loading surface, identical to the children-less path (UT-CONSOLE-238-K08: a provider swap mid-ready yields no presenter, a loading slot, and no boundary error). Commit: `a8d3ffb`.

**T5 (inline, `implementation-readiness.md:269`):**
> Addressed. The readiness amendment, the stage-4 matrix paragraph, and the CHANGELOG now all state that opening the deployed gate requires #184 qualification plus standalone host wiring (`App.tsx` binding input) and a release; "no console reissue" applies only to hosts already supplying `workspaceConversation`. Commit: `a8d3ffb`.

**Summary comment (PR-level):**
> CodeRabbit disposition for the five review threads — one per inline reply: (1) transcript lineage: `rrIds` lineage gate + `isLiveRrId` exposure, mixed-case never presents, history preserved (`a8d3ffb`, `67f00d7`); (2) fail-closed malformed `scope` (`a8d3ffb`); (3) no-live-case transcripts present, no mid-send vanish (`a8d3ffb`); (4) owner-ready gates `Presenter` + reported phase, transient reports loading (`a8d3ffb`); (5) activation-claim docs corrected in all three places (`a8d3ffb`).
>
> Post-implementation CI note: the standalone e2e lane exposed that the lineage snapshot crashed the owner layer on the first populated transcript (`isLiveRrId` was destructured but never returned by `useChatOwner`); fixed in `67f00d7` with IT-CONSOLE-238-161 streaming a real `investigation_summary` through the real owner — it fails on the pre-fix code. All CI checks green on `67f00d7` (build, build-and-test, e2e, live-lane-scripts, resolve-image, security-scan (Trivy), visual).
>
> Note: CodeRabbit's incremental review of `a8d3ffb`/`67f00d7` has not run (free-tier limit; its last review predates these commits). @coderabbitai full review

## 6. Expected end state

All five threads carry replies, T1 resolved, one summary comment +
`@coderabbitai full review`, CI green on the final head, PR awaiting
human approval only.

## 7. CI loop 2 disposition (docs commit c5e58a8)

The docs-only disposition commit re-rolled the CI dice and exposed a
genuine test flake, not a docs regression: UT-CONSOLE-238-114 read the
`presenterMounts` effect counter synchronously after `findByTestId`, but
passive effects can lag the commit on slower runners — the DOM count
assertion passed while the counter still read 0. Fixed by awaiting the
counter (`waitFor`); the file is stable across 5 consecutive local runs
and the full battery re-ran green on the code change (forced build, all
suites, lint, both mocked e2e lanes) per §4's battery rule.

## 8. Record pointer

The main plan (`WORKSPACE_CONVERSATION_IMPLEMENTATION_PLAN.md`) references
this file once the replies land (added in the same commit as the
replies).
