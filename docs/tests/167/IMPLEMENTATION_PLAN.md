# Implementation Plan: Issue #167 — Restore scoped conversation history and drafts after page reload

**Status:** implemented on `feat/167-history-drafts-restore`; see
"Implementation amendments" at the end for the three disclosed, reviewed
redesigns relative to this text.
**Acceptance authority:** issue #167 and parent kubernaut#855.
**Gate resolution (maintainer, 2026-11-27):** no private implementation-risk
companion exists and none was planned; the public
`docs/design/console/implementation-readiness.md` G1/G5 register is
authoritative for this boundary.

## Scope and non-goals

Restore browser-owned conversation history and unsent drafts for the
page-memory owner (`PageLifetimeChatOwnerProvider` → `useChatWithSession`)
after a page reload, isolated by trusted scope. No backend transcript store,
no resume/replay API, no automatic resend, no live-stream recovery claim, no
workflow/parameter editing. The legacy public `ChatContainer` /
no-argument `useChat` tab-global `sessionStorage` keys are neither read,
written, migrated nor deleted by the new path (unchanged from #170).

## Decisions

| # | Decision | Rationale |
| --- | --- | --- |
| D1 | `localStorage`, scope-partitioned composite key, login-lifetime retention | Maintainer UX intent (2026-10-29 steering + 2026-11-27 confirmation): keep conversation data as long as the user is logged in — survives reload AND tab/browser close; deleted on logout. Privacy controls: redaction on save, size caps, 24h TTL, stale-partition sweep for the same source+principal when a new authenticated session mounts, verify-after-delete on logout. Cross-tab: same-session tabs share one snapshot key; each save is one atomic `setItem` of the whole bounded snapshot, last-writer-wins, documented. |
| D2 | Restoration requires a verified scope (`source + principal + authSession`); without one the owner stays page-memory-only | Fail closed; keeps #170 behavior and its e2e intact; mock dev mode unchanged. |
| D3 | Snapshot carries the browser conversation/context UUID; a validated restore re-seeds the page session with it so an explicit follow-up send reattaches to the same backend context | Same-case reconnect semantics without auto-replay; the send is always explicit. |
| D4 | Never persist `thinking` (reasoning) entries, `isStreaming`, verification-step internals, or pending operational context (`kubernaut-pending-context` analog) | Privacy/redaction: cached content is presentation-only; no live handles or pending commands. |
| D5 | Store seams are per-owner instances with a per-effect-cycle generation token (StrictMode-safe: captured in the effect, closed only by that cycle's cleanup, re-established on remount); every read/write/clear re-checks the token and conversation generation before touching storage | Fences delayed writes/cleanup across logout, re-login, source change and owner replacement; survives React StrictMode double-mount (the hazard already mitigated for `McpClient` at ChatContainer.tsx:86-106). |
| D6 | Malformed, wrong-version, out-of-scope or oversized snapshots are rejected whole (fail closed) | Never display another owner's or corrupted data as history. |
| D7 | Restored conversations are read-only presentation + draft. Decision-critical structured fields (`workflowOptions`, `approvalRequest`, `approvalResolution`, `alignmentVerdict`, `verificationSteps`, `targetDivergence`) are stripped on save AND rejected on restore; operational action affordances (execute/approve/decline/dismiss/escalate/cancel) are disabled while the conversation is in the restored state, until a new explicit send re-establishes the live stream | G3/G4/G5: a tampered same-origin localStorage payload must not drive operational actions; cached content is not live-driver recovery. Scalar presentation fields (text, phase, timestamps, alertName/namespace/resource/rrId for the context strip) restore read-only. |
| D8 | Cross-tab logout fencing via tombstone: the identity-loss sweep writes a logout-epoch marker under a **distinct key outside the `kubernaut-console-history-v1:` prefix** (immune to the TTL and logout sweeps) keyed by the **hashed** `{source, principal}` (never raw iss/sub fragments at rest), with a bounded entry list (capped; oldest entries evicted); every save checks for a tombstone entry matching its own scope (refusing and closing regardless of activation state) and every save also re-checks `lifecycle.isCurrent()`; a fresh verified owner clears **only its own** `{source, principal}` entry on activation (preserving the backward-clock fix while keeping other users' fences intact); the mount-time stale-partition sweep (same source+principal, older authSession) also writes scope-matched tombstones for the partitions it deletes, fencing un-notified stale tabs of the same principal from refreshing a dead partition past the TTL | `signout-started` is broadcast cross-tab (BroadcastChannel/storage-event, auth-notifications.ts), but a write queued before the broadcast can land after the sweep, and neither session *replacement* nor stale-partition cleanup fires any notification; only a shared persistent marker scoped to the swept identities closes all three races while honoring the retention bound. |
| D9 | The identity-loss sweep fires **only on verified identity-loss transitions**, matched against the code's actual reason strings: `authentication-required`, `principal-replaced`, the cross-tab sign-out notification (change the no-arg `invalidateForGeneration()` at KubernautChat.tsx:343 to pass `"signout-started"` and add that branch), and the source-change `cleanupPendingRef` branch. The D11 authSession-change invalidation uses reason `"auth-session-replaced"` and does **not** sweep (the successor mount's same-source+principal stale-partition sweep covers the old session partition). Explicitly NOT swept: `authentication-unavailable`, `backend-incarnation-unavailable`, `backend-incarnation-changed` (retryable; the corpus rule "auth loading ≠ logout, don't wipe restored cache prematurely" forbids it). The outgoing scope identity is captured before the refs are cleared: the source-change **layout** effect stashes the outgoing `{source, principal}` in a `pendingSweepRef` (set before KubernautChat.tsx:132/:134 overwrite the refs), which the passive effect's `cleanupPendingRef` branch consumes and clears when calling `sweepScopedChatHistory({ source, principal })` (idempotent under StrictMode/authRetry re-runs); `invalidateLifecycle` captures its outgoing scope into a local before clearing `principalKeyRef`. The same-tab sign-out handler (`ChatPresenter.handleSignOut`) also calls the sweep + tombstone in its existing `try` block — BroadcastChannel/storage events never deliver to the signing-out tab itself, so without this the snapshot survives until TTL and the pagehide flush could re-persist it mid-sign-out | Preserves login-lifetime retention (D1) across transient failures; honors "stale cleanup must not erase a newer owner's data"; makes "deleted on logout" true in the signing-out tab. |
| D10 | rrId-provenance gating with an explicit carrier: `useChatWithSession` records rrIds observed in live event handlers (the `updates.rrId` / `rrUpdate.rrId` assignment sites) into a ref and exposes `isLiveRrId(id)`; the store's hydration result returns the restored rrId set; `useChatOwner` computes `effectiveRrId = investigationEngaged && isLiveRrId(rrId) ? rrId : undefined`. `sessionResetRef` is converted from a boolean to a `Set<string>` of consumed rrIds (mirroring `approvalFetchedRef`'s keying), pre-populated with the restored rrId set, gated by `!sessionResetRef.current.has(effectiveRrId)`, cleared by `clearConversation` alongside `approvalFetchedRef` — and when a live event handler records an rrId into the live-rrId ref, it also `delete`s that rrId from the Set, re-enabling the one-shot terminal reset for legitimately live re-references. `useRRStatus`'s public contract is unchanged (gating happens at the `effectiveRrId` computation) | A follow-up send must not re-subscribe status for the stale restored rrId (which would rotate away the re-seeded conversation and inject cached rrId context into a live prompt), nor inject a live approval card for a prior investigation's RAR; a follow-up send that legitimately re-references the rrId on the live stream re-enables it via the ref. |
| D11 | Scope-comparison parity: the revalidation comparison (KubernautChat.tsx:307) is extended to `principalKey` + `authSession`; an `authSession` change routes through `invalidateForGeneration` as a scope replacement, so session replacement never bypasses invalidation-before-cleanup ordering | Without this, a sid change silently remounts the provider with no invalidation, tombstone or sweep — violating the readiness rule that invalidation precedes cleanup. |

## Snapshot contract (version 1)

Storage key: `kubernaut-console-history-v1:<sha256(json([source, principal, authSession]))>`.
Key derivation: computed **eagerly and asynchronously in the provider before
the chat owner mounts** (the initializer and the pagehide flush read the
cached key, never await); if `crypto.subtle` is unavailable (non-secure
context) or the digest fails, the owner takes the existing storage-denied
page-memory degradation path (fail-closed per D2/D6; no WASM hash — the
deployed CSP `script-src 'self'` without `'wasm-unsafe-eval'` would break
it). The provider eagerly derives and caches **both** digests before the
owner mounts — the snapshot key **and** the tombstone scope key — and all
tombstone reads/writes (sign-out handler, `invalidateLifecycle`,
stale-partition sweep, save-time refusal, activation clear) use the cached
tombstone key; if either digest is unavailable (non-secure context, digest
failure) the owner takes the storage-denied degradation so no save can
bypass the fence. Principal = verified `principalKey` (iss+sub, never
display name/email), authSession = host-verified session generation. The
standalone claims validator **gains** explicit `\0` rejection in
`iss`/`sub`/`sid` (change item 8 + unit test — it does not exist today;
defense-in-depth against `principalKey` delimiter collision, immaterial to
the scope hash which JSON-encodes components). Drafts live inside the same
snapshot (single small write path).

```jsonc
{
  "version": 1,
  "conversationId": "<uuid-v4>",       // browser conversation/context id
  "savedAt": <epoch-ms>,
  "messages": [ /* validated ChatMessage subset */ ],
  "draft": "…",                        // unsent input text, may be ""
  "phase": "investigation" | null
}
```

- Message-field allowlist (exhaustive): `id`, `role`, `text`, `timestamp`,
  `phase`, `alertName`, `namespace`, `resource`, `clusterId`, `rrId`,
  `rca` (sub-allowlist: severity, confidence, causalChain, target,
  summary, signalName, namespace, clusterId, rrId, and the token/tool/turn
  count metrics as presentation-only), and `recoverySignal` kept as a
  read-only terminal marker. Stripped on save and rejected on restore
  (decision-critical or liveness-implying): `workflowOptions`,
  `approvalRequest`, `approvalResolution`, `alignmentVerdict`,
  `verificationSteps`, `targetDivergence`, `thinking`, `thinkingLabel`,
  `isStreaming` (rewritten false at save), `verifyingStartedAt`,
  `stabilizationWindow`. IDs are preserved verbatim (stable). The snapshot
  carries a validated boolean `interruptedAtSave` (true when any message had
  `isStreaming` at save time) — the carrier for the presenter's
  "connection was interrupted" notice on restore; tampering it only fakes a
  presentation notice, no security impact.
- **Draft write path:** the draft is saved on input change (debounced ~250ms)
  and flushed synchronously on `pagehide`/`visibilitychange(hidden)` — a typed
  draft with no sent message must survive tab close, not just reload. The
  flush reads the current draft from a ref kept in sync on every `setInput`,
  never from a stale effect closure.
- A message that was streaming at save time is restored as
  `isStreaming: false` with `restoredInterrupted: true`; the presenter shows
  a persistent "Restored from this browser — the live connection was
  interrupted" notice. No resend, no replay.
- **Restored conversations are disconnected and read-only (G1/G5 triage +
  review amendments):** a restored transcript renders presentation-only. The
  owner gates by rrId provenance (D10); operational action affordances are
  disabled (D7) until a new explicit send re-establishes the live stream.
  `PhaseIndicator` renders with `isActive={false}` while in the restored-only
  state (static dot, no elapsed timer) so cached phases do not imply a live
  verification stream. Cached content must not present live status/approval
  data as a recovered stream, and user action on cached structured content
  must not drive operational commands. Live recovery/concurrency remains
  separately qualified per the issue. Hydration is idempotent (replace
  semantics, never append) so StrictMode replay cannot duplicate messages.
- Retention/limits: last 200 messages, 256 KiB serialized cap, single
  snapshot per scope, 24h TTL. **Size-cap enforcement trims oldest messages
  first until the snapshot fits (never rejects a live save)** — measured
  spike fact: a realistic 200-message snapshot is ~227 KiB, but an
  RCA-heavy worst case reaches ~518 KiB, so trimming is the required
  behavior; after trimming thinking-equivalents, drop oldest messages.
  At load, an expired snapshot is treated as absent and deleted; at
  authenticated mount, **all** namespace keys with expired `savedAt` are
  swept (any principal), plus stale partitions of the same source+principal.
  Storage denial or quota errors degrade silently to page-memory behavior
  (chat keeps working, one-time non-blocking notice); a failed clear is
  surfaced like existing #168 cleanup failures.
- Logout / verified identity loss (D9) / source change: sweep per D9 (outgoing
  principal's partitions + all expired keys on principal replacement; all
  namespace keys on logout/`authentication-required`, since the per-browser
  oauth2-proxy cookie ends every console session) and write the tombstone
  (D8), before successor activation, with verify-after-delete like
  `clearConsoleSessionState()`. **This is a separate function
  (`sweepScopedChatHistory()`), invoked from exactly two places:
  `KubernautChat.invalidateLifecycle` (gated to the D9 identity-loss reasons
  only — never `authentication-unavailable` or the incarnation reasons) and
  the source-change `cleanupPendingRef` branch (KubernautChat.tsx:157-171);
  it is idempotent under that effect's StrictMode/authRetry re-runs, and a
  throw produces the existing auth-error retry gate — never from the #168
  App startup clear or `clearConsoleSessionState()` itself** (App.tsx:16
  runs the startup clear on every reload; wiring the sweep there would
  delete the snapshot before the owner mounts). The standalone #168 startup
  clearing of unbound *legacy* keys must not touch the
  `kubernaut-console-history-v1:` namespace (distinct keys, proven by test).

## Code changes (all within #167 territory)

1. `packages/ui-core/src/lib/chat-history-store.ts` (new) — versioned,
   validated snapshot store over a `ChatStorage` seam: `loadFor(scope)`,
   `save(scope, snapshot)`, `clearAll()`, epoch `close()`, redaction on save,
   size caps, quota handling.
2. `packages/ui-core/src/lib/page-chat-session.ts` — optional seed
   (`{ conversationId }`) for `createPageChatSession`: a `UUID_V4`-valid seed
   **replaces the initial rotation** (the constructor's `rotateContext()` at
   creation must not win over the seed) and is added to `usedContexts`; an
   invalid seed fails closed to a fresh context.
3. `packages/ui-core/src/hooks/useChat.ts` — `useChatWithSession` accepts an
   optional history-store seam: hydrate messages/phase on init, guarded save
   on change, delete on `clearHistory`. Public no-argument `useChat`
   untouched.
4. `packages/ui-core/src/components/ChatContainer.tsx` —
   `PageLifetimeChatOwnerProvider` takes an optional `scope` prop, creates
   the store/epoch, and passes it down: `useChatOwner(session, historyStore)`
   → `useChatWithSession(session, historyStore)` handles message/phase
   hydration (at the `useState` initializer, no post-mount flash) and the
   guarded save effect; the debounced draft save, the `pagehide`/
   `visibilitychange` flush and the input-ref sync live in `useChatOwner`
   where `setInput` is defined (the provider cannot reach the draft state).
   `handleSignOut` calls the sweep + tombstone (D9). `ChatPresenter` renders
   the restored/interrupted notice and the disconnected `PhaseIndicator`.
   Legacy `ChatOwnerProvider`/`ChatContainer` untouched.
5. `packages/ui-core/src/components/KubernautChat.tsx` —
   `principalKey` + `authSession` in the revalidation comparison (D11) and
   provider key; scope passed as
   `scope = { source: config.backendUrl, principal: user.principalKey,
   session: user.authSession }` (only when `authSession` is present, D2);
   identity-loss sweep wired per D9 (gated reasons in `invalidateLifecycle`
   plus the source-change `cleanupPendingRef` branch).
6. `packages/ui-core/src/lib/session-state.ts` — add the separate
   `sweepScopedChatHistory()` (namespace sweep + tombstone +
   verify-after-delete); `clearConsoleSessionState()` itself is unchanged.
7. `packages/ui-core/src/providers/auth.ts` — `KubernautUser.authSession?:
   string` (nonsecret, host-verified session generation).
8. `packages/standalone/src/ProxyAuthProvider.ts` — populate `authSession`
   from verified `claims.sid`; **accept `sid` rotation when `iss`+`sub` are
   unchanged** (returns the new `authSession`; keeps
   `AuthenticationRequiredError` for changed `iss`/`sub` or invalid claims —
   update the same-principal-rotation test lock accordingly, and add a
   component test that same-principal `sid` rotation routes through the D11
   `auth-session-replaced` invalidation, not `authentication-required`);
   mock path leaves `authSession` unset (page-memory only); the claims
   validator gains explicit `\0` rejection (+ unit test). Unit tests extend
   the **existing** standalone vitest suite (`auth-providers.test.ts`;
   infrastructure already landed with F-04 remediation — vitest.config.ts
   with coverage thresholds and `vitest run --coverage` script are present).
   Live-rrId recording in `useChatWithSession` must cover all six assignment
   sites (useChat.ts:504, 542, 550, 617, 669, 874/877 — the decision-artifact
   `rca.rrId` carriers last, load-bearing for the `lastRca?.rrId` fallback).
9. `e2e/console-foundation/` — a new sibling fixture: the tsx
   (`chat-history-browser.tsx`) lives in `packages/ui-core/src/test/`
   (mirroring `chat-memory-browser.tsx` — the fixture server only serves
   that module path), with only `chat-history.html` and the spec files
   in `e2e/console-foundation/`; the spec must run with
   `--config=playwright.console-foundation.config.ts` (the default config
   ignores `e2e/console-foundation/**`) and copy the deny-list origin
   (`CONSOLE_FOUNDATION_PORT`, default 43871) exactly. The fixture provides
   `AuthContext` (user with `principalKey` + `authSession`, no `lifecycle`
   — spike-proven tolerated), the provider `scope` prop and its own request
   log. The existing unscoped `chat-memory-browser.tsx` fixture and both
   #170 spec lanes (dev + production, the latter running
   `VITE_MOCK_A2A=true` with no `authSession`) are unchanged. Spike facts:
   zero-network-on-reload is assertable with the existing
   deny-unexpected-requests pattern; spec runtime ~3s plus ~25s fixture
   server boot per run. `e2e/live/**` and `.github/workflows/e2e-live.yml`
   are untouched (#184 territory).

## Test pyramid (business behavior tied to control objectives)

**Unit (vitest, new modules — target ≥90% line/branch on new code, enforced
per changed file by coverage thresholds added in this PR so the target is
machine-checked, per prior-audit F-02):** the `packages/ui-core` `test`
script gains `--coverage` (no CI YAML change needed — ci.yml runs
`pnpm test` → turbo → the per-package script, and the thresholds in
`vitest.config.ts` gate any coverage run; `@vitest/coverage-v8@5.1.0` is
already a devDependency). Spike-verified facts: the global 80/80/75/80 gate
**passes today** (89.0/85.55/88.68/84.41) so wiring coverage cannot fail
unrelated PRs; per-glob thresholds must use the **glob-keyed object form**
(`thresholds: { "src/hooks/useChat.ts": { lines: 90, branches: 90 }, ... }`)
— the vitest ≥3.2 array form is **silently ignored** on 5.1.0; glob groups
are additive on top of the global gate (a file must satisfy both); the
stories-file `coverage.exclude` glob does not actually filter
`*.stories.tsx` (they count as 0% toward global totals) and is fixed in
this PR so the numbers are clean. Threshold globs cover the
**new/rewritten modules only** (`chat-history-store.ts`, the predicate
module, `page-chat-session.ts`, `session-state.ts`): today's baseline for
the files #167 modifies is useChat 94.1 lines/84.3 branches, ChatContainer
86.8/87.3, KubernautChat 85.1/**72.0 branches**, session-state and
page-chat-session ~100 — KubernautChat's branch coverage must rise with the
D9/D11 wiring tests rather than be gated at 90 immediately.
`packages/standalone` already runs `vitest run --coverage`.
- store: validation/versioning/fail-closed on malformed, out-of-scope,
  oversized; redaction strips the D7 strip-list; `interruptedAtSave`
  carrier; quota+denial degrade (write-side **and** read-side: `loadFor`
  when `getItem` throws); eager async key derivation with non-secure-context
  degradation; epoch fence rejects post-close writes; composite-key
  isolation; tombstone (hashed scope keying, capped entries, scope-matched
  refusal and scope-matched clear, stale-partition sweep writes tombstones;
  backward clock step — unit-tier, not only the e2e path);
  `sweepScopedChatHistory` branches (all-namespace vs restricted-partition
  vs expired-only); the extracted `isIdentityLossSweepReason(reason)` pure
  predicate unit-tested against every reason string in KubernautChat.tsx
  plus `signout-started` and `auth-session-replaced`; hook-returned D7
  restored-read-only and D10 provenance/Set state asserted at hook level;
  same-principal `sid` rotation accepted by ProxyAuthProvider with changed
  `iss`/`sub` still rejected.
- page-chat-session seeding (reuse guard, invalid seed).
- ProxyAuthProvider `authSession` propagation; absent claims keep old shape.

**Component/integration (vitest + RTL):**
- scoped reload restore (messages + draft + stable ids), interrupted notice,
  no auto-send on restore.
- same-principal different-session (re-login) does not restore; different
  principal/source does not restore (cross-user/source/session isolation).
- logout and source change clear storage and fence delayed writes; stale
  cleanup cannot erase a newer owner's snapshot; a tombstone newer than the
  owner's mount refuses and closes subsequent saves (cross-tab logout race).
- storage failure: chat remains usable; failed clear surfaces retry gate; a
  one-time non-blocking notice informs the user when persistence degraded
  to page-memory (storage denied/quota) so they do not assume reload-safety.
- rrId provenance live-recording sites: all six `rrId` assignment sites
  (including the approval path, useChat.ts:874/877) feed `isLiveRrId`.
- React StrictMode double-mount: store created in the provider survives the
  simulated cleanup; saves after remount still work (per-effect-cycle token);
  hydration is idempotent (no duplicated messages on replay).
- storage injection: tampered snapshot with `workflowOptions`/
  `approvalRequest` payloads is stripped/rejected and renders no action
  affordances (D7).
- restored-state action gating: execute/approve/decline/dismiss/escalate/
  cancel affordances disabled while restored; enabled again only after a new
  explicit send; restored `verifying` phase renders `PhaseIndicator` with
  `isActive={false}` (no ticking timer, no pulse).
- rrId provenance (D10): restored terminal RR + follow-up send → no status
  subscribe, no context reset, no approval fetch for the restored rrId;
  live re-reference re-enables the one-shot terminal reset exactly once.
- same-principal `sid` rotation (D11): routes through `auth-session-replaced`
  invalidation and the successor's stale-partition sweep tombstones the old
  session partition; an un-notified stale tab of the same principal cannot
  refresh that partition (its saves are refused by the scope-matched
  tombstone).
- transient invalidations (D9): `authentication-unavailable`,
  `backend-incarnation-unavailable`, `backend-incarnation-changed` leave
  storage intact across retry.
- authSession change with same principal routes through invalidation as a
  scope replacement (D11), never a silent provider remount.

**Browser (Playwright, mocked e2e — PR-blocking suite):**
- reload restores scoped history + draft, legacy keys untouched, zero
  network requests on restore (no replay — includes no RR status stream and
  no approval fetch for restored content), explicit send uses restored
  conversation id.
- tab close/reopen while "logged in" (same fixture scope) still restores
  (login-lifetime retention), including an **unsent draft typed but never
  sent** (pagehide flush).
- in-tab sign-out: snapshot absent from localStorage before navigation
  completes; the pagehide flush cannot re-persist it (tombstone).
- two-tab logout: signing out in one tab deletes the snapshot and the second
  tab cannot re-write it after the sweep (tombstone); a fresh verified login
  clears the tombstone and can save again (including after a simulated
  backward clock step).
- storage-denied and quota paths degrade without widening the owner.
- cross-user isolation via distinct fixture scopes.

**Control mapping (documented in TEST_PLAN.md):**
- FedRAMP AC-12 (client-state session termination → logout sweep + tombstone;
  the known server-side revocation gap of prior-audit F-01/#91 remains open
  and outside this plan), SC-28/CM-6 (data minimization at rest: redaction,
  size caps, login-lifetime retention with logout sweep and 24h TTL).
- SOC2 CC6.1/CC6.6 (logical access isolation by verified scope).
- OWASP ASVS V3.3 (session), V5.1 (client-side storage non-secret, validated),
  V8.3 (data retention and deletion).

## Risks / open items

- `sid` availability: only ProxyAuthProvider verifies `sid` today; other
  hosts (plugins) get page-memory-only behavior until they supply
  `authSession` — documented, fail-closed.
- sessionStorage sweep must not touch the legacy keys owned by #170 paths —
  namespace-prefixed keys only.
- Mocked e2e (#170) expectations depend on the unscoped path staying
  non-restoring; guarded by keeping scope optional.

**Confidence: 0.95** — plan amended through 5 adversarial review rounds (33
findings), two FedRAMP/OWASP ASVS audit rounds + delta check (17 findings,
converged), and 6 throwaway spikes whose facts are folded in: coverage
wiring verified against the real suite (global gate passes today, working
glob-keyed threshold syntax, stories-exclude fix), 256 KiB cap sizing
measured (trim-oldest-first enforcement), digest latency measured (232 µs),
sid-rotation change impact measured (1 test lock), scoped e2e fixture
proven feasible with harness mechanics recorded. Remaining uncertainty is
discovery risk only (real React/browser interleavings, reviewer verdicts on
the actual diff) — closable by implementation, the second adversarial loop
and green CI, not by further planning.

## Implementation amendments (disclosed redesigns, reviewed in the
## implementation adversarial loop)

1. **Tombstone granularity (D8 refinement):** entries record the deleted
   *snapshot keys* (session-level) rather than a principal-level hash — a
   principal-level fence would also fence the successor's own fresh-session
   saves after a stale-partition sweep (same principal hash). Deleted keys
   are already hashed; no raw principal data at rest.
2. **Sweep location and signature:** `sweepScopedChatHistory()` and the
   other sweeps live in `chat-history-store.ts` (not `session-state.ts`)
   with an explicit `(storage, options)` seam, alongside the tombstone
   helpers they share.
3. **Two-segment snapshot key:** `kubernaut-console-history-v1:<principalHash>:<sessionHash>`
   — the principal-hash segment makes the restricted principal-replacement
   sweep and the stale-partition sweep expressible as key-prefix deletes
   without a sidecar index.
4. **D9 derivation race:** when the restricted sweep's keys were not
   pre-derived before invalidation, the outgoing principal's hash is
   derived asynchronously and the sweep runs as soon as it resolves (the
   TTL sweep remains the backstop) — never silently skipped.
