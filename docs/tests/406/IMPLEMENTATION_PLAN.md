# Implementation Plan: #406 — Approval surface split (transcript reference marker + permission-gated side card, RAR-08/NAV-04)

Status: ephemeral plan, **revision 3 — design-review folds merged (popover side-card suppression via `useChatSurfaceMode` + `UT-CONSOLE-406-004`; idempotent SSE marker write + resolution convergence onto the marker message, `UT-CONSOLE-406-040/041`; e2e denied-probe re-check; sideCardResolution name-match hardening)**. Revision 2 was the pre-implementation adversarial review (9 findings folded).
Session worktree: `406-approval-ref-verify`, branch `feat/406-approval-ref-verify`, base `origin/main` @ `052011a` (spec repinned to kubernaut#2908's merged commit per #436).
Confidence score: **0.85** (resync-read consumer does not exist yet — see §1.3).

## 0. Preflight conclusions (evidence-grounded)

- **Issue**: transcript carries ONLY the durable approval_ref reference marker (never the approval card, live or resynced); a permission-gated side card fed by the existing approvals/RAR read family becomes the action surface; live `metadata.type: "approval_request"` payloads stop rendering as in-transcript cards. Owner-approved 2026-12-21 (kubernaut#2903 gap-2 disposition, EVOLVED).
- **ADR-014 Rev 1 rule 6 already mandates the direction**: "RAR approval cards render in the independent review shell … never inside the conversation in either mount." The in-transcript `ApprovalCard` render in `AgentBubble.tsx:193-206` predates the split; #406 completes it.
- **Spec shape is present in this checkout** (`packages/ui-core/src/console/rest-client/apifrontend-v1.gen.d.ts:1174`): `SessionEventPayload.approval_ref?: string` — "Durable lightweight approval reference marker, derived projection-side from the stored decision structure … A reference marker only: the approval card, its payload and its action surface are never part of this transcript (RAR-08 independent approval journey, NAV-04 approval-only routes)."
- **The resync read has NO console consumer yet.** `getConsoleSessionEvents` appears only in the generated spec types; sibling issue **#402** (OPEN) owns the catch-up-read adapter. #406 therefore lands the marker semantics, the pure verification seam, and the live/restored surfaces; the #402 adapter consumes the same marker projection when it lands. AC5 ("resynced transcript shows markers") is discharged as: (a) persisted markers survive the browser restore path today, (b) the pure projection + verification module is unit-pinned against the pinned spec's `approval_ref` shape so #402 wires it without redesign.
- **Trust rule (owner-ruled, permanent defense-in-depth)**: every `approval_ref` candidate is UNTRUSTED INPUT (pre-#2909 sessions keep the model-authored rr_id hint forever). No link or action surface renders from a candidate without verification against the authoritative approvals read (ASVS 7.x render-time access control).
- **Accepted residual (owner-ruled, do not re-litigate, kubernaut#2903 GAP 2)**: the marker carries the session's ACTIVE RR identity; a matching approval establishes the approval EXISTS — not that it belongs to this decision. No cross-source joins into the transcript read.
- **No entitlement changes**: approval actions/attribution stay on the existing RAR audit path (`kubernaut_approve` + server-issued `review_token`, AU-2/AU-3). Users without approval rights must never see approval UI of any kind — today's `.kn-approval-denied` banner (`ChatContainer.tsx:2404-2411`) is approval UI and is REMOVED; permission-denied stays owner-internal (watchdog disarm signal only).
- **Live event shape** (`useChat.ts:1199-1227`): `metadata.type: "approval_request"` carries the full card payload as JSON text parts (`isApprovalRequest`-validated: `name`, `confidence`, `confidenceLevel`, `reason`, `requiredBy`, optional `review_token`). The status path (`ChatContainer.tsx:558-685`) independently fetches the RAR by `statusMetadata.approval_request_name` via `kubernaut_get_approval_request` and converges via `findApprovalMessageIndex` (console#115).
- **Snapshot discipline** (`chat-history-store.ts`): `approvalRequest`/`approvalResolution` are RESTORE_REJECTED + save-stripped (D7: a tampered snapshot must never resurrect actionable content). A marker string is non-actionable (inert text; no link without live verification) and IS the durable reference the issue requires — it joins the save allowlist + validated restore projection.
- **Side-card seat**: ADR-014 Rev 1 rule 6 — decisions stay on the panel; the detached popover shows the phase-driven "Needs decision" banner (`InvestigationChatHost.tsx:1460` keys off `isDecisionPhase`, NOT off approval cards — unaffected). The side card therefore renders in the ChatPresenter (panel mount), suppressed in popover mode via the existing `useChatSurfaceMode()` seam, exactly like `AgentBubble`'s `suppressDecisionControls`.

## 1. Scope decisions

| # | Decision | Choice | Rationale |
| --- | --- | --- | --- |
| 1 | Marker data model | `ChatMessage.approvalRef?: { ref: string; source: "live-rar" \| "session-approval-ref" }`. Presence = "an approval was requested on this decision" (the transcript fact). `ref` is the CANDIDATE KEY ONLY. Live source carries the validated payload's RAR name; the session-events source carries the spec's `approval_ref` (RR id). `approvalResolution?: ApprovalResolution` stays and renders on the marker. | One marker type, two projection sources, verification keyed by source |
| 2 | Live `approval_request` handling | `useChat.ts` keeps the shape validation + malformed-error path, but writes ONLY the marker (`approvalRef: { ref: parsed.name, source: "live-rar" }`) — the full payload (including `review_token`) is DISCARDED from the transcript. | Card content must come only from the authoritative read; a decision must bind to the read the reviewer saw (kubernaut#2760). The side card is ALWAYS fetch-fed (`kubernaut_get_approval_request` caches `reviewToken` on fetch, `ChatContainer.tsx:653-655`), so the SSE-supplied token is redundant **only when the status path runs**. **Named residual (plan finding 2, accepted):** a live SSE `approval_request` with NO `AwaitingApproval`/`approval_request_name` status metadata now yields the marker only — no side card, no action surface (previously actionable via the SSE token). The status path (incl. the #295 watchdog replay) is the pickup-correctness contract; the residual is the owner-accepted marker semantics. `IT-CONSOLE-APPROVAL-001` is rewritten to drive the status path |
| 3 | Side card | Owner-held state `sideCardApproval: ApprovalRequest \| null` + `sideCardResolution`, fed by the EXISTING `kubernaut_get_approval_request` fetch effect (unchanged triggers/fences/latches). Rendered by `ChatPresenter` as a distinct card region between header and transcript (panel mode only), reusing the `ApprovalCard` component for content + Approve/Decline + reason + confirmation. Actions route through the EXISTING `handleApprove`/`handleDecline`/`dispatchApprovalDecision` path — RAR audit path unchanged | No new entitlement surface; one-click action without navigating away; approvals page remains the full journey |
| 4 | Permission gating | `kubernaut_get_approval_request` permission-denied → `approvalDenied` latch stays (watchdog disarm), the denied BANNER and the denied card render are REMOVED. A denied user sees only the inert marker. | RAR-08/NAV-04: users without approval rights never see approval UI of any kind; marker is conversation content, carries no approval data/actions |
| 5 | Verification seam (trust rule) | New pure module `packages/ui-core/src/lib/approval-ref.ts`: `isApprovalRefCandidate(value): string \| null` (nonempty-string validation of untrusted input), `verifyApprovalRefAgainstApprovalsList(ref, items)` (matches the approvals LIST read family's `parentRequestId === ref` — **existence only: ANY match ⇒ existence verified, never attribution**; the list read's ordering is not contractual; applies to RR-id candidates, i.e. the #402 session-events source), `approvalRefMarkerFromSessionEventPayload(payload)` (spec-shape extraction). **Scope (plan finding 5):** the live-rar candidate's control-bearing verification IS the `kubernaut_get_approval_request` read gating the side card (forbidden/missing ⇒ no side card); the list-family verification is for RR-id candidates only. Unit-pinned against the pinned spec + the approval-live list mapping; consumed by #402's adapter later | Console-side verification is the control-bearing component; the list read (`kubernaut_list_approval_requests` → `ApprovalListItem.parentRequestId` from `record.remediation_request`) is the authoritative approvals read family for RR-id candidates |
| 6 | Marker rendering | New `ApprovalRefMarker` region inside `AgentBubble` (replaces the `ApprovalCard` render): inert text ("Approval required — <ref>"), resolution note when resolved, NO link, NO actions, mount-agnostic inside the transcript (no new suppression logic — review finding 7: the popover presenter seam is unwired #377 dead-but-tested layering; the marker is transcript content, not a decision control) | AC1; rule 6 keeps decision controls off the popover |
| 7 | Watchdog / dedup rekey | `hasRenderedApproval` and `findApprovalMessageIndex` rekey from `approvalRequest` to `approvalRef` (marker presence / `ref` match), preserving the console#115 convergence semantics; the status fetch converges the marker onto the turn message and separately sets `sideCardApproval` | Same pickup-correctness contract (#295), new projection |
| 8 | Persistence | `toSnapshotMessage` persists `approvalRef` (validated shape; `HistorySnapshotMessage` gains the optional field); `projectRestoredMessage` restores it via the validated sub-projection; `isHistorySnapshotMessage` validates it. `RESTORE_REJECTED_KEYS` unchanged (`approvalRequest` still rejected). **No `version` bump (plan finding 9): additive optional field, allowlist projection — older readers drop it benignly** | The marker is the durable lightweight reference; a tampered marker can only influence inert text (no action surface, no link), so D7's actionable-content rule holds |
| 9 | Live e2e helpers | `e2e/live/helpers.ts`: `isApprovalRequested` keeps targeting the Approve button (now in the side card); the `.kn-approval-denied` detection helper is updated to the removed-surface reality (marker presence + no side card) | Live-lane parity; not run in this repo's CI gates |
| 10 | Docs | ADR-014 Rev 1 rule 6 dated amendment note (approval surface split per #406: transcript marker + permission-gated panel side card); `chat-parity-inventory.md` + `screen-contracts.md` approval-card lines updated | Merge discipline: plans/ADRs stay current |

**Out of scope:** #402's catch-up read adapter; RAR authorization semantics; the approvals page journey; kubernaut#2903 read scope; any cross-source join to "fix" the accepted adjacency residual.

### 1.1 RAR-keyed site rekey table (plan finding 1 — blocking)

Every site that today matches messages by `approvalRequest.name` must be rekeyed when messages stop carrying `approvalRequest`:

| Site (`ChatContainer.tsx`) | Today | After #406 |
| --- | --- | --- |
| `dispatchApprovalDecision` card-token lookup (~1434) | `messages.find(m => m.approvalRequest?.name === rarName)?.approvalRequest?.reviewToken` | `sideCardApproval?.name === rarName ? sideCardApproval.reviewToken : undefined` (plus the `approvalReviewTokensRef` cache, unchanged) |
| `refreshApprovalBinding` card rewrite (~1339-1343) | maps messages by `approvalRequest.name` | updates `sideCardApproval` state (RAR-name match), token cache unchanged |
| `stripCardBindingToken` (~1366-1374) | strips `reviewToken` from messages + cache | strips from `sideCardApproval` state + cache |
| `handleApprove`/`handleDecline` resolution write (~1619-1623, ~1637-1641) | `msg.approvalRequest?.name === rarName` | `msg.approvalRef?.ref === rarName` (the live marker's ref IS the RAR name) |
| presenter `approvalDecisionPending` (~2354) | keyed off `msg.approvalRequest?.name` | `pendingApprovalDecisionRars.has(sideCardApproval.name)` on the SIDE CARD (plan finding 4) |
| `isInvestigationEngaged` (`query-intent.ts:20`) | `!!m.approvalRequest` arm | `!!m.approvalRef` arm (plan finding 3) — a marker-bearing turn stays investigation-engaged |
| owner return / presenter | `approvalDenied` consumed by the presenter banner | latch stays owner-internal (watchdog disarm); REMOVED from the owner return + presenter; `ChatContainer.followup.test.tsx`'s `buildStubOwner` updated (plan finding 6) |

### 1.2 Side-card pending guard (plan finding 4)

The side card's `ApprovalCard` receives `decisionPending={pendingApprovalDecisionRars.has(sideCardApproval.name)}` — the R18-4 owner-held in-flight guard survives the split. Cell: a second Approve click while the first dispatch is in flight dispatches exactly one `kubernaut_approve`. (Covered by the existing `IT-CONSOLE-APPROVAL-DECISION-003` R18-4 family, which drives the side card.)

### 1.3 Design folds (rev 3)

| Finding | Fix |
| --- | --- |
| HIGH (both reviewers): side card rendered in the popover mount — ADR-014 rule 6 violation, false in-code comment, missing promised cell | `ChatPresenter` reads `useChatSurfaceMode()` and suppresses the aside in `"popover"` (the same seam AgentBubble honors); `UT-CONSOLE-406-004` pins popover-suppress/panel-keep |
| MED: SSE marker write not idempotent — fetch-first ordering could stamp a second marker | `useChat` approval_request branch skips when a marker for the ref already exists (`UT-CONSOLE-406-040`) |
| MED: `approval_request_resolved` wrote the active turn message — resolution invisible on the fetch-appended marker and the side card stayed decidable | resolution converges onto the marker message by ref, falling back to the active message (`UT-CONSOLE-406-041`) |
| LOW: e2e `isApprovalDenied` false-positive for an authorized slow read | `assertApprovalGateReachable` re-probes the side card with a fresh 10s budget before declaring denial |
| LOW: sideCardResolution could surface another RAR's resolution | findLast requires `approvalResolution.name === sideCardApproval.name` too |
| INFO: two pending RARs in one conversation — the second fetch replaces the side card; the first is decidable only on the approvals page | Named behavior change (RAR-08 posture); stated in the PR body |
| Owner disposition requested: AC5 is discharged via the seam + snapshot persistence + unit pins (resync-read adapter is #402's, riding `feat/397-terminal-followup`) | Stated plainly in the PR body for the owner's merge-time ratification |


## 2. Files

**Owned (append/extend):**
1. `packages/ui-core/src/hooks/useChat.ts` — marker type + live `approval_request`/`approval_request_resolved` handling.
2. `packages/ui-core/src/components/ChatContainer.tsx` — side-card owner state, fetch-effect retarget, denied-banner removal, watchdog/dedup rekey, presenter side-card region, snapshot wiring.
3. `packages/ui-core/src/components/AgentBubble.tsx` — `ApprovalRefMarker` replaces `ApprovalCard`.
4. `packages/ui-core/src/lib/approval-ref.ts` (new) — candidate validation, list verification, spec payload extraction.
5. `packages/ui-core/src/lib/approval-dedup.ts` — rekey to marker.
6. `packages/ui-core/src/lib/chat-history-store.ts` — persist/restore the marker.
7. `e2e/live/helpers.ts` — helper retarget.
8. Docs (ADR-014, chat-parity-inventory, screen-contracts).

**Test files (rewrite/extend, cells `UT-CONSOLE-406-*` / `IT-CONSOLE-406-*`):**
`useChat` approval cells, `ChatContainer.status-stream/owner-fences/integration/session/followup` approval + stub cells, `approval-dedup.test.ts`, `chat-history-store.test.ts` marker cells, `AgentBubble.test.tsx`, new `approval-ref.test.ts`, `query-intent` engaged cell, `ChatOwner.history.test.tsx` tamper cells (marker survives restore; actionable content still rejected).

## 3. Threat model (Tier 2: render-time access control surface)

| Boundary | Enforcement |
| --- | --- |
| Live stream payload (untrusted) | Shape-validated; only the marker's `ref` (RAR name) enters the transcript; card content/actions come solely from the verified read |
| `approval_ref` from the resync read (untrusted, forward-only legacy hint) | Candidate-only; `isApprovalRefCandidate` validation; verification against the approvals read before any link (none rendered today) |
| Permission boundary (server-enforced SAR) | Side card renders only after a successful `kubernaut_get_approval_request`; denied → marker only, no approval UI |
| Decision write (AU-2/AU-3) | Unchanged `kubernaut_approve` + `review_token` path; attribution server-derived |
| Tampered snapshot | `approvalRequest` still restore-rejected; a forged marker yields inert text only — no actions, no links |
| Concurrency | Per-owner side-card state (ADR-014 §1 pane isolation); fences (conversation generation, RR fence, stream epoch) unchanged |

## 4. Cells (discriminating, control objectives)

Unit (`UT-CONSOLE-406-*`):
- candidate validation: empty/whitespace/non-string rejected; opaque comparison (never trimmed/normalized — server-owned identity).
- list verification: parentRequestId match → verified; no match → null; MULTIPLE matches → existence still verified (pick deterministic: first by read order — existence is the claim, never belonging); the residual (existence ≠ belonging) pinned as a comment + negative cell (no attribution assertion).
- live marker projection: malformed payload → error path, no marker; valid → marker only, no `approvalRequest` on the message.
- dedup rekey: same-rr convergence, marker-already-set idempotence, rar-name fallback.
- snapshot: marker persists/restores; tampered actionable content still rejected.

Integration (`IT-CONSOLE-406-*`):
- live SSE `approval_request` renders the marker; NO ApprovalCard in the transcript.
- status-path fetch renders the side card (panel mount) with Approve/Decline wired to `kubernaut_approve` carrying the fetched `review_token`; transcript shows the marker only.
- permission-denied: NO side card, NO denied banner, marker present; watchdog disarmed.
- popover mount: marker renders; no side card; "Needs decision" banner unaffected.
- resolution event: marker + side card show the resolution; `approval_request_resolved` convergence intact.
- restored transcript: markers survive; no actionable approval content resurrects.
- watchdog pickup cells (#295 family): rekeyed to marker/side-card, same bounded-resync semantics; **a restored marker never disarms a subsequent live RR's watchdog** (plan finding 8 — restored markers newly satisfy the rekeyed predicate; the `rrId === effectiveRrId` + `i >= lastUserIdx` guards must hold under restore).
- SSE-only flow (no status metadata): marker renders, no side card, no dispatch (named residual §1 row 2); `IT-CONSOLE-APPROVAL-001` rewritten to drive the status path for the silent-approve-with-token contract.

Control objectives: ASVS V4.1/V5.1 (render-time access control, untrusted input), FedRAMP AU-2/AU-3 (decision attribution on the existing RAR path), AC-6 (honest degradation), WCAG 1.3.1/4.1.2 (marker semantics, live-region discipline unchanged).

## 5. Execution order (RED → GREEN → REFACTOR → gates → OCR)

1. RED: marker projection cells (`approval-ref.test.ts`, useChat marker cells) fail against current card behavior.
2. GREEN: lib + useChat + AgentBubble + ChatContainer changes.
3. REFACTOR: extract the fetch-effect's card-construction into named predicates where the batch grew.
4. Rewrite affected integration cells; full suite + lint + `tsc -b`.
5. Adversarial review loops (subagent), OCR gate to 0, PR (`feat(console): …`, Closes #406, cross-refs kubernaut#2903/#2909).

## 6. Residuals (named)

1. The #402 adapter wiring (resync read → marker) is future work; this plan ships the projection + verification seam it consumes.
2. Adjacent-approval residual (owner-ruled, #2903 GAP 2): a verified approval establishes existence, not decision belonging. No join.
3. The live marker's candidate is the RAR name (the only reference the live stream carries); the resync read's candidate is the RR id. Both are opaque candidate strings; verification is source-keyed.
4. **feat/397-terminal-followup integration (verified 2026-12-24):** PR #428 (#402 catch-up read) merged into `feat/397-terminal-followup`, NOT main — its resync stitching (`session-transcript-read` consumption, `useChat.ts` approval replay) still writes the pre-#406 `approvalRequest` card onto messages. When that branch merges to main, #406's marker model must replace that injection (a follow-up rebasing this branch is expected); the marker type + `approvalRefMarkerFromSessionEventPayload` are the seam it adopts.
5. The owner's Dec-21 issue comment constraint is honored: `approval_ref` is NEVER authoritative approval identity — the side card resolves the approval through the approvals service's own read; the marker is a navigation hint only (inert, no link).

## 7. Gate dispositions (final state)

Every construct the review passes flagged on this branch, and how it
stands. Standing dispositions live here and in
`.opencodereview/waivers.json`; re-derived findings against them are
waived by signature, never re-fixed.

**Fixed — production seams (pinned by the named cells):**

| Invariant | Location | Cell |
| --- | --- | --- |
| The side card renders only on the panel mount; the popover mount suppresses it (ADR-014 rule 6) | ChatPresenter via `useChatSurfaceMode()` | UT-CONSOLE-406-004, UT-CONSOLE-POPOVER-043 |
| A repeated `approval_request` for the same RAR converges to one marker | useChat + approval-dedup arm 1 | UT-CONSOLE-406-040 |
| A resolution converges onto the marker message by ref, falling back to the active message | approval-dedup `applyApprovalResolutionWrite` | UT-CONSOLE-406-041/064/088 |
| Marker-source membership consults OWN properties only (prototype-chain keys never pass) | approval-ref.ts `isApprovalRefMarker` | UT-CONSOLE-406-018 |
| A list row with an unusable id is skipped, not fatal; ids validate as received, never trimmed | approval-ref.ts `verifyApprovalRefAgainstApprovalsList` | UT-CONSOLE-406-089 |
| Request/resolution name guards require non-blank AND unpadded; a missing name rejects | useChat.ts `isApprovalRequest`/`isApprovalResolution` | UT-CONSOLE-CHAT-056, UT-CONSOLE-406-087 |
| The orphan resolution note names its own decision; it renders without a marker and without `decidedBy` | AgentBubble resolution note | UT-CONSOLE-BUBBLE-015/016/017/018 |
| The live e2e probe presents the panel seat before judging approval state; each sequential probe gets the full timeout | e2e/live/helpers.ts | live lane (not run in CI) |
| Turn-2 marker-free assertions are gated by a positive landed-message assertion | useChat.test dup-marker cell | UT-CONSOLE-406-040 |
| Negative assertions settle (clock advanced short of the watchdog cadence) before reading absence | status-stream/integration approval cells | IT-CONSOLE-406-081/083, BANNER-010, the stale-fetch cells |
| Convergence targets are agent-only (arm 4 and the resolution active-message lookup included) | approval-dedup.ts | UT-CONSOLE-406-063/066 |
| Appended-marker assertions are exact (ref + source) | approval-dedup.test | UT-CONSOLE-406-062/070/078 |

**Settled — deliberate or owner-ruled (do not re-litigate):**

| Construct | Disposition |
| --- | --- |
| The marker renders pending copy ("Approval required — <ref>") even when resolved | Plan §1 row 6: the marker is the inert transcript fact; the side card is the action surface and flips its label on resolution. Pinned UT-CONSOLE-BUBBLE-017 |
| Exactly one keyed ApprovalCard renders (last-write-wins replacement) | Deliberate replacement semantics (token travels with the card content); two pending RARs in one conversation is the named RAR-08 behavior change, stated in the PR body |
| A restored marker never disarms a later live RR's watchdog; the watchdog is bounded by `APPROVAL_PICKUP_WATCHDOG_MS` (600s per RR) | Owner-ruled adjacency residual (kubernaut#2903 GAP 2) + bounded resync; pinned UT-CONSOLE-406-032 |
| An SSE-only marker with no status metadata yields no side card | Named residual (plan §1 row 2); the status path is the pickup-correctness contract |
| `verifyApprovalRefAgainstApprovalsList` picks the first read-order match among multiples | Existence is the claim, never attribution; the pick is navigation-only determinism, not a contract on list ordering |
| `findApprovalMessageIndex`'s truthy rrId guard | Fail-safe: a blank rrId is not a valid identity (candidate validation rejects empty strings), so the truthy check never drops a legitimate identity |
| Marker+foreign-resolution on ONE message is not pinned as a render cell | Unreachable through every path: the write ladders refuse pairing (canHost) and `approvalResolution` is RESTORE_REJECTED — a synthetic-shape probe would violate the pyramid invariant; the two render regions are independently pinned (BUBBLE-016/017) |
| e2e helper internals carry no vitest cells | Live-suite surface; a unit harness for them would be synthetic-cell debt (Hard rule 7) |
| `.kn-agent-content` pairing selectors in two cells | The class is the co-location mechanism; the assertions pin the business pairing (marker+resolution co-located) |
| `subscribeCalls` as discriminating evidence | The cell asserts the observable (card renders, reads ≥ 2) and uses the count to discriminate the delivery path |
| turnCurrent fence duplication in ~9 pre-branch siblings | Consolidating stable pre-branch code expands the diff against the minimal-diff merge discipline; owner follow-up material |
| The #402 forward-seam exports | Waiver 46153e25 in `.opencodereview/waivers.json` |
| Integration fixture shape divergence (top-level vs spec-nested) | Both shapes accepted by the shared DTO mapper (pinned by the passing cells) |
| Whitespace-policy asymmetry between the candidate guard and shape garbage | The never-trim principle governs the `approval_ref` candidate (server-owned identity), not malformed payload shapes |
| The popover-suppression negatives in UT-CONSOLE-406-004 | The panel-mount rerender in the same cell is the positive control (same owner fixture, same providers) |

**Hygiene closure (final batch):** UT-CONSOLE-406-089 moved into the
`verifyApprovalRefAgainstApprovalsList` describe; the arm-4/resolution
lookups made agent-only to match the module's stated invariant; the
missing-name probe made explicit in UT-CONSOLE-406-087; settle gaps
closed before trailing negatives in three cells; appended-marker
assertions made exact. Comment prose across the touched files states
final invariants only.

## 8. Loop-process discipline (owner-directed)

The review loop on this branch is governed by the amended
ocr-gate-loop and coderabbit-review-loop skills
(~/.agents/skills/ocr-gate-loop/SKILL.md): load both skills before the
first pass; test code and comments get production-grade discipline; the
repo's test conventions (no synthetic coverage cells; the pyramid
invariant — tests verify business-level behavior) are a lawful rejection
of a review demand; classify findings (fix-induced / re-derived receipt /
new) before fixing; exit on the severity trend, not the raw count.
