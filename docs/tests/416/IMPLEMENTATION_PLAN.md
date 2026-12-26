# Implementation Plan — Issue #416: mcp-client auth/expiry gate consolidation

Status: RATIFIED (owner ruling "Keep -1" in the #416 working session, 2026-12-25) —
implemented and gated on branch `fix/416-mcp-auth-expiry-gates`

Parent: #397 (PR #407 review tail), OCR-gate round-#4 breakdown item C.

## 0. Preflight receipts (current origin/main, 79bb8cd)

The issue's five findings were verified line-by-line against the merged #407
state (`mcp-client.ts` last touched by 7125671). Four are already addressed on
main; one is open:

| Finding | Verdict on 79bb8cd |
|---|---|
| c5a561eb2c651064 (404-vs-malformed) | **OPEN** — see §1 |
| 43c48f6831cb2fb5 (unreachable 401 arm) | ADDRESSED — the 401 clause lives in the shared `normalizeNonOkMcpResult` (mcp-client.ts:273) with a per-client reachability note (mcp-client.ts:476-480: McpClient pre-empts 401/403 via `responseAuthenticationRejection`; scoped-mcp-client.ts:470-474: reachable there). This is the issue's "unify" option. |
| 3b9731fc3d440574 (scoped tail duplication) | ADDRESSED — the scoped client calls the shared `normalizeNonOkMcpResult` with its epoch fence and authenticationRequired seam (scoped-mcp-client.ts:467-478). |
| a66f4184d4e847d6 (matcher rebuild per call) | ADDRESSED — `FOLLOWUP_BLOCKING_RE` is compiled once at module scope (mcp-client.ts:52, "Grounded round-7 (F10)"). |
| 9649e705f3fc097a (no-op `this.adopted = false`) | ADDRESSED — the 404-reset clears `adoptedSessionId` (mcp-client.ts:789-796), which CAN be non-null there; no no-op assignment remains. |

## 1. Defect (the open finding c5a561eb2c651064)

`normalizeNonOkMcpResult` (packages/ui-core/src/lib/mcp-client.ts:277-279)
runs the 404-expiry normalization AFTER `nonOkMcpResult` has classified the
body. When a 404 response carries a malformed/contradictory JSON-RPC
envelope, `nonOkMcpResult` returns the unknown-outcome error `code: -1`
(the 4981715904 / CR r5008587959 rule: a non-2xx body carrying a non-null
result, or result+error both present, is an UNKNOWN outcome). The 404 arm's
condition `parsed.error?.code !== 404` is then true, so the -1 is rewritten
to `code: 404` with the malformed message preserved.

That rewrite defeats the -1 contract: a 4xx code is what the approval path
treats as pre-execution, releasing the decision latch on a possibly-recorded
action. The malformed-envelope rule exists precisely to prevent that; the
404 rewrite re-opens the exact hazard it closed. Both clients share the tail,
so both are affected.

## 2. Owner decision (§owner decisions, per the issue's Work item 1)

**Ruling (owner, 2026-12-25): keep -1.** A 404 body with a
contradictory/unknown envelope shape keeps the -1 unknown-outcome code
instead of 404. Grounds: the 4981715904 rationale applies verbatim — the
unknown outcome must never masquerade as a pre-execution 4xx. The
genuine-404 paths are unchanged: typed-body 404, empty/non-JSON body 404
(fallback carries `code: response.status`), and oversized-body 404 all keep
code 404 and drive the session-expiry reset exactly as today.

Consequence accepted with the ruling: an unclassifiable 404 body never
mutates session state or drives expiry recovery:

- `callTool`'s 404-keyed reset (mcp-client.ts:789, keys on
  `error.code === 404`) does not fire; a later honest 404 (empty body)
  still resets.
- The scoped client's `isExpiredSession` reset (scoped-mcp-client.ts:49-51,
  560-564) likewise does not fire.
- The approvals read classifier (`approval-live.ts:86-88` `isFenceSession`,
  consumer found in the pre-implementation adversarial review) classifies a
  malformed-envelope 404 as `unavailable` instead of `fenced (session)`
  (approval-live.ts:115-118). That is the honest classification for an
  unclassifiable outcome — `fenced (session)` asserts the session was the
  cause, which an unclassifiable body cannot establish — and matches the
  -1 contract's conservative posture.

## 3. Fix

One predicate change in the shared tail (both clients inherit it):

```ts
if (response.status === 404 && parsed.error?.code !== 404 && parsed.error?.code !== -1) {
  return { error: { code: 404, message: parsed.error?.message ?? `HTTP 404: ${response.statusText}` } };
}
```

- The carve-out is VALUE-keyed, not classification-keyed: `nonOkMcpResult`
  also passes a well-formed typed body error through verbatim
  (mcp-client.ts:242-247), so a server-defined `code: -1` typed error on a
  404 also escapes the 404 rewrite and keeps -1. Accepted conflation
  (adversarial-review finding): -1 is the JSON-RPC range this codebase
  reserves for "unknown/unclassifiable outcome," a typed -1 carries no
  expiry meaning, and rewriting EITHER shape to 404 would mask it with
  expiry semantics. A classification-keyed marker would be new machinery
  for a shape with no distinct consumer — REUSE of the value-keyed conjunct
  is the surgical option.
- Every other `nonOkMcpResult` route carries `response.status` (the
  fallback: oversized, empty, non-JSON, non-object bodies) or a typed body
  code, so only the two -1 shapes above are carved out.

- The message, shape, and ordering of every other arm are untouched; the
  unauthenticated gate still runs before the 404 arm, so a typed
  `unauthenticated` body on a 404 still fences as auth (and a malformed
  body on 401 still surfaces authenticationRequired with the -1 error, as
  today).

### 3a. In-code receipt

The 404 arm's block comment gains one line citing #416 / c5a561 and the
owner ruling; the existing 5de7f164 clause stays.

## 4. Acceptance cells

All cells carry the files' existing `UT-CONSOLE-` prefix convention and pin
control objectives in comments (FedRAMP AU-2/AU-3 honest-outcome reporting;
SOC2 CC6.1 fail-closed on unclassifiable wire data; OWASP ASVS V5.1 error
handling).

RED pre-fix (both must fail on 79bb8cd, pass after):

1. `packages/ui-core/src/lib/mcp-client.followup.test.ts` — a tools/call
   404 whose body carries BOTH result and error members (the contradictory
   envelope) surfaces `code: -1` with the "Malformed MCP response (result
   and error members both present)" message, NOT code 404; and the client
   does NOT clear its session on that result (the 404-keyed reset must not
   fire on an unclassifiable outcome).
2. `packages/ui-core/src/lib/scoped-mcp-client.followup.test.ts` — the
   same contradictory-envelope 404 through the scoped seam surfaces
   `code: -1` (parity with cell 1) and does not clear the session
   (`sessionAtDispatch`-keyed reset must not fire).

Existing parity cells stay green unchanged (they pin the surrounding
contract):

- scoped 404 typed-body → 404 (scoped-mcp-client.followup.test.ts:96) and
  its McpClient twin (mcp-client.followup.test.ts:296-312, the 5de7f164 cell)
- scoped typed-unauth + plain-text 401 → authenticationRequired (:111)
- scoped stalled-body-vs-invalidate (:134)
- McpClient typed-unauth gate (mcp-client.followup.test.ts:131),
  plain-text 401 pre-emption (mcp-client.test.ts:275-288, status-driven
  401/403), stalled-body-vs-dispose (mcp-client.followup.test.ts:225,256),
  honest 404 reset (mcp-client.test.ts:175).

## 5. Non-goals

- No change to the non-ok tail's ordering (stale fence → unauth gate → 404
  normalization) — the recorded contract of plan §12.4 / grounded round-5.
- No change to `nonOkMcpResult`'s classification or the -1 message shapes.
- No new exports; `normalizeNonOkMcpResult`'s signature is unchanged.
- Findings 43c48f68, 3b9731fc, a66f4184, 9649e705 need no code (§0).

## 6. Gates

- vitest: full ui-core suite green; both new cells RED-confirmed pre-fix.
- Coverage: ≥90% changed lines and branches (the delta is one condition;
  both branches exercised by the new + existing cells).
- eslint 0 errors; `tsc -b` zero new-error files vs the main baseline.
- OCR pass at 0 undispositioned findings pre-push.
