# DD: #505 sign-out's successor-conversation persist writes an un-tombstoned snapshot after both sweeps

Slice: fence the signing-out owner's history prefix so no post-sweep write
(the rekey's async successor save, the post-handler persist effect, the
pagehide/visibility flush) can land a kept-draft snapshot after sign-out
has condemned the scope.

**Amendment 1 (adversarial plan review, findings F1-F8 — supersedes the
original arm taxonomy and consequence analysis).** Each delta is verified
against source at the cited lines; the fix shape is unchanged.

## 1. Preflight receipts (origin/main @ b460bc8ff)

- `handleSignOut` (`packages/ui-core/src/components/ChatContainer.tsx:2333-2363`):
  `cancelStream()` → `history?.sweepOnSignOut()` → `clearConversation()` →
  `notifyAuthLifecycleChanged("signout-started")` →
  `lifecycle?.invalidate("signout-started")`; `false` → `preventDefault` +
  error (the #403 contract — respected, unchanged by this slice).
- `sweepOnSignOut` (`ChatContainer.tsx:2604-2611`): GLOBAL mode-all sweep +
  `addChatHistoryFence` on the OPEN-TIME snapshot key only. No session
  sentinel is written by the owner.
- `clearHistory` (`packages/ui-core/src/hooks/useChat.ts:2561-2656`) rotates
  to a successor context, then `rekeyStoreAfterRotation` re-persists under
  the successor key **asynchronously** (key derivation resolves after the
  handler returns) with the kept draft (`useChat.ts:562-635`; minimization
  `messages.length > 0 || draft !== ""`).
- The persist paths (`persistSnapshot` `ChatContainer.tsx:411-446`; the
  useChat message-change effect `useChat.ts:1001`; the pagehide flush
  `ChatContainer.tsx:464-475`) run AFTER the handler — after BOTH sweeps —
  and are not session/lifecycle-fenced themselves; `save()`'s
  `fenceBlocksAndNotifies` (`chat-history-store.ts:2192-2200,2346`) is the
  only write-time gate, and it reads (a) the per-key tombstone and (b) the
  session sentinel at the store's `drawerPrefix`. Every persist path funnels
  into `store.save()`; `recordAbandonmentCancelled` is fence-gated too
  (`chat-history-store.ts:2521-2523`).
- `invalidate` (`KubernautChat.tsx:173-251`) fences+sweeps only when
  `activeHistoryKeysRef` is set (`ownScopeKeys`), derived at
  `KubernautChat.tsx:488-491`. When the ref is UNSET — sign-out racing the
  async derivation — `invalidate` runs mode-all WITHOUT the sentinel
  (`KubernautChat.tsx:218-222`). When its own cleanup fails it returns
  `false` with NEITHER sweep NOR sentinel landed (`KubernautChat.tsx:242-251`).
- ALL production owners (dock and every pane) derive their drawers from the
  SAME `historyScope` = `{ source: config.backendUrl, principal:
  user.principalKey, session: user.authSession }` (`KubernautChat.tsx:86-90`,
  passed at `:757/:814`, consumed at `InvestigationChatHost.tsx:628/:830`),
  and `drawerPrefix` derives solely from the principal+session hashes
  (`chat-history-store.ts:106`) — the same segments `invalidate` derives
  `ownScopeKeys` from. On the SUCCESS arm the invalidation's sentinel
  therefore covers every owner's prefix. (The original draft's
  "different pane prefix" claim was a TEST-FIXTURE artifact — review F1.)
- EMPIRICAL PROBE (scratch cell, run pre-fix @ this base, then deleted):
  scoped owner + presenter + chip, typed draft, click sign-out, flush
  timers + dispatch `pagehide`, enumerate the outgoing prefix.
  - Blocked-sign-out arm (`invalidate` → `false`, its sweep never lands):
    successor drawer `kubernaut-console-history-v2:<tombstone>:<session>:<conv>`
    present with `{"messages":[],"draft":"secret-kept-draft",…}` — RED.
  - Derivation-pending arm (`invalidate` → `true` with production mode-all
    sweep semantics in the mock, NO session sentinel): the successor key is
    written AFTER the sweep (async rekey) — un-tombstoned — RED.
  - With a one-line `writeSessionFenceStrict(localStorage,
    history.keys.drawerPrefix, Date.now())` inserted in `handleSignOut`
    after `sweepOnSignOut`: BOTH arms GREEN (no drawer under the prefix).
  - Full ui-core suite (3558 cells) with the fix applied: all green; tsc
    251 baseline errors unchanged; eslint 0 errors on the touched file.

## 2. Defect statement (verified arms)

The successor snapshot is written by the ASYNC rekey save after the handler
returns — after both sweeps — so no per-key tombstone can cover a key that
did not exist at sweep time. The invalidation's session sentinel covers it
ONLY when `invalidate` both runs and has `ownScopeKeys`. Two production
arms leave the write uncovered:

1. **Blocked arm:** `invalidate` returns `false` — its own sweep and
   sentinel never land (quota/denial inside its cleanup; the #403
   receipted cliff). The successor snapshot lands un-tombstoned and every
   later persist path re-writes it.
2. **Derivation-pending arm:** sign-out fires before the async
   scope-key derivation lands in `activeHistoryKeysRef` — `invalidate`
   sweeps mode-all but writes NO sentinel (`KubernautChat.tsx:218-222`),
   so the async successor save is unblocked.

Impact: a kept-draft (PII) snapshot survives a sign-out attempt un-tombstoned
in the outgoing scope, re-persisted on every keystroke and at tab close,
until a successful retry or the TTL sweep.

## 3. Design

In `handleSignOut` (`ChatContainer.tsx`), immediately after
`history?.sweepOnSignOut()` and BEFORE `clearConversation()`:

```ts
if (history?.keys) writeSessionFenceThenSweep(localStorage, history.keys.drawerPrefix, Date.now(), () => history?.sweepOnSignOut());
else history?.sweepOnSignOut();
```

- **Seam (amendment 2, ensemble round 2):** the fence rides
  `writeSessionFenceThenSweep` — the store's dedicated fence-first helper —
  mirroring the sibling invalidation path's quota-recovery discipline
  (KubernautChat.tsx:218-222): on a full origin the sweep reclaims, the
  fence retries, and the sweep re-runs to remove writes that slipped in
  before the fence existed. The owner sweep (mode-all + open-key fence)
  runs as the helper's sweep closure; a fence/sweep failure throws into
  the existing fail-closed catch.

- **Option selection (Tier 1 rule 5):** REUSE — `writeSessionFenceStrict`
  plus `save()`'s existing session-fence refusal; one site covers every
  owner (each owner fences ITS OWN prefix; `handleSignOut` is the single
  sign-out seam all owners share — the window dispatch reaches the
  presented pane's own `handleSignOut`,
  `InvestigationChatHost.tsx:1385-1395`). DECLINE is not available (the
  write is the defect); a persist-path guard (`signOutRef`) would be an ADD
  covering fewer write paths (rekey save, message-change effect, debounce,
  pagehide, visibility) than the store-side fence, which covers ALL of them
  at one point. Net delta ≈ +6 lines production code, one site.
- **Placement:** any synchronous placement in the handler precedes the
  async rekey save (the rekey save fires from the resolved derivation
  promise, after the handler returns — `useChat.ts:562-620`); we place it
  immediately after `sweepOnSignOut()` so the whole sign-out seam carries
  one fence-then-clear sequence. (Review F3: post-`clearConversation`
  placement would behave identically; no necessity is claimed.)
- **No clearHistory interaction (review F2, verified):**
  `clearConversationSnapshot` → `discardAll(false)` is LEASE-gated only —
  it never reads the session sentinel (`chat-history-store.ts:2090-2172`).
  After the owner's mode-all sweep the targets are absent; removal of an
  absent key is a no-op success, so the result is `"removed"` and
  `clearHistory` returns `true` in the sign-out flow. No error state is
  set by this path; no stale-error interaction exists.
- **Store⟔keys invariant (review F6):** every owner shape pairs them —
  `ScopedChatOwnerProvider` (`ChatContainer.tsx:2578,2596-2601`), both pane
  constructions (`InvestigationChatHost.tsx:623-628,826-828`); page-memory
  and degraded owners have neither. The `history?.keys` guard therefore
  never skips a live store; a future decoupled owner shape must preserve
  `store ⇒ keys` or the fence silently no-ops (cell 009's control
  assertion keeps this honest from the sign-out side).
- **Denial semantics:** `writeSessionFenceStrict` throws on storage denial →
  the existing `catch` → `preventDefault` + "Unable to clear conversation
  history from this browser. Retry sign out." (fail-closed, same as the
  owner sweep).
- **Blast-radius note:** a successful sign-out leaves the sentinel until
  TTL (existing `invalidate` precedent — accepted); a re-login derives a
  NEW session segment → new prefix, unaffected. Ordinary "New conversation"
  (`confirmClear`) does NOT pass through `handleSignOut` — no fence, draft
  survival (IT-CONSOLE-170-004) unchanged.

## 4. Acceptance cells (ChatContainer.auth.test.tsx, IT-CONSOLE- prefix per file convention)

- **IT-CONSOLE-AUTH-007 (RED bug-fix cell; control objectives: FedRAMP
  AU-2/AU-3, SOC 2 CC6.1, ASVS V5.1):** seed scope, type a kept draft,
  click sign-out with `invalidate` → `false` (blocked arm — its sweep never
  lands), flush timers, dispatch `pagehide`; assert NO 3-segment drawer key
  under the outgoing prefix carries the draft. Enumeration MUST exclude
  session-fence sentinels (2-segment keys, `sessionFenceKeyOf` =
  `drawerPrefix` minus the trailing `:` — `chat-history-store.ts:1116-1124`)
  or the sentinel trips a naive prefix match (review F4).
- **IT-CONSOLE-AUTH-008 (RED bug-fix cell, same objectives):** same shape
  with `invalidate` → `true` whose mock performs ONLY the production
  mode-all sweep with NO sentinel — the derivation-pending arm model
  (`activeHistoryKeysRef` unset at sign-out; review F5); the mock sweep
  skips sentinel keys like production (`chat-history-store.ts:1348`).
  Assert the same drawer-key absence.
- **IT-CONSOLE-AUTH-009 (control):** ordinary `confirmClear` ("New
  conversation") still persists the kept draft under the successor and the
  session sentinel is NOT written (guards over-fencing; complements
  IT-CONSOLE-170-004).
- Existing sign-out cells (IT-CONSOLE-168-005, IT-CONSOLE-AUTH-006,
  IT-CONSOLE-167-005, POPOVER-020/021/025, 340-017) stay green — verified
  by prediction against each cell's assertion surface (review F10) and by
  the full-suite spike (3558 green with the fix applied). The sign-out now
  leaves a sentinel key in storage — noted so a storage-shape assertion is
  never surprised.

## 5. Probes

- The §1 scratch probe is transcribed into cells 007/008 (RED confirmed
  pre-fix; the probe receipts above are the RED evidence).
- Boundary probes: draft-only (no messages) — the primary shape; empty
  draft + empty messages — minimization skip (persist no-ops, nothing to
  fence-assert beyond absence); pagehide AND visibilitychange-hidden flush
  both refused.

## 6. Gates

eslint 0 errors; `tsc -b` zero new-error files vs the main baseline (spiked:
251 = 251); coverage ≥90% changed lines/branches; full ui-core suite green
(spiked: 3558/3558 with the fix); RED quoted for 007/008 pre-fix. Then the
OCR gate loop (ensemble-form exit) → preemption + fixture passes → push
gate → PR (Closes #505). Pre-commit sweep checklist rows (R31 B-arm) ride
the fix-batch commit message.

## 7. Threat model / enforcement parity (persistent-storage + auth boundary)

- Concurrent writers enumerated: the signing-out tab's own rekey save,
  debounce, message-change effect, pagehide + visibility flush (all refused
  by the sentinel via `save()`); a PEER tab's saves (sentinel is a storage
  key — peers read it through the same `save()` gate); cross-tab
  sign-out-started receivers (`KubernautChat.tsx:566-584` sweep+fence their
  own scope — unchanged). Framework double-invoke (StrictMode): the fence
  write is idempotent (same key/value shape); `handleSignOut` is an event
  handler, never double-invoked.
- `refreshOwnClaim` (the 45s pane heartbeat, `InvestigationChatHost.tsx:1328-1333`
  → `chat-history-store.ts:2855-2861`) is NOT fence-gated and writes claim
  entries (not snapshots, no PII) under the prefix post-sign-out —
  **named residual, accepted**: claim keys carry no conversation content
  and expire by TTL; fencing them adds store surface for zero PII benefit.
- Consume-time re-verification: `save()` re-reads the sentinel on EVERY
  write — the fence is not a one-time check.
- Decline-consequence census (the fence declines saves): consumers of
  `save()`'s boolean — `persistSnapshot` (skips trim-marking on false, by
  design), the useChat effect (same), the rekey explicit path (ignores
  false), the abandonment unload path (`recordAbandonmentCancelled` —
  fence-gated, removes its own write on refusal). `clearConversationSnapshot`
  is NOT a `save()` consumer (lease-gated only — §3). No consumer treats a
  refused save as data-written.

## 8. Residuals

- A blocked sign-out (invalidate `false`) leaves the OUTGOING prefix fenced
  until TTL. Consequences, stated fully (review F8): draft edits in that
  owner stop persisting (the first refused save closes the store,
  `chat-history-store.ts:2347-2349`), and a reload cannot re-discover the
  conversation (discovery skips fenced drawers,
  `ChatContainer.tsx:2570-2574`) until the 24h TTL. Precedent is PARTIAL:
  the quota arm of `invalidate` already leaves the same shape, but the
  non-quota denial arm throws BEFORE any sentinel lands
  (`chat-history-store.ts:1156-1158`), so drafts there persist today and
  stop post-fix. Named, accepted — the alternative is the un-tombstoned PII
  snapshot this slice exists to kill.
- **Owner-side derivation race (amendment 2, ensemble round 2 — DECLINE,
  named residual):** a sign-out click that fires while the OWNER's own
  scope-key derivation is still pending skips the fence (no keys) — but no
  store exists either (the presenter is not mounted; nothing can persist).
  The residual window is the blocked arm ONLY: the derivation completes
  after the click, a store materializes, and the still-signed-in user's
  drafts persist unfenced until a successful sign-out retry (which now has
  keys and fences). Bounded: navigation was blocked (the user remains
  authenticated — live-session persistence, not a sign-out leak), and any
  retry closes it. Fixing it would require a sign-out latch consulted
  inside the provider's async completion — an ADD for a third-order,
  self-healing edge; declined per the option-selection order.
- The issue's two minor companions (closed-pane `handles`/`signOutRef`
  entry leak; unscoped `chatHistoryFixture.render(true)` shape) remain
  deferred per the issue's disposition — not this slice.
