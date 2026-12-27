# ADR-014: Owner-per-pane investigation dock (single active panel)

- **Status:** Accepted design direction (2026-12-14) — implements the #358 direction; runtime implementation follows this ADR
- **Date:** 2026-12-14
- **Implements:** [#358](https://github.com/jordigilh/kubernaut-console/issues/358)
- **Amends:** none; serves the [#339](https://github.com/jordigilh/kubernaut-console/issues/339) re-scope (two-context journey as two panes of one frame) for [#174](https://github.com/jordigilh/kubernaut-console/issues/174)
- **Read with:** [ADR-010](010-prototype-led-console-design.md) (design-first discipline), [ADR-013](013-abandonment-cancellation.md) (per-pane abandonment), [ADR-011](011-legacy-chat-path-deprecation.md)

## Context

The console supports exactly one active chat per page: `ChatContainer.tsx`'s
singleton `ChatOwnerContext` delivers one `useChatOwner` instance to one
`ChatPresenter`. Running two investigations side-by-side — the core scenario of
the #174 two-context qualification — currently means two browser tabs: no
shared frame, no quick switching, duplicated chrome.

**Framing (maintainer correction, 2026-12-15; supersedes the earlier
"existing page stays as-is" note): this is a NEW console UI, not an increment.**
The console is unreleased; the previous UI was only ever a single-investigation
screen with no user base to preserve. The dock therefore does **not coexist
with the old single-chat page — it BECOMES the console's chat surface**,
replacing the old page-level composition (standalone chat route, header
banner) rather than composing alongside it. One surface to build, qualify and
maintain: no dual mode, no feature flag. The existing `ChatPresenter` JSX is
**harvested** for the active-pane internals; the old page composition is
deleted, not maintained.

The maintainer direction (recorded 2026-12-15 on #358; not re-litigated here)
settles the interaction model:

1. **Single active chat panel.** Opening a new investigation minimizes the
   currently active one into a **dock entry**: a compact header row projecting
   that investigation's state (phase pill, RR id, last agent-message excerpt,
   streaming indicator — candidates demonstrated in the
   dock study, `mockups/console/investigation-dock.html`).
   Minimized investigations are **not torn down**: their status subscription,
   Stop/Cancel/abandonment gate state and scoped history stay live; only the
   presenter unmounts.
2. **Dock anchored to the bottom, overlaying the rest of the UI** (Gmail
   chat-dock style). Investigations are reachable from **any** console screen;
   existing pages (Clusters/Investigations/Policies) never reflow.
3. **Abandonment cancellation generalizes per registry:** `pagehide` walks ALL
   live investigations (active + minimized) and dispatches one keepalive POST
   per active RR. Late events for a minimized pane update its snippet without
   mutating the active pane — a first-class adversarial cell for the #339
   re-scope.

## Decision

### 0. A greenfield dock surface composing non-greenfield contract internals

The dock, its shell, the minimized-entry row, the snippet language, the focus
model and the visual treatment are **designed fresh** per the ADR-010 mockup
discipline. They are **not bound to the current `ChatContainer` presentation
tier** (page header, banner, layout, inline styles): the dock surface proposes
a coherent new visual composition (it may reuse the existing `--kn-*` design
tokens for palette consistency, but the composition is new).

**What still binds — the contract internals, which are control-bearing and NOT
greenfield:** `useChatOwner`'s semantics (live-rrId gating, D10
presentation-only restored ids, M-5 Stop/Cancel/abandonment distinctness),
`useRRStatus`, the #167 store disciplines under the conversation-keyed format
(§2), the #340 abandonment contract, auth-lifecycle fencing (M-7), and the
honesty rules (AU-3/AU-6/D10). **The new UI composes these; it does not
redefine them.**

**Qualification surface:** the dock is named explicitly as the new shell
region **`shell.investigation-dock`** in
[screen-contracts.md](../design/console/screen-contracts.md), so the #339
re-scope and #174 journey cells can reference it as its own qualification
surface with its own adversarial cells (minimized-pane event routing, N-pane
abandonment, snippet honesty). The single-investigation screen it replaces is
**superseded in the same unreleased product**; presentation-tier tests that
pin the old page composition are rewritten against the dock surface, while
business-level tests (owner semantics, store, abandonment) carry over
unchanged — the pyramid-invariant payoff.

### 1. A pane-keyed owner registry; the singleton context becomes the active-pane delivery seam

`useChatOwner` stays the single owner implementation, unchanged in its
per-conversation behavior (A2A stream, `useRRStatus` subscription, approval
fetch/watchdog, Stop/Cancel/abandonment gates, auth fencing). What changes is
how many owners a page holds:

- A **registry** (pane id → owner) keeps **N owner components mounted** for the
  page's lifetime, one per docked investigation. Each owner is a mounted
  React component running `useChatOwner` with its own chat session and its own
  drawer store (§2); minimized panes keep running their effects (status
  subscription, pagehide listener, gates) — only the presenter unmounts.
- **Exactly one presenter is mounted at a time**, against the active pane. The
  existing singleton `ChatOwnerContext` is retained as the delivery seam: a
  thin active-pane bridge provides the active pane's owner to the presenter
  tree. Because only one presenter exists, the singleton context needs no
  keying of its own — the registry, not the context, is multi-pane aware.
- **This is deliberately simpler than simultaneous presenters.** One live
  region, one focus model, one input, one scroll context, no N-way layout
  arbitration. The cost — a minimize/restore remount of the presenter — is
  accepted: owner state (messages, gates, subscriptions) survives remount by
  construction, and the restored transcript renders under the same D10
  cached-vs-live discipline as a reload restore.
- **Pane isolation is a first-class invariant (M-8 analog):** a pane's owner
  state is reachable only through its own registry entry. A late event for
  pane B (status transition, approval metadata, stream chunk) may project into
  pane B's dock-entry snippet, and must never read or write pane A's state.
  The registry exposes per-pane **snippet projections** (phase, rrId, excerpt,
  streaming) computed from that pane's owner only.

### 2. History keying: conversation-keyed snapshots (drawer-per-conversation)

**Maintainer decision (2026-12-15, recorded on #358; not re-litigated):** each
saved conversation is keyed by the conversation identity in addition to the
scope identity — a **drawer per conversation** — not a single
snapshot-per-scope with dividers inside. Rationale: it matches how the backend
keys investigations by rr_id; it avoids whole-drawer rewrite races between
concurrent live chats; it bounds corruption to one conversation; and it keeps
the existing sweeps/tombstones/#340 M-6 marker logic implementable per
conversation.

Keying scheme (extends `deriveChatHistoryKeys`):

- **Snapshot (drawer) key** = `<drawer prefix>:<principalHash>:<sessionHash>:<conversationHash>`
  where `conversationHash = sha256([source, principal, session, conversationId])`
  — the same digest discipline as today, one more segment. The drawer is
  chosen by the **session segment + conversation id**; the **scope key
  `{source, principal}` still governs ownership**: every drawer carries the
  principal hash segment, so the sign-out sweep (mode `"all"`) and the
  restricted sweep (principal replacement) operate on the same
  `principalHash` namespace match as today — sign-out wipes ALL
  conversations for the principal, unchanged. **Drawers live under their own
  prefix** (`kubernaut-console-history-v2:`, CodeRabbit review 6374708954):
  the new console's sweeps enumerate BOTH prefixes (legacy v1 leftovers are
  swept as normal namespace members), while the merge-base console's
  v1-prefix sweeps can never match, fence, or delete a drawer — a rollback
  cannot erase new work.
- Every pane — including the conversation active at load — owns a
  `createChatHistoryStore` instance over its own drawer. A pane's saves can
  never clobber another pane's drawer (the rewrite race the single snapshot
  had). There is no "primary" vs "dock" pane distinction in the store: the
  first pane is simply the one whose drawer was most recently saved.

**Every existing store discipline survives per drawer** (obligation, tested):

- **TTL (24h) and size caps:** per-drawer `savedAt`/byte-limit checks are
  unchanged — they already operate on one snapshot's raw payload.
- **Tombstone fencing (D8/D9):** tombstones are keyed by the full snapshot
  key, so per-drawer keys fence individually and compose: sweeping one
  drawer fences exactly that drawer's key, never a sibling's.
- **Stale-partition sweep:** today the successor owner deletes every
  same-principal key except its own snapshot. With N drawers the rule becomes
  segment-based: the sweep matches the full `prefix:principalHash:sessionHash`
  segment and deletes **other sessions'** drawers; the live session's sibling
  drawers are preserved. The own-scope activation fence/clear (`clearChatHistoryTombstone`)
  becomes per-drawer.
- **Restore-side projection/rejection (D7):** the allowlist, rejected-key and
  RCA sub-projection logic are per-payload — unchanged per drawer.
- **#340 M-6 record (`abandonmentCancelledRrIds`):** each pane's
  `recordAbandonmentCancelled` writes its own drawer; the **same-conversation
  guard becomes load-bearing across drawers** — the carry-forward read in
  `save()` must match BOTH the drawer key AND the `conversationId` (a second
  pane's drawer, or a failed clear's leftover, must never bleed a marker into
  another conversation's save). The preserve-on-omit / explicit-array
  set-or-clear contract (PR #348) is unchanged within a drawer.

**Migration/back-compat: none — the new format ships clean.** No import or
read-only fallback path is built (maintainer amendment, 2026-12-15). The new
store treats a stored old-format snapshot under the legacy key as **absent**
(the legacy `prefix:principalHash:sessionHash` key simply never matches a
drawer key, and the legacy entry is swept under the existing scope lifecycle
as a normal namespace member). The inverse also holds (CodeRabbit review
6374708954): the drawer prefix is NEW, so an older reader — a rolled-back
console mounting with the same origin, backend source, and principal — can
never match, fence, or delete a drawer; its sweeps pass straight over them.
Consequence, accepted as a product decision
and stated plainly: **a user reloading after the upgrade loses their previous
single-conversation restore — the chat renders as a fresh conversation with
no restored notice.** This is not a bug; the 24h TTL already made such
restores ephemeral, and no data beyond that window is affected.

**Dock restore rule on reload (maintainer decision, v1; reworded per
CodeRabbit review 6374708954):** after a successful load, the eligible
drawer with the **greatest `savedAt`** is restored as the active pane — its
drawer hydrates through the normal restore path (D10: restored content
labeled last-observed; no `session_replay` handback for an M-6-marked
rr_id). Restoration is NOT suppressed by minimize state: minimized owners
keep saving and flushing their drawers, so **minimizing all panes does not
stop a drawer from restoring** — the restore signal is snapshot recency,
not an active-at-unload flag. Other previously-live conversations do
**not** auto-rehydrate as minimized entries in v1 — their drawers simply
stay at rest until TTL (auto-rehydrate of siblings is a v2 candidate, not
committed here).


### 3. Abandonment cancellation: per-owner listeners compose to N dispatches

ADR-013 put the `pagehide` listener inside `useChatOwner`, gated on the same
state as the explicit Cancel. That design composes unchanged: **N mounted
owners register N listeners; one pagehide fires all of them; each dispatches
one keepalive POST for its own live, non-terminal, non-cancelled RR.**
Client-side idempotency stays per-RR (a repeated pagehide yields one POST per
investigation). The active pane's Stop/Cancel actions remain per-pane and
mutually independent; a Stop in pane A leaves pane B's abandonment path armed
(that is the point of O02/M-5 distinctness). Sign-out fencing (M-7) is
page-wide through the existing auth lifecycle: the fence invalidates every
pane's owner at once.

### 4. Layout, stacking, keyboard and ARIA discipline

Demonstrated in the dock study, `mockups/console/investigation-dock.html`;
the implementation contract:

- **Overlay, not reflow.** The dock is a fixed bottom overlay on any console
  screen. Pages beneath never resize; with no docked investigations the dock
  shows its empty/new-conversation entry state (the dock IS the chat surface —
  there is always a way to start a conversation).
- **Stacking:** the dock overlay sits above page chrome (z 60 in the study's
  scale) and **below in-pane modals** (z 100): the clear-history confirmation
  and approval decision surfaces render inside the active pane's stacking
  context, above the dock overlay, never underneath it.
- **Height cap:** the active pane occupies 24–75 % of viewport height with a
  pointer-draggable **and keyboard-operable** resize handle
  (`role="separator"`, arrow keys, Home/End, `aria-valuenow/min/max`). At
  ≤699px the pane collapses: only the dock entry strip remains, matching the
  mobile breakpoint discipline of ADR-010.
- **Keyboard navigation:** dock entries form a single roving-tabindex group
  (Arrow/Home/End between entries, Enter to activate, entries are buttons
  with explicit close affordances).
- **ARIA multi-log discipline:** **only the active pane** carries
  `role="log"` + `aria-live`; minimized entries are list items announcing a
  **summary** (snippet), never a transcript. **Snippet honesty (D10):**
  minimized-pane content is cached, never live — snippets render with
  last-observed provenance wording, and a restored-from-minimized pane labels
  its retained content as cached rather than presenting it as a live stream
  or a replay.

### 5. Per-pane #238 workspace binding

Each pane is one conversation bound to at most one case. The
`QualifiedConversationBinding` gate applies per pane: a pane opened from a
workspace presents that case's conversation only under a qualified binding
(`bindingQualifiesRoute`), and the existing `matchesLiveConversation`
lineage rule holds per pane — a pane's transcript can never present another
pane's case under its chrome. Opening a pane is a **new** conversation
(empty lineage); it never adopts another pane's transcript.

### 6. Entry point (FAB) and the concurrency cap

**Entry point — a Gmail-style FAB co-located with the dock, bottom-right,
above the dock row** (maintainer decision; not the top-right header). The
entry belongs to the same visual unit as the surface, and the existing
header's actions are active-pane-scoped (Cancel investigation, new
conversation, sign-out) — keeping page-level triggers out of that bar avoids
pane-ownership ambiguity. The FAB opens a small **popover containing the
standard investigate composer** ("Investigate …" prompt). **v1 scope:
starting a new investigation only** — no case picker, no reopen-from-history
in the popover (the case list already navigates; richer pickers are v2).

**Concurrency cap — block, never silently fail.** When the AF registry's
per-user session cap is hit, opening a new investigation is **blocked with an
explicit message** (honest refusal; no silent failure, no auto-minimize and
retry). The cap UX follows the console's honesty discipline: **name the
limit and tell the operator to close an investigation first**. The state is
discoverable in the dock itself — a disabled FAB with explanatory tooltip
and/or an inline notice in the popover. The cap is the backend's to enforce
(console-side checks are presentation only); a cap-exceeded open attempt
renders the refusal, it does not create a pane.

*Implementation status (review finding 5, recorded honestly):* the KA-side
cap is **not yet observable client-side**, so production wiring passes no
`maxPanes` and the dock does not fabricate a count — the refusal UI and its
tests exist behind the presentation-only precondition. Until a cap-state
read reaches the console, a cap-exceeded investigation surfaces as a
send-time stream/tool error; mapping that error onto the blocked-open
message is deferred to the qualification wiring (tracked with the #339
re-scope).

### 7. MCP client topology: one McpClient per pane

The dock makes the R-1 observation structural: N live investigations in one
page dispatching same-user tool calls. The two options were one `McpClient`
per owner (pane) vs one shared instance. **Decision: one per pane — Option 1 —
per the maintainer decision rule, on wire-contract evidence:**

> **#397 amendment (2026-12-20, kubernaut#2884 consumption):** the follow-up
> session class is selected at initialize via `params._meta`
> (`kubernaut_session_type: "followup"` + `followup_context.rr_id`), and a
> class is fixed at initialize — so the rule becomes **one `McpClient` per
> (pane, session-class)**: the terminal pane arms a second, lazily-created
> follow-up client alongside the investigation client. Both carry their own
> session ids, fences and `dispose()` DELETE discipline; the investigation
> client is never disposed at the terminal transition.

- **The wire contract does NOT carry rr-keyed end-to-end correlation in the
  result envelope.** Every `tools/call` is one HTTP POST whose response is
  correlated to its caller by the per-request promise
  (`packages/ui-core/src/lib/mcp-client.ts:160-218`, JSON-RPC id assigned
  client-locally at `:88-90`); results carry no rr_id routing key a shared
  client could dispatch on. The only shared routing state — the single
  `mcpSessionId` (`:77`, emitted `:120`, learned from the response header
  `:155-156`) plus the session-invalidation reset (`:286-290`), backend
  incarnation tracking (`:140-157`) and the lifecycle abort controller
  (`:80`) — is per-instance mutable state with no per-pane fencing. A shared
  client would make one pane's session reset/incarnation change/teardown
  observable to every other pane: exactly the cross-RR leakage the R-1 cell
  exists to catch, and closing it safely would require new protocol work,
  which is out of scope. Option 1 stands.
- **Option 1 is also the existing pattern, carried into the registry:**
  `useChatOwner` already constructs and disposes its own `McpClient` per
  owner (`packages/ui-core/src/components/ChatContainer.tsx:218-239`), keyed
  to the owner's auth lifecycle. N docked panes mean N clients by
  construction — no change to the owner seam at all.
- **Verified against AF's session-cap semantics:** the per-user cap that
  drives the blocked-open UX (§6) is a **registry cap on active
  investigations (RRs)**, not on MCP transport sessions — AF owns the pooled
  KA MCP session keyed `(rr_id, username)` per call
  ([ADR-013](013-abandonment-cancellation.md), consuming the
  kubernaut#2370 contract), while the console↔AF `Mcp-Session-Id` is a
  transport-level session per client. N per-pane initialize handshakes
  (initialize + `notifications/initialized`, `mcp-client.ts:249-278`) are
  bounded by the dock's pane count (≤ the registry cap) and do not consume
  or collide with the investigation cap. The handshake cost is accepted.

**Required adversarial test cell (recorded for the #339 re-scope):** two
panes dispatching tool calls concurrently through their own clients must stay
RR-correct — no cross-RR result leakage, no session mixup — including the
session-invalidation reset path firing in pane A while pane B's in-flight
call completes, abandonment/cancel fencing disposing one pane's client
without affecting the other's, and **pane A's close-time session DELETE not
disturbing pane B's session** (below). An independent cross-check (two
parallel evidence agents) confirmed the Option-1 facts: no rr_id echo in
tool results, per-exchange HTTP correlation, pooled KA session keyed
`(rr_id, username)` per call, and the per-user cap counting KA interactive
sessions — not browser MCP sessions.

**Finality (maintainer, closing the question):** Option 1 is FINAL — not
re-opened even with protocol freedom available (no back-compat constraint).
Option 2 was rejected on long-term maintenance grounds: shared-client
routing moves complexity INTO the client — an id-map dispatch, session-epoch
fencing and per-pane request tagging for the fences that per-owner disposal
gives by construction — a permanent subtle-correctness surface re-proved on
every seam change, in exchange for savings (fewer handshakes, less churn)
that are bounded and already mitigated by the DELETE-on-close /
staggered-init / cap-verification constraints below. Server-side session
complexity stays where it already lives and is tested.

**Revisit triggers (re-open Option 2 only if one materializes):** (a) pane
counts grow large (10+); (b) connection scarcity (mobile/restricted
networks); (c) AF moves to true multiplexed MCP sessions. Because no
back-compat debt exists, switching later is cheap — that flexibility is
itself a reason not to pay the complexity now.


1. **Eager session cleanup on pane close.** Browser-side `dispose()`
   (`mcp-client.ts:294-302`) sends no DELETE today, so closed panes leak AF
   SDK sessions until `SessionIdleTimeout`. The server already supports
   `DELETE /mcp` with the `Mcp-Session-Id` header (upstream
   `mcp_test.go:214`; exercised at
   `scoped-mcp-client.af-handler.integration.test.ts:61`). The dock's
   pane-close path sends it **best-effort, fire-and-forget
   (keepalive-style)** so AF sessions are reclaimed immediately — failure
   is non-fatal and the idle timeout remains the backstop.
2. **Stagger the initialize burst.** N simultaneous pane opens can trip
   PostAuthMiddleware's per-user `AllowRequest` per-minute rate limit
   (upstream `ratelimit.go:406-435`) before anything else. Pane client
   initialization is staggered (small per-pane delay or sequential
   handshakes on bulk open, e.g. reload restore) — covered in the
   concurrency test cell. *v1 status:* the console has **no bulk-open
   path** — FAB opens are serialized by user action and the §2 reload
   restore reopens exactly ONE pane — so no stagger is implemented yet;
   the constraint binds when a bulk-open path lands (sibling
   auto-rehydration is the v2 candidate).
3. **Cap-discovery precondition for the blocked-open UX (§6).** The honest
   per-user cap the dock must surface is the **KA-side Lease manager's
   `WithMaxConcurrentSessions`** (upstream `cmd/kubernautagent/routes.go:648-652`,
   counting interactive investigation sessions per `(rr_id, username)`) —
   NOT a browser-session cap. AF's ratelimit `UserLimiter.AcquireSession`
   (`MaxConcurrentSessions: 3`) is **unwired in production code — tests
   only**: this drift is recorded here so the #174 journey references the
   real caps. Before the blocked-open message is implemented, verify how
   the cap state reaches the console (an existing tool result or read); if
   it is not yet observable client-side, the honest v1 refuses on the
   open-attempt error path rather than fabricating a count.



## Consequences

- **Upgrade behavior (accepted product decision):** the conversation-keyed
  format ships with no back-compat import; a legacy single-snapshot restore
  does not survive the upgrade — after reload the chat renders as a fresh
  conversation with no restored notice. Not a bug; stated plainly here.
- **Supersession (accepted, same unreleased product):** the single-investigation
  screen is replaced by `shell.investigation-dock` as the console's chat
  surface. No dual mode, no feature flag; the old page-level composition is
  deleted. Presentation-tier tests pinning the old page are rewritten against
  the dock; business-level tests carry over.
- The #339 two-context journey runs as **two panes of one frame**: pane A the
  chat-entry conversation (RR-A), pane B opened from the
  investigations workspace (RR-B). One qualification surface; two-tab coverage
  remains valid evidence where pane behavior is identical.
- New qualification cells introduced by the dock (recorded for #339):
  **pane isolation** (late events for a minimized pane must not mutate the
  active pane), **N-pane abandonment dispatch** (one pagehide, N keepalive
  POSTs), and **pane close vs Cancel/Stop distinctness** (closing a pane
  discards the conversation and fires abandonment for a live RR; it is not
  Stop, not Cancel — and since CodeRabbit review 6374708954 the discard is
  **lease-gated**: a fresh ownership claim from another tab keeps the drawer,
  and the pane closes locally with a peer-kept notice. Claims are tracked
  per drawer AND per browsing tab (CodeRabbit re-review), so one tab's
  writes never erase another tab's claim. Security sweeps
  (logout/principal) are never gated — the D8/D9 wipe outranks leases).
- `useChatOwner` is unchanged in behavior; the registry, active-pane bridge,
  dock strip and snippet projections are new, mostly pure and unit-testable
  logic (pyramid invariant: UT on the registry/projection state machine, IT
  on the dock wiring — open/minimize/restore/close over a presenter). Each
  pane's presenter is wrapped in a **pane-local error boundary** (CodeRabbit
  review 6374708954): a render failure degrades exactly that pane; sibling
  owners keep their controls and the dock-wide owner boundary stays as the
  provider-layer backstop.
- Minimize/restore remounts the presenter: scroll position and composer draft
  of the active pane reset on restore. Accepted for this slice (the draft-flush
  and scroll-anchor behaviors are presenter-local); revisited only if
  qualification flags it.
- Reload restores per §2's dock rule (v1, latest-saved): the eligible drawer
  with the greatest `savedAt` reopens as the active pane; minimizing all
  panes does not suppress restoration. Sibling drawers stay at rest until
  TTL, and their RRs keep running server-side — the same recovery posture as
  any interrupted conversation under ADR-013.

## Non-goals (unchanged unless amended above)

No rollback to the old console is planned (owner reassessment, 2026-12-17,
architecture review 6383678582 A-1): no backwards compatibility is required,
and v2 drawer residue left behind after an old-console sign-out is out of
scope. No reload-safe restoration (#167) changes beyond the §2 keying
decision; no recovery API, no replay/resume, no parameter editing; no
auth/RBAC changes (per-pane fencing reuses the page-wide lifecycle model);
no simultaneous presenter layouts (single active panel is the model, not a
limitation to fix).

## Amendment — Rev 1 (maintainer-approved, 2026-12-17): investigation panel + single chat popover

**Status:** maintainer-approved 2026-12-17 (rev 2 of the draft, revised after
the independent UX review — DeepSeek V4.1, high reasoning, 2026-12-17).
**Supersedes** the §1/§4 dock-shell composition (bottom overlay,
minimized-entry strip, FAB, overlay resize handle) for attached mode. The
owner-per-pane registry (§1's registry contract), conversation-keyed drawers
(§2), abandonment (§3), ARIA discipline (§4) and fencing contracts are
UNCHANGED — this amendment changes WHERE the single presenter mounts, not
HOW MANY exist.

### Decision (Rev 1)

The console's chat surface is the **investigation panel plus one floating
chat popover**, replacing the bottom-overlay dock composition:

1. **Attached mode — the investigation panel.** The conversation mounts as
   the CENTER column of the investigation screen: console navigation left,
   chat framed center, the operator-resizable (18–30%) case-summary rail
   right — the composition of `mockups/console/navigation-investigation.html`,
   carried forward by `investigation-panel-popover-rev1.html`. Sessions are
   opened from the Investigations list/workspace; each investigation has its
   route. The attached composition is review-ratified: do not alter its
   density, scroll, or resizer discipline while building the popover.
2. **Detached mode — ONE floating chat popover.** A session's chat pops out
   into a single floating, framed, draggable (pointer + arrow keys, WCAG
   2.1.1) window persisting over every console screen. Rev 1 allows exactly
   one popover. Collapse-to-titlebar is included in Rev 1 (promoted from
   non-goal by maintainer decision). Mobile: the popover degrades to a
   full-width bottom sheet (swipe-down or Escape closes; free drag is
   desktop-only) — superseding the pre-dock "no composer ≤699px" stance.
3. **Auto-pop-out on navigate-away.** Navigating away from an investigation
   whose session is live — streaming OR non-terminal with a pending decision
   — detaches it into the popover, announced through a polite live region
   (never by stealing focus). Terminal sessions stay at their routes.
   **Never-pop rule:** the session whose route is currently mounted is never
   popped out or evicted from the window.
4. **Dismissing the window is sticky.** "Return to case" (the ✕-semantics
   close) closes the window and suppresses auto-pop-out until the session's
   liveness CHANGES (a new terminal segment or a new approval/decision
   request) — after which it may reclaim the window once (a **per
   dismissal cycle** bound, maintainer-confirmed 2026-12-18 on #370: each
   "Return to case" resets the bound; one liveness change reclaims at most
   once before the next dismissal). Gmail never
   re-opens a chat the operator minimized; neither do we.
5. **Window close ≠ session close.** "Return to case" closes the WINDOW; the
   session returns to its investigation route, still live. "Open panel →"
   navigates to the investigation screen with the chat re-attached. Session
   close (discard + abandonment) happens only from the panel. The close
   control is WORD-LABELLED ("Return to case"), not a bare ✕ glyph — ✕ is
   reserved for the panel's real discard so one glyph means one thing.
6. **Decisions stay on the panel** (maintainer decision). The window never
   hosts decision controls. When a pending decision arrives while detached,
   the window shows a dominant "Needs decision" banner + phase pill and an
   `Open panel →` call-to-action. The decision split follows the workspace
   contract: **workflow decisions** (workflow options, ruled-out
   alternatives, Execute) are reviewed on the investigation panel, while
   **RAR approval cards** render in the independent review shell
   (`screen-contracts.md`; `chat-parity-inventory.md`) — never inside the
   conversation in either mount.
   The **#406 amendment (2026-12-24, approval surface split):** the RAR
   approval action surface on the panel is the **permission-gated side
   card** — rendered by the presenter OUTSIDE the transcript, fed solely
   by the authoritative `kubernaut_get_approval_request` read (a denied
   read renders nothing; RAR-08/NAV-04). The transcript itself carries
   ONLY the durable `approval_ref` reference marker (kubernaut#2903 GAP 2
   disposition); the review shell remains the full journey. Rule 6's
   "never inside the conversation" is now enforced by construction.
7. **Single presenter and single live-log region are PRESERVED — the log
   moves with the presenter, and the mounted route owns it.** Panel XOR
   popover: exactly one chat surface and one `role="log"` region exist at
   any moment; the panel's thread is hidden while detached. The window
   carries dialog semantics (`role="dialog"`, `aria-labelledby` its title)
   with its transcript body as the polite log region. **Route-vs-popover
   conflict:** opening another investigation's route while a session
   occupies the popover resolves in favor of the mounted route — the newly
   opened investigation's panel becomes the single chat surface, and the
   popover closes with window-close semantics (rule 5: the occupying
   session returns to its own route, still live; no session close). The
   displaced session remains reachable through its investigation route and
   the rule-10 live-count signal.
8. **Continuity contract, with named focus targets per transition:**
   - Draft: owner-held, survives every move; the composer is the SAME
     component (textarea) in both mounts — continuity is structural.
   - Focus: manual pop-out → focus the window composer; attach/Open panel →
     focus the panel composer; auto-pop-out → announce, never steal focus;
     window close → focus returns to the panel composer when an
     investigation route is mounted; on any other console screen, focus
     moves to the control that triggered the closure when identifiable,
     else to the current page's primary landmark.
   - Scroll: on re-attach the transcript lands at the BOTTOM
     (deterministic), not the top; full scroll restoration remains a Rev 2
     candidate.
9. **Titlebar liveness, RR-first.** Order: [phase pill] [RR id] [streaming
   dot] [title — truncates first and last] [N more live]. The RR id never
   truncates before the title does. The window body labels late content
   live vs last-observed (D10) — mandatory in the popover, the surface most
   likely to present peripheral content.
10. **Live-session visibility signal (Rev 1 minimum):** the Investigations
    nav item carries a live count ("Investigations · 2 live") projected from
    the registry, and the window titlebar shows "N more live" when other
    live sessions exist. A projection, not a second window — single-
    presenter is untouched. The bell/switcher remains Rev 2.
11. **Terminal while detached:** the window STAYS — the pill flips to
    Complete, the composer remains for follow-up; nothing is discarded by a
    terminal transition. **#397 amendment (2026-12-20):** the terminal
    composer's follow-up semantics are now concrete — it drives
    `kubernaut_followup_query` over the pane's follow-up `McpClient`
    (initialize `params._meta` carries the session class and the pane's live
    rr_id, AC-4), **never** `kubernaut_investigate`/`kubernaut_message`
    (no A2A send from a terminal pane; no KA session, no live cluster
    reads). Follow-up mode arms only on live-observed terminal state
    (a `not_found` verdict or the pre-connect visibility-race latch never
    arms it); typed rejections (`followup_unavailable`, `not_terminal`,
    `missing_rr_id`, `sar_denied`, the `-32600` reuse rejection carrying the
    existing session id) render verbatim and disable the composer only for
    the session-class rejections. The same composer component is kept
    (rule 8 continuity). ADR-008's same-pane deferred-context prepend is
    superseded — see its dated note.
12. **Stacking order:** page chrome < popover (z 70) < in-pane modals
    (z 100); toasts render at the top of the viewport so they never fight
    the window. Window position is re-clamped on viewport resize.
13. **Auth fence:** sign-out closes the window together with its session —
    no orphan input, no orphan window. "Open panel" pushes history state
    deliberately; browser Back past the panel re-arms auto-pop-out per
    rules 3–4 (documented, not fought).
14. **Theming and motion:** the window inherits the app's `[data-theme]`
    token scope (it renders inside the themed root); reduced-motion
    preferences are honored for the pop-out transition.

### What is dropped from v1 (archived, not deleted)

The dock-shell composition — bottom overlay, minimized-entry strip, FAB,
overlay resize handle. The studies remain in the repo as the design record.

### Non-goals (Rev 1)

- Multiple simultaneous detached windows (Gmail full parity) — **Rev 2**;
  the revision that amends the single-presenter clause (toward #358 item 4's
  original per-pane multi-log wording with distinct labels).
- Decision controls inside the detached window (rule 6) — Rev 2 candidate.
- Bell/switcher for backgrounded sessions beyond the rule-10 count.
- Popover window position persistence, window resizing.

### Impact on the #358 split

- Unchanged: store (#368), registry (#369), presenter (#371) — the
  session/owner/persistence layers power both shells.
- Re-scoped: dock shell (#370) → panel framing + popover host (always-
  mounted owners and presenter-remount seams carry over; the rule-10 count
  and rule-3/4 pop-out triggers consume the registry's projections);
  cutover (#373) → chat moves into the investigation screen + popover,
  /chat retirement unchanged in spirit.
- The mockups PR (#374) carries the revised study once approved.
