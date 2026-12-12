# #169 remaining slice — implementation plan (source-of-truth, see PR for the shipped state)

## Status from preflight (branch `openchamber/routing-shell-169`, base 3bfa626 @ origin/main)

Phase 1 of #169 (production routing + shared shell) shipped in PR #198 and the
follow-on mount waves (#163 approvals, #171 investigations, #113 workflows,
#114 audit, #112 clusters, #172 resources, #173 policies/administration,
#238 workspace conversation, N05 landing switch). Audited against the issue's
five acceptance criteria, the remaining in-repo gaps are:

| AC | State | Evidence |
| --- | --- | --- |
| Stable routes, direct links, Back/Forward, contextual return, focus | Delivered **except route-change scroll behavior** | `routes.ts` (exact-match, fail-closed), `use-console-route.ts`, contextual Back in approvals/workflows, route focus effect in `ConsoleApp` |
| Responsive nav, logo, statuses, paired themes, widths, keyboard | Delivered | `foundation.tsx` + `a11y-device-matrix.production.spec.ts` (320–1440, both themes, More keyboard, focus rings, virtual keyboard, contrast) |
| Fail-closed permission boundaries; visibility ≠ authorization | Delivered at screen tier; capability source is #168 (separate) | per-screen fail-closed reads, `#249` two-layer session fence, N03 in `ConsoleApp` |
| Authoritative deployment mode (N04) | Delivered | `deployment-topology.ts` (unknown never local, mode not cluster count) |
| **NAV-01–05 mapped to component/browser/integration evidence** | **Missing** | no `docs/tests/169/`, no NAV labels tying tests to evidence anywhere in the repo |

Deferred out of this slice (recorded, not hidden): per-user nav scoping (#168),
real-device/AT/cross-browser human qualification (#175/#184), and the chart
nginx SPA fallback for deep links (kubernaut-operator#313 — external repo).

## Slice

### 1. Route-change scroll behavior (AC "scroll", part of NAV-03)

`useConsoleRoute.navigate()` pushes a new history entry but leaves the
document at its previous scroll offset, so navigating from a long screen to a
short one lands mid-document. The route container's `focus()` only scrolls
minimally to reveal it and cannot correct this when it is partially in view.

- Console-initiated navigations (`navigate`, i.e. pushState) scroll the
  document to top. This is the "new destination starts at the top" half of
  the contract.
- The route-change focus effect moves focus with
  `focus({ preventScroll: true })` on routed screens: Chromium's
  reveal-on-focus would otherwise scroll back toward the (document-top)
  route container on Back to a tall synchronously-rendered screen and fight the
  browser's native scroll restoration (`scrollRestoration: "auto"`), which is the
  sole owner of the return position. The chat route is the documented
  exception: its composer-visible arrival geometry (E2E-CONSOLE-175-011)
  relies on the pre-existing native reveal of the tall route container, so
  chat-route focus keeps `preventScroll: false` — unchanged from the shipped
  shell. The console never manually scrolls on popstate and never
  continuously anchors manual scrolling (design-and-navigation.md).
- Honest limit, recorded (review round 3 wording): screens that remount and
  re-read on popstate (the session-generation Fragment remount) render short
  at restore time, so the browser clamps restoration toward the top for them.
  The Back e2e asserts focus, heading and route label only — the restored
  scroll **offset** is deliberately not asserted anywhere in this slice
  (asynchronous loads make any offset claim fragile), and the claim in
  EVIDENCE.md is limited accordingly: what is proven is that the console
  itself never scrolls manually on popstate (component tier), not that a
  nonzero offset is restored by the browser.
- Same-path navigations keep their existing no-op behavior (no scroll either).

Tests (UT, `use-console-route.test.tsx`): push-navigation scrolls to top
(jsdom `window.scrollTo` **stubbed** — jsdom throws "Not implemented"); popstate
does not call `scrollTo`; duplicate path still neither pushes nor scrolls.
`ConsoleApp.test.tsx`: the focus effect is preventScroll (focus lands without
a document scroll).

Production e2e: scroll down a tall catalog, navigate via the sidebar, assert
`scrollY === 0` **after** the destination h1 renders (no race with the focus
effect), with the route focused and the h1 visible; go Back to a
synchronously-rendered screen and assert the previous route renders focused.

### 2. NAV-01–05 production evidence for the unmapped cases

New `e2e/console-foundation/navigation.production.spec.ts` (production lane —
real app, unrouted `/api/**` catch-all discipline) covers only the cases the
existing specs do not already pin; everything else is mapped by citation:

- **NAV-03 remainder**: Back/Forward keeps the route focused (the focus
  effect fires on popstate path changes) and the destination h1 visible;
  the scroll cases from slice 1.
- **NAV-04 navigation tier**: with fleet topology the sidebar keeps the
  Clusters entry even when the registry read returns exactly one cluster
  (nav depends on authoritative mode, not a count — N04; `navigationFor`
  has no count input, so this is a regression guard, not a
  count-sensitivity proof — review MINOR-2); local omits the
  entry entirely (production lane sets
  `window.__KUBERNAUT_CONFIG__.deploymentMode` via an init script, the same
  seam `clusters.production.spec.ts` uses); unknown mode renders the honest
  topology-unavailable presentation and no Clusters nav entry. Approval-only
  access (`access` prop without operational grants) keeps the approvals
  direct route honest — added as a new UT in this slice (review MAJOR-3a;
  previously only `access: []` was pinned) and cited.
- **NAV-05 (no implicit action)**: implicit operational actions travel to
  `/a2a/invoke` and `/mcp`, not `/api` — so the assertion watches **all three
  namespaces** with the fixture lane's existing guard pattern
  (`navigation.spec.ts`: `/^(api|a2a|mcp)/`): while navigating between
  sections and opening an existing record, requests must be confined to the
  screens' declared contract reads (allowlisted exact paths); zero `/a2a`
  and `/mcp` requests, zero undeclared `/api` requests. The host wires every
  read unconditionally, so "zero requests at all" is not the assertion; the
  assertion is the allowlist. Component tier already pins
  presenter-swap-no-action (`chat-owner-boundary.test.ts`,
  `ConsoleApp.test.tsx`); this adds the browser-tier journey.
- **NAV-04 invalid filters never widen**: a malformed/unknown filter on the
  journey (e.g. an unknown cluster filter on `/resources`, malformed
  workflows filter) must fail closed to its honest state, never widen the
  result set — covered in the production spec alongside the topology rows.

- **AC2 width edges (review MINOR-1)**: the production width loop gains the
  contract-named 360px and the exact 699px phone-side boundary alongside the
  existing widths, so NAV-01's named widths are all proven in the production
  lane (they already are in the fixture lane).

### 3. NAV evidence mapping (AC 5)

`docs/tests/169/EVIDENCE.md`: one row per NAV-01…05 case mapping to the
component (vitest), browser (fixture lane) and integration (production lane)
evidence — exact test names and files — plus the explicitly deferred gates
(#168, #175/#184, operator SPA fallback). The mapping states, per the issue
text, that fixture data and a complete menu are not live readiness.

## Invariants and control objectives

- Pyramid: behavior logic lands at UT tier (route model, scroll semantics);
  e2e only proves browser journeys the UT tier cannot.
- Fail-closed routing unchanged: unknown/retired paths still hard-404; no
  alias, no redirect, no list fallback (ASVS V4.1/V4.5, FedRAMP AC-6 adjunct).
- No new transport, no new reads, no chat-owner changes: O01/O02 untouched —
  the scroll change is in the router hook only and never disposes owners.
- Coverage: changed modules keep ≥90% UT coverage; no tests added for the
  sake of numbers — each new test names its NAV case and control objective.
- Additive/localized to survive a rebase against live-lane siblings
  (`e2e/live/**`, `.github/workflows/e2e-live.yml` untouched).
