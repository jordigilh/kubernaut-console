# Implementation Plan: #373 — e2e + a11y + /chat cutover (layer F of the #358 split)

> Re-scope plan **v3** (2026-12-18) for PR #376, drafted against merged main
> `b83f27e` after #382 (panel + popover host) closed #370. This file is the
> working plan of record, versioned in git with the code it governs; the
> ratification record is the issue #373 comment (7859451734). **Status:
> frozen — awaiting maintainer approval of v3. No implementation until
> approved.** Draft head `5db0b44` (verbatim extraction from
> `origin/feat-358-multi-pane-chat@9783392`) is a spec for what retires, not
> a code carry. Supersedes plan copies 7828361855 (v1), 7859324003 (v2),
> 7859382726 (v3 PR-comment copy).

## 0. Bounding (owner directives, standing)

- Merge-LAST, dead-but-tested contract: nothing but #373 retires `/chat`;
  the 404-on-`/chat` state never lands in an intermediate PR. No rollback,
  no dual mode, no feature flag (owner reassessment 2026-12-17).
- All extraction is verbatim from `9783392` where carried; the panel +
  popover runtime is merged main's (#382), never reimplemented here.
- coderabbit-review-loop discipline: findings are spec, verify against
  current code, empirical probes, receipts quoting pushed hashes, never
  resolve threads without owner authorization, never force-push, never
  merge — the owner merges.
- Owner-dispositioned, never re-flagged in reviews: the breaking
  `retargetKeys` contract from #379 (conversation id REQUIRED on key
  change); the unfenced-deletion residual is owner-accepted wontfix
  (#380, receipt jordigilh/kubernaut-console#379 issuecomment 7824553218).

## 1. What survives from the original cutover scope (carried near-verbatim, reword only)

1. **`routes.ts` /chat retirement + hard-404 test cells.** `"chat"` stays
   out of the `ConsoleScreenId` union; hard-404 per the #233 precedent (no
   alias, no silent redirect). Only rationale comments change: "the dock is
   the chat surface on every screen" → "the investigation panel + single
   popover are the console's chat surface" (ADR-014 Rev 1 impact wording).
2. **`ConsoleApp.tsx` /chat removals.** Header Chat link removal,
   `'Console chat'` routeLabel removal, the `/chat` preventScroll
   focus-exception simplification, the landing session-surface logic (slot
   semantics per §3.4).
3. **e2e cells whose only change is /chat-page removal:** `chat-history`,
   `chat-memory`, `logout`, `standalone` intent cells — carried after the
   §3.5 helper retarget.

## 2. Verified preflight (against main `b83f27e`, 2026-12-18)

- **#382 seam:** `InvestigationChatHostProvider`
  (`InvestigationChatHost.tsx:131`) renders `ChatPopover` **internally**
  (`:870`); exports `useInvestigationChatHost()` (`:917`),
  `ChatSurfacePanelSeat` (`:929`), programmatic
  `openSession`/`popOut`/`openPanel`/`liveCounts` (`:542`, `:779`).
- **Presenter wiring:** `chat-surface-chat-container-wiring.ts` supplies
  `chatContainerPresenter` (`ChatPresenter` + `PaneChatOwnerHost`, typed
  assignment) and states the barrel has no consumer "until #373 lands the
  provider/seat/types together."
- **Legacy seam still on main (to be deleted, not rebased):**
  `workspacePresentsConversation` / `slotSuppressesPresenter` /
  `ChatOwnerSurfaceBridge` (`chat-surface.tsx:251/:274/:369`), barrel
  exports (`index.ts:25-42`), consumed by `KubernautChat.tsx:9/:608/:612`
  and `WorkspaceConversationArea` (`investigations-page.tsx:607`).
- **Selectors shipped by main:** `.kn-chat-popover-body`/`-titlebar`/`-rr`/
  `-phase-pill`/`-sheet-handle` (`ChatPopover.test.tsx`), plus
  `.kn-chat-panel-seat`, `.kn-chat-more-live`, `data-testid=popover-rr`.
- **CSS already shipped:** `investigation-chat-surface.css` through
  `package.json:24` and `standalone/src/index.css:11`.
- **screen-contracts already Rev 1:** main's `shell.investigation-dock`
  section is the panel+popover text (landed via #379); mockups
  `navigation-investigation.html` + `investigation-panel-popover-rev1.html`
  merged in #384.
- **mcp-client:** the draft's only delta (eager `DELETE /mcp` in
  `McpClient.dispose()`, ADR-014 §7 finding 6) is **already on main**
  (landed with #377, `3e39001`; `mcp-client.ts:369-394`) — corrects the
  fact-check review's "main does NOT have." Main's file has since diverged
  (#385's 4981715904/4982606535/4982606538 envelope validation).
- **e2e/live/local-auth.setup.ts:47** waits on the dropped dock FAB
  ("New investigation" button); comment `:31-34` cites the dock FAB.

## 3. Rebuild + dispositions against the Rev 1 seam

1. **Host wiring — ONE provider mount + ONE seat.** The cutover wiring is
   one `InvestigationChatHostProvider` at the app root (popover included,
   persisting over every screen) plus one `ChatSurfacePanelSeat` in the
   investigation workspace — NOT "panel mount + popover host" as two mount
   sites. The draft's two `InvestigationDockProvider` sites
   (`KubernautChat.tsx:637`, `:686`) are rewritten to this shape.
2. **Legacy-seam removals (die under Rev 1 rule 7).** Delete, don't
   rebase: `ChatOwnerSurfaceBridge`, `slotSuppressesPresenter`,
   `workspacePresentsConversation` — exports, `KubernautChat` usage, the
   workspace presenter routing, and the dependent test files
   (`KubernautChat.composition.integration.test.tsx:87/:113`) rewritten
   with them. Nothing new may consume the seam after the cutover.
3. **Barrel.** Drop the draft's dead `InvestigationDockProvider` /
   `useInvestigationDock` export hunk (broken by construction). ADD the
   exports main deliberately withheld: host provider, seat,
   `useInvestigationChatHost` types, `chatContainerPresenter` wiring.
4. **Ready-phase presenter slot.** ConsoleApp's D9 slot keeps only
   non-ready phase surfaces; in ready the tri-state presenter is consumed
   via `chatContainerPresenter` — never re-derived.
5. **e2e selector retarget (ADR-014 Rev 1 amendment's 14 rules).** Target
   main's `.kn-chat-*` family. Rewrite the shared `openInvestigationPane`
   helper (7 files) panel-first (open the investigation route, assert the
   panel composer; no `.kn-dock-entry` wait; ≤699px branch becomes the
   mobile bottom sheet, superseding "no composer ≤699px"); the
   `accessibility.spec.ts` focus walk (`kn-dock-resize`/`kn-dock-fab` →
   titlebar/collapse-to-titlebar controls, rule 8 targets); the
   `a11y-device-matrix` geometry walk (`kn-dock-overlay`/`-pane` →
   popover stacking z 70 under in-pane modals z 100, rule 12). Only
   self-owned name: the `kn-inv-open-in-dock` successor — proposed
   `kn-inv-open-panel`, decided at implementation.
6. **`e2e/live/local-auth.setup.ts` — rewrite, not carry.** Retarget the
   verification wait and comment to the Rev 1 surface (panel seat /
   popover affordance on the landing route).
7. **`screen-contracts.md` — draft hunk dropped.** Main already has the
   Rev 1 shell section. Remaining: point `investigations.workspace`'s
   visual authority at the #384 mockups; retire the row's "not-live-ready
   note until the scoped chat-owner contract exists" clause.
8. **`mcp-client.ts` — drop-at-rebase, receipted.** Main's file taken
   wholesale; the draft's +136 test cells are re-run against it, not
   carried blind.
9. **Dock-css hunks — dropped.** Main already ships
   `investigation-chat-surface.css` through exactly those files.

## 4. Boundary (all three v1 questions resolved by main)

Popover mount ownership = provider-internal (settled by #382);
`investigations-page.tsx` = solely #373 (#370 closed, nothing pending);
selector names = main's, except the open-in-panel affordance.

## 5. Standing contract facts carried into execution

- #358 item-4 amendment visibility before merge — Rev 1 **rule 7** wording:
  panel XOR popover, exactly one chat surface and one `role="log"`, the log
  moves with the presenter, the mounted route owns it.
- #379-receipted consumer findings: `=== false` `clearConversationSnapshot`
  comparison + stream-arms mock returning `false`; sign-out enforces the
  outgoing-session fence and closes the popover with its session
  (Rev 1 rule 13); ChatContainer 2-arg derivation + drawer binding.
- Gates: ui-core coverage ≥90% changed lines and ≥90% branches (target
  ≥90.06% local), UT-/IT-CONSOLE- prefixes, control objectives pinned
  (FedRAMP AU-2/AU-3, AC-12, OWASP ASVS V4/V5.1, WCAG), no synthetic
  coverage tests, eslint clean, design check n/a (no mockup changes).
- Kept e2e pitfalls: animation-settle before axe; `blur()` reset after
  popover teardown; page-memory mock-user reload restores NO pane (open a
  fresh pane before composer assertions); one `pagehide` → one keepalive
  POST per armed RR.
- Rev 2 non-goals excluded: multiple windows, decision controls inside the
  detached window, bell/switcher beyond the rule-10 count, window position
  persistence, window resizing.

## 6. Run sequence (post-approval)

1. Rebase `feat-358-f-cutover` onto `b83f27e`.
2. Execute §1 carries + §3 rebuilds/dispositions.
3. Re-verify gates (coverage, eslint, CI, design check n/a).
4. Undraft; the owner merges.

## 7. Open owner decisions

1. **Approval of plan v3** (this document; content identical to issue #373
   comment 7859451734 — only the canonical home moved to this file).
2. The `kn-inv-open-in-dock` successor name (`kn-inv-open-panel`
   proposed) — decided at implementation unless the owner pre-empts.

## 9. Execution record (2026-12-18, working session)

Executed per this plan with the TDD order T0 → unit(T2+T3+T4+T1) → T5 → T6 → T7 → T8. Deviations and additions, each grounded in a defect the plan rounds surfaced or in verified runtime behavior:

- **D4b (pendingRouteAttach survives route-away + last-wins supersede-close).** The ratified v5 clearing list said route-change-away clears the record; executing the round-3 stranding scenario showed that leaves a fresh session invisible at its own workspace on return. The record now survives route-away (the stay-at-route class) and clears on session close or any rrId report (handover same-route, cross-case guard otherwise). A repeat workspace open replaces the record (last-wins) and CLOSES the superseded session when it is PROVABLY an empty duplicate — SIX-field guard: no rrId, no phase, not streaming, no agent text, never restored, NO USER-SENT CONTENT (round-6/7 MAJORs tightened three→five→six; `PaneOwnerHandle.hasUserContent` is the round-7 projection). **Residual for owner ratification:** a typed-unsent DRAFT in the superseded composer is not visible to the host and is discarded with the session.
- **Committed-open effect.** openSession's resolve tick can run before React commits the descriptor (the boolean's own carried semantics note), so the window claim / seat attach is processed by a committed-descriptors effect (records open attempts; processes once observable; refused opens prune after 2s).
- **ChatPopover suppression (T7) covers both "Open panel →" sites** (actions row AND the needs-decision banner) — a case-less session has no route; a pane-id navigation would hard-404.
- **The e2e helper (T8) stubs the remediation-cases list read** in the mock lanes so the live list screen (the rule-1 entry's home) renders; the fixture-fallback path carries no live affordance by design. Live lanes keep their real reads. `local-auth.setup.ts` waits on the console nav's Investigations link (the retired FAB wait went with the dock).
- **ChatSurfaceValue carries only the D9 phase contract** (no Presenter/conversation) — the retired fields' retirement cells live in chat-surface.test/KubernautChat.children.test; the ErrB2 region-crash class is structurally unreachable.
- **ChatPopover escape-hatch edge (round-6 NIT, closed round 7):** a case-less session that somehow reaches a decision phase shows the needs-decision banner with no "Open panel →" (suppressed — no route exists). Arguably unreachable (decisions come from case-bound workflows); the operator's exit is "Return to case", with the rule-4 decision-epoch reclaim as the recovery path. Recorded rather than code-fixed.
- **Committed-open prune edge (round-6 NIT):** an open whose commit takes >2s is pruned with refused opens — the session lands backgrounded with the rule-3/10 recovery paths. Documented rather than retried; the resolve tick's own bounded retry semantics stay unchanged.
- **Fence-ghost inertness pinned (round-6 NIT):** the sign-out fence's per-descriptor session-closed dispatches can transiently reclaim a dying id into the window STATE; IT-CONSOLE-POPOVER-051 pins that no window ever RENDERS during a fence (the !surfaceFenced guard + provider remount).
- **Routes/console surface gate parity:** ui-core vitest **2813 tests** (2811 passed + 2 skipped; main baseline 2788 passed) and standalone 140 green at the final head; eslint 0 errors both packages (2 set-state-in-effect warnings on touched files, pattern-consistent with the host's existing effects); `tsc -b` shows ZERO new-error FILES vs the main baseline (the error COUNT is also below it — 24x vs 251 baseline — with the baseline classes being the package's pre-existing test-file typing debt, not this PR's).

## 10. Round-8 record (CodeRabbit-loop sync, 2026-12-19)

The CodeRabbit bot's findings on the undrafted head (7 comments) were independently verified by review round 8 and ALL addressed in the follow-up commits, with cells:

- **BLOCKER (tsc, investigations-page.test.tsx:982-983):** the last two-arg `surfaceValue` call removed; the restored-lineage cell now pins the structural guarantee (the region never adopts a transcript); zero new-error files vs main verified.
- **MAJOR (last-wins post-resolution):** the `mountedPaneId` resolution order is now pending-attach FIRST (while the operator's latest open is unresolved), then by-rrId taking the NEWEST match (manual reverse scan — the tsconfig lib predates findLast). Cell IT-CONSOLE-POPOVER-052. **Residual (round-9, owner-ratified D4b semantics applied honestly):** a superseded session WITH content deterministically loses the seat at its own route while the newest is unresolved and the raw gate blocks the window — no Rev 1 recovery until a liveness-change reclaim (window, once per cycle), the newest session closing (reclaim), or a new open; it stays rule-10-counted.
- **MAJOR (cross-case mid-open attach):** `rawAtOpen` is captured at `openSession` ENTRY (before the key-derivation await); a route change mid-open attaches nothing (the session stays backgrounded with the rule-3/10 recovery paths). Cell IT-CONSOLE-POPOVER-053.
- **MINOR (per-route attach records):** `pendingRouteAttach` is now a route-keyed map — a second route's open never strands the first route's unresolved session. Cell IT-CONSOLE-POPOVER-054.
- **MINOR (list-only entry):** `NewInvestigationAffordance` renders only on `investigations.list` (a case-less open on the case/workspace screens would strand — no seat, raw-gated window).
- **MINOR (auth-setup wait):** `local-auth.setup.ts` waits on the landing route's Overview heading — a VERIFIED-only signal (the N05 gate renders the session surface pre-verification; the shell nav links render in both states).
- The earlier round-8 e2e findings (focus-walk wrap, rule-6 card receipt, FAB-attached removals, causal-chain keyboard access) are receipted in the round-7 fix commit messages and §9 above.




**0.86** — high. Grounded: every carry/rebuild claim above was verified
against `b83f27e` (file:line receipts in §2), including the two
review-refining facts (main already carries the mcp-client dispose delta;
main already carries the Rev 1 screen-contracts section). Held below 0.9
because the e2e retarget's breadth (7 helper files + 2 a11y suites) and
the legacy-seam deletion's blast radius across main's own test files are
sized but not yet executed; the popover's a11y cells (dialog semantics,
rule-8 focus targets) are new authoring, not carries.
