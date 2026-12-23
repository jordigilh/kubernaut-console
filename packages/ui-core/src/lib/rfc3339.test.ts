import { describe, expect, it } from "vitest";
import { isValidRFC3339Timestamp, RFC3339_SHAPE } from "./rfc3339";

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
      "2026-12-21T10:00:00+02:99", // offset-minute overflow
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
});
