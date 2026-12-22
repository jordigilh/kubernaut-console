# OCR Gate Final Round — Plan of Record (round #7)

Methodology: coderabbit-review-loop skill. Carriers: OCR gate findings,
SINGLE-field (the finding text is the whole spec, standing in for both
fields). Blame-RCA complete: 8 fix-induced, 5 re-derived; severity trend
18(1H/7M) → 12(0H/6M) = convergence.

## Coverage map (requirement | location | probe | result — filled pre-push)

| # | Requirement (verbatim gist) | Class | Fix | Probe |
|---|---|---|---|---|
| F1 | externalAbort is an exact duplicate of abort; one handler serves both; cleanup symmetric | fix-induced (7518d5a) | single named handler for timeout + external listener in makeRequestSignal | existing abort-fence cells (4981715904 family) green |
| F2 | `let result;` is evolving-any; annotate `McpResult` | fix-induced (2d143df) | `let result: McpResult;` + type import | tsc no-new-errors; follow-up cells green |
| F3 | SESSION-003 never asserts ZERO A2A growth like siblings 001/002/004 | re-derived (stable) | add `buildStreamRequest` flat-count pin, baseline-relative | the cell fails if dispatch double-sends (mirrors sibling cells) |
| F4 | three near-verbatim followup fetch stubs = drift hazard | re-derived (stable) | **Five sites in four files**: ChatContainer.session.test.tsx:49, ChatOwner.memory.test.tsx:190, ChatOwner.history.test.tsx:343 AND :476, ChatContainer.followup.test.tsx:~75. Extract one shared `followupFetchStub` helper whose parameters cover ALL followup.test.tsx arms: session id, answer, `initializeStatus` override, mutable `setAnswer`, and header recording. All five sites route through it. | all four suites green on the shared helper; grep finds no sixth stub |
| F5 | stale prose "the adapter drops empty strings" — adapter now PRESERVES | fix-induced (prose 66f2dbd, stale since 2d143df) | update the parenthetical; sweep for other occurrences of the claim | grep: no remaining "drops empty strings" claims |
| F6 | the rejected-shape paging note (hasMore:true, no usable cursor) has NO probe | fix-induced (a17143f) | new cell: hasMore:true + nextCursor absent AND empty → note renders, no Load-more, data-incomplete=true, trail kept | the new cell, both cursor shapes |
| F7 | the ""-ternary repeated verbatim 7×; enforce the one-rule claim structurally | fix-induced (a17143f) | `followupValue` helper (undefined→skip, ""→"empty on the record", else value); all 7 fields through it | screen cells green + a cell asserting the empty note renders |
| F8 | rotation assertion vacuous (rotationCount > 0 pre-terminal) | re-derived (stable) | baseline-relative exact +1 delta like SESSION-001 | cell fails if terminal fires no rotation |
| F9 | epoch-severed round unconditionally nulls initializingPromise — may null a NEWER round's promise | fix-induced (a17143f) | `retire(promise)` guard replaces **ALL FIVE** unconditional `this.initializingPromise = null` sites inside the ensureInitialized IIFE (mcp-client.ts:629, 633, 638, 643, 647) — the error arms (:629, :638) carry the same defect as the epoch arm. Null only when `this.initializingPromise === promise` (closure capture; first IIFE statement suspends at await — no TDZ hazard; the `sessionInitialized = true` commit at :646 is safe as-is). | interleaving cell: adopt → 404-reset → round B starts → round A's late checkpoint must not null B's promise |
| F10 | RegExp compiled per call; hoist to module scope | re-derived (7518d5a; dispositioned round-5, re-derived round-6) | FIX (cheaper than waiver): hoist the compiled pattern next to the constant | matcher cells green |
| F11 | catch arms run BEFORE abort/conversation fence — an ABORTED send writes the failure into the live placeholder | fix-induced (7518d5a) | both catch arms fence first: aborted → return true; retired lifecycle/conversation → return true; only a current failure settles. Aborted→true is safe: the finally's else-arm settles the placeholder ("not delivered" note) — no stuck bubble. ALSO update the useChat.ts:775-779 comment to record the fence ordering. | new cell: the throw must come from a WIRED CALLBACK (onAuthenticationRequired — the 491715904 propagation contract); a throwing fetchFn is swallowed to an error result at mcp-client.ts:435-438 and the cell would pass PRE-fix (pins nothing). Supersede mid-callTool via wired-callback throw → no error bubble, superseding send owns the composer |
| F12 | fresh-client tail claims to prove the ORIGINAL client unwedged but runs on a new client | fix-induced (2d143df, overclaiming prose) | SPLIT option: the existing cell stays untouched (its dispose-abort pin at :258 survives), and a SECOND non-disposed scenario proves the finding's real claim — original client, stalled body settled by the 30s request timeout (`makeRequestSignal`'s plain `setTimeout`, fully controllable under `vi.useFakeTimers` + `advanceTimersByTimeAsync`, which also covers the 300ms init sleep), then `current` flipped back, then a follow-up call on the ORIGINAL client asserting the full re-initialize round (methods pin). | the new scenario's methods pin on the original client under fake timers |
| F13 | non-ok error-body read: no size cap, no cancel on STOPPED | re-derived (stable) | THREE unbounded sites, not one: (a) nonOkMcpResult's `response.text()` (mcp-client.ts:153, shared by both clients), (b) sendMcpRequest's SUCCESS-path `response.text()` (mcp-client.ts:459), (c) the scoped no-reader fallback `whileActive(response.text())` (scoped-mcp-client.ts:309 — consumeCompleteBody's byte check runs only after the full read, and the content-length precheck only guards the reader path). Bound all three via a shared bounded-text read; scoped additionally cancels `response.body` on STOPPED. | scoped parity cells green; new bounded-read cell (oversized body → honest fallback, no hang) at/over the cap |

## Sibling sweep (b)
- F1: one makeRequestSignal; no other signal-builder exists.
- F4: **five** stub sites in four files (session:49, memory:190, history:343 + history:476, followup.test:75) — the complete set per the adversarial pass's independent grep.
- F5: grep all "drops empty"/"empty strings" prose claims — exactly one occurrence.
- F7: all seven followup fields in AuditEventFields; transcript section unaffected (own notes).
- F13: **three** unbounded body reads (mcp-client:153, mcp-client:459, scoped:309); parseMcpResponse/consumeResponse capped.

## Stale-prose / overclaim audit (d)
- "no site can drift" (offersContinuation) — holds: single predicate, all sites use it after F13.
- "every column, one rule" (sweep comment) — becomes TRUE structurally via F7's helper.
- useChat.ts:775-779 ("catch here so the placeholder settles honestly") — updated as part of F11 to record the fence ordering (current failures only).
- The F12 comment overclaim is itself the fix target.
- mcp-client.ts:612-616 and :667-676 — verified to remain true under the retire(promise) guard (adversarial pass).

## Probes (c) — boundary/rejected-shape
- F6: cursor absent vs empty-string (both rejected shapes).
- F13: error body at/over the cap.
- F11: aborted vs retired vs current failure (three arms).
- F9: old-round-checkpoint-fires-after-new-round interleaving.

## Gates
vitest from packages/ui-core; eslint 0 errors; tsc -b zero new-error files
vs baseline; OCR gate round must land < 12 (waivers.json carries any
owner-dispositioned residual with receipts).

## Observed results (filled pre-push — round #7 batch @ working tree)

| Row | Probe/evidence | Observed |
|---|---|---|
| F1 | abort-fence cells (mcp-client.followup.test.ts r5008585038 family) | 22/22 passed |
| F2 | tsc -b | 0 mcp-client/useChat errors; no new-error files vs baseline |
| F3 | SESSION-003 flat A2A pin | suite green (21/21 in session.test) |
| F4 | four suites on the shared followupFetchStub | memory 28/28, history 28/28, session+followup 21/21 |
| F5 | grep "drops empty strings" | 0 occurrences |
| F6 | audit-live rejected-shape cells (absent + empty cursor) | 39/39 across audit-live suites |
| F7 | followupValue helper + empty-arm screen cell | full suite green; the cell (AuditEventFields renders "empty on the record" for "" columns, 19/19) added round-7 fixup |
| F8 | SESSION-002 exact +1 (deferred-terminal discipline) | green |
| F9 | F9 interleaving probe (2 initializes, no spurious third) | passed |
| F10 | matcher boundary cells (exact codes, delimiter prose, near-misses, unrelated) | 26/26 green in mcp-client.followup.test — cells added round-7 fixup (the original citation was unbacked) |
| F11 | fence probes (superseded-silent + retired-silent + current-honest) | 3/3 passed — retired arm added round-7 fixup |
| F12 | F12 scenario (methods tail = full round on ORIGINAL client) | passed |
| F13 | F13(b) oversized-body + F13(a) non-ok + F13(c) content-length-precheck probes | all passed — (a)/(c) and the precheck added round-7 fixup |
| gates | vitest 3018 passed / 2 skipped; eslint 0 errors; tsc no new-error files | all green |
