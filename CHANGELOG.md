# Changelog

All notable changes to Kubernaut Demo Console are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Removed
- **PatternFly chat stack (#271, after the production-parity gate closed):**
  the last PatternFly surface in the app is gone. Stage 1 ruled the parity
  gate closed on #271: the `investigations.workspace` conversation and the
  `/chat` slot mount the **same** shared `ChatPresenter` over the same
  single conversation (#238/#292, #308), so every displayed interaction has
  an accepted replacement by identity; `screen-inventory.json` now records
  the closed gate. Removed: `@patternfly/chatbot` (production usage was
  already zero — only the pf6 spike tests imported it, and those are
  deleted), `@patternfly/react-core`, `@patternfly/react-icons`,
  `@patternfly/react-styles` from `packages/ui-core` and the root, the
  app-wide `base.css` imports (`packages/ui-core/src/index.css`,
  `packages/standalone/src/index.css`), the vendored PF dark-theme token
  block in `kubernaut-chat.css`, and the `@patternfly` vite extern. The
  in-chat cards (`RCACard`, `WorkflowCards`, `VerificationTimer`,
  `ApprovalCard`) and `ErrorBoundary` now render `kn-` primitives themed
  through the paired `--kn-chat-*`/foundation tokens in both shell themes
  (the crash fallback's rules live in `styles/error-boundary.css`, which the
  public styles entry, the documented shell entry and the standalone app all
  load) —
  DOM semantics, ARIA, data-testids, countdown/latch/guard logic and all
  `UT-CONSOLE-*` contracts unchanged; the bare-control audit the issue
  asked for is covered by the existing `theme-contrast.css.test.ts` pins
  plus the `E2E-CONSOLE-175` qualification matrix (keyboard/zoom/VKB/axe
  contrast in both themes), rerun against the replacement chat. No PF
  default is one regression away from reappearing: a control without an
  explicit rule now falls back to the UA palette inside `color-scheme`
  scopes, and every operator-read control carries a token rule.

### Changed
- **outcomes.verification route-key redesign (#322):** the verification/outcome
  console surface is re-keyed from the assessment id
  (`/verifications/:assessmentId`, retired with no alias and no redirect — it
  hard-404s per the #233/N05 fail-closed precedent) to the execution key of the
  delivered contract: `/executions/:executionId/verification`, mirroring
  `GET /api/v1/console/executions/{executionID}/verification` (kubernaut#2766,
  which resolves execution → RemediationRequest → EffectivenessAssessment by
  recorded references only; neither the served record set nor the executions
  list exposes an assessment-id key). The screen is live through the #319
  executions context: it renders the separately qualified
  lifecycle/application/assessment/effectiveness/signal/recovery states with
  honest fail-closed states, exact-identity binding, the auth-lifecycle
  signout fence and revalidate semantics, and the no-merge/no-aggregation rule
  (nil-DS surfaces via missing_fields; a DS degradation reads partial and may
  carry a non-null score; the browser computes no total); the execution detail
  screen links to it and back. Screen inventory, screen contracts, readiness
  copy and the fixture console are aligned to the execution key.

### Removed
- **Legacy standalone chat path (#294, per
  [ADR-011](docs/adr/011-legacy-chat-path-deprecation.md)):** the deprecated
  legacy interactive chat entry points and their persistence were deleted —
  a **breaking change** for external consumers of `@kubernaut/ui-core`.
  Removed: the public `ChatContainer` standalone component and its legacy
  no-session `ChatOwnerProvider`; the public no-argument `useChat` hook;
  the tab-global `sessionStorage` keys (`kubernaut-console-messages`,
  `kubernaut-console-context`, `kubernaut-pending-context`,
  `kubernaut-console-phase`, `kubernaut-console-workflow-resolved`) and all
  their readers/writers; the `clearConsoleSessionState` sweep including the
  once-per-document startup clear in the standalone `App`. No reader or
  writer of the retired keys remains; residual data in them is never bound
  to a fresh owner (fail-closed isolation, asserted by unit and mocked-e2e
  tests). No in-repo consumers remained (ADR-007 removed the plugin
  packages). **No behavior change for the production path:** the
  `KubernautChat` → page-lifetime/scoped owner → `ChatPresenter` pipeline,
  the #167 scoped browser-owned history and the #238 workspace conversation
  seam are unchanged; per-owner phase/workflow latches moved to in-memory
  session-seam slots with identical behavior.

### Added
- **Workspace conversation surface (#238, gated early landing):** the
  `investigations.workspace` route can now present the interactive
  conversation through the existing chat's shared owner/presenter — no
  second chat. The chat's owner mounts above the console children (F7:
  only the presenter is route-scoped); the presenter moves between the
  `/chat` slot and the workspace conversation region through one
  render-only swap that never sends, cancels, reconnects or disposes
  operational work, and drafts survive the move within the page
  lifetime. Presentation is gated on the host's **qualified per-case
  scope binding** (the new `workspaceConversation` host seam, #168/#184):
  absent binding, mismatched rrId, a non-ready chat surface or a live
  conversation bound to another case all fail closed to the honest
  #236 note or a distinct honest line. Today's host supplies no binding —
  every deployment keeps rendering the honest not-live-ready note until
  the qualified host contract (#184) supplies one: opening the gate in
  the deployed console additionally requires wiring the binding input in
  the standalone host (`App.tsx`) and a release; hosts already supplying
  `workspaceConversation` need no console-side change. The `/chat` slot keeps the
  chat's own D9 phase surfaces in every non-ready phase; the App-level
  verification gate and N05 landing semantics are preserved; sign-out
  and principal fences route through the chat's existing pipeline.
- **Console Overview landing route (N05, route switch):** `/` is now the
  post-login landing route and mounts the operational Overview composed in
  #171; the chat has its own destination at `/chat`, still reachable in one
  interaction from the shell header on every route. The chat's
  auth/transport/session pipeline is unchanged: it stays mounted and hidden
  across route changes (no second transport, no iframe). Before the first
  successful verification, the landing route renders the session surface
  with its sign-in path — never the Overview with data. After a verified
  session is later fenced (e.g. a cross-tab sign-out), the chat stays
  mounted and the Overview withdraws its rows through the existing
  session fence. Browser Back/Forward and direct links keep exact-match
  semantics.
- **Console Overview screen (#171, composition design):** the `/overview`
  production route now mounts a purpose-built operational Overview screen
  that composes the existing qualified per-surface reads — no new overview
  API (a dedicated endpoint was rejected as duplicate/derivable,
  kubernaut#2813 closed not-planned; the fleet-dashboard epic kubernaut#857
  is deprecated). The recorded-work tile consumes the kubernaut#2763
  case-list read through the same host-injected investigations service the
  `/investigations` screens use, including its service-level auth fence and
  a tile-level cross-tab sign-out subscription that withdraws rendered rows
  immediately. Rows render verbatim with provenance and not-recorded
  markers; the loaded page is never a total; case links are exact-identity
  only; no counts, KPI or fleet-health claims. Without a host service the
  honest not-live-ready state renders. `notifyAuthLifecycleChanged` /
  `subscribeAuthLifecycleNotifications` are now exported for hosts.

### Changed
- **Breaking (console routes, N05 landing switch):** the pre-N05 `/overview`
  path is retired and now fails closed with the honest route-not-found
  screen — no alias, no redirect (the #233 no-silent-redirect precedent).
  `/` is the one canonical Overview destination; the chat lives at `/chat`.
  Update bookmarks accordingly.
- **Chat surface paired light/dark theming (#270):** `.kn-chat` now defines
  paired theme token blocks (light defaults, an OS-preference dark fallback,
  and `.kn-foundation[data-theme]` overrides that let the shell theme win
  over the OS preference, approval-console precedent), replacing the
  hardcoded light palette — the dark shell no longer renders a light chat
  panel. In-chat PatternFly cards (RCA, workflows) follow the theme through
  PF's own dark token palette scoped to the dark chat (removed with #271).
  Sub-AA light pairs fixed in passing: the error banner, markdown
  headings/links/CTA and reasoning label moved to the deep accent; the dim
  ink used by timestamps and placeholders now meets 4.5:1. `E2E-CONSOLE-
  175-030` now seeds a mock conversation so bubbles, thinking panel and
  cards are contrast-measured in both themes, closing the #175 scope limit
  recorded in `docs/tests/175/TEST_PLAN.md`.
- **Chat inline-style tokenization (#293):** the three chat surfaces whose
  colors lived in TSX inline styles — out of reach of #270's CSS-only
  cascade for literals — now read paired `--kn-chat-*` theme tokens, so
  they follow the shell's light/dark theme like the rest of the chat. The
  connection-loss status banners render on the theme-invariant teal header
  where their old bare colors were sub-AA in *both* themes
  (`#fef08a` 3.89:1, `#fecaca` 3.13:1 on `#00838F`); they render as small
  status pills whose warning/danger ink meets WCAG 1.4.3 AA in both themes
  (6.37/5.91:1 light, 9.09/8.48:1 dark). `role="status"` is unchanged and
  the reconnecting banners still pulse every 2s — but on a new decorative
  glow-ring keyframe (`kn-status-pill-pulse`, paired
  `--kn-chat-status-warning-glow` token) instead of the opacity-based
  `kn-pulse`: CSS opacity at its 0.5 keyframe composites pill text and
  background onto the teal header, dropping mid-cycle contrast to
  ~3.07:1, so the AA values now hold through the entire animation cycle
  (CodeRabbit review finding). ThinkingPanel's typing dots, elapsed time and
  tool-call code read `--kn-chat-accent-strong`/`--kn-chat-text-dim`
  (dot ink ≥4.5:1 non-text target, dim ink ≥4.9:1 on every surface,
  including standalone Storybook renders that previously fell back to the
  legacy 2.45:1 dim value). The investigation-context copy popover reads
  the themed surface/ink/edge tokens plus a new paired
  `--kn-chat-tooltip-shadow` (the old fixed 15% shadow is invisible on the
  dark canvas), letting #270's `--kn-text-primary` CSS pin be removed.
  Banners and popover are unreachable by the E2E-CONSOLE-175-030 gate
  without behavior fixtures, so their token wiring is pinned at unit tier
  (`theme-contrast.css.test.ts`); the gate keeps proving the token
  machinery and the thinking panel rendered in both themes. Control
  objectives: FedRAMP AC-6/AC-12 presentation adjuncts (Section 508),
  SOC 2 CC6.1, OWASP ASVS V14.1 — scoped engineering evidence, not a
  certification.
- **Breaking (console reads, #263 / DD-AF-022 v2 / kubernaut#2796):** local-mode
  managed-resources and policy-scope reads no longer send `cluster_id=local` —
  the parameter is omitted entirely (the hub cluster has no name). `cluster_id`
  is optional on `ResourcesRequest`/`PolicyScopeRequest`; absent or empty means
  the hub. Sending `cluster_id=local` now gets ordinary fleet routing and fails
  closed server-side if no fleet cluster named `local` exists. Fleet-mode reads
  keep CRD-derived cluster IDs unchanged. Fail-closed semantics preserved in
  both directions: an unknown cluster never silently becomes local, and an
  absent `cluster_id` never silently becomes a named cluster.

### Added
- SLSA Build Level 3 provenance for release images, generated by an isolated same-repo reusable workflow instead of the self-attested inline SLSA L1-2 step (#74)
- `@kubernaut/ui-core` shared component library with PatternFly 6
- Phase indicator with live elapsed timer above input area
- Real-time status stream via SSE (`/a2a/status`) with reconnection and idle timeout
- Session persistence across page refreshes (sessionStorage)
- Investigation context bar (RR ID, cluster, severity)
- Approval card with countdown timer, RBAC denial display, and state persistence
- Workflow cards with alignment verdicts and target divergence display
- Verification timer with progress arc
- Query intent gating — remediation UX hidden for read-only queries
- Monotonic phase progression (`maxChatPhase`) preventing stale status regression
- E2E test suite (Playwright): standalone, accessibility, visual regression
- Visual regression baselines stored in OCI registry
- Storybook component stories for all major UI components
- pnpm + Turborepo monorepo orchestration
- CI workflows: build, test, E2E, visual regression, standalone image
- Helm chart for standalone deployment with OAuth2 Proxy and nginx
- Verification activity log with live step events (#1427)
- MCP-direct workflow selection (bypasses A2A for deterministic actions)
- Verification step types and event handling in useChat
- Integration tests for RR context extraction (IT-CONSOLE-STATUS-META-001–004)
- Skip-nav link for keyboard accessibility
- ARIA labels on WelcomeState suggestion chips
- VerificationTimer accepts server-provided `startedAt` timestamp
- Comprehensive documentation: architecture, deployment, integration guide, development guide
- RAR-scoped review-evidence side panel in the approvals review shell: typed, per-field-nullable mapping of the frozen kubernaut#2761 contract v1.0.1 read (`kubernaut_list_approval_request_evidence`) with honest per-branch read states, SI-10 cursor discipline, deduped continuation off the server's `next_cursor`, a no-progress loop guard, and retry affordances that keep loaded rows; evidence display never gates Approve/Reject, and the live surface fails closed through the normal read-error classification until kubernaut#2761 deploys (#274, #275)

### Changed
- Migrated from single Vite SPA to monorepo workspace structure
- Replaced Tailwind CSS with PatternFly 6 design tokens in ui-core
- Upgraded to React 19, TypeScript 6, Vite 8
- Moved all shared code from `src/` to `packages/ui-core/src/`
- VerificationTimer uses server timestamps instead of component mount time

### Removed
- `ExecutionStep` interface and `executionSteps`/`executionComplete` fields (replaced by phase-based banner)
- Standalone Helm chart (`chart/`) — redundant with, and had drifted from, kubernaut-operator's and kubernaut's own chart's console deployment (#62). Production deploys use one of those two paths instead; see `docs/deployment.md`.

### Fixed
- Approval decisions forward the server-issued reviewed-content `review_token` verbatim; a missing binding is never sent and a stale/missing-token denial now surfaces as a required re-read instead of an unresolved decision (kubernaut#2760, #2783)
- Crash fallback styles moved to `styles/error-boundary.css` so the public `@kubernaut/ui-core/styles` entry and the documented `console-foundation.css` entry both reach them (#271 review)
- Crash fallback paints its themed surface, restores the app font and stays in flow inside the shell instead of a `100dvh` overflow (#271 review)
- Verification countdown, `aria-valuenow` and progress width clamp to their declared range under backward clock skew (#271 review)
- Approval and escalation reason fields and the composer carry a 3:1 input border in both themes (`--kn-chat-input-border`) instead of the 1.19:1/1.75:1 frame border (#271 review)
- Long unbreakable workflow names wrap inside the card title instead of overflowing (#271 review)
- Chat surfaces declare the `border-box` model the stylesheet assumes, so Storybook and bare embedders match production geometry — the reason fields and the composer wrapper now size like production (the text field 36px tall instead of 50px, the composer 54px instead of 66px); `<button>` elements were already border-box through the UA sheet (#271 review)
- Investigation timer not clearing on new session start
- Phase indicator regression from stale status stream data
- Status stream reconnection flashing before initial connection
- Approval countdown freeze on submit
- Auto-scroll to bottom on message submit
- MCP tool call retry on 404 (stale session recovery)
- MCP session initialization: send notifications/initialized without JSON-RPC id field
- Add verification_step to StatusUpdateEvent type union
- Fix MCP promise type mismatch

## [1.6.0-rc10] - 2026-09-07

This release restores 1:1 version alignment with the upstream Kubernaut
release. The upstream Helm chart uses a single image tag for all components,
so the console image is published with the same `1.6.0-rc10` tag as the
upstream images.

### Changed
- Console release and image tags now match the corresponding upstream
  `kubernaut` and `kubernaut-operator` release tags.

## [1.1.0] - 2026-08-26

**Versioning change**: starting with this release, kubernaut-console version
numbers are no longer kept 1:1 with the kubernaut/kubernaut-operator release
they ship alongside (v1.0.0 through v1.5.7 were). The console now uses its
own independent semver line, with compatible upstream ranges documented in
[README.md § Compatibility](README.md#compatibility) — a new console version
is only cut when console-side changes actually require one, rather than on
every upstream version bump. `release/v1.5` (and future `release/vX.Y`
branches) remain available for the rare case where a fix must diverge
per-upstream-line.

### Changed
- **Rescoped to standalone console only.** `plugin-ocm` and `plugin-backstage` are not under active development and have been removed from the repo; ADR-007 (Multi-Platform Plugin Architecture) is marked Superseded. The production-readiness audit's plugin-ocm/plugin-backstage findings were preserved in a Deferred-Scope appendix in case these integrations are revisited (#103)
- CI (`pnpm test` / `turbo run test`) now always runs with `--coverage`, so the ≥80% coverage threshold configured in `vitest.config.ts` is actually enforced instead of silently skipped; also fixed a glob bug that had been counting Storybook `.stories.tsx` files against the coverage denominator (#89, #104)

### Fixed
- FedRAMP Moderate / OWASP ASVS 5.0 L3 production-readiness audit (`docs/audit/PRODUCTION-READINESS-FEDRAMP-ASVS.md`) surfaced and closed the following:
  - `isInvestigationSummary()` was dead code — `useChat.ts` never validated the shape of server-sent SSE/A2A payloads before use (#90)
  - `sse-reader.ts`'s internal buffer had no size cap, so a misbehaving/hostile upstream that never terminated an SSE frame could grow it unbounded (#93)
  - Closed untested error/edge branches in `mcp-client.ts` and `a2a-status-client.ts` (session-id reuse, token auth, malformed/empty JSON, SSE parsing edge cases, tool-error fallbacks) (#96)
  - `ErrorBoundary` now has a single, tested error-disclosure policy: raw error text in dev, a generic message plus a correlation ID in production, instead of inconsistent per-call-site behavior (#97, #99)
- Interactive workflow sessions no longer misreport `no_matching_workflows` (#87)

## [1.5.7] - 2026-08-16

Content-identical re-release of v1.5.6 (same commit) under a new version
number, cut so the operator team can bundle it alongside upstream
kubernaut v1.5.7. No source changes -- see [1.5.6] below for the actual
content of this release.

## [1.5.6] - 2026-08-06

### Fixed
- Distinguish permission-denied from bad-request errors in the approval card (#58)
- `AgentBubble` rendered nothing on RCA-shaped fallback payloads instead of showing a fallback message (#51)
- "New conversation" now guarantees a fresh backend session instead of potentially reusing a stale one (#45)
- Show an error message when an MCP tool call fails on a timed-out RR instead of hanging silently (#28)
- Align resource display with upstream Kind/Name format (#27)
- Force phase to `decision` on `AwaitingApproval` and auto-scroll to the approval card (#25)
- GA readiness audit cleanup: docs, CI, chart, and dependency fixes (#26)

## [0.5.12] - 2026-06-15

### Added
- Workflow selection UX with countdown timer and confirmation
- RCA output formatting with structured causal chain parsing
- "No action needed" / "Escalate" escape hatches shown immediately after RCA
- Investigation context banner populated early from RR metadata
- Stabilization window countdown timer (VerificationTimer component)

### Fixed
- Authentication: use X-Forwarded-Access-Token from oauth2-proxy
- Suppress "ALERT: unknown" in investigation banner
- MCP session lifecycle (initialize + notifications/initialized before tools/call)
- Parse SSE-wrapped responses from MCP endpoint

## [0.5.11] - 2026-06-13

### Added
- Inline escalation input (replace modal with rose-toned expand input)
- Always-reserve banner height for zero layout shift
- Escape hatches when no workflows found

### Fixed
- Input focus styling across multiple CSS layer ordering issues
- ThinkingPanel double outline
- Status banner namespace parsing
- Phase set to 'investigation' when stream starts

## [0.5.10] - 2026-06-13

### Added
- CI security hardening: decouple build from scan, reduce Trivy to CRITICAL only
- Escalation tests and namespace type additions

### Fixed
- Modal centering, +New icon replacement, error clear on reset
- Escalation modal replaced with inline expand input

## [0.5.9] - 2026-06-12

### Added
- MCP approval flow (kubernaut_approve, kubernaut_complete_no_action)
- XSS sanitization with rehype-sanitize
- Accessible modals with focus trap
- Session audit events (AC-2, AU-2 compliance)
- Nginx gzip, cache headers, healthz endpoint
- Idle timeout for SSE stream
- ErrorBoundary with telemetry

### Fixed
- Null guard for payload.rca
- Font size normalization
- SSE reconnection error banner suppression
- Approval button swap and disable on click

[Unreleased]: https://github.com/jordigilh/kubernaut-console/compare/v1.6.0-rc10...HEAD
[1.6.0-rc10]: https://github.com/jordigilh/kubernaut-console/compare/v1.1.0...v1.6.0-rc10
[1.1.0]: https://github.com/jordigilh/kubernaut-console/compare/v1.5.7...v1.1.0
[1.5.7]: https://github.com/jordigilh/kubernaut-console/compare/v1.5.6...v1.5.7
[1.5.6]: https://github.com/jordigilh/kubernaut-console/compare/v0.5.13...v1.5.6
[0.5.12]: https://github.com/jordigilh/kubernaut-console/compare/v0.5.11...v0.5.12
[0.5.11]: https://github.com/jordigilh/kubernaut-demo-console/compare/v0.5.10...v0.5.11
[0.5.10]: https://github.com/jordigilh/kubernaut-demo-console/compare/v0.5.9...v0.5.10
[0.5.9]: https://github.com/jordigilh/kubernaut-demo-console/compare/v0.5.8...v0.5.9
