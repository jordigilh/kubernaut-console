# #488 — Chronological Floor Anchor (DD / plan of record)

Closes jordigilh/kubernaut-console#488. Bounded spec; nothing else lives
here. Ratification record goes on the issue.

## Defect

`floorAnchorIndex` (packages/ui-core/src/lib/chat-history-store.ts)
compares `serverTime` with raw string `>=`. The only gate at save AND
restore — `isValidRFC3339Timestamp` — deliberately accepts permissive
RFC3339 forms (optional fractional seconds, numeric offsets, lowercase
t/z, space separators), and the stream stamp in `useChat` persists the
wire value verbatim (no normalization). Raw string comparison is not
chronological across these forms:

- `…T09:00:00.5Z` sorts BEFORE `…T09:00:00Z` (`.` < `Z`) though later
  in time;
- `…T10:00:00+01:00` (= 09:00Z) sorts AFTER `…T09:30:00Z`.

A mixed-format snapshot can therefore select a chronologically-earlier
entry as the floor anchor: the true max-serverTime keyed pair loses its
eviction exemption and is evicted in the keyed-first sweeps
(`trimToCountCap`, `evictOneByReplayability`), orphaning keyed events
older than the surviving floor (partial history loss the degrade ladder
does not cover).

## Requirements

- R1: `floorAnchorIndex` compares PARSED instants: whole milliseconds
  via `Date.parse(normalizeRFC3339(t))` plus a digit-wise fraction
  compare for sub-millisecond ties — the exact discipline the resync
  floor derivation in `useChat` already enforces (normalized parse +
  fraction awareness; a collapsed-ms compare would re-open the
  skipped-events hazard that derivation's receipt names). Ties at full
  precision resolve to the LAST in array order (the doc comment's
  existing contract; the parsed compare makes the code match it).
- R2: ONE definition for the chat-bridge family: `compareTimeFractions`
  moves from its private home in `useChat` to `lib/rfc3339.ts`
  (exported), and a `compareRFC3339(a, b)` helper (normalized ms, then
  fraction) is added there. `floorAnchorIndex` consumes
  `compareRFC3339`; `useChat`'s two call sites (the stitch ordering
  comparator, the resync floor loop) consume the shared
  `compareTimeFractions` — they keep their own numeric-ms pre-compare
  and non-finite skips, so they cannot wholesale swap to
  `compareRFC3339` without re-parsing per comparison. Both helpers
  document their precondition: callers feed values
  `isValidRFC3339Timestamp` admitted (finite parse guaranteed). The
  one-definition claim is scoped to the chat-bridge family: the
  execution-history reader's `instantLess` and the followup-transcript
  comparator are private two-stage comparators over a DIFFERENT
  precondition domain (they must tolerate unparseable values) — named
  here as deliberately not folded.
- R3: The permissive validation gate is UNCHANGED; save/load persistence
  stays verbatim — no canonicalization at rest (save/load symmetry and
  exact-key stitching are untouched).
- R4: Stale prose: `floorAnchorIndex`'s doc comment ("string compare —
  RFC3339 UTC from the same wire family") is corrected to the parsed
  contract.

## Sibling sweep (the issue's sweep mandate)

- `useChat`'s resync floor derivation and the stitch ordering
  comparator: already parsed + fraction-aware; they now consume the
  shared helper (behavior-identical fold).
- The resync test helpers in `ChatOwner.resync.test.tsx` reduce a
  max-serverTime with raw string compare; their fixtures are
  single-format monotonic (parsed order ≡ string order), so the
  assertions are unaffected. Noted, not changed.
- The stream stamp (`useChat`) keeps the wire value verbatim by design
  (R3).
- The audit family's raw-string event-time sorts
  (`console/audit-phases.ts`, `console/governance-fixtures.ts`,
  `console/fixture-governance.tsx` — `localeCompare` on `time`) are the
  same defect class but a different field and consumer family; out of
  scope for this slice, named here so the sweep is closed.

## Acceptance cells

All in `packages/ui-core/src/lib/chat-history-store.test.ts`, harness
per UT-CONSOLE-425-011 (bulk keyless + keyed pairs around the count
cap).

- UT-CONSOLE-488-001 (RED, save-side, fractional seconds): excess keyed
  pressure where the chronological max carries `…T09:00:00.5Z` and a
  plain `…T09:00:00Z` sibling sorts greater as a raw string — the `.5`
  pair SURVIVES the save-side count-cap trim; pre-fix it is evicted.
  Control objectives: FedRAMP AU-2/AU-3 (record reconstructability).
- UT-CONSOLE-488-002 (restore-side, numeric offset): the same eviction
  pressure through the load-side shared trim with
  `…T10:00:00+01:00` vs `…T09:30:00Z` — the chronologically-later
  `09:30Z` pair survives as the anchor; the offset entry's raw-string
  advantage no longer decides.
- UT-CONSOLE-488-003 (sub-millisecond probe): `.0001Z` vs `.0009Z` in
  the same millisecond — the fraction-aware compare retains the `.0009`
  pair as the anchor. The fixture places the `.0009` pair BEFORE the
  `.0001` pair in array order: a collapsed-ms compare resolves the tie
  to the array-LAST entry, so only this ordering makes the
  counterfactual (`.0009` evicted under a collapsed-ms compare) real —
  the reverse ordering would pass under both implementations and prove
  nothing.

## Probes

- P1 (RED receipt): UT-CONSOLE-488-001 observed failing pre-fix —
  quoted in the GREEN commit message.
- P2: UT-CONSOLE-425-011 stays green (single-format anchor semantics
  unchanged).
- P3: the full chat-history-store suite stays green (save/load
  symmetry, stamping cross-checks untouched).

## Gates

vitest (`cd packages/ui-core && pnpm exec vitest run`), repo-root
`pnpm lint` (0 errors), `pnpm exec tsc -b` (zero new-error files vs the
main baseline), `saga-detector.py --diff origin/main..HEAD` with the
exit code captured (never a grep count), coverage ≥90% changed
lines/branches, REFACTOR gate per the standing machine-verified form
(Form A or Form B). OCR loop per the standing exit (two consecutive
recorded rounds with findings_new == 0). No e2e changes → the
console-foundation lane is not triggered.

## Residuals

- The resync test helpers' raw compares stay single-format-dependent; a
  future mixed-format fixture there must adopt the shared comparator.
- Option-selection receipt (ADD path, owner-gated): the slice adds one
  exported comparator to `lib/rfc3339.ts` and rewrites the anchor's
  comparison. DECLINE cannot serve (the issue mandates the
  chronological anchor; partial history loss is the accepted-risk
  alternative the owner already declined by opening the issue). REUSE
  carries the fraction discipline (the moved `compareTimeFractions`);
  EXTEND carries the shared export; the ADD is the comparator seam
  itself, demanded by the one-definition rule.
