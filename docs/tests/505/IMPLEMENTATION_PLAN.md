# DD: #505 sign-out's successor-conversation persist writes an un-tombstoned snapshot after both sweeps

Slice: fence the signing-out owner's history prefix so no post-sweep write
(the rekey's async successor save, the post-handler persist effect, the
pagehide/visibility flush) can land a kept-draft snapshot after sign-out
has condemned the scope.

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
  handler returns) with the kept draft (`useChat.ts:594-635`; minimization
  `messages.length > 0 || draft !== ""`).
- The persist paths (`persistSnapshot` `ChatContainer.tsx:411-446`; the
  useChat message-change effect `useChat.ts:1001`; the pagehide flush
  `ChatContainer.tsx:464-475`) run AFTER the handler — after BOTH sweeps —
  and are not session/lifecycle-fenced themselves; `save()`'s
  `fenceBlocksAndNotifies` (`chat-history-store.ts:2192-2200,2346`) is the
  only write-time gate, and it reads (a) the per-key tombstone and (b) the
  session sentinel at the store's `drawerPrefix`.
- `invalidate` (`KubernautChat.tsx:173-251`) fences+sweeps only the AUTH
  session's own prefix (`activeHistoryKeysRef`, derived at
  `KubernautChat.tsx:488-491` — skipped when `authSession` is absent, and
  cleared after each invalidation).
- Pane owners' history (`InvestigationChatHost.tsx:623-639, 825-837`) uses a
  DIFFERENT session segment → a different `drawerPrefix` than the auth
  lifecycle's. The window sign-out dispatch reaches the same
  `handleSignOut` (`InvestigationChatHost.tsx:1384-1395` → presenter handle
  `ChatContainer.tsx:2763`).
- EMPIRICAL PROBE (scratch cell, run pre-fix @ this base, then deleted):
  scoped owner + presenter + chip, typed draft, click sign-out, flush
  timers + dispatch `pagehide`, enumerate the outgoing prefix.
  - Blocked-sign-out arm (`invalidate` → `false`, its sweep never lands):
    successor drawer `kubernaut-console-history-v2:<tombstone>:<session>:<conv>`
    present with `{"messages":[],"draft":"secret-kept-draft",…}` — RED.
  - Normal arm (`invalidate` → `true` with production mode-all sweep
    semantics in the mock, NO session sentinel): the successor key is
    written AFTER the sweep (async rekey) — un-tombstoned — RED.
  - With a one-line `writeSessionFenceStrict(localStorage,
    history.keys.drawerPrefix, Date.now())` inserted in `handleSignOut`
    after `sweepOnSignOut`: BOTH arms GREEN (no drawer under the prefix).

## 2. Defect statement (verified arms)

1. **Async successor save (all owners):** the rekey save lands after both
   sweeps. Covered today ONLY by the invalidation's session sentinel for the
   DOCK owner (same prefix). For a PANE owner (different prefix) nothing
   covers it; for any owner in the blocked arm (invalidate `false` — the
   #403 quota-cliff receipt) nothing covers it.
2. **Post-handler persist + pagehide/visibility flush:** same coverage gap —
   the per-key tombstone cannot cover a key that did not exist at sweep
   time.

Impact: a kept-draft (PII) snapshot survives a sign-out attempt un-tombstoned
in the outgoing scope, re-persisted on every keystroke and at tab close,
until a successful retry or the TTL sweep.

## 3. Design

In `handleSignOut` (`ChatContainer.tsx`), immediately after
`history?.sweepOnSignOut()` and BEFORE `clearConversation()`:

```ts
if (history?.keys) writeSessionFenceStrict(localStorage, history.keys.drawerPrefix, Date.now());
```

- **Option selection (Tier 1 rule 5):** REUSE — `writeSessionFenceStrict`
  plus `save()`'s existing session-fence refusal; one site covers the dock
  owner and every pane owner (each owner fences ITS OWN prefix; `handleSignOut`
  is the single sign-out seam all owners share). DECLINE is not available
  (the write is the defect); a persist-path guard (`signOutRef`) would be an
  ADD covering fewer write paths (rekey save, message-change effect, debounce,
  pagehide, visibility) than the store-side fence, which covers ALL of them
  at one point. Net delta ≈ +6 lines production code, one site.
- **Ordering (receipted):** the fence must precede `clearConversation()` so
  the async rekey save itself refuses. Consequence, accepted: the fenced
  store's `clearConversationSnapshot` returns `false` → `clearHistory`
  returns `false` in the sign-out flow; `handleSignOut` deliberately ignores
  the result (the transcript was already wiped and the data already swept by
  `sweepOnSignOut`), and the error state is overwritten by handleSignOut's
  own `setError` on the false-invalidate arm. The successor snapshot never
  materializes in ANY arm.
- **Denial semantics:** `writeSessionFenceStrict` throws on storage denial →
  the existing `catch` → `preventDefault` + "Unable to clear conversation
  history from this browser. Retry sign out." (fail-closed, same as the owner
  sweep).
- **Blast-radius note:** a successful sign-out leaves the sentinel until TTL
  (existing `invalidate` precedent — accepted); a re-login derives a NEW
  session segment → new prefix, unaffected. Ordinary "New conversation"
  (`confirmClear`) does NOT pass through `handleSignOut` — no fence, draft
  survival (IT-CONSOLE-170-004) unchanged.

## 4. Acceptance cells (ChatContainer.auth.test.tsx, IT-CONSOLE- prefix per file convention)

- **IT-CONSOLE-AUTH-007 (RED bug-fix cell; control objectives: FedRAMP
  AU-2/AU-3, SOC 2 CC6.1, ASVS V5.1):** seed scope, type a kept draft,
  click sign-out with `invalidate` → `false` (its sweep never lands), flush
  timers, dispatch `pagehide`; assert NO drawer key under the outgoing
  prefix carries the draft (absent or tombstoned-equivalent refusal).
- **IT-CONSOLE-AUTH-008 (RED bug-fix cell, same objectives):** same shape
  with `invalidate` → `true` whose mock performs ONLY the production
  mode-all sweep (no session sentinel — the pane-arm model, receipted in
  §1); assert the same absence.
- **IT-CONSOLE-AUTH-009 (control):** ordinary `confirmClear` ("New
  conversation") still persists the kept draft under the successor and the
  session sentinel is NOT written (guards over-fencing; complements
  IT-CONSOLE-170-004).
- Existing sign-out cells (IT-CONSOLE-168-005, IT-CONSOLE-AUTH-006) must
  stay green (fence does not change the deny/`false` navigation-blocking
  contracts).

## 5. Probes

- The §1 scratch probe is transcribed into cells 007/008 (RED confirmed
  pre-fix; the probe receipts above are the RED evidence).
- Boundary probes: draft-only (no messages) — the primary shape; empty
  draft + empty messages — minimization skip (persist no-ops, nothing to
  fence-assert beyond absence); pagehide AND visibilitychange-hidden flush
  both refused.

## 6. Gates

eslint 0 errors; `tsc -b` zero new-error files vs the main baseline;
coverage ≥90% changed lines/branches; full ui-core suite green; RED quoted
for 007/008 pre-fix. Then the OCR gate loop (ensemble-form exit) →
preemption + fixture passes → push gate → PR (Closes #505).

## 7. Threat model / enforcement parity (persistent-storage + auth boundary)

- Concurrent writers enumerated: the signing-out tab's own rekey save,
  debounce, message-change effect, pagehide + visibility flush (all refused
  by the sentinel via `save()`); a PEER tab's saves (sentinel is a storage
  key — peers read it through the same `save()` gate); cross-tab
  sign-out-started receivers (`KubernautChat.tsx:566-584` sweep+fence their
  own scope — unchanged). Framework double-invoke (StrictMode): the fence
  write is idempotent (same key/value shape).
- Consume-time re-verification: `save()` re-reads the sentinel on EVERY
  write — the fence is not a one-time check.
- Decline-consequence census (the fence declines saves): consumers of
  `save()`'s boolean — `persistSnapshot` (skips trim-marking on false, by
  design), the useChat effect (same), the rekey explicit path (ignores
  false), `clearConversationSnapshot` (returns false → clearHistory false —
  receipted in §3). No consumer treats a refused save as data-written.

## 8. Residuals

- A blocked sign-out (invalidate `false`) leaves the OUTGOING prefix fenced
  until TTL; the still-signed-in user's draft edits in THAT owner stop
  persisting until retry/re-login. Precedent: the dock prefix is already
  fenced by `invalidate` on every sign-out attempt. Named, accepted.
- The issue's two minor companions (closed-pane `handles`/`signOutRef`
  entry leak; unscoped `chatHistoryFixture.render(true)` shape) remain
  deferred per the issue's disposition — not this slice.
