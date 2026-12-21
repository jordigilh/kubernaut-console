# Implementation Plan: #389 — chat-surface follow-up (routeSelection fix + panel-as-chat-navigation + runbook requalification)

> Plan **v1** (2026-12-19), drafted against merged main `a386985` on branch
> `feat/389-chat-surface-followup`. This file is the plan of record, versioned
> in git with the code it governs; the ratification record is issue #389.
> Scope: the spike-independent strands of #389 only. OUT OF SCOPE (behind
> backend spike kubernaut#2884): the AF terminal-follow-up session type,
> backend-authoritative status (strand 2), and the ADR-014 status-authority
> amendment. Do not start them.

## 0. Bounding (owner directives, standing)

- Standing contract facts from the cutover are NOT re-litigated: the breaking
  `retargetKeys` contract from #379 (conversation id REQUIRED on key change);
  the #380 owner-accepted unfenced-deletion residual; merge discipline
  (dead-but-tested layering, no dual mode, no feature flag); the panel seat +
  single popover architecture per ADR-014 Rev 1 (14 rules); the
  routeSelection / pendingRouteAttach / committed-open machinery in
  `InvestigationChatHost.tsx` with cells IT-CONSOLE-POPOVER-046..057; the e2e
  `openInvestigationPane` helper convention. PR #390 (tsbuildinfo untracking)
  is open separately — not duplicated here.
- coderabbit-review-loop discipline: findings are spec, verify against current
  code, empirical probes, receipts quoting pushed hashes, never resolve
  threads without owner authorization, never force-push, never merge — the
  owner merges.
- **Design-tension resolution (parent instruction, 2026-12-19):** ADR-014 Rev
  1 rule 11 (terminal sessions keep the composer) stands for LIVE /
  just-completed sessions. Read-only presentation is scoped to HISTORICAL
  remediations opened from the panel — a terminal case with NO open session
  at the route. If that reading proves unworkable in code, STOP and escalate
  rather than guessing.
- Gates: ui-core coverage ≥90% changed lines and ≥90% branches, UT-/IT-CONSOLE-
  prefixes, control objectives pinned in test comments (FedRAMP AU-2/AU-3,
  AC-12, SOC2 CC6.1, OWASP ASVS V4/V5.1, WCAG where a11y cells land), no
  synthetic coverage tests, eslint clean, zero new-error `tsc -b` files vs
  the main baseline. Pyramid invariant: tests verify business-level behavior.

## 1. Delivery units (one PR per coherent unit)

1. **PR A — the routeSelection fix (strand 3, CodeRabbit PR#376
   r4987842526):** an explicit "Open panel →" selection survives a LATER
   workspace open for the same route; when the newer session resolves the
   same rrId, the panel switches back to the older session. Fix: the
   committed-open effect clears that route's earlier `routeSelection` entry
   when the later workspace open commits. Regression cell
   IT-CONSOLE-POPOVER-058 (must fail on pre-fix code).
2. **PR B — strand-1 vertical:** rr_id lookup of saved conversations, per-case
   "chat" actions on the investigations list (navigate to the case workspace +
   open the session there), and read-only terminal chat history views.
3. **PR C — deployed-runbook requalification:** `docs/tests/310/DEPLOYED_RUNBOOK.md`
   §6 still walks the retired `/chat` journey; requalify its journeys against
   the panel/popover UI (reload, case isolation, no unintended
   sends/cancels). Docs-only.

## 2. Verified preflight (against main `a386985`)

- **routeSelection machinery** (`InvestigationChatHost.tsx`):
  `routeSelection: Record<rrId, paneId>` set by `openPanel` (:1021, guarded
  `:237-244` — live descriptor + `handles[explicit].rrId === route`), cleared
  by the same effect as `pendingRouteAttach` on session close / rrId drift
  (:467-478). The committed-open effect (:880-949) attaches workspace opens
  via `pendingRouteAttach[routeId] = record.paneId` (:935) but never touches
  `routeSelection` — the bug: after the newer session resolves the same
  rrId, the attach entry drops (rrId resolved) and the EXPLICIT selection
  re-presents the older session. Cell IT-CONSOLE-POPOVER-056 (:1806) pins the
  round-11 behavior the fix must preserve (explicit selection beats
  newest-match when NO later workspace open intervened).
- **Store** (`chat-history-store.ts`): drawers are conversation-keyed
  (`sha256([source, principal, session, conversationId])` under the
  session's `drawerPrefix`); `discoverMostRecentDrawer` (:1200) restores only
  the greatest-`savedAt` drawer; restored rrIds live in message projections
  (`m.rrId`, `m.rca?.rrId`). Fence machinery is per-drawer-key
  (`isChatHistoryFenced`), plus a session-sentinel gate that precedes
  enumeration (:1205), provisional-fence skip (:1214), shape validation
  shared with load() (`isLoadableStoredSnapshotShape`), TTL/skew windows.
  `createChatHistoryStore({ keys })` without `conversationId` loads fine
  (the bound id only gates saves).
- **Workspace seam** (`investigations-page.tsx`): `WorkspaceConversationArea`
  (:628) gates the panel seat on `verified && bindingQualifiesRoute(binding,
  caseId)`; the qualified binding's scope carries `source/principal/session`
  (chat-surface.tsx:147-161) — exactly `ChatHistoryScope`, so the workspace
  can derive the CURRENT session's drawer segment without new plumbing. The
  standalone host supplies it (`qualifiedWorkspaceConversationHost`,
  `packages/standalone/src/console/workspace-conversation.ts`). The workspace
  read carries `workspace.phase` (server-recorded, server vocabulary — see
  §3.4a; possibly absent); `isTerminalPhase`
  (`packages/ui-core/src/lib/chat-surface-state.ts:48`) covers the
  chat-session vocabulary (`complete`/`completed`/`failed`/`timed_out`/
  `cancelled`/`canceled`) and is NOT the server vocabulary's test — §3.4a
  adds the server-side predicate.
- **List seam:** rows already gate navigation through `validCaseReference`
  (`CaseOpenButton` :579); a per-case chat action follows the same gate.
- **Route bridge** (`chat-surface-route-bridge.tsx`): the only upward seam
  ConsoleApp→KubernautChat; extendable with a pending-open intent without a
  second context.
- **openSession capture discipline:** `openSession` captures
  `rawAtOpen = rawMountedRouteRef.current` at ENTRY (:688) — a click handler
  that navigates and opens in the same tick captures the OLD route (list ⇒
  `null` ⇒ list-open/window semantics). The per-case chat action therefore
  must NOT open in the same tick as the navigation; it records a pending
  intent, and the workspace consumes it after the route commits.
- **Runbook** (`docs/tests/310/DEPLOYED_RUNBOOK.md` §6): the committed
  focused-check template drives the retired `/chat` surface (`spaGoto
  "/chat"`, the fallback chat slot, `.kn-inv-workspace-conversation
  [data-conversation-live]`, "New conversation"/"Clear history",
  bound-to-another-case line). None of those selectors/flows exist after
  a386985: `/chat` hard-404s, the workspace renders the panel seat +
  "Open investigation in panel", and case isolation moved into the host's
  pendingRouteAttach cross-case guard.

## 3. Design decisions

> Round-1 adversarial review (2026-12-19): findings 1-12 addressed inline
> below. Round-2 review: 1 BLOCKER + 2 MAJOR + 5 MINOR/NIT addressed
> (existing-session consumption guard, workspace-read-authoritative gating,
> phase trim, distinct history-composer label, race pin, three-way honest
> lookup notes, seat-replacement statement). Round-3 review: 1 BLOCKER + 2
> MAJOR + 3 MINOR/NIT addressed (the stale contradictory §3.3 paragraph
> actually deleted this time, StrictMode ref-claim guard on the
> `openSession` effect body, verified-but-unqualified ⇒ drop, dependency
> contracts for both effects, bridge-cell control objectives, routeSelection
> adaptation sites + same-millisecond tie rule). Round-4 review: 1 MAJOR + 2
> MINOR addressed (unresolved-window consumption guard, three adaptation
> sites, §8 score vintage). Round-5 review: 2 MAJOR + 1 NIT addressed
> (list-open unresolved deferral via the popover window signal, the
> `unresolvedSeatAttachRoute` disjunct on the live-at-route gate, §5
> consumption-condition reword). Round-6 review: 1 BLOCKER + 1 MAJOR + 1
> NIT addressed (the presentation-based deferral was provably vacuous —
> replaced by the resolution-based DROP/DEFER/PROCEED table with a 15s
> patience bound; the discriminated `{drawer|no-match|unavailable}` result
> contract for both new store functions; route-bridge cell wording).
> Round-7 review: 1 BLOCKER + 3 MINOR + 1 NIT addressed (the patience
> bound's timer mechanism — setTimeout at armedAt+15s with cleanup + claim,
> since no dep flips in the case-less shape; unresolved-set IDENTITY as the
> dep; the slow-resolving same-case patience residual named; the settle
> effect's route-match guard + armedAt stamping). Round-8 review: 1 MAJOR +
> 1 MINOR addressed (the settle effect relocated to the workspace branch
> level so denied/unavailable/missing outcomes actually drop the intent —
> `WorkspaceConversationArea` mounts only in the verified branch; the
> patience-timer callback reads the ref mirrors, never a stale closure).
> Round-9 review: 1 MAJOR + 1 MINOR addressed (the settle effect lives in
> `InvestigationsPage` itself — no workspace-branch component observes
> status-level forbidden/unavailable/missing reads; the attach-entry DROP
> re-verifies the session is still unresolved, and the consumption effect
> is declared after the `:450-479` cleanup). Round-10 review: 2 MAJOR + 1
> MINOR addressed (the settle table is extensional — ARM requires
> `outcome === "verified"` AND non-terminal AND qualified, everything else
> drops, closing the unverified-outcome auto-open; the attach-entry DROP
> re-verify gains the liveness conjunct against the dead-pane vacuous
> optional chain, and the declaration-order rationale is corrected; §8
> vintage refreshed). Round-11 review: 2 MINOR + 1 NIT addressed (the
> HOLD row for route-mismatch + one-shot timer semantics; the settle table
> re-evaluates UNCONSUMED intents — the `armed → dropped` edge; the §9
> reference points at the execution-record section appended below).
> Round-12 review: 1 MINOR addressed (the one-shot timer's HOLD landing
> leaves the intent armed — the one-shot bound constrains DEFER only).
> Round-13 review: 2 MINOR + 1 NIT addressed (§9 loop count, §8 score
> vintage, the "lingering" typo) — bookkeeping only, no design change.
> Round-14 review: 1 MINOR + 1 NIT addressed (the DEFER row gains the
> route-match conjunct so the listed order can never schedule a timer the
> HOLD row forbids; the reader's success tag `restored` is named as the
> one deliberate difference from discoverDrawerByRrId's `drawer`).
> Round-15 review: 1 MINOR + 1 NIT addressed (§9 loop count, §8 vintage —
> bookkeeping only, no design change).

### 3.1 PR A — routeSelection clearing at committed workspace open

In the committed-open effect, when a workspace open attaches at `routeId`
(`record.rawAtOpen !== null && rawMountedRouteRef.current === record.rawAtOpen`),
also delete `routeSelection[routeId]` when present — with a TIMESTAMP guard
(round-1 finding 8): `routeSelection` entries become `{paneId, recordedAt}`,
stamped by `openPanel`; the committed-open clear applies only when the
selection's stamp is OLDER than the open record's `recordedAt` — strictly
older; a same-millisecond TIE KEEPS the selection (the operator-latest-intent
reading; pinned in the interleaving cell). An
`openPanel` clicked while an earlier workspace open is still uncommitted is
the operator's LATEST intent and must not be clobbered by the older open's
late commit. Rationale: the later workspace open is the operator's latest
intent for that route — the same last-wins discipline `openPanel` already
applies in the opposite direction (openPanel supersedes the route's pending
attach; a committed workspace open supersedes the route's earlier explicit
selection). Both keys are the route's rrId at a workspace route, so the
clearing is a symmetric twin of openPanel's pendingRouteAttach clear
(:1022-1029). Resolution order after the fix: pendingRouteAttach (while
unresolved) → by-rrId NEWEST — the explicit entry is gone precisely because
a newer session now exists for that route.

Not cleared when the open's route changed before commit (attaches nothing;
the explicit selection stands). Not cleared for list opens (rawAtOpen null;
§3.3 residual). Cell IT-CONSOLE-POPOVER-056 keeps passing (its scenario has
no later workspace open for the route). The `{paneId, recordedAt}` shape
change adapts exactly THREE sites beyond the setter: the `routeSelection`
type/state, the `:237-244` resolution guard (destructure `paneId`; the
value feeds `handles[explicit]`, the descriptor match, and the return), and
the shared cleanup effect's guard (`:467-478` — destructure `paneId`;
`recordedAt` plays no role there); no test asserts the shape
(round-3/4 findings).


### 3.2 PR B — rr_id lookup of saved conversations (enumeration, not re-keying)

New `discoverDrawerByRrId(storage, scopeKeys, rrId, now)` in
`chat-history-store.ts`: enumerate the session's drawers (the
`discoverMostRecentDrawer` discipline verbatim — session-sentinel gate first,
provisional-fence skip, per-key tombstone fail-closed, shared shape
validation, TTL/skew windows), and rank the greatest-`savedAt` drawer whose
messages reference the requested rrId (`m.rrId` or `m.rca?.rrId`). Returns
a DISCRIMINATED result (round-6 finding 2 — a bare `| null` cannot express
the view's three-way honesty): `{ outcome: "drawer", drawer: DiscoveredDrawer }`
| `{ outcome: "no-match" }` | `{ outcome: "unavailable" }` — enumeration/
read DENIAL maps to `"unavailable"` (fail closed, distinct from absence);
shape/fence/TTL rejections SKIP a candidate (→ `"no-match"` when no
candidate survives).

Decision: LOOKUP BY ENUMERATION, no storage-format change. The drawers are
already rr_id-bearing through their message projections; an rr_id index key
would add a second write surface to every save (rotation windows, fences,
sweeps, peer leases all double) for no behavioral gain at the drawer counts
involved (bounded by the per-user session cap and 24h TTL). This satisfies
the issue's "re-keying OR indexing" and keeps every existing fence/sweep
invariant byte-identical. The global most-recent startup restore
(rule: one drawer seeds an owner) is UNCHANGED.

The workspace history view reads the discovered drawer through the
NON-DESTRUCTIVE reader of §3.4(c) (never `load()`), constructing the
`ChatHistoryKeys` shape `{ ...scopeKeys, snapshot: discovered.key }` from
the qualified binding's scope. Honest bound: history restores only from the
CURRENT verified session's drawers (sign-out sweeps them; cross-session/
backend-sourced history is strand 2).

### 3.3 PR B — per-case "chat" action on the investigations list

Each row gains a "Chat" action (same `validCaseReference` gate as
`CaseOpenButton`). The click navigates to `workspaceRoute(caseId)` and —
only when the row's phase is non-terminal AND the binding qualifies at the
list (`bindingQualifiesRoute`, fail closed: unqualified navigates without a
request) — records a pending-open intent on the route bridge. The list-time
gates are a UX filter only; the AUTHORITATIVE gates run at the workspace
(round-2 finding 3 — the list snapshot can be stale). The intent is a
SINGLE-slot state machine on the bridge: `requested` → (`armed` | `dropped`)
→ consumed; a later request replaces it; sign-out drops it (the bridge hook
subscribes `signout-started` — the intent must NOT survive the fence; the
bridge state lives in KubernautChat ABOVE the keyed provider, so the
provider remount alone cannot clear it).

**Authoritative gating at the workspace (round-2 finding 3; round-3
finding 3; round-7 finding 4; round-8 finding 1; round-9 finding 1;
round-10 finding 1):** the settle effect lives in `InvestigationsPage`
ITSELF, guarded by `route.params.rrId === intent.rrId` — NO component in
the workspace branch is rendered for every read outcome (`WorkspaceView`
mounts only for status `ready|partial|stale` at investigations-page.tsx:460-467;
`WorkspaceConversationArea` only inside the verified *outcome* branch).
The effect must observe STATUS-level `forbidden`/`unavailable`/`missing`
reads (investigations-read.ts:623-644 — the reads that never mount
`WorkspaceView`), not just outcome-level withheld values. With deps
`[read-state, intent]`, it evaluates ONLY when the mounted route equals
`intent.rrId` and settles the intent once the workspace read settles.
The table is EXTENSIONAL (round-10 finding 1 — an arm against an
unverified relationship is the auto-open equivalent of the fabrication
`WorkspaceConversationArea` refuses at investigations-page.tsx:643):
**ARM requires `read.outcome === "verified"` AND non-terminal phase
(`isTerminalRemediationPhase`, 3.4a) AND `bindingQualifiesRoute`
(re-checked FRESH — `resolveBinding` is outcome-independent, so the
outcome gate is the settle's own responsibility); EVERY other settled
read — any status-level `forbidden`/`unavailable`/`missing`, any
outcome-level `unverified`/`missing`, terminal, or unqualified binding —
DROPS** (fail closed; the honest withheld note is already visible; a
lingering intent must never arm on a late-arriving verified read and
auto-open an investigation the operator no longer wants). **The settle
table re-evaluates on EVERY read settlement while the intent is
UNCONSUMED — requested OR armed (round-11 finding 2: a revalidate
re-settle can flip a verified non-terminal read to terminal/unverified
between arming and consumption; the state machine gains the
`armed → dropped` edge, since the consumption table carries no
phase/outcome gate of its own).** Arming stamps
`armedAt`. A route change away before settling KEEPS the intent requested
(the stay-at-route class, matching pendingRouteAttach's
survive-route-away semantics) — it settles on the next arrival at the
case's workspace (every arrival resets the read to null, flipping the
read-state dep). Arming has no route-timing hazard — it does not call
`openSession`. (The phase-unknown rule below applies WITHIN a verified,
non-terminal, qualified read.)

**Consumption is PROVIDER-side (round-1 finding 2):** a consumer-side
effect calling `openSession` would run BEFORE the provider's
`rawMountedRouteRef` sync effect (`InvestigationChatHost.tsx:265`) in the
same commit — descendant effects precede ancestor effects — capturing the
OLD route (the list ⇒ `null` ⇒ list-open/window semantics). Instead the
bridge's intent state is passed into `InvestigationChatHostProvider` as a
prop, and a provider-side effect (declared after the :265 ref-sync effect,
so the effect's ref is fresh; the attach-entry re-verify above — not
declaration order — is the stale-entry mechanism) consumes an ARMED intent
when
`rawMountedRouteRef.current === rrId` AND **no descriptor's handle has
resolved `rrId === intent.rrId`** (round-2 BLOCKER finding 1: a case whose
investigation already runs must NOT double-open — the by-rrId resolution
presents the existing session at the seat; the supersede-close only
closes provably-empty predecessors). Then
`openSession(`Investigate case ${rrId}`)`; the committed-open machinery
attaches at the panel seat. Consumption is guarded by BOTH an idempotent
slot transition AND a ref claim keyed on the intent's token
(`consumedRef.current === intent.token`, round-3 finding 2 — idempotent
transitions alone do not dedupe the effect body: StrictMode double-invokes
the setup before the state update flushes, firing `openSession` twice, and
the existing-session guard cannot catch it — no descriptor is admitted
yet). Cell asserts exactly one `openSession` under StrictMode
double-invocation. **Dependency contracts (round-3 finding 4):** the
consumption effect's deps are `[intent, mountedRouteSessionId,
unresolvedPaneIds]` (arming is a prop change after the route commit;
deferral re-runs on the unresolved-set identity flipping, plus the
patience timer's callback — the provider is keyed by
`principal\0authSession`, NOT by route, so navigation does not remount
it); the workspace settle effect's deps are `[read-state, intent]` with
the route-match guard above.
**Unresolved-window guard (round-4/5/6 findings):** the existing-session
guard must cover ALL unresolved windows — a session opened moments earlier
for the same case may still have `handles[paneId].rrId === undefined`, and
the attach entry only exists for WORKSPACE opens (`pendingRouteAttach` is
written only by the attach branch, `record.rawAtOpen !== null`; a
route-conflict at `InvestigationChatHost.tsx:418-419` closes the popover
over a workspace route, so a PRESENTATION-based deferral signal is
provably vacuous at consumption time — round-6 BLOCKER). Consumption is
therefore RESOLUTION-based with a DROP/DEFER/PROCEED table:

- **DROP** (present the existing session, consume the intent): a handle has
  resolved `rrId === intent.rrId`, OR the route has an attach entry
  (`pendingRouteAttach[rrId]` defined) whose pane is LIVE and STILL
  UNRESOLVED
  (`surfaceStateRef.current.descriptors.some((d) => d.paneId === paneId)
  && handlesRef.current[paneId]?.rrId === undefined` — round-9 finding 2 +
  round-10 finding 2: the optional chain alone is VACUOUSLY TRUE for a
  CLOSED pane (closeSession deletes the handle at
  `InvestigationChatHost.tsx:840-845`), the exact dead-pane trap the
  host's own supersede guard needed a liveness conjunct for at
  `:922-925`; the re-verify is the mechanism — declaration order alone
  cannot drop a stale entry from the ref mirror in the same commit).
- **DEFER** (leave the intent armed, consume nothing): the route matches
  (`rawMountedRouteRef.current === intent.rrId`) AND ANY live
  descriptor's handle still has `handles[paneId]?.rrId === undefined`
  (never-reported handles included) — a bounded window ending at the first
  rrId report, covering attach-lag, dismissed, backgrounded, and
  cross-route shapes uniformly. The deferral is TIME-BOUNDED: the DEFER
  branch schedules a `setTimeout` at `armedAt + 15s` whose callback
  re-evaluates this table (guarded by the same ref claim + idempotent slot
  transition; the effect's cleanup clears the timer — round-7 finding 1: a
  genuinely case-less Q&A session never reports an rrId, so no dep ever
  flips and a deps-only effect would never re-run; the timer IS the
  re-run mechanism, StrictMode-safe through cleanup + claim). **The
  callback reads CURRENT state through the host's existing ref-mirror
  pattern (`pendingRouteAttachRef`, `handlesRef`, `surfaceStateRef`) —
  never the effect closure's render snapshot** (round-8 finding 2: a
  resolved handle's rrId VALUE can drift onto `intent.rrId` between
  scheduling and fire without a dep flip; a stale closure would PROCEED
  where a fresh evaluation DROPs). `armedAt`
  is stamped at the requested→armed transition (round-7 finding 5 —
  navigation + read latency must not silently eat the window). On the
  timeout the resolved-rrId DROP rule has already had its chance.
- **HOLD** (leave the intent armed, consume nothing, schedule NO timer):
  `rawMountedRouteRef.current !== intent.rrId` — the route left before
  consumption; the `mountedRouteSessionId` dep flip re-evaluates the table
  on the next arrival (round-11 finding 1: without this row, a literal
  DEFER reading schedules a timer at an already-past deadline and
  busy-loops at macrotask rate). The patience-timer callback is ONE-SHOT:
  it evaluates the table once and may only DROP or PROCEED — it never
  re-enters DEFER and never reschedules; if its evaluation lands on HOLD
  (ref/state skew after a route change), it leaves the intent armed and
  exits without consuming (the one-shot bound constrains DEFER only; the
  `mountedRouteSessionId` dep flip remains the re-evaluation mechanism).
- **PROCEED** (`openSession(`Investigate case ${rrId}`)`): route matches,
  no DROP condition, no unresolved handle (or the patience timer fired).

Deferral re-runs the effect through its dependency array — the consumption
effect's deps are `[intent, mountedRouteSessionId, unresolvedPaneIds]`
where `unresolvedPaneIds` is the IDENTITY of the unresolved pane-id set
(`unresolvedPaneIds.join("\0")` — round-7 finding 2: a COUNT can stay
invariant through a same-commit resolve+open collision, delaying a DROP;
identity re-runs on any membership change). **Accepted residual
(round-7 finding 3):** a patience-bound PROCEED on a session whose rrId
report lands after the bound creates a background duplicate the
supersede-close cannot fold (not provably empty); by-rrId newest-match
still presents correctly and the older session stays rule-10-counted with
the standard recovery paths — the same residual class §3.3 already accepts
for list opens. Cells: Chat on a case whose session is
open-but-rrId-unresolved — via workspace attach OR a list/window open —
presents the EXISTING session, never a double-open; the case-less-session
patience bound proceeds after 15s; Chat → denied/unavailable/missing
workspace read OR a ready read with `outcome: "unverified"`/`"missing"` ⇒
intent dropped, and a later verified arrival does NOT auto-open; an ARMED
intent dropped by a terminal/unverified re-settle before consumption never
opens; a
deferred intent whose attached session closes mid-defer re-evaluates the
table, never silently consumed.

**Phase-unknown rule (round-1 finding 7):** an absent/not-recorded phase is
NOT terminal (mirrors `isTerminalPhase(undefined) === false`) — the
workspace read settling non-terminal arms the open; the backend answers
honestly. Pinned.

**Accepted residual:** a LIST-opened session that later resolves the same
rrId does not clear a prior explicit selection for that route (no
committed-open attach at the route; the PR#376 receipt covers workspace
opens only). Consistent with cell 056's carve-out; documented, not fixed.

The workspace's existing "Open investigation in panel" button stays for
direct (non-intent) arrivals.

### 3.4 PR B — read-only terminal chat history view

**(`a`) Server-phase vocabulary (round-1 BLOCKER; round-2 finding 4):**
`isTerminalPhase` (chat-surface-state.ts:48) matches the lowercase
chat-session vocabulary (`complete`/`completed`/`failed`/`timed_out`/
`cancelled`/`canceled`); the investigations read passes the SERVER enum
through raw (list/case rows via `investigations-read.ts:58` PHASES:
`Pending, Processing, Analyzing, AwaitingApproval, Executing, Verifying,
Blocked, Cancelling, Completed, Failed, TimedOut, Skipped, Cancelled` —
`"TimedOut"` lowercased is `timedout`, not `timed_out`), and the WORKSPACE
path (`:660`, `asOptionalString`) is unvalidated free text (no trim, no
enum gate). A new `isTerminalRemediationPhase(phase)` helper
(investigations-read.ts, next to the vocabulary it interprets) TRIMS its
input and maps the server vocabulary explicitly: `Completed`, `Failed`,
`TimedOut`, `Skipped`, `Cancelled` ⇒ terminal; everything else including
absent ⇒ non-terminal (`Cancelling` stays non-terminal). Cells pin
`TimedOut`, `Skipped`, `Cancelled`, absent, and a padded `" Completed "`.

**(b) Live-at-route signal (round-1 finding 6; round-5 finding 2):** the
gate is `seatPresented?.rrId === caseId` **OR
`host.unresolvedSeatAttachRoute === caseId`**, where `seatPresented` is the
session found by `host.presentedPaneId` in `host.sessions` (snippets carry
`rrId`), and `unresolvedSeatAttachRoute` is a NEW derived field on the host
value: the mounted route id when the presented seat session IS the route's
unresolved attach (`presentedPaneId === pendingRouteAttach[route]` with
`handles[paneId].rrId === undefined`), else null — a session attached at
the route presents at the seat precisely while its rrId is unresolved, so
without the second disjunct the terminal branch would replace a LIVE
session's seat with the history view during the lag window (rule 11
violation), and a mid-lookup attach would not flip the gate. When either
disjunct holds — a LIVE/just-completed session for this case presents —
the existing panel-seat branch (rule 11, composer enabled) wins. When
neither holds, the seat presents nothing for this case and the terminal
branch renders the history view. (Execution amendment, PR B post-impl
review: the earlier "a popover presenting ANOTHER case's session may float
over it" carve-out is STRUCTURALLY UNREACHABLE at a workspace route —
route-conflict closes the window the moment a workspace route mounts with
no registered session, so the single-log guarantee at the terminal
workspace is unconditional; pinned by the popover-over-terminal cell's
zero-log, zero-dialog assertions.) Cell pins the
popover-over-terminal-workspace shape AND the
terminal-read-settles-while-same-case-session-attached-but-unresolved
shape (panel seat + enabled composer, never the history view).

**(c) Non-destructive read (round-1 finding 4):** the history view does NOT
call `load()` — it deletes the stored snapshot on reject paths
(chat-history-store.ts:1703/1710/1721/1738/1752). A new non-destructive
export shares the validation/projection core with `load()`
(`isLoadableStoredSnapshotShape` + `projectRestoredMessage` + fence checks
+ provisional-fence defer + TTL/skew window, refactored so `load()` keeps
its delete-on-reject semantics and the reader returns its result WITHOUT
touching storage). The reader carries the same THREE-WAY discriminated
contract as `discoverDrawerByRrId` (round-6 finding 2; round-14 finding 2:
the reader's success tag is `restored`): `{ outcome: "restored",
restored } | { outcome: "no-match" } | { outcome: "unavailable" }` —
denied reads map to `"unavailable"`, reject paths map to `"no-match"`
without deletion. A read-only view must never erase a drawer a live
sibling still needs.

**(d) Presentation honesty (round-1 finding 3):** drawers are
conversation-keyed; the ranked drawer is "the most recent saved conversation
that referenced this case" — its FULL transcript renders, labeled exactly so
(mixed-lineage included). Filtering to per-message rrIds would orphan the
operator's prompts (they carry no rrId) and fake a coherence the saved
conversation does not have. The view is scope-partitioned operator-private
browser data (same principal+session), so cross-case leakage beyond the
operator's own recorded conversation does not arise; the label is pinned by
a mixed-lineage cell.

**(e) Composition:** in `WorkspaceConversationArea`, when `canOpenPanel` AND
`isTerminalRemediationPhase(workspace.phase)` AND NOT live-at-route (b):
the history view REPLACES the panel-seat branch entirely — no
`ChatSurfacePanelSeat`, no "Open investigation in panel" button (opening a
new investigation against a dead case is not an offered action; follow-ups
are AF-managed behind kubernaut#2884). It renders `TerminalChatHistoryView`
— an async lookup (3.2) through the qualified binding's scope presenting
the saved transcript as a static document region (`role="region"`,
`aria-label` — NOT a second `role="log"`; rule 7's single-log contract
stays with the live presenter), a DISABLED composer with a DISTINCT label
(`aria-label="Conversation history — read-only"`; round-2 finding 5 — the
live composer owns "Type your message", and the popover-over-terminal
shape must not put two identically-labeled textareas on one page; the
focus machinery already skips disabled composers, InvestigationChatHost.tsx:312),
and an honest "remediation closed — history is read-only" notice. Lookup
outcomes are THREE-WAY honest (round-2 finding 7): a matching drawer ⇒
transcript; no match ⇒ "no recorded history in this browser session"; a
denied/unavailable storage read ⇒ the degraded-storage notice (never the
no-history note). **The live seat wins races (round-2 finding 6):** the
gate re-evaluates per render; the async lookup applies its result only
when the gate still holds at resolution time (a session attaching at the
route mid-lookup flips the branch back to the panel seat and the history
view never paints) — pinned by a cell. Never a session: no owner mounts,
no MCP session, no sends. The non-destructive reader (c) is a standalone
export with NO `degrade()` side effects on any live store.

### 3.5 PR C — runbook requalification

Rewrite `docs/tests/310/DEPLOYED_RUNBOOK.md` §6's committed focused-check
template to the Rev 1 surface: journeys become (1) list → per-case Chat /
New investigation → panel composer at the workspace (mock-LLM latency wait on
the seat's presenter), (2) SPA workspace→workspace case isolation (popover
carry, no cross-case presenter), (3) G5 no-replay — zero `/a2a/invoke` across
SPA navigations, (4) reload pre-check — restore re-presents per rule 3,
(5) one `pagehide` → one keepalive POST per armed RR (no unintended
cancels), (6) terminal case → read-only history view (PR B dependent;
marked as such). Selectors: `.kn-chat-panel-seat`, `.kn-inv-open-panel`,
`.kn-inv-new-investigation`, popover `.kn-chat-popover` family.

**Environment honesty (round-1 finding 5):** the kept environment's console
is pinned at `CONSOLE_SHA=ccde7eac…` (pre-cutover, `/chat` +
`data-conversation-live`), §7 forbids using it as a test bed for later
work, and §0 keeps it a snapshot. The rewritten §6 therefore states
explicitly: it targets a console image built at `CONSOLE_SHA ≥ a386985`
(the runbook's own §4 head-build step, re-run at the new SHA on the NEXT
deployment); it is NOT executable against the kept snapshot; the
pre-cutover §6 remains the executable record of the kept environment
(preserved in git history, referenced by a note). No environment is stood
up by this PR.

## 4. Boundary

- `retargetKeys`, sweeps, fences, peer leases, save path: UNTOUCHED (3.2 adds
  a read-only discovery function; no write surface changes).
- Startup restore (`discoverMostRecentDrawer`): UNCHANGED.
- `openSession`/committed-open/pendingRouteAttach semantics: UNCHANGED in
  PR B (PR A only adds the routeSelection clear).
- e2e suites: not in scope for PRs A/B beyond keeping existing cells green
  (the runbook PR is docs-only; e2e helper conventions are untouched).
- Standalone wiring: `qualifiedWorkspaceConversationHost` already supplies
  the binding; no standalone change beyond what the new view's imports need.

## 5. Test plan (business-level cells; control objectives pinned)

Cell IDs follow each file's existing convention; the plan's IDs are
descriptive placeholders.

- **`chat-history-store.test.ts`**: discoverDrawerByRrId ranks newest per
  exact rrId; no-match and DENIED-unavailable are DISTINCT outcomes (the
  discriminated contract); fenced / session-fenced / provisional-fenced
  fail closed; malformed/oversized skipped; TTL window enforced;
  mixed-lineage drawer matched through `rca.rrId`; enumeration denial ⇒
  "unavailable". The non-destructive reader: identical validation/projection
  outcomes to `load()` on valid drawers; reject paths leave the stored
  bytes INTACT (the destructive-delta cell). (AU-2/AU-3 attribution
  integrity, CC6.1, ASVS V4.)
- **`InvestigationChatHost.test.tsx` — IT-CONSOLE-POPOVER-058**: open panel
  for A → open session B at the same route → resolve B's rrId to the same
  rrId → B presents, not A. Fails on pre-fix code. (AU-2/AU-3.) Plus: the
  openPanel-mid-open interleaving guard cell (a selection stamped AFTER the
  open record survives the open's commit).
- **`investigations-read.test.ts` / `investigations-page.test.tsx`**:
  `isTerminalRemediationPhase` vocabulary cells (`Completed`, `Failed`,
  `TimedOut`, `Skipped`, `Cancelled`, `Cancelling`, absent, padded
  `" Completed "`, chat-vocabulary strings never leaking in); list Chat
  action navigates + requests the open only for non-terminal qualified
  rows; a STALE non-terminal row over a terminal workspace read drops the
  intent (no auto-open); Chat on an already-running case (handle resolved
  to the rrId) presents the EXISTING session, never a double-open;
  terminal + saved drawer → read-only transcript + disabled
  distinctly-labeled composer + the "conversation that referenced this
  case" label (mixed-lineage cell); terminal + no drawer → honest note;
  terminal + denied storage → degraded notice, never the no-history note;
  terminal + live presenting session (handle-resolved OR
  attached-but-unresolved at the seat) → panel seat + ENABLED composer
  (rule 11 pinned); popover presenting ANOTHER case over a terminal
  workspace → history view still renders, one `role="log"` max, exactly
  one "Type your message" textarea; lookup-vs-attach race → live seat
  wins; unqualified binding → honest note. (AC-6, ASVS V4, CC6.1,
  AU-2/AU-3, WCAG 4.1.2/1.3.1 for the a11y-shaped cells.)
- **Route-bridge cells** (AC-12 — auto-open only on an available,
  authorized session; AU-2/AU-3 — intent attribution): pending-open intent
  requested→armed/dropped→consumed transitions run exactly once
  (StrictMode-safe: idempotent transitions + ref claim; one `openSession`
  under double-invocation); consumption provider-side after the route
  commits (rawMountedRouteRef.current === intent.rrId); Chat on a case
  whose session is open-but-rrId-unresolved — via workspace attach (DROP
  immediately) OR a list/window open (DEFER on the unresolved-handle
  signal until resolution or the 15s patience bound) — presents the
  EXISTING session, never a double-open; dropped for terminal/denied
  reads and verified-but-unqualified bindings; cleared on sign-out; a
  later request replaces it.

## 6. Run sequence

1. Commit this plan; post to issue #389 for ratification.
2. Pre-implementation adversarial review loop (subagent, engram-grounded);
   address findings; re-score confidence.
3. PR A (TDD: cell 058 red → fix → green), full gates, PR opened.
4. PR B (store lookup → bridge intent → list action → terminal view; TDD per
   module), full gates, PR opened.
5. PR C (docs), PR opened.
6. Post-implementation adversarial review loop; address findings.
7. Monitor pipelines + CodeRabbit; findings are spec; receipts with pushed
   hashes; the owner merges.

## 7. Open owner decisions

1. Ratification of this plan (issue #389).
2. The read-only view's disabled-composer presentation: a DISABLED textarea
   with the DISTINCT label `aria-label="Conversation history — read-only"`
   plus the visible notice (round-2 finding 5 — never colliding with the
   live composer's "Type your message" label). Flag for review.
3. PR C's terminal-history journey documents PR B's UI; if PR B is still
   unmerged when PR C is reviewed, the journey is marked
   "requires the #389 read-only history view".

## 8. Confidence score

**0.92**, carried through the round-3..14 loops (the round-10 amendments
make the settle table extensional — arm only on a verified, non-terminal,
qualified read; everything else drops — and close the dead-pane vacuity in
the attach-entry re-verify; the round-11/12 MINOR amendments — HOLD row,
`armed → dropped` edge, one-shot DEFER bound — changed settle/timer
semantics without moving the score; the round-13/14 bookkeeping and
DEFER-conjunct/`restored`-tag amendments moved nothing): every mechanism the rounds
challenged (phase vocabulary + trim, provider-side consumption with the
existing-session guard and workspace-authoritative gating, non-destructive
reader, timestamped clear, race resolution, honest three-way lookup notes)
is now named and cell-pinned. Residual execution risk concentrates in the
bridge state machine's ROUTE-CHANGE re-run contracts (the consumption and
settle effects' dependency arrays — pinned above; the provider is keyed by
`principal\0authSession`, not by route, so navigation must flow through
props/state, never a remount) and the breadth of the investigations-page
cells — both sized, both gated by the test plan before integration.

## 9. Execution record (appended during execution)

The pre-implementation adversarial review loop ran to closure (16 rounds,
2026-12-19, subagent reviews grounded in engram against this worktree);
every round's findings are receipted in the §3 header note — the running
per-round receipts there are the count; this section is not renumbered per
round — with the commits that addressed them (32ed873 → 5cafb4a and the
ratification commit). Execution + review
records for the three PRs are appended here as they happen, following the
docs/tests/373/IMPLEMENTATION_PLAN.md §9/§10 convention.

### 9.1 Execution record — PR A (routeSelection fix, #391)

Executed per §3.1 in TDD order: cell IT-CONSOLE-POPOVER-058 written first
and confirmed RED on pre-fix code (presented pane-1 vs expected pane-2 at
the exact predicted assertion), then the fix ({paneId, recordedAt} entries,
entry-time recordedAtOpen, strictly-older committed-open clear with the
same-millisecond tie keeping the selection), then the interleaving-guard
cell 059. Cell 056 preserved; 65/65 green at the fix commit. Post-impl
review round 1: CLEAN (two comment fixes folded in). CodeRabbit #391
finding (the cell's same-millisecond tie flake) verified against the code,
fixed with a scoped Date.now spy pinning the selection stamp (e2a38f3),
receipted on the PR thread; thread left open for owner disposition.
Gates at the fix head: coverage 93.42%/90.45%/96.45%, eslint 0 errors,
tsc -b zero new-error files (pre-existing test-file debt only).

### 9.2 Execution record — PR B (strand-1 vertical, #392)

Executed per §6 step 4 (store lookup → bridge intent → list action →
terminal view). Deviations and discoveries, each receipted in the commit
messages:
- The bridge hook's own subscribeAuthLifecycleNotifications created a
  SECOND BroadcastChannel, breaking single-channel harnesses; the intent
  now clears through KubernautChat's EXISTING sign-out branch
  (clearWorkspaceOpen; hoisted hook destructure) — one channel, one
  recipient (837a2a1).
- Post-impl round 1: PR B must-change — the tsc gate violation in the
  reader cell, the vocabulary cells (lost to a bisection mishap mid-run),
  five pinned cells, the reader's session-sentinel gap, and the unguarded
  localStorage access — all addressed (4c01d61), plus new cells: 389-020
  (replace + sign-out clear at the KubernautChat seam), armed→dropped,
  later-verified-arrival, popover-over-terminal, POPOVER-066 (mid-defer
  close).
- The popover-over-terminal carve-out is STRUCTURALLY UNREACHABLE at a
  workspace route (route-conflict closes the window when a session-less
  workspace mounts); §3.4(b) amended and the cell pins the unconditional
  zero-log/zero-dialog guarantee instead.
- Post-impl round 2: code deltas verified clean; the remainder was
  runbook-only (see 9.3).
Gates at the final head: 2848 tests green; coverage 93.38%/90.36%/96.48%;
tsc -b zero errors in touched files (250 total vs 251 main baseline);
eslint 0 errors.

### 9.3 Execution record — PR C (runbook requalification, #393)

Executed per §3.5; docs-only, no environment stood up. Post-impl rounds
2-4 hardened the committed template: real latency-settle waits
(waitForResponse on each deliberate /a2a/invoke before zero-invoke
accounting), per-stop case-isolation assertions (the seat transcript
carries THAT case's prompt), the cancel counter's predicate fixed to the
console REST route (abandonment-cancel.ts — /api/v1/console/investigations/
{rr_id}/cancel, never /a2a/), the pagehide zero-cancel shape annotated
honestly (the #340 terminal no-op), 180s race timeouts, annotated skips.
Round 4 verdict: LOOP CLOSED — selector-accurate, wire-accurate,
counter-bounded, evidence-honest.

### 9.5 Execution amendment — CodeRabbit review 6432007237 (2026-12-20)

§3.4a's input contract was WRONG: the workspace read's `phase` is the
INVESTIGATION SESSION phase (free text, Active/Disconnected/...), not the
RemediationRequest phase — confirmed against the pinned OpenAPI contract
(`ConsoleRemediationWorkspaceRecord.phase?: string`). Remediation-terminal
decisions (the settle effect and the terminal history view) now use the RR
lifecycle `overall_phase` from a parallel case read at the workspace route as
the SOLE authority; the session phase is display-only. The settle WAITS for
the case read (in-flight ≠ phase-unknown — a BLOCKER caught by the adversarial
plan review); a settled-but-withheld case read is phase-unknown → non-terminal
(rule 11 keeps the interactive pane; AC-12 arming is settle-gated on the same
phase). RR TimedOut/Skipped — values the session vocabulary cannot express —
now govern; RR Cancelling with a session "Cancelled" stays interactive. Not a
union: a session can complete while the RR continues. Cells:
5 new (RED-confirmed on the two misclassification shapes).

### 9.4 Delivery state (2026-12-19)

#391 (PR A) ← #392 (PR B, stacked) ← #393 (PR C, stacked); all linked to
issue #389; pipelines green at the time of hand-off; the owner merges.
