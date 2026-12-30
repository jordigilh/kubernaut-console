# #495 — DTO rarUid Approval Rounds (DD / plan of record)

Closes jordigilh/kubernaut-console#495. Bounded spec; nothing else lives here.
Ratification record goes on the issue.

## Defect

ChatContainer's approval-round guard keys on a LOCAL per-RAR sequence
(`approvalRoundByRarRef`, #483): every fresh `kubernaut_get_approval_request`
read landing bumps a counter, and dispatch/stamp/notice guards compare counter
captures. The counter carries no server fact — it cannot distinguish "same
server round, re-read" from "new server round" except by assuming every read
is a new round, which forced the #494 R5 ordering machinery
(`markerUidAtReadRef` snapshots, the `markerUidAtPhaseExitRef` boundary
capture, `rearmEpochRef`) to reconstruct round boundaries client-side. The
DTO already carries the causal identity — `rar_uid` (the RAR instance UID,
`crd_tools.go:337`, top-level snake_case) — but `toApprovalRequest` maps
nothing of it, so status-path-minted markers are uid-less and the #494
two-horn residuals stay open: (1) the boundary-capture race (a mint in the
deny→refresh flight window vs the phase-exit capture), (2) the denial
fallback (`provenStaleUid ?? dispatchedMarker?.rarUid` — a uid-less token
read falls back to the marker's minted uid, UT-CONSOLE-494-009; it closes
as dead code on uid-ful DTOs and survives as the uid-less-DTO trigger —
R5), (3) the
adoption clear (useChat's `markerUid === undefined && resolutionUid ===
rarUid` path exists only because status-minted markers carry no uid).

## Requirements

- R1 (DTO boundary mapping — the single normalization point):
  `toApprovalRequest` maps `rarUid: asNullableString(data.rar_uid) ??
  undefined` — snake_case ONLY, one key per value (owner naming directive,
  #495 issue body), exactly as the DTO's json tags pin (`crd_tools.go:337`).
  A malformed (non-string/empty) or absent value maps to `undefined`; the
  round guard then degrades to the name-only fallback (#483 semantics), never
  a wrong-state. The field lands on the existing
  `ApprovalRequest.rarUid?: string` (#494 R1) — no new interface field.
- R2 (dual-read collapse, same boundary): `review_token`/`reviewToken` and
  `decided_by`/`decidedBy` collapse to the DTO's canonical wire spelling
  read once — `review_token`, `decided_by` — still normalized to camelCase
  `reviewToken`/`decidedBy` in the mapped output. No snake+camel dual read
  survives (owner directive, #495 issue body). `remediation_request` keeps
  its `remediationRequestRef?.name` companion read (a different SHAPE, not a
  spelling dual: the CRD spec projection vs the DTO flat field — out of
  scope).
- R3 (marker identity at EVERY read landing — status path AND
  `refreshApprovalBinding`): the marker's `rarUid` follows the DTO's
  `rarUid` under a SPLIT rule by branch:
  - Same-RAR owner branch (the marker already belongs to this RAR): stamp
    the DTO's uid ONLY when the DTO CARRIES one — OVERWRITE of a
    prior-round uid with the server's current identity (a re-arm ALWAYS
    changes the uid server-side; a uid-ful read is therefore always the
    newer truth). A uid-LESS read ABSTAINS: it learned nothing about the
    round, and wiping the marker's SSE-minted uid (#2953 family — the only
    discriminator on pre-#2955 backends) would open a between-landings
    window where a stale prior-round resolution stamps the fresh marker via
    the name-only fallback. On uid-less DTOs the marker's uid identity is
    the SSE family's alone — the #494-era protection between boundaries
    (the boundary-case delta is owned in the residuals).
    A uid CHANGE is a re-arm: the owner marker's PRIOR-round
    `approvalResolution` is CLEARED with it (a resolution stamped under the
    prior uid is not this round's history, and the new round's
    `approval_request` artifact is then suppressed as an idempotent
    same-uid write — nothing else would clear it); the ONE keep is the
    same-uid ADOPTION case (a uid-carrying resolution that proved its own
    round against a uid-LESS marker — `markerUid === undefined &&
    resolution.rarUid === newUid`, mirroring useChat's keepResolution).
    A SAME-uid re-read touches nothing (early return).
  - Different-RAR rewrite and fresh mint (a NEW marker identity): SET-OR-
    CLEAR, mirroring useChat R2's explicit-write rule — RAR B's marker must
    never inherit RAR A's uid (the CR#6 rewrite), and every mint names the
    field (a silent spread would preserve a stale uid).
  The server's DTO is live RAR state (backend-restart staleness already
  fenced by `isStaleMcpResult`). In the refresh, the freeze, the
  `approvalRoundUidRef` write, AND the marker stamp all run BEFORE the
  token check (a token-less refresh still learned the round identity and
  still supersedes a pre-existing resolution — aligned with the status
  path, where the freeze fires at every landing); a token-less refresh
  ALSO invalidates the cached binding under the read's canonical name
  (mirroring the status path's token-less branch — a read that observed
  no binding must not leave a stale token cached under a name the caller
  did not check).
- R4 (retire the sequence and the #494 R5 machinery):
  `approvalRoundByRarRef`, `sideCardApprovalRound` (the `{name, round}`
  state), `markerUidAtReadRef`, `markerUidAtPhaseExitRef`, `rearmEpochRef`,
  and the phase-exit boundary capture (`awaitingPhaseMemoryRef` +
  `wasAwaiting` block) are DELETED. Replacements:
  - `approvalRoundUidRef: Record<string, string | undefined>` — the
    latest-read uid per RAR (written at both read landings, at the R3 stamp
    sites); the current-truth source for the stamp and notice guards.
    LIFECYCLE: reset in `clearConversation` ONLY — it SURVIVES the RR
    switch, exactly like the sequence map it replaces (the retained-card
    stamp contract, 4962342051: a retained card's decision across an RR
    switch must still pass the guard). No per-RR reset: the superseded
    `markerUidAtReadRef`'s per-RR reset existed only to scope the epoch
    comparison — uid equality carries no epoch and cannot be "faked" by an
    investigation switch away-and-back; the value itself supersedes.
  - `approvalTokenRoundUidRef` records the DTO's `rarUid` at each token
    cache write (token and uid bound by the SAME read — the old
    marker-derived write at the status path and the `findLast` marker read
    in the refresh both die).
  - The ApprovalCard remount key derives from the card content directly:
    `${name}:${reviewToken ?? ""}:${rarUid ?? ""}` — the lockstep round
    state existed only because the round number was not on the card; the uid
    is. A fresh ROUND (uid change) remounts (latch, reason, countdown
    reset) — and a re-arm ALWAYS changes the uid (delete/recreate), so the
    UT-CONSOLE-475-006 same-token re-arm healing is preserved by the uid
    segment; a same-round re-read updates content without remount (behavior
    change vs the sequence key, which remounted on every read landing —
    pinned by a cell).
- R5 (uid-keyed dispatch/stamp/notice guards):
  `dispatchApprovalDecision` captures `dispatchedUid` from
  `approvalTokenRoundUidRef` (the read that served the token — NOT the
    latest read) AND the dispatch-time marker uid (`dispatchedMarker?.rarUid`,
  the identity-owner marker already captured at dispatch); the
  missing-token and binding-denial refresh baselines and
  `stampRoundGuardedResolution`'s round comparisons re-key on uid equality.
  The stamp guard is a CONJUNCTION of two comparisons, each catching a
  round-advance channel the other cannot see, both re-derived inside the
  deferred updater (the same discipline as today's ref re-derivation):
  (a) `approvalRoundUidRef.current[rarName] === dispatchedUid` — a fresh
  READ landed inside the latency window (replaces the sequence comparison);
  (b) the identity-owner marker's CURRENT uid === the dispatch-time marker
  uid — a fresh-round marker minted by the SERVER-PUSH path (useChat's
  `approval_request` artifact) with no read landing; this closes the #494
  server-push residual pinned at the stamp-guard comment
  (ChatContainer.tsx:1994-1998), which comparison (a) alone cannot see (no
  read → the ref never advances). The (b) derivation keys on the
  DISPATCHED marker (found by id) while it still belongs to this RAR —
  its own uid, or the newest same-ref marker's uid when a later marker
  appeared; when the dispatched marker was RE-HOMED by the CR#6
  different-RAR rewrite, (b) carries no signal for THIS RAR (the rewrite
  was a READ — the other RAR's; this RAR's own reads are channel (a)) and
  passes, restoring the retained-marker stamping contract. The triple
  interleave (a different-RAR rewrite AND this RAR's server-push mint AND
  the stale response, all in one window) is (b)'s named blind spot — the
  pre-slice behavior for that interleave, accepted as a residual. Either
  failing routes to the existing
  markerId-scoped stale branch. The CALL-TIME return (the handlers'
  `roundCurrent` signal — the latch release and the notice clear key on it)
  derives from the SAME conjunction, both comparisons, with today's
  call-time/deferred divergence residual carrying over unchanged. Uid-less
  on both sides degrades to
  equality (name-only). The NOT-LANDED baselines (both `refreshed !== true`
  cases) capture the DISPATCH-TIME `approvalRoundUidRef` value — the exact
  analog of today's `dispatchedRound` (lockstep with it) — NOT
  `dispatchedUid` (the token-read uid; a naive implementation reuses it
  because it is in scope, but the two sources diverge under this
  re-keying). The denial invalidation KEEPS its
  `?? dispatchedMarker?.rarUid` fallback: on a uid-ful DTO the primary is
  always present (the fallback is dead code there — horn 2 closes); on a
  uid-less DTO (pre-#2955 backend) the token read records `undefined` and
  the marker's SSE-minted uid (#2953 family) is the only invalidation
  trigger — dropping it would strand a stale uid that no read can clear
  (R3's owner-branch abstention never clears it; only a landed uid-ful
  stamp or the fallback can). A uid-less token read with a uid-less marker
  makes the invalidation a no-op (`invalidateStaleMarkerUid` already guards
  on `undefined`) — the safe abstention.
- R6 (no useChat change): `useChat.ts` is untouched. Closing the residuals
  is a consumer-side effect: status-minted AND refresh-stamped markers now
  carry uids (horn 3's adoption path narrows to restored/pre-identity
  markers), the boundary race's machinery no longer exists (horn 1 closes by
  construction — the read IS the boundary fact), and the token-uid is
  read-bound (horn 2 closes on uid-ful DTOs — the fallback becomes dead code
there; it survives as the uid-less-DTO trigger, which is not a defect but
the #494-era protection that backend class still needs — see R5).

## Acceptance cells

`packages/ui-core/src/lib/approval-request-dto.test.ts` (existing file
convention) for D-cells; `packages/ui-core/src/components/ChatContainer.status-stream.test.tsx`
(prefix UT-CONSOLE-495-) for the guard cells.

RE-BASELINE INVENTORY (each harness DTO GAINS `rar_uid` matching its SSE
uids, and each cell's expected outcome is RE-DERIVED from the new uid
source — the invalidation cells' token-round identity moves from the SSE
artifact to the DTO, so a preserved pin is a rewrite of the source, not a
no-op):
- UT-CONSOLE-494-001..009 (`wireWireIdentityApprovalHarness`,
  `pendingBindingRead`, the read builders at :3826/:3924/:4127): 006's
  epoch-based clear becomes the R3 overwrite; 009's fallback pin becomes
  the uid-less-DTO fallback (R5 keeps the fallback; the cell pins it as the
  old-backend degradation); 004/005/007/008 pin the same behaviors with
  DTO-sourced uids.
- UT-CONSOLE-475-006 and the 475-family cells (:3217/:3280/:3411, the
  :3660 round-bump comment): the harness gains `rar_uid`; the remount now
  keys on the uid segment — the cell's assertion (successor stays
  decidable) is preserved by the uid change instead of the round bump.
- UT-CONSOLE-406-051 ("a camelCase decidedBy payload maps the read's
  attribution") and the `approval-request-dto.test.ts` camel-acceptance
  cells (:132-135): REWRITTEN to the R2 snake-only contract — a camelCase-only
  payload maps to `undefined` attribution; the snake spelling pins the
  attribution.
- IT-CONSOLE-CHAT-2783-001 (the no-token re-read cell, :1698): traverses
  the moved freeze — a token-less refresh now supersedes a pre-existing
  resolution (fresh-read precedence extended to the missing-binding retry
  path, the 494-008 accepted-residual behavior). Named here so a failure
  reads as re-baseline, not regression; P2 covers it.

- D1 (RED): `toApprovalRequest` maps `rar_uid` → `rarUid` (valid string);
  absent → `undefined` (including the `omitempty` spelling: a current
  backend omits the key, never sends a malformed one, for a uid-less RAR);
  malformed (number/empty) → `undefined`.
- D2 (RED): `review_token`/`decided_by` read snake ONLY — a camelCase-only
  payload maps to `undefined` (the dual read is gone); the existing
  valid-wire cells stay green.
- G1 (RED): a status-path read landing stamps the identity-owner marker's
  `rarUid` from the DTO (fresh mint, same-RAR owner, and different-RAR
  rewrite branches each pinned).
- G2 (RED, the no-boundary-signal window): the marker's stale uid is minted
  by an SSE artifact AFTER the last re-arm boundary (no epoch advance
  between mint and read), then a uid-ful read lands — pre-fix the
  clear-if-unchanged logic never fires (the epoch did not advance since the
  snapshot), the stale uid survives, and the fresh round's resolution
  abstains; post-fix the owner-branch overwrite stamps the DTO uid and the
  resolution stamps. The complement of 494-006 (which stays green as the
  boundary-advance case).
- G3 (GREEN-only re-baseline): a stale DIFFERENT-uid resolution abstains
  against a read-stamped marker; a matching-uid resolution stamps — the
  useChat guard is untouched; the cell re-pins 494-001/002's behavior under
  the new mechanism (494-001's cross-RAR rewrite now stamps RAR B's DTO
  uid; 494-002's stale-uid clear becomes the owner-branch overwrite).
- G4 (RED, the #494 server-push residual's closure): a fresh-round marker
  minted by the SSE path (new uid on the marker, no read landing) inside
  the dispatch's latency window — pre-fix the unchanged-round response
  stamps it (the residual pinned at ChatContainer's stamp-guard comment);
  post-fix the stamp guard's comparison (b) — the current marker uid vs the
  dispatch-time marker uid — stops the stamp, the latch releases, the
  notice does not clear.
- G5 (GREEN-only pin): the denial invalidation keys on the TOKEN-read's
  uid; a re-mint during the deny→refresh flight survives (preserves
  494-005/007/008 semantics under the new uid source).
- G6 (RED, the epoch-advance window): a uid-less DTO (pre-#2955 backend)
  where the re-arm boundary advanced and the fresh round's SSE artifact was
  LOST in transit (the #295 watchdog-resync class) — pre-fix the read's
  clear-if-unchanged logic CLEARS the stale SSE uid (the name-only fallback
  resumes); post-fix the owner-branch ABSTENTION keeps it, so the fresh
  round's resolution abstains until a fresh artifact arrives (or a uid-ful
  backend). This is the DELIBERATE TRADE the split rule makes on that
  backend class — owned in the residuals — not "exactly #494": abstention
  preserves SSE-identity protection between boundaries (where #494's
  between-landings behavior already matched) at the cost of the
  artifact-lost-at-boundary case. Mint/rewrite set-or-clear, the denial
  invalidation falls back to the marker uid, guards pass on
  undefined===undefined, and the remount key falls back to name+token (the
  494-009 re-baseline).
- G7 (RED): the ApprovalCard remounts on uid CHANGE, not on a same-uid
  re-read (content updates in place); the 475-006 scenario re-run with
  DTO uids stays decidable via the uid-keyed remount.
- G8 (RED): a `refreshApprovalBinding` landing stamps the marker's uid AND
  freezes read-observed resolution — including a TOKEN-LESS refresh (the
  round identity and the precedence fact are learned regardless of the
  binding). Pinned by UT-CONSOLE-495-004 (the tokenless stamp + the
  banner-suppression drift) and UT-CONSOLE-495-005 (the G6 trade window).
- Control objectives: AC-12, SOC2 CC6.1, ASVS V5.1 (untrusted-payload
  normalization at the boundary), FedRAMP AU-2/AU-3 (decision attribution
  unchanged).
- Fallback criterion: the useChat approval suite
  (UT-CONSOLE-CHAT-035/063/065-072 class) stays green — no useChat change.

## Probes

- P1 (RED receipts): D1/D2 fail pre-fix (no `rarUid` mapping; camel read
  still accepted); G1/G2/G4/G6/G7/G8 fail pre-fix (no read-stamp mechanism;
  G4's server-push stamp and G2's no-boundary stale uid are today's
  behavior; per-read remount is today's behavior) — quoted in the GREEN
  commit message. G3 and G5 are GREEN-only pins (their mechanisms — the
  useChat resolution guard and the proven-uid invalidation — survive the
  re-keying).
- P2: full ui-core vitest green post-fix, including the re-baselined
  UT-CONSOLE-494 and UT-CONSOLE-475 cells.
- P3: `git grep` receipts — `approvalRoundByRarRef`,
  `markerUidAtPhaseExitRef`, `rearmEpochRef`, `sideCardApprovalRound`,
  `markerUidAtReadRef`, `awaitingPhaseMemoryRef` return zero hits
  post-retirement.

## Gates

vitest (`cd packages/ui-core && pnpm exec vitest run`), repo-root `pnpm lint`
(0 errors), `pnpm exec tsc -b` (zero new-error files vs baseline),
`saga-detector.py --diff <merge-base>..HEAD`, coverage ≥90% changed
lines/branches, REFACTOR gate (Form A or B), OCR gate loop: two consecutive
recorded rounds with findings_new == 0. Line-level economy: this slice's
budget anchor is the SUBTRACTION — R4 deletes a ref family, a state pair,
and the boundary-capture effect block; every added line traces to R1-R5.

## Residuals

- Mixed-emission interleave (transitional backend): a marker minted by a
  uid-LESS read whose round later emits uids — a locally stamped decision
  (round-guarded on the undefined===undefined conjunction) is CLEARED when
  the same round's first uid-ful read lands (the adoption predicate
  requires the resolution to carry the uid it never had; no stamp-time
  value can know a future uid). The clear is R3-conformant (a uid change
  is treated as a re-arm — the aggressive direction; a uid-less local
  stamp never proved its round); the window requires emission skew WITHIN
  one round (a pre-#2955 or mixed-replica backend). Transcript-only harm;
  the server record is authoritative and the card self-heals via
  fresh-read precedence. Owner may flip to the permissive keep (extend
  the adoption predicate to uid-LESS resolutions) at the cost of reopening
  stale-survival for uid-less markers — RQ-3.
  STAMP-FIX RE-DERIVATION (preflight, supersedes the round-4 suggestion):
  stamping `rarUid: dispatchedUid` on local decisions does NOT close this
  window (the uid-less round makes dispatchedUid undefined) and its
  keep-arm has no reachable correct state: a uid-FUL token read always
  stamped its uid onto the owner marker (so the marker is not uid-less
  when the adoption predicate could fire), and any stamp predating a
  uid-less marker's mint belongs to a PRIOR round — a keep there would
  preserve a cross-round decision. The stamp is therefore REJECTED under
  line-level economy (a line with no reachable correct effect); the
  finding's terminal state is this residual row plus RQ-3's fork.
- SSE-newer-during-flight window: an `approval_request` SSE event for round
  k+1 landing during a round-k DTO read's network flight. MID-FLIGHT
  CASE CLOSED (the review's Major, guard at both read landings): the
  landing compares the identity-owner marker's uid against a read-START
  snapshot — a uid that changed mid-flight to one the read does not vouch
  for makes the landing abstain entirely (no freeze/ref/marker/card
  writes; the latch stays released), so the newer SSE-minted identity
  survives and the delayed response fails comparison (b). Pinned by
  UT-CONSOLE-495-010. The REMAINING window: the SSE event landing AFTER
  the read's landing puts the OLD uid on the marker until the next read
  or a re-delivered artifact heals it — the transport-reordering class
  #494 already accepted.
- Pre-#2955 backends (uid-less DTO): owner-branch reads ABSTAIN (the
  SSE-minted uid survives — useChat's R4.3 stale-resolution protection
  holds between boundaries); the DELTA vs #494: #494's clear-if-unchanged
  logic cleared the stale uid whenever the re-arm epoch advanced, so an
  artifact LOST at a boundary (the #295 watchdog-resync class) healed at
  the next read; the split rule's abstention keeps the stale uid there and
  the fresh round's resolution abstains until a fresh artifact arrives.
  This trade (SSE-identity preservation between boundaries vs
  artifact-lost-at-boundary healing) is deliberate — the artifact-lost
  case is the same transport-reordering class #494 already accepted — and
  it is what G6 pins (UT-CONSOLE-495-005: the trade window, then the
  artifact self-heal). The denial invalidation falls back to
  the marker uid (the retained R5 fallback — the only trigger on that
  backend class); the remount key falls back to name+token, so a same-token
  re-arm's fresh round does NOT remount the card — re-opening the
  UT-CONSOLE-475-006 latch class there (no healing path until a token or
  name changes). This loss is owner-gated: RQ-2. On uid-ful backends a
  re-arm ALWAYS changes the uid, so the 475-006 guarantee holds by
  construction — with one caveat: that immutability is WEBHOOK-enforced
  (a decided RAR cannot reset to Pending in place;
  remediationapprovalrequest_handler.go), not CRD-intrinsic — a
  webhook-down window (or a direct apiserver write) could re-arm in place,
  same name, same UID, and the uid-keyed remount would not fire there
  either. Same-UID re-arm is out of contract on every supported path
  (the review-token binding keys on the same instance identity). A uid-LESS
  read in flight when a newer SSE artifact lands also abstains — it
  preserves the newer SSE uid (strictly better than stamping the old one).
- Same-uid re-read inside the dispatch latency window now PASSES the
  notice-set baselines where the sequence guard suppressed them (any
  superseding read used to bump; only a uid-changing read does now): a
  watchdog-resync same-round read landing during a missing-token refresh
  lets the "No decision was sent… re-read" banner land on a card the newer
  read just refreshed — arguably more accurate (the decision genuinely was
  not sent); behavior change, pinned here. The token-less direction is
  CLOSED by the "unbound" return spelling: a refresh that LANDED without a
  binding absorbs its own ref write into the baseline, so the operator's
  click always gets the "could not be read" feedback (the interim
  silent-no-op drift is gone); pinned by UT-CONSOLE-495-004.
- Restored markers stay uid-less (not persisted, #494 R2): discriminating
  events fall to the name-only fallback for them; the adoption path in
  useChat survives for exactly that surface.
- Same-round re-reads no longer remount the card (R4 key change): the
  decision-confirmation local state survives a same-round re-read. Pinned
  by G7 as intended; the latch release path (`false` return) is unchanged.

## Ratification questions (owner)

- RQ-1 (armedAt): the #495 issue body names `rar_uid`/`armed_at` mapping;
  the #494 R1 amendment (owner-directed) DROPPED `armedAt` interface fields
  — "a wire field no console decision ever keyed on" that "re-derived as a
  finding in every review pass". This DD maps `rar_uid` only: no console
  decision keys on `armedAt` (the round identity is the UID alone; a
  delete/recreate always changes it), and mapping it would recreate the
  unconsumed-field defect the #494 amendment removed. If the owner wants it
  mapped anyway, it is a one-line addition at the R1 boundary.
  CONTRACT REASSESSMENT (owner-directed): `armed_at` IS contract-real —
  emitted unconditionally (crd_tools.go:338, `approvalArmedAt(snapshot.Status.CreatedAt)`)
  and wire-pinned by UT-AF-2953-005 — but the console corpus shows ZERO
  consumers: the only `armedAt` in packages/ui-core is the workspace-open
  intent's client-stamped patience timer (chat-surface-route-bridge.tsx:81,
  `Date.now()`-sourced — a different mechanism entirely). An on-the-wire
  but unconsumed field maps to nothing; the #494 amendment's rationale
  stands. RESOLVED: unmapped.
- RQ-2 (uid-less remount degradation): retiring the sequence removes the
  per-read remount; on pre-#2955 backends (uid-less DTO) a same-token
  re-arm no longer remounts the card, re-opening the adjudicated
  UT-CONSOLE-475-006 latch-with-no-healing class for that backend class
  only. Alternatives: accept the degradation (this DD — pre-#2955 is a
  transitional class, and the uid is the causal identity this slice
  adopts), or keep a view-only per-read remount counter (retains the
  sequence under another name — rejected here as re-litigating the
  retirement). Owner arbitrates.
  CONTRACT REASSESSMENT (owner-directed — "this is an API contract we
  own"): correct — there is NO supported uid-less deployment. The AF tool
  emits `rar_uid` unconditionally (`RARUid: string(snapshot.UID)`; the
  Kubernetes object UID is assigned at creation, immutable, never empty
  for a fetched RAR — omitempty is unreachable), wire-pinned by
  UT-AF-2953-005. The console's uid-less code paths are DEFENSIVE
  abstentions for malformed or legacy payloads, not a supported backend
  class; the DD's residual rows describe defensive degradation, not a
  deployment scenario. The 475-006 guarantee therefore holds by the
  CONTRACT (every read carries a uid; a re-arm always changes it), and
  the "accept vs counter" framing dissolves — nothing to accept. RESOLVED:
  the residual rows are defensive-only; no owner flip is available to
  make.
- RQ-3 (mixed-emission local stamps): the mixed-emission residual (see
  the Residuals section) has two conformant behaviors — the DD's
  aggressive clear (a uid change is a re-arm; a uid-less local stamp never
  proved its round) or the permissive keep (extend the adoption predicate
  to uid-less resolutions, at the cost of stale-survival on uid-less
  markers). The DD ships the clear; the owner may flip it.
  CONTRACT GROUNDING (the AF API corpus): the emission is unconditional
  and UID-backed — `RARUid: string(snapshot.UID)` on every result
  construction (crd_tools.go:450), the Kubernetes object UID assigned at
  creation and immutable for the object's lifetime (omitempty drops only
  an empty string, unreachable for a fetched RAR), and the marshaled wire
  shape is pinned by UT-AF-2953-005 (`"rar_uid":"uid-round-1"`). On every
  in-contract backend, markers are uid-carrying from the first read, so
  the clear's only reachable effect is genuine re-arms (correct); the
  mixed-emission window requires a mixed-replica rolling upgrade (one
  replica pre-field, one post, serving the same round) — an upgrade
  transient, out of the steady-state contract. The clear is the
  contract-backed choice. (The console's OAS covers its own REST API,
  not the MCP tool DTO — the authoritative output contract is the struct
  tags + UT-AF-2953-005 + DD-AF-027.)
