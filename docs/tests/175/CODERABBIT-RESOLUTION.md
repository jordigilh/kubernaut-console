# Issue #175 — CodeRabbit resolution plan for PR #265

Consolidated triage of the two unresolved CodeRabbit review comments on
`e2e/console-foundation/a11y-device-matrix.production.spec.ts` (review run
`65249350-7163-4bbe-9fcb-d50ada499144`, commit afcb763). Both findings were
triased as valid against the code at afcb763 and are already partially
addressed by commit 41ec38a; this plan records the triage, the completed
work, and the one residual item with its implementation steps.

## Triage

| # | Finding (CodeRabbit comment id) | Triage | State at 41ec38a |
| --- | --- | --- | --- |
| 1 | 4829328050 — "The 014 dark cases never switch to dark mode": each `page.goto()` is a full navigation that reboots the light shell, so the `dark` loop cases ran light-mode checks. | **Valid** — reproduced by reading `ConsoleApp.tsx` (theme is component state, reset per document load) and the spec (no toggle in 014). | **Fixed** in 41ec38a: an `applyTheme()` helper activates the theme toggle button (by its accessible name, `Switch to dark theme`) for dark cases after every `goto` and asserts `.kn-foundation[data-theme]` equals the requested theme before each overflow measurement. Light cases unchanged. Full spec 38/38 green. |
| 2 | 4829328070 — "Forced-colors checks compare text with its own background value, not the painted canvas": comparing `color` to the element's own `backgroundColor` passes trivially (author-transparent elements report `rgba(0,0,0,0)`), so canvas-colored text could vanish and still pass. | **Valid** — the old assertion had no discriminating power for the exact failure mode the test exists to guard. | **Fixed** in 41ec38a: `color` is compared against the nearest opaque ancestor background (the painted canvas behind the element), defaulting to the document element background. **Residual**: CodeRabbit also asked for both-case coverage — proof that canvas-colored text fails the check and contrasting `LinkText` text passes. The current test only proves the positive case. |

## Remaining work (the plan)

One item, tied to comment 4829328070's coverage request:

1. **Negative-case coverage for the forced-colors visibility check (031).**
   Consolidate the canvas comparison into one reusable analyze callback
   `analyzeForcedText(el)` (returning geometry, visibility, the resolved
   canvas and a `contrasts` boolean), defined once in the spec file and
   passed as the `evaluate` callback (closing over nothing test-specific),
   so the positive and negative cases run the byte-identical walk and
   comparison in the page — it cannot be a plain Node-side function
   because it must read computed styles. The callback resolves the
   element's canvas by walking to the nearest ancestor with an opaque
   background, defaulting to the `documentElement` background. Then,
   inside the same forced-colors emulation:
   - positive case: the real catalog link and heading contrast with their
     canvas (unchanged semantics, now via the shared callback);
   - negative case: a synthetic probe element appended to `document.body`
     with no background of its own (so the callback resolves the same
     forced Canvas as the real elements) and with **`forced-color-adjust:
     none`** plus an inline `color` set to the canvas value **read at
     runtime from the real link's computed canvas** — never hardcoded,
     since the forced Canvas value is UA/theme-dependent and Chromium's
     forced-colors would otherwise override an authored color to
     `CanvasText`. The probe must be reported as NOT contrasting, proving
     the check fails on exactly the vanish-into-canvas failure mode it
     guards. Playwright cannot serialize a function as an `evaluate`
     argument, so the probe is created via `evaluateHandle` and the SAME
     analyze callback is applied to it, then removed in a `finally` block
     before the trailing `Status` visibility assertion.
   All probe DOM/CSS is test-local; no product source changes.

Verification: run the full qualification spec
(`CONSOLE_PRODUCTION_PORT=43899 pnpm exec playwright test --config
playwright.console-production.config.ts e2e/console-foundation/a11y-device-matrix.production.spec.ts`)
and require 38/38; no other lanes are affected (spec-only change). No
product code changes in this plan — the product fixes from both findings
already shipped in 41ec38a, whose CI run on PR #265 was green (GitHub
reported "every check passed" for commit 41ec38a on 2026-12-07).

## Control-objective note

The negative case pins the WCAG 1.4.3/1.4.11 presentation guard's
discriminating power (FedRAMP AC-6/AC-12 presentation adjuncts, SOC 2
CC6.1/CC6.3, ASVS V4.1) — without it, the forced-colors evidence claim in
`docs/tests/175/TEST_PLAN.md` (visible, non-blank computed style) rests on a
check that cannot fail for the blanked-text mode.

## After implementation

- Commit and push on the PR branch.
- Reply inline to both CodeRabbit comments with the actions taken
  (fix commit for #1; fix commit + negative-case coverage commit for #2).
