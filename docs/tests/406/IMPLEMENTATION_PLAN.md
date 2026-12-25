# Implementation Plan: #406 — Approval surface split (transcript reference marker + permission-gated side card, RAR-08/NAV-04)

Status: ephemeral plan, **revision 3 — post-implementation review fixes folded (two parallel area reviews converged: HIGH popover side-card suppression via `useChatSurfaceMode` + `UT-CONSOLE-406-004`; MED idempotent SSE marker write + resolution convergence onto the marker message, `UT-CONSOLE-406-040/041`; LOW e2e denied-probe re-check; LOW sideCardResolution name-match hardening)**. Revision 2 was the pre-implementation adversarial review (9 findings folded).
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
| 2 | Live `approval_request` handling | `useChat.ts` keeps the shape validation + malformed-error path, but writes ONLY the marker (`approvalRef: { ref: parsed.name, source: "live-rar" }`) — the full payload (including `review_token`) is DISCARDED from the transcript. | Card content must come only from the authoritative read; a decision must bind to the read the reviewer saw (kubernaut#2760). The side card is ALWAYS fetch-fed (`kubernaut_get_approval_request` caches `reviewToken` on fetch, `ChatContainer.tsx:653-655`), so the SSE-supplied token is redundant **only when the status path runs**. **Named residual (review finding 2, accepted):** a live SSE `approval_request` with NO `AwaitingApproval`/`approval_request_name` status metadata now yields the marker only — no side card, no action surface (previously actionable via the SSE token). The status path (incl. the #295 watchdog replay) is the pickup-correctness contract; the residual is the owner-accepted marker semantics. `IT-CONSOLE-APPROVAL-001` is rewritten to drive the status path |
| 3 | Side card | Owner-held state `sideCardApproval: ApprovalRequest \| null` + `sideCardResolution`, fed by the EXISTING `kubernaut_get_approval_request` fetch effect (unchanged triggers/fences/latches). Rendered by `ChatPresenter` as a distinct card region between header and transcript (panel mode only), reusing the `ApprovalCard` component for content + Approve/Decline + reason + confirmation. Actions route through the EXISTING `handleApprove`/`handleDecline`/`dispatchApprovalDecision` path — RAR audit path unchanged | No new entitlement surface; one-click action without navigating away; approvals page remains the full journey |
| 4 | Permission gating | `kubernaut_get_approval_request` permission-denied → `approvalDenied` latch stays (watchdog disarm), the denied BANNER and the denied card render are REMOVED. A denied user sees only the inert marker. | RAR-08/NAV-04: users without approval rights never see approval UI of any kind; marker is conversation content, carries no approval data/actions |
| 5 | Verification seam (trust rule) | New pure module `packages/ui-core/src/lib/approval-ref.ts`: `isApprovalRefCandidate(value): string \| null` (nonempty-string validation of untrusted input), `verifyApprovalRefAgainstApprovalsList(ref, items)` (matches the approvals LIST read family's `parentRequestId === ref` — **existence only: ANY match ⇒ existence verified, never attribution**; the list read's ordering is not contractual; applies to RR-id candidates, i.e. the #402 session-events source), `approvalRefMarkerFromSessionEventPayload(payload)` (spec-shape extraction). **Scope (review finding 5):** the live-rar candidate's control-bearing verification IS the `kubernaut_get_approval_request` read gating the side card (forbidden/missing ⇒ no side card); the list-family verification is for RR-id candidates only. Unit-pinned against the pinned spec + the approval-live list mapping; consumed by #402's adapter later | Console-side verification is the control-bearing component; the list read (`kubernaut_list_approval_requests` → `ApprovalListItem.parentRequestId` from `record.remediation_request`) is the authoritative approvals read family for RR-id candidates |
| 6 | Marker rendering | New `ApprovalRefMarker` region inside `AgentBubble` (replaces the `ApprovalCard` render): inert text ("Approval required — <ref>"), resolution note when resolved, NO link, NO actions, mount-agnostic inside the transcript (no new suppression logic — review finding 7: the popover presenter seam is unwired #377 dead-but-tested layering; the marker is transcript content, not a decision control) | AC1; rule 6 keeps decision controls off the popover |
| 7 | Watchdog / dedup rekey | `hasRenderedApproval` and `findApprovalMessageIndex` rekey from `approvalRequest` to `approvalRef` (marker presence / `ref` match), preserving the console#115 convergence semantics; the status fetch converges the marker onto the turn message and separately sets `sideCardApproval` | Same pickup-correctness contract (#295), new projection |
| 8 | Persistence | `toSnapshotMessage` persists `approvalRef` (validated shape; `HistorySnapshotMessage` gains the optional field); `projectRestoredMessage` restores it via the validated sub-projection; `isHistorySnapshotMessage` validates it. `RESTORE_REJECTED_KEYS` unchanged (`approvalRequest` still rejected). **No `version` bump (review finding 9): additive optional field, allowlist projection — older readers drop it benignly** | The marker is the durable lightweight reference; a tampered marker can only influence inert text (no action surface, no link), so D7's actionable-content rule holds |
| 9 | Live e2e helpers | `e2e/live/helpers.ts`: `isApprovalRequested` keeps targeting the Approve button (now in the side card); the `.kn-approval-denied` detection helper is updated to the removed-surface reality (marker presence + no side card) | Live-lane parity; not run in this repo's CI gates |
| 10 | Docs | ADR-014 Rev 1 rule 6 dated amendment note (approval surface split per #406: transcript marker + permission-gated panel side card); `chat-parity-inventory.md` + `screen-contracts.md` approval-card lines updated | Merge discipline: plans/ADRs stay current |

**Out of scope:** #402's catch-up read adapter; RAR authorization semantics; the approvals page journey; kubernaut#2903 read scope; any cross-source join to "fix" the accepted adjacency residual.

### 1.1 RAR-keyed site rekey table (review finding 1 — blocking)

Every site that today matches messages by `approvalRequest.name` must be rekeyed when messages stop carrying `approvalRequest`:

| Site (`ChatContainer.tsx`) | Today | After #406 |
| --- | --- | --- |
| `dispatchApprovalDecision` card-token lookup (~1434) | `messages.find(m => m.approvalRequest?.name === rarName)?.approvalRequest?.reviewToken` | `sideCardApproval?.name === rarName ? sideCardApproval.reviewToken : undefined` (plus the `approvalReviewTokensRef` cache, unchanged) |
| `refreshApprovalBinding` card rewrite (~1339-1343) | maps messages by `approvalRequest.name` | updates `sideCardApproval` state (RAR-name match), token cache unchanged |
| `stripCardBindingToken` (~1366-1374) | strips `reviewToken` from messages + cache | strips from `sideCardApproval` state + cache |
| `handleApprove`/`handleDecline` resolution write (~1619-1623, ~1637-1641) | `msg.approvalRequest?.name === rarName` | `msg.approvalRef?.ref === rarName` (the live marker's ref IS the RAR name) |
| presenter `approvalDecisionPending` (~2354) | keyed off `msg.approvalRequest?.name` | `pendingApprovalDecisionRars.has(sideCardApproval.name)` on the SIDE CARD (review finding 4) |
| `isInvestigationEngaged` (`query-intent.ts:20`) | `!!m.approvalRequest` arm | `!!m.approvalRef` arm (review finding 3) — a marker-bearing turn stays investigation-engaged |
| owner return / presenter | `approvalDenied` consumed by the presenter banner | latch stays owner-internal (watchdog disarm); REMOVED from the owner return + presenter; `ChatContainer.followup.test.tsx`'s `buildStubOwner` updated (review finding 6) |

### 1.2 Side-card pending guard (review finding 4)

The side card's `ApprovalCard` receives `decisionPending={pendingApprovalDecisionRars.has(sideCardApproval.name)}` — the R18-4 owner-held in-flight guard survives the split. Cell: a second Approve click while the first dispatch is in flight dispatches exactly one `kubernaut_approve`. (Covered by the existing `IT-CONSOLE-APPROVAL-DECISION-003` R18-4 family, which drives the side card.)

### 1.3 Post-implementation review round (rev 3)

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
- watchdog pickup cells (#295 family): rekeyed to marker/side-card, same bounded-resync semantics; **a restored marker never disarms a subsequent live RR's watchdog** (review finding 8 — restored markers newly satisfy the rekeyed predicate; the `rrId === effectiveRrId` + `i >= lastUserIdx` guards must hold under restore).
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

## 7. OCR gate coverage map (consolidated recall pass, 2026-12-24)

Round 1 (gate, base 052011a @ 1082b69): 8 findings, 8 open (after waivers).
Round 1's gate findings and their resolution; every fix batch re-runs the
repo gates at its exact HEAD. Probe cells: UT/IT-CONSOLE-406-076b/077/078/079.

| Finding (verbatim gist) | Code location | Probe | Observed result |
| --- | --- | --- | --- |
| Hand-rolled localStorage.setItem snapshot duplicates the file's seedSnapshot helper | ChatOwner.history.test.tsx IT-CONSOLE-406-003 | existing IT-406-003 (unchanged assertions) | seeding now via seedSnapshot; cell passes |
| Arm-1 comment overclaims ("marker … means the approval fact is already on record") — restored markers are untrusted candidates | approval-dedup.ts arm 1 | UT-406-076/076b (suppression is presentation-level, source-blind) | prose reframed to duplicate-PRESENTATION; cells pin suppression by ref only |
| UT-076 fixture realism: restored marker used the resync-seam source; snapshot restore preserves the original source | approval-dedup.test.ts UT-406-076 | UT-406-076 (live-rar restored) + UT-406-076b (session-approval-ref, source-blindness) | both cells pass |
| Inline `import("../hooks/useChat").ApprovalResolution` duplicates the top-level import | approval-dedup.test.ts:173 | compile (tsc -b) | removed; no new error files |
| Arm-3 docblock claims an adoption write the code cannot reach | approval-dedup.ts:101-103 | UT-406-068 (unchanged assertions, re-titled) | prose corrected: convergence target carries the RR id by construction |
| UT-068 title claims "adopting the RR id when missing"; fixture already carries rrId | approval-dedup.test.ts:207 | UT-406-068 | re-titled to the pinned behavior |
| Resolution idempotency keys on RAR name only — a differing-decision redelivery is dropped | approval-dedup.ts:187 | UT-406-077 (differing-decision redelivery suppressed) | deliberate: name IS the decision's terminal identity server-side; documented + pinned |
| turnCurrent() fence only on the approval branches; sibling mutating branches unguarded | useChat.ts handleStatusEvent | full useChat suite | fence hoisted to the top of handleStatusEvent (one shared invariant) |

Sibling sweeps from the same review's evidence sample (fixed in the same
batch to prevent regeneration):

| Pattern | Location | Resolution |
| --- | --- | --- |
| Stale "retained card"/"parity" prose post-#406 | ChatContainer.tsx (side-card state comment, dispatch docblock, fence scope note) | reworded to marker/side-card anchors |
| Arms 2–4 triplicated clone-spread-assign | approval-dedup.ts | one shared `stampMarker` helper |
| Arm-2 doc claims "never splits" but the collision case falls through | approval-dedup.ts arm 2 | prose states the split; UT-406-078 pins it |
| isApprovalRequest still demands pre-#406 card fields the marker discards | useChat.ts | tightened to non-empty name; UT-406-079 pins acceptance; UT-CHAT-056 updated |
| e2e marker probe strict-mode risk with 2 markers | e2e/live/helpers.ts isApprovalDenied | `.first()` |
| e2e denied probe reads a decided RAR as RBAC gap | e2e/live/helpers.ts isApprovalDenied | "Resolved approval request" side-card state accepted as pass |

Preemption pass (fixture-building fresh-eyes review, 2026-12-24, base 2e27995):
five adversarial interleavings built and run; ALL PASSED — no production
defect exposed; each pins an interleaving no existing cell covered.

| Fixture (adversarial interleaving) | Cell | AC | Observed result |
| --- | --- | --- | --- |
| Malformed-then-valid approval_request artifacts in ONE turn: error surfaces AND the valid marker still renders (exactly one) | IT-CONSOLE-406-081 (integration) | AC1 | pass |
| Restored marker + live SSE marker + status-path fetch for the SAME RAR: one marker, side card still renders (idempotency across the restore boundary, D10) | IT-CONSOLE-406-082 (history) | AC5/AC2 | pass |
| Denied read for a SECOND RAR after an authorized card rendered: first card stays decidable, no denied UI for the second | IT-CONSOLE-406-083 (status-stream) | AC2 | pass |
| Denied read on RR-A does not carry to rotated RR-B: per-RR approvalDenied reset, B's authorized read renders the card | IT-CONSOLE-406-084 (status-stream) | AC2 | pass |
| Approve whose card is replaced mid-dispatch by a second RAR: dispatch carries A's review_token (the read the reviewer saw), resolution lands on A's marker only, B stays decidable | IT-CONSOLE-406-085 (status-stream) | AC3/AC4 | pass |

Interleavings probed and found ALREADY covered (no new cell, per the
no-padding rule): malformed-only and valid-only artifact cells
(UT-CONSOLE-CHAT-062/079, IT-CONSOLE-406-001); prior-turn/restored marker
idempotency at the ladder level (UT-406-040/076/076b); resolution onto
active-message-mid-stream (UT-406-041/064 by composition); popover×card and
panel×card (UT-406-004); restored read-only × action surfaces
(IT-406-003/167-008); save/restore round-trip stripping resolution while
keeping the marker (chat-history-store D7 redaction cell + UT-406-020/023);
tampered marker variants (UT-406-021/022).

Gate closure round (post-ack fresh-history round 1, base 052011a @ cf9efef):
5 findings, 5 open. All five are prose/test-hygiene class — no production
behavior change; no new cells needed (each finding's behavior is already
pinned by an existing cell).

| Finding (verbatim gist) | Code location | Probe | Resolution |
| --- | --- | --- | --- |
| statusOpts dereferenced via `!` before asserting the rr_id-effect subscription fired | ChatOwner.history.test.tsx IT-CONSOLE-406-082 | existing IT-406-082 (unchanged assertions) | added the file's own `waitFor(subscribeRRStatus called with rr-live-1)` guard before the captured-handler call |
| Three new tests use a fixed 600ms real-timer sleep to cross the send-lock settle window | useChat.test.ts UT-406-040/041 + one | existing cells (unchanged assertions) | one shared `settleSendCooldown()` helper (file's pre-existing CHAT-002/-047 pattern; the 500ms lastSendRef cooldown has no observable to waitFor); all six sites in the file now use it |
| New 406-004 describe lacks afterEach(cleanup) — DOM leaks on assertion failure | ChatContainer.followup.test.tsx UT-406-004 | existing UT-406-004 | afterEach(cleanup) per the sibling convention (lines 167/611); inline cleanup() removed |
| Watchdog disarm prose says "a rendered marker" but hasRenderedApproval requires marker + verified side card | ChatContainer.tsx rr-watchdog comment | IT-CONSOLE-406-080 (pins marker + failed read stays armed) | prose corrected at all three anchors (arming, stay-armed, disarm) |
| dispatchApprovalDecision comment claims resolution records "via applyApprovalResolutionWrite"; the decision handlers write an inline RAR-scoped map | ChatContainer.tsx dispatch docblock / handleApprove / sideCardResolution memo | UT-406-041 + useChat approval_request_resolved ladder cells pin both shapes | prose corrected to state the two write shapes side by side (ladder for live events; inline authoritative map for confirmed decisions — no host guard / orphan arm by design) |

Gate closure round 2 (base 052011a @ 0cc4c9d): 4 findings, 4 open.

Confirming-pass ensemble round (2026-12-26, base 052011a @ a08ab21): the
4-run OCR ensemble (2× variant-B-354, 1× B-354-prime, 1× variant-A) returned
37 raw findings → 30 deduped clusters. Blame-RCA classification: every flagged
line is #406-branch code; none is a regression of pre-branch behavior. Three
HIGH clusters (all one run) FAILED probe verification; the feature-surface
medium clusters ground to standing decision records or owner-ruled residuals.
Disposition: 16 clusters fixed in the closing batch (commit below), 14
rejected/settled with receipts.

| Cluster (severity, corroboration) | Disposition | Receipt |
| --- | --- | --- |
| [HIGH] AgentBubble marker renders pending copy when resolved (1/4 runs) | REJECTED — settled | plan §1 scope decision 6 specifies exactly this render (inert "Approval required — <ref>" + resolution note); the side card is the action surface and suppresses itself on resolution (ChatPresenter aria-label flip) |
| [HIGH×2] e2e helpers bare strict Approve locators multi-RAR (1/4 runs) | REJECTED — unreachable shape | producer audit: exactly ONE keyed ApprovalCard renders (ChatContainer.tsx single `sideCardApproval` aside); the "two RARs produce two markers" comment covers MARKERS (one per message), not decision controls |
| [MED] watchdog never disarms on restored stale-rrId marker (2/4 runs) | REJECTED — bounded + owner-ruled | UT-CONSOLE-406-032 pins the restored-marker adjacency residual as owner-ruled; `APPROVAL_PICKUP_WATCHDOG_MS` (600s per-RR bound) refutes "rest of the session" — worst case is bounded extra resyncs with the card decidable |
| [MED] watchdog no exit for SSE-only marker without rarName (2/4 runs) | REJECTED — bounded + producer contract | same 600s bound refutes "forever"; the backend replays phase + approval_request_name on EVERY subscribe at AwaitingApproval (useRRStatus contract, ChatContainer.tsx #295 comment) |
| [MED] side-card last-write-wins ordering (1/4 runs) | REJECTED — deliberate | documented DELIBERATE replacement semantics (ChatContainer.tsx 4982606523 comment); the decision binding stays self-consistent (token travels with the card content) |
| [MED] marker/resolution name pairing (1/4 runs) | REJECTED + hardened | orphan/mismatch arms documented at the sideCardResolution memo; the resolution note now renders its own name (fix below), making the orphan self-identifying |
| [MED] statusOpts optional chaining masks missing handler | FIXED | handler asserted present (and bound) before invocation, ChatOwner.history.test.tsx |
| [MED] helpers mount guard cannot distinguish presentation failure | FIXED (fix-induced on a08ab21's guard) | `presentPanelSeatForDecisions` returns "panel"/"already-panel"/"cannot-present"; `isApprovalDenied` declines to judge on "cannot-present" instead of reading absence against an unmounted seat |
| [MED] isApprovalDenied 3× budget + "SAME budget" prose | FIXED (prose) | comment now states each sequential probe gets the FULL timeout (worst case 3×), per the no-shrinking-remainder rationale |
| [MED] AgentBubble branches uncovered in AgentBubble.test.tsx | FIXED | UT-CONSOLE-BUBBLE-015/016/017 (marker inertness; self-identifying orphan; marker+resolution pair) |
| [MED] turnCurrent fence duplication (~9 inline siblings) | REJECTED — merge discipline | the sibling expressions predate the branch; consolidating stable code expands the PR against the minimal-diff merge discipline (owner follow-up material, not gate scope) |
| [LOW] orphan resolution renders no name (3/4 runs) | FIXED | resolution note renders "Decision <name>: …" — self-identifying in the orphan case; regex-based sibling assertions unaffected |
| [LOW] whitespace-only name passes isApprovalRequest | FIXED | non-BLANK guard (`trim()`), pinned in UT-CONSOLE-CHAT-056; sibling parity in isApprovalResolution pinned by UT-CONSOLE-406-087 |
| [LOW] stories miss orphan-resolution boundary (2/4 runs) | FIXED | WithOrphanedApprovalResolution story |
| [LOW] APPROVAL_REF_SOURCES hand-duplicated union | FIXED | `satisfies Record<ApprovalRefSource, true>` — drift is now a compile error |
| [LOW] verifyApprovalRefAgainstApprovalsList returns unvalidated row id | FIXED | blank/non-string row id verifies nothing |
| [LOW] hasApproval stale naming | FIXED | renamed hasApprovalRef |
| [LOW] statusTextOf "two approval branches" comment | FIXED | enumerates the actual branches |
| [LOW] line-number citations in ChatOwner history comment | FIXED | cites IT-CONSOLE-167-003/012 instead |
| [LOW] UT-CHAT-055 overclaiming title | FIXED | states the predicate's actual contract (extra fields ignored) |
| [LOW] useChat.test turn-2 causal comment | FIXED | names arm 1 (transcript-wide idempotency) as the mechanism |
| [LOW] integration helper hardcoded jsonrpc id | FIXED | generic response echoes the request's own id |
| [LOW] refreshApprovalBinding returns true when card kept for a different RAR | REJECTED — contract misread | the doc contract is "true = the re-read succeeded and supplied a binding" (cached); the prev-mismatch arm is unreachable from dispatch (onApprove binds the card's own name) |
| [LOW] helpers guard-behavior unit coverage demand | REJECTED — convention | e2e/live helpers are live-suite surface (no vitest convention exists for them; adding one manufactures synthetic-cell debt, Hard rule 7) |
| [LOW] `.kn-agent-content` pairing selector (2 cells) | REJECTED — preference | the assertions pin the business pairing (marker+resolution co-located); the class is the co-location mechanism |
| [LOW] subscribeCalls as primary evidence | REJECTED — discriminating probe | the cell asserts the observable (card renders, reads ≥ 2) AND uses the subscribe count to discriminate the delivery path (resync vs the still-live original subscription) |

Gates at the fix HEAD: ui-core vitest 3191 passed / 2 skipped; repo lint
0 errors; `tsc -b packages/ui-core` — the 16 error-file baseline set is
UNCHANGED (verified by before/after stash diff, zero new files).

Confirming-pass ensemble round 3 (2026-12-26, base 052011a @ ecad2f7,
post-batch): 4 runs (config receipts: variant sha256 7bc20e19×2 = B-354,
eaf65cbc = B-354-prime, 199de750 = variant-A; the SERVED-list writer is a
known cosmetic defect — empty against any file set), 36 clusters. One
fix-induced HIGH was probe-verified REAL and fixed; the rest split as
below. (Round 2 was invalidated: run3 corrupt 'LLM completion error:
context canceled', union never produced.)

| Cluster (severity, corroboration) | Disposition | Receipt |
| --- | --- | --- |
| [HIGH×3] `marker.source in APPROVAL_REF_SOURCES` walks the prototype chain ("toString"/"constructor" pass) | FIXED (fix-induced — introduced by the ecad2f7 Record change) | `Object.hasOwn` membership; prototype-key probes pinned in UT-CONSOLE-406-018 |
| [MED] list-row id trim/short-circuit inconsistency in verifyApprovalRefAgainstApprovalsList | FIXED (fix-induced refinement) | validated AS RECEIVED (non-empty, never trimmed — UT-406-010 parity); unusable rows SKIPPED not fatal; pinned UT-CONSOLE-406-089 |
| [MED] whitespace-padded name accepted but unusable downstream | FIXED | guards now require non-blank AND unpadded (`trim() === name`), request + resolution; probes in UT-CONSOLE-CHAT-056/UT-406-087 |
| [MED] turn-2 marker-free assertion can pass vacuously | FIXED | positive gate: second agent message asserted landed before the negative read (useChat.test dup-marker cell) |
| [MED] helpers budget prose understated worst case | FIXED (prose) | present-step budgets + sequential full-timeout probes stated (~4× timeout + 20s worst) |
| [MED] arm-2/active-message divergence (resolution on a DIFFERENT message than the live turn) unpinned | FIXED | UT-CONSOLE-406-088 pins arm 2 winning over the active-message stamp |
| [MED] resync-seam fixture provenance (UT-406-076b) + arm-1 "ANY source" prose | FIXED (prose) | comment states the shape is CONSTRUCTED (the real seam's ref is the RR identity, never a RAR name); arm-1 prose bounds the source dimension |
| [LOW×3] role filter missing on name-fallback arm + arm-2/marker-idx lookups | FIXED | agent-only convergence targets (suppression `some` stays role-blind, fail-safe, receipted in prose) |
| [LOW] "Pure" docblock overclaim (Date.now() stamps) | FIXED (prose) | "never mutates; same reference on no-op" — determinism claim removed |
| [LOW] statusTextOf `join("") \|\| ""` dead fallback | FIXED | removed |
| [LOW] resolution-note a11y parity (role="note") | FIXED | sibling parity with the marker |
| [LOW] decidedBy-absent branch unprobed | FIXED | UT-CONSOLE-BUBBLE-018 |
| [LOW] custom otherCall hardcodes jsonrpc id | FIXED | echoes body.id (sibling sweep of the ecad2f7 default-arm fix) |
| [LOW] triplicated resolution factory | FIXED | one module-level factory |
| [MED] AgentBubble pending copy when resolved (2/4 runs) | REJECTED — settled (re-derive) | plan §1 row 6; the pair is now deliberately pinned by UT-CONSOLE-BUBBLE-017 |
| [MED] out-of-order status reads resurrect stale side card | REJECTED — deliberate (re-derive) | documented replacement semantics (4982606523); token travels with card content |
| [MED] slow in-flight read reads as RBAC-gap alarm | REJECTED — bounded probe (re-derive) | full-budget sequential probes; the alarm text itself instructs live re-verification |
| [MED] assertApprovalGateReachable conflates cannot-present with no-gate | REJECTED — pre-#406 contract | isApprovalRequested reads false exactly as before the helper existed; callers proceed on no-gate |
| [MED] restoredReadOnly suppression class outside the mount guard | REJECTED — unreachable in live specs | D7-documented; live e2e specs never restore a read-only session |
| [MED×2] status-stream negative assertions lack falsification power | REJECTED — positive assertions present | tokenA pinned exactly at 2039-2042; denied-RAR fetch positively asserted at 1434-1436 |
| [LOW] mount-agnostic marker probe demand | REJECTED — settled | ADR-014 rule 6: the marker is transcript content, not a decision control (pinned UT-406-004/POPOVER-043) |
| [LOW] integration fixture shape divergence (top-level vs spec-nested) | REJECTED — benign | both shapes accepted by the shared DTO mapper (pinned by the passing cells) |
| [LOW] popover re-check unreachable | REJECTED + prose | rule-2 floating-window reclaim is a reachable mid-probe race; comment now states it |

Gates at the round-3 fix HEAD: ui-core vitest 3194 passed / 2 skipped;
repo lint 0 errors; `tsc -b packages/ui-core` — 16-file error baseline
unchanged.

Confirming-pass ensemble round 4 — TERMINAL (2026-12-25, base 052011a @
e994bfc, post-batch): 4 runs, receipts VALID this round (range
052011a...HEAD, files: 24; variant sha256 pattern 7bc20e19×2 /
eaf65cbc / 199de750). Raw 45 findings (run1 15, run2 8, run3 13, run4 9) →
35 clusters. Per the charter this was the LAST ensemble: a non-clean
union here is the STOP-and-report signal, so NO fix batch ran. Blame-RCA
classification of the 35 clusters:

- ZERO new feature-surface defects. The #406 feature surface (marker,
  resolution note, side card, watchdog, dedup ladders, guards) produced
  no actionable finding that survives its standing receipt.
- ~12 clusters are the loop's own e2e PROBE surface (helpers.ts) auditing
  the ecad2f7/e994bfc mount-guard and budget changes: popover re-claim
  races, cannot-present fail-open vs fail-closed, mutating-probe nature,
  double presentation cost, and the now-dead "Resolved approval request"
  fallback branch (the Approve button renders disabled when resolved, so
  the earlier positive probe returns first — behavior correct, branch
  dead). These are fix-induced probe-preference artifacts at falling
  severity, each with its tradeoff dispositioned in the helpers' own
  comments; the RBAC alarm text itself instructs live re-verification.
- Re-derived receipts with standing dispositions: the #402 forward-seam
  exports (= waiver 46153e25), the `.kn-agent-content` pairing selector
  and the redundant negative token assertion (receipted r3), the
  integration fixture-shape divergence (receipted r3), the
  whitespace-policy asymmetry (receipted r3 — never-trim governs the
  approval_ref candidate, not shape garbage).
- Genuinely new LOW hygiene, LEFT OPEN for the owner (not fixed per the
  charter's stop rule): UT-CONSOLE-406-089 sits in the wrong describe
  block (3/4 runs); the arm-4/activeIdx lookups lack the
  `role === "agent"` filter their adjacent r3 comment claims ("like every
  stamp arm"); missing-name probe for isApprovalResolution; appended-
  marker assertions omit the `source` field (UT-406-062 siblings); settle
  gaps before trailing negatives in two status-stream/integration cells;
  popover-phase negatives in the followup cell lack a positive control;
  UT-406-014 pins the non-contractual list read-order; rrId truthy vs
  undefined guard-style drift; the name-mismatch (orphan + foreign
  marker) AgentBubble boundary is unpinned.

Severity trend across the four ensemble rounds: r1 3 HIGH (all refuted) →
r3 1 real fix-induced HIGH → r4 HIGHs are single-run probe preferences on
the loop's own probe code; majority-LOW, falling severity, zero
feature-surface — the amended skill's two-pass terminal shape (Exit
criteria §2), but the count is non-zero, so the mechanical stop rule
governs: STOPPED, reported to the owner. Stage 2 (the recorded gate pass)
was NOT reached; `.opencodereview/gate-pass.json` still carries the
escalation marker from b6ac714 (escalated: true, 7 findings) — the
owner's `--ack` is required before a recorded pass can happen.

| Finding (verbatim gist) | Code location | Probe | Resolution |
| --- | --- | --- | --- |
| setItem→getItem→parse roundtrip re-reads a local variable — exercises no store behavior | chat-history-store.test.ts D7 cell | same cell (unchanged intent) | asserted directly on the store's own save projection (`saved.approvalRef`); roundtrip removed |
| Round-1 edit left the dispatch docblock garbled (sentence cut mid-clause) | ChatContainer.tsx dispatch docblock | compile + read | fix-induced by round 1's batch; rewritten as two complete paragraphs (contract prose + separate write-shape note) |
| [high] MOUNT CONSTRAINT inverted: live specs open the case-less session in the POPOVER; #406 suppresses the side card there, so every approval probe reads false / assertApprovalGateReachable throws | e2e/live/helpers.ts isApprovalDenied comment + assertApprovalGateReachable path | mount facts verified against ChatPopover/AgentBubble/InvestigationChatHost + spec flows | `isApprovalRequested` now presents the panel seat first (new `presentPanelSeatForDecisions`: popover's own "Open panel →", rule 5; no-op when already at the panel); every Approve/Decline click site verified to reach the probe through assertApprovalGateReachable or presentCaseAtSeatViaList |
| [high] Same mount-constraint error on `approveIfRequested` + spec direct clicks | e2e/live/helpers.ts isApprovalRequested / approveIfRequested | same | same shared fix (one probe, all callers); isApprovalRequested/isApprovalDenied prose corrected to describe the present step |

## 8. Loop-process amendment (owner-directed, 2026-12-26)

The review loop's failure modes on this branch (five escalations, patch-on-patch
churn, synthetic-probe debt) are receipted in the ocr-gate-loop skill
(~/.agents/skills/ocr-gate-loop/SKILL.md, "Lessons from the kubernaut-console
#406 loop"). The operative rules: load both loop skills before the first pass;
test code and comments get production-grade discipline; the repo's pyramid
invariant is a lawful rejection of a review demand; classify findings
(fix-induced / re-derived receipt / new) before fixing; exit on severity trend
(zero new actionable AND zero feature-surface findings across two consecutive
passes), not on the raw count. Applied retroactively: the closer-loop's two
synthetic append-arm probes were rejected under the pyramid invariant and
removed in the clean re-apply.
