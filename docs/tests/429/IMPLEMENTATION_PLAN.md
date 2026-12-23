# Implementation Plan: #429 — Fold the console family onto the #402 canonical forms

**Status: DRAFT — pending owner review, then the pre-implementation adversarial loop. No implementation code before both.**

## 0. Contract of record

| Artifact | Value |
|---|---|
| Branch | `feat/429-canonical-forms` @ `8b53fdf` (based on `feat/397-terminal-followup`; **PR base is `feat/397-terminal-followup`, stacked under PR #428's parent line** — NOT main). **Deliberate divergence from the issue's "Branch from `origin/main`" discipline line, owner-visible:** the canonical forms this issue folds onto (#402's `rfc3339.ts`/`non-empty-string.ts`, #428's null-prototype `STATE_MAP` reference) exist in-tree ONLY on the `feat/397-terminal-followup` line (PR #428, merged there, not main) — branching from main would make the fold targets absent. Recorded for the owner's ratification on the issue. |
| Canonical forms (in-tree) | `packages/ui-core/src/lib/rfc3339.ts` (`isValidRFC3339Timestamp`, `RFC3339_SHAPE`), `packages/ui-core/src/lib/non-empty-string.ts` (`nonEmptyString`), `packages/ui-core/src/console/session-transcript-read.ts:138` (the null-prototype `STATE_MAP` reference implementation) |
| Fold targets | `console/executions-read.ts`, `console/execution-history-read.ts`, `console/audit-adapter.ts` |
| Issue | jordigilh/kubernaut-console#429 (the #428 sibling-sweep receipts: clause (b) — pre-existing code outside #428's diff) |

## 1. Outcome

Three private near-copies of #402 canonical forms collapse onto the canonical modules. Every acceptance/rejection semantic delta between the private copy and the canonical form is probed, receipted in this plan, and pinned by a discriminating test cell (RED confirmed pre-fold where behavior changes). No new feature surface; no wire-contract change; the frozen-contract adapters keep their vocabularies and fail-closed disciplines exactly, only the *shared predicate/helper/map shape* changes.

## 2. Probed delta matrices (receipts; probes run under this worktree's Node 26 / V8 on 2026-12-23)

### 2.1 Fold A — the sibling RFC3339 validators → `isValidRFC3339Timestamp`

Both siblings' private `isValidRfc3339` (executions-read.ts:151-166, execution-history-read.ts:160-175) replaced by the canonical predicate. Probed per-value class (`Date.parse` probe + code diff):

| Input class | executions-read (today) | history-read (today) | canonical | Delta |
|---|---|---|---|---|
| Hour 24, e.g. `2026-12-14T24:00:00Z` | **ACCEPTED** (no clock-field checks; V8 `Date.parse` is finite and rolls to next midnight — probed: `parse: true`) | rejected (hour<24 check) | rejected | **BEHAVIOR FLIP on the executions family — RED cell** |
| Minute 60 / second 60 (incl. leap seconds `23:59:60Z`) | rejected (parse is NaN — probed) | rejected | rejected (explicit + parse) | parity |
| Comma fraction `10:00:00,123` | rejected (shape) | rejected (shape) | rejected (shape) | parity |
| Out-of-range offset `+25:00`, `+99:99` | rejected (parse) | rejected (parse) | rejected (explicit range check AND parse) | parity |
| Offset boundary `±24:00`, `+00:60` | rejected (parse NaN — probed) | rejected | rejected (explicit + parse) | parity |
| Hour 24 with fraction `24:00:00.5Z` | rejected (parse NaN — probed) | rejected | rejected | parity |
| Space separator / lowercase `t`/`z` permissive forms | accepted | accepted | accepted (normalized before parse) | parity — the family-wide disposition (rfc3339.ts header) |
| Impossible calendar `2026-02-30`, `2026-13-45` | rejected (month/day/leap checks) | rejected | rejected (same algorithm) | parity |
| Nanosecond fractions, offset-equality comparisons | untouched — `instantLess` (execution-history-read.ts:219) is a *comparator*, NOT the validator; **not folded**, UT-CONSOLE-381-118/119 unchanged | | | non-goal |

The only acceptance flip is hour-24 on the executions family. The canonical's explicit clock-field checks are the strict layer the history sibling already carries (its own docstring at execution-history-read.ts:153-159 names exactly this rationale); the executions sibling never had them — the fold is the family-wide decision #429 exists to make. **Family remains split post-fold (adversarial round-1 finding 4):** the six shape-only `RFC3339_PATTERN` siblings (policy-context-read.ts:101, policy-scope, clusters, investigations, resources, +verbatim copies) still accept hour-24 and `+24:00` (pinned by policy-context-read.test.ts:264,267) — that cross-family inconsistency is the #424-class non-goal below, receipted here so the residual is named, not silent. Receipt: probe output above; the history suite's hour-24 rejection cell (execution-history-read.test.ts:1049-1057, an unlabeled `it` outside the UT-CONSOLE-381-118/119 describes at :1135/:1180) already pins the rejection; the executions suite pins nothing for hour 24.

Also deleted in both files: the now-unused private `RFC3339_PATTERN` const (each is referenced only by its private validator — verified by exact-match search).

### 2.2 Fold B — the audit-adapter's `string` helper → `nonEmptyString`

`audit-adapter.ts:91` `const string` is NOT trim-gated; `nonEmptyString` IS trim-gated and returns passing values untrimmed (non-empty-string.ts:2-9 names this exact divergence as the family decision). Folding changes behavior on whitespace-only (`" "`) inputs at every call site. Full call-site inventory (rg-verified, all `string(...)` uses in the file):

| Call site | `" "` today | after fold | Delta class |
|---|---|---|---|
| `mapEvent`: `id` | **recorded** — `validRouteParameter(" ")` is TRUE (routes.ts:212 rejects only `""`/`.`/`..`, probed) → a whitespace id renders an unaddressable event row | malformed event → whole-page unavailable | **BEHAVIOR FLIP — RED cell** |
| `mapEvent`: `time`, `action`, `outcome`, `actor.name` | **recorded verbatim** (`" "` is truthy) | malformed event → whole-page unavailable | **BEHAVIOR FLIP — RED cells** |
| `mapEvent`: `version`, `category` | `" "` recorded (not `"Unknown"`) | `"Unknown"` degradation | **BEHAVIOR FLIP — RED cell** |
| `mapEvent`: `actingUser` | `" "` recorded | `undefined` | **BEHAVIOR FLIP — RED cell** |
| `mapPage`: `state` | `STATE_MAP[" "]` undefined → unknown state | `undefined` → unknown state (same message) | none visible (pin a parity cell) |
| `mapPage`: `message` (state-only arm) | `" "` surfaced | pinned fallback message | **BEHAVIOR FLIP — RED cell** |
| `mapPage`: `correlation_id`, `case_id` | `" "` is truthy → **page renders** with whitespace identity | malformed page | **BEHAVIOR FLIP — RED cell** |
| `mapPage`: `completeness` | `" "` rendered (or `"  (truncated)"`) | `"Unknown"` | **BEHAVIOR FLIP — RED cell** |
| `mapPage`: `nextCursor` | `" "` surfaced with `hasMore: true` | `undefined` (conservative has-more without token — the same shape executions-read documents) | **BEHAVIOR FLIP — RED cell** |
| `mapNotFound`: `state` | undefined → undeployed | undefined → undeployed | none visible (parity cell) |
| 400 handler: `problem.detail` / `problem.title` | `" "` surfaced in the rejection message | falls through to the plain message | **BEHAVIOR FLIP — RED cell** |

Every flip is toward fail-closed/degradation — the point of the fold. `optionalString` (line 92) is untouched. `followupString` (line 118) is untouched (validate-and-throw, a different contract). The helper's local name `string` disappears; all references become `nonEmptyString` imports.

### 2.3 Fold C — the audit-adapter's `STATE_MAP` → the null-prototype map

Plain literal (audit-adapter.ts:80-89) lets `state: "__proto__"` resolve through the prototype chain to `Object.prototype` — a truthy non-status that sails past the `undefined` check (the #428-fixed defect, session-transcript-read.ts:135-146 is the reference). Fold the shape verbatim (`Object.assign(Object.create(null) as Record<...>, {...})`).

**Vocabulary is NOT folded:** the audit family's wire vocabulary includes `missing` (an actual wire label for this family, pinned by UT-CONSOLE-199-AUDIT's state-only loop including `["missing","missing",...]`); the transcript family deliberately rejects `"missing"` as a wire state. The fold is the *prototype hardening only*; the key set stays exactly the audit family's eight keys.

**RED cell:** a 200 body with `state: "__proto__"` today returns a page whose `status` is `Object.prototype` (a truthy non-status object that survives the unknown-state check and flows into the success path) — after the fold it fails closed as the honest unknown state. Confirmed by code trace of mapPage:231-232 pre-fold.

## 3. Architecture (files touched)

| File | Change |
|---|---|
| `packages/ui-core/src/console/executions-read.ts` | Delete `RFC3339_PATTERN` + `isValidRfc3339`; `import { isValidRFC3339Timestamp } from "../lib/rfc3339"`; `asDate`/`validOptionalDate`/`parseEnvelope`/freshness checks call the canonical. Header note receipting the fold + the hour-24 delta. |
| `packages/ui-core/src/console/execution-history-read.ts` | Same deletion/fold (its clock-field docstring rationale moves to the canonical's header, already there). `instantLess` untouched. |
| `packages/ui-core/src/console/audit-adapter.ts` | Delete `const string`; `import { nonEmptyString } from "../lib/non-empty-string"`; replace all 17 uses (mapEvent 159-210, mapPage 230-273, mapNotFound 282, 400-handler 369). `STATE_MAP` → null-prototype form. Header notes receipting both folds. **Note:** `validRouteParameter(" ")` is deliberately TRUE today (routes.ts:213 keeps padded route segments addressable) — the fold's whitespace-id fail-closed is a DELIBERATE divergence from that helper's own scope, named here so the review trail shows it was weighed: the trim-gate is the audit family's identity decision, not a routes.ts change. |
| `packages/ui-core/src/lib/rfc3339.ts`, `non-empty-string.ts` | Prose-only: the header "SIBLING NOTE" comments that named this consolidation as #424-class family debt are updated to point at #429 as the delivered fold. No behavior change. |
| Tests | `executions-read.test.ts`, `execution-history-read.test.ts`, `audit-adapter.test.ts` — new cells per §4. |

No changes to `rfc3339.ts`, `non-empty-string.ts`, or `session-transcript-read.ts` — the canonical forms are the destination, not the edit surface. (Their header "SIBLING NOTE" comments that named this consolidation as #424-class family debt are updated to point at #429 as the delivered fold — prose-only.)

## 4. Test plan (discriminating cells; RED confirmed pre-fold for every behavior-flip cell)

**Fold A — executions family (UT-CONSOLE-429-EXE-):**
- **RED (flip):** `observed_at`/row/record dates with `T24:00:00Z` rejected → whole-read unavailable (today: accepted, provenance carries hour-24 string). Pin at `parseEnvelope` (observed_at, freshness.as_of) and `validOptionalDate` (created/started/completed) seams.
- Parity: minute-60/second-60/leap-second rejected; comma fraction rejected; `+25:00` offset rejected; space-separator and lowercase `t`/`z` accepted; `2026-02-30` rejected; `2028-02-29` accepted. (Mirrors the history suite's existing hour-24 cell and the canonical's UT-CONSOLE-402-RFC matrix, so both siblings now pin the same family contract.)

**Fold A — history family (UT-CONSOLE-429-HIS-):** parity-only cells (hour-24 already pinned by the existing suite; add the offset-range and comma-fraction arms at the envelope seam if unpinned there — sweep during implementation).

**Fold B — audit family (UT-CONSOLE-429-AUD-):** one RED cell per delta class in §2.2's table (whitespace event `id`/time/action/outcome/actor.name → fail-closed; Unknown degradation for version/category; actingUser drop; message fallback; malformed page on whitespace correlation_id/case_id; completeness Unknown; nextCursor withheld; 400-detail fallback) plus parity cells for state/mapNotFound. Each names the trim-gate as the family decision and cites non-empty-string.ts.

**Fold C — audit family (UT-CONSOLE-429-AUD-):** **RED:** `state: "__proto__"` → unavailable unknown-state (today: status is `Object.prototype`); parity: all eight vocabulary keys still map (including `missing`), `garbage_state` still unknown.

**Control objectives pinned in test comments:** FedRAMP AU-2/AU-3 (audit evidence is validated, never fabricated from whitespace), SI-10 (information-input validation at the adapter gate), OWASP ASVS V5.1/V4 (input validation, anti-prototype-pollution). AC-12 coverage where the audit page feeds session surfaces.

## 5. Gates

1. `cd packages/ui-core && pnpm test` — full suite, changed-line and changed-branch coverage ≥90%; rerun on audit-live timeout flakes (loaded machine) before diagnosing.
2. `npx eslint src` — 0 errors.
3. `pnpm run build` — the #342 strict dts gate (never plain tsc).
4. `python3 scripts/check-console-api-locations.py` from repo root.
5. Pre-CodeRabbit OCR gate: `OCR_GATE_BASE=origin/feat/397-terminal-followup ~/.config/opencode/plugins/ocr-gate/ocr-gate-run.sh` (no `--ack`; escalate to owner rather than self-acking).
6. PR opened against `feat/397-terminal-followup`; owner merges.

## 6. Non-goals / guardrails

- `instantLess` and the nanosecond-precision cells (UT-CONSOLE-381-118/119) untouched.
- The other #424-class family debts (deadline-race pattern, budget clamps, token sanitizer, six verbatim `RFC3339_PATTERN` shape-only siblings in clusters-read et al.) are OUT of scope — one issue, one PR.
- No wire-contract changes, no vocabulary changes, no new exports from the canonical modules.
- Owner-dispositioned residuals from #379/#380 remain untouched.
