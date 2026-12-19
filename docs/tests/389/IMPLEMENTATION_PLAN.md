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
  workspace-conversation.ts). The workspace read carries `workspace.phase`
  (server-recorded); `isTerminalPhase` (chat-surface-state.ts:48) covers
  `complete`/`failed`/`timed_out`.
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

### 3.1 PR A — routeSelection clearing at committed workspace open

In the committed-open effect, when a workspace open attaches at `routeId`
(`record.rawAtOpen !== null && rawMountedRouteRef.current === record.rawAtOpen`),
also delete `routeSelection[routeId]` when present. Rationale: the later
workspace open is the operator's LATEST intent for that route — the same
last-wins discipline `openPanel` already applies in the opposite direction
(openPanel supersedes the route's pending attach; a committed workspace open
supersedes the route's explicit selection). Both keys are the route's rrId at
a workspace route, so the clearing is a symmetric twin of openPanel's
pendingRouteAttach clear (:1022-1029). Resolution order after the fix:
pendingRouteAttach (while unresolved) → by-rrId NEWEST — the explicit entry is
gone precisely because a newer session now exists for that route.

Not cleared when the open's route changed before commit (attaches nothing;
the explicit selection stands — the operator never opened a newer session at
that route). Not cleared for list opens (rawAtOpen null; no route involved).
Cell IT-CONSOLE-POPOVER-056 keeps passing (its scenario has no later
workspace open for the route).

### 3.2 PR B — rr_id lookup of saved conversations (enumeration, not re-keying)

New `discoverDrawerByRrId(storage, scopeKeys, rrId, now)` in
`chat-history-store.ts`: enumerate the session's drawers (the
`discoverMostRecentDrawer` discipline verbatim — session-sentinel gate first,
provisional-fence skip, per-key tombstone fail-closed, shared shape
validation, TTL/skew windows), and rank the greatest-`savedAt` drawer whose
messages reference the requested rrId (`m.rrId` or `m.rca?.rrId`). Returns
`DiscoveredDrawer | null`.

Decision: LOOKUP BY ENUMERATION, no storage-format change. The drawers are
already rr_id-bearing through their message projections; an rr_id index key
would add a second write surface to every save (rotation windows, fences,
sweeps, peer leases all double) for no behavioral gain at the drawer counts
involved (bounded by the per-user session cap and 24h TTL). This satisfies
the issue's "re-keying OR indexing" and keeps every existing fence/sweep
invariant byte-identical. The global most-recent startup restore
(rule: one drawer seeds an owner) is UNCHANGED.

The workspace history view constructs
`createChatHistoryStore({ keys: { ...scopeKeys, snapshot: discovered.key } })`
(without a bound conversationId) and calls `load()` — reusing the store's
validation/projection/fence machinery instead of a parallel reader. Honest
bound: history restores only from the CURRENT verified session's drawers
(sign-out sweeps them; cross-session/backend-sourced history is strand 2).

### 3.3 PR B — per-case "chat" action on the investigations list

Each row gains a "Chat" action (same `validCaseReference` gate as
`CaseOpenButton`): navigate to `workspaceRoute(caseId)` and record a
pending-open intent on the route bridge (`requestWorkspaceOpen(rrId)` +
state; consumed once). `WorkspaceConversationArea` consumes the intent in an
effect AFTER the route commits (so `openSession` captures
`rawAtOpen === caseId` and attaches at the panel seat), only when
`canOpenPanel` and the case is NOT terminal, and only when no session for
that rrId already presents at the route. Consumption clears the intent
exactly once (StrictMode-safe via a ref claim). Terminal cases: the intent is
dropped without opening — the read-only history view (3.4) is the destination.
The workspace's existing "Open investigation in panel" button stays for
direct (non-intent) arrivals.

### 3.4 PR B — read-only terminal chat history view

In `WorkspaceConversationArea`, when `canOpenPanel` AND the server-recorded
case phase is terminal (`isTerminalPhase(workspace.phase)`) AND no live
session presents for this route: render `TerminalChatHistoryView` — an async
lookup (3.2) through the qualified binding's scope that presents the saved
transcript read-only (messages as a static record) plus a DISABLED composer
(`<textarea disabled aria-label="Type your message">`) and an honest
"remediation closed — history is read-only" notice; when no drawer matches,
the honest "no recorded history in this browser session" note. Never a
session: no owner mounts, no MCP session, no sends — follow-ups remain
AF-managed behind kubernaut#2884.

Rule reconciliation (per the parent's binding reading): a LIVE/just-completed
session at a terminal route keeps the panel seat + enabled composer (ADR-014
Rev 1 rule 11, unchanged — `presentedSession` at this route wins); the
read-only view is only the no-open-session historical shape. Rule 7 (panel
XOR popover, one presenter): the history view is not a session presenter and
mounts only when NO session presents at this route; its transcript is a
static document region (`role="region"`, `aria-label`), NOT a second
`role="log"` — the single-log contract stays with the live presenter.

Cross-case protection (AC-6 / ASVS V4): the lookup matches the EXACT route
rrId only; a mixed-lineage drawer qualifies through its messages but the
view renders only that case's saved transcript under the case's own chrome,
keyed by the same `bindingQualifiesRoute` gate that governs the panel seat.

### 3.5 PR C — runbook requalification

Rewrite `docs/tests/310/DEPLOYED_RUNBOOK.md` §6's committed focused-check
template to the Rev 1 surface: journeys become (1) list → per-case Chat /
New investigation → panel composer at the workspace (mock-llM latency wait on
the seat's presenter), (2) SPA workspace→workspace case isolation (popover
carry, no cross-case presenter), (3) G5 no-replay — zero `/a2a/invoke` across
SPA navigations, (4) reload pre-check — restore re-presents per rule 3,
(5) one `pagehide` → one keepalive POST per armed RR (no unintended
cancels), (6) terminal case → read-only history view (PR B dependent;
marked as such). Selectors: `.kn-chat-panel-seat`, `.kn-inv-open-panel`,
`.kn-inv-new-investigation`, popover `.kn-chat-popover` family. The
keep-environment caveat (§0/§7) is preserved verbatim — the runbook is a
committed template; no environment is stood up by this PR.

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

- **UT-CONSOLE-HISTORY-xxx** (`chat-history-store.test.ts`):
  discoverDrawerByRrId ranks newest per exact rrId; no-match → null; fenced /
  session-fenced / provisional-fenced fail closed; malformed/oversized
  skipped; TTL window enforced; mixed-lineage drawer matched through
  `rca.rrId`; enumeration denial fails closed. (AU-2/AU-3 attribution
  integrity, CC6.1, ASVS V4.)
- **IT-CONSOLE-POPOVER-058** (`InvestigationChatHost.test.tsx`): open panel
  for A → open session B at the same route → resolve B's rrId to the same
  rrId → B presents, not A. Fails on pre-fix code. (AU-2/AU-3.)
- **IT-CONSOLE-INV-xxx** (`investigations-page.test.tsx`): list Chat action
  navigates + auto-opens once (non-terminal, qualified); terminal + saved
  drawer → read-only transcript + disabled composer; terminal + no drawer →
  honest note; terminal + live presenting session → panel seat + ENABLED
  composer (rule 11 pinned); cross-case drawer never presents; unqualified
  binding → honest note (AC-6, ASVS V4, CC6.1, AU-2/AU-3).
- **UT-CONSOLE-BRIDGE-xxx**: pending-open intent consumed exactly once;
  dropped for terminal; cleared on sign-out fence.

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
2. The read-only view's disabled-composer presentation (spec-literal disabled
   textarea + notice vs notice alone) — spec-literal chosen; flag for review.
3. PR C's terminal-history journey documents PR B's UI; if PR B is still
   unmerged when PR C is reviewed, the journey is marked
   "requires the #389 read-only history view".

## 8. Confidence score

**0.88** — held below 0.90 by: (a) the auto-open sequencing's interaction
with the committed-open effect and StrictMode under test (sized, not yet
executed); (b) the rule-7/rule-11 reconciliation's edge shapes (a terminal
route whose live session closes WHILE the history view renders); (c) the
runbook rewrite's reliance on selector stability across the PR B diff. The
pre-implementation review loop addresses exactly these before any code.
