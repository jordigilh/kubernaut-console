# Issue #175 — browser/device/accessibility qualification matrix (first bullet)

## Scope

Browser-tier qualification evidence for the #175 first acceptance bullet:
"Qualify supported browsers and real devices; keyboard, assistive technology,
zoom, virtual keyboard, contrast and color-vision behavior across themes and
responsive widths." Everything runs against the existing mocked production
lane (`playwright.console-production.config.ts`: real standalone app,
production entrypoint, real `ConsoleApp` routing, network fully stubbed at
the `/api` contract surface). No live stack is touched: live-lane and
pilot-readiness claims wait on #184 and are not made here.

Matrix dimensions and the surfaces they qualify:

1. **Keyboard navigation and focus behavior** — full tab traversal at desktop
   (1280×720) and phone (390×844) widths across the shell, routed screens and
   the mounted chat; final-render route focus (route change lands focus on the
   labelled route container); the mounted-hidden chat is never tabbable while
   another route is active; More open/Escape/outside-click keeps focus
   behavior; every tabbable control shows a visible focus indicator.
2. **Zoom and responsive widths** — 320/390/620/700/1024/1440 px in both
   themes with no document-level horizontal overflow on the chat, workflows
   catalog/detail, clusters, settings and not-found routes; wide tables own
   their overflow (`.kn-workflows-table-scroll`); 200% zoom is emulated by the
   WCAG-equivalent halved CSS viewport (1280→640), stated as emulation with
   its limit; the focus-geometry concern from design-and-navigation.md (phone
   focus must not land behind sticky/fixed chrome) is checked by asserting the
   focused route container and focused composer stay inside the viewport.
3. **Virtual keyboard at phone widths** — at 390×844 and a VKB-covered
   390×375 viewport, focusing the chat composer keeps the input fully inside
   the visual viewport (nothing the user must type into is hidden below the
   fold); tabbable controls below the fold scroll into view on focus.
4. **Contrast and color-vision across paired themes** — axe `color-contrast`
   (serious+critical) on the main routes in both `data-theme` values via the
   shell's real theme toggle; forced-colors (Windows High Contrast) emulation
   keeps primary content and controls visible; status/meaning is never
   conveyed by color alone (Active/Deprecated and read-state labels carry
   text).
5. **Long-label/truncation behavior** — contract-shaped records with very
   long workflow names/IDs/descriptions render without document overflow or
   clipped focus targets in both themes at 320/390/1280; navigation and
   read-state text wraps (`overflow-wrap: anywhere`).

## Evidence discipline / pyramid invariant

This is qualification evidence, not a new feature. Per the project's
discipline the tiers stay distinct:

| Tier | Artifact | What it proves here |
| --- | --- | --- |
| Browser (this change) | `e2e/console-foundation/a11y-device-matrix.production.spec.ts` | Real Chromium against the production-entrypoint app with mocked `/api` responses: the matrix above, per-test `E2E-CONSOLE-175-XXX` IDs. |
| Existing source/unit/component/integration | unchanged | Source truth, adapters, fixture suites (e.g. `navigation.spec.ts` source-only lane, axe suite) are not duplicated; this spec only cross-validates the composed production app. |

If qualification finds a real gap, it is fixed as a small change with tests
placed at the lowest tier that can verify the business behavior (unit or
component), never as a browser-only fix without a lower-tier guard. No tests
are added for coverage's sake; the 90%+ unit threshold applies to any changed
source file.

## Control-objective crosswalk

Scoped engineering evidence only — not FedRAMP authorization, SOC 2
attestation or OWASP ASVS certification.

| Business outcome | FedRAMP/NIST 800-53 R5 | SOC 2 TSC | OWASP ASVS 5.0.0 | Evidence and limit |
| --- | --- | --- | --- | --- |
| An operator can reach and operate every console surface without a pointer (keyboard traversal, route focus, no traps, visible focus) | AC-6, AC-12 (presentation adjuncts) | CC6.1 | V4.1/V4.5 access-control surface operability | Keyboard-matrix spec, mocked lane. Not an AT/screen-reader certification; AT validation on real devices is tracked by the pilot (#184). |
| The session boundary stays comprehensible without color or fine vision: themes meet contrast, forced-colors keeps content visible, statuses carry text | AC-6, AC-12 | CC6.1, CC6.3 | V4.1 | Axe color-contrast + forced-colors + non-color-redundancy specs in both themes. Automated contrast only; manual low-vision/CVD review is pilot work. |
| At supported phone widths and with a virtual keyboard covering half the viewport, the composer and focused controls remain usable (no input hidden behind fixed chrome) | AC-12 | CC6.1 | V4.1 | VKB viewport specs. Chromium emulation; real-device VKB behavior is pilot evidence. |
| Long operational labels never break operability (no overflow that hides controls, no clipped focus targets) | AC-6 | CC6.1 | V4.1 | Long-record specs against contract-shaped stubs. |
| 200% zoom keeps content readable without two-dimensional scrolling | AC-6 | CC6.1 | V4.1 | Halved-viewport emulation specs (1280→640/720→390), documented as emulation. |

## Confidence score

**0.8 (high)** for the mocked production lane itself: the lane, axe and
stubbing patterns are established in-repo, the shell/routing already have
source-tier guards, and the geometry assertions are deterministic. Residual
risks: (a) Chromium-only — the lane runs Desktop Chrome, so this is not a
cross-browser (Firefox/WebKit) or real-device qualification; (b) 200%-zoom is
emulated by viewport halving, not real browser zoom; (c) forced-colors is
emulated, not a Windows High Contrast device session. All three are recorded
as explicit limits and deferred to the pilot/live lane (#184) rather than
claimed.

## Findings and fixes (qualification results)

1. **Dark-theme contrast gaps (fixed)** — axe found serious contrast
   violations on the dark theme of the production shell: the header
   return-to-chat link and catalog record links rendered PatternFly base
   blue (#0066cc) on the dark canvas; the shell theme-toggle button,
   workflows tabs and status filter used UA/PatternFly light palettes
   (near-black text on gray chrome). Fixed in
   `packages/ui-core/src/console/foundation.css` (header link, header-action
   buttons) and `workflows-page.css` (tabs, select, links) by routing them
   through the shell's paired `--kn-link`/`--kn-text`/`--kn-surface` tokens.
   Unit guard: `packages/ui-core/src/console/theme-contrast.css.test.ts`;
   browser proof: `E2E-CONSOLE-175-030` (axe color-contrast, both themes,
   before/after the fix).
2. **Entrance-animation contrast measurement artifact (test discipline, no
   app change)** — un-hiding the mounted chat restarts `.kn-fade-in` at
   opacity 0; running axe mid-fade reports blended, washed-out colors. The
   contrast spec waits for the animation to settle before analyzing, so it
   measures the resting presentation.
3. **Keyboard, zoom, virtual-keyboard, forced-colors and long-label
   behavior: qualified green** — no gaps found in the mocked production
   lane (32 browser-tier checks).

## Regression gates

- Full ui-core vitest suite with coverage (baseline green: 95.47% lines,
  92.19% statements — no source change planned).
- Full mocked production lane (`playwright.console-production.config.ts`) plus
  the source-only foundation lane (`playwright.console-foundation.config.ts`)
  and `e2e/accessibility.spec.ts` before the PR.
- Any gap fix lands with the lowest-tier test that can pin it and keeps
  changed-file unit coverage ≥ 90% lines.
