# Implementation Plan: #402 — Catch-up read for chat sessions that progressed past the last displayed message

**Status: IMPLEMENTED — #447 (squashed rebuild, superseding #428), spec repin #436, family fold #449, perf #452. Closeout pending owner ratification (§10).**

## 0. Contract of record

| Artifact | Value |
|---|---|
| Upstream spec commit | **SUPERSEDED by the merged pin (§10):** the pre-merge pins `c84b591c7`/`33e021b` below are the historical contract of record; the spec of record is kubernaut main `53d1d3b6cd` (#2908 merged), repinned by #436 (`oas/pin.json`) |
| Console repin | `33e021b` on `feat/402-catchup-read` (pre-merge) — superseded by the #436 repin to `53d1d3b6cd` on main |
| Contract authority | The **vendored spec through the generated types only**. No hand-rolled wire types anywhere in this feature. `pin.json` records the pre-merge-pin caveat: repin to main when #2903 merges. **Done: repinned by #436.** |
| Console obligations of record | kubernaut-console#402 issuecomment-7918359948; owner UX decisions encoded as ACs in §5 |

Wire facts the implementation consumes (from the generated types, not from prose):

- `GET /api/v1/console/sessions/{sessionID}/events` — `getConsoleSessionEvents` (apifrontend-v1.gen.d.ts:3105): query `after` (inclusive RFC3339 floor) + `tail` (default 200, max 500); **composition is FLOOR-THEN-TAIL (amended, kubernaut#2908 — see §10): the floor applies first over the full store, `tail` then selects the most recent N floor-passing events; this plan's original "applies after the tail window" wording described the pre-merge pin and is superseded**; path is the exact session ID (the A2A `ContextID`).
- `SessionTranscriptPage` (:1175): `state: ConsoleReadState`, `session_id`, `completeness: "complete" | "truncated"`, `events: SessionEvent[]`.
- `ConsoleReadState` (:1026): `success | empty | partial | stale | unavailable | forbidden | not_found`. Never-emitted subset for this read per the spec: `partial`, `stale` (no paging/freshness semantics) — and `loading` is client-only.
- `SessionEvent` (:1157): `message_id` (REQUIRED, opaque deterministic composite; never parsed), `invocation_id`, `author`, `time` (RFC3339 UTC), `kind` (open string; documented: `message`, `reasoning`, `tool_call`, `tool_result`, `decision`; unknown kinds render opaque, never dropped), `text` (always-present degraded rendering), optional typed `payload` (incl. `approval_ref` on decision events — #406 consumes that shape later, this plan only renders the reference).
- 200 carries `success` (with events) or `empty` (zero events after the floor — **never** an empty stand-in for a missing session); 403 `forbidden`; 404 `not_found`; 503 `unavailable` (response-budget rejection, **retryable with a smaller `tail`**); 400 problem+json for malformed queries.

## 1. Outcome

A chat session replaced by another chat keeps progressing backend-side; on reselect/reload the console currently shows only the client snapshot. This plan adds the console half of the resync: one bounded as-of read through a spec-generated adapter, stitched into the restored snapshot losslessly (exact `message_id` key; a strictly-scoped rr_id+phase fallback for pre-change sessions only), with every unreachable or unrecoverable state rendered as an honest note — never an empty-but-successful transcript, never a silent hole.

## 2. Decisions (each grounded)

| # | Decision | Evidence |
|---|---|---|
| D1 | **New adapter `packages/ui-core/src/console/session-transcript-read.ts`, `createAuditLifecycleAdapter` pattern verbatim**: `createConsoleApiClient` transport, one bounded read (default 10s budget), frozen `ConsoleReadState` mapping, the contract's envelope-only 404 distinguished from an undeployed endpoint. All wire types imported from `apifrontend-v1.gen.d.ts`. The 503 maps to `unavailable` **plus a heuristic `mayRetryWithSmallerTail: true`** — heuristic, not contract fact: 503 covers three causes per the spec (source unwired, authorization fail-closed, response-budget exceeded) and the envelope carries no discriminator, so exactly one bounded retry at `tail/2` (floor 25), then the honest note, is the maximum the wire justifies. The retry decision lives in the orchestrator, not the adapter (investigations-read.ts:26 precedent). | audit-adapter.ts:36-49, :221, :208-216; gen.d.ts:3167 |
| D2 | **Resync fires once per owner mount when `history?.restored` exists** (ScopedChatOwner, PaneChatOwnerHost — owners that carry a snapshot), between session creation and first user interaction. `PageLifetimeChatOwnerProvider` (no history) never resyncs. The read is fired by an owner-level effect keyed on the restore completing (`restored` available + conversation reseed), cancelled and fenced through the existing identity-loss pipeline. | ChatContainer.tsx:1947, :2042 (owners with history) vs :1810 (no history); useChat.ts:1638-1640 (restored fields, post-#397-rebase anchors) |
| D3 | **`after` floor strategy — no clock-skew trust:** post-change snapshots store the last event's server `time` alongside its `message_id`, so `after` = that server time (no skew, inclusive boundary, dedupe makes the overlap harmless). Pre-change snapshots have no server times: **`after` is omitted** (tail window only) and the fallback stitching handles overlap. No client-clock-derived floor ever crosses the wire. | gen.d.ts:3108 (inclusive floor semantics); D4/D6 |
| D4 | **Stitching precedence stream > snapshot > tail, replace-not-append, idempotent under StrictMode** — extends the #167 hydration discipline to a third source. `ChatMessage` gains optional `serverMessageId`/`serverTime` recorded from SSE metadata once the upstream `message_id` bridge ships. Same `serverMessageId` seen twice updates in place; the live stream's copy wins over the tail's copy. | useChat.ts:209-224 (ChatMessage shape, post-#397-rebase anchor; projection append sites re-verified during implementation) |
| D5 | **Two stitching modes, scoped by snapshot provenance — with the three-way event discrimination pinned.** The provenance marker is **stamped only when the save actually carries ≥1 bridge id** (this closes the zero-ids duplication hole: exact mode therefore always has a stored `serverTime` floor, and "exact mode with zero serverTimes" is unreachable by construction — a defensively-named cell fails visibly if it ever occurs anyway). `"exact"` when the marker is present; `"pre-change"` when absent (pre-bridge snapshot: **labeled recorded append** — the spec's SessionEvent carries no rr_id/phase, so merge-keying is not implementable against the pinned wire shape; the unknown tail appends whole behind the seam marker with an "overlap possible" honesty note — visible duplication is recoverable, a silently skipped event is not, the EventRef asymmetry; no floor). In exact mode every tail event is discriminated three ways: **unknown-but-valid `message_id` ⇒ APPEND** (that is the entire point of the read — "cannot stitch" NEVER means "id not found in snapshot"); **known `message_id` ⇒ keyed merge** (stream copy wins over tail copy); **structurally invalid/unorderable event ⇒ whole-resync visible failure, nothing appended** — duplicate `message_id` within one response, missing required fields despite schema validation, or unorderable `time`. Per the spec's deterministic composite the duplicate case is only reachable by contract violation, which is exactly why it fails visibly rather than dedupes. Stitch order is parsed `time` ascending, tie-break `message_id` (the spec does not guarantee in-page ordering; the seam marker needs this rule to be well-defined). A mode/provenance mismatch is itself a named failure cell. **Amendment (kubernaut#2908 CodeRabbit finding C, commit e370b62):** on a `truncated` page the tail window can split a same-timestamp tie group and renumber the surviving part onto an earlier part's key — exact-key conclusions are invalid in EITHER mode. Truncated pages append everything as unkeyed, serverTime-less recorded content (no floor advance, no provenance stamp; a later complete re-read reaches the cut part again); the truncated note carries the overlap wording; the truncated outcome renders in both modes. AC-6's "exact-key stitching is the only mode for stamped snapshots" holds for COMPLETE pages only. | Owner guardrail (3) + adversarial-loop findings 1/7 + round-2 N1/N2 + implementation-time amendments; gen.d.ts:1158 |
| D6 | **Resync output is presentation-layer only, persisted through the existing snapshot save — with an explicit store allowlist extension and an atomicity rule.** "No new storage surface" means no new store, NOT no store change: `serverMessageId`/`serverTime` and the resync-marker discriminator MUST be added to the store's exhaustive allowlist (`HistorySnapshotMessage`, `toSnapshotMessage` chat-history-store.ts:298-317, `isHistorySnapshotMessage` :242-256, `projectRestoredMessage` :221+) or they are stripped on save and D3's floor strategy plus the seam marker's persistence silently break (adversarial-loop finding 2). The resync commits its projection as **one atomic single-`setMessages` keyed merge** — never event-by-event — because the guarded persist effect fires on every `messages` change (useChat.ts:601); a failed resync must leave storage byte-identical to pre-resync (finding 4). A mid-resync sign-out fences the delayed read (D8/D9 tombstone discipline unchanged). | chat-history-store.ts:221-256, :298-317; useChat.ts:601; docs/tests/167 D8/D9 |
| D7 | **Rendering (owner-settled, encoded as ACs):** `not_found`/`unavailable` → the "transcript unavailable" honest note on the existing `restoredInterrupted`/`historyDegraded` surface — never an empty chat; **`forbidden` → the same note with capability-denied wording; `partial`/`stale`, if emitted despite the never-emitted note, map to the incomplete note, never silently to success** (finding 6); `truncated` → the incomplete-history note ("some earlier progress isn't shown"); a **seam marker** renders at the resync boundary (resynced content is visually distinguishable from live content; the marker's label states recorded content, not stream parity — trimmed tool results and 512-rune truncation are the stored form); unknown `kind` → opaque generic message, never dropped; unknown `payload` → `text` fallback. The composer renders and explains in every state (ADR-014 rule 11); for restored read-only sessions the existing `RESTORED_READ_ONLY_ERROR` refusal stands unchanged — the resync never flips read-only state (finding 9). | ChatContainer.tsx:2314 (interrupted-note line, post-#397-rebase), :80 (read-only error); gen.d.ts:1169-1172; owner guardrail (4) |
| D8 | **Ephemeral gap stays explicit:** `reasoning` events that ARE recorded (ADK stores final reasoning, drops `Partial` deltas) render as recorded; live-only chatter remains unrecoverable and the honest note covers it. The resync never claims stream parity. | kubernaut#2903 spike Q1 (`inmemory.go:204-206`) |
| D9 | **Reattach-never-create is untouched** — the resync never creates or reattaches a session; it only reads. The 2h/10m ActiveContextRegistry window bounds reattachment exactly as today, and the note says so past the boundary. | kubernaut#2903 Q2; useChat.ts reattach path |

## 3. Architecture (files touched)

| File | Change |
|---|---|
| `packages/ui-core/src/console/session-transcript-read.ts` | NEW — adapter (D1). One public `createSessionTranscriptAdapter`, options mirroring `AuditLifecycleAdapterOptions`; result type discriminated on `ConsoleReadState` + `completeness` + heuristic `mayRetryWithSmallerTail`. |
| `packages/ui-core/src/hooks/useChat.ts` | `ChatMessage` gains `serverMessageId?`/`serverTime?`; append sites become keyed merges (D4); SSE metadata records the bridge ids when present. **The resync orchestration effect also lives here** (implementation amendment, fresheyes finding 4): `useChatWithSession` holds every input the effect needs (`restored`, `contextIdRef`, `configCtx`, `authCtx`, the fences), and it IS the owner-mount seam — one hook mount per owner provider. |
| `packages/ui-core/src/components/ChatContainer.tsx` | Owner-level resync effect (D2) with mode selection (D5), the three honest notes + seam marker wiring (D7) on the existing restored surface. |
| `packages/ui-core/src/lib/chat-history-store.ts` | **Explicit allowlist extension (not passthrough)**: `serverMessageId`/`serverTime` + the resync-marker discriminator added to `HistorySnapshotMessage`, `toSnapshotMessage` (:298-317), `isHistorySnapshotMessage` (:242-256), `projectRestoredMessage` (:221+), plus a save/restore round-trip cell — the store is an exhaustive allowlist and strips unknown fields (finding 2). **Plus the stitching-provenance marker as an optional top-level `StoredSnapshot` field** (:283-295), tolerated by the loadable-shape validation (which ignores extra top-level keys); **no `CHAT_HISTORY_VERSION` bump** — a bump would reject every existing snapshot at restore, and the optional-field route is load-compatible (round-2 N2). The marker is stamped only when the save carries ≥1 bridge id (D5). |
| Tests | Per §4; all under the existing suites' conventions. |

## 4. Test plan (discriminating cells; RED confirmed for bug-fix-shaped cells)

**Adapter (UT-CONSOLE-402-01..)** — state mapping per `ConsoleReadState` (each envelope-only state maps to its honest note; unknown state → unavailable, audit-adapter:162 precedent; **401 → forbidden**, audit-adapter:296); **`completeness` absent or ∉ {complete, truncated} ⇒ whole-read unavailable** (investigations-read:594-596 precedent — AC-3 depends on this validation); the empty≠missing discrimination (200 `empty` renders zero-delta, 404 `not_found` renders the unavailable note — a named line-level defect: conflating them silently blanks a live session); **malformed-page discrimination: `success` with zero events, `empty` with ≥1 event, or `empty` + `truncated` ⇒ whole-read unavailable (`empty`+`truncated` is an inconsistent pairing — with zero events surviving the floor, nothing satisfying the floor was cut; investigations-read.ts:594-597 precedent); zero-delta renders only on `empty` with zero events and `completeness: complete`** (finding 3); 503→unavailable with heuristic `mayRetryWithSmallerTail`; 400 problem+json vs undeployed 404 (audit-adapter:208-216 pattern); `tail` bound clamping; one-deadline budget.

**Stitching (UT-CONSOLE-402-)** — exact-key dedupe idempotency (StrictMode double-invoke, no duplicates); precedence (stream copy beats tail copy for same `message_id`); **the three-way D5 discrimination cells: unknown-valid-key ⇒ append; known key ⇒ keyed merge; duplicate `message_id` in one response ⇒ whole-resync visible failure, nothing appended**; **the marker-stamping rule: provenance stamped only when the save carries ≥1 bridge id — a bridge-era save of pre-bridge content is pre-change mode (no floor, rr_id+phase dedupe), and a stamped save always yields a serverTime floor; a stamped save with no usable floor fails visibly** (round-2 N1 cells); mode by snapshot provenance; ordering rule (time ascending, message_id tie-break); unknown kind/payload fallbacks; seam marker placement at the boundary.

**Orchestration (IT-CONSOLE-402-)** — resync fires exactly once per owner mount with a restored snapshot and never on PageLifetime; **atomic commit: the resync applies as one single-`setMessages` merge and a failed resync leaves persisted storage byte-identical to pre-resync** (finding 4); mid-resync sign-out fences the delayed read (identity-loss tombstone applies to the in-flight result); resynced content persists through the next snapshot save unchanged (round-trip incl. new allowlist fields); `after` floor uses the stored server time in exact mode and is omitted in pre-change mode (no client-clock floor — the clock-skew cell).

**Fixture fidelity** — every adapter/stitching fixture reproduces shapes from the vendored spec (a fixture that hand-rolls a wire shape the spec contradicts is a failing cell).

Control objectives pinned in test comments: AC-6/AC-12, AU-2/AU-3, ASVS V4, WCAG 1.3.1/4.1.2 (the notes and seam marker are announced, not color-only).

## 5. Acceptance criteria (owner-settled UX, not open questions)

- [x] AC-1: Reselecting a chat that progressed while replaced shows the missed progress after one bounded read; reselecting an unchanged chat changes nothing (idempotent, no duplicates)
- [x] AC-2: `not_found`/`unavailable`/`forbidden` render the transcript-unavailable note (`forbidden` with capability-denied wording); `partial`/`stale` map to the incomplete note — the chat is never shown as empty-but-successful
- [x] AC-3: `truncated` renders the incomplete-history note
- [x] AC-4: A seam marker renders at the resync boundary; resynced content is labeled recorded, and unknown kinds render opaque
- [x] AC-5: The composer renders and explains in every resync state; the resync never creates or reattaches a session, and never flips restored read-only state (the existing refusal stands)
- [x] AC-6: Exact-key stitching is the only mode for stamped snapshots, decided by snapshot provenance: unknown-valid `message_id` ⇒ append; known key ⇒ keyed merge; structurally invalid/unorderable ⇒ whole-resync visible failure, nothing appended. "Cannot stitch" never means "id not found in snapshot." The pre-change rr_id+phase fallback is unreachable for stamped snapshots (a bridge-era save of pre-bridge content is unstamped and correctly pre-change). **Complete pages only (D5 amendment, kubernaut#2908 finding C): a `truncated` page invalidates exact-key conclusions in either mode — everything appends as unkeyed, serverTime-less recorded content (IT-402-018).**
- [x] AC-7: The ambiguous 503 degrades to at most one smaller-tail heuristic retry, then to the honest note — never a dead end, never a silent partial render
- [x] AC-8: All wire types come from `apifrontend-v1.gen.d.ts`; `verify:oas` stays green

## 6. Pre-implementation adversarial loop (round 1 complete; findings 1–9 resolved in this revision)

Fresh-context subagent, memory-grounded, chartered to mirror the AF-side review:

1. **Family convention conformance** — the adapter vs the audit/investigations/executions read families: does it really follow the pattern, or does it invent vocabulary?
2. **Fail-closed state rendering** — every `ConsoleReadState` value enumerated against a rendering outcome; hunt the state that renders nothing.
3. **Write-set enumeration for the interim stitching state** — every writer to the messages projection and the snapshot store during and after a resync; fences, StrictMode, sign-out mid-read, store suspension.
4. **Fixture fidelity against the vendored spec** — every fixture checked against `apifrontend-v1.gen.d.ts` shapes.
5. **Contract fidelity of D1–D9 against the vendored spec itself** — decisions verified against parameter descriptions and schemas, never the plan's paraphrase (owner-added round-1 charter).

Round 1 verdict: FINDINGS-TO-RESOLVE (4 Majors) — all resolved above: D5's three-way discrimination + provenance-based mode + ordering rule (finding 1/7); the store allowlist extension replacing "no behavioral change" (finding 2); the malformed-page cells `success`+0-events / `empty`+events ⇒ unavailable (finding 3); the atomic single-commit rule with byte-identical rollback (finding 4); heuristic 503 retry flag (finding 5); `forbidden`/`partial`/`stale` rendering (finding 6); citation corrections (finding 8); rule-11 read-only clause (finding 9). Loop continues until a clean round.

Loop until no new addressable findings; findings resolved before implementation. Post-implementation: guarantee line-trace + the fan-out area reviews per the methodology, then PR (owner merges).

## 7. Non-goals

No backward paging (deferred to a future from-scratch history view; customer-feedback trigger), no background mutex/live syncer, no approval cards (only `approval_ref` reference rendering; #406 owns the surface), no audit-trace durable floor (direction b), no changes to RAR semantics, no replay/resend/reconnect.

## 8. Coordination with #397 (terminal follow-up session) — seam facts of record

- **Rebase dependency — RESOLVED 2026-12-21:** branch `feat/402-catchup-read` rebased onto `feat/397-terminal-followup` tip `e9b4c40` (owner-approved), carrying only the two #402 commits (`092f406` repin, `7e71278` plan). Post-rebase anchors updated in D2/D4/D7: owners at ChatContainer.tsx:1947/:2042/:1810, interrupted note :2314, ChatMessage useChat.ts:209, persist save :620, restored fields :1638-1640. `chat-history-store.ts` anchors unchanged (:221/:242/:283/:298) as #397 promised. Append-site citations are re-verified during implementation rather than pinned to a number.
- **`sendMessage` retype:** returns `Promise<boolean>` (true = dispatched; false on pre-dispatch bails). The resync orchestration never calls it; no plan impact.
- **Follow-up branch non-overlap:** the terminal-pane `kubernaut_followup_query` branch (post-placeholder, pre-pendingContext) never overlaps the resync window — armed panes are live, not restored; the atomic single-`setMessages` commit composes with the branch's local `updateAgent` (different windows).
- **Routing:** `submitInput` routes terminal sends to the follow-up branch; `handleSuggest` goes through `submitInput`; no direct `sendMessage` anywhere. D2's insertion points (ScopedChatOwner/PaneChatOwnerHost) are untouched by #397's diff.
- **Population effect (shared disposition):** the catch-up read surfaces more restored-terminal panes; per #397 §12.4 those land as enabled composer + explanatory note ("follow-up needs a live-observed investigation; reload cannot restore one") — restored rrIds from the as-of read are NOT live-observed (D10). When #402 lands, extend that note to mention the catch-up read. Consistent with AC-5.
- **ADR-008 supersession note:** scope is only the same-pane deferred-context prepend flow; the session registry / ActiveContextRegistry the plan depends on is untouched. Authors must read the ADR-008 tail so its wording is not misread.
- **Adapter coupling (forward-looking only):** `audit-adapter.ts` now fails closed on followup-typed/payload mismatches — irrelevant to `session-transcript-read.ts` (different contract), but the strategic audit-floor follow-up (widened lifecycle emission) must extend that adapter's type allowlist in the same change.
- **Store:** `chat-history-store.ts` untouched by #397 — the allowlist extension has no contention.

## 9. Cross-references

kubernaut#2903 (upstream implementation, Phase 1 RED running) · kubernaut#2903 issuecomment-7918891252 (pinned contract) · kubernaut-console#402 issuecomment-7918359948 (console obligations) · #406 (approval surface split) · #394 (the boundary this feature is the first consumer of).

## 10. Closeout (2026-12-25) — RATIFIED AND EXECUTED

Owner ratified on issue #402 (issuecomment-8069153027); AC-1..6 ticked on the issue, the issue closed with the evidence receipts (issuecomment-8069565159), this section merged as the plan of record via PR #455. Scope was documentation and AC reconciliation only — no implementation work. Every citation was re-verified against `origin/main` @ `8607615` in addition to the forwarded audit.

### Spec fidelity of record

Vendored spec pinned to kubernaut main `53d1d3b6cd` (#2908 merged; `oas/pin.json`). The **AMENDED floor-then-tail composition** governs: `apifrontend-v1.yaml:820-824`, `:880-892` — `after` (inclusive RFC3339 floor) applies first, `tail` selects the most recent N floor-passing events, any cut of floor-passing events reports `completeness: truncated`. `message_id` required on `SessionEvent` (`yaml:2509`, `:834`). The console adapter and its header (`session-transcript-read.ts:18-21`) match the amended semantics. The issue's 2026-12-21 comment describing tail-then-floor is superseded upstream; the closing comment corrects it.

### AC evidence matrix

Rows are keyed by the **issue's AC-1..6** (the issue body's six criteria); the plan §5 AC cross-reference is given where the numbering differs (plan AC-2/3/4 are the issue's AC-3/4 sub-cases; plan AC-7/8 are plan-only).

| Issue AC (plan §5 AC) | Code receipt | Cells |
|---|---|---|
| AC-1 (plan AC-1) | `useChat.ts:2126-2163` (one bounded read per owner mount, keyed on restored identity; never on PageLifetime) | IT-402-011, IT-402-013; budget UT-402-004 |
| AC-2 (plan AC-6) | keyed merge/adoption `useChat.ts:989-1029`; precedence pin `useChat.test.ts:3328-3333` | UT-402-009/010/025/028/029/031/032; IT-402-032; store round-trip UT-402-005 + IT-402-017 |
| AC-3 (plan AC-2) | fail-closed matrix `session-transcript-read.ts:237-299`; notes `ChatContainer.tsx:2504-2527` (composer un-gated) | UT-402-001/002/003; IT-402-014/022/024 |
| AC-4 (plan AC-3+AC-4) | `RESYNC_MARKER_TEXT` `useChat.ts:644`; marker `ChatContainer.tsx:2393-2407` (`role=note`, WCAG 1.3.1/4.1.2); persisted `useChat.ts:2468` | IT-402-012 (:179-183 marker position), IT-402-018 (truncated note), IT-402-019/020 |
| AC-5 (plan AC-5) | `useChat.ts:2126-2129` (read-only refusal untouched), `:2033-2043` (fresh context on clear, BR-SESS-020); restored follow-up notice `ChatContainer.tsx:1862-1884` (D10: resync never arms follow-up mode) | `ChatContainer.followup.test.tsx:629`; `ChatOwner.history.test.tsx:539` |
| AC-6 (plan AC-6 cells) | precedence + fail-closed cells; control objectives pinned in test comments (AC-6/AC-12, AU-2/AU-3, ASVS V4/V5.1, WCAG 1.3.1/4.1.2); branches ≥90% (gate receipt #436) | UT-402-001..004, IT-402-011..034 (incl. eviction guard 033/034, fences 016/021/026/031, echo 023) |
| — (plan AC-7) | 503 → `unavailable` + heuristic `mayRetryWithSmallerTail`; one bounded retry at `tail/2` then the honest note | IT-402-014 |
| — (plan AC-8) | all wire types from `apifrontend-v1.gen.d.ts`; `verify:oas` green | `oas/pin.json` → `53d1d3b6cd`; #436 gate receipt |

### Residuals (owned by #406, not #402 gaps)

- **Residual 1:** `approvalRefMarkerFromSessionEventPayload` (`lib/approval-ref.ts`) is not on main — it lives in #406's gate-blocked PR. Main renders `approval_ref` payloads through the generic recorded-text fallback (inert transcript fact), which matches the owner-ruled marker semantics: existence-only, never authoritative identity, never side-card gating (the only test references are the adapter round-trip `session-transcript-read.test.ts:17,63`).
- **Residual 4:** the #402 approvalRequest write path (`useChat.ts:227`, `:1635`) must adopt #406's marker ladders (`applyApprovalMarkerWrite`/`applyApprovalResolutionWrite`, `lib/approval-dedup.ts`) after their PR merges, or rebase on it. Sequencing ruling of record: #406's PR merges first (currently gate-blocked), the #402 follow-up lands after it or rebases on it — tracked on issue #406.

### Branch tails (dispositioned)

`feat/402-resync-rebuild` (6 ahead) and `feat/402-catchup-read` (154 ahead): pre-squash/rebase residue; verified content-complete on main (no files or distinctive cells stranded). Historical only. `fix/402-spec-repin` (13 ahead): same — content landed via #436 and successors. All three may be deleted at the owner's discretion.

### Closeout actions (executed)

1. ✅ AC-1..AC-6 ticked on the issue with the matrix as the receipt comment; issue closed.
2. ✅ Closing comment cites #447, #436, #449, #452; records residual-1/4 as the #406 handoff; corrects the stale tail-then-floor wording (the 2026-12-21 obligations comment was also amended in place, issuecomment-7918359948).
3. Branch-tail deletion remains an owner action (`feat/402-resync-rebuild`, `feat/402-catchup-read`, `fix/402-spec-repin` — verified content-complete on main).
