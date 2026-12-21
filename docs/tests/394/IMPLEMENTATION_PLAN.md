# Implementation Plan: #394 §7/§8 — the two merge-gate architecture Minors

> v1 (2026-12-20), against main `a0befdb` (post-#392/#393 merges), branch
> `fix/394-armed-draft-minors`. Findings of record: issue #394 comment 7892044431
> (owner disposition: track here, disposition at the merge gate — the gate has
> passed; this slice fixes both). Ratification: issue #394.

## §7 (Minor · security · inferred) — stale workspace verdict on same-route revalidation

**Issue field (verbatim):** "InvestigationsPage owns the workspace verdict, but the host can admit a pane after that verdict stops being current: on a same-route revalidation that preserves the chat lifecycle, the page clears its read but leaves an ARMED intent unchanged while loading; the host can consume it (patience timer or another pane resolving) before the fresh read returns forbidden/unverified/terminal. Fix shape: demote armed→requested when the workspace read returns to loading (the same reset mechanism as route departure — an armed verdict is only valid while the read that armed it stays settled). Deeper variant (bind approval to the read generation through claim and attachment) covers the post-claim leave/return-during-admission leg too. Current mitigations: denied reads still withhold the presenter; the open only seeds a draft; route-departure demotion (r4994031548, e056fc9) covers the leave-and-return shape."

**Verification against main:** confirmed. The settle effect (investigations-page.tsx:357-390) early-returns on BOTH loading legs — `read === null` (:363) and `caseRead === null` (:370) — leaving an armed intent armed through a same-route revalidation (retryNonce refetch; principal-change refetch; both reset `live` to `{request, read: null, caseRead: null}`). The host's consumption effect requires `status === "armed"` and can fire in that window (patience timer, unresolved-set flip, rrId report). The bridge already carries the demotion primitive: `resetWorkspaceOpen` (chat-surface-route-bridge.tsx:140-146; armed→requested, token/ownerScope preserved, idempotent) — currently wired ONLY to route departure (InvestigationChatHost.tsx:1051-1056 via `onResetWorkspaceOpen`).

**Fix:** in the settle effect, both loading legs demote instead of plain-return:
```ts
if (read === null) { if (intent.status === "armed") routeBridge.resetWorkspaceOpen(intent.rrId); return; }
if (caseRead === null) { if (intent.status === "armed") routeBridge.resetWorkspaceOpen(intent.rrId); return; }
```
The settle effect's deps already include `live` and `routeBridge`; the re-arm follows when the fresh read re-settles verified/non-terminal/qualified; the drop follows otherwise. AC-12 holds: an armed verdict is only valid while the read that armed it stays settled.

**Deeper variant — disposition: RESIDUAL (recommend accept).** The post-claim leave/return-during-admission leg keeps the existing mitigations the finding names (denied reads withhold the presenter; the open only seeds a draft; route-departure demotion covers leave/return). The finding itself classes the variant as "deeper", not required. Owner accepts or escalates at review.

**RED cell (UT-CONSOLE-394-01, investigations-page.test.tsx):** arm the intent from a verified read; rerender with a service whose workspace AND case reads are deferred (in-flight) → the intent demotes to `requested` (pre-fix: stays `armed`); then settle the case read TERMINAL (workspace verified Active session) → intent DROPS, never re-arms (pre-fix: the armed window allowed consumption; the cell asserts both the demotion and the terminal drop). Control objective: AC-12 (the auto-open fires only on an available, authorized, verified read that is still settled).

## §8 (Minor · reliability · inferred) — reverse-order attach discards a newer pane's unsent draft

**Issue field (verbatim):** "After the host claims a list intent, the workspace's explicit Open-in-panel action can attach FIRST; when the older automatic open's commit lands afterward, the D4b supersede loop can close the NEWER unresolved pane and replace its attachment — the emptiness check protects sent/restored content but not a typed draft. Fix shape: make attachment replacement/cleanup conditional on the initiating action being NEWER than the attachment it would replace — requires threading the originating record's recordedAt into the pendingRouteAttach entries (currently bare paneIds), rippling through ~8 consumer sites. Merge-base note: the same commit-order behavior existed for overlapping explicit opens; #392 adds the competing automatic open."

**Verification against main:** confirmed. `pendingRouteAttach` is `Record<string, string>` (InvestigationChatHost.tsx:210, mirror :698-699). The D4b loop (:943-983) reads the incumbent (`justAttached[route] ?? pendingRouteAttachRef.current[route]`, :962) and — if it passes the emptiness guard (:963-977, which explicitly excludes a typed draft; the draft residual at :959-961 is owner-ratified for explicit-vs-explicit) — CLOSES it (:979) and overwrites the attach (:981) whenever the older record commits later. The initiator's `recordedAt` (entry-time intent stamp, :917-918) is already on the record; the attach entries just don't carry it.

**Fix — newest-initiating-action-wins:** `pendingRouteAttach` entries become `{ paneId: string; recordedAt: number }`. The write at :981 stamps `record.recordedAt`. The supersede at :962-983 only closes/replaces when `record.recordedAt > incumbent.recordedAt` (STRICTLY newer; same-millisecond tie keeps the incumbent, matching the routeSelection tie rule at :987-991). An OLDER record's commit does not touch the incumbent attach and does not close the newer pane — the newer explicit pane keeps its draft. openPanel's own attach write (:1225 region) stamps its own action timestamp (Date.now() at click, same stamp as its routeSelection entry).

**Consumer-site sweep (the "~8 sites" enumerated):**
1. `:210` state type → `Record<string, { paneId: string; recordedAt: number }>`.
2. `:248` resolution guard — destructure `.paneId`.
3. `:478` cleanup effect (shared close/rrId-drift cleanup) — destructure; entries clear regardless of age (a closed/mismatched pane's attach entry is stale by definition).
4. `:698-699` ref mirror — type follows the state.
5. `:962` supersede read — compare `recordedAt` before the emptiness guard.
6. `:981` supersede write — stamp `record.recordedAt`.
7. `:1106`/`:1117` consumption `attachIsLive` — destructure.
8. `:1170` `unresolvedSeatAttachRoute` — destructure.
9. openPanel write (`:1225` region) — stamp the openPanel action's own recordedAt (reuse the same `Date.now()` as its routeSelection stamp so the two supersede comparisons share one action ordering).

**RED cell (IT-CONSOLE-POPOVER-068, InvestigationChatHost.test.tsx):** at a workspace route, hold an automatic open (openGate) whose pendingWorkspaceOpen intent was consumed (claimed); while held, click the workspace's Open-in-panel (explicit) and type a draft into its composer; release the held automatic record — the NEWER explicit pane survives with its draft intact, the attach entry still points at it, and the older automatic pane is the one prunable/closable. Pre-fix: the automatic record's commit closes the explicit pane (draft discarded) and steals the attach. Control objectives: AU-2/AU-3 (the presented conversation follows the operator's latest action), CC6.1 (fail-closed honesty of the dedup).

**Sibling of the ratified residual — UNCHANGED:** two OVERLAPPING EXPLICIT opens still commit-order-supersede (owner-ratified D4b, plan §9 of #389's plan; the draft residual there stands). This slice only corrects the auto-vs-explicit ordering the finding flags as #392's addition.

## Owner dispositions (recorded at the review gate, 2026-12-20)

1. **§7 deeper variant (mid-admission stale-verdict window): ACCEPTED residual.** The claim-to-attach gap keeps the existing mitigations (denied reads withhold the presenter; the open only seeds a draft; route-departure demotion covers leave/return). The compliant redesign — binding approval to the read generation through claim and attachment (generation check at attach = the compliant minimum; a greyed skeleton layout presenting first with permission-gated content = optional UX polish) — is DEFERRED to a NEW follow-up issue that must survive #394's closure, referenced from the PR description and from #394 at closure. NOT implemented in this PR.
2. **§8 explicit-vs-explicit draft residual: ACCEPTED (reconfirmed).** Unsent composer text is not captured in this version by design (minimum scope); a draft-capture enhancement may come later. The pinning cell pins the current behavior; scope is not expanded to protect drafts.

## Implementation deviations from the plan text (recorded, behavior-preserving)

- **Cell IDs:** the plan names the §8 cells IT-CONSOLE-POPOVER-068/069; those IDs were already taken on `a0befdb` (owner-scope and restoration cells). This slice uses the next free IDs: **IT-CONSOLE-POPOVER-071** (RED) and **IT-CONSOLE-POPOVER-072** (pinning; the plan's "069"). UT-CONSOLE-394-01 lands in the UT-CONSOLE-389-02 describe (per amendment 8) with a second boundary `it` for the case-read loading leg.
- **§7 combined loading guard:** the plan's snippet writes two demote blocks (read-null, then caseRead-null). Implemented as ONE combined guard (`read === null || caseRead === null → demote-if-armed; return`) because the read-null leg always runs first in every reachable reset (the read effect never clears the case read alone on a same-route refetch — it is retained; a request-identity reset nulls both, hitting the read-null leg first). Behavior is identical on both legs; the combined shape keeps every changed branch reachable and honestly covered (the two-block shape left the second block's armed-arm structurally dead). The CodeRabbit 6432007237 BLOCKER-guard comment is retained at the guard.
- **Cell 059 delta (amendment-3 consequence):** IT-CONSOLE-POPOVER-059's losing older open now self-closes as the empty duplicate (sessions.length 1, the explicit selection presents) instead of surviving invisibly; the cell was updated to pin the amended honest outcome. Its core assertion — a selection stamped after an open's entry survives that open's commit — is unchanged.

## Pre-push review fan-out (2026-12-20) — synthesis record

Three fresh-context area reviews (plan-conformance, finding-grounded fresh eyes, execution risk) over the cumulative diff vs `a0befdb`, then this chained synthesis:

- **Plan-conformance: NO FINDINGS** (all 9 consumer sites, all 10 amendments, scope exact).
- **Finding A (Minor, fresh-eyes ≡ execution-risk, deduped): §7 one-commit demotion-propagation gap.** The settle-effect demotion lands on the next commit; a DEFER patience timer firing inside that single-commit gap still sees the armed prop, can PROCEED on the stale verdict, and its token-claim consume() clears the bridge slot so a later re-arm never happens (silent intent loss). The reviewers' suggested ref-mirror check closes nothing (a ref flips on the same commit as the prop; the pre-commit sub-window is unknowable to the whole tree). The only real closer is the generation-check-at-consume/attach redesign — the owner-ACCEPTED deeper variant, deferred to #395. The structure is pre-existing from the #392 departure demotion (r4994031548); §7 widens the reachable occasions, it does not create the gap. **Disposition: recorded as a residual for the owner at the PR review gate (cross-ref #395, trace posted there); the settle-effect comment now states the residual honestly instead of overclaiming.**
- **Finding B (NIT):** the winner-branch routeSelection supersede's `>=` tie arm is dead by construction (the winner gate resolved the tie); kept defensive, commented.
- **Finding C (Minor, test hygiene):** the new cells' fixed sleeps + synchronous positive assertions were a flake vector; converted to `waitFor` (absence assertions keep their bounded sleep, matching the file's convention).
- **Execution-risk pin:** the cleanup effect's declaration order before the ref mirrors and the committed-open effect is deliberate (same-commit stale-entry reads traced consistent); pinned with a do-not-reorder comment.
- Type-safety sweep, React-semantics sweep, §8 interleaving sweep, prune-window/openGate interaction: clean per the reviewers' traces.

## CodeRabbit round 1 (PR #396, 2026-12-20) — findings verified and fixed

- **Architecture (trivial, VERIFIED):** a RETIRED attach entry could veto an admitted older open. When the incumbent pane's removal and the older record's descriptor admission batch into ONE commit, the cleanup effect only QUEUES deletion of the incumbent's stamp while the committed-open loop reads it through the ref mirror — the retired stamp made the older record a "loser" that self-closed as an empty duplicate, losing the handoff with no retry (RED cell IT-CONSOLE-POPOVER-073: pre-fix `expected +0 to be 1` — both panes gone, seat empty). **Fix:** an incumbent or selection vetoes only while LIVE (descriptor exists; a selection additionally requires its rrId to still match the route — the same discipline the mountedPaneId resolution applies); a live but rrId-resolved incumbent still vetoes (its pane owns the case by-rrId; an older duplicate must not steal the seat back through the attach preference). This supersedes the earlier "traced consistent" claim in the execution-risk ordering pin.
- **Inline (minor, VERIFIED — test hygiene):** cell 059 released the gate without awaiting the held open's promise before asserting; the cell now retains the promise and awaits it inside `act` after release, so assertions never run while the open's key derivation is pending.

## Probes
- P1: §7 RED cell fails on pre-fix code (stash the two source files, run, unstash).
- P2: §8 RED cell fails on pre-fix code (same).
- P3: full gates — ui-core vitest green; coverage ≥90/90 changed lines/branches; eslint 0; `tsc -b` zero new-error files vs main baseline.

## Stale-prose audit
- InvestigationChatHost.tsx :945-961 (D4b "last-wins" comments → "newest-initiating-action-wins"; name the explicit-vs-explicit residual as the remaining commit-order case).
- :959-961 residual note — scope it to explicit-vs-explicit (auto-vs-explicit fixed).
- chat-surface-route-bridge.tsx resetWorkspaceOpen docstring (:133-139) — now serves loading-demotion too.
- investigations-page.tsx settle-effect comment — both loading legs demote.
- docs/tests/389/IMPLEMENTATION_PLAN.md — no amendment needed (§9 records the D4b residual; this slice's plan doc records the §7/§8 dispositions).

## Coverage map
| Requirement | Location | Probe | Result |
|---|---|---|---|
| §7 read-null leg demotes armed→requested | settle effect :363 | UT-CONSOLE-394-01 | |
| §7 caseRead-null leg demotes | settle effect :370 | UT-CONSOLE-394-01 (deferred case read) | |
| §7 fresh terminal read drops, never re-arms | settle effect :379-388 | UT-CONSOLE-394-01 | |
| §7 fresh verified read re-arms after demotion | settle + consumption | UT-CONSOLE-394-01 | |
| §7 requested intent is not consumable mid-window | consumption effect :1059 | UT-CONSOLE-394-01 | |
| §8 attach entries carry recordedAt | :210/:981/:1225 | tsc + IT-CONSOLE-POPOVER-068 | |
| §8 older record cannot close/replace newer attach | :962-983 | IT-CONSOLE-POPOVER-068 | |
| §8 newer pane keeps typed draft | emptiness guard path | IT-CONSOLE-POPOVER-068 | |
| §8 same-ms tie keeps incumbent | :987 tie rule parity | unit of the comparison | |
| §8 all 9 consumer sites adapted | sweep list | tsc zero errors | |
| §8 explicit-vs-explicit residual unchanged | :959 note | POPOVER-069 pinning cell | |
| §7 deeper variant disposition | this doc | owner accept/escalate | |

## Adversarial plan-review amendments (round 1, 2026-12-20 — fold in before implementing)

The plan above was reviewed adversarially; these amendments are binding:

1. **Consumer-site 9 (openPanel) — DROP.** openPanel does NOT write an attach entry: when the pane's rrId is resolved it DELETES `pendingRouteAttach[rrId]` and writes `routeSelection` (already stamped `Date.now()` at the delete site, InvestigationChatHost.tsx:1223-1232). No openPanel change is needed.
2. **Seat-steal path (MAJOR):** with the attach entry deleted by openPanel, an OLDER automatic record committing later reads incumbent `undefined` — strictly-newer is vacuously true and it steals the seat (`:248` resolution prefers the unresolved attach over the explicit selection). Fix: gate the `:981` attach write on the route's SELECTION stamp too — add a `routeSelectionRef` mirror (beside `pendingRouteAttachRef`, :698) and require `record.recordedAt > routeSelectionRef.current[routeId]?.recordedAt` (strictly; same-ms keeps the selection — note the PRE-FIX code violated its own documented tie rule here, because `:984-991` kept the selection on ties while the attach write still dethroned it via the `:248` preference; the fix makes the tie rule honest).
3. **Loser self-close (MAJOR):** when a record LOSES the supersede (older than the incumbent attach or the selection), its own pane attaches nothing — close the record's own pane when it passes the SAME emptiness proof (`:971-977` guard, extracted to a local `provablyEmpty(paneId)` helper), else leave it to the rule-3/10 recovery paths. Without this, strictly-newer-wins STRANDS the empty older pane (rule-10 counted, seeded draft) — the dishonesty the D4b comments themselves name at `:956-958`.
4. **Same-ms tiebreak (MAJOR):** `openSession` stamps `recordedAtOpen = Date.now()` at entry; two opens entering in one tick get equal stamps and tie-keeps-incumbent would strand the NEWER empty duplicate (a strand path pre-fix did not have). Add `entrySeq` — a monotonic `openEntrySeqRef` counter stamped at openSession entry, carried on the pendingOpen record AND the attach entries; the comparison is lexicographic: strictly newer = `recordedAt >` OR (`==` AND `entrySeq >`). The selection comparison stays recordedAt-only (an operator click has no seq; tie keeps the selection).
5. **`justAttached` typing:** the loop-local `justAttached` map (:931) becomes `Record<string, RouteAttachEntry>` too (the round-9/10 same-tick NIT depends on it).
6. **§7 load-bearing ordering — comment it:** the demotion flips `pendingWorkspaceOpen` state → the consumption effect re-runs → its cleanup tears down the DEFER patience timer → the re-run early-returns on `status !== "armed"`. No stale timer fires mid-window. This ordering must be stated in the settle-effect comment.
7. **§7 lag hazard — fail-safe, precedented:** demotion can only fire on a genuine `live` reset (read-effect deps: route params, retryNonce, service identity, or the auth-notification clear); same-route re-arrival does NOT re-run the read effect; the mount/remount spurious-demotion costs one refetch cycle and re-arms — the same fail-safe direction the `:1040-1050` comment already ratified for route-report lag.
8. **RED cells restated (entry-order shape, no openPanel):**
   - **IT-CONSOLE-POPOVER-068:** at a workspace route, hold open A's key derivation via the module `openGate` (A consumes the held promise); then `openGate.hold = undefined` so open B flows normally (B commits, attaches at the seat); release A's held promise → A's record commits LAST with the OLDER stamp. Pre-fix: A's commit closes B (empty by the guard — a typed draft is not protected) and steals the attach. Post-fix: B survives, presents at the seat; A self-closes as the empty duplicate. Control objectives: AU-2/AU-3, CC6.1. Use `vi.spyOn(Date, "now")` with an incrementing mock (pattern exists in the file at the 059 cell) so entry stamps are strictly ordered even on a fast machine.
   - **IT-CONSOLE-POPOVER-069 (pinning):** two UNGATED opens at the same route, B entered after A — B (newer) closes A (older, empty) and takes the seat. Pins the owner-ratified explicit-vs-explicit D4b behavior under the new comparison — insurance against regressing it.
   - **UT-CONSOLE-394-01:** in the `UT-CONSOLE-389-02` describe (owns `renderSettle`, whose 4th param already takes a case-read promise; `service({ workspace, caseRead })` exists): arm from a resolved verified+ready read; rerender with a NEW service whose reads are DEFERRED (`deferred<T>()` exists at :74) → assert demoted to `requested` (pre-fix: stays `armed` — the RED); then settle the fresh reads TERMINAL (verified Active session + terminalCase("Completed")) → assert dropped, never re-armed; and a follow-up rerender with a fresh verified+ready service → re-armed (the re-arm path).
9. **Cleanup effect (confirmed):** entries clear regardless of age (a closed/mismatched pane's entry is stale by definition) — destructure `.paneId` only. `unresolvedSeatAttachRoute` (:1168-1175) likewise only needs `.paneId`. The consumption `attachIsLive` (:1106/:1117) takes the entry and uses `entry.paneId`, including inside the patience-timer callback.
10. **routeSelection supersede (:992-998):** unchanged code, but the record-loses branch must skip it TOGETHER with the attach write (one gate, not two) — a split implementation could clear a newer selection while skipping the attach write.

## Verified integration facts (from the pre-plan trace, main `a0befdb`)

- §7: settle effect legs at investigations-page.tsx:363 (`read === null`) and :370 (`caseRead === null`); demotion primitive `resetWorkspaceOpen` at chat-surface-route-bridge.tsx:140-146 (idempotent, token/ownerScope preserved); departure wiring at InvestigationChatHost.tsx:1051-1056; consumption requires `status === "armed"` (:1059).
- §8: `pendingRouteAttach` state :210, ref mirror :698, resolution :248, cleanup :477-489, supersede loop :943-998, consumption attachIsLive :1106/:1117, unresolvedSeatAttach :1168-1175, openPanel delete+selection-write :1215-1235, openSession entry stamp :721, record push :797, `justAttached` :931, `pendingOpenRef` :689 (prune window `enqueuedAt` needs NO change — it already carries the #394 §2 fix).
- No test file asserts on the `pendingRouteAttach` shape (grep-verified — comments only at InvestigationChatHost.test.tsx:1541, investigations-page.test.tsx:880).
- The `openGate` is a single module-level gate read per-call at derive time — the hold-then-ungate sequence in POPOVER-068 works because each `openSession` call reads `openGate.hold` when it reaches the derivation await.

## Working notes

- The GitHub API has been flapping today (repo-endpoint 404s, time-scattered, server-side replica inconsistency — ticket-worthy). If REST 404s, GraphQL usually still works: verify thread IDs with a `reviewThreads` query before posting, post replies via `addPullRequestReviewThreadReply`, top-level comments via `addComment` with the PR node id. Never resolve CodeRabbit threads without owner authorization; receipts quote pushed hashes.
- Follow the coderabbit-review-loop skill for the PR: plan review (done — amendments above), TDD (RED before fix, stash-verify), pre-push fan-out (plan-conformance + finding-grounded fresh-eyes + execution-risk, then chained synthesis over the CUMULATIVE diff), gates (ui-core vitest green, coverage ≥90/90 changed lines/branches, eslint 0, `tsc -b` zero new-error files vs main), then PR + CodeRabbit loop. The owner merges.
