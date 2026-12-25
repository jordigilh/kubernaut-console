# Implementation Plan — Issue #434: sibling adapters' body-read timeout reports "invalid response"

Status: RATIFIED (owner "go" in the #434 working session, 2026-12-24) — IMPLEMENTED and gated on branch fix/434-sibling-timeout-message

## 1. Defect

The #432 fix (PR #435) made clusters-read's body-read race report the honest
timeout message. The #432 post-implementation sibling sweep (recorded in the
#432 plan §6, owner-dispositioned 2026-12-23) found the SAME dishonesty in two
more adapters. Line numbers below are re-located on current main
(bb3ef20 — the numbers moved slightly since the sweep).

### 1a. `packages/ui-core/src/console/resources-read.ts`, `readManagedResources`

The json race (lines 308-310): when a 200 response's body stalls past the
deadline, the rejecting deadline loses into the race's `.catch(() => null)`,
and the null body reaches BOTH null-check arms, each reporting the dishonest
message even though `timedOut === true`:

- detail arm (lines 312-318): `wireResource(body) === null` →
  `"Managed-resource read returned an invalid response."`
- list arm (lines 322-325): `parseListEnvelope(body) === null` →
  `"Managed-resource read returned an invalid response."`

Both arms need the fix: a `kind: "detail"` request and a `kind: "list"`
request each flow into their own null arm off the same race.

### 1b. `packages/ui-core/src/console/policy-scope-read.ts`, `readPolicyScope`

The json race (lines 290-292): a body-read crossing the deadline yields the
null body, and the `!isRecord(body)` arm (lines 293-295) reports
`"Policy-scope read returned an invalid response."` even though
`timedOut === true`.

Only the FIRST null arm needs the ternary: every later invalid-response
check in the file operates on a body that already passed `isRecord`, meaning
the race resolved with a real value before the deadline could win — `timedOut`
cannot be true there (same no-await-after-race reasoning as the #432 plan's
"why both arms stay honest" section; there is no `await` between the race
and the return in this function).

## 2. Non-goals (invariants carried from #430/#424/#432)

- No behavior changes beyond the message honesty fix: the losing-promise
  noop catches stay, the null sentinel shapes stay, the race structure stays.
- The early (non-timeout) json failure keeps the invalid-response message.
  Existing coverage pins this on NON-timeout paths: the dot-segment cells at
  resources-read.test.ts:457 and policy-scope-read.test.ts:480 (default 10s
  timeout, json resolves immediately — the deadline cannot win under load).
  These cells must keep passing unchanged.
- clusters-read and policy-context-read are NOT touched: they are the
  pattern sources (#435 / policy-context-read.ts:346-349), not defect sites.

## 3. Fix

Mirrors the landed #435 shape (clusters-read.ts:222-229 and its block comment
at 213-217). Each null arm gains a `timedOut` ternary; each race block
comment gains the same "the timedOut ternary keeps a timeout honest (#434)"
clause.

### 3a. resources-read.ts

```ts
if (request.kind === "detail") {
  // The detail 200 body is a bare ManagedResource record — no envelope,
  // no observed_at/freshness. An envelope-shaped body is invalid.
  const record = wireResource(body);
  if (record === null) {
    // A body read that crosses the deadline reports the honest timeout,
    // not a generic invalid-response message (#434; mirrors the #432
    // clusters-read fix and the policy-context sibling).
    return outcome("unavailable", timedOut ? "Managed-resource read timed out." : "Managed-resource read returned an invalid response.");
  }
  return outcome("ready", undefined, { kind: "detail", record });
}

const envelope = parseListEnvelope(body);
if (envelope === null) {
  // Same honesty as the detail arm (#434).
  return outcome("unavailable", timedOut ? "Managed-resource read timed out." : "Managed-resource read returned an invalid response.");
}
```

### 3b. policy-scope-read.ts

```ts
if (!isRecord(body)) {
  // A body read that crosses the deadline reports the honest timeout,
  // not a generic invalid-response message (#434; mirrors the #432
  // clusters-read fix and the policy-context sibling).
  return outcome("unavailable", timedOut ? "Policy-scope read timed out." : "Policy-scope read returned an invalid response.");
}
```

### Why the ternary is honest on every path (per arm)

- Deadline wins the race (body stalled): race rejects with `timeoutError`,
  `.catch(() => null)` yields null, `timedOut === true` → "timed out." ✔
- Early json rejection (timeout not yet fired): null body, `timedOut ===
  false` → "invalid response." ✔
- Valid body wins: the null arm is not reached; `timedOut` cannot be true
  later because no `await` sits between the race resolution and each
  invalid-response return (late deadline loser absorbed by the noop catch;
  #430 invariant).

## 4. Test changes (RED → GREEN)

Three new cells, one per arm, following each file's existing
`UT-CONSOLE-<issue>-<seq>` convention:

1. `resources-read.test.ts` — `UT-CONSOLE-434-001`: detail-arm body-read
   timeout → `"Managed-resource read timed out."`
2. `resources-read.test.ts` — `UT-CONSOLE-434-002`: list-arm body-read
   timeout → `"Managed-resource read timed out."`
3. `policy-scope-read.test.ts` — `UT-CONSOLE-434-001`: body-read timeout →
   `"Policy-scope read timed out."`

### Cell shape (the #432 UT-CONSOLE-424-002 body-cell pattern, adapted)

Both siblings are direct-function reads (`readManagedResources(request,
{ fetchFn, timeoutMs })` — no factory pre-fetch `overdue()` gate), but the
#432 fake-timer discipline still applies so the deadline fires
deterministically under any load:

- `vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] })`
  — `setImmediate` stays real for the unhandledRejection flush.
- `timeoutMs: 100`; a `json` mock returning a never-resolving promise
  (pending body read); `fetchImpl` resolving a 200 response carrying it.
- `const pending = read(...)`; `await vi.advanceTimersByTimeAsync(0)` —
  runs fetch→json in microtasks.
- **Discriminator first (non-vacuous RED):** `expect(json).toHaveBeenCalledTimes(1)`
  — must PASS pre-fix, proving the body stage ran before the deadline.
- `await vi.advanceTimersByTimeAsync(100)` — fires the deadline.
- `expect(result.status).toBe("unavailable")`;
  `expect(result.message).toBe("<read> timed out.")` — **this is the RED
  assertion pre-fix** (actual: "...returned an invalid response.").
- Late-loser hygiene: reject the pending json after settlement, flush with
  `setImmediate`, assert no unhandled rejection (pins #424 invariant).

### RED receipts (acceptance criteria)

Each of the three cells is run pre-fix; the RED run must show the
`json` discriminator passing and then the message assertion failing with
the dishonest invalid-response actual. Quotes recorded in the working
session and on the issue.

### Existing cells that must keep passing unchanged

- resources-read.test.ts:457 and policy-scope-read.test.ts:480 — the
  non-timeout dot-segment invalid-response assertions (default 10s
  timeout, immediate json — deadline cannot win).
- clusters-read.test.ts:525-559 (UT-CONSOLE-424-002 body cell) untouched.

### Control objectives (pinned in the new describe-block comments)

FedRAMP AU-2/AU-3 honest-state surfacing, AC-12 session hygiene on late
asynchronous work, OWASP ASVS V4/V5.1 fail-closed error handling — the
same objectives the #424/#432 race-hygiene blocks pin.

## 5. Gates

- `cd packages/ui-core && pnpm install` (fresh worktree), then:
- `pnpm test` (full suite, branches ≥90%; rerun on audit-live timeout
  flakes before diagnosing — loaded machine)
- `npx eslint src` (0 errors)
- `pnpm run build` (#342 strict dts gate)
- `python3 scripts/check-console-api-locations.py` from repo root
- OCR pre-CodeRabbit gate:
  `~/.config/opencode/plugins/ocr-gate/ocr-gate-run.sh` without `--ack`,
  `OCR_GATE_BASE=origin/main`; loop to 0 findings before the PR

## 6. Residuals

None new. The #432 plan §6 named residual (the sibling adapters) is
retired by this fix; docs/tests/432/IMPLEMENTATION_PLAN.md gains a
cross-reference amendment ("retired by #434", citing the issue-434
ratification) rather than a rewrite — same committed-document discipline
the #432 plan applied to the #424 plan.
