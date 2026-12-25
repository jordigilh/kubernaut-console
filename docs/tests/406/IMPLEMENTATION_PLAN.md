# Implementation Plan: #406 — Approval surface split (transcript reference marker + permission-gated side card, RAR-08/NAV-04)

Round-by-round review history lives in git history (the commit messages carry it). This document is the spec of record.
Branch: `feat/406-approval-ref-verify`, base `origin/main` @ `052011a` (spec repinned per #436). Plan of record for issue #406.

## 0. Preflight conclusions

- **Issue**: the transcript carries ONLY the durable `approval_ref` reference marker (never the approval card, live or resynced); a permission-gated side card fed by the existing approvals/RAR read family is the action surface; live `metadata.type: "approval_request"` payloads stop rendering as in-transcript cards (owner-approved 2026-12-21, kubernaut#2903 gap-2 disposition).
- **ADR-014 Rev 1 rule 6 mandates the direction**: RAR approval cards render in the independent review shell, never inside the conversation in either mount. The in-transcript `ApprovalCard` render predates the split; #406 completes it.
- **Spec shape** (`apifrontend-v1.gen.d.ts`, `SessionEventPayload.approval_ref`): "Durable lightweight approval reference marker … A reference marker only: the approval card, its payload and its action surface are never part of this transcript."
- **The resync read has no console consumer yet.** Sibling issue #402 (OPEN) owns the catch-up-read adapter. #406 lands the marker semantics, the pure verification seam, and the live/restored surfaces; the #402 adapter consumes the same marker projection. AC5 ("resynced transcript shows markers") is discharged as: (a) persisted markers survive the browser restore path, (b) the pure projection + verification module is unit-pinned against the pinned spec's `approval_ref` shape.
- **Trust rule (owner-ruled, permanent)**: every `approval_ref` candidate is UNTRUSTED INPUT (pre-#2909 sessions keep the model-authored rr_id hint forever). No link or action surface renders from a candidate without verification against the authoritative approvals read (ASVS 7.x render-time access control).
- **Accepted residual (owner-ruled, do not re-litigate — kubernaut#2903 GAP 2)**: a matching approval establishes the approval EXISTS, not that it belongs to this decision. No cross-source joins into the transcript read.
- **No entitlement changes**: approval actions/attribution stay on the existing RAR audit path (`kubernaut_approve` + server-issued `review_token`, AU-2/AU-3). Users without approval rights never see approval UI of any kind; the pre-#406 `.kn-approval-denied` banner was approval UI and is REMOVED; permission-denied stays owner-internal (watchdog disarm signal only).
- **Snapshot discipline**: `approvalRequest`/`approvalResolution` payloads are RESTORE_REJECTED + save-stripped (D7); a marker string is non-actionable (inert text, no link without live verification) and joins the save allowlist + validated restore projection.
- **Side-card seat**: ADR-014 Rev 1 rule 6 — decisions stay on the panel; the side card renders in the ChatPresenter (panel mount), suppressed in popover mode via the existing `useChatSurfaceMode()` seam, exactly like `AgentBubble`'s `suppressDecisionControls`. The popover's "Needs decision" banner keys off `isDecisionPhase`, not approval cards — unaffected.

## 1. Scope decisions

| # | Decision | Choice | Rationale |
| --- | --- | --- | --- |
| 1 | Marker data model | `ChatMessage.approvalRef?: { ref: string; source: "live-rar" \| "session-approval-ref" }`. Presence = "an approval was requested on this decision" (the transcript fact). `ref` is the CANDIDATE KEY ONLY. Live source carries the validated payload's RAR name; the session-events source carries the spec's `approval_ref` (RR id). `approvalResolution?: ApprovalResolution` stays and renders on the marker. | One marker type, two projection sources, verification keyed by source |
| 2 | Live `approval_request` handling | `useChat.ts` keeps the shape validation + malformed-error path, but writes ONLY the marker — the full payload (including `review_token`) is DISCARDED from the transcript. | Card content comes only from the authoritative read; a decision binds to the read the reviewer saw (kubernaut#2760). The side card is ALWAYS fetch-fed, so the SSE-supplied token is redundant **only when the status path runs**. Named residual: a live SSE `approval_request` with NO `AwaitingApproval`/`approval_request_name` status metadata yields the marker only — no side card, no action surface. The status path (incl. the #295 watchdog replay) is the pickup-correctness contract. `IT-CONSOLE-APPROVAL-001` drives the status path |
| 3 | Side card | Owner-held state `sideCardApproval: ApprovalRequest \| null` + `sideCardResolution`, fed by the EXISTING `kubernaut_get_approval_request` fetch effect (unchanged triggers/fences/latches). Rendered by `ChatPresenter` as a distinct card region between header and transcript (panel mode only), reusing the `ApprovalCard` component. Actions route through the EXISTING `handleApprove`/`handleDecline`/`dispatchApprovalDecision` path — RAR audit path unchanged | No new entitlement surface; one-click action without navigating away; approvals page remains the full journey |
| 4 | Permission gating | `kubernaut_get_approval_request` permission-denied → `approvalDenied` latch stays (watchdog disarm), the denied BANNER and the denied card render are REMOVED. A denied user sees only the inert marker. | RAR-08/NAV-04: users without approval rights never see approval UI of any kind |
| 5 | Verification seam (trust rule) | Pure module `lib/approval-ref.ts`: `isApprovalRefCandidate` (nonempty-string validation of untrusted input), `verifyApprovalRefAgainstApprovalsList` (matches the approvals LIST read family's `parentRequestId === ref` — existence only, never attribution; RR-id candidates only), `approvalRefMarkerFromSessionEventPayload` (spec-shape extraction). The live-rar candidate's control-bearing verification IS the `kubernaut_get_approval_request` read gating the side card (forbidden/missing ⇒ no side card). Unit-pinned against the pinned spec + the approval-live list mapping; consumed by #402's adapter later | Console-side verification is the control-bearing component; the list read is the authoritative approvals read family for RR-id candidates |
| 6 | Marker rendering | `ApprovalRefMarker` region inside `AgentBubble` (replaces the `ApprovalCard` render): inert text ("Approval required — <ref>"), resolution note when resolved, NO link, NO actions, mount-agnostic inside the transcript (no new suppression logic; the marker is transcript content, not a decision control) | AC1; rule 6 keeps decision controls off the popover |
| 7 | Watchdog / dedup rekey | `hasRenderedApproval` and `findApprovalMessageIndex` rekey from `approvalRequest` to `approvalRef` (marker presence / `ref` match), preserving the console#115 convergence semantics; the status fetch converges the marker onto the turn message and separately sets `sideCardApproval` | Same pickup-correctness contract (#295), new projection |
| 8 | Persistence | `toSnapshotMessage` persists `approvalRef` (validated shape; `HistorySnapshotMessage` gains the optional field); `projectRestoredMessage` restores it via the validated sub-projection; `isHistorySnapshotMessage` validates it. `RESTORE_REJECTED_KEYS` unchanged (`approvalRequest` still rejected). NO `version` bump: additive optional field, allowlist projection — older readers drop it benignly | The marker is the durable lightweight reference; a tampered marker can only influence inert text, so D7 holds |
| 9 | Live e2e helpers | `e2e/live/helpers.ts`: `isApprovalRequested` targets the Approve button (now in the side card) and presents the panel seat first; the `.kn-approval-denied` detection helper matches the removed-surface reality (marker presence + no side card) | Live-lane parity; not run in this repo's CI gates |
| 10 | Docs | ADR-014 Rev 1 rule 6 dated amendment note; `chat-parity-inventory.md` + `screen-contracts.md` approval-card lines updated | Merge discipline: plans/ADRs stay current |

**Out of scope:** #402's catch-up read adapter; RAR authorization semantics; the approvals page journey; kubernaut#2903 read scope; any cross-source join to "fix" the accepted adjacency residual.

### 1.1 RAR-keyed site rekey table

Every site that matched messages by `approvalRequest.name` is rekeyed to the marker:

| Site (`ChatContainer.tsx`) | After #406 |
| --- | --- |
| `dispatchApprovalDecision` card-token lookup | `sideCardApproval?.name === rarName ? sideCardApproval.reviewToken : undefined` (plus the `approvalReviewTokensRef` cache, unchanged) |
| `refreshApprovalBinding` card rewrite | updates `sideCardApproval` state (RAR-name match), token cache unchanged |
| `stripCardBindingToken` | strips from `sideCardApproval` state + cache |
| `handleApprove`/`handleDecline` resolution write | `msg.approvalRef?.ref === rarName` (the live marker's ref IS the RAR name) |
| presenter `approvalDecisionPending` | `pendingApprovalDecisionRars.has(sideCardApproval.name)` on the SIDE CARD |
| `isInvestigationEngaged` (`query-intent.ts`) | `!!m.approvalRef` arm — a marker-bearing turn stays investigation-engaged |
| owner return / presenter | `approvalDenied` latch stays owner-internal (watchdog disarm); REMOVED from the owner return + presenter; `followup.test.tsx`'s `buildStubOwner` updated |

### 1.2 Side-card pending guard

The side card's `ApprovalCard` receives `decisionPending={pendingApprovalDecisionRars.has(sideCardApproval.name)}` — the R18-4 owner-held in-flight guard survives the split. A second Approve click while the first dispatch is in flight dispatches exactly one `kubernaut_approve` (covered by the `IT-CONSOLE-APPROVAL-DECISION-003` R18-4 family, which drives the side card).

### 1.3 Design folds

| Fold | Resolution |
| --- | --- |
| Side card popover suppression | `ChatPresenter` reads `useChatSurfaceMode()` and suppresses the aside in `"popover"` (the same seam `AgentBubble` honors); `UT-CONSOLE-406-004` pins popover-suppress/panel-keep |
| SSE marker write idempotency | The `approval_request` branch skips when a marker for the ref already exists (`UT-CONSOLE-406-040`) |
| Resolution convergence | `approval_request_resolved` converges onto the marker message by ref, falling back to the active message (`UT-CONSOLE-406-041`) |
| e2e denied-probe false positive | `assertApprovalGateReachable` re-probes the side card with a fresh budget before declaring denial; panel-seat presentation precedes every decision-control probe |
| `sideCardResolution` name-match | findLast requires `approvalResolution.name === sideCardApproval.name` too |
| Two pending RARs in one conversation | Named behavior change (RAR-08 posture): the second fetch replaces the side card; the first is decidable only on the approvals page. Stated in the PR body |
| AC5 discharge | Via the seam + snapshot persistence + unit pins (resync-read adapter is #402's, riding `feat/397-terminal-followup`). Stated in the PR body for merge-time ratification |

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

**Test files (cells `UT-CONSOLE-406-*` / `IT-CONSOLE-406-*`):** `approval-ref.test.ts`, `approval-dedup.test.ts`, `chat-history-store.test.ts` marker cells, `query-intent.test.ts`, `useChat.test.ts` approval cells, `AgentBubble.test.tsx`, `ChatContainer.status-stream/integration/owner-fences/session/followup` approval + stub cells, `ChatOwner.history.test.tsx` tamper cells.

## 3. Threat model (Tier 2: render-time access control surface)

| Boundary | Enforcement |
| --- | --- |
| Live stream payload (untrusted) | Shape-validated; only the marker's `ref` (RAR name) enters the transcript; card content/actions come solely from the verified read |
| `approval_ref` from the resync read (untrusted, forward-only legacy hint) | Candidate-only; `isApprovalRefCandidate` validation; verification against the approvals read before any link (none rendered today) |
| Permission boundary (server-enforced SAR) | Side card renders only after a successful `kubernaut_get_approval_request`; denied → marker only, no approval UI |
| Decision write (AU-2/AU-3) | Unchanged `kubernaut_approve` + `review_token` path; attribution server-derived |
| Tampered snapshot | `approvalRequest` still restore-rejected; a forged marker yields inert text only — no actions, no links |
| Concurrency | Per-owner side-card state (ADR-014 §1 pane isolation); fences (conversation generation, RR fence, stream epoch) unchanged |

## 4. Cells (final set at HEAD)

Unit (`UT-CONSOLE-406-*`), by file:
- `approval-ref.test.ts` — candidate validation, prototype-chain membership, list verification: 010–018 (incl. 017b), 089.
- `approval-dedup.test.ts` — marker idempotency/convergence ladder (arms 1–4, source-blindness, stamp lookups, exact appended-marker assertions): 001–007, 030–035 (incl. 030b), 060–078 (incl. 076b), 086, 088.
- `chat-history-store.test.ts` — marker persist/restore/tamper: 020–023.
- `query-intent.test.ts` — marker arm keeps investigation engaged: 050, 051.
- `useChat.test.ts` — live marker projection, name guards, idempotency: 040–042, 079, 087; name-guard cells UT-CONSOLE-CHAT-055/056/062.
- `ChatContainer.followup.test.tsx` — popover suppression: 004.
- `AgentBubble.test.tsx` — marker + orphan resolution note render: UT-CONSOLE-BUBBLE-015–018.

Integration (`IT-CONSOLE-406-*` / retargeted families):
- `status-stream.test.tsx` — side card via status path, watchdog, denied reads, mid-dispatch replacement: 005, 080, 083, 084, 085; `IT-CONSOLE-APPROVAL-001` (status-path silent approve), `IT-CONSOLE-APPROVAL-DECISION-013` (stale-binding denial), `IT-CONSOLE-BANNER-010` (denied renders no approval UI).
- `integration.test.tsx` — SSE-only flow, malformed-then-valid: 001, 081.
- `owner-fences.test.tsx` — `IT-CONSOLE-APPROVAL-PICKUP-007` (restored marker never disarms a later live RR's watchdog).
- `session.test.tsx` / `ChatOwner.history.test.tsx` — restored transcripts: 003 (markers survive, no actionable content resurrects), 082 (restored + live marker convergence).
- `status-stream.test.tsx` — second RAR appends its own marker; each RAR's resolution pairs with its own marker: 005.

Control objectives: ASVS V4.1/V5.1 (render-time access control, untrusted input), FedRAMP AU-2/AU-3 (decision attribution on the existing RAR path), AC-6 (honest degradation), SI-10 (malformed-payload surfacing), WCAG 1.3.1/4.1.2 (marker semantics, live-region discipline unchanged).

## 5. Execution order (as landed)

RED (marker projection cells against current card behavior) → GREEN (lib + useChat + AgentBubble + ChatContainer) → integration-cell rewrites under the full suite → adversarial review-loop folds (§1.3) → hygiene/de-bloat pass (comment prose states final invariants only) → gates (vitest, eslint 0 errors, `tsc -b` at baseline) → OCR gate → PR.

## 6. Residuals (named)

1. The #402 adapter wiring (resync read → marker) is future work; this plan ships the projection + verification seam it consumes.
2. Adjacent-approval residual (owner-ruled, #2903 GAP 2): a verified approval establishes existence, not decision belonging. No join.
3. The live marker's candidate is the RAR name (the only reference the live stream carries); the resync read's candidate is the RR id. Both are opaque candidate strings; verification is source-keyed.
4. **feat/397-terminal-followup integration (verified 2026-12-24):** PR #428 (#402 catch-up read) merged into `feat/397-terminal-followup`, NOT main — its resync stitching still writes the pre-#406 `approvalRequest` card onto messages. When that branch merges to main, #406's marker model must replace that injection (a follow-up rebasing this branch is expected); the marker type + `approvalRefMarkerFromSessionEventPayload` are the seam it adopts.
5. The owner's Dec-21 issue comment constraint is honored: `approval_ref` is NEVER authoritative approval identity — the side card resolves the approval through the approvals service's own read; the marker is a navigation hint only (inert, no link).

## 7. Coverage map

Every construct the review passes flagged on this branch, with its disposition and receipt. Standing dispositions also live in `.opencodereview/waivers.json`; re-derived findings against them are waived by signature, never re-fixed.

| Finding class / construct | Disposition | Receipt |
| --- | --- | --- |
| Side card popover-suppression (ADR-014 rule 6) | Fixed — panel-only render via `useChatSurfaceMode()` | UT-CONSOLE-406-004, UT-CONSOLE-POPOVER-043 |
| SSE duplicate-marker write (idempotency) | Fixed — arm-1 skip on existing marker | UT-CONSOLE-406-040 |
| Resolution convergence onto the marker | Fixed — ref-keyed ladder, active-message fallback | UT-CONSOLE-406-041/064/088 |
| Prototype-chain membership in marker check | Fixed — `Object.hasOwn` on own properties only | UT-CONSOLE-406-018 |
| Unusable list-row ids / never-trim candidates | Fixed — skip-not-fatal; ids validated as received | UT-CONSOLE-406-089 |
| Blank/padded name guards | Fixed — non-blank AND unpadded required | UT-CONSOLE-CHAT-056, UT-CONSOLE-406-087 |
| Orphan resolution note | Fixed — self-identifying, renders without marker/decidedBy | UT-CONSOLE-BUBBLE-015/016/017/018 |
| Negative-assertion settle gaps | Fixed — clock advanced / positives landed before absence reads | IT-CONSOLE-406-081/083, BANNER-010, stale-fetch cells |
| Agent-only convergence targets | Fixed — arm 4 + resolution active-message lookup | UT-CONSOLE-406-063/066 |
| Exact appended-marker assertions | Fixed — ref + source asserted | UT-CONSOLE-406-062/070/078 |
| Live e2e panel-seat presentation | Fixed — present before probing; per-probe full budgets | e2e/live/helpers.ts (live lane, not in CI) |
| Watchdog keyed to the actionable surface | Fixed — restored marker never disarms a later live RR | UT-CONSOLE-406-032, IT-CONSOLE-APPROVAL-PICKUP-007 |
| Marker renders pending copy even when resolved | Deliberate — marker is the inert transcript fact; the side card flips its label | §1 row 6; UT-CONSOLE-BUBBLE-017 |
| Exactly one keyed ApprovalCard (last-write-wins) | Deliberate — replacement semantics; two pending RARs named as the RAR-08 behavior change | §1.3; PR body |
| Restored-marker watchdog bound (600s per RR) | Owner-ruled adjacency residual + bounded resync | §6 residuals 2/3; UT-CONSOLE-406-032 |
| SSE-only marker with no status metadata → no side card | Named residual — the status path is the pickup contract | §1 row 2; IT-CONSOLE-406-001 |
| First read-order match among multiple list rows | Deliberate — existence is the claim, never attribution; navigation-only determinism | §1 row 5 |
| `findApprovalMessageIndex` truthy rrId guard | Fail-safe — blank rrId is never a valid identity (candidate validation rejects it) | approval-ref.ts |
| Marker + foreign resolution on ONE message | Reachable (marker write arm 3 RR-converges onto a turn message already hosting another RAR's resolution; restore validates the two shapes independently, no pairing check) — renderer renders BOTH, note self-identifying, never borrows the marker's ref | UT-CONSOLE-BUBBLE-017/017b |
| e2e helper internals carry no vitest cells | Live-suite surface; a unit harness for them is synthetic-cell debt | repo test conventions |
| `.kn-agent-content` pairing selectors | The class is the co-location mechanism; assertions pin the business pairing | the two pairing cells |
| `subscribeCalls` as discriminating evidence | The cell asserts the observable and uses the count to discriminate the delivery path | the delivery-path cell |
| turnCurrent fence duplication in ~9 pre-branch siblings | Consolidating stable pre-branch code expands the diff against minimal-diff merge discipline; owner follow-up | this table |
| The #402 forward-seam exports | Waiver 46153e25 | `.opencodereview/waivers.json` |
| Integration fixture shape divergence (top-level vs spec-nested) | Both shapes accepted by the shared DTO mapper | the passing cells |
| Whitespace-policy asymmetry (candidate guard vs shape garbage) | The never-trim principle governs the server-owned `approval_ref` candidate, not malformed payload shapes | §1 row 5 |
| Popover-suppression negatives in UT-CONSOLE-406-004 | The panel-mount rerender in the same cell is the positive control | UT-CONSOLE-406-004 |

## 8. Loop process

The review loop on this branch is governed by the amended `ocr-gate-loop` and `coderabbit-review-loop` skills — load both before the first pass; classify findings (new / re-derived receipt / fix-induced) before fixing, and exit on the severity trend, not the raw count. Full provenance for the #406 loop amendments (five escalations on a healthy branch) lives in the ocr-gate-loop skill's Provenance section and this branch's git history.
