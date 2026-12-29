# #470 — Extract the live-rar approvalRef literal to a single construction site (DD / plan of record)

Closes jordigilh/kubernaut-console#470. Bounded spec; nothing else lives
here. Ratification record goes on the issue.

## Finding

The `{ ref, source: "live-rar" }` marker literal is constructed inline at
every live-rar marker-write site. Registered post-merge cleanup for the
#406 disposition (owner-ruled: disposition in-loop, cleanup post-merge);
2/4-corroborated maintainability preference from the #406 review loop's
exit ensemble. Zero runtime defect.

## Preflight receipts (current origin/main, 3196cb36)

Marker-write sites constructing the literal inline:

1. `packages/ui-core/src/hooks/useChat.ts:1918` — SSE
   `approval_request` artifact arm (marker + resolution reset).
2. `packages/ui-core/src/hooks/useChat.ts:1963` — SSE
   `approval_request_resolved` fallback arm (marker + resolution stamp).
3. `packages/ui-core/src/components/ChatContainer.tsx:785` — status-path
   convergence arm (marker + resolution reset).
4. `packages/ui-core/src/components/ChatContainer.tsx:802` — status-path
   append arm (`approval-<rar>` message).

The marker model home is `packages/ui-core/src/lib/approval-ref.ts`
(`ApprovalRefMarker`, `ApprovalRefSource`, and the session-source
projection `approvalRefMarkerFromSessionEventPayload` already live
there). Completeness baseline: #406's marker-write sweep table (11
`approvalRef?.ref` read sites — unchanged; this slice touches only the
4 write sites).

## Requirements

- R1: one factory `liveRarApprovalRef(ref: string): ApprovalRefMarker`
  in `approval-ref.ts`, returning `{ ref, source: "live-rar" }` — the
  single construction site for the literal. No other new exported
  symbols (the issue's guardrail).
- R2: the four write sites consume the factory. Behavior-identical,
  mechanical; the four call sites are line-neutral one-for-one
  replacements that each LOSE the inline literal; the slice as a whole
  is +13 production lines (factory + imports — the single construction
  site the issue asks for; conformance-review receipt, 2026-12-29).
  No other new exported symbols beyond the factory (the issue's
  guardrails).
- R3: the session-approval-ref construction
  (`approval-ref.ts:108`) is a different source literal and is not
  folded.

## Acceptance cells

In `packages/ui-core/src/lib/approval-ref.test.ts` (the module's
existing home).

- UT-CONSOLE-470-001: the factory stamps a well-formed live-rar marker
  (`isApprovalRefMarker` passes, `source` is `"live-rar"`, `ref` passes
  through unnormalized — opaque identity discipline,
  `isApprovalRefCandidate` AS-RECEIVED contract).
- UT-CONSOLE-470-002 (single-construction-site assertion, repo's
  established `readFileSync` source-scan precedent): the
  `source: "live-rar"` literal appears in production source ONLY in
  `approval-ref.ts` — the four consumer files carry no inline literal.
  Control objectives: SOC2 CC6.1 (change-management pin on the marker's
  trust-stamping surface).

## Probes- P1: the full existing marker-write coverage (useChat/ChatContainer
  suites, `chat-history-store` round-trips) stays green —
  behavior-identical receipt.
- P2: UT-CONSOLE-470-002 observed failing pre-refactor (the literals
  are inline on main) — RED receipt for the refactor cell.

## Gates

vitest, repo-root `pnpm lint` (0 errors), `pnpm exec tsc -b` (zero
new-error files vs the main baseline), coverage ≥90% changed
lines/branches, REFACTOR gate (Form A or Form B), OCR loop per the
standing exit.

## Residuals

- None.

## Option-selection receipt

REUSE-then-EXTEND: the factory lands in the module that already owns
the marker model and the sibling-source projection — no new module, no
new abstraction; the four call sites each LOSE a literal and are
line-neutral; the slice adds only the factory's ~13 lines (the single
construction site the issue mandates).
