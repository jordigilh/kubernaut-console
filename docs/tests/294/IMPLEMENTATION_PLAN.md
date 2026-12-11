# Implementation Plan: Issue #294 — Retire the legacy chat path per ADR-011

## Preflight findings (verified against this worktree, branch `refactor/delete-legacy-chat-path`)

| Question | Finding | Evidence |
| --- | --- | --- |
| Gate | OPEN by recorded project-owner ruling (2026-12-10, issue #238 closed; decision record: https://github.com/jordigilh/kubernaut-console/issues/294#issuecomment-7623032648; owner-confirmed 2026-12-11: https://github.com/jordigilh/kubernaut-console/issues/294#issuecomment-7623538810): #238/PR #292 landed the shared owner/presenter and the #294 dependency is recorded satisfied. Distinct runtime state, not this gate: the standalone host has not wired its `workspaceConversation` binding input (readiness §#238), so `investigations.workspace` renders the honest not-live note there until host wiring + a console release; the mounted `/chat` conversation is the production surface either way and is untouched by #294. | ChatContainer.tsx owner split; App.tsx #238 children composition; issues #294/#238; implementation-readiness.md §#238 |
| What is "legacy"? | Exactly three seams: (a) the public `ChatContainer` standalone entry (`<ChatOwnerProvider><ChatPresenter/></ChatOwnerProvider>`), where `ChatOwnerProvider` = `useChatOwner()` with **no** session; (b) the public no-argument `useChat()` = `useChatWithSession()` with no session — the no-session mode persists to the five tab-global `sessionStorage` keys; (c) `clearConsoleSessionState()` — the key-sweep including the `App.tsx` startup `clearUnboundState()`. | `ChatContainer.tsx:1021,1453`; `useChat.ts:212-323,1228`; `session-state.ts:87-102`; `App.tsx:14-22` |
| What is production and must NOT change? | `KubernautChat` → (`Scoped`\|`PageLifetime`)`ChatOwnerProvider` → `useChatOwner(session, history)` → `useChatWithSession(session, integration)` → `ChatPresenter`. Persistence: #167 scoped `chat-history-store` only; conversation state via the in-memory `PageChatSession` seam (`page-chat-session.ts`). | `KubernautChat.tsx:599-662`; `ChatContainer.tsx:1027-1132` |
| Do production owners touch the tab-global keys? | No. The #170 `PageChatSession` is an in-memory `Map` keyed by string *names* that happen to reuse the legacy constant names (`CONSOLE_CONTEXT_KEY`, `PHASE_KEY`, `WORKFLOW_RESOLVED_KEY`) — never `sessionStorage`. | `page-chat-session.ts:13-31`; `session-state.ts` |
| External consumers of the removed exports? | None in-repo beyond the ones listed below (ADR-007 removed plugin-ocm/plugin-backspace; ADR-011 notes the break must be announced). `packages/standalone/src/App.js` is an unreferenced stale compiled artifact that mounts `ChatContainer` — delete it. | repo-wide grep; `main.tsx` imports `./App` (`.tsx`) |
| Live e2e legacy seeding | `e2e/live/helpers.ts` `openConsole` seeds `kubernaut-console-context` — inert since #170 (production owner never reads sessionStorage) and its comment is stale; remove the seeding. | `helpers.ts:64-71` |

## Decisions

| # | Decision | Rationale |
| --- | --- | --- |
| D1 | Make `session` required on `useChatWithSession(session: PageChatSession, history?)` and `useChatOwner(session: PageChatSession, history?)`; delete the no-session code paths entirely (storage defaults `?? sessionStorage`, event-contextId capture, `resetContext` storage fallback, `clearHistory` legacy branch, `canSendMessage` `!session \|\|`). | The no-session mode IS the legacy path; making the session seam mandatory makes the legacy persistence unrepresentable rather than merely unused. |
| D2 | Delete `loadMessages`/`saveMessages` (and the `saveMessages` persist-effect call); initial messages come from the #167 `restored` snapshot only. Keep `loadContextId`/`savePendingContext` etc. but *only* over the required session seam — these now key the in-memory `Map`, never `sessionStorage`. | Writing messages into the in-memory page session was already dead weight for production (nothing reads it back); restoring is the #167 store's job. |
| D3 | Delete `useChat`, `ChatContainer`, `ChatOwnerProvider`, `clearConsoleSessionState`, `clearSessionState`, and the `CONSOLE_MESSAGES_KEY`/`CONSOLE_CONTEXT_KEY`/`CONSOLE_PENDING_CONTEXT_KEY` exports. `page-chat-session.ts` replaces the retired constant with its own conversation-id slot name (`CONVERSATION_ID_SLOT`, exported as an owner/test seam mirroring `session-state.ts`'s contract) and `useChat.ts` likewise exports `PENDING_CONTEXT_SLOT` for the session-seam tests. `loadPersistedPhase`/`savePersistedPhase`/`loadWorkflowResolvedIds`/`markWorkflowResolved`/`isWorkflowResolved` stay, with the storage seam required (`storage: ChatStorage`, no default) — they latch per-owner state on the page session seam (D5 of parity inventory). | The five tab-global keys then have no reader or writer anywhere (acceptance #2). The phase/workflow latches are production behavior (banner-phase suppression, retry gating) and must be preserved. |
| D4 | Delete the `clearConsoleSessionState()` calls in `KubernautChat.tsx` (invalidate cleanup + retry gate) and the startup sweep in `packages/standalone/src/App.tsx` (including the `storageReady` gate). The #167 scoped-history sweeps and retry gate remain untouched. | The sweep existed solely so "unbound legacy state cannot bind to a newly verified principal" (#168/#170) *while writers remained*. With no reader or writer, the principal-binding hazard is structurally gone (fail-closed isolation by absence). |
| D5 | Mount-point swap for the affected suites: `<ChatContainer />` → `<PageLifetimeChatOwnerProvider><ChatPresenter /></PageLifetimeChatOwnerProvider>`; `renderHook(() => useChat())` → `renderHook(() => useChatWithSession(createPageChatSession()))` via a per-file helper that keeps one session per mounted hook (`useState(() => createPageChatSession())`, matching the production owner). Business assertions (streams, phases, approvals, cancel, fencing) stay identical — the owner machinery is the same code. Legacy-specific persistence assertions retire or convert to session-seam assertions. | Keeps the pyramid intact and the coverage on business behavior instead of deleting suites wholesale. Control objective preserved: session isolation (FedRAMP AC/OWASP ASVS 3.4.1-adjacent) remains asserted by the untouched/b kept tests that prove seeded legacy state never surfaces. |
| D6 | Storybook `ChatContainer.stories.tsx` keeps `Empty`/`WithError` but mounts the production owner; the `CancellableInvestigation` story (legacy seeded sessionStorage presented as a live stream) is deleted. `visual.spec.ts` story IDs are preserved (file/story names unchanged). | "No fixture presented as live" acceptance. |
| D7 | E2E: `chat-memory.spec.ts` and `chat-history.spec.ts` already assert fail-closed isolation (seeded legacy keys never surface, never touched) — unchanged. `chat-memory.production.spec.ts` flips from "startup clears the seeded key" (sweep deleted) to "seeded keys are neither read nor written; legacy transcript never renders". `e2e/live/helpers.ts` seeding removed. | Assertion matches the new invariant (no reader/writer) with the same security meaning. |

## Files (production)

1. `packages/ui-core/src/hooks/useChat.ts` — D1/D2; remove `useChat`, legacy plumbing, `clearConsoleSessionState` import.
2. `packages/ui-core/src/components/ChatContainer.tsx` — delete `ChatOwnerProvider` + `ChatContainer`; require session in `useChatOwner`; `session?.storage` → `session.storage`.
3. `packages/ui-core/src/lib/session-state.ts` — D3.
4. `packages/ui-core/src/lib/page-chat-session.ts` — private conversation-id slot name; drop `CONSOLE_CONTEXT_KEY` import.
5. `packages/ui-core/src/components/KubernautChat.tsx` — D4.
6. `packages/ui-core/src/index.ts` — remove `ChatContainer`, `useChat`, `clearConsoleSessionState` exports.
7. `packages/standalone/src/App.tsx` — D4 (startup sweep + `storageReady`).
8. `packages/standalone/src/App.js` — delete (stale compiled legacy entry, unreferenced).
9. `packages/ui-core/src/components/ChatContainer.stories.tsx` — D6.
10. `e2e/live/helpers.ts` — remove inert legacy seeding.

## Files (tests) — pyramid-preserving

- Mount/hook swaps (D5): `ChatContainer.integration.test.tsx`, `ChatContainer.status-stream.test.tsx`, `ChatContainer.auth.test.tsx`, `ChatOwner.test.tsx`, `useChat.test.ts`, `useChat.integration.test.ts`, `useChat.session.test.ts` (assertions move to the session seam), `useChat.memory.test.ts` (starts as a legacy-never-read proof), `ChatOwner.memory.test.tsx` (same), `session-state.test.ts`, `session-state.memory.test.ts`, `packages/standalone/src/App.test.tsx` (sweep tests retire; assert legacy keys are never written).
- Rewrite: `ChatContainer.session.test.tsx` (ADR-008 pending-context/context-rotation behavior asserted at behavior + session-seam level, not tab-global keys).
- Verify unchanged (already production-only): `ChatOwner.history.test.tsx`, `KubernaitChat.*` tests minus their legacy-sweep assertions, `chat-surface.test.tsx`, `chat-history-store.test.ts` (legacy-untouched assertions stay).
- E2E: `chat-memory.production.spec.ts` per D7.

## Docs

- `docs/design/console/chat-parity-inventory.md` — F1 retiring row recorded as retired (#294).
- `docs/design/console/implementation-readiness.md` — register entry.
- `docs/design/console/investigation-stage-4-matrix.md` — "existing public ChatContainer retains" statements updated to the retired state.
- `CHANGELOG.md` — removal entry (announces the `@kubernaut/ui-core` breaking change per ADR-011).

## Acceptance checks

- [ ] Grep clean: `ChatOwnerProvider\b` legacy export, no-argument `useChat`, `clearConsoleSessionState`, and the five key names absent from production code and written/asserted-as-live nowhere.
- [ ] `pnpm build --force`(make target), all vitest suites ≥90% on touched packages, lint, both mocked Playwright lanes (`playwright.console-foundation.config.ts`, `playwright.console-production.config.ts`) green.
- [ ] Adversarial review loop (CodeRabbit-style subagent, Engram-grounded) until no new addressable findings.
