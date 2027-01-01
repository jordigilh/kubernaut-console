# Implementation Plan: #339 — live-lane two-context/two-RR journey specs (re-scoped to the #358 panel+popover surface)

> Ephemeral plan for a LIVE-LANE harness task on the #184 lane (helios08 local
> mode). **This revision re-scopes #339 as written**: the issue predates the
> #358 multi-pane split (all six layers merged: #379 store+ADR-014, #375
> registry, #377 presenter, #384 mockups, #382 chat host, #376 cutover) and
> its two-tab framing is stale. Main carries the Rev 1 panel+popover
> architecture per the ADR-014 Rev 1 amendment
> (docs/adr/014-owner-per-pane-investigation-dock.md): the /chat route is
> retired hard-404, `InvestigationChatHostProvider` at the app root renders
> `ChatPopover` internally, `ChatSurfacePanelSeat` is the center-column mount,
> and `useInvestigationChatHost()` exposes
> `openSession/closeSession/popOut/openPanel/liveCount/sessions`. Per the
> #358 closing decision, the #339 two-context journey runs as **two panes of
> one frame** — one qualification surface — with two-tab coverage remaining
> valid evidence where pane behavior is identical. No harness code has been
> written yet; this plan is the ratification artifact.

## 0. Bounding (owner directives, not re-litigated)

- **Owner sequencing decision (2026-12-19, grounded in the #373 corpus
  session's #389/#2884 overlap assessment):** harness infrastructure
  (fixtures, mock-LLM selectors, orchestration) is built NOW; assertion
  design is backend-first; surface-pinned cells are held until #389 strand 1
  lands (one round from closing its pre-implementation review).
- Standing contract facts carried, not re-opened: breaking `retargetKeys`
  requires the conversation id on key change (#379); the unfenced-deletion
  residual is owner-accepted wontfix (#380, receipt issuecomment 7824553218).
- Standing discipline: coderabbit-review-loop rules if a PR opens — findings
  are spec, verified against current code; empirical probes and receipts
  quote pushed hashes; bot threads are never resolved without owner
  authorization; never force-push; the owner merges.
- **Amendment (v2, 2026-12-20):** drafted against main `3e3a282`; amended
  after re-verification against main `39786a0`, which merged PR #391 (the
  #389 strand-3 routeSelection supersede fix + the #389 plan of record,
  docs/tests/389/IMPLEMENTATION_PLAN.md) and after the #389 design record
  comments of 2026-12-19 (terminal follow-ups AF-managed). The #389 plan of
  record's bounding — spike-dependent strands (AF terminal-follow-up session
  type, backend-authoritative status/strand 2, ADR-014 status-authority
  amendment) are "do not start" behind kubernaut#2884 — matches this plan's
  §5 sequencing; the two plans are aligned.
- No live probe, auth/RBAC repair, or environment mutation is authorized by
  this plan; the journey itself executes under #174's coordination, not here.

## 1. Journey definition — rewritten for two panes of one frame

**Shape (supersedes #339's "two browser tabs" and #174 §3's tab framing):**
one deployed console frame, one verified principal (C1), two concurrent
investigations — two A2A contexts (C2), two RRs (C4), two drivers (C5) — as
**two registry panes of one frame**:

- **Pane A (RR-A, chat-entry leg):** opened from the investigations panel's
  new-investigation affordance (`openSession("")` → panel composer). No case
  relationship. This leg has **no /chat dependency** (the route is retired
  hard-404) and **no #310 dependency** — it can land and run first.
- **Pane B (RR-B, workspace leg):** opened from `investigations.workspace`
  for a server-verified case relationship
  (`openSession("Investigate case <rr>")` through `ChatSurfacePanelSeat`).
  Requires the #310 deployed flip (release containing #308) — unchanged from
  the original issue.

**Presenter discipline (ADR-014 Rev 1, binding):** exactly one presenter
exists at any moment (panel XOR popover; one `role="log"` region). With two
live sessions, the presented pane swaps by route navigation / `openPanel` /
pop-out, while the non-presented pane **stays live in the registry**: its
owner remains mounted, its status subscription, Stop/Cancel/abandonment gates
and drawer keep running, and its state is reachable only through its own
registry entry. Cross-observation therefore happens by **alternating
presenters**, not side-by-side viewing — and pane isolation is exercised in
exactly that gap (§2, P-cells).

**Journey steps (J-1..J-7, re-scoped):**

| Step | Action | Expected observation (asserted backend-first, §5.1) |
|---|---|---|
| J-1 | Principal signs in once in the frame | Page-scoped identity anchor (#309/#325 discipline — never `.kn-header-avatar`) shows the verified identity; one `sid`; per-pane isolation comes from each pane's own conversation id and drawer, not from distinct session generations |
| J-2 | Pane A opened from the panel's new-investigation affordance | RR-A created (backend RR read); presenter streams pane A; `liveCount` 1; RR-B does not exist yet |
| J-3 | Pane B opened from `investigations.workspace` (verified relationship) | RR-B created; the mounted route wins the presenter (ADR-014 Rev 1 rule 7); pane A is displaced to the registry still live (rule-10 "N more live" projection), its driver/stream/status untouched |
| J-4 | Cross-observation by alternating presenters (`openPanel` on A, back to B) | Each pane surfaces only its own RR's phase, banner identity keys, and RCA; no cross-RR content, decision, or action bleed (G4/G5); the non-presented pane's projections track only its own RR. Driving note (v2): the panel-vs-popover conflict now resolves newest-presents deterministically (PR #391's routeSelection supersede, pinned by IT-CONSOLE-POPOVER-058/059) — the driver asserts the sequencing it causes, never a stale selection |
| J-5 | Bounded action on A while B investigates | Approve/execute on RR-A; RR-B's driver, stream, and status remain live and untouched. Both panes dispatch through their **own** per-pane `McpClient` (§3) — the R-1 verification cell P-1 |
| J-6 | Status observation of both | Both status subscriptions report their own RR's phases independently (backend RR reads + audit correlation); a terminal event for A does not disturb B's channel |
| J-7 | Cleanup | Explicit terminal paths for both RRs; fixtures torn down; no orphaned drivers, sessions, or namespaces (lane owner's teardown contract) |

**Observable ownership evidence (unchanged from #174):** per-RR audit events
(AU-2/AU-3) read through the frozen kubernaut#2749 correlation read
(`/api/v1/console/audit/lifecycle`, wired console-side per #214/PR #304),
per-driver identity in KA session state (requester==driver), and the
console's per-pane status projections — three independent evidence sources
that must agree. The console UI is the **driver**, never the assertion
oracle (§5.1).

**Approval/cleanup bounds (carried from #174 §3 + addendum):** per-CR
deadlines (approval TTL default 15 min, 10-min per-phase `Analyzing` default
overridable per-CR, 25-min whole-investigation cap, 30-min KA session TTL);
a mid-journey expiry is a valid observation, recorded with which bound fired.
The KA `maxSessions` global cap (typed `max_sessions` error) is recorded as a
capacity bound so a capacity refusal is not misread as a concurrency failure.

**Fixtures (amended v3, 2027-01-01 — owner maximal-isolation ruling on the
first-run triage, issuecomment-8274919934):** one fixture namespace PER CELL
instead of two shared fixtures. The first live run (53012062804 + lane
kubernaut-339r1) proved the shared fixtures accumulate cross-cell state RO's
safety machinery keys on: the firing alert's autonomous pipeline continuously
re-spawns RRs on the cells' signal fingerprint (a force-deleted Blocked RR
re-created itself mid-run), and BR-ORCH-042 ConsecutiveFailures trips every
three teardown-terminalized RRs. Per-cell isolation removes the class. Map:
crashloop class — `console-e2e-339-m1|-m2|-m3|-m4a|-m5a|-m5b|-m5c|-m6|-m7|-m8a|-m8b|-m9a|-m10|-j1a|-j3a|-m4b`;
statefulset-pvc-failure class — `console-e2e-339-m9b|-j3b` (only M-9's
approval-expiry leg and J-3's workspace leg need the sensitive class; every
other second pane is a live-pane witness for which the crashloop class
suffices). Two first-run facts shape the design: the seeded signal is the
RR-creation substrate (an alertless fixture never creates an RR — lane
receipt, inert-fixture probe), so every fixture keeps its alert rule; and the
crashloop class self-heals at setup (the seeded autonomous RR auto-executes,
the alert resolves, the fingerprint quiets with one Completed RR — which
breaks every failure chain), so crashloop fixtures carry no churn.
Statefulset fixtures retain the 15-min approval-TTL cycle on their seeded
RRs; per-cell isolation keeps each such fingerprint under the breaker
threshold within the suite's runtime. Each fixture namespace keeps its own
keyworded interactive selector under the #316 discipline (`fixtures.list`
invariant enforced by `test-deploy-mock-llm.sh`).

## 2. Interruption/status-observation/recovery matrix — per-pane disposition

Every cell keeps its #174 §4 expected behavior; the **disposition column** is
new (pane-mode / two-tab-valid / hold). "Two-tab-valid" invokes the fallback
clause: where pane behavior is identical to tab behavior (the owner is
per-conversation, unchanged by the split), a two-tab run of that cell remains
valid evidence. Hold-listed cells are **IMPLEMENT-AFTER-#389-STRAND-1**
(§5.4). All cells assert backend-observable outcomes only (§5.1).

| # | Event | Disposition | Notes |
|---|---|---|---|
| M-1 | Reload mid-investigation (pane A, RR-A) | **Pane-mode, split:** backend part now; restore part HOLD | Assert now: backend work continues; status subscription re-establishes; true RR phase via backend read; cached text never re-presented as live. HOLD: the drawer-restore side (latest-saved drawer becomes the active pane) — restore/history semantics are re-keyed by #389 strand 1 (per-case history, rr_id indexing) |
| M-2 | SSE stream drop mid-turn | **Two-tab-valid** (also runnable in-frame) | Stream reported interrupted, no auto-repeat; status observation continues independently; backend RR read confirms work continues |
| M-3 | Status subscription drop/reconnect | **Two-tab-valid** | Reconnect reports current phase; not replay, not re-send, not a driver claim (G1/O02) |
| M-4 | Tab abandonment → **pane abandonment** | **Pane-mode (new cell shape)** | One `pagehide` walks ALL live panes and dispatches one keepalive POST per active RR (ADR-014 §3); pane close (discard) is a third distinct path — lease-gated discard, peer-kept notice, fires abandonment for a live RR; not Stop, not Cancel. Both paths recorded as before (console #2785 wiring vs KA-inactivity per #340's open decision) |
| M-5 | Stop vs Cancel vs **pane close** | **Pane-mode, three-way** | Stop ends the stream turn only; Cancel releases the driver and cascades terminal; pane close discards locally and fires abandonment (M-4); a Stop in pane A leaves pane B's gates armed (O02 distinctness is now per-pane) |
| M-6 | Same-user reconnect handback (`session_replay`, BR-INTERACTIVE-010) | **Pane-mode primary; two-tab valid fallback** | A new conversation from the same principal on the decision-pending RR-A joins the active session; RR-B stays live and untouched throughout; no content until grounding rediscovery; different user receives session guidance |
| M-7 | Sign-out / `sid` rotation with active owners | **Pane-mode; fencing specifics HOLD** | The page-wide auth fence invalidates every pane's owner at once; the popover closes together with its session (ADR-014 Rev 1 rule 13); stale stream/status/action callbacks fenced per pane; successor isolation on re-login. HOLD: the surface-pinned fencing specifics pending the ADR-008 follow-up variant — backend fencing semantics (owner locks before abort callbacks, RR/driver state via backend reads) assert now |
| M-8 | Late events after terminal — **pane isolation analog** | **Pane-mode (first-class invariant)** | Late stream/status events for pane B must not mutate pane A's presentation, drawer, or successor owner state; B's late events may project into B's own snippet/projection only (ADR-014 §1 pane-isolation invariant) |
| M-9 | Approval deadline expiry mid-journey | **Two-tab-valid** | RR fails with `Approval`-phase expiry (`DefaultApprovalTimeout` 15 min); honest terminal via RR terminal phase only (§5.2); other RR unaffected |
| M-10 | Wrong-user cancellation attempt (adversarial) | **Two-tab-valid** | Rejected without changing the session (AC-6); audit evidence of the refusal; cites UT-KA-SESS-001 / IT-KA-COV-002 / IT-KA-COV-RECONNECT-001 / UT-KA-2370 + kubernaut#2840 as known references |

**New pane cells recorded by ADR-014 for this re-scope (P-cells):**

| # | Cell | Expected behavior |
|---|---|---|
| P-1 | Concurrent per-pane dispatch (R-1 verification — §3) | Two panes dispatching tool calls concurrently through their own `McpClient`s stay RR-correct: no cross-RR result leakage, no session mixup |
| P-2 | Session-invalidation reset fencing | The reset path firing in pane A (transport session invalidation) does not disturb pane B's in-flight call or session |
| P-3 | Per-pane disposal isolation | Abandonment/cancel of pane A disposes A's client without affecting pane B's client or session; pane A's close-time best-effort `DELETE /mcp` does not disturb pane B's session |
| P-4 | Registry-cap refusal (capacity bound) | Opening beyond the cap is blocked honestly (explicit refusal, no silent failure, no pane created); a typed `max_sessions` error from KA is recorded as capacity, not concurrency failure (ADR-014 §6 cap-discovery precondition: the blocked-open mapping is deferred to this qualification wiring) |

**Terminal-session UX is out of the matrix entirely (§5.2):** what a terminal
chat session *is* changes under kubernaut #2884; follow-up-class
qualification belongs in TP-2884 (kubernaut test-plan convention), not here.

## 3. R-1 re-examined: from shared-singleton risk to per-pane verification cell

The #339/#174 R-1 observation ("the module-level MCP client singleton — two
tabs, one shared transport session") is **resolved structurally on main**:
ADR-014 §7 (maintainer-final, Option 1) puts **one `McpClient` per pane** —
each `useChatOwner` constructs and disposes its own client keyed to its auth
lifecycle, the wire contract carries no rr-keyed correlation a shared client
could dispatch on, and shared-client routing was rejected as a permanent
correctness surface. The drift is recorded here as a finding against the
issue text, not as an open risk.

R-1 therefore becomes **cell P-1..P-3**: the live journey *verifies* the
per-pane topology at the deployed surface — concurrent same-user dispatch
through two clients stays RR-correct, session-invalidation reset in one pane
fences to that pane, and close-time session DELETE in one pane leaves the
sibling untouched. The journey record still captures the observation with
the original R-1 framing satisfied by construction plus evidence. AF-side
facts carried from ADR-014 §7: the per-user cap counts interactive
investigation sessions per `(rr_id, username)` (KA Lease manager
`WithMaxConcurrentSessions`), not browser MCP transport sessions; AF's
`UserLimiter.AcquireSession` (`MaxConcurrentSessions: 3`) is unwired in
production code — the journey references the real caps.

## 4. Non-goals — updated and carried

**Dropped (obsolete):** "No dock/multi-presenter layout" — the panel+
popover surface **is** the console's chat surface; the single-presenter model
is the design, not a limitation to respect from the outside.

**Carried unchanged:**

- No reload-safe restoration (#167) changes beyond ADR-014 §2; no new
  recovery API, no replay/resume, no parameter editing (#3).
- No auth/RBAC repair or environment mutation; lane provisioning follows the
  validated helios08 bring-up recipe (upstream prebuilt images from the last
  successful merge-push build, operator/scenarios pins, `kernel.keys`
  sysctl raises, must-gather diagnostics) under environment-owner
  coordination (#184 lane conventions).
- No Rev 2 surfaces: multi-window, bell/switcher, decision controls in the
  popover.
- No terminal-chat-UX qualification (TP-2884's class); no #389 strand-1
  surface semantics pinned before that strand lands.
- Upstream behaviors already fleet-qualified (PR #2821 handback, status
  metadata) are re-validated at the console surface, not re-qualified
  upstream.

**Carried unchanged (disciplinary):** #316 selector discipline and the
`fixtures.list` invariant; page-scoped identity anchors (#309/#325 — never
the mount-hidden `.kn-header-avatar`); #174 §5 journey-record template
(revisions/environment/inputs/results/unknowns; source, synthetic, deployed
evidence kept distinct; role pseudonyms for personas); the #310 deployed-flip
dependency for the workspace leg (J-3).

## 5. Owner sequencing constraints (2026-12-19 directive — baked in)

### 5.1 Backend-first assertion design

M-matrix cells assert **RR phase, session lifecycle, and recovery through
backend-observable outcomes**: RR state via REST reads (generated client,
#313/#319/#322 chain) and audit events via the #2749 correlation read the
live lane already exercises (#214/PR #304, `createAuditLifecycleAdapter`,
`/api/v1/console/audit/lifecycle`). The console UI is used purely as the
**driver** (open panes, send prompts, approve, cancel, navigate). Do **not**
pin UI-side liveness signals — streaming dot, owner-handle phase pill,
window epoch state — which the pending ADR-014 status-authority amendment
(#389 strand 2) will change. UI assertions are limited to what ADR-014
ratifies as structural: single presenter / single `role="log"` region,
page-scoped identity anchors, honest-refusal rendering (P-4).

### 5.2 Thin terminal assertions

Assert terminal state via **RR terminal phase only** (`Completed | Failed |
TimedOut | Skipped | Cancelled`), read from the backend. Do not pin
terminal-chat UX (composer state, terminal presentation, follow-up
affordances while detached) — the kubernaut #2884 follow-up session class
changes what a terminal session is; that qualification belongs in **TP-2884**,
not in this M-matrix.

**v2 clarification (per the #389 design record, 2026-12-19):** terminal
follow-ups are AF-managed ephemeral sessions — read-only context assembled
from the rr_id-scoped audit-lifecycle read, no KA session created, no console
drawer persistence, audit-captured. The M-matrix therefore also excludes
**terminal follow-up Q&A** entirely: no pane exercises the composer after
RR terminal phase; follow-up qualification travels with the #2884/TP-2884
work, not here. Rule 11 (composer stays enabled on live/just-completed
sessions) is untouched by this exclusion.

### 5.3 Isolated driving helpers

All entry-point driving helpers live in **one file**
(`e2e/live/helpers/chat-surface-driver.ts`, name at implementation): opening
pane A from the panel affordance, opening pane B from the workspace seat,
alternating presenters (`openPanel`/pop-out), Stop/Cancel/close-pane
actions. #389 strand 1 (per-case chat actions, rr_id store re-keying,
read-only terminal history on list rows) changes list-row entry points and
restore/history semantics — mechanical churn is expected and confined to
that file.

### 5.4 Hold list — IMPLEMENT-AFTER-#389-STRAND-1

- Terminal presentation cells (any assertion on what a terminal pane looks
  like beyond RR terminal phase) — including terminal follow-up Q&A (§5.2).
- Restore/history semantics (M-1 restore side: latest-saved drawer restore,
  D10 last-observed labeling, per-case history reads) — PR #392 (strand-1
  vertical: rr_id lookup, per-case chat actions, read-only terminal history
  for historical remediations with no open session) is in flight; history
  semantics re-key under it.
- Session-fencing **surface** specifics pending the ADR-008 follow-up
  variant (backend fencing semantics assert now; popover-close-on-signout
  and per-pane callback fencing surfaces wait) — the variant sits behind
  kubernaut#2884 per the #389 plan of record's bounding.

These cells are specced with skipped/allowlisted markers referencing this
plan, not silently omitted; the skip-allowlist entry cites #389.

### 5.5 Lane run risk — kubernaut ref pinning

The #184 lane auto-resolves kubernaut main HEAD at run time
(`resolve-pins` via `git ls-remote`). Qualification **runs** must either
**pin the kubernaut ref** (the lane's override mechanism) or be **coordinated
after #2884's kubernaut-side merge**, so a mid-qualification upstream merge
does not flow in underneath the harness. The journey record (§5 template)
already requires the exact kubernaut SHA — pinning makes the record and the
run agree. Infrastructure built now (fixtures, selectors, orchestration) is
durable across that merge.

## 6. Deliverables

1. **Fixtures + selectors (durable, built first):**
   - `e2e/live/scripts/fixtures.list`: two new entries —
     `console-e2e-339-a|crashloop`, `console-e2e-339-b|statefulset-pvc-failure`
     (names finalized at implementation; two independent classes as scoped).
   - `e2e/live/scripts/deploy-mock-llm.sh`: two interactive selectors +
     scenarios-entry confidence overrides, mirroring the #316 pattern
     (kv-store / fix chains per class, keyword-collision-tested).
   - `e2e/live/scripts/test-deploy-mock-llm.sh`: count/shape assertions
     extended to the new selectors (the pinned self-test; #214/#304 lessons).
2. **Driving + assertion helpers (durable):**
   - `e2e/live/helpers/chat-surface-driver.ts` — §5.3's single entry-point
     file.
   - Backend-observation helpers: RR read + audit-correlation read wrappers
     (backend-first assertions, §5.1).
3. **Specs (on the two-pane surface, backend-first):**
   - `e2e/live/two-context-journey.spec.ts` — J-1..J-7 (J-3 gated on the
     #310 flip; J-2-leg runs before it).
   - Interruption-matrix specs per §2 dispositions; P-1..P-4 cells; hold-list
     cells marked per §5.4.
4. **Journey-record scaffolding** per the #174 §5 template (blank record +
     provenance fields for the pinned kubernaut ref, §5.5).
5. This plan, with review-loop records appended.

## 7. Run sequence (after ratification)

1. Owner approves this plan on #339 (ratification comment posted with it).
2. Build deliverables 1–2 (durable, no #389 dependency), with the #316-style
   pinned self-tests green locally (`test-deploy-mock-llm.sh`, shellcheck,
   workflow YAML validation where touched).
3. Land specs on the backend-first assertion design; hold-list cells marked.
4. Coordinate with the #184 lane owner for a helios08 run: pin or coordinate
   the kubernaut ref (§5.5), personas + fixture namespaces provisioned,
   teardown owned by the environment owners.
5. Execute J-1..J-7 + matrix cells; record per §5 template; post evidence to
   #174 (journey coordination), progress to #339.
6. If a PR opens: coderabbit-review-loop discipline (§0).

## 8. Review loops (project methodology)

Adversarial/Coderabbit-style full review by a fresh subagent, grounded in
Engram + repo facts, before the harness PR; loop until no new addressable
findings; records appended here. A second independent review pass before PR.
The pyramid invariant is preserved by keeping production code untouched
(harness-only) — the one exception candidate, the P-4 blocked-open mapping
(ADR-014 §6 deferred wiring), is surfaced to the owner rather than snuck in.

### Loop records

**Round 1 (2026-12-20, post-implementation):** two fresh-context subagent
reviews in parallel (harness-correctness charter; lane-mechanics charter),
27 findings (16 + 11; 15 Major). All verified against current source
before fixing. The load-bearing findings and their fixes:

1. A real page navigation fires `pagehide` and abandonment-cancels every
   armed RR, and destroys the page-lifetime pane registry — every
   two-pane cell was re-driven SPA-only after one real entry
   (`openAdditionalChatEntryPane`, `presentCaseAtSeatViaList`).
2. M-1's plan text ("backend work continues" across a reload) inverts
   against the #340 wiring: the reload cancels the armed RR and #392's
   restore presents read-only terminal history. The cell now asserts the
   source-true semantics; recorded as a deviation needing the #340 open
   decision (see JOURNEY_RECORD.md).
3. Cases ARE RRs: the lane's alert ingestion seeds the fixture case
   before any pane drives it, so J-2's "RR-B does not exist yet" is
   asserted as "no interactive session on the seeded case"
   (`hasNoInvestigationSession`); J-3 opens pane B from that seeded case
   through the list's recorded chat-action path (the direct workspace
   `goto` renders neither `data-workspace-verified` nor the open-panel
   affordance without a qualified binding).
4. The pane-close path reuses the pagehide gate (client idempotence,
   once-per-rr_id-per-page-lifetime) — M-4 now asserts the registry
   removal, not a second POST; the close control requires the case seat,
   so close cells present the pane via the list first.
5. Execute clicks go through `clickExecuteWorkflow` (the #64 discipline:
   expected-workflow pin + discovery-gate retry); no cell passively waits
   on a decision-pending RR — teardowns cancel AND await terminal
   (`cancelAndAwaitTerminal`) so KA's per-target session_active dedup
   never bleeds across cells.
6. P-2 captures pane A's `Mcp-Session-Id` BEFORE pane B streams and
   drives A into a new turn to arm the injection; M-2 arms the drop
   before the send. M-10 gates on `LIVE_E2E_KEYCLOAK_USERNAME` (the
   #214 deny precedent). Live-count-0 asserts the element's absence.
   `expectNavLiveCount`, `tryOpenChatEntryPane`, and the sign-out wait
   handle both IdP lanes. Dead helpers removed; the J-4 alternation
   deviation (case-less displaced panes are not re-presentable on Rev 1)
   is recorded in JOURNEY_RECORD.md.

**Owner dispositions folded (2026-12-20, interactive session; receipt
#339 issuecomment 7898642744):** M-1 restore side implemented (its #392
blocker landed); terminal-presentation cells stay held citing #397 (the
newly-filed console consumption issue for kubernaut#2884 — the
kubernaut#2884 → "kubernaut-console#388" pointer was stale, an unrelated
closed docs issue); spec authoring proceeded pre-flip per the §7
sequence. P-4 was retitled to its ratified observation-only scope (§10.3).

**Round 2 (2026-12-20, synthesis pass over the cumulative diff):** one
fresh-context subagent received the round-1 fix shapes plus the full diff;
verified all seven fix shapes landed and hunted second-order
interactions. 4 findings (2 Major deterministic, 1 Major racy,
1 Minor/QUESTION), all fixed:

1. **Popover decision-suppression (ADR-014 rule 6):** M-9's Execute click
   could never land while pane B was presented in the popover
   (`AgentBubble` renders WorkflowCards only in panel mode) — M-9 now
   presents B at its case seat before `clickExecuteWorkflow`. Verified
   harmless for M-8's Cancel (a header button, not suppressed).
2. **M-1's restore leg:** the list's chat action fails closed on terminal
   rows and a terminal case mounts no seat — new
   `openCaseRouteHistory` (the #310 runbook step-7 direct-route pattern)
   awaits the `[data-terminal-history]` view instead of the composer.
3. **M-4's post-close projection race:** the dispatched pagehide
   abandonment-cancels pane A too, and `liveCount` flips when A's owner
   observes the terminal phase — the cell now asserts B's removal (never
   "2 live") and records the observed projection instead of pinning 1.
4. **P-4's dedup inversion:** alternating two fixtures across >2 panes
   collides with KA's per-target `session_active` dedup — the loop now
   carries a loud guard (each pane's send must produce a NEW RR name),
   so a dedup-eaten open fails the cell rather than silently passing.

Hunts that came back clean: seat-transcript presentation for chat-entry
panes via the by-rrId seat resolution; no strict-mode multi-match from
hidden panes (inactive owners render no presenter); the synthetic
pagehide does not close panes (close-path registry removal is sound);
cross-cell state (M-5b/M-5c terminal in-cell; M-6/M-7 clean); route
unrouting, skip-before-await, idempotent teardowns; allowlist titles
match character-for-character; self-test PASS.

**Round 3 (2026-12-20, closing verification on dcdc440):** one
fresh-context subagent verified all four round-2 fixes against source
(M-9's by-rrId seat presentation puts pane B in panel mode so
WorkflowCards render; M-1's history branch survives the reload through
the identity-derived binding, no list intent needed; M-4's soft
projection; P-4's loud dedup guard), swept the cumulative diff
fresh-eyes (all selectors exist, no dead code, ordering holds,
journey-record deviations match the cells), and re-ran the gates
(eslint 0, allowlist titles character-exact, self-test PASS). One
residual, fixed in this round:

5. **P-4's refusal detection:** composer visibility cannot discriminate a
   refused open (a refused open leaves the previous pane's composer
   mounted in the popover), so the `!created` branch was dead and a
   genuine refusal would be mis-recorded as "cap not reached." The cell
   now observes the refusal at its own surface — `openSession`'s
   blocked-open `blockedMessage` rendered in
   `.kn-surface-notice[role="alert"]` — and `tryOpenChatEntryPane` was
   removed.

**Loop closed at round 3: no outstanding findings.**

**CodeRabbit round (2026-12-20/21, PR #400):** 15 findings (2 Major, 13
Minor), all verified against source before fixing. Fixed in c2a80fd: the
identity envelope exactly as ProxyAuthProvider reads it
(`additionalClaims.{sub,sid}`, `preferredUsername|user|name`); lane-aware
authentication for the Dex-token lane (bearer from the webServer's own
ROPC grant on every authenticated `page.request`); the real RR phase
vocabulary (`AwaitingApproval`/`Executing`/`Verifying` — "Investigating"
is not an RR phase); M-9 requires AwaitingApproval + Approval-phase
expiry identification; M-2/M-3 sever the in-flight `/a2a/invoke` stream
and `/a2a/status` subscription (a route cannot cut an established SSE
response — brief offline window armed after backend acceptance); M-4
presents pane B before the pagehide; M-6 requires the replay turn's
acceptance; M-10 empty-storageState deny context (#306 precedent) +
refusal-attributed audit-event poll; teardown polls the NAMED RR with a
strict terminal predicate across every namespace on failure paths;
`presentCaseAtSeatViaList` walks "Load more cases".

**OCR gate rounds (2026-12-22, OpenCodeReview via the ocr-gate script;**
**recorded here so the reviewer's records index treats them as settled):**

Seven gate rounds over the cumulative harness diff (findings 11 → 14 → 8
→ escalated → 7 → 6 → escalated → fixes applied; commits `8a57a04`..
`3bf84c8`). Every finding is either fixed in-code or dispositioned as a
recorded waiver class:

- **Absence-proof bounded windows (waived):** zero-POST and
  no-second-POST assertions prove a *negative* — a poll cannot terminate
  on "still zero/unchanged," so a bounded observation window is the only
  honest shape (M-4 close-path, M-5b, M-7, the journey's zero-keepalive
  check).
- **Proxy-lane 401 handling (waived):** the token lane refreshes its Dex
  bearer on 401; the proxy lane's cookie is IdP-issued and cannot be
  refreshed without an interactive re-login — a mid-cell expiry is a
  lane failure, surfaced loudly by the probe and the teardown message.
- **Entry-point duplication (waived):** the driver's
  `openChatEntryPane` deliberately duplicates helpers' private
  `openInvestigationPane` — plan §5.3 confines #389-strand churn to one
  file.
- **Teardown appearance-poll (waived):** the not-found-vs-broken-read
  distinction is enforced in `readRrPhaseByName` (only not-found → null)
  and surfaced in the poll's timeout message (`lastError`).
- Fixed in-code (non-exhaustive): the allowlist file-segment format
  (would have broken the lane's skip gate), the normalized-text
  live-count regex (never matched), the precise `/mcp` pathname
  predicate, method-scoped session captures, polled POST counts, the
  Keycloak-tight M-7, loud logins, M-9's worst-case budget.

**OCR round 13 (2026-12-22, fallback run — the gate script's
review-context.md exceeded ocr's 8000-char background-file limit and
aborted pre-review):** 11 findings — 9 fixed in-code (guarded direct
recovery clicks replacing approveIfRequested's silent 5s no-op window in
P-2/P-3; P-4's six-fixture cap guarded with a skip naming the harness
bound; the dex-token cast removed so the .d.mts is load-bearing;
probeUserinfo throws loudly on 5xx instead of misclassifying a broken
proxy as the token lane; countInvestigationInvokes uses a precise
pathname matcher; readRrPhaseByName reuses helpers' exported execKube;
7 non-null RR assertions guarded; the vacuous statusRequests line and a
dead import removed), 2 waived as drifted-signature re-derivations of
dispositioned classes (proxy-401 retry fallthrough; the M-3
fixed-window absence proof). **Structural issue for the owner:** the
gate script regenerates review-context.md (decision-records index +
waivers) at 8430 chars, over ocr's 8000 hard limit — the script cannot
run until the index is shrunk, the limit raised, or the waivers
rendering slimmed (kubernaut-ocr-review-rules config decision).

**CodeRabbit round 14 (2026-12-22):** 2 findings on `6cba43b`, both
verified against source. (1) MAJOR — P-4 measured the CLIENT registry
cap, but the production host never passes `maxSessions` (ADR-014 §6
keeps the registry cap presentation-only; the backend's per-user cap
is the authority), so the cell would throw on any lane setting the
bound. **Owner disposition: HOLD P-4** (skip-marked citing ADR-014 §6,
mirroring the #397-held cells; body preserved). The capacity cell
re-opens when the console consumes KA's typed `max_sessions` error
(the §10.3 blocked-open mapping) — asserting the BACKEND error is the
only enforcement-honest observable (AC-2 / CC6.1 / ASVS V4).
(2) MINOR — M-4's close-path live-count check could pass vacuously
(a terminal flip alone drops the nav count); B's registry removal is
now proven independently at the registry-backed surfaces (seat +
popover carry neither B's case id nor its target), with the live
count demoted to supplementary evidence.

**CodeRabbit round 15 (2026-12-22, verification pass on round 14):**
the round-14 seat/popover absence proof was judged insufficient —
displaced panes render null, so absence from the presented surfaces
is not registry removal — and the round-14 edit carried a type error
(`statefulsetPvcFailureTarget()` object passed to a string
`includes`). Fixed by adding a REGISTRY-MEMBERSHIP PROBE to the
production wired branch (mirroring the seam-absent branch's
placeholder pattern): one aria-hidden, text-free, sr-only div per
registry pane carrying `data-session-placeholder` (paneId) and
`data-session-rr` (the handle-reported case id, absent until the
owner reports). Text-free by design — the pane label is the full
user prompt, and rendering it would duplicate every prompt into the
a11y tree and break unscoped getByText in the mock-lane e2e.
Harness: three driver helpers (expectRegistryPane / Absent / Count,
polled); M-4, M-5c, and the pane-S close cell each gained a polled
positive control before close and removal + survivor identity after.
Sibling sweep: those three are the only close-path cells (journey
spec has none). UT: POPOVER-074 (wired placeholders render alongside
owners, rr lands on handle report, close removes the pane's row and
keeps the survivor's); POPOVER-027 re-scoped to keep its seam-absent
discrimination (asserts no owner host renders). Two subagent
pre-push reviews (finding-grounded fresh-eyes + conformance/
second-order) closed at no actionable items; ui-core suite 2959
passed with coverage above floors.

**OCR round 16 (2026-12-22, owner-triggered confirming pass via the
fallback raw-OCR path — the gate script's 8000-char context limit
remains the structural blocker; a compact inline background carried
the disposition list):** 10 findings over the cumulative
`ad68484..ab41570` diff, NONE of which re-derived the
CodeRabbit-cleared items (P-4 hold, registry probe, M-4 removal
proof, P-2 recovery clicks). 7 fixed in-code: explicit
`test.setTimeout` worst-case budgets on M-1/M-4/M-5b/M-5c/M-7/M-10
and J-1..J-2 (latent on the live lane — the config default is
≥20min — but sibling-cell consistency is the discipline); the
POPOVER-074 survivor now reports its rrId before the close so the
removal assertion discriminates; M-10's audit match uses a substring
compare (the env persona name is data, never a regex source); J-5's
G5 check is scoped to pane B's target in the request bodies (a
global invoke delta cannot attribute a send to a pane); the
skip-allowlist gained its trailing newline. 1 waived as a
drifted-text re-derivation of the round-13 proxy-401
lane-reclassification class; 1 spurious ("no issue" comment the
reviewer self-flagged as a misfiled code_comment); 1 (the \u2014
escape readability note) noted as deliberate encoding.

The gate's escalation pattern — drifted-signature re-derivations of
these waived classes — is recorded as a known stateless-reviewer
artifact; the owner holds the --ack and the accept-as-floor decision.

**CodeRabbit round (2026-12-21/22, PR #400):** eight rounds, every
finding fixed with an inline receipt citing the pushed hash; three
threads source-verified by CodeRabbit itself; the M-6 parser was
corrected to mirror the client's SSE reader line for line. Residuals
recorded in JOURNEY_RECORD.md (sequential dispatch under the Rev 1
single-presenter rule; the SSE received-phase evidence limitation).

**Owner decision (2026-12-21, option A):** P-1..P-3 drive REAL MCP tool
dispatches (select_workflow / approve — the chat turn is A2A, so the
per-pane McpClient evidence must come from tool dispatches), on two new
MATRIX-ONLY fixtures (`console-e2e-339-p`/`-q`, statefulset class) so
executing workflows never heals the journey's a/b fixtures. P-1 proves
distinct per-pane Mcp-Session-Ids with no cross-RR leakage; P-2 severs
one pane's approval dispatch (session-scoped) and proves recovery +
sibling invariance; P-3 asserts the close-time `DELETE /mcp` scoped to
the disposed pane's session id and the sibling's subsequent successful
dispatch. **Residual recorded for #174:** under the Rev 1
single-presenter rule the P-cell dispatches are sequential, not
time-overlapping — genuine concurrent same-user MCP dispatch is a Rev 2
surface question.

**Owner ruling — M-10 ruling reversal (2026-12-24):** ruling D (2026-12-24,
API-side bearer denial) is superseded by the owner ruling of the same date.
Corpus: the #214 deny cell (`e2e/live/audit-lifecycle.spec.ts:669-770`, green
on this exact kind lane) proves reader-user DOES authenticate into the
console UI here — the upstream `demo_operator.go` default that grounded
ruling D does not hold on this lane — and the lane's oauth2-proxy validates
bearers against a DEX issuer, so a Keycloak-minted bearer would be rejected.
M-10 is the #214-precedent UI-login deny shape: fresh context, empty
storageState override, Keycloak login form, typed refusal, refusal-audit poll.
The spec was restored MECHANICALLY from main
(`git checkout origin/main -- e2e/live/two-context-interruption-matrix.spec.ts`),
not hand-reverted — the branch's ruling-D edits are discarded wholesale and
the cell is main's exact bytes (PR #400's harvested shape).

## 9. Confidence score

**0.72** — high. Grounded: the re-scope reads current main (3e3a282) directly
— ADR-014 Rev 1's binding rules, the `InvestigationChatHost` API surface, the
existing lane scripts and their self-tests, and the #174 §3–§6 contracts all
verified against source. Held below 0.8 because: the P-4 cap-observation
precondition (how a cap state reaches the console) is still open per
ADR-014 §6; the hold-list boundary depends on #389 strand 1 landing in its
currently-scoped shape; and the kubernaut pinning mechanism's exact override
surface must be confirmed against the lane workflow at implementation.

## 10. Open owner decisions

1. **Ratification of this re-scope** (blocking all implementation): the
   two-panes-of-one-frame journey shape, the §2 dispositions, the hold list,
   and the R-1 resolution as P-1..P-3 verification cells.
2. **Kubernaut ref pinning vs post-#2884 coordination** (§5.5) for
   qualification runs — recommendation: pin for reproducibility, re-run a
   confirmation pass after #2884 merges.
3. **P-4 wiring scope:** whether the blocked-open error-mapping (ADR-014 §6)
   lands inside this harness's production scope or stays presentation-only
   and out of the PR — recommendation: out; file as a #389 strand-2 sibling
   if the journey surfaces the need.

### First-run triage rulings (2027-01-01, on issuecomment-8274919934)

4. **RR terminal phase after cancelling a decision-pending session** —
   undefined contract territory; routed upstream as
   [kubernaut#2986](https://github.com/jordigilh/kubernaut/issues/2986)
   (the AA's in-flight `decision_expired` processing races the cancel
   path's session finalization; BR-ORCH-042 feeds on the resulting
   `Failed`). No harness workaround; per-cell isolation (fixtures v3)
   keeps each cell's teardown terminal below the breaker threshold while
   the upstream discussion runs.
5. **Approval-pickup watchdog disarm** (console #295 family:
   autonomous-fix's approval-gate step + the M-3 resubscribe) —
   console-side defect filed as
   [#529](https://github.com/jordigilh/kubernaut-console/issues/529);
   both cells ship skip-marked citing it (owner disposition B).
