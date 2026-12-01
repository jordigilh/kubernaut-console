# ADR-011: Legacy chat path deprecation

## Status

Accepted (2026-11-30) — recorded in the [operational console rollout
tracker](https://github.com/jordigilh/kubernaut-console/issues/176) and
rooted in [ADR-010](010-prototype-led-console-design.md) (prototype-led
operational console design authority) plus the 2026-10-29 design steering.

## Context

The console carries two chat entry paths:

1. **Legacy standalone interactive chat** — the public `ChatContainer` /
   `ChatOwnerProvider` / no-argument `useChat` exports, persisting to the
   tab-global `sessionStorage` keys (`kubernaut-console-messages`,
   `kubernaut-console-context`, `kubernaut-pending-context`,
   `kubernaut-console-phase`, `kubernaut-console-workflow-resolved`).
2. **Operational console chat** — the host-gated `KubernautChat` path with
   the page-memory (#170) and scoped reload-safe (#167) owners above a
   detachable presenter.

ADR-010 established the operational console as the design authority, and
the interactive-chat steering (2026-10-29) directed that the existing
A2A/MCP investment be reused inside the new UX/UI rather than kept as a
separate standalone surface. Until now the legacy path had no recorded
sunset, so every change had to preserve both paths indefinitely — most
recently visible in PR #201, where the #167 rrId-provenance gating
accidentally silenced status resubscription after a legacy-path reload
(a regression accepted only because of this decision).

## Decision

The legacy standalone interactive chat path is **deprecated in favour of
the operational console**:

- The chat experience is migrated into the new UX/UI and will not remain
  available as a standalone interactive console.
- The public legacy exports and the tab-global `sessionStorage` keys
  retire with that migration; the keys are not migrated into the #167
  scoped store (fail-closed isolation by design).
- Bugs affecting only the legacy path are accepted and not fixed
  independently; they retire with the migration. Cross-path regressions
  that affect the operational console remain in scope.
- New features land on the operational-console path only.

## Consequences

- Reviewers may reject legacy-only bug reports as `wontfix (deprecated
  path)` with a link to this ADR.
- The migration must preserve the interactive-chat steering constraints:
  reuse the A2A/MCP/SSE transports, keep browser-owned conversation state
  (#167's scoped store), and keep approval flows outside the chat.
- Removal of the legacy exports is a breaking change for any external
  consumer of `@kubernaut/ui-core`; the removal PR must grep consumers
  and announce the break. (The removed `plugin-ocm`/`plugin-backstage`
  packages per ADR-007 are no longer consumers.)
- The #170 legacy-key startup clearing in `packages/standalone/src/App.tsx`
  remains until the keys are removed, so unbound legacy state cannot bind
  to a newly verified principal.
