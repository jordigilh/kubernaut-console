# Implementation Plan: #174 — AF/KA investigation lifecycle & concurrency qualification run (plan of record)

Status: DRAFT — pending adversarial review loop and owner ratification on
[#174](https://github.com/jordigilh/kubernaut-console/issues/174).

Scope decision (owner, 2026-12-24, this session): **plan of record only.**
No live probe, no environment mutation, no auth/RBAC repair, and no new
recovery API is performed or authorized by this plan, exactly per the issue
boundary. The qualification **run** executes only after this plan is
ratified and the owner pulls the trigger; the harness itself is not defined
here (it is #339's ratified plan
`docs/tests/339/IMPLEMENTATION_PLAN.md` v2, 2026-12-20).

## 0. Bounding (owner directives, not re-litigated)

- **#174 is the coordination and evidence issue.** The journey cells
  (J-1..J-7), the interruption matrix (M-1..M-10), the pane cells
  (P-1..P-4) and the harness that drives them are **owned by #339's
  ratified plan** (re-scoped to the #358 pane+popover surface per the
  2026-12-20 amendment). This plan does not redefine any cell; it is the
  run-coordination plan: prerequisites, pins, evidence contract,
  upstream-delta register, and sign-off closure.
- **#440 run wiring is merged** (`24b3c631`, on main): the
  `workspace_flip` dispatch input, `LIVE_E2E_DENY_USERNAME/PASSWORD`
  deny-persona env, `kind-verify-deny-persona.sh` fail-closed preflight,
  and the JOURNEY_RECORD.md emission into the diagnostics tree. Issue #437
  is CLOSED. The run is dispatchable from main once the remaining gates in
  §2 clear.
- **The run trigger is the owner's call** (#437 closing record). Nothing in
  this plan triggers, schedules, or pre-authorizes a run.
- **R-1 (console MCP client singleton) is structurally resolved** by
  ADR-014 §7 (one `McpClient` per pane, maintainer-final). It remains a
  journey *observation cell* in the #339 harness, not pre-work here.
- **#310 qualified-release closure stays open** and is not gated by this
  plan; for this run the owner disposition (#437, 2026-12-22) stands: the
  flip surface is built from origin main, recorded in JOURNEY_RECORD.md as
  an origin-main build, not a tagged qualified release.
- **#340 (abandonment-cancellation consumption decision) is CLOSED**
  (2026-12-15): **wire the browser-safe abandonment cancellation now — it
  is the qualified M-4 path** (the #339 harness asserts the wired path via
  keepalive-POST counts; JOURNEY_RECORD M-1 deviation note records the
  #2785 wiring cancelling the armed RR at the reload's `pagehide`).
  KA-inactivity reclamation is the backend **backstop**, not a co-equal
  qualified M-4 path — a run where it fires records a deviation, never a
  pass.

## 1. Identity and ownership contract register (run-time verification targets)

The five identities (C1 principal+session generation, C2 A2A context, C3
A2A task/stream turn, C4 RR, C5 driver) and their explicit non-equations
are defined on the issue's qualification plan (§1) and are **not restated
as normative text here** — the JOURNEY_RECORD and the sign-off rows cite
that table directly. Run-time additions since the plan's AF/KA source
verification (2026-12-14), all merged upstream and to be recorded as the
pinned revision's facts:

| Upstream change | Merged | Effect on the #174 journey |
|---|---|---|
| PR #2926 — write-time lease-identity fencing for AgentSession terminal status writes | 2026-12-23 | Strengthens C5: terminal-status writes are lease-identity-fenced, hardening M-4 abandonment path) and M-10 (wrong-user refusal) against write races. |
| PR #2929 (implements issue #2923) — late-result audit event for terminal results after the backstop | Merged 2026-12-24 (`d2a1c60`) | M-8 gains an explicit upstream audit surface: late results after the backstop emit an audit event; the console must still not mutate a terminal RR's presentation. |
| PR #2928 — statemachine recovery degraded marker in `session_phase_changed` | Merged 2026-12-24 (`ca59f17`) | M-3/M-6 status observation may surface a degraded-recovery marker in the DS payload; the journey records its presence/absence at the console surface rather than treating it as an error. |
| kubernaut#2840 — wrong-identity refusal test on the #2370 console cancel route (landed as PR #2841, merged 2026-12-14) | CLOSED 2026-12-14 | The M-10 evidence gap cited in the §6 AF/KA rows is closed; the journey cites PR #2841's landed test instead of the former known-reference. |

These are **pinned-fact registers, not assumptions**: each is verified
against the pinned kubernaut SHA at run time (§3), and any drift is a
recorded finding, not a silent pass.

## 2. Run gates (all must be green before the owner triggers the run)

| # | Gate | State at authoring (2026-12-24) | Owner |
|---|---|---|---|
| G-1 | Harness plan ratified + specs landed | DONE — #339 plan v2 ratified 2026-12-20; PR #400 merged | #339 (closed leg) |
| G-2 | Run wiring on main | DONE — PR #440 (`24b3c631`), issue #437 CLOSED | #437 (closed leg) |
| G-3 | Lane session-expiry fix #448 (oauth2-proxy `--cookie-expire` + Dex refresh, `deploy/kind/oauth2-proxy.yaml`) | OPEN — nightly 51549313456 lost 36 tests to a ~68-min expiry; per #448's plan-of-record flow | #448 plan of record (owner merges) |
| G-4 | Upstream kubernaut ref pinned | Mechanism exists (#339 §5.5 `resolve-pins` override); **no merge-push image workflow exists upstream** — #174 §5 template's "prebuilt images" row must be resolved at run time as a specific build ID or from-source, by the environment owners | Environment owners |
| G-5 | Environment-owner §6 row signed (helios08 capacity, personas, teardown) | UNSIGNED | Environment owners |
| G-6 | This plan ratified on #174 | DRAFT | Owner |

Non-gates (recorded, not blocking): #427 (console `followup_exchange_id`
consumer wiring) — the transcript projection degrades honestly with the
text-pairing fallback while it is open; kubernaut#2934 (demo-lane reader
binding), #444 (password-fallback siblings), #442 (large-trail rendering
latency) — follow-ups surfaced during the #436/#440 review cycles (per
each issue's own record); none gates the run.

## 3. Run-coordination sequence (executed by the owner after G-6)

1. Confirm G-3 (#448) merged and the next nightly (or a dispatched lane
   smoke) survived past the previous ~68-min expiry point with zero
   auth-cascade failures — the #448 acceptance evidence, quoted in the
   journey record.
2. Pin the kubernaut/operator/scenarios refs per #339 §5.5 and resolve G-4
   with the environment owners (specific build ID or from-source), **and
   confirm G-5** — the environment-owner §6 row signed (capacity,
   personas, teardown) — before any dispatch. **Pin floor:** the kubernaut
   pin must be `d2a1c60`+ (the PR #2929 merge, 2026-12-24) for the §1
   register to hold; a pin below it records the register rows merged
   after the pin as drift findings by construction (at minimum #2929;
   #2928 as well for pins below `ca59f17`), never as verified
   facts. The starting reference per the #437 owner dispositions
   (2026-12-22): console `24b3c631`+, `workspace_flip=true`, mock LLM,
   local mode.
3. Dispatch the lane run with `workspace_flip=true` so J-3..J-7's
   workspace leg runs, and with the deny-persona env (exported by the
   #440 wiring) so M-10 runs
   (`kind-verify-deny-persona.sh` fails closed on realm drift).
4. The run emits JOURNEY_RECORD.md into the diagnostics tree (§5 of the
   #174 template): run id, console SHA + flip posture, pinned refs, deny
   persona by role pseudonym, and the #2899 note — **which is no longer
   an OPEN-degradation note**: kubernaut#2899 is CLOSED (PR #2913
   merged 2026-12-23, typed payload columns + `followup_exchange_id`
   now serve). The record verifies at run time which pairing path the
   console transcript projection took (exchange-id or the #427 fallback)
   and records it as a fact.
5. Post the completed JOURNEY_RECORD to #174 with the three evidence
   classes (source inspection / synthetic / deployed) kept distinct;
   fixture-only or mocked-lane results are never presented as deployed
   sign-off (#175 bar).
6. Sign off the remaining §6 rows from the recorded evidence; close #174
   when every acceptance box on the issue is checkable from the record.

## 4. Evidence and capacity-bounds contract (carried, with the 2026-12-24 addendum)

- **Evidence template:** #174 §5, implemented by the #440 wiring's
  JOURNEY_RECORD emission; personas by role pseudonym only; credentials
  never recorded (SECURITY.md, #168 redacted-evidence precedent).
- **Two distinct capacity bounds** (2026-12-24 addendum; kubernaut#2927
  merged 2026-12-23): KA global `interactive.maxConcurrentSessions`
  (typed `max_sessions`) and AF per-user `rateLimit.maxConcurrentSessions`
  (default 3, typed refusal, audited `ratelimit.denied`). The journey
  records both; a capacity refusal is never misread as concurrency
  cross-talk (which C5 verification rules out structurally: all KA
  session state is rr_id-keyed).
- **Pacing bounds for the record:** 10-min `Analyzing` per-phase default
  (overridable per-CR), 25-min whole-investigation cap, 30-min KA session
  TTL, 15-min approval TTL. A mid-journey expiry is a valid observation;
  the record names which bound fired.

## 5. Non-goals (carried from the ratified #339 plan §4)

No Rev 2 surfaces (multi-window, bell/switcher, decision controls in the
popover — the panel+popover surface *is* the console's chat surface; the
single-presenter model is the design); no reload-safe restoration (#167) changes beyond ADR-014 §2 — the #392
restore semantics the harness asserts are observed, not extended;
no parameter editing (#3); no auth/RBAC repair; no environment mutation;
no new recovery API; no re-qualification of upstream-qualified behaviors
beyond the console surface (`session_replay` handback
E2E-AF-2817-010 stays upstream-qualified, re-validated at the console
surface only). "Recovery" means only the BR-INTERACTIVE-010 same-user
reconnect handback; every other matrix row is observation-only.

## 6. Review loops (project methodology)

Adversarial review by fresh-context subagents before ratification; loop
until no new addressable findings; records appended here. Receipts below.

### Loop records

- **Round 1 (fresh-context subagent, 2026-12-24): 7 findings (1 high, 2
  medium, 4 low) — all folded.** HIGH: §0 misstated the #340 closing
  decision as "record whichever ran"; corrected — the wired #2785 path is
  the qualified M-4 path, KA-inactivity is the backstop recorded as a
  deviation. MEDIUM: PR #2923 is the issue, PR #2929 (`d2a1c60`) is the
  merge — citation corrected; the §3 pin floor (`90af0f91`+) predated two
  §1 register rows — floor raised to `d2a1c60`+ with an explicit
  drift-rule for lower pins. LOW: named PR #2841 as the landed M-10
  evidence; G-3 ownership restated per #448's record (no session named);
  §5 non-goals restated from the #339 §4 carried form (dock clause was
  stale post-pane-amendment); G-5 confirmation folded into §3 step 2.
  Cleanly verified by the same round: the #440 wiring facts, kubernaut
  closures/merges, the capacity addendum, the #437 owner dispositions,
  §6 coverage of all four acceptance boxes, and zero boundary violations.
- **Round 2 (fresh-context subagent, 2026-12-24): 3 findings (all low) —
  all folded; round-1 folds independently re-verified faithful.** LOW:
  §2 non-gates provenance restated to each issue's own record (the #437
  close-out named none of the three; #442 was filed from the #436 review
  cycle); §3 drift-rule made precise for pins between `ca59f17` and
  `d2a1c60` (#2928 included only below `ca59f17`); §3 "handoff pair"
  framing dropped — the starting pins now cite the #437 owner
  dispositions (2026-12-22) directly. Same round re-verified clean: all
  upstream citations, the #340/M-4 fold, pin floor, G-gates, capacity
  bounds, loop-record accuracy, and zero boundary violations.
- **Round 3 (fresh-context subagent, 2026-12-24): 1 finding (low) —
  folded; round-2 folds independently re-verified faithful.** LOW: §5's
  reload-safe-restoration non-goal was broader than the #339 §4 form it
  carries — restored with the ADR-014 §2 qualifier ("changes beyond
  ADR-014 §2; the #392 restore semantics the harness asserts are
  observed, not extended"), since the M-1 restore side landed (#392) and
  is asserted by the harness. Same round re-verified clean: all
  upstream citations, gates, loop-record accuracy, acceptance-criteria
  coverage, zero boundary violations.
- **Round 4 (fresh-context subagent, 2026-12-24): CLEAN — zero addressable
  findings; loop closed.** Three zero-severity style nits folded
  (stray-space; M-10's enabling input unscoped from `workspace_flip`;
  "#174 §5 template's" disambiguation). Full re-verification this round:
  all upstream citations, gates, pin floor, loop-record accuracy,
  acceptance-criteria coverage, zero boundary violations.




