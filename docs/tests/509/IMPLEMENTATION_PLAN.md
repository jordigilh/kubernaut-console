# Implementation Plan: #509 — adopt the ratified /a2a/status SSE frame contract (kubernaut#2971/#2974)

Status: plan of record, revision 6 (implementation phase; round-1 findings 1-7 and round-2 findings A-D folded; rev 5 recorded phase-C deviations; rev 6 folds the post-implementation conformance + fresh-eyes reviews).

## Implementation deviations (rev 5, folded during GREEN)

1. **The e2e `standalone.spec.ts` /a2a/status fixture was updated after all** — decision 6's leave-as-is receipt covered type-safety only; the narrowing guard makes the old non-conforming frames (no `jsonrpc`, no `rr_id`/`timestamp`/`final`) SKIPPED, which would have broken the spec's banner assertion behaviorally. Frames made contract-legal and CRD-vocabulary.
2. **37 `opts.onPhaseChange("Investigating")` sites across 5 ChatContainer suites were swept** — round-1 finding 7's "untyped vi.mock seam" classification was wrong for these call sites: the mock implementations are typed against `subscribeRRStatus`'s options, so the union change minted new tsc errors (`"Investigating" is not assignable to RRPhase`). `ChatContainer.followup.test.tsx` was a new-error FILE vs the main baseline. All swept to `Analyzing`.
3. **Pre-ratification unit fixtures made contract-legal** — the narrowing guard skips frames missing the now-required `timestamp`/`final`, so ~20 fixtures in `a2a-status-client.test.ts` gained them (terminal phases get `final: true`); UT-048's fixture note receipts the legality fix. `docs/api.md`'s `status/update` section re-aligned to the ratified envelope.

## Post-implementation review receipts (rev 6)

Fixed in the review-batch commit:
- **Chat-stream phase-map sibling** (fresh-eyes F1, MED): `useChat.ts`'s `rr_update` `phaseMap` — the dual-channel sibling of `PHASE_MAP`, same CRD vocabulary — gained `Cancelling: "remediation"`; both maps carry a one-line receipt for the retained inert `Investigating` display key (chat-stream metadata literals still feed it). *(Superseded at the ensemble exit: the 4/4-corroborated dead-entry finding removed the `Investigating` key from useChat's map — the `?? "investigation"` fallback is the contract there and pins it via the `SomeFuturePhase`/`Investigating` rows; ChatContainer's `PHASE_MAP` keeps the key, load-bearing with no fallback, pinned by `IT-CONSOLE-BANNER-015`.)*
- **Update-lane guard-null cell** (fresh-eyes F9, LOW): `UT-CONSOLE-STATUS-055` pins that a `status/update` losing a required member (`final`/`timestamp`/`rr_id`) is skipped, never dispatched — the delta vs the pre-#509 truthiness path.
- **Guard comment scope** (fresh-eyes F3, LOW): the guard comment now states its params-only scope — the envelope's `jsonrpc`/`id` members are unchecked (method routing discriminates; a stray member has no consumer).
- **docs/api.md `status/closing`** (fresh-eyes F7, LOW): example re-aligned to the only current emission (`token_expiry`, `reconnect: true`).
- **Stale current-pin citations** (conformance F1, MED): two citations presenting the LIVE contract pin outside the "now at" pattern (`screen-contracts.md:41`, `screen-content.ts:50`) moved to `51e97aaf`; the dated #386 banner re-audit notes and "delivered/adopted at pin" history rows stay `44c62c813` by design.
- **Plan §0 count** (conformance F2, LOW): "Five" → six `Status*` schemas.

Receipted, declined (safe-direction; owner may overrule on #509):
- **Empty-phase-only stream idles silently** (fresh-eyes F2): an RR that never reconciles streams `phase: ""` frames under heartbeat keep-alives — no phase, no error, indefinitely. The pre-reconcile window is bounded by controller liveness; a never-reconciling RR is a backend failure mode outside the console's fence, and the old behavior (fatal) was the false-fatal this issue retires. Accepted residual.
- **Non-object `params` on status/update now skips** (conformance F3; **fixed in the OCR round-1 batch, then refined in round 2**): originally receipted as skip ≤ fatal; the OCR round-1 finding showed the skip contradicted the guard's own stated #90 (F-12) contract — a present, non-null, non-record params is FATAL again, pinned by `UT-CONSOLE-STATUS-056`; absent-OR-NULL params skips (the round-2 near-miss finding normalized null to absent — symmetric with the closing lane and the pre-#509 truthiness behavior), pinned by `UT-CONSOLE-STATUS-057`; absent params still skips (`UT-048`).
- **Error-envelope cast survives** (fresh-eyes F4): `parsed.error as {code, message}` is out of the issue's named scope (params casts at the named lines); in-stream error frames are legacy under the ratified contract (errors are HTTP-level). Follow-up-class, not fixed here.
- **Malformed close loses the reconnect receipt** (fresh-eyes F5; **corrected by the CodeRabbit PR review**): the round-7 receipt claimed a skipped malformed close "reconnects via the disconnected path" — wrong for a CLEAN EOF, which `readSSEStream` reports as `"complete"` (the subscription silently ended). Fixed with the EOF-recovery guard: a clean EOF after a refused frame retries within the existing budget without trusting the frame (`UT-CONSOLE-STATUS-062/063`); `UT-024` still covers the disconnected path.
- **Guard weaker than the schema** (fresh-eyes F6): `rr_id` minLength / `timestamp` format unchecked — both members have zero console consumers; validating them adds lines for no reader.
Branch: `feat/509-a2a-status-sse-contract`, cut from `origin/main`.

## 0. Preflight conclusions (evidence-grounded)

- **Upstream contract is merged and frozen**: kubernaut `main` @ `51e97aaf` (merge of kubernaut#2974, 2026-12-30). New vendored spec sha256 `a600e37da1019019a134920ca0c36766152840c40a106af019475a7719389dd6` (4152 → 4729 lines).
- **Structural delta vs the current pin `44c62c813`** (verified by diffing the vendored spec against the fetched spec at `51e97aaf`):
  1. `/a2a/status` requestBody now refs `StatusSubscribeRequest` (was `JsonRpcRequest`); the 200 `text/event-stream` media type is `oneOf[StatusUpdateFrame, StatusClosingFrame]` (was bare `type: string`); the 400 description names the four HTTP-level failure codes.
  2. Six new `Status*` schemas (`StatusSubscribeParams`, `StatusSubscribeRequest`, `StatusUpdateParams`, `StatusUpdateFrame`, `StatusClosingParams`, `StatusClosingFrame`).
  3. Carried deltas from OTHER upstream merges between the two pins (not this issue's scope, but ride the mechanical pin bump): the `message/send` fresh-start/session-attachment descriptions (BR-SESS-020/026, kubernaut#2884), the new `/api/v1/console/sessions/{sessionID}/events` route + `SessionEvent*`/`SessionTranscriptPage`/`TranscriptCursor` schemas, and prose de-referencing of issue numbers.
- **Frame shapes ratified** (spec `components.schemas`, mirrored from `pkg/apifrontend/handler/status_types.go`):
  - `StatusUpdateParams`: required `[rr_id, phase, timestamp, final]`; `phase` deliberately UNENUMERATED (CRD vocabulary evolves independently); `metadata` optional open record.
  - `StatusClosingParams`: required `[reason, reconnect]`.
  - `StatusSubscribeRequest`: required `[jsonrpc, method, params]`; `id` is `oneOf[string, integer]` (raw-echo contract, kubernaut#2887); `params.rr_id` `minLength: 1`.
- **Empty-phase divergence is REAL, not hypothetical** (work item 3 probe, read from kubernaut source @ `51e97aaf`):
  - `status_types.go` `StatusUpdateParams.Phase` has NO `omitempty` — the SSE frame always carries `phase`, but `writeStatusUpdate` passes `string(rr.Status.OverallPhase)` (`status_handler.go:158`, `:427`) straight through.
  - The CRD `Status.OverallPhase` is `omitempty` and a brand-new RemediationRequest pre-first-reconcile has an empty value → the backend EMITS `phase: ""` on subscribe-to-brand-new-RR. The OAS's declined `minLength: 1` is the receipted acknowledgement of this reachability.
  - The console's current guard (`a2a-status-client.ts:162-166`) treats `""` as malformed → kills the stream with a fatal error. **Latent false-fatal confirmed.**
- **RRPhase drift confirmed** (work item 2): the CRD `RemediationPhase` enum is `Pending;Processing;Analyzing;AwaitingApproval;Executing;Verifying;Blocked;Cancelling;Completed;Failed;TimedOut;Skipped;Cancelled`. The hand-written union at `a2a-status-client.ts:5-8` contains `Investigating` (NOT in the CRD enum) and is missing `Cancelling` (in it). The OAS deliberately leaves `phase` unenumerated, so this is a console-side vocabulary fix, not a generated-type conflict.

## 1. Scope decisions

| # | Decision | Choice | Rationale |
| --- | --- | --- | --- |
| 1 | Pin target | kubernaut @ `51e97aaf` (the #2974 merge commit named in the issue's unblock receipt), not a moving `main` HEAD | Deterministic, receipted; matches the issue's contract receipt |
| 2 | `StatusSubscribeRequest` | Delete the hand-written interface; `buildStatusSubscribeRequest` returns `components["schemas"]["StatusSubscribeRequest"]` imported from the generated client | Work item 1: the ratified shape is machine-visible; deletion over addition. The builder's string id satisfies the generated `id: string \| number` union |
| 3 | `parsed.params` casts | Replace both blind casts with narrowing guards that validate the members the handler actually consumes and return the GENERATED param types (`components["schemas"]["StatusUpdateParams" \| "StatusClosingParams"]`) or `null`. **`null` in the closing lane is a deliberate behavior change** (round-1 finding 2, receipted): today a `status/closing` frame with any truthy params maps to `retryable`/`complete` off raw truthiness — a malformed `reconnect: "yes"` triggers a resubscribe the server never attested. Under the guard, a closing frame whose `reconnect` is not a boolean (or `reason` not a string) is SKIPPED (stream continues) — a malformed close is never a trusted reconnect signal. A params-less update frame keeps today's skip semantics (`UT-CONSOLE-STATUS-048`). **Ordering pin:** the empty-phase skip runs BEFORE the `final`/terminal check — a `phase: ""` frame carrying `final: true` is contradictory server output (the backend derives `final` from `IsTerminalPhase`, which is false for `""`) and is skipped whole, never dispatched |
| 3a | Residual cast | The `string → RRPhase` forward-compat assertion REMAINS (round-1 finding 6): the OAS leaves `phase` unenumerated by design, so the generated `phase` is `string` and the dispatch cast to `RRPhase` is the ratified forward-compat path (`UT-CONSOLE-STATUS-021/027`). What is retired is trust of the *envelope* members (`reason`/`reconnect`/`final`/`metadata` shapes), not the vocabulary assertion |
| 4 | `RRPhase` union | Fix in place: drop `Investigating`, add `Cancelling`; keep it hand-maintained (OAS leaves `phase` unenumerated — there is no generated source to derive from; the union is the console's display vocabulary). **Display sibling sweep (round-1 finding 3, round-2 finding A):** `ChatContainer.tsx` `PHASE_MAP` GAINS `Cancelling: "remediation"` (cancellation winds down an in-flight remediation; the banner keeps the remediation stage, never a terminal stage — `Cancelled` already maps `"complete"`). The stale `Investigating` key is **RETAINED** (round-2 finding A): `PHASE_MAP` is an unkeyed display map over raw strings, the key is inert for real traffic (the backend never emits `Investigating`), and the mock-seam literals receipted as-is in decision 6 still feed it — dropping it would change banner rendering in the receipted-as-is suites (`ChatContainer.integration.test.tsx:212-213` asserts the rendered label) | Work item 2; matches the CRD enum and the generated `overall_phase` enums already in the client |
| 5 | Empty-phase (`""`) | **Tolerate-and-skip**: a `status/update` frame with `phase: ""` is skipped (no `onPhaseChange`, no `onError`, stream continues), before the `final`/terminal check per decision 3's ordering pin. Non-string/missing phase REMAINS fatal (`UT-CONSOLE-STATUS-026` unchanged) | Work item 3 probe: `""` is server-reachable and legitimate (unset `overallPhase` pre-reconcile); abstention is the safe-direction decline — dispatching `""` to phase consumers would render an empty chip, mapping to a real phase would fabricate state. Backend change is out of scope (merged, deliberately declined `minLength`) |
| 6 | Off-vocabulary `"Investigating"` sweep boundary | Typed RRPhase sites updated: `useRRStatus.mock-stream.test.ts` expectations and the `useRRStatus.ts:231-232` `mockStatusStream` fixture itself (round-1 finding 1 — production source, guaranteed `tsc -b` break and green-test break otherwise). The `a2a-status-client.test.ts` stale-session cell (`IT-CONSOLE-168-046`) is updated too, though its `phase: "Investigating"` is an untyped runtime string inside a JSON `sseFrame` payload (round-3 finding 2 — reclassified: it flows through the real client's forward-compat cast, and the phase value is incidental to the cell's stale-fence objective; updated for vocabulary hygiene, not type-correctness). **Left as-is, receipted:** untyped `vi.mock`-seam string literals (`useRRStatus.test.ts`, the ChatContainer suites' `opts.onPhaseChange("Investigating", {})` calls) — they bypass the client and never type-check against `RRPhase`; the permissive forward-compat path (`UT-CONSOLE-STATUS-027`) also keeps unrecognized strings flowing at runtime. Display-string usages (`ThinkingPanel`/`AgentBubble` labels, chat-stream metadata) are not RRPhase-typed and stay | Round-1 findings 1 and 7: the sweep keys on the TYPE, not the string |

## 2. Files

1. `packages/ui-core/oas/apifrontend-v1.yaml` — re-vendor from kubernaut@`51e97aaf` (byte-for-byte via the contents API).
2. `packages/ui-core/oas/pin.json` — commit `51e97aaf...`, branch/upstream delta receipt, `spec_sha256: a600e37d...`, generator unchanged `7.13.0`.
3. `packages/ui-core/src/console/rest-client/apifrontend-v1.gen.d.ts` — regenerated via `pnpm --filter @kubernaut/ui-core run gen:oas` (wholesale overwrite).
4. `scripts/oas-banner.mjs` — re-anchor the two GENERATOR-LIMITATIONS yaml line citations to the new spec (`not: required [workspace]` → 3448-3449; `BackendIncarnationConditional429` → 2036-2038) + add the #509 re-audit note: the new `Status*`/`SessionEvent*` schemas use only already-exercised constructs (`const`, `oneOf`, `additionalProperties`); no new over-statement.
5. `packages/ui-core/src/console/rest-client/oas-reassessment.test.ts` — re-sync the `CURRENT_PIN` fixture (commit + sha256).
6. `packages/ui-core/src/lib/a2a-status-client.ts` — work items 1-3 (scope decisions 2-5); the #90 F-12 comment block is rewritten to state the NEW invariant (empty = tolerated skip; non-string = fatal).
7. `packages/ui-core/src/lib/a2a-status-client.test.ts` — new discriminating cells + vocabulary updates (§3).
8. `packages/ui-core/src/hooks/useRRStatus.ts` — `mockStatusStream` fixture phase `"Investigating"` → `"Analyzing"` (round-1 finding 1; round-2 finding D: pinned to an investigation-mapped phase so the demo's opening banner is unchanged — `Pending`/`Processing`/`Analyzing` all map `"investigation"`).
9. `packages/ui-core/src/hooks/useRRStatus.mock-stream.test.ts` — expectations move off `Investigating` with the fixture.
10. `packages/ui-core/src/components/ChatContainer.tsx` — `PHASE_MAP` vocabulary fix (decision 4).
11. **Pin-prose sweep (round-1 finding 4, #386-bump convention):** every `now at pin 44c62c813` occurrence moves to pin `51e97aaf` — sweep by GREP over the whole tree at implementation time, never a hand-enumerated line list (round-2 finding B: the enumeration was already incomplete — `screen-content.ts` alone carries three occurrences at :47, :48, :50). `verify:oas` cannot catch this staleness class.

Out of scope: backend changes (kubernaut is merged); the session-events route adoption (rides the pin as unused generated types; its console consumption is #397/#407 follow-up territory); no UI surface changes beyond the vocabulary fix.

## 3. Acceptance cells and probes

New cells (UT-CONSOLE-STATUS prefix, this file's convention):

- `UT-CONSOLE-STATUS-051`: a `status/update` frame with `phase: ""` is skipped — stream continues, later real phases are delivered, `onError` never fires. **RED pre-fix** (today it is a fatal malformed-update error); the RED receipt is quoted in the commit message.
- `UT-CONSOLE-STATUS-052`: a `status/update` frame with `phase: ""` AND `final: true` is skipped whole — pins decision 3's ordering (skip before the final/terminal check), never dispatches a terminal.
- `UT-CONSOLE-STATUS-053`: a `status/closing` frame with malformed params (non-boolean `reconnect`) is skipped and the stream is NOT retried on its account — pins the receipted closing-lane behavior change (a malformed close is never a trusted reconnect signal).
- `UT-CONSOLE-STATUS-054`: `buildStatusSubscribeRequest` satisfies the generated `StatusSubscribeRequest` type at compile time AND serializes to the ratified envelope (`jsonrpc: "2.0"`, `method: "status/subscribe"`, `params.rr_id`, string id) — the r3 compile-truth premise rides `tsc -b` (the builder is typed against the generated schema; a shape drift fails the build), the behavioral assertions pin the wire bytes.

The non-string-phase fatal boundary stays pinned by the EXISTING `UT-CONSOLE-STATUS-026` (round-1 finding 5: a near-duplicate new cell would be synthetic coverage of unchanged behavior — 026 runs unchanged through the new guard and remains the discriminating cell for that boundary).

OCR-loop cells added during the gate rounds (all receipted in the round commit messages): `UT-CONSOLE-STATUS-055..061` (required-member-loss skip, non-record-params fatal, null-params skip, null-metadata dispatch, empty-rr_id skip, the rejection-branch table incl. the terminal-phase-skip pin, and the foreign-rr_id skip added at the ensemble exit) and `IT-CONSOLE-BANNER-014..016` (Cancelling/retained-Investigating/Cancelled banner mappings — numbered past the file's existing BANNER-001..013 after two OCR duplicate-ID collisions). The former `UT-054` (builder envelope) was folded into `UT-001` during the OCR round-5 dedupe — the builder contract lives in one place. The useChat `Investigating` entry was DROPPED at the ensemble exit (4/4-corroborated dead entry — the `?? "investigation"` fallback covers it; ChatContainer's `PHASE_MAP` keeps the key, load-bearing there with no fallback).

Updated cells: the stale-session cell (`IT-CONSOLE-168-046`) and `useRRStatus.mock-stream.test.ts` cells move off `Investigating` to a CRD-valid phase. Existing cells 001-050 run unchanged (regression: no behavior change beyond scope decisions 4-5).

Probes (empirical, pre-push):
- `pnpm --filter @kubernaut/ui-core run verify:oas` — pin identity + byte-reproducible generation.
- `tsc -b` zero new-error files vs main baseline (compile-truth for decision 2).
- `eslint .` zero errors.
- Vitest coverage ≥90% changed lines/branches on `a2a-status-client.ts`.
- Full `a2a-status-client.test.ts` + `useRRStatus*` suites green.

## 4. Sequencing

1. Commit this plan; post the ratification summary on #509.
2. Adversarial plan review (subagent, memory-grounded) until no new addressable findings.
3. Phase A — pin bump: re-vendor spec, pin.json, gen:oas, banner re-anchor, fixture re-sync, verify:oas green (own commit, mirrors the #387/#383 pin-bump shape).
4. Phase B — RED: write UT-051..054; observe **051 AND 052** fail pre-fix (both hit today's `phase.length === 0` fatal at `a2a-status-client.ts:162`; round-2 finding C); 053 depends on the narrowing guard and lands with GREEN.
5. Phase C — GREEN: `a2a-status-client.ts` changes (decisions 2-5); all cells green.
6. Phase D — REFACTOR: mandatory examination of what the batch grew; null receipted if no restructuring is warranted.
7. Phase E — gates (§3 probes), line-trace + post-implementation adversarial loop, OCR gate (`ocr-gate-run.sh`, then `ensemble-concurrent.sh --from origin/main HEAD`), PR referencing #509.

## 5. Residuals

- **Pre-existing (OCR round-7 cross-note, outside this issue's named scope):** the ratified contract sends failures HTTP-level — the `rr_not_found` rejection rides the HTTP 400 JSON-RPC envelope, whose body `postForSSE` never reads (it returns only `{kind, status, statusText}`). The client's `onNotFound` therefore fires only through the LEGACY in-stream `-32001` lane, which the ratified backend never emits; an HTTP-400 `rr_not_found` currently surfaces as a generic fatal. Behavior is unchanged by this PR (UT-041/013 pin the existing paths); parsing the 400 envelope is follow-up work, owner-gated.

- `phase: ""` tolerance renders nothing in the UI until the first reconcile populates `overallPhase` — acceptable: the pane already renders an undefined-phase state; no fabrication. A never-reconciling RR idles silently under heartbeats (rev-6 receipt, fresh-eyes F2): a backend failure mode outside the console's fence.
- The session-events route and fresh-start descriptions arrive via the pin but are unconsumed here; adopting them is separate work if wanted.
