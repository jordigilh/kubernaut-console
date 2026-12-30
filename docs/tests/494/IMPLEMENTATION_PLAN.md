# #494 — Wire-Identity Approval Rounds in useChat (DD / plan of record)

Closes jordigilh/kubernaut-console#494. Bounded spec; nothing else lives here.
Ratification record goes on the issue.

## Defect

`useChat.ts`'s server-pushed `approval_request` / `approval_request_resolved`
handling keys on RAR NAME alone (the marker dedup at the request site, the
`findLastIndex((m) => m.approvalRef?.ref === parsed.name)` stamp at the
resolution site). kubernaut#2955 (DD-AF-027) put the approval-round identity
on the wire — `rarUid` (RAR instance UID) + `armedAt` (arming timestamp) on
both SSE payloads — so the #483 premise "the wire carries no instance
identity" is false and the adjudicated kubernaut#2953 residual is resolvable.
A same-name re-arm is a delete/recreate with a NEW `rarUid`; today a late
round-1 `approval_request_resolved` still stamps round 2's fresh marker.

## Requirements

- R1 (wire shapes): `ApprovalRequest` and `ApprovalResolution` gain optional
  `rarUid?: string` — camelCase ONLY, exactly as kubernaut#2955's payload
  table pins the SSE spelling (the snake_case `rar_uid` spelling belongs to
  the DTO, a different surface); ONE key per value, no dual-read. A
  misspelled or absent field is simply absent — the event degrades to the
  name-only #483 fallback, never a wrong-state. Shape guards unchanged —
  optional fields stay unchecked, matching the existing deliberate policy
  (the marker write consumes only `name`). `rarUid` alone is the
  discriminator — never a composite pair. The field lands inside the
  stamped `approvalResolution` object (the stamp writes the whole parsed
  payload; restore-rejected, rendered nowhere). AMENDED (owner-directed,
  removing the R1 residual): the `armedAt` interface fields are DROPPED —
  they documented a wire field no console decision ever keyed on and
  re-derived as a finding in every review pass; the wire contract itself
  lives in kubernaut#2955, not the console interfaces.
- R2 (marker identity): `ChatMessage` gains optional `rarUid?: string`,
  stamped at useChat's two marker-mint sites only (the SSE
  `approval_request` marker write and the resolution-before-marker fallback
  stamp). EVERY useChat marker write sets `rarUid` EXPLICITLY — to the
  event's `rarUid`, or to `undefined` when the event is uid-less: the writes
  spread the target message, so a silent spread preserves the prior RAR's
  stale uid under a new marker and misfires R4.3's abstention against a
  FRESH round. NOT persisted: `chat-history-store`'s save/restore allowlists
  are untouched — identity rides every wire event, not client state, so a
  restored marker is uid-less and falls to the name-only fallback (R4.2).
- R3 (uid-aware request dedup): the turn-scoped dedup suppresses only a
  marker matching name AND uid (either side uid-less → name-only, #483
  behavior). A same-name different-uid `approval_request` in the current
  turn takes the existing overwrite branch: fresh marker + uid, resolution
  cleared, `rarUid` re-stamped per R2.
- R4 (uid-aware resolution stamping), when the resolution carries `rarUid`,
  in precedence order — the CANDIDATE is the single newest name-matching
  marker (its uid then selects the branch; an older exact-uid match never
  wins over a newer name-match):
  1. newest marker, same name AND same uid → stamp;
  2. else newest marker, same name, NO uid (status-minted or restored
     marker — pre-identity surface) → stamp (name-only fallback, #483
     behavior);
  3. else a same-name marker exists carrying a DIFFERENT uid → ABSTAIN
     (return prev): a stale prior round's resolution never stamps the fresh
     round — the fix. This includes the PRIOR-TURN marker case: a fresh
     round's resolution arriving when only a prior turn's different-uid
     marker exists is DROPPED (abstention, never mis-stamp); the fresh
     marker mints when its own artifact arrives (R3 cross-turn).
  4. else (no name-matching marker) → the existing fallback stamp of
     marker + resolution onto `target.agentMsgId`, now carrying `rarUid`.
  A resolution WITHOUT `rarUid` keeps the current name-only path
  byte-identical — the #483 fallback acceptance criterion.
- R5 (no second consumer): ChatContainer's uid guards are round-fact-keyed:
  the status read clears a marker uid only when it is UNCHANGED since the
  last read landing AND a re-arm epoch advanced (the RR rendered outside
  AwaitingApproval with a defined phase; the snapshot map resets per-RR so
  an investigation switch away-and-back cannot fake a boundary); a binding
  denial invalidates the marker's DISPATCHED uid in both denial branches
  (same-investigation and drift), regardless of refresh outcome, with a
  proven-uid guard preserving a re-mint landing during the deny→refresh
  flight. The identity owner at every uid site is the newest name-matched
  marker (exact-string per R4). The local per-RAR round sequence stays
  (retiring it needs the DTO `rar_uid` read, out of scope per the issue);
  `approval-request-dto.ts` maps nothing new.

## Acceptance cells

All in `packages/ui-core/src/hooks/useChat.test.ts` (prefix
UT-CONSOLE-CHAT-) except C6, in
`packages/ui-core/src/components/ChatContainer.status-stream.test.tsx`
(prefix UT-CONSOLE-494-); SSE-event harness per the existing approval cells.

- C1 (RED): current-turn round-2 `approval_request` (uid2) mints the marker;
  a late round-1 `approval_request_resolved` (uid1, same name) leaves it
  UNSTAMPED; a subsequent round-2 resolution (uid2) stamps it. Control
  objectives: AC-12, SOC2 CC6.1.
- C2 (uid-match control): a resolution (uid1) onto a uid1 marker stamps —
  the guard is not over-broad.
- C3 (name fallback): a uid-carrying resolution stamps a uid-less marker
  (the status-minted/restored class).
- C4 (dedup): same name different uid, same turn → marker overwritten with
  uid2 and resolution cleared; same name SAME uid → idempotent skip.
- C5 (resolution-before-marker): a uid-carrying resolution with no marker
  stamps marker+resolution carrying uid onto the turn message; a later
  same-uid `approval_request` skips (idempotent); a different-uid one
  overwrites.
- C6 (R5 guard, ChatContainer.status-stream.test.tsx, UT-CONSOLE-494-001):
  a message carrying RAR A's marker + uidA; a different-RAR (B) status-path
  read lands → B's marker carries NO `rarUid` (the :771 rewrite's explicit
  clear) → B's uid-carrying resolution stamps via R4.2, never abstains.
  Control objectives: AC-12, SOC2 CC6.1.
- Fallback criterion: the existing useChat approval cells
  (UT-CONSOLE-CHAT-035/063 class) and the UT-CONSOLE-475 cells stay green —
  no-rarUid events behave exactly as today.

## Probes

- P1 (RED receipt): C1 observed failing pre-fix (round-2 marker stamped by
  the round-1 resolution) — quoted in the GREEN commit message.
- P2: fallback green run (existing cells, no regressions).
- P3: UT-CONSOLE-475 suite green plus C6 green (ChatContainer's only change
  is the :771 `rarUid: undefined` guard).

## Gates

vitest (`cd packages/ui-core && pnpm exec vitest run`), repo-root `pnpm lint`
(0 errors), `pnpm exec tsc -b` (zero new-error files vs baseline),
`saga-detector.py --diff <merge-base>..HEAD`, coverage ≥90% changed
lines/branches, REFACTOR gate (Form A or B), OCR loop: two consecutive
recorded rounds with findings_new == 0.

## Residuals

- Stale-request clobber (R3 window): a replayed/reordered late round-1
  `approval_request` (uid1) arriving after round-2's same-turn marker
  overwrites it to uid1; round-2's resolution then abstains via R4.3 and the
  transcript never shows round 2. DECLINED guard: `armedAt` ordering cannot
  reliably reject it (absent in the DD-AF-027 crash window; R1 forbids
  keying on it). Transcript-only harm — the side card self-heals via
  fresh-read precedence; narrower than the resolution window this slice
  fixes (the request needs transport reordering; the resolution needs only
  dispatch latency).
- Status-path-minted markers (ChatContainer's DTO read) carry no uid — a
  stale same-name resolution still stamps them via R4.2. Closes only with
  the out-of-scope second-consumer change (issue scope, bullet 2).
- R4.3 abstains: a stale round's confirmed resolution never reaches the
  transcript (same class as #475's accepted skip-stamp residual;
  server-side is authoritative, the card is the live surface).
- Reload: restored markers are uid-less; post-reload discriminating events
  fall to the name-only fallback for them (the wire identity protects
  markers minted after the reload).
- `armedAt` is unconsumed by console decisions (ordering-only, DD-AF-027);
  the interface fields were DROPPED by the owner-directed amendment above —
  this row records the residual as CLOSED, superseded by the removal.
