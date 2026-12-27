# Implementation Plan — Issue #432: clusters-read body-read timeout reports "invalid response"

Status: RATIFIED (owner "go" in the #432 working session, 2026-12-23) — IMPLEMENTED and gated on branch fix/432-clusters-timeout-message

## 1. Defect

`packages/ui-core/src/console/clusters-read.ts`, `readFleetClusters`, the
json race (lines ~206-217). When a 200 response's body stalls past the
deadline, the rejecting deadline loses into the race's
`.catch(() => null)` → `parseEnvelope(null)` → the read reports
`"Fleet registry read returned an invalid response."` even though
`timedOut === true`. A timeout is a timeout: the honest message is
`"Fleet registry read timed out."`

The policy-context sibling already models the honest discipline
(policy-context-read.ts:346-349): `timedOut ? "<read> timed out." : INVALID`
at the null-body check. This fix mirrors it — narrowly: the sibling also
carries belt-and-braces `timedOut` guards on its 403/503 arms
(policy-context-read.ts:322, 331); those are not needed here because no
`await` sits between the request-race resolution and the status dispatch
(clusters-read.ts:181-204), so `timedOut` cannot flip true on those arms.

## 2. Non-goals (invariants carried from #430/#424)

- No behavior changes beyond the message honesty fix: the losing-promise
  noop catches stay, the symbol/null sentinel shapes stay, the race
  structure stays.
- The early (non-timeout) json failure keeps the invalid-response message
  (already covered by the cell at clusters-read.test.ts:166-173).
- No dedupe with the sibling file: policy-context-read.ts already honest;
  it is the pattern source, not a defect site.

## 3. Fix

clusters-read.ts, json race block:

```ts
const jsonPromise = response.json();
jsonPromise.catch(() => undefined);
const body: unknown = await Promise.race([jsonPromise, deadline]).catch(() => null);
const envelope = parseEnvelope(body);
if (envelope === null) {
  // A body read that crosses the deadline reports the honest timeout,
  // not a generic invalid-response message (#432; mirrors the
  // policy-context sibling's timedOut arm).
  return outcome(
    "unavailable",
    timedOut ? "Fleet registry read timed out." : "Fleet registry read returned an invalid response.",
  );
}
```

Update the block comment (drop the "named §5 residual" framing — it names
pre-existing dishonest behavior this fix removes).

### Why both arms stay honest

- Deadline wins the race (body stalled): race rejects with
  `timeoutError`, `.catch(() => null)` yields null, `timedOut === true` →
  "timed out." ✔
- Early json rejection (timeout not yet fired): null body,
  `timedOut === false` → "invalid response." ✔ (existing cell
  clusters-read.test.ts:166-173 pins this)
- Valid body wins: parse succeeds, no message arm reached. `timedOut`
  cannot be true on this path — the deadline only fires while the race is
  pending or after the read returned (late loser absorbed by the noop
  catch; #430 invariant).

## 4. Test changes (RED → GREEN)

1. **RED flip — UT-CONSOLE-424-002 body cell** (clusters-read.test.ts:470,
   "a late-rejecting success body after a deadline win fails closed"):
   flip `expect(result.message).toContain("invalid response")` to
   `expect(result.message).toBe("Fleet registry read timed out.")` AND
   apply the step-2 fake-timer conversion first — the RED run is captured
   on the already-converted cell. (Under the old real-timer
   `timeoutMs: 5` discipline a RED run can produce a false non-RED: the
   factory `overdue()` gate preempting `fetchImpl` emits the same timeout
   string pre-fix, failing the cell at the `json` discriminator instead —
   review round 2, finding 1.) Update the cell comment: remove the
   named-residual framing, point at #432 (the pin-cell comment update is
   an acceptance criterion).
2. **Timer discipline for the flipped cell (review round 1, finding 3):**
   the cell currently runs real timers with `timeoutMs: 5` through
   `createClustersRead`, whose pre-fetch `overdue()` gate can preempt
   `fetchImpl` under load — the exact flake class the sibling transport
   cell's CodeRabbit round-2 correction documents (test:438-446). Under
   that flake the `.toBe("Fleet registry read timed out.")` passes
   vacuously (factory gate emits the same string) and the
   `expect(json).toHaveBeenCalledTimes(1)` discriminator fails
   spuriously. Convert the cell to the transport cell's fake-timer
   discipline: `vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] })`
   (setImmediate stays real for the unhandledRejection flush),
   `timeoutMs: 100`, `await vi.advanceTimersByTimeAsync(0)` to run
   fetch→json before asserting `json` was called, then
   `advanceTimersByTimeAsync(100)` to fire the deadline deterministically.
3. **GREEN**: apply the §3 fix; the flipped cell passes; the unhandled-
   rejection assertion in the same cell still passes (no hygiene change).

No new cell needed: the non-timeout invalid-response arm is already
covered (test:166-173 — direct `readFleetClusters` call, default
10 000 ms timeout, json rejects on the first microtask; the deadline
cannot win under load), and the timeout arm is the flipped 424-002 cell.

Control objectives (unchanged, pinned in the describe block comment):
FedRAMP AU-2/AU-3 honest-state surfacing, AC-12 session hygiene,
ASVS V4/V5.1 fail-closed error handling.

## 5. Gates

- `cd packages/ui-core && pnpm test` (full suite, branches ≥90%)
- `npx eslint src` (0 errors)
- `pnpm run build` (#342 strict dts gate)
- `python3 scripts/check-console-api-locations.py` from repo root
- OCR pre-CodeRabbit gate: `~/.config/opencode/plugins/ocr-gate/ocr-gate-run.sh`
  without `--ack`, `OCR_GATE_BASE=origin/main`

## 6. Residuals and plan-of-record amendment

None new in clusters-read. The #424 plan §5 named residual (message honesty on this arm)
is retired by this fix; its pin cell flips per the acceptance criteria.
Because plans of record are committed documents with an owner
disposition, the #424 plan (docs/tests/424/IMPLEMENTATION_PLAN.md §5)
gets a cross-reference amendment in this PR — its residual entry gains a
"retired by #432" pointer citing the ratification receipt on the issue —
rather than being rewritten.

### Named residual (owner disposition, 2026-12-23): sibling adapters — RETIRED BY #434

The post-implementation sibling sweep found the SAME timeout→"invalid
response" dishonesty in two more adapters: `resources-read.ts:310-319`
(both the detail and list arms) and `policy-scope-read.ts:287-289`. Both
carry the identical race shape and a live `timedOut` flag already used
honestly elsewhere in their files. Owner disposition in the #432 working
session: NOT folded into this PR (issue #432's acceptance criteria name
clusters-read only) — documented as follow-up issue #434 and linked from
this PR:

https://github.com/jordigilh/kubernaut-console/issues/434

**Retired by #434** (fix/434-sibling-timeout-message; the #434 working
session, 2026-12-24): both sibling sites gained the timedOut ternary per
this plan's §3 pattern. The ratification receipt lives on issue #434.
