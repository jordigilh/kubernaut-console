/**
 * #402: the shared RFC3339 timestamp pattern — ONE definition (OCR round:
 * the shape was encoded twice, a bare regex and a captured near-copy; the
 * captured form below IS the shape — anchored, group-bearing — and the
 * exported name keeps its import surface). Originally matched the family's
 * then-existing pattern (clusters-read.ts and its siblings); #439 folded
 * every console sibling onto THIS predicate — no private validation
 * predicates remain (the instantLess comparison pattern in
 * execution-history-read.ts is #429-scoped, a comparator, not a predicate).
 *
 * SIBLING NOTE (#429, delivered): the executions/execution-history readers
 * carried their own private isValidRfc3339 copies (month/day/leap checks;
 * only the history copy additionally carried hour/minute/second checks —
 * the executions copy had none); #429 folded both onto THIS predicate —
 * the fold's one acceptance flip is hour 24 on the executions family (its
 * private copy had no clock-field checks).
 *
 * SIBLING NOTE (#439, delivered): the six RFC3339_PATTERN shape-only
 * siblings named by #429's plan resolved in-tree to FIVE (workflows-read
 * never carried the pattern — git log -S receipt); the four shape-only
 * sites (clusters, investigations, resources, policy-scope — accepted hour
 * 24, minute/second 60 and out-of-range offsets) and the #234-hardened
 * policy-context validator (whose only delta was the second==60
 * leap-second lenience) all folded onto THIS predicate. Every console
 * timestamp consumer now applies ONE predicate.
 *
 * SPEC-EDGE DISPOSITIONS (OCR round, named residuals):
 * - The space-separator and lowercase-z permissive forms are ACCEPTED
 *   (the family pattern's forms; stricter RFC3339-only enforcement would
 *   diverge from the family — a family-wide decision, not per-module).
 * - The COMMA fraction separator (RFC3339 §5.6 permits "10:00:00,123")
 *   is REJECTED: the family pattern rejects it, and accepting it here
 *   would diverge from every sibling — same family-wide decision class.
 * - LEAP SECONDS (second === 60, e.g. "1990-12-31T23:59:60Z") are
 *   REJECTED: every consumer computes epoch milliseconds via Date.parse,
 *   which cannot represent a leap second (it yields NaN — the
 *   finite-parse half would reject the value even if the calendar check
 *   admitted it); accepting an unrepresentable form would make the
 *   predicate internally inconsistent. The upstream (kubernaut#2903)
 *   emits no leap-second timestamps.
 *   UPSTREAM-PROFILE ASK (CodeRabbit #450 review, trivial): this rejection
 *   narrows the console's acceptance below the public RFC 3339 format,
 *   which still permits genuine leap seconds — a served leap second in a
 *   policy-context engine record now suppresses both engines (fail-closed
 *   integrity, by design; upstream emission of such values is not
 *   established). The pinned OAS schema and the AF projection should
 *   adopt an agreed TIMESTAMP PROFILE (the shape + finite parse + calendar
 *   + clock-field bounds this predicate enforces) so the producer
 *   guarantees and the reader accept the same class — the same
 *   contract-alignment class as the #449 nonblank receipt in
 *   audit-adapter.ts.
 *
 * OUT-OF-RANGE and IMPOSSIBLE-CALENDAR values (2026-13-45T99:99:99Z;
 * 2026-02-30 — which the native parse silently normalizes to March 2):
 * rejected by isValidRFC3339Timestamp, the FULL predicate every
 * bridge-time consumer applies. Probed at both seams.
 */
export const RFC3339_SHAPE = /^(\d{4})-(\d{2})-(\d{2})[Tt ](\d{2}):(\d{2}):(\d{2})(\.\d+)?([Zz]|[+-]\d{2}:\d{2})$/;

/**
 * #402 (OCR round, #447 review): the permissive-form NORMALIZATION — exported
 * so every consumer that computes epoch milliseconds from a value THIS
 * predicate validated parses the SAME normalized string the predicate's
 * finite-parse half used. Parsing the raw value reintroduces the exact
 * engine-dependence the predicate's header disclaims: on an engine whose
 * native Date.parse rejects the space separator or lowercase t/z, a value
 * the predicate ADMITTED would yield a NaN timeMs. ONE definition, used by
 * the predicate internally and by every consumer's Date.parse.
 */
export function normalizeRFC3339(value: string): string {
  return value.replace(" ", "T").replace(/z$/, "Z").replace(/^(\d{4}-\d{2}-\d{2})t/, "$1T");
}

/**
 * Chronological comparison for values isValidRFC3339Timestamp admitted:
 * normalized milliseconds first (the finite-parse half of the predicate
 * runs on the normalized value — parsing raw would reintroduce the
 * engine-dependence the predicate disclaims), then the digit-wise
 * fraction for sub-millisecond ties. On V8 the fraction is TRUNCATED to
 * whole milliseconds (.0001 and .0009 parse equal) — the comparator is
 * exact under truncation. An engine that ROUNDS instead would tie a
 * fraction that crosses a millisecond boundary with the next second's
 * value (.9999 vs …:01.000) and the fraction compare would then
 * mis-order them — the same engine-dependence class the predicate's
 * normalization disclaims, moot on V8. PRECONDITION: both values passed
 * the predicate (finite parse guaranteed); the chat-bridge consumers
 * enforce it via the pair predicate before any comparison.
 */
export function compareRFC3339(a: string, b: string): number {
  const ma = Date.parse(normalizeRFC3339(a));
  const mb = Date.parse(normalizeRFC3339(b));
  if (ma !== mb) return ma - mb;
  return compareTimeFractions(a, b);
}

/**
 * #402 (CodeRabbit): the FULL timestamp predicate — shape AND finite parse
 * AND calendar validity. A NORMALIZABLE impossibility (2026-02-30) passes
 * the shape and the native parse (which silently rolls it to March 2) —
 * the structural check below rejects it: the named fields must be valid
 * calendar values (month 1-12, day within the month — leap-year aware,
 * clock fields in range). Offset-independent by construction (the check
 * reads the STRING's fields, not the parsed instant's). Every bridge-time
 * consumer (the adapter's mapEvent, the stream stamp gate, the store's
 * message validator and pair predicate) uses THIS one definition.
 */
export function isValidRFC3339Timestamp(value: string): boolean {
  // The ONE shape definition supplies both the structure test and the
  // captured fields (OCR round: no second encoding of the pattern).
  const match = RFC3339_SHAPE.exec(value);
  if (!match) return false;
  // The FINITE-PARSE half (fresh-eyes round: the calendar check alone let
  // shape-valid but unparseable OFFSETS like +25:00 through — Date.parse
  // rejects them, and the pre-fix callers' isFinite checks are all
  // consolidated HERE). The permissive forms are NORMALIZED first (OCR
  // round: the shape deliberately admits the space separator and lowercase
  // t/z — relying on V8's lenient Date.parse for those makes the predicate
  // engine-dependent; normalization makes the parse deterministic).
  const normalized = normalizeRFC3339(value);
  if (!Number.isFinite(Date.parse(normalized))) return false;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = Number(match[6]);
  if (month < 1 || month > 12) return false;
  if (day < 1) return false;
  const leap = (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
  const daysInMonth = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][month - 1]!;
  if (day > daysInMonth) return false;
  // second === 60 (leap seconds) is REJECTED here AND by the finite-parse
  // half above — see the file header's disposition.
  if (hour > 23 || minute > 59 || second > 59) return false;
  // OFFSET range-check (OCR round): the shape admits any two-digit offset
  // fields; +99:99 passes the shape but no real zone carries it — the
  // structural layer rejects it for parity with the field checks (the
  // finite-parse half also rejects it; both layers agree). The offset
  // group is MANDATORY in the shape, so a successful match always carries
  // it — no undefined guard needed.
  const offset = match[8]!;
  if (!/[Zz]/.test(offset)) {
    const offsetHour = Number(offset.slice(1, 3));
    const offsetMinute = Number(offset.slice(4, 6));
    if (offsetHour > 23 || offsetMinute > 59) return false;
  }
  return true;
}

/** The sub-millisecond fraction of an RFC3339 time, compared DIGIT-WISE:
 * RFC3339 permits arbitrary fraction digits, so a fixed-width numeric
 * conversion mis-compares beyond 9 digits (.0000000001 would equal
 * .000000001). Padding both digit strings to the LONGER length and
 * comparing lexically is exact for digit-only strings of equal length.
 * PRECONDITION: both inputs are VALIDATED times
 * (isValidRFC3339Timestamp or the store's pair predicate) — the fraction
 * regex silently yields "0" (no fraction) for near-miss shapes the family
 * predicate rejects (e.g. a comma fraction); a raw/unvalidated caller gets
 * a silently wrong comparison, never a visible error. Only called for
 * times equal at whole milliseconds.
 * Shared by useChat's resync floor and the store's
 * floorAnchorIndex. SIBLING NOTE: the older execution-history
 * (instantLess) and followup-transcript (compareFraction) comparators
 * remain private copies — folding them is known family debt,
 * pre-existing out of this change's diff (the budget-clamp pattern). */
export function compareTimeFractions(a: string, b: string): number {
  const fractionDigits = (time: string): string => {
    const match = /\.(\d+)/.exec(time);
    return match ? match[1]! : "0";
  };
  const fa = fractionDigits(a);
  const fb = fractionDigits(b);
  const width = Math.max(fa.length, fb.length);
  const pa = fa.padEnd(width, "0");
  const pb = fb.padEnd(width, "0");
  if (pa < pb) return -1;
  if (pa > pb) return 1;
  return 0;
}
