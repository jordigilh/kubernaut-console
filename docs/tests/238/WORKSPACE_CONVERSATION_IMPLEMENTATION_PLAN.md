# Implementation Plan: #238 — investigations.workspace conversation surface (gated early landing)

Ephemeral plan for wiring the conversation surface of the
`investigations.workspace` route, cut from `origin/main` at `5bd9178`.
Direction decision (owner, this session): **gated early landing** — the
#236 pattern. The conversation wiring lands behind a runtime gate on a
qualified per-case scope source; until a qualified source is present at
runtime, the current honest not-live-ready note renders. #184 continues
to produce the qualification evidence in parallel.

## 1. Preflight findings (verified against the worktree at `5bd9178`)

| Question | Verified answer | Evidence |
| --- | --- | --- |
| What landed for #236? | The relationship-gated workspace screen: `WorkspaceView` in `investigations-page.tsx` renders the recorded session context only for a verified outcome; the conversation area is an explicit not-live-ready note; unverified/missing withhold everything; no host read ⇒ `NotLiveReadyScreen`. Renderer registered on `context.investigations.read`. | `packages/ui-core/src/console/investigations-page.tsx:542-578`; `screen-renderers.tsx:164`. |
| What is the acceptance checklist? | PR #264's `chat-parity-inventory.md`: 83 rows (67 GAP). F7 prescribes the mechanism: "Mount the owner above the route outlet (host level, alongside the kn-console-chat slot in ConsoleApp.tsx), scoped to the investigation per F2 — only the ChatPresenter is route-scoped and may unmount during navigation; no second chat is created." | `docs/design/console/chat-parity-inventory.md` §F. |
| Where does the conversation live today? | `KubernautChat` (App.tsx) mounts once behind `ErrorBoundary`; `ConsoleApp` keeps it mounted in the `kn-console-chat` slot, `hidden` on every non-chat route (D10/O02). Its tree is `ConfigContext > AuthContext > (Scoped|PageLifetime)ChatOwnerProvider > ChatPresenter`. | `KubernautChat.tsx:583-601`; `App.tsx:158-162`; `ConsoleApp.tsx:219-222`. |
| Can the presenter be route-scoped without disposing operational work? | Yes — by design. `ChatPresenter` is a pure view over the `ChatOwnerContext`: messages, draft (`input`), stream state, owner-held scroll-intent refs and the MCP client all live in the owner (`useChatOwner`); "Presentation may unmount while its owning provider remains mounted" (F7's own comment in source). A presenter remount is not cancellation. Exception: presenter-local mirroring refs (`previousRcaMessageIdRef`) reset on remount — see §4 swap tests. | `ChatContainer.tsx:58-180, 921-937`. |
| Does a runtime-observable "qualified scope source" exist? | **No.** The #184 session (asked directly, answered from the live lane): qualified today are persona login, real AF/MCP calls, SSE streaming, logout re-auth, terminal-RR semantics; NOT qualified: mid-session reload, restart, cross-tab fencing, no-replay. No per-case qualified-scope-source marker exists; candidates (`observeBackendIncarnation`, `lifecycle.isCurrent`, per-RR resolution flags) are page-scoped state, not a qualified scope source. | #184 lane session answer, this session; `KubernautChat.tsx:203-218`. |
| So what can the gate honestly bind to today? | Nothing — therefore the gate must be an explicit host-supplied contract that is **absent today**: the host (qualified identity/session owner, #168/#184) supplies a per-case binding only once its contract qualifies. Fail-closed by absence, exactly like every other host seam (`readInvestigations`, `workflowsRead`, …). | `ConsoleApp.tsx` host-seam pattern; issue #238 G1/G5 wording. |
| Second-chat risk? | The presenter may mount in the workspace while the slot presenter stays mounted-hidden. Guard: exactly one `ChatPresenter` mounted at any time, enforced by ONE shared predicate exported from `chat-surface.tsx` and consumed by both the slot and `WorkspaceView` (slot suppresses its presenter iff the same predicate says the workspace presents it — one implementation, one commit decision, divergence structurally impossible). Assertable: one presenter instance, one owner context instance, one McpClient (class-name counts are NOT the assertion — the phase surfaces also carry `kn-chat`). | `ChatContainer.tsx` owner/presenter split. |
| Chat gating the workspace must keep (D9) | The workspace conversation may only present within the chat's own verified phases (loading / auth-error / access-denied / access-error / ready). Non-ready phases render the same honest surfaces the chat slot shows today. | `KubernautChat.tsx:24, 528-581`; inventory D9. |
| Scope boundary from #236's plan | "The chat-owner files are other sessions' territory" was #236-scoped. #238 is the issue whose territory those files are; the restructure below is in scope here. No dock, no transcript store, no replay/resume, no RAR inside the conversation, no parameter editor. | issue #238 non-goals. |

## 2. Scope decisions

| Decision | Choice | Rationale |
| --- | --- | --- |
| Direction | Gated early landing (#236 pattern): wire the presentation path now, gate on a runtime-qualified per-case scope source; keep the honest note whenever the gate is closed | Owner decision this session, resolving the issue's open scope decision; #184 converges the gate from its side without a console reissue |
| Mechanism | **Presenter-swap, shared owner** (F7 verbatim): lift the chat's providers so the owner sits above the route outlet; the `ChatPresenter` becomes route-scoped — it mounts in the `kn-console-chat` slot on `/chat` and all non-workspace routes (hidden, as today) and in the workspace conversation region when the gate opens. Exactly one presenter mounted at any time. | Zero second owner/transport; owner state (draft, in-flight stream, scroll intent) survives presenter swaps by construction; F7 explicitly permits presenter unmount; avoids duplicating presenter code or faking a second conversation |
| Gate contract | New host seam: `workspaceConversation?: { resolveBinding(rrId: string): QualifiedConversationBinding \| undefined }`, threaded App → ConsoleApp → renderer context (`investigations.conversation`). `QualifiedConversationBinding = { rrId: string; scope: { source: string; principal: string; session: string; driver: string } }` — fail-closed validation: exact rrId match, non-empty strings, and the chat surface's own verified phase; never fabricated client-side. Host supplies nothing today ⇒ note everywhere; #184's qualified contract flips it without a console rewrite. | "Do not fake a scoped relationship" (G1/G5): qualification is host-owned, absence is honest; mirrors the host-seam discipline every other live screen uses |
| **Presentation predicate (loop-3 MAJOR-2)** | Two named pure functions in `chat-surface.tsx`, deliberately **not** one same-inputs predicate (the slot has no access to the workspace read outcome — it is `InvestigationsPage`-internal page state): `workspacePresentsConversation(route, verified, binding, surface)` — the full condition, consumed by `WorkspaceView`; and `slotSuppressesPresenter(route, binding, surface)` — the same condition **minus** the read input (a deliberate superset: when it suppresses, the workspace may still show the honest note). The asymmetry only ever fails toward **zero** presenters (an unverified read with a valid host binding shows the note in the region and nothing in the slot — tested), never toward two; divergence toward two presenters is structurally impossible because mounting is `WorkspaceView`'s decision alone and the slot's copy can only suppress more, never less. | One-input-symmetry was unimplementable (the slot would have to fabricate read state); the superset direction is the fail-closed one |
| **Presentation-binding rule (MAJOR-3)** | The binding must match the *live conversation*, not just the route: the presenter mounts only when the owner's live rrId equals the binding's rrId **or** the owner's conversation is empty (a fresh conversation started under the qualified binding). A binding for case B while the owner's live conversation belongs to case A fails closed to an honest line ("The workspace conversation is bound to a different case than this workspace") — never A's transcript under B's chrome (AC-6 / ASVS V4 cross-tenant presentation). The binding `scope` fields are validated (fail-closed) and held for #184's qualified contract; the console itself binds *presentation*, and scope binding is exactly what the qualified host asserts by supplying the binding. **Data source:** the conversation identity the rule consumes is exposed through the surface context itself — `ChatSurfaceContext.conversation = { rrId: string \| undefined; empty: boolean }`, populated by `KubernautChat`'s ready branch from the live owner (ui-core is one package; `WorkspaceView` never touches the module-internal `ChatOwnerContext`). | G5: "only bind conversation scope to the rrId through whatever per-case binding contract the qualified host provides" — a binding that does not correspond to the presented conversation is a faked relationship |
| Honest states preserved | Verified relationship + gate open + chat surface ready ⇒ presenter. Anything else (unverified/missing/denied, absent host contract, mismatched rrId, non-ready chat phase) ⇒ the current honest note/states, verbatim #236 guard | AC-6 / kubernaut#2763 Withheld branch; "no regression to #236 tests" |
| Lifecycle discipline | The presenter swap is render-only: no sends, no replays, no reconnects, no disposes on any route/relationship/gate change; sign-out and principal change fence through the chat's existing invalidation pipeline (which now also unmounts the workspace presenter via the surface phase) | Issue AC (hide/show + sign-out fencing); F6 sweep behavior stays attached to the owner wherever the presenter mounts |
| Host restructure | `KubernautChat` gains an optional `children` render: in **every** phase it renders `children` (so the console never unmounts on auth errors) and provides the new `ChatSurfaceContext` = `{ phase, Presenter?, Surface, conversation }` (full shape; `conversation` populated only in the ready phase by a small **bridge component inside the owner provider** — KubernautChat renders the provider and cannot read `ChatOwnerContext` itself; the context value is `useMemo`'d on `[phase, conversation.rrId, conversation.empty]` with stable `Presenter`/`Surface` refs, so owner re-renders like draft keystrokes never re-render surface consumers — the repo's existing identity-stability discipline; the bridge derives `conversation.rrId` from the owner's **`effectiveRrId`** (live-observed only, D2 provenance — never restored/RCA-derived ids) and `empty` from `messages.length === 0`; `matchesLiveConversation` with `conversation === undefined` (non-ready edges) never qualifies — fail-closed, covered by a unit case). `Presenter` is exposed only in the ready phase; `Surface` is the existing four phase surfaces (loading / auth-error / access-denied / access-error), extracted verbatim into `chat-surface.tsx` so the slot and any future consumer render the exact same phase DOM — in non-ready phases with children, the slot renders `Surface`, so the D9 phase surfaces never silently disappear. With no `children`, today's exact behavior is preserved (default slot `<ChatPresenter/>`). `ChatOwnerBoundary` carries a reset key on the approvals session generation, so a session change re-attempts the provider subtree with fresh children (an error-state boundary never re-renders on its own — without the reset, degraded children would keep a stale approvals snapshot past a session fence, loop-4 MINOR-2). | Keeps `packages/standalone` in control of composition; D9 phases render unchanged inside the slot; loop-3 MINOR-1 (population point + identity stability) is specified, not left to the implementer; loop-4 MINOR-2 (boundary reset key on the approvals session generation) is specified |
| **Chat slot contract (MAJOR-5)** | `ConsoleApp`'s existing `chat: ChatSlot` prop stays a plain-ReactNode path and keeps working exactly as today (the ~6 O01/O02 stub-slot tests and any other host pass a node; no surface context ⇒ render the node, hidden attr semantics unchanged). The surface-context path activates only when the host composes `ConsoleApp` as `KubernautChat` children (App.tsx then passes no `chat` node) — the slot then renders the context surface instead. The `(isChat \|\| isLanding) && !chat` session-surface branch (`ConsoleApp.tsx:223-231`, the N05 landing guard) is updated to consult one presence predicate — `no chat prop AND the slot has no renderable surface content` (no `Surface` and no `Presenter`: only when `KubernautChat` is absent or providing no surface at all) — so the children composition does not break `/chat` (a permanent "Preparing the console…" sibling) or the verified `/` landing (Overview must render with the presenter hidden), and a non-ready chat (`Surface` phase like auth-error) keeps today's exclusivity on `/chat` — the chat's own auth surface renders alone, no competing `LiveApprovalsSessionState` sibling (D14). Both paths render the phase surfaces; exactly one presenter may ever be mounted, and only one path is active per composition. | Behavior-preserving for every existing consumer; the composition change is opt-in at the host level; the N05/landing semantics survive both slot forms; the predicate keys on surface *content*, not presenter, per loop-3 MINOR-2 |
| **Error isolation (MAJOR-2)** | **Three** boundaries after the inversion: (1) App wraps the `ConsoleApp` children in their own `ErrorBoundary` *before* passing them to `KubernautChat` — a console crash cannot unmount the shared chat owner; (2) the slot render path (both prop and context forms) wraps the presenter/surface content in an `ErrorBoundary` — a presenter crash takes down the panel, not the console; (3) the owner/provider layer gets a **custom** boundary (`ChatOwnerBoundary` in `chat-surface.tsx` — explicitly not the stock fallback-replaces-children pattern) whose fallback re-renders the captured children element **plus** a degraded surface (error `Surface` with "Reload to retry" copy mirroring the existing storage-failure message at `KubernautChat.tsx:173`, and a surface context with no `Presenter`, so the slot shows the error surface instead of a presenter with a dead owner). This is safe because an owner/provider-layer crash originates *above* the children's own ErrB1 — re-rendering the children does not re-run the crashed providers and cannot loop — and it keeps the property that a chat-owner crash degrades the conversation to its error surface without white-screening the console. All three boundary behaviors get crash-isolation component tests. | `App.tsx:159-162` today wraps only the chat; the inversion must not let either side dispose the other (O02/F7), and the owner layer must not lose the boundary it has today — a plain boundary would take the console down with it (loop-3 MAJOR-1), so the custom re-render-children fallback is specified |
| **Presenter-in-workspace chrome (MAJOR-4, A24/B12 decision)** | Accepted as-is for this gated landing: the embedded header (logo, "Kubernaut Console" title, new-conversation, sign-out avatar) rides along with the single presenter — no presenter forks. A24 is satisfied by the presenter's own identity/sign-out surface (recorded as the accepted equivalent, embedded rather than shell-level); B12's sign-out navigation (`/oauth2/sign_out` mid-workspace) is accepted because it is byte-identical to today's /chat behavior. Layout is fixed, not forked: the workspace conversation region gets a dedicated container class with an explicit height context (the slot's `max-height:750px` sizing moves with the region), and the CSS documents the heading note (the presenter's `h1` is the conversation's own title, nested under the screen's heading). | Forking the presenter to strip its header would create the second-chat parity risk the hard gate forbids; suppression by CSS would hide sign-out. Recorded rather than silent |
| Composer parity | The full `ChatPresenter` tree — context bar, RCA/metrics, workflow cards, verification, thinking panel, composer, error surfaces — is the conversation surface. No per-row rebuild of the inventory: presenting the presenter IS parity for rows whose source components it contains; retiring rows (F1 legacy keys) stay retired; RELOCATED rows (approval decisions) stay in the review shell; the G3 projection gate stays as-is (raw thinking off by default) | The 2026-10-30 hard gate forbids a simplified conversation; a rebuild would create the second-chat anti-pattern the issue forbids |
| Ready-drawer copy | `screenReadinessReasons["investigations.workspace"]` updated: conversation surface lands behind the runtime gate; until a qualified per-case scope source is present at runtime the honest note renders (#238 gated landing) | Register discipline (#236 precedent) |

## 3. Files

New:
- `packages/ui-core/src/components/chat-surface.tsx` — the
  `ChatSurfaceContext` + `useChatSurface()` hook
  (`{ phase, Presenter?, Surface, conversation: { rrId, empty } }`),
  the extracted verbatim `ChatSurface` phase-surface component (the four
  `kn-chat--*` DOM blocks moved out of `KubernautChat`), the
  `QualifiedConversationBinding` type with its fail-closed validator
  (`matchesRoute`: rrId exact-match, populated fields), the
  `matchesLiveConversation` presentation-binding rule, the two exposed
  predicates — `workspacePresentsConversation(route, verified, binding,
  surface)` (WorkspaceView's mount condition) and
  `slotSuppressesPresenter(route, binding, surface)` (the read-free
  superset the slot consumes) — and the `ChatOwnerBoundary`
  custom error boundary (fallback: degraded surface context + error
  `Surface` + the captured children element). Exported via `index.ts`.

Modified:
- `packages/ui-core/src/components/KubernautChat.tsx` — optional
  `children`; render children in every phase inside a
  `ChatSurfaceContext.Provider`; ready phase wraps the owner/provider
  subtree in the `ChatOwnerBoundary` (custom fallback per §2) and then
  wraps the children in the existing providers (owner above the
  children); a small bridge component inside the owner provider
  (`ChatOwnerSurfaceBridge`) reads `ChatOwnerContext`, derives
  `conversation: { rrId, empty }` from the owner's **`effectiveRrId`**
  (live-observed only, D2 provenance) and `messages.length === 0`;
  `matchesLiveConversation` with `conversation === undefined` (non-ready
  edges) never qualifies (fail-closed, unit-covered); the context value is
  `useMemo`'d on
  `[phase, conversation.rrId, conversation.empty]` (stable
  `Presenter`/`Surface` refs — draft keystrokes never re-render surface
  consumers); the four inline phase surfaces move to `chat-surface.tsx`
  and render verbatim in both the children path (slot via context) and
  the children-less path — DOM and copy unchanged.
- `packages/standalone/src/App.tsx` — **the App-level verification gate
  survives the inversion** (N05): before verification App renders
  `<ConsoleApp/>` standalone — no `KubernautChat` ancestor, no `chat`
  node, surface context absent — so the existing
  `(isChat || isLanding) && !chat` guard renders the session surface
  with its sign-in path on `/` and `/chat`, and the Overview stays
  suppressed for an unverified visitor (an unverified session trusts no
  read). Once `snapshot.phase === "active"` flips `chatMounted`, App
  composes `ConsoleApp` (wrapped in its own `ErrorBoundary`) as
  `KubernautChat` children — the remount matches the existing
  session-key remount discipline (the unverified instance holds no live
  state; `ConsoleApp.tsx:247`). Pass **no** `chat` node and no
  conversation binding (honest absence today).
- `packages/standalone/src/console/ConsoleApp.tsx` — the chat slot keeps
  the plain `chat` prop path unchanged (stub-slot consumers unaffected);
  when no `chat` node is supplied, the slot renders the surface context
  (`Surface`/presenter) wrapped in an `ErrorBoundary` and suppressed
  exactly when `slotSuppressesPresenter` says the workspace may present
  it; the `(isChat || isLanding) && !chat` guard is updated to the
  content presence predicate (`!chat && no renderable surface content`)
  so `/chat` and the verified `/` landing keep their N05 semantics in
  both slot forms, with the non-ready phases keeping `/chat` exclusivity
  (D14); accept `workspaceConversation` and pass it through the renderer
  context's `investigations` entry; the slot's hidden-attr semantics
  preserved on every non-chat route.
- `packages/ui-core/src/console/investigations-page.tsx` —
  `WorkspaceView`'s Conversation section renders the surface
  `Presenter` iff the `workspacePresentsConversation` predicate holds:
  verified outcome ∧ ready surface phase ∧ validated binding (exact
  rrId) ∧ `matchesLiveConversation` (surface context's conversation
  identity: live rrId equals the binding's, or the conversation is
  empty); otherwise the current honest note, verbatim — plus a distinct
  honest line for the matched-route/mismatched-live-conversation case,
  naming the shell's Chat destination as where the live conversation
  (and its New-conversation affordance) actually is.
  The #236 note copy stays verbatim where the gate is simply closed.
- `packages/ui-core/src/console/screen-renderers.tsx` — thread the
  binding through the investigations context (type update only).
- `packages/ui-core/src/console/screen-content.ts` — readiness copy.
- `packages/ui-core/src/index.ts` — exports.
- `packages/standalone/src/index.css` — workspace conversation region
  container (emitted by `WorkspaceView` as
  `kn-inv-workspace-conversation`): explicit height context for the
  presenter — the slot's `max-width:820px / max-height:750px` sizing
  (currently `index.css:12-14`) carries into the region; commented
  heading note per the A24/B12 decision. (Chat-internal styles stay in
  `packages/ui-core/src/styles/kubernaut-chat.css`.)
- `e2e/console-foundation/investigations.production.spec.ts` — the
  honest-note runtime case (host supplies no binding) stays asserted and
  the verified-workspace assertions gain "no conversation surface"
  assertions; the note-copy assertion (line ~168) keeps passing because
  the WorkspaceView note stays verbatim.
- Docs: `implementation-readiness.md` (#238 amendment),
  `investigation-stage-4-matrix.md` live-seam paragraph,
  `chat-parity-inventory.md` (#238 rows annotated as the implementation
  lands: A24/B12 decision recorded as accepted-embedded), `CHANGELOG.md`.

Tests that must stay green (intent preserved; update only where the slot
contract legitimately widens, recording why):
- `ConsoleApp.test.tsx` stub-slot O01/O02 tests (plain `chat` prop path
  unchanged).
- `App.test.tsx` composition tests (IT-CONSOLE-168-003/004) — updated to
  the children composition while asserting the same outcomes (chat
  mounts only after App-level verification; slot fencing).
- All #236 workspace tests in `investigations-page.test.tsx`,
  `screen-renderers.investigations.test.tsx`,
  `investigations.production.spec.ts` — honest note verbatim.
- The full `KubernautChat.test.tsx` /
  `KubernautChat.integration.test.tsx` / session-derivation suites —
  children-less path must keep today's behavior byte-for-byte on the
  rendered surfaces.

## 4. Tests (pyramid: unit validates logic, component validates wiring and behavior, one mocked-browser lane)

Unit (`chat-surface.test.ts`):
- Binding validator: exact rrId match only; any empty/whitespace field
  fails closed; a binding for another rrId never qualifies the route.
- `matchesLiveConversation`: empty conversation qualifies (start under
  the binding); a live conversation whose rrId differs fails closed; a
  live conversation matching the binding rrId qualifies;
  `conversation === undefined` (non-ready edges) **never qualifies**
  (fail-closed, loop-4 NIT-3).

Component (KubernautChat + chat-surface):
- Ready phase with children: children render inside the providers; the
  surface exposes the Presenter and the conversation identity; **every**
  non-ready phase renders children with its existing `Surface` surface
  in the slot (all four phases asserted: loading / auth-error /
  access-denied / access-error — text and classes unchanged; the D9
  regression loop-1 MAJOR-1 named).
- No children: today's exact slot behavior (all four phase surfaces and
  the ready presenter — rendered DOM unchanged).
- Identity stability (loop-3 MINOR-1): typing in the composer does not
  re-render a `ChatSurfaceContext` consumer outside the presenter
  subtree (memoized context value `useMemo [phase, rrId, empty]`).
- Owner identity: one `ChatOwnerContext` instance and one `McpClient`
  across a presenter swap (chat route ↔ workspace) — asserted via owner
  instance identity, **not** `.kn-chat` class counts (the phase surfaces
  also carry `kn-chat`; loop-1 MAJOR-7).
- Slot routing (loop-2 MAJOR-1, loop-3 MINOR-2): children-composition on
  `/chat` with an active session renders the presenter and NO
  session-state sibling section; a verified `/` landing renders the
  Overview with the presenter hidden (N05 preserved in both slot forms);
  `/chat` while the surface is in a non-ready phase (auth-error) renders
  the chat's own `Surface` alone — no competing
  `LiveApprovalsSessionState` sibling (D14 exclusivity, today's
  behavior); **unverified visitor** (loop-4 MAJOR-1): on `/` and on
  `/chat` the session surface with its sign-in path renders — never the
  Overview and never any chat surface (App renders `ConsoleApp`
  standalone until `chatMounted` flips).
- Predicate superset (loop-3 MAJOR-2): an unverified workspace read
  with a valid host binding renders the honest note in the conversation
  region and NO presenter anywhere (zero, never two); the owner stays
  intact.

Component (investigations-page.test.tsx, `UT-CONSOLE-238-*` block):
- Verified + absent binding contract → not-live-ready note (verbatim
  #236 copy); zero chat components.
- Verified + binding whose rrId differs from the route → fail closed to
  the note (never a cross-case binding).
- Verified + valid binding but the surface's conversation identity is a
  different live case (driven through `ChatSurfaceContext.conversation`)
  → the distinct honest line; the presenter does NOT mount (cross-case
  presentation, AC-6 / ASVS V4).
- Verified + valid binding + conversation identity matches (or empty) +
  surface ready → presenter mounts in the workspace conversation region;
  `slotSuppressesPresenter` keeps the slot presenter from mounting;
  exactly one presenter instance DOM-wide.
- Gate closes (relationship turns unverified, or binding withdrawn, or
  surface leaves ready phase) → presenter unmounts to the honest note;
  the owner survives (a draft set before closing is still present when
  the gate reopens) — drafts and in-flight state never survive *across*
  principals, only within the page lifetime.
- Route change before/while the workspace presenter mounts: no send, no
  cancel, no reconnect (mock transport counters unchanged across
  chat↔workspace↔case navigation).
- `signout-started` on the workspace route: existing #236 fence state +
  the conversation surface leaves (phase-driven); no resend on return.
- Presenter-swap state preservation (MINOR-6): after a chat↔workspace
  swap, no spurious RCA re-anchor fires (the presenter-local
  `previousRcaMessageIdRef` resets; the test pins owner-stable behavior:
  the restored view does not jump to the RCA anchor when the user had
  scrolled); and focus is not stolen from the composer by a gate/phase
  transition while on the workspace route (E8 composition).
- All #236 workspace tests unchanged and green (regression bar).

Component (crash isolation, MAJOR-2):
- A console screen that throws does not unmount the chat owner (the
  owner context instance survives; the in-flight stream is not
  cancelled) — ErrB1.
- A presenter that throws does not unmount the console children — ErrB2.
- An owner/provider layer that throws degrades via `ChatOwnerBoundary`:
  the error `Surface` renders ("Reload to retry") **and** the captured
  children re-mount fresh (screens fail closed through their normal
  reads; the slot shows the error surface, no presenter) — ErrB3,
  loop-3 MAJOR-1.

Renderer (`screen-renderers.investigations.test.tsx`):
- Binding threads through the investigations context; no read service ⇒
  `NotLiveReadyScreen` regardless of a binding (screen is still
  relationship-gated first).

Mocked e2e (production lane):
- Verified workspace with no host binding (today's real runtime): the
  honest note renders; nothing else changed on the route.
- Whole existing investigations_production spec stays green.

Coverage: ≥90% of changed lines (whole-file discipline on KubernautChat,
ChatContainer-touching files, investigations-page, chat-surface),
measured with the existing vitest coverage run; prefer higher only where
a business case exists (gate fail-closed branches). No coverage-only
tests: every case names its behavior (verified-only presentation, no
cross-case binding, no resend on navigation, fenced sign-out, one-chat
invariant) and its control objective — FedRAMP AC-6 (least privilege /
withholding), AC-12 (session control — sign-out/principal fencing),
SOC 2 CC6.1 (logical security boundaries), CC6.3 (access review /
fail-closed authorization), OWASP ASVS V4 (access control — no
cross-tenant binding, fail closed) and V14 (availability of the honest
degraded state; no crash on gate transitions).

## 5. Sequence

1. `chat-surface` module + unit tests.
2. `KubernautChat` children/provider restructure + component tests
   (behavior-preserving default slot).
3. ConsoleApp/App composition (surface-context slot) + investigations
   binding plumbing + WorkspaceView gate + component tests.
4. Renderer/context tests, readiness copy, docs amendments.
5. e2e assertions; `pnpm test`, `pnpm lint`, `pnpm build`, mocked e2e
   lanes (console-foundation + console-production).
6. Adversarial CodeRabbit-style review subagent loop (grounded in the
   checkout source), address, repeat until no new addressable findings.
7. PR to main referencing #238 (docs: gated-landing decision recorded);
   watch CI pipeline + CodeRabbit comments to closure.

Note on tooling: the Engram MCP route is unavailable inside this
worktree session (namespace dropped after the session move; the worktree
AGENTS.md prescribes local reads for this case). Reviews are grounded in
the worktree checkout directly; Engram's issue/corpus recall was used for
triage before the move and will be re-checked before the PR.

## 7. Plan-review disposition

**Loop 1** (verdict NEEDS CHANGES — 4 major + 3 minor, all addressed):
(1) MAJOR-1: the surface context now carries `{ phase, Presenter?,
Surface }` with the four phase surfaces extracted verbatim so non-ready
phases render children AND their D9 surface; the §2/§3 phase wording is
reconciled (context in every phase). (2) MAJOR-2: two independent
ErrorBoundaries specified (console children wrapped before entering
`KubernautChat`; slot content wrapped in both slot paths) plus
crash-isolation tests. (3) MAJOR-3: presentation-binding rule added —
the presenter mounts only when the binding's rrId matches the owner's
live rrId or the owner's conversation is empty; otherwise a distinct
honest line (option (a), testable today). (4) MAJOR-4: A24/B12 accepted
as embedded (recorded decision, not silence); CSS/height task added. (5)
MINOR-5: the plain `chat`-prop slot path is preserved verbatim for
stub-slot consumers; `App.test.tsx` composition tests listed with
intent-preserving updates; the `chat`-prop contradiction resolved (the
surface path activates only when the host composes children). (6)
MINOR-6: preflight overstatement corrected (owner-held state except
presenter-local mirroring refs); swap scroll-re-anchor and composer-focus
tests added. (7) MINOR-7: the one-chat assertion now pins owner-context
and McpClient instance identity, not `.kn-chat` counts.

**Loop 2** (verdict NEEDS CHANGES — 2 new majors from the loop-1 fixes,
1 underspecified seam, 2 nits; all addressed): (1) loop-2 MAJOR-1: the
`(isChat || isLanding) && !chat` guard now consults one presence
predicate so the children composition cannot break `/chat` or the
verified N05 landing; slot-routing tests added. (2) loop-2 MAJOR-2: the
conversation identity (`{ rrId, empty }`) is exposed through
`ChatSurfaceContext` — the mismatch tests have a real seam, and
`WorkspaceView` never touches the module-internal owner context.
(3) loop-2 MINOR-3: a third boundary wraps the owner/provider subtree
with an error-`Surface` fallback (the layer App's boundary covers today)
plus its test. (4) loop-2 MINOR-4: one shared `presentsConversation`
predicate is consumed by both the slot and `WorkspaceView` — suppression
and mounting cannot diverge. (5) loop-2 NIT-5: preflight row 7 no longer
claims a `.kn-chat` count; the CSS target is named
(`packages/standalone/src/index.css`, region class
`kn-inv-workspace-conversation`).

**Loop 3** (verdict NEEDS CHANGES — 2 majors from the loop-2 fixes
themselves, 2 minors, 1 nit; all addressed): (1) loop-3 MAJOR-1: the
boundary-3 claim is corrected — the children are *inside* the
owner/provider subtree, so a plain boundary would take the console down;
the plan now specifies the custom `ChatOwnerBoundary` whose fallback
re-renders the captured children plus a degraded surface (safe: the
crash originates above the children's own ErrB1). (2) loop-3 MAJOR-2:
the shared same-inputs predicate is unimplementable (the slot cannot see
the workspace read outcome); replaced by the two-predicate superset —
`slotSuppressesPresenter` fails toward zero presenters, mounting stays
`WorkspaceView`'s decision alone; the unverified-read + valid-binding
zero-presenter case is tested. (3) loop-3 MINOR-1: the conversation
identity's population point (bridge component inside the owner provider)
and `useMemo [phase, rrId, empty]` identity stability are specified,
with a keystroke-isolation test. (4) loop-3 MINOR-2: the presence
predicate keys on renderable surface **content**, not presenter — a
non-ready chat keeps `/chat` exclusivity (D14) with its own auth surface
and no `LiveApprovalsSessionState` sibling; tested. (5) loop-3 NIT-3:
the §2 host-restructure row carries the full context shape.

**Loop 4** (verdict NEEDS CHANGES — 1 major (the last structural hole),
1 minor, 3 nits; all addressed): (1) loop-4 MAJOR-1: the App-level
verification gate survives the inversion — before verification App
renders `ConsoleApp` standalone (no `KubernautChat` ancestor; the
existing guard renders the session surface with its sign-in path; the
Overview stays suppressed), and the children composition flips in at
`chatMounted`; unverified-visitor tests added for `/` and `/chat`.
(2) loop-4 MINOR-2: `ChatOwnerBoundary` resets on the approvals session
generation so degraded children never hold a stale snapshot past a
session fence. (3) NIT-3: `conversation === undefined` never qualifies —
unit case pinned. (4) NIT-4: the bridge names `effectiveRrId` (D2
provenance, never restored ids). (5) NIT-5: the stale single-predicate
name in §3 replaced with `workspacePresentsConversation`. Reviewer
precisions folded in: boundary-3 fallback children remount fresh and
fail closed through their normal reads; the mismatch honest line names
the Chat destination.

## 6. Confidence

**0.76.** The mechanism is prescribed verbatim by the accepted
F7/owner-presenter architecture and the presenter-swap is non-destructive
at owner level; the gate follows the established host-seam + fail-closed
pattern with a direct precedent (#236). Loop-1 review sharpened the
design: phase surfaces extracted, error isolation specified, the
presentation-binding rule closes the cross-case hole, and the plain-slot
path is preserved for stub consumers. Residual risks: (a) `KubernautChat`
is the #190-qualified production path with a large test suite — the
children restructure must keep every existing test's subject intact;
(b) the binding contract shape is a best-effort guess at what #184's
qualified host will supply — mitigated by an opaque, fail-closed
validator and host ownership of qualification; (c) in the
children-composition host, the slot presenter unmounts during a gated
workspace visit (replacing always-mounted-hidden) — owner-level
invariants are tested, and reviewers may still push back on the
path-dependent slot behavior; (d) the production-parity bar
(2026-10-30 hard gate) is satisfied *by presenting the presenter* with
the A24/B12 embedded-header decision recorded; a reviewer must confirm
no GAP row is delegated unintentionally.

## 8. Implementation-review disposition (adversarial loop, post-implementation)

**Loop 1** (verdict APPROVE — 4 addressable minors, 3 opinion nits; all
addressed):
1. MINOR-1: a host passing BOTH a plain chat node AND children composition
   could get two presenters — the workspace binding is now withdrawn
   whenever `chat != null` (`ConsoleApp.tsx`), so the region always fails
   closed behind a slotted node.
2. MINOR-2: the promised-but-missing tests landed — presenter-swap quiet
   move (no scroll anchoring, no focus theft; IT-133), gate dynamics
   (binding withdrawal mid-visit: the draft survives, one presenter,
   IT-134; surface drops out of ready: presenter leaves the region,
   UT-142), ErrB1 wiring (console crash keeps the owner surface, K-E02)
   and ErrB2 (presenter crash caught by the slot boundary, UT-141), and
   the access-denied/access-error children phases (K06/K07).
3. MINOR-3: the promised docs landed — chat-parity-inventory A24/B12/F7
   annotations (accepted-embedded decision recorded; F7 marked
   implemented-as-specified) and the stage-4 matrix live-seam paragraph.
4. MINOR-4: the one-presenter assertions no longer count `.kn-chat`
   class names — IT-131 asserts one live composer plus surface-context
   VALUE identity across the swap (one owner), per loop-1 MAJOR-7.
5. NIT-6 (opinion, adopted because fail-closed is the module's contract):
   `ChatSurface phase="ready"` without a presenter now degrades to an
   honest "conversation surface is inconsistent — reload to retry"
   surface instead of an eternal "Authenticating…".
6. NIT-7 (opinion, adopted as documentation): the redundant `verified`
   prop is kept deliberately — a comment explains it keeps the predicate
   complete against future withheld-branch refactors.
7. NIT-5 (opinion, recorded not adopted): the intended console remount on
   mid-session chat phase transitions is documented in KubernautChat with
   the session-remount rationale.

**Loop 2** (verdict NEEDS CHANGES — 1 major, 1 minor, 1 hygiene nit; all
addressed): (1) loop-2 MAJOR-1: the region presenter in
`WorkspaceConversationArea` had no ErrorBoundary — a presenter crash in
the workspace would have propagated to the console-children boundary and
unmounted the whole shell, inverting the ErrB2 panel-not-console
contract for exactly the new mounting position; the region presenter is
now wrapped in the exported `ErrorBoundary` and UT-CONSOLE-238-151
proves the workspace session context survives a crashing presenter.
(2) loop-2 MINOR-2: IT-133's comment overclaimed — the quiet-move proof
is RCA-less by construction (the transport mock delivers no RCA-bearing
messages); the comment and this disposition now record the honest bound:
RCA-present re-anchor after a presenter remount is unproven under the
current mock. (3) loop-2 NIT-3: the accidentally-deleted
`packages/standalone/tsconfig.tsbuildinfo` is restored to its main
state (no unrelated diff noise in this PR).

## 9. CodeRabbit post-merge-gate review disposition (PR #292)

**Loop 1 (full review, 1 major + 4 minors; all addressed):**
1. MAJOR (transcript lineage): a conversation can investigate case A and
   then case B without a "New conversation" reset; matching only the
   latest live rrId would present A's retained messages under B's
   workspace. Fix: the conversation snapshot now carries the transcript's
   live-case lineage (`rrIds`), and `matchesLiveConversation` requires
   EVERY live rrId in the retained history to equal the binding's case —
   mixed-case transcripts never present under either case
   (UT-CONSOLE-238-115b); the canonical chat history is never cleared.
2. Minor (malformed binding): a binding without a `scope` object threw a
   `TypeError` during render from the slot predicate (outside the slot
   boundary — whole-console crash). `bindingQualifiesRoute` now fails
   closed on missing/null scope (UT-238-B01c).
3. Minor (first-send window): a fresh conversation's first send flips
   `empty` before the live rrId resolves, closing the gate mid-send and
   vanishing the transcript. Fix: a transcript with NO live case yet
   (fresh, first-send window, or case-less Q&A) has no case-scoped
   content that can leak and presents; once a case engages, the lineage
   rule (finding 1) applies (UT-238-115c; the distinct
   bound-to-a-different-case line now triggers only on actual other-case
   content).
4. Minor (transient Presenter exposure): a provider/backendUrl swap left
   `phase === "ready"` with an unbound owner, exposing a Presenter that
   throws against the slot boundary ("ChatPresenter requires
   ChatOwnerProvider", plus a telemetry beacon). Fix: the surface's
   Presenter and reported phase are gated on the full owner-ready
   condition (phase ∧ lifecycle ∧ verified source match); the transient
   reports the loading surface, same as the children-less path
   (UT-238-K08).
5. Minor (activation claim): the readiness amendment, matrix paragraph
   and CHANGELOG said the qualified contract flips the gate "with no
   console reissue" — the standalone host wires no `workspaceConversation`
   input, so flipping the deployed gate also needs host-side wiring and a
   release. All three docs corrected: "no console reissue" now applies
   only to hosts already supplying the seam's input.

**CI loop 1 (standalone e2e failure, post-CodeRabbit-fix push):** the
lineage fix called `owner.isLiveRrId` — destructured from
`useChatWithSession` but never returned by `useChatOwner`. TypeScript
should have flagged it, but Turbo served a stale cached green build
locally; CI built fresh and the e2e (mocked A2A through the real App)
crashed the owner layer at the first populated transcript, caught by the
new `ChatOwnerBoundary` ("The conversation surface failed"). All
component suites missed it because no test streamed a populated
rrId-bearing message through the real owner (the empty-conversation path
short-circuits before touching `isLiveRrId`). Fixes: (1) `isLiveRrId`
exposed on the owner's returned shape alongside `effectiveRrId` and
`restoredRrIds`; (2) IT-CONSOLE-238-161 streams a real
`investigation_summary` artifact through the mock transport and asserts
the lineage path stays alive (fails on the pre-fix code via the boundary
degradation); (3) local validation now force-rebuilds (`pnpm build
--force`) before pushing. Full local CI mirror re-run green: build,
unit/component/IT suites, lint, design check, bundle size, standalone
(11), accessibility (10), foundation (66), production (87) e2e.

**CodeRabbit disposition (post-review):** the five PR #292 review threads
are dispositioned in
[CODERABBIT_DISPOSITION_PLAN.md](CODERABBIT_DISPOSITION_PLAN.md) —
per-finding action records, the exact reply bodies, and the thread-resolve
record.
