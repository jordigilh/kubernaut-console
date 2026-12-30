# Round-11 combined plan — CodeRabbit 7 + OCR 7 (single-field carrier per the skill)

All 14 findings triaged >90% address-confidence. Blame-RCA: 10 fix-induced
(rounds 9–10), 4 deeper-layer; severity 1 major / 2 medium / 11 minor-low.

## Coverage map (requirement | fix | probe)

| # | Finding | Fix | Probe |
|---|---|---|---|
| CR1 | Symmetry test's query keeps default sess-fu-1 — fallback arm unpinned | query gets `mcpSessionId: undefined` | the round-10 symmetry cell fails if the fallback is removed |
| CR2 | Unknown content-bearing subtype → ready-with-empty-exchanges silently | unknown subtype + content → degraded with a NEW message variant naming the unrecognized `apifrontend.followup.*` type (the existing skew note's framing is inverted: the read DID carry content; the console projection doesn't know the subtype) | new cell: `apifrontend.followup.future` with question → degraded with the new variant |
| CR3 | Retired-arm reset lacks controller ownership — an old conversation's late send clears the successor's streaming flags | reset only when `abortRef.current === controller` AND retired | fence-test: retired send that WAS superseded leaves successor state intact |
| CR4 | Content-length precheck throws without cancelling the body | `void response.body?.cancel?.()` before the throw | covered by the F13(c) cell + code path; add cancel assertion where observable |
| CR5 MAJOR | After adopt→404-reset→init B, the stale init A's header is accepted (guard keyed on adoptedSessionId already cleared) | REQUEST-EPOCH fence: sendMcpRequest/sendMcpNotification capture `initEpoch` at dispatch; observeResponse rejects responses whose request epoch ≠ current (stale — whole response, not header-only) | F9 cell amendment (adversarial): discriminate via the post-A call's `Mcp-Session-Id` REQUEST header equaling B's id — 'no third initialize' is vacuous (sessionInitialized stays true either way) and the harness's per-call response headers mask the clobber |
| CR6 | Scoped stalled-body test invalidates during the 300ms init wait — the error-read-during-invalidate path never runs | serve the stalled 400 on the INITIALIZE call so the read is in flight when invalidate lands | the reworked cell pins invalidated (not 404-fallback) |
| CR7 | `.kn-note` uses undeclared `--kn-chat-muted` → 2.4:1 contrast on dark | DECLARE `--kn-chat-muted` in both theme blocks with verified values: light `#6A6E73` (≈5.1:1), dark `#A5B5CA` (≥4.5:1 on the dark surface); also declare `--kn-chat-muted-bg` or drop the fallback | visual lane + governance CSS tests |
| O1 | Refusal branch re-evaluates session id ×3 with `!` assertions | hoist `const session` like the answer branch | existing cells |
| O2 | Duplicated incomplete hedge prose in the unanswered arm | hoist `if (incomplete) return …` above the disposed split (reviewer's exact shape) | existing screen cells |
| O3 | submitInput's follow-up/A2A tails are near-verbatim copies | extract `dispatchWithDraftRestore(text, dispatch, logLabel, userMessage)` — the error text/log label are PARAMETERIZED (the branches differ); `restoredReadOnly` reset and `setInvestigationCancelled(false)` stay OUTSIDE the helper with their distinct contract comments | full component suites green |
| O4 | Short CONTINUATION page stop unpinned in the trail loop | new cell: full page 1 → short page 2 with cursor → note, events kept, Load-more retired | the new cell |
| O5 | `"apifrontend.followup."` (empty suffix) passes as family member — adapter AND transcript sibling sites | require non-empty suffix at BOTH sites; pin | near-miss probe additions |
| O6 | `const payloadString = followupString;` alias | inline `followupString`; move the rationale comment to the mapping | tsc/lint |
| O7 MED | Unparseable OUTCOME time: doc claims symmetric -Infinity eligibility; actual behavior fails to pair (fail-closed) | keep behavior; correct BOTH doc sites (timeKey ladder comment + notAfter docstring); probe pins the FULL shape (orphan answer exchange with question undefined + the query surfacing answerNotRecorded) | new cell pinning the full two-sided degradation |

## Sibling sweeps
- O5: both `isFollowupTyped` (adapter) and `isFollowupEvent` (transcript) prefix gates.
- CR3: the else-arm reset is the only hook-state reset outside cancelStream/supersede.
- CR5: the epoch fence covers sendMcpRequest AND sendMcpNotification (both learn headers).

## Stale-prose audit
- O7's doc line is itself the fix target; CR5 makes the observeResponse
  comment's "stale pre-adoption round" claim true by construction.
