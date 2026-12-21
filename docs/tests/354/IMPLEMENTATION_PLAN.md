# Implementation Plan: #354 + #356 — screen-level CSS parity for the 15 console screens shipping without it

> Plan **v1** (2026-12-20), drafted against merged main `4248643` on branch
> `fix/354-console-screen-css`. This file is the plan of record, versioned in
> git with the code it governs; the ratification record is issue #354 (with
> #356 folded in as the workflows-family completion strand). The owner has
> ruled this a **release-blocking UX requirement**: the console cannot ship
> to release until every screen carries the accepted mock look-and-feel.
>
> **Status: DRAFT — phases and open decisions in §5 require owner
> confirmation before implementation starts.**

## 0. Bounding (owner directives, standing)

- coderabbit-review-loop discipline: findings are spec, verify against current
  code, empirical probes, receipts quoting pushed hashes, never resolve
  CodeRabbit threads without owner authorization, never force-push, never
  merge — the owner merges every PR.
- The #357 build-artifact hook contract
  (`scripts/check-console-screen-styles.py` +
  `docs/design/console/screen-style-hooks.json`) is the anti-regression gate:
  a screen graduates from `pending` only when EVERY one of its declared hooks
  has ≥1 rule in the built standalone bundle. `pending` entries shrink only
  by landing CSS; `unbundled` entries (fixture-workflows.css,
  fixture-governance-visual.css, tracked #355) are NOT touched by this work.
- Established per-screen CSS conventions (ratified by #353's overview work,
  PR #361): scoped stylesheets under the screen's live mount hook in
  `packages/ui-core/src/console/`, every color resolving through the paired
  light/dark `--kn-*` tokens (the #175 WCAG 1.4.3 dark-canvas rationale),
  44px minimum touch targets on form controls and primary-action links,
  source-level
  `<file>.css.test.ts` pin files with control objectives in comments
  (FedRAMP AC-6/AC-12 presentation adjuncts, SOC2 CC6.1, OWASP ASVS V14.1,
  WCAG 1.4.3/2.5.5), comment-stripped rule scans, and the token-bypass pin
  (no painted property may bypass `var(--kn-*)`).
- No dual mode, no feature flag. CSS lands scoped and complete per phase;
  the manifest `pending` entries are removed in the same commit as the CSS
  that graduates them.
- Gates per PR: ui-core vitest green, coverage ≥90% changed lines and ≥90%
  branches, eslint 0 errors, `tsc -b` zero new-error files vs the main
  baseline, `pnpm build` + `scripts/check-console-screen-styles.py` green
  (the hook contract runs against the BUILT bundle, so every PR that lands
  or graduates CSS must include a full build).
- Out of scope: clusters screens (graduated via
  fixture-scope-visual.css, #355); approvals/chat (carried); the two
  `unbundled` fixture sheets (#355); any behavioral/read-contract change —
  this is presentation-only work. Markup changes are limited to §3.2
  (six `kn-console-screen` class additions). `executions.history` is IN
  scope via owner ruling (§5-D).

## 1. Delivery units (phased; one PR per phase — owner confirms order in §5-A)

1. **PR 1 — shared screen shell (graduates the `kn-console-screen` token).**
   The mock's page primitives, scoped under `.kn-console-screen`:
   page-heading `h1` (Red Hat Display 29px/600, per mock
   `navigation.html .page-heading h1`), intro paragraph treatment, the mock
   `.card` treatment on `.kn-foundation-read` panels (surface bg, 1px
   `--kn-edge`, 9px radius), native control theming (buttons, inputs,
   selects, textareas, links through `--kn-*` tokens with 44px targets —
   closing the #175 UA-palette fallthrough class on every screen at once),
   and the generic table surface (`.kn-exec-table-scroll`-style wrappers,
   mock `th/td` padding). Lives in `foundation.css` (already bundled; no new
   export entry). Graduates `kn-console-screen` from `pending`.
2. **PR 2 — workflows family (closes #356; folds in executions.history
   from #381).** Completion of
   `workflows-page.css` (h1/intro, ReadStatePanel card, roomier table cells
   per the mock, search-input theming, detail section cards) plus the new
   `executions-page.css` for `.kn-executions-live` /
   `.kn-exec-verification` (filter forms, tables, scope blocks,
   notes). Graduates 5 manifest tokens.
3. **PR 3 — investigations family.** `investigations-page.css` for
   `.kn-investigations-live` / `.kn-inv-case` / `.kn-inv-workspace-view`
   (list table, new-investigation affordance, notes, action buttons,
   workspace conversation seat area, terminal-history view). Must compose
   with the already-shipped `:is()` dual-wrapper fixture rules rather than
   restyle them. Graduates 3 tokens.
4. **PR 4 — governance family.** `policies-page.css`,
   `policy-context-page.css`, `policies-scope-page.css` (hub grid +
   `.kn-console-card`, context grid + policy-source disclosure, scope list)
   and `audit-screen.css` (`.kn-audit-query` form, phase groups, event
   fields, load-more/error notes). Graduates 5 tokens (audit-hook decision
   in §5-C).
5. **PR 5 — resources + administration + settings.** `resources-page.css`,
   `administration-page.css`, `settings-screens.css` (resource list rows,
   policy/admin card grids, settings read panels, theme-preview button).
   Graduates 4 tokens; PR 5 also reconciles the manifest `notes` (audit
   hook note, investigations partial-CSS notes) and the design docs
   (`docs/design/console/README.md` reference rows) with the graduated
   state.

Sequencing rationale: PR 1 first because it lifts every screen's h1/card/
control gap at once and de-risks the remaining phases (per-screen files then
carry only screen-specific layout); then families in descending user traffic
(workflows/executions is the operations core; investigations carries the
chat-surface composition risk so it sits mid-sequence with the most review
attention; governance and the three low-traffic screens close out).

## 2. Verified preflight (against main `4248643`)

- **Pending tokens** (`screen-style-hooks.json`): 15 screen tokens pending
  #354 (investigations.list, investigations.workspace, workflows.executions,
  executions.detail, outcomes.verification, resources.list,
  resources.detail, governance.policies, policies.context, policies.scope,
  governance.audit, audit.event, administration, settings.console,
  settings.access), 2 pending #356 (workflows.catalog, workflows.detail),
  the shared `kn-console-screen` pending #354, and executions.history
  pending #381 (out of scope unless folded in). `investigations.case`
  (`kn-inv-case`) already carries fixture-investigations.css rules via the
  #355 dual-wrapper `:is(.kn-investigation-fixture,.kn-investigations-live)`
  scope but the token is NOT pending (it is NOT in the pending map —
  verified: `investigations.case` has no pending entry; its hook
  `kn-inv-case` has rules in the bundle from fixture-investigations.css).
- **Measured gaps match the issue's direction** (round-1 review finding 2
  corrects the baseline): PatternFly's base.css was removed in #271, so the
  deployed `h1` renders at the **UA default** (~2em/700), not 14px/400 —
  either way it is not the mock's 29px/600 Red Hat Display treatment;
  `.kn-foundation-read` has 0 border, transparent background, 0 padding vs
  the mock `.card` (padding, 1px `--edge`, 9px radius, surface background);
  native controls on all 15 screens fall back to **UA light palettes**
  (unreadable on the paired dark canvas — the #175 failure class); the
  workflows table cells render at 6px vertical padding vs the mock's
  roomier cell treatment.
- **Mount-point inventory** (verified per file, background probe 2026-12-20):
  - `investigations-page.tsx:536` `.kn-console-screen.kn-investigations-live`;
    case `div.kn-inv-case` :645; workspace `div.kn-inv-workspace-view`
    :1067/:1081; unstyled: `.kn-inv-new-investigation`,
    `.kn-inv-loaded-note`, `.kn-inv-table-scroll`, `.kn-inv-continuation-note`,
    `.kn-inv-not-supplied`, `.kn-inv-workspace`, `.kn-inv-actions`,
    `.kn-inv-chat-action`, `.kn-inv-close-session`, `.kn-inv-open-panel`,
    terminal-history classes (partially styled by
    investigation-chat-surface.css).
  - `executions-page.tsx:463` `.kn-console-screen.kn-executions-live` is
    the **list + executions.detail** root (`ExecutionsPage`); the
    **outcomes.verification** root is `VerificationPage`'s section at
    **:1540** with content `div.kn-exec-verification` :1593; history detail
    root `.kn-history-detail` :1244 (folded into PR 2 per §5-D). Only
    foundation.css:84-90 rules ship.
  - `resources-page.tsx:265` plain `div.kn-console-resources` — **no
    `.kn-console-screen` section** (same for policies-hub:47,
    policy-context:139, policies-scope:226, administration:40,
    settings-screens:67/:105). Consequence: shared rules scoped to
    `.kn-console-screen` alone do not reach these six screens (§5-B).
  - `audit-live.tsx`/`audit-screen.tsx`: screens mount
    `section.kn-console-screen[data-audit-screen=…]` (:167/:123/:190) plus
    `form.kn-audit-query` :159 — the only declared hook. No CSS for
    `.kn-audit-query`, `.kn-audit-phase`, `.kn-audit-load-more`,
    `.kn-audit-more-error`, `.kn-console-requested-reference`.
  - `workflows-page.tsx` :232/:309 `.kn-console-screen.kn-workflows-page`;
    existing css styles tabs/filters/table cells but NOT h1, intro,
    ReadStatePanel card, tabpanels, search input, or detail section cards.
- **Bundling path**: authored CSS reaches the standalone bundle ONLY via the
  `@import` chain from `packages/standalone/src/index.css` through
  `packages/ui-core/package.json` exports (JS-imported CSS never ships —
  #355). Every new per-screen file therefore needs: (1) the file under
  `packages/ui-core/src/console/`, (2) an exports entry
  `"./styles/<name>.css": "./src/console/<name>.css"`, (3) an
  `@import "@kubernaut/ui-core/styles/<name>.css";` line in
  `packages/standalone/src/index.css`.
- **Test conventions**: `overview-page.css.test.ts` pins are comment-stripped
  regex scans bounded to rule blocks: paired-theme token resolution, the
  token-bypass pin (fallback-stripped rules contain no painted-property hex
  literal), 44px targets on interactive elements, and a per-hook coverage
  loop ("styles every mount hook the screen's markup actually renders").
  The build tier (`check-console-screen-styles.py`) is not duplicated.
- **Mock metrics** (`mockups/console/navigation.html`, the accepted L&F):
  `.page-heading h1{font-size:29px;font-weight:600;Red Hat Display}`; intro
  `p{12px;secondary}`; `.card{padding:20px;border:1px solid --edge;
  border-radius:9px;background:--surface}`; `th,td{padding:15px 10px;
  border-bottom:1px solid --edge}` with `th{10px;500;secondary;canvas bg}`;
  `.pill`, `.table-tools`, `.metrics`/`.metric-number{29px}` for the
  hub/metric cards; `.table-wrap{overflow-x:auto}`; buttons
  `.button{min-height:38px}` — NOTE: the console's ratified target-height
  convention is 44px (foundation nav/overview pins), which OVERRIDES the
  mock's 38px per the standing target-size convention.

## 3. Design decisions

### 3.1 Shared shell lives in foundation.css, scoped `.kn-console-screen`

The `.kn-console-screen` class is the semantic "live screen" wrapper
(screen-content/console-screens/renderers mount it). **Round-1 review
finding 1 (verified): the six standalone session-state surfaces in
`ConsoleApp.tsx` (:368/:378/:386/:394/:437/:445/:454 — verifying /
preparing / retryable / fenced, for the landing and approvals routes) also
mount `.kn-console-screen` and contain `h1`/`p`/`button`/`a`.** The shell
treatment therefore restyles them too; this is ACCEPTED — they are console
surfaces and get the same L&F — and PR 1's pin file explicitly covers the
session-state restyle. Approval *content* screens and the chat surfaces use
their own wrappers (`kn-approval-console`, `kn-console-chat`,
`kn-chat`) and are untouched. **Review finding 6 (NIT): the audit query
form (`.kn-audit-query`, audit-live.tsx:159) and `.kn-audit-load-more`
(:176) sit OUTSIDE the `.kn-console-screen` section as siblings — the
shell's control rules do not reach them; PR 4's `audit-screen.css` carries
them.** The shared mock primitives (h1, intro, `.kn-foundation-read` card,
control theming, table surface) are added to `foundation.css` scoped under
`.kn-console-screen`. Overview already mounts `.kn-console-screen`, so its
h1 gains the mock heading — `overview-page.css`'s own higher-specificity /
later-cascade rules are unaffected (verified: no h1 rule exists there;
overview.css is imported after foundation.css and carries identical card
values). This graduates the `kn-console-screen` pending token without a new
exports entry (foundation.css is already bundled via
`console-foundation.css`).

### 3.2 Plain-div screens join the `.kn-console-screen` contract

resources, policies hub/context/scope, administration and settings mount
plain `div.<hook>` roots with no `.kn-console-screen` class. Phase 1 adds
the `kn-console-screen` CLASS ONLY to those six roots (the elements stay
`<div>`s; every existing mount is a `<section>`, and changing element
semantics is out of scope — review finding 7). Without this, the shared
primitives would silently miss six screens — the exact #353/#354 failure
class the hook contract exists to prevent. Verified: no test in ui-core or
standalone asserts these roots' classNames, and the #357 checker's
`mounted()` needs only the class token.

### 3.3 Per-screen files duplicate nothing the shell provides

Per-screen files carry only screen-specific layout: grids (policies hub
3-card grid, context grid), list-row treatments (resources, scope, audit
phase groups), form rows (executions filters, audit query), conversation
seat area (investigations workspace), roomier table variants where the
mock pins them (workflows catalog), and each screen's own hook-coverage
pins. Where fixture-investigations.css already styles a class through the
dual-wrapper scope (`.kn-inv-phase`, `.kn-inv-case`, `.kn-inv-scope`), the
new screen rules compose with (not override) those.

### 3.4 Control objectives (pinned in every css.test.ts)

- **WCAG 1.4.3 / FedRAMP AC-6, AC-12 presentation adjuncts / SOC2 CC6.1 /
  OWASP ASVS V14.1**: every painted property resolves through the paired
  `--kn-*` tokens; the token-bypass pin proves it mechanically.
- **WCAG 2.5.5 / AC-12**: 44px minimum targets on every interactive
  element.
- **WCAG 1.4.11 non-text contrast**: card/table edges and accent bars use
  the theme `--kn-edge`/`--kn-primary` pairs (both themes carry distinct
  edge tokens — foundation.css:14-26).
- **Hook-contract adjunct**: per-file pin that every mount hook the markup
  renders has a rule (source half of the #357 contract).

## 4. Per-phase work items

Each phase = one PR on `fix/354-console-screen-css` (stacked, or rebased
serially per owner preference), each closing with: per-screen css +
`<file>.css.test.ts` pins + exports entry + `index.css` import + manifest
`pending` graduation + `pnpm build` + `python3
scripts/check-console-screen-styles.py` + full gates + adversarial review
loop (pre- and post-implementation subagent rounds per methodology Tier 1;
this is presentation-only work, so the Tier-2 enforcement-parity pass does
not trigger — no storage/security-boundary/async-state surface is touched).

- **PR 1**: §3.1 + §3.2 rules in `foundation.css`; `foundation.test.tsx`
  or a new `console-screen.css.test.ts` pin file (token-bypass, h1, card,
  44px controls, hook coverage); manifest: remove `kn-console-screen` from
  `pending`; update the manifest scope note if needed.
- **PR 2**: `executions-page.css` (new) + `workflows-page.css` completion;
  pins for both; exports + index.css imports; graduate
  workflows.catalog/detail (pending 356) + workflows.executions,
  executions.detail, outcomes.verification (pending 354).
- **PR 3**: `investigations-page.css`; compose-with-fixture note; graduate
  investigations.list/workspace (2 tokens; `investigations.case` is not
  pending — its hook ships via the dual-wrapper rules).
- **PR 4**: `policies-page.css`, `policy-context-page.css`,
  `policies-scope-page.css`, `audit-screen.css`; graduate 5 tokens.
- **PR 5**: `resources-page.css`, `administration-page.css`,
  `settings-screens.css`; graduate 5 tokens (resources.list,
  resources.detail, administration, settings.console, settings.access);
  manifest `notes` cleanup; README/design-doc reconciliation (review
  finding 8: `scripts/check-console-design.py:50-55` link-checks every
  markdown link in `docs/design/console/*.md` — PR 5's doc edits must keep
  those targets resolvable or the design check fails).

## 5. Owner rulings (2026-12-20, interactive session)

- **A. Phase order / PR granularity — CONFIRMED: five stacked PRs in the
  §1 order.** Dependencies: PRs 2-5 depend on PR 1 (the shared shell
  provides the primitives they build on); PRs 2-5 are mutually independent
  and may be opened in parallel once PR 1 merges. Rationale for five over
  one/two consolidated PRs: each CodeRabbit loop sees a small,
  quickly-converging diff instead of one ~20-file CSS diff that drives
  multi-round review loops; each phase also graduates its manifest tokens
  atomically, so a regression pins to one family.
- **B. Plain-div markup alignment — CONFIRMED: add `.kn-console-screen`
  to the six plain-div roots (§3.2).** One additive class per root, zero
  behavior change; it is the target the shared shell stylesheet needs.
- **C. Audit screen hook — CONFIRMED: attribute selectors, no manifest
  change.** Style via `.kn-console-screen[data-audit-screen=…]` plus
  `.kn-audit-query` rules; the declared hooks stay `kn-audit-query`.
- **D. `executions.history` — CONFIRMED: fold `.kn-history-detail` into
  PR 2** (same file family, same table/scope primitives). PR 2 therefore
  also graduates `executions.history` from `pending` (tracked #381) and
  notes the graduation on #381.
- **E. Card padding metric — `1rem` (16px)** matching the merged #353
  overview reference implementation; the mock is the design reference (it
  is not being removed), and the production stylesheet stays consistent
  with the already-ratified overview card. Flagged to the owner as a
  reversible detail; switch to `20px` only on explicit request.

## 6. Risks / notes

- Specificity collisions between the shared shell and the merged
  overview/workflows rules are the main regression surface; PR 1's pin file
  plus per-screen hook-coverage loops guard it, and the review loop
  line-traces each shared rule against every mounted screen.
- The #357 checker's per-hook accounting means each phase's build must
  actually contain the new files (a forgotten `index.css` import fails the
  `unbundled` rule loudly — the #355 failure class cannot silently recur).
- **Coverage gate mechanics (round-1 review finding 5):** the repo gate is
  `packages/ui-core/vitest.config.ts:55-58`'s package-wide thresholds
  (statements/lines/functions/branches ≥90) plus the standing changed-line
  discipline; the config's own comment records a ~20-branch cushion
  (90.23% at the #314 head), so branches added by the six `.tsx` class
  additions spend from that cushion. CSS files are not coverage-instrumented
  (`include: src/**/*.{ts,tsx}`), so pin files are the substantive test
  surface (no synthetic coverage tests — pyramid invariant holds: pins
  verify the presentation contract, mirroring the overview tier).
