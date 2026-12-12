# #169 NAV-01–05 evidence mapping

Maps each navigation acceptance case from
[acceptance-and-delivery.md](../../design/console/acceptance-and-delivery.md)
to its component, browser and integration evidence in this repository. Per
issue #169: fixture data and a complete menu are **presentation evidence, not
live readiness** — every row below also names what it does not establish, and
the deferred gates are listed at the end. Control objectives cited per row
are browser/client-tier presentation adjuncts; the authoritative capability
boundary stays server-side (FedRAMP AC-6, SOC2 CC6.1, OWASP ASVS V4.1/V4.5).

Lanes:

- **Component (vitest)** — `pnpm --filter <pkg> test`.
- **Browser (fixture lane)** — `npx playwright test --config playwright.console-foundation.config.ts`
  (isolated source-only fixture; presentation evidence only).
- **Integration (production lane)** — `npx playwright test --config playwright.console-production.config.ts`
  (the real standalone app, production ConsoleApp routing/ConsoleShell, network
  stubbed at the frozen /api contract surface).
- **Live lane** — `e2e/live/**` against a deployed cluster (separate
  qualification; not a #169 claim).

## NAV-01 — responsive navigation, one closed row, current indication, no overflow; >699 grouped sidebar

| Tier | Evidence |
| --- | --- |
| Component | `packages/ui-core/src/console/shell-production.test.tsx` (Operate/Explore/Manage groups, production hrefs, `aria-current` marking, per-topology Clusters availability); `packages/ui-core/src/console/foundation.test.tsx` (topology trio, exposed-destinations-only, current-secondary labeling); `packages/standalone/src/console/ConsoleApp.test.tsx` ("shows Operate, Explore and Manage groups…", "marks the current section link", "omits the Clusters link when topology is unknown", "fails closed when no section is granted"). |
| Browser | `e2e/console-foundation/navigation.spec.ts` — width loops 320/360/390/620/699/700/1024 in **both themes**: priority row alignment with one closed More row, `aria-current` indication, Explore/Manage grouping, no whole-page overflow at every width, fixture theme pair a11y scans. |
| Integration | `e2e/console-foundation/a11y-device-matrix.production.spec.ts` — `E2E-CONSOLE-175-010` reflow across 320/360/390/620/699/700/1024/1440 in both themes (the contract-named widths are all run since #169's final slice), `E2E-CONSOLE-175-014` (clusters/settings/not-found reflow), `E2E-CONSOLE-175-004/005` (phone nav controls operable). |
| Not established | Real-device and assistive-technology qualification (#175/#184); per-user nav scoping (#168). |

## NAV-02 — More opens/closes by native keys, Escape returns focus to More, no focus traps, modified links/new tabs native

| Tier | Evidence |
| --- | --- |
| Component | `packages/ui-core/src/console/foundation.test.tsx` (outside-pointer close without focus theft, focus repair paths, desktop breakpoint focus handoff, phone-width focused-secondary exposure). |
| Browser | `e2e/console-foundation/navigation.spec.ts` — "phone keyboard focus and outside click close More without trapping focus", "Enter toggles More and Tab leaves it without stealing focus", "focus transfers when More disappears at the desktop breakpoint", "focus remains outside navigation across a breakpoint change", "secondary current section and topology stay explicit". |
| Integration | `a11y-device-matrix.production.spec.ts` — `E2E-CONSOLE-175-004` (Enter/Escape/Tab/outside-click with visible focused controls, menu closes and relabels), `E2E-CONSOLE-175-005` (theme toggle keyboard-operable), `E2E-CONSOLE-175-001/006/007` (full tab sweeps with visible focus rings, no stop in hidden content — AC-12). |
| Not established | Physical-keyboard-on-real-device and screen-reader announcement qualification (#175). |

## NAV-03 — secondary navigation, same-route selection, Back/Forward, heading visibility, breakpoint focus, sticky/composer geometry, scroll behavior

| Tier | Evidence |
| --- | --- |
| Component | `packages/ui-core/src/console/use-console-route.test.tsx` — Back/Forward through popstate; **same-route selection is a no-op (no duplicate push, no scroll)**; console-initiated navigation scrolls to top; popstate never scrolls manually (native restoration owns the return position). `packages/standalone/src/console/ConsoleApp.test.tsx` — route-change focus lands on the labelled route container with `preventScroll: true` on routed screens (restoration un-fought) while the chat route keeps the native reveal — a proven, not merely preserved, exception: the composer-revealed arrival geometry of E2E-CONSOLE-175-011 fails with `preventScroll: true` on that route; contextual return paths (approvals `← Back to Approvals` refresh, workflows `Back to catalog`). |
| Browser | `e2e/console-foundation/routing.spec.ts` — section navigation with real browser history, Back/Forward between sections, focus on the labelled section region, one shell (no second nav mount). `navigation.spec.ts` breakpoint transitions keep scope/focus. |
| Integration | `navigation.production.spec.ts` — "a console-initiated navigation resets the document scroll and lands focus on the destination" (tall catalog scrolled down → destination at `scrollY === 0`, route focused, heading on screen) and "Back/Forward keeps the route focused while the browser's native scroll restoration owns the position" (focus, heading and route label asserted on Back and Forward; the restored scroll **offset** is deliberately not asserted — see the honest-limit note). **"a grown (96px) draft at 320 keeps every focused link visible above the fixed composer and below the sticky header"** (the NAV-03 geometry clause exercised with a real textarea-grown 96px draft, full keyboard sweep from the sticky header through the composer row, every stop in the reading band — the sweep is proven to cover both halves of the band). `a11y-device-matrix.production.spec.ts` — `E2E-CONSOLE-175-002` (route change lands focus on the labelled container), `E2E-CONSOLE-175-013` (focused route and heading never hidden behind shell chrome), `E2E-CONSOLE-175-006/007/020/021` (full focused order stays visible; composer inside the viewport with a half-covered phone viewport; below-the-fold focus reveals), `E2E-CONSOLE-175-012` (wide tables own their overflow). Honest limit, stated plainly: screens that remount and re-read on popstate clamp the browser's scroll restoration toward the top, and **native offset restoration is not established by any test in this repository** — only that the console itself never scrolls manually on popstate (component-tier `use-console-route.test.tsx`). |
| Not established | The full Investigation summary/Activity-return geometry (INV-01/INV-06) is investigation-tier (#171/#170 work), not shell-tier; real device + AT re-proofs (#175). |

## NAV-04 — permission-visibility honesty, approval-only direct routes, denied reads content-free, topology never count-derived, invalid filters never widen

| Tier | Evidence |
| --- | --- |
| Component | `packages/standalone/src/console/ConsoleApp.test.tsx` — "fails closed when no section is granted"; **"keeps the approvals direct route honest under approval-only access…"** (approval-only grant: the direct approvals route renders live and **every non-granted section's nav entry is omitted**; a direct link to a non-granted section renders the honest content-free fallback — in that composition because no host reader is supplied, **not** because `access` rejects direct routes: `access` is presentation visibility only (N03), the authoritative grant boundary stays server-side, and the content-free *denial* evidence lives in the production specs' 403 rows); "renders exact query filters without widening". `packages/standalone/src/console/deployment-topology.test.ts` (only an explicit authoritative mode grants fleet/local; unknown never local). `packages/ui-core/src/console/shell-production.test.tsx` (topology-unknown/local/fleet nav availability). `packages/ui-core/src/console/routes.test.ts` (exact-match fail-closed routing; malformed references never fall back). |
| Browser | `navigation.spec.ts` "secondary current section and topology stay explicit" (local omits Clusters, fleet shows it, unknown reads the honest unavailable label). |
| Integration | `navigation.production.spec.ts` NAV-04 rows — fleet keeps the Clusters nav entry with `aria-current` while the registry read returns **exactly one** cluster (nav follows the authoritative mode, never a count — N04; regression guard, `navigationFor` has no count input); local omits the entry and a direct `/clusters` route fails closed content-free on an authoritative denial; unknown never borrows local; a local-mode cluster filter is rejected honestly with **no request issued** (never widened to the hub) and an unknown fleet filter echoes verbatim to the read (`cluster_id` never dropped). Plus: `workflows.production.spec.ts`, `clusters.production.spec.ts`, `investigations.production.spec.ts`, `resources.production.spec.ts`, `policy-context.production.spec.ts`, `audit.production.spec.ts`, `administration.production.spec.ts` — the per-screen 403/404/503 fail-closed mappings with content withheld. |
| Not established | Server-side authorization itself (live lane personas; the envelope is the seam this tier trusts); the trusted per-user capability source (#168) — today `access` is presentation visibility only (N03). Per NAV-04's clause, approval-only *server* scope is proven by the live RAR lane (`e2e/live/approvals-review.spec.ts`), not by this lane. |

## NAV-05 — navigation/opening an existing record invokes no investigation, reconnect, selection, approval, cancellation or execution

| Tier | Evidence |
| --- | --- |
| Component | `packages/ui-core/src/console/chat-owner-boundary.test.ts` (owner lease invalidation: delayed callbacks/abort listeners cannot resurrect a disposed owner); `packages/standalone/src/console/ConsoleApp.test.tsx` — the chat stays mounted-hidden across routes and is never remounted by navigation (O01/O02: a view change is not cancellation and disposes no operational owner); `packages/standalone/src/console/workspace-conversation.test.ts` + `console-app.workspace-conversation-fence.test.tsx` (a route alone never fabricates a workspace relationship or a second presenter; without a qualified per-case binding the region fails closed — "Historical cases without supplied workspace relationships do not acquire one"). |
| Browser | `e2e/console-foundation/routing.spec.ts` — fixture section navigation issues zero `/api`, `/a2a` or `/mcp` service calls. |
| Integration | `navigation.production.spec.ts` — "a catalog journey issues only the declared contract reads": catalog → open an existing record → contextual Back → approvals inbox → catalog, with every issued request confined to the visited screens' declared reads. The `/mcp` seam is asserted at the **JSON-RPC frame level** — because the operational tools (`kubernaut_approve`, `kubernaut_cancel`, `kubernaut_complete_no_action`) travel over the same path and method as the declared RAR list read, only the session handshake (`initialize` / `notifications/initialized`) and `tools/call` → `kubernaut_list_approval_requests` are allowed, and only while the approvals route is on screen — **no `/a2a/invoke` ever, no undeclared tool call, no undeclared surface touched**, and a live presenter stays mounted-hidden through the whole journey (one shell, one presenter, no second transport — O01/O02). |
| Not established | Live-driver invariants under real SSE/reconnect (G5 gates, #170/#174 live lanes). |

## Deferred gates (recorded, not hidden)

- **#168** — trusted browser identity/session lifecycle and the per-user
  capability source for nav scoping. Until it lands, `access` is presentation
  visibility only; every screen still fails closed on its own reads (N03).
- **#175/#184** — real-device, assistive-technology, cross-browser and
  deployed qualification of the same behaviors (the lanes above are
  headless-Chromium evidence).
- **kubernaut-operator#313 / kubernaut#2015** — chart nginx SPA fallback for
  deep links (external repos; direct deep-link reload against a deployed chart
  is not provable from this repository).
