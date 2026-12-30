# Implementation Plan: #425 — Relax truncated-page stitching to exact-key (kubernaut#2908 amendment 3aeb1a76b)

**Status: PLANNED — awaiting owner ratification on the issue.**

## 0. Contract of record

| Artifact | Value |
|---|---|
| Upstream amendment | kubernaut#2908 (MERGED) spec amendment `3aeb1a76b`: dropped-head offset counting makes replayed tie-group `message_id`s **stable across reads with different tail sizes**; end-to-end receipt `IT-AF-2903-OWNER-007` |
| Console baseline | `origin/main` `47a40fe` (post-#449 #429-fold, post-#458 audit-paging) |
| Preflight | The stitch block (`useChat.ts:2360-2476`) and its cells (`ChatOwner.resync.test.tsx` 018/020) are byte-stable since the #447 combed rebuild; #449 touched `console/` validators only, #458 touched audit-live paging only — the relaxation applies against the same shape `e370b62` authored |

The amendment removes the failure mode `e370b62` defended against: the tail window can still split a same-timestamp tie group, but the surviving part now keeps its own stable identity across reads — a `message_id` on a truncated page names the same event a complete re-read would name. Keys on truncated pages are genuine identities; the truncated⇒unkeyed-append rule is over-conservative (it causes visible duplication exact-key stitching would prevent, and the tightened truncated semantics — out-of-order floor cases now return `truncated=true` — produce more such appends).

## 1. Outcome

Truncated pages stitch by exact `message_id` exactly like complete pages: unknown keys append (with `serverMessageId` AND `serverTime` retained), known keys keep the snapshot copy (stream > snapshot > tail). The `keysInvalid` strip, its comment block, and the `result.completeness !== "truncated"` guards on `seenOutside`/`seen` retire. The incomplete-history note still renders on truncated pages (the window cut events; the floor cannot recover them until backward paging exists). The serverTime floor stays bounded by the unchanged complete-pair invariant.

## 2. Decisions (each grounded)

| # | Decision | Evidence |
|---|---|---|
| R1 | **Truncated pages use the same exact-key discrimination as complete pages.** `seenOutside` (useChat.ts:2380) drops the `&& result.completeness !== "truncated"` conjunct; `keysInvalid` (:2417) and the strip block (:2453-2456) retire; `seen` becomes `exact ? <set> : undefined`. The in-updater skip domain stays ALL previous messages (restored or live-stamped) — the merge stays idempotent. | Issue scope bullet 1; amendment `3aeb1a76b` |
| R2 | **Both stamps retained; the floor-burial residual is named, not hidden.** Appended truncated events keep `serverMessageId` AND `serverTime` (the issue's scope retires the whole strip). The floor code (`useChat.ts:2187-2212`) is unchanged; since the window keeps the newest N, a retained stamp advances the next mount's `after` floor past the window-cut events, permanently excluding them until backward paging exists (the original store-review finding-1 rationale, still live for the `serverTime` half — only the `message_id`-half rationale is voided by the amendment). This is the owner-dispositioned residual the issue itself names: the incomplete-history note is the honest bound ("the floor cannot recover them until backward paging exists" — now tracked upstream as kubernaut#2950, console consumption as #466, gated on it). Pinned: IT-402-020 asserts retention (persist-side), the plan does not claim floor reachability for cut events. | Issue scope: "The `keysInvalid` strip … retire" + "the serverTime floor remains bounded by the complete-pair invariant (unchanged)" + "the floor cannot recover them until backward paging exists" |
| R5 | **Eviction-guard divergence acknowledgment (adversarial finding 2):** post-change, `seenOutside` (restored-only keys) and the in-updater `seen` (prev, incl. live-stamped) share the exact-key domain under truncation; the fences make them identical, and the named send-interleave residual (`useChat.ts:2326-2331`) can make `unknownOutside ⊇ unknown` — `tailCapped` true with a zero-delta merge. Direction is safe (outside-count ≥ inside-count never misses a needed cap) and the divergence is pre-existing for complete pages; truncated pages newly reach the same safe shape. The 033/034 cells are unaffected (their fixtures take the unkeyed/pre-change path). | useChat.ts:2380-2384 vs :2429-2441 |
| R6 | **Store byte-cap eviction prefers REPLAYABLE entries (CodeRabbit Major on #467, owner: fix in this PR).** The count guard bounds appends by MESSAGE COUNT while the store's save bounds bytes (256 KiB, oldest-first) — an oversized save could evict keyless browser-only originals from the saved copy while they stayed visible live (silent loss on next restore, pre-existing at base for complete appends; #425's retained stamps widened it). Fix: the byte-trim loop evicts the oldest SERVER-KEYED (complete-pair) message first; keyless entries go (oldest-first) only when no keyed message remains. **Floor-anchor amendment (owner-ratified, design amendment):** neither `trimToCountCap` nor `evictOneByReplayability` may evict the complete-pair entry carrying the MAXIMUM `serverTime` (the floor anchor, computed per trim invocation; ties resolve to the last in array order) — partial loss left evicted keyed events older than the surviving floor unreachable by the resync read, a gap the degrade ladder (unstamped → pre-change fallback) does not cover. Degenerate exception: when the cap cannot be met without the anchor (the anchor alone exceeds the byte cap, or excess ≥ message count), the anchor may go — the degrade path already covers total loss. Pinned by UT-CONSOLE-425-001 and UT-CONSOLE-425-011 (RED pre-fix: both keyed pairs evicted at excess = keyed count). | chat-history-store.ts:2188; CodeRabbit review 6515874117 |
| R7 | **Locally-withheld events keep their recovery point (CodeRabbit minor on #467, owner: surgical fix).** When the eviction guard withholds the oldest tail events LOCALLY (`unknown.length > appendBudget`), the kept events' pair strips (both halves — pair-atomicity) so the saved floor stays at the restored max and the next mount's re-read reaches the withheld events; exact-mode re-reads dedupe by key, pre-change re-reads re-append visibly (recoverable). The owner-ratified R2 tradeoff covers SERVER-cut events only — this closes the locally-withheld half, in both complete and truncated paths (the complete half pre-existed at base). Pinned by IT-CONSOLE-425-002 (RED pre-fix: saved floor advanced past withheld events). | useChat.ts updater; CodeRabbit review 6515874117 |
| R8 | **The incomplete-history note does not persist across remounts (CodeRabbit minor on #467, owner: fold into #466).** Post-#425 the floor advances past a truncated read, so the note vanishes after the first mount while history remains incomplete — the honest bound's own UX gap. Dispositioned to #466 (backward paging restructures the note's semantics anyway; persisting a marker now risks churn). Receipt on the finding's thread; #466 body carries the scope bullet. | CodeRabbit review 6515874117 (inline) |
| R3 | **The comment block citing kubernaut#2908 finding C is replaced, not appended**: the truncated-page comment (:2406-2416) now states the amendment (stable ids, `3aeb1a76b` / `IT-AF-2903-OWNER-007`) in the first line; the skip-domain comment's truncated sentence (:2422-2424) and the strip-rationale comment (:2447-2452) retire WITH the strip (adversarial round 2). The eviction-guard (:2360-2377), marker-position (:2459-2470), and PURE-updater (:2385-2399) comments are untouched. | e370b62 rationale retire (issue scope bullet 2); round-2 finding |
| R4 | **No wording change.** The incomplete-history note's fixed text ("Some earlier progress … may repeat what is already shown") stays: it remains honest for pre-change mode (whole-tail append) and for a later complete re-read rendering the cut part adjacent to shown content. No note/marker/outcome surface changes. | Issue: "the incomplete-history note still renders" |

## 3. Architecture (files touched)

| File | Change |
|---|---|
| `packages/ui-core/src/hooks/useChat.ts` | Retire the truncated-page key invalidation: two guard conjuncts + `keysInvalid` + strip block; comment block rewritten per R3. Net-negative diff. **Fix batch (R7):** the pair strips when the guard withheld events locally (`unknown.length > appendBudget`). |
| `packages/ui-core/src/lib/chat-history-store.ts` | **Fix batch (R6):** the byte-cap trim loop evicts oldest-keyed-first instead of blind oldest-first. |
| `packages/ui-core/src/components/ChatOwner.resync.test.tsx` | `IT-CONSOLE-402-018` rewritten: exact mode + truncated ⇒ known key SKIPS (snapshot copy stays, no duplication), unknown key appends keyed, note renders. `IT-CONSOLE-402-020` rewritten: pre-change + truncated ⇒ append RETAINS `serverMessageId`/`serverTime` (persist-side assertion), note renders. Both RED pre-fix. New `IT-CONSOLE-425-001` (all-known truncated zero-delta) and `IT-CONSOLE-425-002` (R7, RED pre-fix). |
| `packages/ui-core/src/lib/chat-history-store.test.ts` | **Fix batch (R6):** new `UT-CONSOLE-425-001` (RED pre-fix); the 007d message-trim probe's bulk is keyed to keep its pair-survives premise true under the new eviction preference. |
| `packages/ui-core/src/console/session-transcript-read.test.ts` | Comment-only edit: the comment at :339-341 references the orchestrator's retired `keysInvalid` strip (adversarial finding 3). |
| Other files | None. Complete-page stitching, seam marker, provenance stamping, adapter, and store are untouched (non-goals). |

## 4. Test plan (discriminating cells)

- **IT-CONSOLE-402-018 (rewrite, RED pre-fix):** bridge snapshot holds `mid-tie-0` (live copy); truncated page carries `mid-tie-0` (same event, stable id) + `mid-9`. Pre-fix: both append (keys stripped) → duplicated `mid-tie-0` text. Post-fix: the snapshot's live copy stays, the tail's `mid-tie-0` copy SKIPS, `mid-9` appends; the incomplete-history note renders. The named line-level defect: a keysInvalid remnant silently duplicates an event whose identity is stable.
- **IT-CONSOLE-402-020 (rewrite, RED pre-fix):** pre-change snapshot + truncated page ⇒ the appended event persists WITH `serverMessageId` and `serverTime` (persist-side assertion via `deriveChatHistoryKeys`, the 033 pattern). Pre-fix: both fields stripped → assertion fails. The named line-level defect: the strip still buried a genuine identity (mode escalation and floor contributions lost).
- **Regression sweep:** the full `ChatOwner.resync` + `useChat` + store suites; no other cells change (033/034 eviction cells unaffected — budget logic untouched; 031/032/021 fences unaffected).

Control objectives pinned in the cells' comments: AU-2/AU-3 (audit-trail fidelity of stitched history), AC-6 restated for truncated pages (exact-key is the mode in EITHER completeness).

## 5. Acceptance criteria

- [ ] AC-1: A truncated page stitches by exact key in both modes: known keys keep the snapshot copy, unknown keys append with key + serverTime retained (IT-402-018/020).
- [ ] AC-2: The incomplete-history note renders on truncated pages; no other note/outcome/marker behavior changes.
- [ ] AC-3: The serverTime floor keeps its complete-pair invariant (no floor-logic lines change).
- [ ] AC-4: Full resync/store suites green, eslint 0 errors, `tsc -b` zero new-error files vs main baseline.

## 6. Gates

UT/IT suites (`ChatOwner.resync.test.tsx`, `useChat.test.ts`, store suites) ≥90% changed lines/branches; eslint 0 errors; `tsc -b` clean vs baseline; OCR pass at 0 undispositioned findings pre-push; owner merges.
