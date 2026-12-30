# Implementation Plan: #493 — count-cap eviction at save marks keyed drops with the incomplete-history marker

**Status: PLANNED — awaiting owner ratification on the issue.**

## 0. Contract of record

| Artifact | Value |
|---|---|
| Issue | jordigilh/kubernaut-console#493 (follow-up from the #466 CR loop, PR #482) |
| Console baseline | `origin/main` `b460bc8f` (#508's merge) |
| Precedent | The byte-trim keyed-eviction signal (#466-era, landed via the #467/#482 line): `chat-history-store.ts:2447-2452` — pair-count the eviction, set `lastSaveTrimmedKeyged`, persist `historyIncomplete: true` store-atomically into the SAME save |
| Defect site | `chat-history-store.ts:2352` — `save()`'s `trimToCountCap(input.messages)` drops the oldest COMPLETE bridge pairs on a >`CHAT_HISTORY_MAX_MESSAGES` crossing with no signal and no marker; receipted in the byte-trim comment block (`:2444-2446`) as "the same burial class but pre-existing behavior… tracked as a follow-up issue" |

## 1. Outcome

A save whose count-cap trim evicts a COMPLETE bridge pair behaves exactly like the byte-trim class: `wasLastSaveTrimmedKeyged()` reads true for that save, `historyIncomplete: true` lands in that save's persisted snapshot (store-atomic, overriding an explicit `false` input per the byte-trim contract), and the consumer trio (`useChat.ts:641,1024`, `ChatContainer.tsx:444`) renders the standing note with no consumer changes. Keyless count-cap evictions still never signal (browser-only protection, not recorded loss). The marker never auto-clears — the issue's product decision, mirroring the byte-trim ruling.

## 2. Design decisions

| # | Decision | Rationale |
|---|---|---|
| D1 | **Pair-count the count trim at the save call site** — complete-pair count of `input.messages` before `trimToCountCap` vs after; a drop sets the signal. `trimToCountCap` itself stays pure (shared with the restore-side trims at `:1634`, `:1658`, which are views over stored bytes — no marker gap there UNDER THE INVARIANT that `save()` never writes >`CHAT_HISTORY_MAX_MESSAGES`, so the restore-side trim fires only on foreign/legacy/tampered snapshots; a load-side-trimmed live view re-saved without a keyed drop would carry a load-time keyed burial the signal does not see — acceptable while the invariant holds, flagged if the cap is ever lowered). | Byte-trim precedent (`:2447-2449`); surgical, no shared-helper signature change |
| D2 | **OR into the resolved marker after the carry resolution** — the trim runs before `resolvedHistoryIncomplete` resolves (`:2371-2386`), so the count-cap flag applies after resolution, mirroring the byte-trim's OR-over-explicit-false contract (a consumer that passed explicit false syncs its ref from the signal right after). | `:2437-2443` byte-trim comment contract; carry semantics unchanged (an omitted input still carries a stored marker on later saves) |
| D3 | **Comment/doc receipt updates** — the byte-trim block's "tracked as a follow-up issue" sentences retire; `wasLastSaveTrimmedKeyged` interface + closure docs widen from "byte trim" to both caps; both marker-field docs name the keyed-eviction class alongside the resync-gap class: `RestoredChatHistory.historyIncomplete` (`:325-333`) and `StoredSnapshot.historyIncomplete` (`:377-384`). | Evidence-vocabulary audit (a marker must claim what ran); #493 closes the receipted gap |
| D4 | **No `cappedGapFloor` interaction** — the checkpoint is the resync-read gap complement; a count-cap eviction is store-observed permanent loss with no withheld-but-refetchable remainder (the byte-trim sets none either). | `#466` D4; byte-trim precedent |

## 3. Architecture (files touched)

| File | Change |
|---|---|
| `packages/ui-core/src/lib/chat-history-store.ts` | D1/D2 detection + signal/marker wiring in `save()`; D3 comment/doc receipts |
| `packages/ui-core/src/lib/chat-history-store.test.ts` | `UT-CONSOLE-493-001..004` (below) |

## 4. Test plan (discriminating cells)

- **UT-CONSOLE-493-001 (RED, discriminating):** 201 messages with TWO complete pairs in ascending `serverTime` at the oldest positions (rest keyless) — excess=1 and the keyed-first sweep drops the OLDEST pair below the surviving floor while the newer pair survives as the floor anchor (a single keyed pair would be the exempt anchor and never drop — review finding). Save returns true, `wasLastSaveTrimmedKeyged()` is true, the raw snapshot carries `historyIncomplete: true`, `load()` projects it, the evicted pair is absent and the anchor present. Named defect: a count-cap keyed burial renders as complete history. Pre-fix on main: signal false, marker absent — the cell fails.
- **UT-CONSOLE-493-002:** 201 keyless messages — the count trim drops keyless only; no signal, no marker (browser-only protection parity with UT-CONSOLE-466-004b).
- **UT-CONSOLE-493-003:** per-save reset + carry — after a 001-shaped seed save, a small (≤200) save with omitted gap inputs reads the signal false while the stored marker carries true.
- **UT-CONSOLE-493-004:** explicit-false override — a count-cap-trim save with `historyIncomplete: false` still persists the marker (the OR contract), and the floor anchor (max-serverTime pair) surviving the trim is pinned.
- The degraded/fence-rollback arm (signal true, `save()` returns false, nothing at rest) is inherited unchanged from UT-CONSOLE-466-004d — consumers gate on `saved &&`; no new cell.

Control objectives pinned in the cells' comments: AU-2/AU-3 (audit-trail fidelity of evicted history), SOC2 CC6.1 (honest rendering of incomplete history).

## 5. Acceptance criteria

- [ ] AC-1: A count-cap keyed eviction fires the per-save signal and persists the marker store-atomically (UT-493-001).
- [ ] AC-2: Keyless count-cap evictions never signal (UT-493-002); the signal resets per save while the marker carries (UT-493-003); explicit false cannot suppress a real eviction's marker (UT-493-004).
- [ ] AC-3: Byte-trim behavior byte-identical (UT-466-004 family green unchanged).
- [ ] AC-4: Full suites green, eslint 0 errors, `tsc -b` zero new-error files vs main baseline; UT coverage ≥90% changed lines/branches.

## 6. Gates

UT coverage ≥90% changed lines/branches; eslint 0 errors; `tsc -b` clean vs baseline; OCR pre-CodeRabbit gate at 0 undispositioned findings pre-push; owner merges.
