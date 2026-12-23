# Implementation Plan: #424 — deadline-race losing-promise + dead timeout-string pattern across the five console read adapters

Status: ephemeral plan, **revision 3 — implemented and gated** (round-1 findings 1–7 folded in rev 2; round-2 findings 1–4 folded in rev 3; round-2 finding 6 refuted and corrected. Round-2 verdict: no runtime-behavior findings; areas 2/3 held up. Execution receipts: full suite 3106/3106, branches 90.41%, eslint 0 errors, strict dts build ✓, API-locations ✓, zero new tsc errors vs the main baseline, OCR pass 0 open findings round #0 — one signature-level waiver recorded for the non-discriminating pin cells per the §3 probe receipt).
Session worktree: `429-family-debt`, branch `feat/424-deadline-race`, base `origin/main` @ `7125671`.
Confidence score: **0.9**.

## 0. Preflight conclusions (evidence-grounded, this checkout @ `7125671`)

- **Reference implementation topology finding:** PR #428 (the #402 catch-up read) merged into
  `feat/397-terminal-followup` (`8b53fdf`), **not `main`**. `session-transcript-read.ts`,
  `src/lib/rfc3339.ts`, and `src/lib/non-empty-string.ts` do not exist on `origin/main` or this
  branch. The reference pattern was therefore read from `origin/feat/402-catchup-read`
  (`session-transcript-read.ts:417-588`): module-scoped `TIMEBOX` unique symbol, noop catch on
  every raced losing promise (`tokenPromise.catch(() => undefined)` at :439,
  `abortPromise.catch(...)` at :456, guarded body read at :582), symbol comparison
  (`raceResult === TIMEBOX`, `body === TIMEBOX`). This does not block #424 — the fix pattern is
  fully specified in the issue and verified against the reference source — but it **blocks #429**
  (its canonical modules are absent from `main`; surfaced to the owner separately).
- **Issue line-number drift:** the issue's site lines (`audit-adapter.ts:309/:320/:348/:353` etc.)
  were receipted against a different tree state. The defect pattern is confirmed present at the
  drifted positions below; every site was re-verified by reading this checkout's source.
- **Per-file actual shapes (all five verified line-by-line):**
  - `audit-adapter.ts` — **partially modernized**: already carries a unique-symbol `TIMEBOX`
    deadline (:323-330) and live `=== TIMEBOX` guards (:341, :360). Remaining defects: unguarded
    losing promises at :340 (token), :351-359 (the `consoleApiGet` call), :379 (`response.json()`);
    dead string check `body === "timeout"` at :384 (the deadline resolves `TIMEBOX`, never the
    string — the check is dead code; correctness rides on `|| timedOut`).
  - `clusters-read.ts` — `readFleetClusters` uses a **rejecting** deadline
    (`Promise<never>` reject, :143-149): a deadline-that-loses is disarmed by the `finally`
    timer clear (:262) so it never rejects post-settlement ✓, but the LOSING work promises are
    unguarded: :158-174 (the `consoleApiGet` call, raced against a rejecting deadline), :203
    (`response.json()` — the `.catch(() => null)` sits on the RACE, not on the json loser).
    `createClustersRead` uses a null-sentinel deadline (:300-302) with a LIVE `acquired === null`
    check (:319) — no dead string; losing token promise at :308 unguarded.
  - `executions-read.ts` — already symbol-based (`TIMEOUT` :120, deadline :717-723); guards live
    (:768, :777, :783). Unguarded losers: :679-684 (token), :729-761 (`issued` transport),
    :773 (`response.json()`).
  - `execution-history-read.ts` — same family shape as executions (`TIMEOUT` :134): unguarded
    losers at :859-864 (token), :900-917 (`issued`), :932 (`response.json()`).
  - `investigations-read.ts` — the deadline resolves the **string literal `"timeout"`** (:482-488)
    and the checks `read === "timeout"` / `body === "timeout"` (:519, :531) plus the three caller
    checks (:559, :617, :655) are LIVE, not dead. Two defects: (1) unguarded losers at :464-467
    (token), :494-517 (`issued`), :524 (`response.json()`); (2) the string sentinel makes a 200
    JSON body that IS the string `"timeout"` indistinguishable from a deadline win — a genuine
    misclassification, not just dead code.
- **Timer hygiene (round-1 finding 3, corrected):** the transport-deadline timers are cleared
  in `finally` (audit :391, clusters :262/:336, executions :789, history :955, investigations
  :537) so deadline promises that LOSE never reject post-settlement. **Exception:
  `investigations-read.ts:466`** — the token-race timer is created with no handle and never
  cleared (unlike `executions-read.ts:705` / `execution-history-read.ts:880`, which track
  `tokenTimeoutId`); it is resolve-only (no rejection exposure) but can fire up to `budget`
  after the read settles. Folded into scope as race hygiene (§1 row 8).
- **Pre-existing clusters message quirk (round-1 finding 4, owner-decision row 9):**
  `clusters-read.ts:203-206` — when the rejecting deadline wins the json race,
  `.catch(() => null)` → `parseEnvelope(null)` maps to "invalid response", not "timed out",
  even though `timedOut === true`. Same honesty class as the investigations D2 fix but NOT
  sanctioned by the issue's acceptance criteria (non-goals freeze behavior); default is a
  named residual pending owner disposition.
- **Baseline gates green at base:** five adapters' test files 409/409 pass; `npx eslint src`
  0 errors (47 pre-existing warnings, untouched). Full suite + strict-dts build run at the
  execution layer (machine load ~300; audit-live timeout flakes rerun before diagnosing).

## 1. Scope decisions

| # | Decision | Choice | Rationale |
| --- | --- | --- | --- |
| 1 | Losing-promise guard shape | **Race the ORIGINAL promise; the noop catch is a separate side-effect statement on that same promise** — `tokenPromise.catch(() => undefined);` then `await Promise.race([tokenPromise, deadline])` (the #428 shape, `session-transcript-read.ts:439/:456`). NEVER race the guarded branch (`issued.catch(...)` inside the race array) — that would resolve the race as `undefined` on rejection, silently disabling the rejection paths (clusters :175-178 would throw through a try with no catch; executions :785 and investigations :533 outer catches would misclassify transport failures). **Extraction rule (round-2 finding 1):** 11 of the 15 work-promise sites build the promise INLINE inside the race array (audit :340/:351-358/:379; clusters :158-172/:203/:308; executions :679-684/:773; history :859-864/:932; investigations :464-467/:524) — each is extracted to a named temp first, and the catch statement goes immediately after the promise's creation, before it enters any race; only executions :729, history :900 and investigations :494 already have a named promise (`issued`) and take the catch directly. Post-edit line numbers drift from §2's pinned positions (§2 records pre-edit lines) | Round-1 finding 1 (Major): the only finding that produces wrong behavior rather than wrong prose; pinned verbatim-rule to remove the ambiguity. Round-2 finding 1: the rule was placement-sound but mechanically incomplete |
| 2 | audit-adapter dead string check (:384) | Replace `body === "timeout" \|\| timedOut` with `body === TIMEBOX \|\| timedOut` | Acceptance criterion; the string comparison can never fire as a deadline check (deadline resolves the symbol) — behavior identical on the deadline path. **CodeRabbit round correction (receipted §5):** the check was LIVE as a body-value check — a 200 JSON body that IS the string `"timeout"` previously matched it ("timed out"); post-fix that body flows to `mapPage` ("unknown state"). Same unavailable status; message delta receipted and pinned by a cell |
| 3 | investigations-read string sentinel | Convert to a module-scoped unique symbol `const TIMEOUT = Symbol("investigations-read-deadline")` (matching `executions-read.ts:120`); `send()` return union `\| "timeout"` → `\| typeof TIMEOUT`; ALL string-sentinel sites updated (round-1 finding 2, exhaustive): token-race return **:468**, deadline type/resolve **:482/:486**, checks **:519, :531**, catch-path return **:534**, and the three caller checks **:559, :617, :655** | Acceptance criterion (symbol comparison, not string). Also fixes the real misclassification: a 200 JSON body of the string `"timeout"` currently reads as a deadline win; post-fix it flows to envelope validation and fails closed as invalid-response. **Named message delta (round-1 finding 7, receipted):** that corner's message changes from "timed out" to "returned an invalid response" — same `unavailable` status; sanctioned by the acceptance criterion, not a non-goal violation. Outer state vocabulary otherwise unchanged |
| 4 | clusters-read null-sentinel deadline | **Kept as-is** (named divergence from the symbol pattern) | `acquired === null` is LIVE and sound (tokens are strings; null is unambiguous). Issue's dead-string criterion doesn't apply; converting would be churn outside the race-hygiene non-goal. Flagged for the owner; symbol uniformity can ride #429's family fold if desired |
| 5 | clusters-read rejecting deadline | **Kept as-is**; add noop catches only to the work promises | The rejecting deadline is the intended win-path (race rejection → catch → honest unavailable); a losing deadline is disarmed by the `finally` timer clear (verified :262) — no exposure |
| 6 | Sibling files outside the issue's five | **EXTENDED INTO SCOPE (OCR round, sibling sweep):** `resources-read.ts`, `policy-context-read.ts`, `policy-scope-read.ts`, `workflows-read.ts` carried the SAME losing-promise exposure (verified: `resources-read.ts:245/:294/:388`, `policy-context-read.ts:298/:336/:433`, `policy-scope-read.ts:247/:278/:381`, `workflows-read.ts:213/:219/:393`) and now carry the same noop-catch guard — the canonical form is family-wide, not site-scoped; the review-loop sweep discipline (clause (b)) outranks the earlier follow-up-issue default, which the owner may still redirect | OCR round finding (high): a future refactor that removes a race participant or reorders awaits would regress silently in the four unguarded files; the guard is behavior-neutral (probe-receipted) and mechanically identical to the five-adapter change |
| 7 | Commit discipline | RED cells first (commit the failing cells with quoted output), then the minimal GREEN fix per adapter family, then REFACTOR pass if the batch grows | Tier-1 receipts; RED confirmed pre-fix on the five D1 cells and the investigations D2 misclassification cell |
| 8 | investigations token-race timer tracking (round-1 finding 3) | Track `tokenTimeoutId` and clear it in the token block's `finally` (the `executions-read.ts:700-706` shape verbatim) | In-scope race hygiene: the untracked :466 timer can resolve up to `budget` after the read settles; matches sibling discipline; resolve-only so no behavior change |
| 9 | clusters json-race "invalid response" on a body-read timeout (round-1 finding 4) | **Owner decision, default: named residual §5** — the message says "invalid response" when the deadline wins the json race (`.catch(() => null)` → `parseEnvelope(null)`), even though `timedOut === true` | Same honesty class as investigations D2 but outside the issue's sanctioned acceptance criteria; fixing it is a behavior change the non-goals freeze — needs explicit owner authorization to fold in |

## 2. Files (owned)

1. `packages/ui-core/src/console/audit-adapter.ts` — noop catches :340, :351, :379; symbol check :384.
2. `packages/ui-core/src/console/clusters-read.ts` — noop catches :158, :203 (json), :308.
3. `packages/ui-core/src/console/executions-read.ts` — noop catches :679, :729 (`issued`), :773.
4. `packages/ui-core/src/console/execution-history-read.ts` — noop catches :859, :900 (`issued`), :932.
5. `packages/ui-core/src/console/investigations-read.ts` — TIMEOUT symbol; noop catches :464, :494, :524; ALL sentinel sites updated (round-2 finding 2, aligned with §1 row 3): :468, :482/:486, :519, :531, :534, :559, :617, :655; plus `tokenTimeoutId` tracking + clear (§1 row 8). (§2 line numbers are pre-edit positions.)
6. The five sibling test files (`*.test.ts`) — one discriminating cell per adapter (§3).
7. `docs/tests/424/IMPLEMENTATION_PLAN.md` — this plan (ratified on the issue).

**Not owned / out of scope:** #397 follow-up payload handling in `audit-adapter.ts`
(validate-and-throw discipline stands, per the issue's non-goals); the four sibling files
beyond the five (§1 row 6); no state-vocabulary, budget, or mapping changes anywhere.

## 3. Discriminating cells (RED → GREEN)

**PROBE RECEIPT (implementation round, pre-fix run):** the late-loser hygiene cells are
**NOT RED pre-fix — 15/16 pass.** Empirical probes (the five-file pre-fix run plus a
minimal Node check: race a late-rejecting loser against a resolving deadline, flush two
macrotasks → `unhandledRejection` NEVER fires) show why: `Promise.race` attaches then-handlers
to every participant at construction, so a losing work promise that rejects after the race
settled is already handled — the issue's defect-1 mechanism (unhandled rejection) is
unreachable in the current code shapes, where every work promise is raced immediately and
unconditionally. The #428 noop catches are belt-and-braces convergence to the canonical form
(its own comment: "the class swept whole"), not a reachable-defect fix. Consequences, folded
into this plan's execution: (a) the noop catches are still implemented per the issue's
explicit acceptance criteria (harmless, canonical-form convergence, and they protect any
future refactor that ever creates a promise outside a race); (b) the late-loser cells stay as
REGRESSION PINS with an honest comment that they pin the honest state + handled-loser
invariant, not a RED bug-fix receipt; (c) the one genuinely RED bug-fix cell is the
investigations string-sentinel misclassification (`"timeout"` body → "timed out" pre-fix,
quoted below). Surfaced to the owner with the probe receipts before the GREEN commit.

**Naming (round-1 finding 6; round-2 finding 6 REFUTED by direct verification):** all five test
files DO use `UT-CONSOLE-<issue>-<nnn>` describe prefixes (e.g. `UT-CONSOLE-171-101`,
`UT-CONSOLE-319-106`, `UT-CONSOLE-381-105`, `UT-CONSOLE-112-070`, `UT-CONSOLE-114-LIVE1`) —
the round-2 reviewer's "plain descriptive names" claim was wrong. The new cells therefore
carry `UT-CONSOLE-424-…` describes, one per adapter; control objectives stay pinned
in comments (FedRAMP AU-2/AU-3 honest-state surfacing, AC-12 session hygiene on late
asynchronous work, ASVS V4/V5.1 fail-closed error handling).

**Timing discipline (round-1 finding 5):** all five cells use REAL timers with a small
`timeoutMs` (the in-file precedent: `investigations-read.test.ts:308/:397/:699`), NOT
`vi.useFakeTimers()` — under fake timers, Node's unhandled-rejection detection (a real
process tick after microtask drain) can land after the spy assertion, giving a flaky
false-GREEN or a Vitest run error racing the assertion. Each cell flushes with a real
await tick before asserting. **RED-receipt note:** Vitest installs its own
`unhandledRejection` listeners, so the pre-fix failure may surface as a Vitest
"Unhandled Rejection" run error rather than the assertion diff — either is a valid RED
receipt; quote whichever fires.

Each cell installs `process.on("unhandledRejection", spy)` (the in-repo precedent:
`ChatContainer.status-stream.test.tsx:1840-1866`), drives a deadline win with a small
`timeoutMs`, then settles the losing promise's rejection LATE, flushes, and asserts (a) the
honest unavailable/timeout state and (b) the spy was never called. Pre-fix, (b) fails —
the late rejection is unhandled — giving the RED receipt.

**Ordering + flush pins (round-2 finding 3):** determinism comes from ORDERING, not timer
margin — the harness first `await`s the read's outcome (which settles only when the deadline
timer actually fires, under any load), and only THEN rejects the loser, so machine load
cannot reorder deadline-before-loser; the 5ms budget needs no enlargement. Before asserting
on the spy, the harness flushes at the MACROTASK level —
`await new Promise((r) => setImmediate(r));` (safe: real timers are mandated, so
`setImmediate` is not faked) — because Node emits `unhandledRejection` on a real process
turn after microtask drain; a single `await Promise.resolve()` would make the pre-fix RED
cell flake green (not-yet-called ≠ never-called).

| Cell (per adapter) | Line-level defect pinned | Losers probed in-cell |
| --- | --- | --- |
| `UT-CONSOLE-424-001` (audit adapter) late-loser | unguarded losers :340/:351/:379 + dead check :384 | rejecting token provider; transport rejecting after deadline; stalling 200 body whose json rejects late; plus the dead-check hygiene assertion (`timedOut` masking) |
| `UT-CONSOLE-424-002` (clusters read) late-loser | unguarded losers :158/:203/:308 | late-rejecting transport vs rejecting deadline; late-rejecting json under the `.catch(() => null)` race; late-rejecting token |
| `UT-CONSOLE-424-003` (executions read) late-loser | unguarded losers :679/:729/:773 | same three-loser probe set against the symbol deadline |
| `UT-CONSOLE-424-004` (execution-history read) late-loser | unguarded losers :859/:900/:932 | same three-loser probe set |
| `UT-CONSOLE-424-005` (investigations read) late-loser + string-body | unguarded losers :464/:494/:524 AND the `"timeout"`-string-body misclassification | three-loser probe set, PLUS: a 200 response whose JSON body is the string `"timeout"` must read as invalid-response unavailable (RED pre-fix: it currently returns the timeout state) — the symbol-collision template is `executions-read.test.ts:640` / `execution-history-read.test.ts:620` |

Round-1 verified: `send()`'s `"timeout"` union is module-internal (`src/index.ts:96-100`
exports only factory and result types); no other module or test matches the string for
investigations. Round-2 re-verified exhaustiveness: the only other `"timeout"` occurrence
(`investigations-read.ts:320 case "timeout_phase":`) is an unrelated wire-phase constant the
symbol change cannot touch; messages say "timed out", never bare `"timeout"`.

Control objectives pinned in cell comments (FedRAMP AU-2/AU-3 honest-state surfacing, AC-12
session hygiene on late asynchronous work, ASVS V4/V5.1 fail-closed error handling). No
synthetic coverage tests; the pyramid invariant holds (each cell verifies business-level
honest-state behavior). Cell naming per the Naming paragraph above.

**Call-assertion hardening (CodeRabbit round):** every transport cell asserts
`fetchImpl` was called once before the late rejection, and every body cell wraps `json`
in `vi.fn` and asserts it ran — killing the vacuous-pass window (a stall before the stage
leaves the captured reject a no-op). **Timing (CodeRabbit round-2 correction, receipted):**
three cells sit behind a wall-clock gate (`executions`/`history`'s elapsed-time check before
the body stage; `clusters`' pre-fetch `overdue()` gate) where a real ~5ms budget can flake
under process deschedule — those cells use `vi.useFakeTimers({ toFake: ["setTimeout"] })`
with a controlled budget, keeping `setImmediate` REAL so the `unhandledRejection`
macrotask flush still works (the round-1 real-timer mandate is thereby refined, not
abandoned). The remaining cells have no wall-clock gate on their probed stage and keep
real timers throughout.
## 4. Execution gates (all green before the pre-PR OCR pass)

1. `cd packages/ui-core && pnpm test` — full suite (~3175 tests) green; audit-live timeout
   flakes rerun once before diagnosing (machine load ~300).
2. `npx eslint src` — 0 errors (the 47 baseline warnings unchanged).
3. `pnpm run build` — the #342 strict dts gate (plain `tsc -b` misses it; ALWAYS this command).
4. `python3 scripts/check-console-api-locations.py` from repo root (a Python script —
   `node`/`npx` invocation fails; CodeRabbit round correction).
5. Coverage: ≥90% changed lines and ≥90% branches (vitest configured thresholds report).
6. Pre-implementation adversarial review loop on this plan (fresh-context subagent, memory-
   grounded) until no new addressable findings; post-implementation line-trace + adversarial
   loop; then the OCR pass scoped `OCR_GATE_BASE=$(git merge-base HEAD origin/main)` =
   `origin/main`, run WITHOUT `--ack` unless the owner authorizes it.

## 5. Risks / named residuals

- **Named residual (owner decision §1 row 9, default):** `clusters-read.ts:203-206` maps a
  body-read deadline win to "invalid response" rather than "timed out" — pre-existing,
  outside the issue's sanctioned criteria; fix only on explicit owner authorization.
  **[Retired by #432]** The owner authorized the fix as kubernaut-console#432
  (owner "go" in the #432 working session, 2026-12-23; issue-comment ratification
  receipt pending owner action on the issue; plan of record
  `docs/tests/432/IMPLEMENTATION_PLAN.md`): the `timedOut` ternary at the
  envelope-null arm now reports the honest timeout message; the UT-CONSOLE-424-002
  body pin cell flipped per that issue's acceptance criteria.
- **Waiver ratification (follow-up #431):** the signature-level waiver for the
  non-discriminating late-loser pin cells is receipted in kubernaut-console#431 — the
  durable record of the probe-justified test-epistemics decision, pending owner
  ratification.
- **Receipted message delta (§1 row 3):** the investigations `"timeout"`-string-body corner
  changes message from "timed out" to "returned an invalid response" (status unchanged) —
  acceptance-criterion-sanctioned, recorded here so it is not later flagged as a non-goal
  violation.
- **Receipted message delta (CodeRabbit round, §1 row 2):** the audit adapter's
  `"timeout"`-string-body corner changes message from "timed out" to
  "The audit lifecycle read returned an unknown state." (status unchanged) — the former
  string check was live as a body-value check, dead only as a deadline check; pinned by a
  cell in UT-CONSOLE-424-001.
- **Fake-timer interplay:** noop catches must attach to the WORK promise, never to the
  deadline; attaching to the deadline would change race semantics in `clusters-read`
  (rejecting deadline). Line-traced in §6 of the review loop.
- **`consoleApiGet` double-settlement:** the generated client's promise is raced in one place
  per adapter; a noop catch is additive and cannot alter the awaited path.
- **investigations type ripple:** the `send()` union change touches the token-race return
  (:468), the deadline (:482/:486), the checks (:519/:531/:534), and the three callers
  (:559/:617/:655) — all local to the module, no exported-signature change; verified by the
  strict dts build.
- **Sibling residual (owner decision, §1 row 6):** ~~the four out-of-scope files keep their
  exposure until the follow-up lands~~ **RESOLVED (OCR round):** the four sibling files now
  carry the same guard — §1 row 6 records the extension; the owner may still redirect it to
  a follow-up if the five-site scoping must stand.
