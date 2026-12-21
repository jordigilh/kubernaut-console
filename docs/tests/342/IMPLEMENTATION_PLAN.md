# Implementation Plan: #342 — ui-core dts strict-mode source debt (A+: fix all source-file errors + loud build gate)

## 0. Bounding (owner directives, standing)

- Owner ratified direction **A+** (2026-12-20, interactive session): fix the 42
  dts-plugin strict errors, add a build gate that fails on dts diagnostics, AND
  also fix the remaining non-test-file `tsc -b` source debt (findLast family,
  query-intent, approval-dedup, and the src/test browser harness).
- Merge discipline: dead-but-tested layering, no dual mode, no feature flag;
  the owner merges. No force-push. No CodeRabbit-thread resolution without
  owner authorization.
- Gates: ui-core vitest green; coverage ≥90% changed lines AND branches;
  eslint 0 errors; `tsc -b` zero new-error FILES vs the main baseline
  (main = 4248643: 244 errors / 24 files). This plan only REMOVES errors; the
  arithmetic below must hold at every commit.
- Type-only fixes get no new runtime test cells (no behavior change to pin);
  the regression guard (§5) is the test for this work. Existing suites must
  stay green and provide the changed-line coverage.

## 1. Problem (issue #342, verified from source)

`pnpm build` in `packages/ui-core` exits 0 while the dts plugin (vite-plugin-dts
5.1.2 → unplugin-dts 1.1.2) logs strict-mode TS errors as non-fatal diagnostics.
CI runs `pnpm build` and `verify:declarations` (which checks only the emitted
dist), so source-level strict debt regresses silently.

### Debt inventory (re-verified on this branch @ 4248643)

`tsc -b` main baseline: **244 errors / 24 files**. Of those, **71 errors in
9 non-test files** are the A+ scope; the other ~173 stay (test-file typing debt,
out of scope):

| File | Errors | Root cause |
|---|---|---|
| `src/console/fixture-scope.tsx` | 35 | `FixtureView` reuses public `FixtureScopeProps` (all props optional), so `view`/`access`/`scope` are `\| undefined` throughout; plus `access` typed `("overview"\|"resources"\|"clusters")[]` where `FixtureShell` wants `readonly NavigationId[]` |
| `src/components/ChatContainer.tsx` | 23 | 11× `findLast` (TS2550) + 11× implicit-any params (TS7006) — lib predates ES2023; + 1× TS1009 trailing comma in `Component<…, >` type args |
| `src/test/console-foundation-browser.tsx` | 3 | `LiveReadView` screen union missing `"not-mounted"` (TS2367); `CrashFixture` inferred `() => void`, not JSX-valid (TS2786 ×2) |
| `src/hooks/useChat.ts` | 3 | `history?.store…` optional-chained but `history.onPeerKept?.()` etc. not; branches unreachable when `history` is undefined (TS18048) |
| `src/lib/approval-dedup.ts` | 2 | `findLastIndex` + implicit any (lib) |
| `src/lib/query-intent.ts` | 2 | `findLast` + implicit any (lib) |
| `src/lib/approvals-session.ts` | 1 | `onServerDispatchError` param declared non-optional vs `ScopedMcpClientOptions`'s `McpResult["error"]` (includes undefined) — but the client only invokes it guarded-non-undefined (TS2322) |
| `src/console/clusters-read.ts` | 1 | `WIRE_STATES.includes(x as T)` guard does not narrow `body.state` (TS2322) |
| `src/console/clusters-page.tsx` | 1 | `sameRequest` predicate does not narrow `live.request` for `clusterId` access (TS2339) |

The dts plugin surfaces exactly the 42 non-findLast source errors above (it
excludes tests and already uses a newer lib), which is what the issue reports.

## 2. Decisions

| ID | Decision | Rationale |
|---|---|---|
| D1 | Fix at source; no suppression baseline | Gate-with-baseline (option B) keeps the debt; owner chose A+. All fixes are behavior-neutral type-level corrections. |
| D2 | findLast family (26 errors, 3 files) fixed by bumping ui-core `tsconfig.json` `target` to `"ES2023"` | **Spiked**: 244 → 218 errors, zero new. The runtime already requires `findLast`/`findLastIndex` unconditionally; ES2023 is a browser-baseline claim the shipped code already makes. No code churn at 13 call sites. |
| D3 | fixture-scope: tighten `FixtureView`'s prop type (required `scope: string; topology: Topology; initialScreen: FixtureScopeScreen; status: ReadStatus; access: readonly NavigationId[]`); the remaining optional props (`embedded?`, `onNavigate?`, `data?`, `variant?`, `message?`, `onRetry?`) carry over as in the current signature | One root cause collapses all 35. Implemented as an inlined `Omit<…> & {…}` intersection in the signature (no named alias). `FixtureView` is module-internal with exactly one caller; the exported `FixtureScope` keeps the public optional-props API and applies the defaults, so no caller changes. |
| D4 | useChat: `history?.onPeerKept?.()` (useChat.ts:1435), `history?.onDegraded?.()` (:1437), `history?.onPeerKeptReset?.()` (:1439) | `discard` can only equal `"skipped-peer"`/`"skipped-unreadable"`/`"removed"` when `history` is defined (it comes from `history?.store…`), so the optional chains are behavior-identical. The sites at :464/:484 live in `rekeyStoreAfterRotation` where `history` is a required parameter — not touched. |
| D5 | approvals-session/scoped-mcp-client: narrow `ScopedMcpClientOptions.onServerDispatchError` param to `Exclude<McpResult["error"], undefined>` | The only invocation (`scoped-mcp-client.ts:272-273`) is guarded by `dispatchOutcome.genuine &&` — never undefined. Narrowing makes the declared type truthful; `ApprovalsSessionOptions`'s callback (approvals-session.ts:110, one param, no `info`) is then assignable, clearing the TS2322. Verify no other implementor breaks (producers of callbacks with wider params remain assignable — contravariance-safe). |
| D6 | clusters-read: extract `isConsoleWireState(value: string): value is ConsoleWireState` type predicate; keep the same WIRE_STATES rejection set | Behavior-identical narrowing; the guard becomes a predicate TS can use. |
| D7 | clusters-page: restructure `sameRequest` as `live.request.kind === request.kind && (request.kind === "list" \|\| (live.request.kind === "detail" && live.request.clusterId === request.clusterId))` | The added `live.request.kind === "detail"` check is logically implied by the first conjunct (already checked equal to `request.kind`, which is `"detail"` there), so the predicate evaluates identically. |
| D8 | ChatContainer TS1009: remove the trailing comma in the `Component<…, >` type arguments | Real tsc syntax error (esbuild tolerates it); the declaration for `PanePresenterBoundary` is currently not tsc-parseable. |
| D9 | Browser harness: widen `LiveReadView`'s `screen` union to include `"not-mounted"`, and annotate `function CrashFixture(): never` | Both preserve exact runtime behavior; the `"not-mounted"` branch already exists (line 112). |
| D10 | Loud gate: `afterDiagnostic` hook in `packages/ui-core/vite.config.ts` that throws when any Error-category diagnostic exists | unplugin-dts 1.1.2 exposes `afterDiagnostic?: (diagnostics: readonly ts.Diagnostic[]) => MaybePromise<void>`. Throwing fails `vite build` (exit ≠ 0), and CI runs `pnpm build` (ci.yml "Build all packages"), so CI fails loudly. Matches the issue's "fail the build / gate them in CI" alternative. |

## 3. Fix plan (per file, all in `packages/ui-core`)

1. **tsconfig.json** — `"target": "ES2022"` → `"ES2023"` (D2). Verify: tsc -b
   error count drops by exactly 26, no new errors; `vite build` unchanged
   output; `verify:declarations` green.
2. **fixture-scope.tsx** — add `FixtureViewProps` (D3); `FixtureView` signature
   switches to it. All 35 errors collapse. Check: no other module references
   `FixtureView` (module-internal).
3. **useChat.ts** — three `history?.` chains (D4).
4. **scoped-mcp-client.ts** + **approvals-session.ts** — option type narrowed
   (D5); confirm `observeServerDispatchError` accepts the narrowed type.
5. **clusters-read.ts** — wire-state type predicate (D6).
6. **clusters-page.tsx** — `sameRequest` restructure (D7).
7. **ChatContainer.tsx** — remove trailing comma (D8).
8. **src/test/console-foundation-browser.tsx** — D9 (both fixes).
9. **vite.config.ts** — `afterDiagnostic` gate (D10), message referencing #342,
   listing file:line of each error diagnostic.

## 4. Baseline arithmetic (must hold at every commit)

Main baseline: 244 errors / 24 files. After A+:
244 − 26 (ES2023) − 35 (fixture-scope) − 3 (useChat) − 1 (approvals) − 1
(clusters-read) − 1 (clusters-page) − 1 (ChatContainer comma) − 3 (harness) =
**173 errors, all in test files; the 9 touched files drop to zero errors, the
other 15 baseline files keep theirs (all `*.test.*`)**. No file gains errors;
gate holds by construction, verified by probe P3.

## 5. Regression guard (the "test" for this debt work)

- The `afterDiagnostic` throw is the guard: any future strict error in
  `packages/ui-core/src` fails `vite build` and CI ("Build all packages").
- RED-style receipt (no runtime cell applicable — no behavior change): before
  landing, temporarily introduce a strict error in a scratch working-tree edit,
  run `pnpm build`, capture the failing exit and the #342-gate message, then
  revert. Quote both in §9.
- Existing runtime suites stay the behavior pin: ui-core vitest full run green
  (fixture-scope, clusters-page, clusters-read, useChat, approvals-session,
  ChatContainer all have dedicated suites).

## 6. Control-objective note

No new runtime cells land as part of the debt fix itself (superseded in §9 by
the owner-directed coverage decision, which added the two tri-state cells),
so no new control-objective pins (FedRAMP AU-2/AU-3,
AC-12, SOC2 CC6.1, ASVS V4/V5.1, WCAG) are introduced by this PR. The guard
itself is tooling (CI integrity), aligned with the SA-11-style build gates
already in ci.yml. Changed source lines sit in files covered by existing
suites; coverage ≥90/90 verified on the changed files by probe P3.

## 7. Probes

- **P1 (done)**: dts build error list on main — 42 errors / 6 files, captured
  (receipt in §9).
- **P2 (done)**: ES2023 spike — 244 → 218, only removals (diff receipt in §9).
- **P3**: full gates post-fix — ui-core vitest + coverage on changed files;
  eslint; `tsc -b` error-count/file diff vs main baseline (expect §4 numbers);
  `pnpm build` exit 0 with zero dts diagnostics; `verify:declarations` green.
- **P4**: gate RED receipt — scratch strict error → build fails (§5).
- **P5**: `verify:oas` and `check-console-screen-styles` unaffected (build
  output unchanged apart from no-op emit changes).

## 8. Risks & self-consistency

- **ES2023 lib shift changes overload resolution elsewhere** — refuted by
  spike P2 diff (only removals); re-verified at P3.
- **FixtureView prop tightening breaks callers** — refuted: module-internal
  component, single call site (`FixtureScope`) already passes all required
  values with defaults; verified by reference search in implementation.
- **Narrowing `onServerDispatchError` breaks implementors** — contravariance
  makes wider-param callbacks still assignable; only approvals-session
  constructs the options. Verified by reference search.
- **`afterDiagnostic` does not receive semantic strict diagnostics or does not
  fail the build** — resolved empirically at P4 before landing; fallback (if
  the hook never fires): programmatic tsc gate script with the same semantics.
- **dts plugin already uses a newer lib, so D2 changes nothing for the dts
  output** — consistent: the dts 42 are disjoint from the findLast 26.
- Selection/presentation predicates: no runtime predicate changes anywhere
  except D7's logically-implied conjunct — evaluated identically for every
  input (case analysis: request.kind ∈ {list, detail}).
- Plan sections §1 (inventory), §3 (fixes) and §4 (arithmetic) recount the
  same 71 errors against the same file list; §5's guard and §10's PR scope both
  reference only ui-core build files — reconciled.

## 9. Execution record (append during execution)

- **Pre-implementation adversarial loop, round 1** (fresh-context subagent,
  2026-12-20): verdict sound, zero Major findings; all load-bearing claims
  independently reproduced (244/24 baseline, 42 dts errors, ES2023 spike 218).
  Minors applied to this plan: §4 file-count inversion (9 files drop to zero,
  not 15), D3 optional-prop carry-over spelled out, D4 callback names
  corrected (onPeerKept/onDegraded/onPeerKeptReset), D5 "matches exactly" →
  "assignable". Watch item carried to P3: ChatContainer must drop 23→0 (TS1009
  may mask follow-on errors; reviewer pre-inspected `PanePresenterBoundary`
  and expects none). Environment note: local `pnpm build` needs CI-style env
  (pnpm deps-status check); invoke vite directly for local probes.

- **Implementation receipts (2026-12-20):**
  - All 9 files + tsconfig + gate implemented on `fix/342-dts-strict-debt`.
  - Post-implementation adversarial review, round 1 (fresh-context subagent,
  2026-12-20): verdict sound, zero Major findings; all hunks line-traced
  type-only, cells verified discriminating (misrouting fails them), gate
  mechanics confirmed. Minors applied to this plan: §9 P3 receipt corrected to
  175/15 (the two new cells' partial store mocks add 2 TS2345s to an
  already-baseline-error file — zero new-error FILE gate holds), D3 wording
  aligned with the inlined intersection, §6 no-new-cells claim annotated as
  superseded by the §9 owner decision.
  - P3: `tsc -b` (ui-core) = **175 errors / 15 files, all `*.test.*`** (173
    baseline test-file debt + 2 from the new cells' partial store mocks,
    pattern-identical to cell -021's pre-existing TS2345) — the 9 touched
    source files drop to zero; no file gains errors, so the zero-new-error-FILE
    gate holds; the §4 arithmetic applies to the pre-cells tree.
  - P3: ui-core vitest full run **2885 passed / 2 skipped** (2883 pre-cells + the
    two owner-directed cells); overall coverage
    93.42% statements / 90.46% branches. eslint 0 errors (5 pre-existing
    warnings on untouched effect lines, pattern-consistent with the host).
    `verify:declarations` green; `verify:oas` green (declarations reproduce
    byte-for-byte). Gated `vite build` exit 0 with **zero** dts diagnostics.
  - P4 (gate RED receipt): scratch strict error (`const x: string = undefined`
    in fixture-scope.tsx) → `vite build` **exit 1** with
    `[dts] 1 TypeScript diagnostic error(s) — failing the build (#342 strict-mode gate):`
    and the TS2322 detail; scratch reverted, build re-verified green.
  - **Owner decision (coverage gate, 2026-12-20):** type-only changed lines in
    `useChat.ts` (1435/1437, the skipped-peer / skipped-unreadable discard
    branches) were uncovered — and equally uncovered on main. Owner chose to
    **add two cells** rather than waive: `UT-CONSOLE-199-022` (skipped-peer →
    onPeerKept notice, not onDegraded; reset proceeds) and
    `UT-CONSOLE-199-023` (skipped-unreadable → onDegraded notice, not
    onPeerKept; reset proceeds), pinning the #167 discard tri-state routing
    (SOC2 CC6.1 pinned in comments). Both green; changed-line coverage now
    7/7 executable changed lines.
  - **CI flake receipt (2026-12-21):** the standalone `UT-CONSOLE-169-051`
    "wires a host-supplied live audit adapter" cell (self-documented CI-load
    flake, e3a78a8 precedent) failed CI attempts 1–2 with an Overview-route
    DOM at waitFor failure; green locally in ~10 attempts including
    parallel-loaded runs. Attempt 3 passed with zero changes — confirmed
    load-flake, not a diff regression (the diff is type-only, line-traced
    twice). Flake-hardening that test is out of #342 scope (owner call).
  - **CodeRabbit final review:** "No actionable comments were generated."
    Merge-risk rated Moderate — the intended policy consequence of the new
    release-blocking gate, not a defect finding.

- P1 receipt: `pnpm build` on 4248643 exits 0; dts logs 42 errors (TS1009 ×1,
  TS18048 ×27, TS2322 ×5, TS2339 ×3, TS2345 ×6) across fixture-scope.tsx (35),
  useChat.ts (3), approvals-session.ts, clusters-read.ts, clusters-page.tsx,
  ChatContainer.tsx (1 each).
- P2 receipt: with `target: ES2023`, `tsc -b` emits 218 errors; the diff vs the
  244 baseline is exactly the 26 findLast-family errors (11× TS2550 + 11×
  TS7006 in ChatContainer.tsx, 1× each in approval-dedup.ts and query-intent.ts
  plus their TS7006 pairs). No additions.

## 10. PR scope

Single PR off `fix/342-dts-strict-debt` (from main 4248643): the 9 file fixes +
tsconfig + vite gate + this plan. Closes #342. The owner merges.
