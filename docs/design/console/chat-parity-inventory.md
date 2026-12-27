# Chat production-parity inventory — #238 investigations.workspace conversation surface

**Status: analysis artifact.** This document is the acceptance checklist for
issue
[#238 (Wire the investigations.workspace conversation surface)](https://github.com/jordigilh/kubernaut-console/issues/238).
It maps every piece of information and every supported interaction the
existing chat displays to its equivalent — or its gap — in the new
`investigations.workspace` surface. It implements nothing and authorizes
nothing. #238 remains blocked on #184's qualified identity/session evidence;
this inventory is the unblocked preparation.

## Governing decisions

1. **Production-parity hard gate (owner decision, 2026-10-30).** Before the
   chat moves into the workspace, the new design must preserve all
   information and supported interactions of the existing Console: typed
   findings/metrics, workflow recommendations **and** ruled-out
   alternatives, read-only parameters, divergence/alignment/recovery
   warnings, lifecycle/verification/connection/error states and action
   distinctions. A simplified conversation was acceptable for layout
   studies only, never implementation.
2. **Approval relocation is accepted (not a gap).** Approval decision
   information already moved to the independent review shell
   (`approvals.inbox` / `approvals.review`); decision widgets are not
   inserted in chat. Rows below mark approval-decision items
   **RELOCATED** and exclude them from the gap count.
    The **#406 completion (2026-12-24):** the approval surface split landed —
   the transcript now carries ONLY the durable `approval_ref` reference
   marker (never the card, live or resynced), and the action surface is a
   permission-gated side card on the investigation panel fed solely by the
   authoritative `kubernaut_get_approval_request` read (RAR-08/NAV-04;
   ADR-014 Rev 1 rule 6). Rows A22 and B16 below describe the pre-#406
   chat-resident surfaces; their semantics live on in the side card with
   the review shell unchanged as the full journey.
3. **No backwards compatibility (owner decision, 2026-12-07).** The old UI
   is deprecated with no dual-run, no compat shims, no legacy entry points.
   Parity means the new surface must stand alone with everything the old
   chat offered; the old chat is a requirements source, not a surface to
   preserve. Per
   [ADR-011](../../adr/011-legacy-chat-path-deprecation.md), the legacy path
   (`ChatContainer`'s public legacy owner, the no-argument `useChat`, and
   the tab-global `sessionStorage` keys) retired with the #238 migration
    (deleted in #294).
4. **One canonical conversation.** The
   [Stage 4 matrix](investigation-stage-4-matrix.md) and the `#236` route
   both record: no second chat is created; the workspace conversation
   surface must reuse the existing chat's shared owner/presenter, scoped
   per investigation (G5 / #168 / #184). The dock layout is a separate
   decision.

## Method and sources

Every claim below was verified by reading the current source in this
checkout (branch `openchamber/chat-parity-inventory-238`, cut from
`origin/main`). Primary sources:

- Legacy/operational chat: `packages/ui-core/src/components/ChatContainer.tsx`
  (`useChatOwner`, `ChatOwnerProvider`, `PageLifetimeChatOwnerProvider`,
  `ScopedChatOwnerProvider`, `ChatPresenter`, `ChatContainer`),
  `packages/ui-core/src/hooks/useChat.ts` (`useChatWithSession`),
  `packages/ui-core/src/hooks/useRRStatus.ts`, and the child presenters in
  `packages/ui-core/src/components/` (`AgentBubble`, `UserBubble`,
  `RCACard`, `WorkflowCards`, `VerificationTimer`, `PhaseIndicator`,
  `ThinkingPanel`, `TypingIndicator`, `StreamingCursor`, `WelcomeState`,
  `InvestigationContext`, `MarkdownContent`, `AgentCTA`, `ApprovalCard`).
- Host/auth shell: `packages/ui-core/src/components/KubernautChat.tsx`,
  `packages/standalone/src/App.tsx`,
  `packages/standalone/src/console/ConsoleApp.tsx`,
  `packages/ui-core/src/console/foundation.tsx` (`ConsoleShell`).
- New surface: `packages/ui-core/src/console/investigations-page.tsx`
  (`InvestigationsPage`, `WorkspaceView`, `CaseView`),
  `packages/ui-core/src/console/investigations-read.ts`,
  `packages/ui-core/src/console/screen-renderers.tsx`,
  `packages/ui-core/src/console/screen-content.ts`,
  `packages/ui-core/src/console/fixture-investigations.tsx`.
- Support libs: `packages/ui-core/src/lib/chat-scroll.ts`,
  `chat-history-store.ts`, `session-state.ts`, `page-chat-session.ts`,
  `mcp-client.ts`, `a2a-client.ts`, `a2a-status-client.ts`,
  `approval-request-dto.ts`, `approval-live.ts`, `query-intent.ts`,
  `phase-rank.ts`, `context-builder.ts`.

"Legacy chat" below means the conversation experience currently reachable
through the mounted chat (the `KubernautChat` → owner → `ChatPresenter`
tree). The legacy tab-global persistence keys are called out separately
where relevant; they retire by design.

## Legend

| Mark | Meaning |
| --- | --- |
| **GAP** | No equivalent in the new surface; #238's implementation must cover it. |
| **PARTIAL** | Some equivalent exists elsewhere in the new console, but not in the workspace conversation surface; #238 must complete or deliberately integrate it. |
| **COVERED** | The new console already has an equivalent (where cited); #238 must preserve it while moving the conversation. |
| **RELOCATED** | Approval-decision information now owned by the independent review shell; accepted relocation, not a gap (decision 2). |
| **RETIRING** | Legacy-only behavior that ADR-011 retires; parity does not require carrying it, but its successor requirement is named. |
| **DEFERRED** | A proposed enhancement, not a parity item: the legacy type allowed the field but no verified upstream supply exists, so nothing the old UI actually displayed is lost. Out of scope until the v1.6 release; the console never invents data a read does not supply. |

Current new-surface baseline (what `investigations.workspace` renders
today): `WorkspaceView` in `investigations-page.tsx` renders, only for a
server-verified relationship — RR ID, workspace session name, session
phase ("Not yet recorded" marker), session creation time (when recorded),
verification method, and an explicit not-live-ready note where the conversation belongs;
"Chat and workflow actions inside the workspace are not supplied by a
qualified surface; no actions render." Unverified/missing/denied/failed
outcomes withhold all session data. Without a host read the route renders
`NotLiveReadyScreen`. The conversation itself currently lives only in the
chat slot mounted at `/` (`ConsoleApp.tsx` keeps it mounted and `hidden` on
every other route; the shell header keeps a "Chat" return link).

## A. Information elements

| # | Item | Legacy source | New-surface status | #238 requirement |
| --- | --- | --- | --- | --- |
| A1 | User message text + timestamp (`UserBubble`) | `components/UserBubble.tsx` | **GAP** | Render user turns with timestamps in the workspace conversation. |
| A2 | Agent narration as Markdown (GFM) | `components/AgentBubble.tsx` → `components/MarkdownContent.tsx` | **GAP** | Same Markdown rendering pipeline for agent text. |
| A3 | Agent message timestamp (hidden while streaming) | `components/AgentBubble.tsx` (`formatTime`, `kn-agent-time`) | **GAP** | Preserve "no timestamp while streaming" semantics. |
| A4 | Investigation context bar: RR ID, alert name, namespace, resource, cluster — live-derived with fallback chain (message → RCA → `statusMetadata`) and namespace de-duplication against resource text | `components/InvestigationContext.tsx`; derived in `ChatContainer.tsx` `useChatOwner` (`alertName`/`namespace`/`resource`/`cluster`) | **PARTIAL** — `CaseView` (`investigations-page.tsx`) shows the *recorded* alert scope/RCA target read-only; nothing live in the workspace | Workspace conversation must carry the live context bar (or its integrated equivalent) with the same fallback chain and explicit absence handling. |
| A5 | RCA findings card: severity label + color, summary, causal chain (explicit or parsed from summary), conclusion, target | `components/RCACard.tsx`; `RCAData` in `hooks/useChat.ts` | **GAP** — `CaseView` shows only "RCA target" as recorded text | Full typed RCA presentation in the workspace decision surface. |
| A6 | RCA metrics: confidence, tool-call count, LLM turns, token usage (prompt/completion/total) with availability gating | `components/RCACard.tsx`; `metricsPending`/`tokenMetricsAvailable` computed in `hooks/useChat.ts` | **GAP** | Typed metrics with pending-skeleton and unknown-vs-zero distinction (see Stage 4 G4/INV-07/08). |
| A7 | Early-RCA metrics-pending skeletons ("not yet available") | `components/RCACard.tsx` (`MetricSkeleton`, `aria-label="… not yet available"`) | **GAP** | Preserve explicit pending presentation, never zero. |
| A8 | RCA fallback text when payload has no causal chain/tool calls (e.g. session_active dedup shape) | `components/AgentBubble.tsx` (`rcaFallbackText`, `data-testid="rca-fallback-text"`) | **GAP** | Preserve the "surface something" fallback. |
| A9 | Workflow recommendation card: name, "Recommended" label, description, risk, read-only parameters (`k=v`), workflow ID (truncated + copy) | `components/WorkflowCards.tsx` (`recommended` card); `WorkflowOption` in `hooks/useChat.ts` | **GAP** | Full recommendation card incl. read-only parameters (hard-gate item). |
| A10 | Ruled-out alternatives: name, "Ruled out" label, `ruledOutReason`, description, ID copy | `components/WorkflowCards.tsx` (`ruledOut` cards) | **GAP** | Ruled-out options with reasons must be presented (hard-gate item). |
| A11 | Target-divergence warning: signal target vs root-cause target (with and without matching workflows; explanatory text when none match) | `components/WorkflowCards.tsx` (`showDivergence` alerts); `TargetDivergence` in `hooks/useChat.ts` | **GAP** | Preserve both variants (hard-gate item). |
| A12 | Recovery signal warnings: "problem_resolved" success alert; "alignment_check_failed" security-concern warning | `components/WorkflowCards.tsx` (`recoverySignal` alerts); `hooks/useChat.ts` (`problem_resolved`, `alignment_check_failed` handlers) | **GAP** | Preserve both recovery warnings (hard-gate item). |
| A13 | Alignment verdict detail: result, flagged/total count, summary, per-step findings (step index/kind/tool/explanation), "remediation blocked" danger alert. (The type's `grounding_review` field exists in `hooks/useChat.ts` but is not rendered today — parity means not rendering it either.) | `components/WorkflowCards.tsx` (`alignmentVerdict` branch); `AlignmentVerdict`/`AlignmentFinding` in `hooks/useChat.ts` | **GAP** | Full verdict presentation incl. per-step findings (hard-gate item). |
| A14 | Verification progress: stabilization-window countdown, progress bar, four named steps (stabilization elapsed / spec hash / alert decay / health) with status icons, retry count, elapsed seconds, detail text | `components/VerificationTimer.tsx`; `VerificationStep` in `hooks/useChat.ts` | **GAP** | Full verification presentation with independent clocks (Stage 4 G2/INV-07/08). |
| A15 | Phase indicator: seven phases (investigation/decision/remediation/verifying/failed/timed_out/complete) with colors, pulse, elapsed timer, verifying sub-status (`ea_phase` + stabilization deadline elapsed/total) | `components/PhaseIndicator.tsx`; `PHASE_MAP` + `bannerPhase` in `ChatContainer.tsx` | **PARTIAL** — workspace shows recorded "Session phase" text only (`WorkspaceView`) | Live phase indicator with the same phase set and sub-status semantics. |
| A16 | Thinking panel: typed entries (reasoning / reasoning_content incl. redacted placeholders / status / investigation / preflight / tool_call), collapsible, elapsed timer, "Discovering workflows" label, auto-collapse on completion | `components/ThinkingPanel.tsx`; `ThinkingEntry` + thinking handlers in `hooks/useChat.ts` | **GAP** | Preserve the typed thinking stream's structure and controls. G3/SAFE-01 constrains the content: safe entry types (status/investigation/preflight/tool_call) and redacted placeholders must remain visible, but rendering private raw reasoning (`reasoning_content`) in the new surface requires the reviewed semantic projection — the legacy default-on raw display is not carried as-is. |
| A17 | Raw-thinking preference: default-on, per-owner preference, `enableRawThinking` config gate, `VITE_SHOW_RAW_THINKING_TOGGLE`-gated header toggle | `ChatContainer.tsx` (`showRawThinking*`); `lib/preferences.ts` | **GAP** | Preference, config gate and toggle semantics survive the move; what they unlock is subject to the G3 projection gate above (see A16). |
| A18 | Welcome state: three phrasing mode hints ("List active alerts" sends; "Investigate …"/"Fix …" fill templates) + example caption; investigate-only mode deliberately not advertised | `components/WelcomeState.tsx` | **GAP** | Empty-conversation onboarding with the same send-vs-fill semantics. |
| A19 | Connection/status banners: status stream reconnecting/lost/unavailable; chat reconnecting/lost/interrupted ("investigation may still be running") | `ChatContainer.tsx` (`ChatPresenter` header spans, `role="status"`) | **GAP** | All six distinct connection messages (hard-gate item: connection states). |
| A20 | Screen-reader live announcements for streaming/connection/status | `ChatContainer.tsx` (`aria-live="polite"` block) | **GAP** | Preserve announcements bounded and meaningful (SAFE-01/G3). |
| A21 | Approval request card + resolution state (decision fields, confidence, evidence, resolution decided-by/override) | `components/ApprovalCard.tsx`; `ApprovalRequest`/`ApprovalResolution` in `hooks/useChat.ts` | **RELOCATED** — independent review shell (`ApprovalsPage`/`ApprovalReviewPage` via `ConsoleApp.tsx`), which renders confidence level, decided-by and related evidence | Not a chat gap by decision 2; the review shell must retain binding safety. |
| A22 | Approval permission-denied notice ("you don't have permission to view the details… contact approver") | `ChatContainer.tsx` (`approvalDenied` block) | **RELOCATED** — access distinctions belong to the review shell's reads. **#406 (2026-12-24): the chat-resident denied notice is RETIRED** — a user without approval rights sees no approval UI of any kind (RAR-08/NAV-04); the denied latch stays owner-internal (watchdog disarm) | Review shell must keep an equivalent denied state; not a chat gap. |
| A26 | Rego policy-evaluation display on the approval surface: policy name, matched rules (the legacy `ApprovalCard` could render these) | `components/ApprovalCard.tsx` (`request.policyEvaluation` block, optional field); `ApprovalRequest.policyEvaluation` in `hooks/useChat.ts` | **DEFERRED** — an enhancement proposal, not a parity gap. The field is optional in the legacy payload and no verified upstream supply exists (sample values in `ApprovalCard.test.tsx` are synthetic); the old UI displayed nothing real, so no displayed information is lost. Upstream must first record policy-evaluation provenance (which policy, which rules matched) on the approval payload; the review shell then renders it through the normal read. Out of scope until v1.6 releases. |
| A27 | Evidence list display (`evidenceCollected`): the legacy `ApprovalCard` rendered the RAR spec's evidence strings as a bullet list | `components/ApprovalCard.tsx` (`evidenceCollected` block); `ApprovalRequest.evidenceCollected` in `hooks/useChat.ts`; mapped from the v1.5 tool design (`kubernaut#1235`/PR #1238: full-spec read incl. evidence) | **COVERED (console side; pending upstream deploy)** — the console consumer of the frozen [kubernaut#2761](https://github.com/jordigilh/kubernaut/issues/2761) contract v1.0 read (`kubernaut_list_approval_request_evidence`) is implemented in the review shell (kubernaut-console [#274](https://github.com/jordigilh/kubernaut-console/issues/274)): per-field-nullable typed mapping with deterministic shape validation, honest per-branch read states, deduped cursor continuation off the server's `next_cursor`, `truncated` surfaced as a distinct page-trim note (AU-6), and a side-panel render that never gates Approve/Reject. The backend tool is not yet deployed, so the live surface fails closed through the normal read-error classification until kubernaut#2761 merges; tests use contract-shaped synthetic payloads, never presented as live. |
| A23 | Restored-conversation notices: read-only restored (with interrupted variant), restored draft notice, history-storage-degraded notice | `ChatContainer.tsx` (`restoredReadOnly`, `restoredInterrupted`, `historyDegraded` blocks) | **GAP** (see F-section successor contract) | The workspace conversation's restore/degrade story must present equivalent honest notices. |
| A24 | Header identity: logo, "Kubernaut Console" title, user initials avatar with sign-out affordance | `ChatContainer.tsx` (`ChatPresenter` header) | **PARTIAL** — the workspace route's header (via `ConsoleShell` in `foundation.tsx`) carries only the host-supplied header actions — the Chat link and theme toggle rendered by `ConsoleApp.tsx` — and no user identity/sign-out element | Sign-out and verified identity display must exist on the new surface (or an accepted shell-level equivalent recorded). **#238 resolution (gated landing): accepted EMBEDDED** — the shared presenter carries its own identity/sign-out header into the workspace unchanged (no presenter forks: the 2026-10-30 hard gate forbids a simplified derivative); recorded as the accepted equivalent, revisitable at the dock-layout decision |
| A25 | Agent narration via `AgentCTA`: a distinct plain-paragraph presentation (per-line, `data-testid="agent-cta"`) used when a message has workflow options, no RCA, and non-empty text — different from the Markdown bubble (empty text renders no narration at all) | `components/AgentBubble.tsx` (`hasWorkflows && !hasRCA && hasContent` branch) → `components/AgentCTA.tsx` | **GAP** | Preserve the third narration rendering path alongside A2. |

## B. Interaction affordances

| # | Item | Legacy source | New-surface status | #238 requirement |
| --- | --- | --- | --- | --- |
| B1 | Message compose: auto-sizing textarea (cap 128px), Enter sends / Shift+Enter newline, disabled send on empty, contextual placeholders ("Type to interrupt…" / "Investigation closed — ask a follow-up question…" / "Send a message…") | `ChatContainer.tsx` (`ChatPresenter` form, `handleKeyDown`, `handleSubmit`) | **GAP** | Composer with all three placeholder states and autosize. |
| B2 | Interrupt-by-send: a new send aborts the in-flight stream; a duplicate-send guard silently drops a send issued within 500ms of the previous one (rate guard, not a queued retry) | `hooks/useChat.ts` (`sendMessage` abort + `lastSendRef`) | **GAP** | Preserve abort-then-send and the 500ms drop guard semantics. |
| B3 | Stop agent response (client stream abort only — distinct from backend cancel) | `ChatContainer.tsx` (`kn-stop-btn` → `cancelStream`) | **GAP** | Preserve the Stop affordance and its distinction from B4. |
| B4 | Cancel investigation (`kubernaut_cancel` via MCP; gated by live rrId, non-terminal, no workflow action, not restored) with cancelling state and a successful-cancellation latch: after the call succeeds, `investigationCancelled` hides the Cancel button and completes the phase even before the status stream reports the terminal RR | `ChatContainer.tsx` (`handleCancelInvestigation`, `canCancelInvestigation`, `investigationCancelled`) | **GAP** | Preserve the backend cancel action, its gating and the post-success latch (hard-gate item: action distinctions). |
| B5 | Execute recommended workflow: confirm countdown (10s), execute-now, cancel; `kubernaut_select_workflow` with one discovery-refresh fallback (`discovery_required`/`invalid_workflow`) | `components/WorkflowCards.tsx` (countdowns); `ChatContainer.tsx` (`handleExecuteWorkflow`) | **GAP** | Full execute flow incl. discovery fallback and phase mapping. |
| B6 | Proceed-anyway on a ruled-out workflow: expand, reason warning, confirm countdown, cancel | `components/WorkflowCards.tsx` (`handleRuledOutClick`, `handleConfirmRuledOut`) | **GAP** | Ruled-out override flow (hard-gate item: ruled-out alternatives must remain actionable). |
| B7 | "No action needed" escape hatch (`kubernaut_complete_no_action` with reason; confirmation message in transcript; completes phase) | `ChatContainer.tsx` (`handleDismiss`); button in `WorkflowCards.tsx` | **GAP** | Preserve. |
| B8 | "Escalate to team" escape hatch (`kubernaut_complete_no_action` + `escalation_reason`; reason input with Enter/Escape/Send/Cancel; transcript echo) | `ChatContainer.tsx` (`handleEscalate`); `WorkflowCards.tsx` (escalating UI) | **GAP** | Preserve incl. required reason. |
| B9 | Escape-hatch availability rules: only after discovery completes (options array present, even empty for `no_matching_workflows`); not dead-on-arrival for terminal no-match RRs (operator resolution, not backend terminality, gates the buttons) | `components/AgentBubble.tsx` (`discoveryComplete`, `showEscapeHatches`); `ChatContainer.tsx` (`workflowActionTaken` comment block) | **GAP** | Preserve the gating rules exactly — a regression here re-introduces the dead-button bug. |
| B10 | Retry after failed selection: `workflowResetToken` re-enables the decision card (no permanent latch) | `ChatContainer.tsx` (`setWorkflowResetToken`); `components/WorkflowCards.tsx` (reset effect) | **GAP** | Preserve retry affordance. |
| B11 | New conversation: confirm modal when history exists (backdrop click-to-close, cancel/clear), unsent draft survives, context rotation (no silent backend reattachment), storage-failure surfaced | `ChatContainer.tsx` (`handleClearHistory`, `confirmClear`, modal); `hooks/useChat.ts` (`clearHistory`) | **GAP** | Equivalent reset flow in the workspace surface. |
| B12 | Sign out from the chat surface: cancel stream, sweep + tombstone, clear conversation, notify lifecycle, navigate to `/oauth2/sign_out`; storage failure blocks with error | `ChatContainer.tsx` (`handleSignOut`) | **PARTIAL** — shell has no sign-out (see A24) | Sign-out must exist with the same sweep-before-navigation safety. **#238 resolution (gated landing): accepted as-is** — the embedded presenter's sign-out (identical to today's /chat behavior, byte-for-byte: sweep-before-navigation included) rides along; the shell adds none |
| B13 | Raw-thinking toggle button (env-gated visibility; `aria-pressed`) | `ChatContainer.tsx` (header toggle) | **GAP** | See A17. |
| B14 | Click-to-copy: context-bar fields (popover + "Copied!" feedback) and workflow IDs | `components/InvestigationContext.tsx` (`Field`); `components/WorkflowCards.tsx` (ID labels) | **GAP** | Preserve copy affordances. |
| B15 | Welcome suggestions: "List active alerts" sends immediately; templates fill input and focus caret at end | `components/WelcomeState.tsx`; `ChatContainer.tsx` (`handleSuggest`, `handleFillTemplate`) | **GAP** | See A18. |
| B16 | Approval approve/decline with reason, review-token binding, re-read on stale binding, resolution echo | `ChatContainer.tsx` (`submitApprovalDecision`, `handleApprove`, `handleDecline`, `refreshApprovalBinding`); `components/ApprovalCard.tsx`; review-shell binding in `lib/approval-live.ts` | **RELOCATED** — review shell owns decisions; its `review_token` forwarding already shipped (see CHANGELOG.md, kubernaut#2760/#2783 entry). **#406 (2026-12-24): the chat's action surface is the permission-gated side card** (same `kubernaut_approve` + `review_token` path, AU-2/AU-3 unchanged); the transcript carries only the inert marker | Not a chat gap by decision 2; the review shell must retain binding safety. |
| B17 | Skip-to-input link and input-wrapper focus delegate (click anywhere in wrapper focuses textarea) | `ChatContainer.tsx` (`kn-sr-only` link, `data-focus-delegate` wrapper) | **GAP** | Keyboard/AT affordance must be re-provided in the workspace layout. |

## C. States and feedback

| # | Item | Legacy source | New-surface status | #238 requirement |
| --- | --- | --- | --- | --- |
| C1 | Streaming state: send/stop button swap (Stop shows only while streaming, phase ≠ verifying, and the input is empty — typing mid-stream swaps back to Send), typing indicator (no content/thinking yet), streaming cursor on partial text | `ChatContainer.tsx` (form buttons, line-level condition on `isStreaming && currentPhase !== "verifying" && !input.trim()`); `components/TypingIndicator.tsx`; `components/StreamingCursor.tsx` | **GAP** | All three streaming signals with the full two-gate swap rule. |
| C2 | Workflow-discovery pending skeleton (role=status, aria-live) while RCA arrived without options during streaming | `components/AgentBubble.tsx` (`showWorkflowDiscoveryPending`) | **GAP** | Preserve. |
| C3 | Decision latch: buttons disabled after action (`executed`/`actionTaken`), "Executed" label, countdown labels carry remaining seconds in `aria-label` | `components/WorkflowCards.tsx` | **GAP** | Preserve latch + accessible countdowns. |
| C4 | Error surface, `role="alert"`, above composer: friendly network/5xx/401/403/429/timeout/retry-exhausted mapping; malformed investigation-summary/approval/verdict payload errors; `FRESH_CONTEXT_ERROR`; stream-interrupted "may still be running… resending could start a duplicate" warning; workflow-action-already-taken errors; restored-read-only action refusal | `hooks/useChat.ts` (`friendlyError`, `STREAM_INTERRUPTED_MESSAGE`, payload validators); `ChatContainer.tsx` (`RESTORED_READ_ONLY_ERROR`, error blocks) | **GAP** | Preserve every distinct error message and its cause (hard-gate item: error distinctions). |
| C5 | Conversation region semantics: `role="log"`, `aria-label="Conversation"`, message list fade-in, phase indicator `role="status"` | `ChatContainer.tsx` (`ChatPresenter` main) | **GAP** | Preserve. |
| C6 | Read-state presentation for the workspace chrome (loading/ready/partial/stale/empty/forbidden/unavailable + provenance + explicit retry) | `console/foundation.tsx` (`ReadStatePanel`); used by `investigations-page.tsx` | **COVERED** | Keep; conversation surface composes with it. |
| C7 | Verified-relationship gating: session data only for verified outcome; withheld-outcome line for unverified/missing; honest unavailable for failed read | `investigations-page.tsx` (`WorkspaceView`, `WithheldWorkspaceOutcome`); `investigations-read.ts` | **COVERED** | Keep. |
| C8 | Recorded session context in workspace: session name, phase with "Not yet recorded" marker, created time, verification method | `investigations-page.tsx` (`WorkspaceView`) | **COVERED** | Keep; becomes the frame around the conversation. |

## D. Lifecycle behaviors

| # | Item | Legacy source | New-surface status | #238 requirement |
| --- | --- | --- | --- | --- |
| D1 | RR status subscription on the live-observed rrId only (`useRRStatus`: idle/connected/reconnecting/error/not_found; terminal detection; resubscription on rrId change) | `hooks/useRRStatus.ts`; `ChatContainer.tsx` (`effectiveRrId`) | **GAP** | The workspace conversation must keep live status observation. |
| D2 | Restored-rrId provenance (D10): restored rrIds are presentation-only; only live-observed ids drive status/approval/reset; one-shot terminal reset re-armed once per id on live re-reference | `hooks/useChat.ts` (`liveRrIdsRef`); `ChatContainer.tsx` (`sessionResetRef`, `resetReArmedRef`) | **GAP** | Provenance rules must carry into the scoped workspace owner. |
| D3 | Terminal session reset: on RR terminal, defer context (`buildDeferredContext` from status metadata) as pending context, rotate context — once per rrId, skip on rrId-switch commit | `ChatContainer.tsx` (terminal effect); `lib/context-builder.ts` | **GAP** | Preserve follow-up context continuity. |
| D4 | Phase convergence: status phase → chat phase via `maxChatPhase` monotonic merge; `bannerPhase` decision suppression until a workflow was actually offered (no `AwaitingApproval` flash for pre-decision states; no dead escape-hatches for terminal no-match RRs) | `ChatContainer.tsx` (`PHASE_MAP`, `bannerPhase`, `workflowActionTaken`); `lib/phase-rank.ts` | **GAP** | Preserve merge + suppression logic. |
| D5 | Workflow-resolution marker per rrId (`isWorkflowResolved`/`markWorkflowResolved`) so later renders keep the decision latched | `lib/session-state.ts`; `ChatContainer.tsx` | **GAP** (storage retires — see F2) | Equivalent per-investigation resolution state in the new owner. |
| D6 | AwaitingApproval as chat *phase* (decision phase indicator + phase convergence), even though the card/decision lives in the review shell | `ChatContainer.tsx` (status-phase effect, approval-fetch effect) | **GAP** (phase only; the fetch/card is RELOCATED) | The workspace conversation must still reflect the decision phase. |
| D7 | Conversation-generation fencing: stale async writes (stream events, MCP results, approval fetches) voided on new conversation; auth-lifecycle fencing on every callback | `hooks/useChat.ts` (`conversationGenerationRef`, `isConversationCurrent`); `ChatContainer.tsx` handlers | **GAP** | Preserve fencing in the scoped owner. |
| D8 | Per-owner MCP client: constructed in effect (StrictMode-safe), disposed on cleanup, lifecycle + backend-incarnation aware | `ChatContainer.tsx` (`useChatOwner` mcp client effect); `lib/mcp-client.ts` | **GAP** | Same client lifecycle in the workspace owner. |
| D9 | Auth/access gate around the chat: loading / auth-error (retry) / access-denied / access-error / ready; fail-closed coarse access check; revalidation on lifecycle notifications; signout-started invalidation; incarnation change invalidation | `components/KubernautChat.tsx` | **GAP** for the workspace route (the gate exists on the mounted chat at `/`; the workspace route renders without it — the conversation move must not weaken it) | The workspace conversation keeps the same host-gated lifecycle. |
| D10 | View change is not cancellation: chat stays mounted (hidden) across console routes; browser Back restores it; no remount on navigate-away/return | `packages/standalone/src/console/ConsoleApp.tsx` (`kn-console-chat` slot, `hidden` attr); `ConsoleApp.test.tsx` (O01/O02) | **GAP** for the workspace surface (the slot behavior is the constraint to reproduce; moving the conversation in must not dispose the owner on workspace/case navigation) | Owner survives navigation between workspace, case and list routes. |
| D11 | Distinct backend actions preserved: response Stop (client abort) ≠ `kubernaut_cancel` (RR cancel); `kubernaut_select_workflow` ≠ `kubernaut_complete_no_action` (dismiss vs escalate payload) | `ChatContainer.tsx` (`handleCancelInvestigation` vs `cancelStream`; `handleDismiss` vs `handleEscalate`) | **GAP** | Hard-gate item: action distinctions. |
| D12 | Interrupted-stream no-retry rule: a dropped stream is reported, never auto-resent (duplicate-investigation risk); terminal-received suppresses lost/reconnecting banners | `hooks/useChat.ts` (`onStreamInterrupted`, `terminalReceivedRef`); `lib/a2a-client.ts` | **GAP** | Preserve. |
| D13 | New-conversation context rotation avoids silent backend session reattachment (AF SessionInterceptor) | `hooks/useChat.ts` (`clearHistory` comment) | **GAP** | Preserve for the workspace conversation reset. |
| D14 | Cross-screen session fence exceptions: chat stays mounted across fences and owns its document-level auth handling | `ConsoleApp.tsx` (#249 comment block) | **COVERED** | Keep the exception when the chat moves into the workspace route. |
| D15 | A2A artifact/status handling: `investigation_summary`/decision/`execution_progress` artifacts, keepalive, `verification_step`, `problem_resolved`, `alignment_check_failed`, truncated-decision/output warning (>512 chars, kubernaut#1395), thinking-stream merging rules, `input-required` completion | `hooks/useChat.ts` (`handleEvent`/`handleStatusEvent`) | **GAP** | The projection layer moves as-is (G3 semantic-projection review still applies). |

## E. Keyboard, focus and scroll behaviors

| # | Item | Legacy source | New-surface status | #238 requirement |
| --- | --- | --- | --- | --- |
| E1 | Enter submits / Shift+Enter newline | `ChatContainer.tsx` (`handleKeyDown`) | **GAP** | Preserve. |
| E2 | Escape cancels the escalation reason input; Enter submits it | `components/WorkflowCards.tsx` (escalation `onKeyDown`) | **GAP** | Preserve. |
| E3 | Focus management: escalation input autofocus; template fill focuses composer with caret at end; wrapper click focuses textarea; skip-to-input link | `ChatContainer.tsx` (`handleFillTemplate`, focus delegate, skip link); `components/WorkflowCards.tsx` | **GAP** | Preserve; INV-04/06 require caret/focus protection around the sticky composer. |
| E4 | Live-edge following: 80px near-bottom threshold; user scroll-up intent suppresses auto-scroll and is *restored* across renders; a new submit resets scroll intent; programmatic-scroll guard (400ms) prevents the scroll handler from eating its own scrolls | `ChatContainer.tsx` (`handleScroll`, `useLayoutEffect` restore, submit handler); `lib/chat-scroll.ts` (`shouldAnchorToNewRca`, `userScrolledUpAfterSubmit`) | **GAP** | Preserve exactly — INV-04/06 pin user-intent snapback protection. |
| E5 | New-RCA anchoring: on a newly presented RCA (user not scrolled up), scroll the RCA card into view instead of the bottom | `ChatContainer.tsx` (scroll effect + `rcaAnchorRef`) | **GAP** | Preserve. |
| E6 | Smooth auto-scroll to live edge on message updates; post-submit scroll | `ChatContainer.tsx` (`ChatPresenter` scroll effects, `submitInput`) | **GAP** | Preserve. |
| E7 | Textarea autosize (reset then clamp to scrollHeight, max 128px) | `ChatContainer.tsx` (onChange) | **GAP** | Preserve. |
| E8 | Route-change focus management in the console shell (focus moves to route content, labelled by screen) | `ConsoleApp.tsx` (focus effect) | **COVERED** | Keep; compose with E3 so route changes don't steal composer focus mid-typing. |
| E9 | Thinking-panel internal auto-scroll: the expanded thinking body stays scrolled to the bottom as entries stream | `components/ThinkingPanel.tsx` (scroll effect on `entries` while not collapsed) | **GAP** | Preserve. |

## F. Owner, conversation-state and storage contract (successor requirements)

| # | Item | Legacy source | New-surface status | #238 requirement |
| --- | --- | --- | --- | --- |
| F1 | Tab-global `sessionStorage` transcript/context/pending-context/phase/workflow keys | `lib/session-state.ts`; `hooks/useChat.ts` (`loadMessages`/`saveMessages`) | **RETIRED** (#294, per ADR-011): the keys, their readers/writers (`loadMessages`/`saveMessages`, the no-argument `useChat`, the legacy `ChatOwnerProvider`/`ChatContainer` entry points) and the `clearConsoleSessionState` startup sweep were deleted; residual data in the retired keys is never read (fail-closed isolation by absence, asserted by `UT-294`-era tests and the `E2E-CONSOLE-170` lane) | Do not reproduce; the workspace conversation must not read/write them. |
| F2 | Browser-owned conversation state: #167 scoped, reload-safe owner (key derivation, sweeps, tombstones, fences, validated snapshot, draft restore) with page-memory fallback | `ChatContainer.tsx` (`ScopedChatOwnerProvider`, `ChatOwnerHistory`); `lib/chat-history-store.ts`; `KubernautChat.tsx` (scope wiring) | **GAP** for the workspace surface — the scoped owner exists but is mounted at `/`, not per-investigation in the workspace; G5 host contract (#168/#184) open | #238's scoped owner must reuse this store contract, scoped to the investigation; the owner is shared, not duplicated. |
| F3 | Draft persistence: 250ms debounce, `pagehide`/`visibilitychange` flush, minimization guard (empty tab never overwrites another tab's history), latest-callback rule | `ChatContainer.tsx` (`persistSnapshot`, `setInput`, flush effect) | **GAP** (with F2) | Preserve. |
| F4 | Save-path hardening: streaming flag stripped on save, thinking trimmed to last 20 entries, fallback to last 10 messages on storage failure, validated load (shape-checked, tamper-guard) | `lib/chat-history-store.ts` (snapshot save/load validation). The legacy source (`hooks/useChat.ts` `saveMessages`/`loadMessages`, tab-global key) retired in #294 (ADR-011, see F1); the surviving save path is the #167 snapshot | **GAP** (with F2) | Preserve in the snapshot format. |
| F5 | Restored conversations render disconnected and read-only; an explicit send lifts read-only and drops the cached phase; nothing is resent automatically | `ChatContainer.tsx` (`restoredReadOnly`, D7 comments); Stage 4 matrix | **GAP** (with F2) | Preserve. |
| F6 | Sign-out identity-loss sweeps (own-scope fence, restricted/all modes, retry gate, pre-derivation race handling), source-change cleanup | `KubernautChat.tsx` (`invalidateLifecycle`, sweeps); `ChatContainer.tsx` (`sweepOnSignOut`) | **COVERED** (implemented on the mounted chat; the requirement is that it follows the conversation into the workspace) | Keep the sweep behavior attached to the owner wherever it mounts. |
| F7 | One conversation owner above presenters; presenter may unmount while provider stays mounted (hide/show retains draft, accepts stream/status without re-send) | `ChatContainer.tsx` (owner/`ChatPresenter` split — the `PageLifetimeChatOwnerProvider`/`ScopedChatOwnerProvider` above the presenter; the legacy no-session `ChatOwnerProvider` retired in #294); Stage 4 matrix | **GAP** as workspace wiring (the owner/presenter architecture exists and is covered; nothing mounts it for the workspace) | Mount the owner above the route outlet (host level, alongside the `kn-console-chat` slot in `ConsoleApp.tsx`), scoped to the investigation per F2 — consistent with D10, only the `ChatPresenter` is route-scoped and may unmount during navigation; no second chat is created. **#238 resolution (gated landing): IMPLEMENTED as specified** — the owner mounts above the console children (`KubernautChat` children composition); only the presenter swaps between the slot and the workspace conversation region; presentation stays gated on the host's qualified per-case binding (absent today ⇒ the honest #236 note renders) |

## Summary and acceptance use

Counts (83 rows; every row carries exactly one mark): **GAP 67**,
**PARTIAL 4** (A4, A15, A24, B12), **COVERED 7** (A27, C6–C8, D14, E8, F6),
**RELOCATED 3** (A21, A22, B16), **RETIRING 1** (F1), **DEFERRED 1**
(A26). Every GAP and PARTIAL row is an acceptance item for #238's
implementation; COVERED rows are constraints to preserve; RELOCATED rows
are out of scope by owner decision; the RETIRING row is a prohibition; the
DEFERRED row (A26) is a recorded enhancement proposal, untracked upstream.
A27 moved from DEFERRED to COVERED (console side) when the frozen
kubernaut#2761 contract v1.0 consumer landed in the review shell; its live
surface fails closed until that upstream read deploys.
For the live surfaces this inventory covers, the console renders only what
a qualified read supplies — no field is invented, inferred or joined
client-side to fill a display. (Fixture-backed presentations elsewhere in
the console, such as the synthetic-labeled Clusters registry view per
ADR-012, are explicitly not live data and are not covered by this
statement.)

Hard-gate mapping (decision 1): typed findings/metrics → A5–A8; workflow
recommendations and ruled-out alternatives → A9, A10, B5, B6; read-only
parameters → A9; divergence/alignment/recovery warnings → A11–A13;
lifecycle/verification → A14, A15, D1–D6; connection/error states and
distinctions → A19, C4, D11, D12.

This inventory does not close G1–G5, SAFE-01 or any INV/OWN gate from the
[Stage 4 matrix](investigation-stage-4-matrix.md); it is the checklist
against which #238's implementation is reviewed for production parity. The
pyramid invariant and control-aligned tests (FedRAMP/SOC2/OWASP ASVS
objectives referenced through AC-6/AU-6-style read honesty and fail-closed
behavior already encoded in the cited sources) apply to the implementation,
not to this document.
