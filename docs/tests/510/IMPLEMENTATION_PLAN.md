# Implementation Plan: #510 — read-side count-cap trims mark keyed drops on the restored view

**Status: PLANNED — awaiting owner ratification on the issue.**

## 0. Contract of record

| Artifact | Value |
|---|---|
| Issue | jordigilh/kubernaut-console#510 (follow-up from the #493 OCR ensemble gate, PR #511) |
| Console baseline | `origin/main` `1f203215` (#515's merge) |
| Precedent | The save-side count-cap contract (#493, landed as `757b1e22`): pair-count the trim (`completePairCount(trimmed) < completePairCount(input)`), set `wasLastSaveTrimmedKeyged`, persist `historyIncomplete: true` store-atomically into the SAME save, OR-override explicit false |
| Defect site | `chat-history-store.ts` `projectStoredSnapshot` (~:1661-1711) — the read-side trim (`trimToCountCap` at ~:1671) can drop COMPLETE bridge pairs from a legacy/foreign/tampered snapshot with no `historyIncomplete` on the restored view; the marker projects only the stored field (~:1708). Receipted in the trim-site comment (~:1667-1671) as "marker-exempt BY INVARIANT — save() never writes >CHAT_HISTORY_MAX_MESSAGES, so this fires only on legacy/foreign/tampered snapshots" |

## 1. Outcome

A restored transcript whose read-side count-cap trim evicts a COMPLETE bridge pair carries `historyIncomplete: true` on the restored view — the same AU-2/AU-3 honesty contract #493 closed on the save side — AND the marker persists past the next save, because the hook's dirty-tracking seed is rebased onto the store's persisted gap state (the carry's own source). Two coordinated changes:

1. **Projection (store):** `projectStoredSnapshot` ORs the read-side pair-count loss into the projected marker. Presentation-only in the store: `load()`/`readChatHistoryDrawer()` never write.
2. **Persistence (hook):** the issue's premise — "the next save's carry keeps it honest" — is FALSE as traced: the same-conversation persist effect (`useChat.ts:1017`), the unload flush (`ChatContainer.tsx:484`), and the automatic rotation (`useChat.ts:617`) all use the dirty-omit rule (`ref !== seed ? ref : undefined`) with BOTH refs seeded from the restored view (`useChat.ts:846,871`), so a restored-true marker over marker-less legacy bytes passes `undefined` and the carry reads the raw stored snapshot (`chat-history-store.ts:2392-2405`) — marker absent, and the restore already trimmed the messages to cap so no later trim can re-derive it: a permanent silent burial. The fix seeds `historyIncompleteSeedRef` from `history.store.readPersistedGapState().historyIncomplete` (the carry's own source) instead of the projected view: when the stored value matches the restored view the seed is identical to today (unchanged → omit → carry, peer protection intact); when they differ (the read-trim loss) the mount-derived marker is dirty at mount and the first save persists explicit `true` — after which the stored marker is the carry's source and the state is stable across remounts.

Keyless-only read-side trims still never mark (browser-only protection parity). Snapshots at or under the cap never mark.

`discoverDrawerByRrId`'s retained-window trim (~:1644) needs NO marker (issue arm 2): it only gates rr_id matching — it never renders a transcript and returns `{key, conversationId, savedAt}` only; the actual restore of the matched drawer goes through `readDrawerSnapshot` → `projectStoredSnapshot`, which now marks. Declined per the in-loop option-selection default.

## 2. Design decisions

| # | Decision | Rationale |
|---|---|---|
| D1 | **Pair-count the read trim inside `projectStoredSnapshot`** — when `snapshot.messages.length > CHAT_HISTORY_MAX_MESSAGES`, compare `completePairCount` before/after `trimToCountCap`; a drop sets a local `capTrimKeyedLoss`. Same predicate, same helper, same sweep preference as the save side, so the two windows cannot diverge. | Mirrors #493 D1 exactly; surgical, no shared-helper signature change; the restore-side trim is the only reader that both trims AND renders |
| D2 | **OR into the projected marker: `snapshot.historyIncomplete === true \|\| capTrimKeyedLoss`** — the stored marker is never lost, the read-side drop adds to it. Presentation-only in the store: nothing is written back by the projection (load is read-only); persistence is closed by D6, not by this code. | #493's OR contract (a stored true plus a keyless-only trim stays true); no new write path |
| D3 | **Comment/doc receipts** — the trim-site "marker-exempt BY INVARIANT" comment (~:1667-1671) is now half-false (the marker EXEMPTION is retired; the legacy/foreign/tampered reachability note stays); the marker-projection comment (~:1705-1707) names the OR (no longer a pure pass-through); `RestoredChatHistory.historyIncomplete` doc (~:325-333) names the read-side projection class alongside the save-side eviction classes. | Evidence-vocabulary audit (a marker must claim what ran); the #493 loop's receipted load-side invariant comment is amended, not deleted |
| D4 | **No `cappedGapFloor` interaction** — a read-side count-cap eviction is store-observed permanent loss with no withheld-but-refetchable remainder, same as the save-side count cap. | #493 D4; byte-trim precedent |
| D5 | **`discoverDrawerByRrId` declined** (no marker at the discovery site) | Matching-only consumer; the restore path that renders already marks via D1; adding a marker to a three-way lookup result has no renderer |
| D7 | **The investigations pane consumes the marker** (owner-ruled in-scope from the fan-out review's HIGH): `investigations-page.tsx`'s `TerminalChatHistoryView` carries `result.restored.historyIncomplete` through the restore state and renders the chat surface's standing note (`HistoryIncompleteNote`, pane variant — a static transcript omits content) OUTSIDE the transcript's scroll region, like the chat surface's own note stack. Closes the render-side half of the issue's defect statement ("a restored transcript would render evicted keyed content as complete history") for every marker class — save-side #493 evictions and read-side #510 losses alike. Supersedes follow-up issue #518 (closed). | The issue's defect statement names the rendering surface; the fan-out review flagged it HIGH; the owner ruled it in-scope and against spawning follow-up issues |
| D6 | **Race-free seed via `RestoredChatHistory.storedHistoryIncomplete`** (`useChat.ts` seed line; one field + one projection line in the store): the restored view exposes the pre-OR STORED marker it read at load time, and `historyIncompleteSeedRef` seeds from it — a pure projection, no second storage read. When stored == projected the seed equals the old value (unchanged → omit → carry, peer protection intact); when they differ (the read-trim loss — the one case they can) the marker is dirty at mount and the first same-conversation save, unload flush, and automatic rotation all pass explicit `true` (UT-CONSOLE-510-070/071). Race-free by construction: a peer write between `load()` and mount cannot make the seed disagree with the restored view's own source bytes — the omit-carry path still reads fresh bytes at save time and preserves the peer's protection (UT-CONSOLE-510-072, mutation-verified against the fresh-read seed). Supersedes the earlier `readPersistedGapState()`-based seed (spike outcome: the load→mount window is real — `ChatContainer.tsx:2736-2758` — and the seed's second read both raced the peer write and cost render-phase I/O). | Adversarial plan-review finding 1 (HIGH) + the stale-ensemble's 4/4 race corroboration; the extension is the race-free closure named in the earlier residual |

## 3. Architecture (files touched)

| File | Change |
|---|---|
| `packages/ui-core/src/lib/chat-history-store.ts` | D1/D2 detection + OR in `projectStoredSnapshot`; D3 comment/doc receipts |
| `packages/ui-core/src/hooks/useChat.ts` | D6 seed rebase (~:871) + seed comment-block receipt (~:857-870) |
| `packages/ui-core/src/lib/chat-history-store.test.ts` | `UT-CONSOLE-510-001..005` (below) |
| `packages/ui-core/src/hooks/useChat.rotation.test.ts` (or the suite holding the marker-persistence cells — final location follows the existing convention) | `UT-CONSOLE-510-006` (below) |

## 4. Test plan (discriminating cells)

All cells seed a LEGACY oversized snapshot by writing raw JSON straight into the fake storage (reachability is none-by-construction — `save()` pre-trims — so the legacy shape is the only honest construction; precedent: the `discoverDrawerByRrId` retained-window cells). Every seeded snapshot carries the full `isLoadableStoredSnapshotShape` field set — `version: CHAT_HISTORY_VERSION`, UUID-v4 conversation id, `savedAt: now` (inside the injected clock's TTL/skew window), `draft: ""`, `phase: null`, `interruptedAtSave: false` — and, because the shapes carry keyed messages, `stitchingProvenance: "bridge"` (the #402 cross-check rejects keyed-but-unstamped snapshots as tampered); texts stay tiny so the byte gate never fires.

- **UT-CONSOLE-510-001 (RED, discriminating):** 201-message raw snapshot, TWO complete pairs ascending in `serverTime` at the oldest positions (rest keyless) — excess=1, the keyed-first sweep drops the OLDEST pair, the newer survives as floor anchor. `load()` restores `historyIncomplete: true`, the evicted pair is absent, the anchor present, exactly `CHAT_HISTORY_MAX_MESSAGES` messages, AND the raw stored bytes still lack the marker (load is read-only — presentation-only pin). Named defect: a read-side keyed burial renders as complete history. Pre-fix on main: marker undefined — the cell fails.
- **UT-CONSOLE-510-002:** 201 keyless messages — the read trim drops keyless only; no marker (browser-only protection parity with UT-CONSOLE-493-002).
- **UT-CONSOLE-510-003:** an oversized snapshot ALREADY carrying stored `historyIncomplete: true` keeps the marker even when the trim is keyless-only (the OR never loses the stored value).
- **UT-CONSOLE-510-004:** cap+1 with the ONLY keyed pair as the floor anchor — the anchor exemption holds; no marker (boundary parity with UT-CONSOLE-493-006; CC6.1: no false incomplete note).
- **UT-CONSOLE-510-005 (RED):** the `readChatHistoryDrawer` non-destructive reader (#389 strand 1) projects the same marker for the same 001-shaped snapshot — both restore paths mark identically. Pre-fix: marker undefined — the cell fails.
- **UT-CONSOLE-510-070 (RED, hook-level, D6 — in `useChat.rotation.test.ts`, following that file's `UT-CONSOLE-CHAT-NNN` convention):** mount the hook over a 001-shaped legacy snapshot; after the mount's first persist, the raw stored snapshot carries `historyIncomplete: true` — the read-side marker PERSISTS through the dirty-omit rule instead of being silently dropped (adversarial-review finding 1). Pre-fix: the save carries from the marker-less legacy bytes — the cell fails.
- **UT-CONSOLE-510-071 (RED, hook-level, rotation):** the automatic rotation's successor save carries the marker via the DIRTY branch — the predecessor's bytes are marker-cleared between the mount save and the rotation so the carry reads false and a true successor isolates the dirty branch (ensemble 4/4 branch-isolation finding). Pre-fix: the carried branch dropped the marker — the cell fails.
- **UT-CONSOLE-510-072 (race closure, D6 spike):** a peer marker written between `load()` and mount survives this tab's first save (omit-carry); mutation-verified — a fresh-read seed clears it.
- **UT-CONSOLE-510-073 (explicit clear, mount-dirty state):** the clear resets the mount-dirty REF (the seed re-base is 069's — this fixture's seed is already false); the successor drawer starts clean and a later ordinary save does not resurrect the loss (waitFor-polled, save-ran-proofed).
- **UT-CONSOLE-510-007 (exact-cap boundary):** an exactly-at-cap all-keyed snapshot never marks — the read-side `>` guard's mirror of UT-CONSOLE-493-005.
- **UT-CONSOLE-389-03 cells (D7, RED pre-fix — in `investigations-page.test.tsx`, the read-only view's own block):** a restored transcript carrying the marker renders the standing incomplete note (RED pre-fix: "Unable to find ... /Recorded progress incomplete/"); the marker-less cell pins the negative (no false note); two ranking cells pin that the note follows the RANKED winner — a newer marker-less drawer beats an older marked one (no note), and a newer marked drawer's note renders. The pane renders the chat surface's own exported `ResyncNote` (single copy/markup source).

**Fixture-cap discipline (fix-induced finding, GREEN window):** the existing convert-discriminator cells in `ChatOwner.resync.test.tsx` hand-push a stamp onto an AT-CAP snapshot (probed: raw length 200 at each push site in the `seedCappedTailScenario` family) — post-fix that push crosses the read-side cap and the honest #510 marker fires, masking the cell's own discriminator (`IT-CONSOLE-466-009e` failed RED post-fix; `009`/`009b`/`009d` passed ambiguously). Fix: each of the five keyed-family push sites now shifts one message to stay at cap, isolating the convert seam. The pre-change variants (`013`/`013c`) need no change — their stamp is the ONLY keyed message, hence the exempt floor anchor (probe receipt: second-mount projection `len=201 loss=false keyedPre=1`), the exact boundary UT-510-004 pins.

Control objectives pinned in the cells' comments: FedRAMP AU-2/AU-3 (audit-trail fidelity of evicted history — the restored view never claims completeness it lost), SOC2 CC6.1 (honest rendering of incomplete history).

## 5. Acceptance criteria

- [ ] AC-1: A read-side count-cap keyed drop marks the restored view, via `load()` AND `readChatHistoryDrawer()`, without writing anything (UT-510-001, UT-510-005).
- [ ] AC-2: Keyless-only read trims never mark (UT-510-002); a stored marker survives a keyless-only trim (UT-510-003); the anchor exemption holds (UT-510-004).
- [ ] AC-3: The read-side marker persists past the first save after mount (UT-CONSOLE-510-070) and through an automatic rotation's successor save (UT-CONSOLE-510-071) — the D6 seed rebase; existing seed/dirty-omit cells (UT-CONSOLE-425-007 family, the rotation carry cells in `useChat.rotation.test.ts`, the ChatOwner resync marker cells) green unchanged.
- [ ] AC-4: Save-side behavior byte-identical (UT-CONSOLE-493-001..006 and UT-CONSOLE-466 family green unchanged); `discoverDrawerByRrId` retained-window cells green unchanged.
- [ ] AC-5: Full suites green, eslint 0 errors, `tsc -b` zero new-error files vs main baseline; UT coverage ≥90% changed lines/branches.

## 6. Residuals

- **Rotation-window writes:** an automatic rotation's predecessor-bound write during the rekey window uses `automaticGapInputs` (:616-619) — after D6 the dirty branch passes the ref, so a read-side marker persists through the rotation (UT-CONSOLE-510-071); the carried branch (ref == seed) is consistent by construction (seed == carry source). No residual.
- **A wrong-typed stored marker** (`historyIncomplete: "yes"`) projects to undefined and seeds false (`storedHistoryIncomplete` false) — same behavior as today (field-level fail-open); no residual.
- **Load→mount seed race — CLOSED by D6's extension (spike outcome):** the seed now reads the restored view's own load-time stored marker (`storedHistoryIncomplete`) — no second read exists to race; the omit-carry path reads fresh bytes at save time and preserves peer protection (UT-CONSOLE-510-072, mutation-verified against the fresh-read seed). Supersedes the earlier `readPersistedGapState()` seed, whose window was real (`ChatContainer.tsx:2736-2758`).
- **Near-miss pair shape — fact-refuted (ensemble 3/4 LOW):** a message with `serverMessageId` but no valid `serverTime` cannot exist in a LOADABLE snapshot — `stampingCrossCheckHolds` (`chat-history-store.ts:470-476`) rejects unstamped snapshots carrying any bridge field and stamped snapshots carrying any incomplete pair; the probe premise is unreachable. No cell minted.
- **Investigations pane render gap — CLOSED by D7 (owner-ruled in-scope):** the pane now consumes `restored.historyIncomplete` and renders the standing note; the residual this section previously recorded is superseded, and follow-up #518 is closed.
- **Unpinned combinations, examined and cleared (fan-out finding):** a legacy oversized snapshot that also carries `cappedGapFloor` projects marker+checkpoint together — the marker seed goes dirty, the checkpoint seed omits (carry), both honest; the degenerate anchor-drop trim (all pairs evicted) drops `stitchingProvenance` to undefined while the marker sets — pre-change resync semantics with the incomplete note, the honest pairing; `abandonmentCancelledRrIds` pass-through against the trimmed window is pre-existing and unchanged. Guarded by UT-510-002/003/004/007; no synthetic cells minted.

## 7. Gates

UT coverage ≥90% changed lines/branches; eslint 0 errors; `tsc -b` clean vs baseline; OCR pre-CodeRabbit gate at 0 undispositioned findings pre-push (ensemble-form exit + confirming pass); owner merges.
