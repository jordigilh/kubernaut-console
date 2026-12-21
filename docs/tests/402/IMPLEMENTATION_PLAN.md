# Implementation Plan: #402 — Catch-up read for chat sessions that progressed past the last displayed message

**Status: DRAFT — pending owner review, then the pre-implementation adversarial loop. No implementation code before both.**

## 0. Contract of record

| Artifact | Value |
|---|---|
| Upstream spec commit | kubernaut `c84b591c7` on `feat/2903-console-contract` (pin comment: kubernaut#2903 issuecomment-7918891252) |
| Console repin | `33e021b` on `feat/402-catchup-read` — vendored `packages/ui-core/oas/apifrontend-v1.yaml` + `pin.json` + regenerated `apifrontend-v1.gen.d.ts`, `verify:oas` green |
| Contract authority | The **vendored spec through the generated types only**. No hand-rolled wire types anywhere in this feature. `pin.json` records the pre-merge-pin caveat: repin to main when #2903 merges. |
| Console obligations of record | kubernaut-console#402 issuecomment-7918359948; owner UX decisions encoded as ACs in §5 |

Wire facts the implementation consumes (from the generated types, not from prose):

- `GET /api/v1/console/sessions/{sessionID}/events` — `getConsoleSessionEvents` (apifrontend-v1.gen.d.ts:3105): query `after` (inclusive RFC3339 floor, **applies after** the tail window) + `tail` (default 200, max 500); path is the exact session ID (the A2A `ContextID`).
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
| D2 | **Resync fires once per owner mount when `history?.restored` exists** (ScopedChatOwner, PaneChatOwnerHost — owners that carry a snapshot), between session creation and first user interaction. `PageLifetimeChatOwnerProvider` (no history) never resyncs. The read is fired by an owner-level effect keyed on the restore completing (`restored` available + conversation reseed), cancelled and fenced through the existing identity-loss pipeline. | ChatContainer.tsx:1846, :1947 (owners with history) vs :1701 (no history); useChat.ts:1495-1497 |
| D3 | **`after` floor strategy — no clock-skew trust:** post-change snapshots store the last event's server `time` alongside its `message_id`, so `after` = that server time (no skew, inclusive boundary, dedupe makes the overlap harmless). Pre-change snapshots have no server times: **`after` is omitted** (tail window only) and the fallback stitching handles overlap. No client-clock-derived floor ever crosses the wire. | gen.d.ts:3108 (inclusive floor semantics); D4/D6 |
| D4 | **Stitching precedence stream > snapshot > tail, replace-not-append, idempotent under StrictMode** — extends the #167 hydration discipline to a third source. `ChatMessage` gains optional `serverMessageId`/`serverTime` recorded from SSE metadata once the upstream `message_id` bridge ships. Same `serverMessageId` seen twice updates in place; the live stream's copy wins over the tail's copy. | useChat.ts:190-205 (ChatMessage shape); projection append sites :669, :687, :712, :1051, :1373 (become keyed merges) |
| D5 | **Two stitching modes, scoped by snapshot provenance — with the three-way event discrimination pinned.** The provenance marker is **stamped only when the save actually carries ≥1 bridge id** (this closes the zero-ids duplication hole: exact mode therefore always has a stored `serverTime` floor, and "exact mode with zero serverTimes" is unreachable by construction — a defensively-named cell fails visibly if it ever occurs anyway). `"exact"` when the marker is present; `"pre-change"` when absent (pre-bridge snapshot: rr_id+phase progression keys the merge, no floor). In exact mode every tail event is discriminated three ways: **unknown-but-valid `message_id` ⇒ APPEND** (that is the entire point of the read — "cannot stitch" NEVER means "id not found in snapshot"); **known `message_id` ⇒ keyed merge** (stream copy wins over tail copy); **structurally invalid/unorderable event ⇒ whole-resync visible failure, nothing appended** — duplicate `message_id` within one response, missing required fields despite schema validation, or unorderable `time`. Per the spec's deterministic composite the duplicate case is only reachable by contract violation, which is exactly why it fails visibly rather than dedupes. Stitch order is parsed `time` ascending, tie-break `message_id` (the spec does not guarantee in-page ordering; the seam marker needs this rule to be well-defined). A mode/provenance mismatch is itself a named failure cell. | Owner guardrail (3) + adversarial-loop findings 1/7 + round-2 N1/N2; gen.d.ts:1158 |
| D6 | **Resync output is presentation-layer only, persisted through the existing snapshot save — with an explicit store allowlist extension and an atomicity rule.** "No new storage surface" means no new store, NOT no store change: `serverMessageId`/`serverTime` and the resync-marker discriminator MUST be added to the store's exhaustive allowlist (`HistorySnapshotMessage`, `toSnapshotMessage` chat-history-store.ts:298-317, `isHistorySnapshotMessage` :242-256, `projectRestoredMessage` :221+) or they are stripped on save and D3's floor strategy plus the seam marker's persistence silently break (adversarial-loop finding 2). The resync commits its projection as **one atomic single-`setMessages` keyed merge** — never event-by-event — because the guarded persist effect fires on every `messages` change (useChat.ts:601); a failed resync must leave storage byte-identical to pre-resync (finding 4). A mid-resync sign-out fences the delayed read (D8/D9 tombstone discipline unchanged). | chat-history-store.ts:221-256, :298-317; useChat.ts:601; docs/tests/167 D8/D9 |
| D7 | **Rendering (owner-settled, encoded as ACs):** `not_found`/`unavailable` → the "transcript unavailable" honest note on the existing `restoredInterrupted`/`historyDegraded` surface — never an empty chat; **`forbidden` → the same note with capability-denied wording; `partial`/`stale`, if emitted despite the never-emitted note, map to the incomplete note, never silently to success** (finding 6); `truncated` → the incomplete-history note ("some earlier progress isn't shown"); a **seam marker** renders at the resync boundary (resynced content is visually distinguishable from live content; the marker's label states recorded content, not stream parity — trimmed tool results and 512-rune truncation are the stored form); unknown `kind` → opaque generic message, never dropped; unknown `payload` → `text` fallback. The composer renders and explains in every state (ADR-014 rule 11); for restored read-only sessions the existing `RESTORED_READ_ONLY_ERROR` refusal stands unchanged — the resync never flips read-only state (finding 9). | ChatContainer.tsx:2202 (existing interrupted surface), :80 (read-only error); gen.d.ts:1169-1172; owner guardrail (4) |
| D8 | **Ephemeral gap stays explicit:** `reasoning` events that ARE recorded (ADK stores final reasoning, drops `Partial` deltas) render as recorded; live-only chatter remains unrecoverable and the honest note covers it. The resync never claims stream parity. | kubernaut#2903 spike Q1 (`inmemory.go:204-206`) |
| D9 | **Reattach-never-create is untouched** — the resync never creates or reattaches a session; it only reads. The 2h/10m ActiveContextRegistry window bounds reattachment exactly as today, and the note says so past the boundary. | kubernaut#2903 Q2; useChat.ts reattach path |

## 3. Architecture (files touched)

| File | Change |
|---|---|
| `packages/ui-core/src/console/session-transcript-read.ts` | NEW — adapter (D1). One public `createSessionTranscriptAdapter`, options mirroring `AuditLifecycleAdapterOptions`; result type discriminated on `ConsoleReadState` + `completeness` + heuristic `mayRetryWithSmallerTail`. |
| `packages/ui-core/src/hooks/useChat.ts` | `ChatMessage` gains `serverMessageId?`/`serverTime?`; append sites become keyed merges (D4); SSE metadata records the bridge ids when present. |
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

- [ ] AC-1: Reselecting a chat that progressed while replaced shows the missed progress after one bounded read; reselecting an unchanged chat changes nothing (idempotent, no duplicates)
- [ ] AC-2: `not_found`/`unavailable`/`forbidden` render the transcript-unavailable note (`forbidden` with capability-denied wording); `partial`/`stale` map to the incomplete note — the chat is never shown as empty-but-successful
- [ ] AC-3: `truncated` renders the incomplete-history note
- [ ] AC-4: A seam marker renders at the resync boundary; resynced content is labeled recorded, and unknown kinds render opaque
- [ ] AC-5: The composer renders and explains in every resync state; the resync never creates or reattaches a session, and never flips restored read-only state (the existing refusal stands)
- [ ] AC-6: Exact-key stitching is the only mode for stamped snapshots, decided by snapshot provenance: unknown-valid `message_id` ⇒ append; known key ⇒ keyed merge; structurally invalid/unorderable ⇒ whole-resync visible failure, nothing appended. "Cannot stitch" never means "id not found in snapshot." The pre-change rr_id+phase fallback is unreachable for stamped snapshots (a bridge-era save of pre-bridge content is unstamped and correctly pre-change)
- [ ] AC-7: The ambiguous 503 degrades to at most one smaller-tail heuristic retry, then to the honest note — never a dead end, never a silent partial render
- [ ] AC-8: All wire types come from `apifrontend-v1.gen.d.ts`; `verify:oas` stays green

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

## 8. Cross-references

kubernaut#2903 (upstream implementation, Phase 1 RED running) · kubernaut#2903 issuecomment-7918891252 (pinned contract) · kubernaut-console#402 issuecomment-7918359948 (console obligations) · #406 (approval surface split) · #394 (the boundary this feature is the first consumer of).
