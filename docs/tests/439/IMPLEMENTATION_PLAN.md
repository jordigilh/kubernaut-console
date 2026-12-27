# Implementation Plan: #439 — Fold the shape-only RFC3339_PATTERN siblings onto `isValidRFC3339Timestamp`

**Status: DRAFT — pending owner review, then the pre-implementation adversarial loop. No implementation code before both.**

## 0. Contract of record

| Artifact | Value |
|---|---|
| Branch | `feat/439-rfc3339-shape-siblings` — code base `5dc3347` (= `origin/feat/397-terminal-followup`, includes PR #433 / the #429 fold) + this plan commit (docs-only). **PR base is `feat/397-terminal-followup`, stacked — NOT main** (the owner-ratified divergence, #429 issuecomment-8000715323: `lib/rfc3339.ts` exists only on this line). |
| Canonical form (in-tree, DESTINATION) | `packages/ui-core/src/lib/rfc3339.ts` (`isValidRFC3339Timestamp`, `RFC3339_SHAPE`) — behavior FROZEN; prose SIBLING NOTE update only |
| Issue | jordigilh/kubernaut-console#439 |

## 0.1 Preflight findings that amend the issue (owner decisions needed)

The issue's site list and probe facts were written against an older tree. Three
amendments, all verified in-tree at `5dc3347`:

1. **workflows-read.ts carries NO RFC3339_PATTERN — the fold is FIVE sites, not six.**
   Probed: repo-wide grep for the pattern finds only the five files below; `git log --oneline -S RFC3339_PATTERN -- packages/ui-core/src/console/workflows-read.ts` returns NOTHING (the file never carried it, on any branch); `git show origin/feat/397-terminal-followup:...workflows-read.ts | grep` — no pattern on the base branch either. workflows-read.ts has no timestamp validation surface (no `observed_at`/`as_of`/`Date.parse`/`isFinite` — grep-verified). The issue's sixth site appears to be a stale carry-over from #429's §2.1 prose ("clusters-read et al."). **Ask: confirm five-site scope, or name the intended sixth surface.**
2. **policy-context-read.ts is NOT shape-only — it carries the FULL calendar/clock/offset validator** (`isValidTimestamp`, lines 115-134, from the #234/#246 hardening): month/day/leap checks, `hour > 23 || minute > 59 || second > 60`, offset range check. No finite-parse half. Its deltas vs canonical are therefore NARROW (§2.5).
3. **The issue's "known probe facts" are stale in-tree:** policy-context-read.test.ts:264/267 pin hour-24 (`24:00:00Z`) and offset `+24:00` as **REJECTED** (they sit inside the UT-CONSOLE-234-HARDEN "rejects impossible calendar dates and clock values" cell) — NOT pinned as acceptance. The #429 plan §2.1's claim ("still accept hour-24 and +24:00, pinned by :264,267") predates the #234 hardening's merge order as expressed in the current tree. The actual acceptance pin that flips is the LEAP-SECOND cell at test line 280 (`"2028-02-29t23:59:60z"` accepted — `second > 60` allows second==60 at ANY minute; canonical rejects `second > 59`).

## 1. Outcome

The console family's five private RFC3339 predicates collapse onto the canonical
`isValidRFC3339Timestamp`. Every acceptance/rejection semantic delta per site is
probed, receipted here, and pinned by a discriminating test cell (RED confirmed
pre-fold for every behavior flip). No wire-contract change; adapters' vocabularies
and fail-closed semantics frozen; the family stops being split (post-#429
residual closed: every console timestamp consumer now applies ONE predicate).

## 2. Probed delta matrices (receipts; probes run under this worktree's Node 26 / V8 on 2026-12-23)

Probe script: shape (`RFC3339_PATTERN.test`), raw `Date.parse`, canonical
`isValidRFC3339Timestamp` — all three run per value; output quoted per class below.

### 2.1 The four shape-only sites (clusters, investigations, resources, policy-scope)

Predicate today: `RFC3339_PATTERN.test(value)` — regex ONLY, no parse, no calendar.
Identical pattern const in all four files (grep-verified verbatim).

| Input class (probed value) | shape-only today | canonical | Delta |
|---|---|---|---|
| Hour 24 `2026-12-14T24:00:00Z` | **ACCEPTED** (shape passes; parse FINITE — rolls to next midnight) | rejected (`hour > 23`) | **FLIP — RED** |
| Hour 24 + fraction `24:00:00.5Z` | **ACCEPTED** (shape; parse NaN never consulted) | rejected | **FLIP — RED** |
| Minute 60 `10:60:00Z` | **ACCEPTED** (shape; parse NaN never consulted) | rejected | **FLIP — RED** |
| Second 60 (any minute, incl. leap `23:59:60Z`), second 61 | **ACCEPTED** (shape) | rejected (`second > 59`) | **FLIP — RED** |
| Out-of-range offsets `+25:00`, `±24:00`, `+00:60`, `+99:99` | **ACCEPTED** (shape) | rejected (offset range + parse) | **FLIP — RED** |
| Impossible calendar `2026-02-30`, `2026-13-01`, non-leap `2027-02-29` | **ACCEPTED** (shape; parse FINITE, silently rolls — probed) | rejected (calendar) | **FLIP — RED** |
| Comma fraction `10:00:00,123` | rejected (shape) | rejected (shape) | parity |
| Baseline `10:00:00Z`; `-00:00`; `0000-01-01T00:00:00Z`; leap-year `2028-02-29`; space separator; lowercase `t`/`z` | accepted | accepted | parity |

Every flip is toward fail-closed — the family-wide decision #429 made for the
executions family, now extended to the last split sites.

**Per-site seams (consumer inventory; every consumer of the predicate in the file is the fold's blast radius):**

- **clusters-read.ts** — const :46; ONE consumer: `parseEnvelope` observed_at gate (:98). (The envelope's `freshness.as_of` is deliberately unvalidated — comment :114-116 — untouched.)
- **investigations-read.ts** — const :48; THREE predicate consumers: `asOptionalDate` (:200, feeding `validOptionalDate` :204 → FOUR row-gate groups: item `started_at`/`completed_at` :259, `attribution.operator_audit.last_modified_at` :386, `firing_time`/`received_time` :427, lifecycle `started_at`/`completed_at` :432), `parseEnvelope` observed_at (:219), workspace `lifecycle.phase_progress` time values (:351). One RED cell at `asOptionalDate` covers all four gate groups (single helper).
- **resources-read.ts** — const :94; TWO consumers: `wireFreshness` as_of (:158), `parseListEnvelope` observed_at (:174).
- **policy-scope-read.ts** — const :99; THREE consumers: `wireHistoricalEvaluation` observedAt (:149), `wireFreshness` as_of (:165), envelope observedAt gate (:290).

### 2.2 policy-context-read.ts (the hardened sibling)

Predicate today: `isValidTimestamp` (:115-134) = shape + calendar + clock
(`second > 60` — second==60 KEPT as leap-second lenience, at any minute) + offset
range; NO finite-parse half. FIVE direct consumer callsites: :179 (optional
observedAt), :187 (required observedAt in `wireEvaluation`, which also serves the
recentEvaluations arm via `wireEngine`), :224 (engine updatedAt), :259 (health
observedAt), :367 (freshness as_of) — each folded by replacing the
private predicate with the canonical.

| Input class | isValidTimestamp today | canonical | Delta |
|---|---|---|---|
| Second 60, any minute (`23:59:60z` leap; `10:00:60Z` ordinary) | **ACCEPTED** (documented lenience, docstring :109-110; PINNED accepted at test :280) | rejected (`second > 59` — rfc3339.ts header: unrepresentable via Date.parse) | **FLIP — RED; the existing acceptance pin at :280 flips RED** |
| Hour 24 / minute 60 / second 61 / `+24:00` / `+00:60` / `+25:00` / `2026-02-30` / `2026-13-01` / non-leap `2027-02-29` | rejected (clock/calendar/offset checks; pinned by UT-CONSOLE-234-HARDEN :256-277) | rejected | parity |
| Comma fraction | rejected (shape) | rejected (shape) | parity |
| `0000-01-01T00:00:00Z` (ISO 1 BCE, documented accepted :111) | accepted | accepted (probed: parse FINITE) | parity |
| `-00:00` (unknown-local-offset, documented accepted :112) | accepted | accepted | parity |

Engine footnote (probed): year `0000`-`0099` strings parse FINITE in V8 only
because `Date.parse` maps sub-0100 ISO years onto 1900+ — an engine quirk the
canonical already accepts for the family (its header :59-62 names the analogous
space/lowercase normalization); the `0000-01-01T00:00:00Z` parity row holds on
the probed engine and a future engine change there is NOT a #439 regression.
| Space separator, lowercase `t`/`z` | accepted | accepted (normalized before parse) | parity |

The finite-parse half the canonical adds is redundant HERE for every class except
second==60 (already flipped by the clock check) — probed: all other
isValidTimestamp-rejecting classes fail shape/calendar/clock anyway, and all
accepting classes parse FINITE (incl. year 0000).

### 2.3 Sibling sweep receipts (beyond the RFC3339 predicate — owner asks)

- **Trim-gated string guards** at the six site files (13 inline occurrences:
  clusters :61,:97; investigations :247,:687; resources :144,:146,:219;
  policy-scope :133,:172,:194,:216; policy-context :215-216): inline
  `x.trim() === ""` id/field gates, consistent family-wide style. NOT near-copies
  of a canonical helper at these sites (audit-adapter's `nonEmptyString` fold was
  #429 Fold B, a different call shape). **Receipted, not folded — out of scope
  per the issue's non-goals. Ask only if the owner wants a separate issue.**
- **STATE_MAP shapes:** none of the six files carries a wire-keyed plain-literal
  lookup map (grep-verified). investigations' `stateOnly` (:224-230) is keyed by
  the `ConsoleWireState` enum AFTER `WIRE_STATES.includes` gating — `"__proto__"`
  cannot reach it. **No #428-class defect — no fold.**
- **execution-history-read.ts:200** — a captured near-copy of the pattern lives
  inside `instantLess` (the two-stage nanosecond COMPARATOR). #429 explicitly
  dispositioned `instantLess` as a comparator, NOT the validator (non-goal;
  UT-CONSOLE-381-118/119). **Carried forward unchanged.**

## 3. Architecture (files touched)

| File | Change |
|---|---|
| `console/clusters-read.ts` | Delete `RFC3339_PATTERN` (:46); `import { isValidRFC3339Timestamp } from "../lib/rfc3339"`; :98 calls canonical. Header note receipting the fold + the §2.1 flips. |
| `console/investigations-read.ts` | Same deletion (:48); fold :200/:219/:351. Header note. |
| `console/resources-read.ts` | Same deletion (:94); fold :158/:174. Header note. |
| `console/policy-scope-read.ts` | Same deletion (:99); fold :149/:165/:290. Header note. |
| `console/policy-context-read.ts` | Delete `RFC3339_PATTERN` (:101) + `isValidTimestamp` (:115-134); import canonical; fold all six consumer sites. The leap-second lenience disposition moves out (it was policy-context-local, contradicted by the family decision in rfc3339.ts's header). Header note. |
| `lib/rfc3339.ts` | **Prose-only:** the header SIBLING NOTE (:14-16) updated to name #439 as the delivered fold of the six→five siblings (receipting the workflows finding). No behavior change. |
| Tests | The five site suites — new cells per §4. |

No new exports from `rfc3339.ts`; no changes to any wire vocabulary or
fail-closed outcome shape (every folded seam keeps its existing null/undefined
"invalid" result — only WHICH values trigger it changes).

## 4. Test plan (discriminating cells; RED confirmed pre-fold for every flip)

Prefix `UT-CONSOLE-439-<SITE>` per file convention: `-CLU`, `-INV`, `-RES`,
`-SCOPE`, `-PC`. Control objectives pinned in test comments: FedRAMP AU-2/AU-3
(timestamps are validated provenance, never fabricated), SI-10 / OWASP ASVS V5.1
(input validation at the adapter gate), AC-6 fail-closed.

**Per shape-only site (CLU/INV/RES/SCOPE) — one RED cell per §2.1 flip class,
probed at that site's own seam(s):**
- RED (flips): hour-24 `T24:00:00Z` accepted→rejected; hour-24+fraction;
  minute-60; second-60 (ordinary + leap); `+25:00`; `±24:00`; `+00:60`;
  impossible calendar (`2026-02-30`, non-leap `2027-02-29`); month-13.
  Each cell names the seam's fail-closed result (envelope null / row null /
  field undefined→row null) and cites the probe receipt.
- Parity: comma fraction rejected; `-00:00`, `0000`, leap-year `2028-02-29`,
  space separator, lowercase `t`/`z` accepted.
- INV additionally probes the three distinct seams (optional-date row gate,
  envelope, phase_progress map values).

**PC — the leap-second flip:**
- RED: leap second `23:59:60z` and ordinary `10:00:60Z` accepted→rejected at the
  required-observedAt seam; **the existing acceptance pin (test :279-283) flips
  and is REWRITTEN as a rejection cell** — that cell currently pins TWO behaviors
  (leap-second `updatedAt: "2028-02-29t23:59:60z"` AND space-separator
  `observedAt: "2026-12-05 12:00:00Z"`): split it so the space-separator
  acceptance stays pinned while the leap-second value moves to the rejection
  cell — receipted as a RED-to-GREEN change in the PR body, citing rfc3339.ts's
  unrepresentability disposition, not silently edited.
- Parity cells pinning the already-hardened classes (hour-24, `+24:00`,
  `+00:60`, `2026-02-30`, `2027-02-29`) so the fold provably adds no regression
  on the #234 hardening, plus `0000` / `-00:00` acceptance (documented lenience
  the fold must preserve).

## 5. Gates

1. `cd packages/ui-core && pnpm test` — full suite; changed-line and changed-branch coverage ≥90%; rerun audit-live timeout flakes (loaded machine) before diagnosing.
2. `npx eslint src` — 0 errors.
3. `pnpm run build` — the #342 strict dts gate (never plain tsc).
4. `python3 scripts/check-console-api-locations.py` from repo root.
5. Pre-CodeRabbit OCR gate: `OCR_GATE_BASE=origin/feat/397-terminal-followup ~/.config/opencode/plugins/ocr-gate/ocr-gate-run.sh` (no `--ack`; escalate to owner rather than self-acking).
6. PR opened against `feat/397-terminal-followup`; owner merges.

## 6. Non-goals / guardrails

- No wire-contract changes; vocabularies, budgets, fail-closed semantics frozen.
- `instantLess` and its captured pattern (execution-history-read.ts:200) untouched (#429 disposition carried forward).
- Trim-gate folds and any other #424-class family debt: out of scope (§2.3 receipts).
- clusters' deliberately-unvalidated `freshness.as_of` stays unvalidated (existing comment).
- rfc3339.ts behavior FROZEN — prose header only.
- Owner-dispositioned residuals from #379/#380 remain untouched.
