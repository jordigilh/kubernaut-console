import { describe, expect, it } from "vitest";
import { compareRFC3339, compareTimeFractions, isValidRFC3339Timestamp, normalizeRFC3339, RFC3339_SHAPE } from "./rfc3339";

// UT-CONSOLE-402-RFC: the FULL predicate's DIRECT unit matrix (OCR round:
// before this, the predicate was probed only indirectly through the
// adapter and store seams — the permissive-forms contract and every
// rejected shape deserve a first-party pin). Control objectives: SI-10
// (the input-validation gate every bridge-time consumer applies), the
// D5 orderability precondition.

describe("UT-CONSOLE-402-RFC: isValidRFC3339Timestamp — the one bridge-time predicate", () => {
  it("accepts the canonical form and the FAMILY CONTRACT's permissive forms (required behavior: the family pattern deliberately admits them, so the upstream may emit them)", () => {
    for (const accepted of [
      "2026-12-21T10:00:00Z", // canonical
      "2026-12-21t10:00:00Z", // lowercase t
      "2026-12-21 10:00:00Z", // space separator
      "2026-12-21T10:00:00z", // lowercase z
      "2026-12-21T10:00:00.123456789Z", // arbitrary fraction digits
      "2026-12-21T10:00:00.1Z", // short fraction (.1 === .10)
      "2026-12-21T10:00:00+02:00", // positive offset
      "2026-12-21T10:00:00-05:30", // negative offset with minutes
      "2026-12-21T10:00:00+23:59", // offset boundary (OCR round, #447: the EXACT edge — +24:00 is rejected below)
      "2026-12-21T23:59:59Z", // clock-field boundary (the +1 forms are rejected below)
      "2026-01-31T00:00:00Z", // day boundary: 31-day month at its last day
      "2026-04-30T00:00:00Z", // day boundary: 30-day month at its last day
      "2024-02-29T00:00:00Z", // a REAL leap day
    ]) {
      expect(isValidRFC3339Timestamp(accepted)).toBe(true);
    }
  });

  it("rejects the structural near-misses a bare Date.parse would misjudge", () => {
    for (const rejected of [
      "2026-12-21", // date-only (Date.parse accepts)
      "2026", // year-only (Date.parse accepts)
      "2026-12-21T10:00:00", // no timezone (Date.parse accepts)
      "2026-13-01T00:00:00Z", // month overflow
      "2026-02-30T00:00:00Z", // normalizable impossibility (parse rolls to Mar 2)
      "2023-02-29T00:00:00Z", // non-leap Feb 29
      "2026-12-21T24:00:00Z", // hour overflow
      "2026-12-21T10:60:00Z", // minute overflow
      "2026-12-31T23:59:60Z", // leap second (Date.parse cannot represent it — header disposition)
      "2026-12-21T10:00:00+25:00", // offset-hour overflow
      "2026-12-21T10:00:00+24:00", // offset boundary (OCR round, #447: +23:59 above is the exact accepted edge)
      "2026-12-21T10:00:00+02:99", // offset-minute overflow
      "2026-04-31T00:00:00Z", // impossible day (a 30-day month at 31 — only Feb cases were probed before)
      "2026-12-21T10:00:00,123Z", // comma fraction separator (family-wide rejection)
      "not-a-timestamp",
      "",
    ]) {
      expect(isValidRFC3339Timestamp(rejected)).toBe(false);
    }
  });

  it("RFC3339_SHAPE (the exported one-definition pattern) accepts and rejects the same structural class", () => {
    // The exported shape is the predicate's own pattern (one encoding): it
    // carries the structure; the predicate adds parse + calendar.
    expect(RFC3339_SHAPE.test("2026-12-21 10:00:00Z")).toBe(true);
    expect(RFC3339_SHAPE.test("2026-12-21T10:00:00z")).toBe(true);
    expect(RFC3339_SHAPE.test("2026-12-21")).toBe(false);
    expect(RFC3339_SHAPE.test("2026-12-21T10:00:00")).toBe(false);
    expect(RFC3339_SHAPE.test("2026-12-21T10:00:00,123Z")).toBe(false);
  });

  it("normalizeRFC3339 canonicalizes the permissive forms and is a no-op on the canonical form (direct contract pin — on V8 the indirect path is vacuous: the native parse accepts the permissive forms, so a regression in the normalization would pass every isValidRFC3339Timestamp cell and surface only as a silent NaN in consumers' Date.parse on stricter engines)", () => {
    expect(normalizeRFC3339("2026-12-21 10:00:00Z")).toBe("2026-12-21T10:00:00Z"); // space separator
    expect(normalizeRFC3339("2026-12-21t10:00:00Z")).toBe("2026-12-21T10:00:00Z"); // lowercase t
    expect(normalizeRFC3339("2026-12-21T10:00:00z")).toBe("2026-12-21T10:00:00Z"); // lowercase z
    expect(normalizeRFC3339("2026-12-21 10:00:00z")).toBe("2026-12-21T10:00:00Z"); // all three together
    expect(normalizeRFC3339("2026-12-21T10:00:00Z")).toBe("2026-12-21T10:00:00Z"); // canonical: unchanged
  });

  it("compareRFC3339 orders mixed permissive forms chronologically and breaks sub-millisecond ties digit-wise (direct contract pin — the store's anchor exercises the comparator only through a 200-message fixture, so a fraction-blind regression would surface there as a silent wrong anchor, never at the comparator; control objectives: FedRAMP AU-2/AU-3)", () => {
    // Fractional seconds: chronologically LATER, raw-string EARLIER
    // ('.' < 'Z') — the string-order inversion the store's anchor fix
    // exists for.
    expect(compareRFC3339("2026-12-21T09:00:00.5Z", "2026-12-21T09:00:00Z")).toBeGreaterThan(0);
    expect(compareRFC3339("2026-12-21T09:00:00Z", "2026-12-21T09:00:00.5Z")).toBeLessThan(0);
    // Numeric offset: equal instants across spellings are full-precision
    // ties; a later plain instant orders against the offset form
    // chronologically, not by raw string ('1' > '0' at the hour digit).
    expect(compareRFC3339("2026-12-21T10:00:00+01:00", "2026-12-21T09:00:00Z")).toBe(0);
    expect(compareRFC3339("2026-12-21T10:00:00+01:00", "2026-12-21T09:30:00Z")).toBeLessThan(0);
    // Sub-millisecond: .0001 and .0009 tie at whole milliseconds on V8;
    // the digit-wise fraction compare orders them exactly — both
    // directions, so a collapsed-ms implementation fails one of them.
    expect(compareRFC3339("2026-12-21T09:00:00.0009Z", "2026-12-21T09:00:00.0001Z")).toBeGreaterThan(0);
    expect(compareRFC3339("2026-12-21T09:00:00.0001Z", "2026-12-21T09:00:00.0009Z")).toBeLessThan(0);
    // A zero fraction is a full-precision tie with the plain form.
    expect(compareRFC3339("2026-12-21T09:00:00.000Z", "2026-12-21T09:00:00Z")).toBe(0);
    // Permissive forms normalize before the parse.
    expect(compareRFC3339("2026-12-21 09:00:00z", "2026-12-21T09:00:00Z")).toBe(0);
    expect(compareRFC3339("2026-12-21t09:00:00Z", "2026-12-21T09:00:00Z")).toBe(0);
    // Arbitrary fraction widths pad, never mis-compare (.0000000001 vs
    // .000000001 — the fixed-width-conversion hazard the digit-wise
    // compare exists for).
    expect(compareRFC3339("2026-12-21T09:00:00.000000001Z", "2026-12-21T09:00:00.0000000001Z")).toBeGreaterThan(0);
  });
});

describe("compareTimeFractions (#466 — the shared sub-millisecond comparator)", () => {
  it("compares digit-wise past the 9-digit nanosecond boundary where a numeric conversion mis-compares, and defaults a missing fraction to zero", () => {
    // .0000000001 vs .000000001: equal under any numeric truncation past
    // 9 digits; digit-wise padding orders them correctly.
    expect(compareTimeFractions("2026-12-21T10:00:00.0000000001Z", "2026-12-21T10:00:00.000000001Z")).toBe(-1);
    expect(compareTimeFractions("2026-12-21T10:00:00.000000001Z", "2026-12-21T10:00:00.0000000001Z")).toBe(1);
    // Equal fractions (differing precision) compare zero.
    expect(compareTimeFractions("2026-12-21T10:00:00.5Z", "2026-12-21T10:00:00.500Z")).toBe(0);
    expect(compareTimeFractions("2026-12-21T10:00:00.500Z", "2026-12-21T10:00:00.5Z")).toBe(0);
    // A missing fraction is zero: any present fraction is later.
    expect(compareTimeFractions("2026-12-21T10:00:00.1Z", "2026-12-21T10:00:00Z")).toBe(1);
    expect(compareTimeFractions("2026-12-21T10:00:00Z", "2026-12-21T10:00:00.1Z")).toBe(-1);
    expect(compareTimeFractions("2026-12-21T10:00:00Z", "2026-12-21T10:00:00Z")).toBe(0);
    // The degradation contract (the docstring's precondition, pinned so a
    // future regex "fix" cannot silently change it): shapes the family
    // predicate rejects — a comma fraction — read as NO fraction (0), never
    // throw, never match the digits after a rejected separator.
    expect(compareTimeFractions("2026-12-21T10:00:00,5Z", "2026-12-21T10:00:00.1Z")).toBe(-1);
    expect(compareTimeFractions("2026-12-21T10:00:00,5Z", "2026-12-21T10:00:00Z")).toBe(0);
  });
});

