/**
 * #510: the css-rule-pin.ts walker's own self-tests — the false-pass
 * shapes the review rounds found, pinned HERE so every consuming contract
 * test inherits a parser that provably has these semantics.
 */
import { describe, expect, it } from "vitest";
import { cssDeclarationsOf, cssLastDeclaring, cssRulesOf } from "./css-rule-pin";

describe("css-rule-pin (the shared CSS contract-test walker)", () => {
  const fixture = [
    "/* .kn-chat .kn-restored-notice { padding: 1px; } (commented) */",
    ".kn-chat .kn-restored-notice { padding: 1px; }",
    ".kn-dock .kn-chat .kn-restored-notice { padding: 2px; }",
    ".kn-chat\n  .kn-restored-notice, .other { padding: 3px }",
    "@media (prefers-color-scheme: dark) { .kn-chat .kn-restored-notice { padding: 4px } }",
    ".kn-chat .kn-restored-notice { margin-top: 0 }",
  ].join("\n");

  it("matches exact comma-separated selectors only — grouped and multiline participate, a compound tail does not", () => {
    // The exact matches: 1px, 3px (grouped, multiline), 4px (at-rule-nested),
    // margin-only — NOT the .kn-dock compound-tail rule.
    expect(cssRulesOf(fixture, ".kn-chat .kn-restored-notice").length).toBe(4);
  });

  it("resolves per property: the LAST rule DECLARING it wins; a later rule without it does not participate", () => {
    // The padding assertion discriminates the resolver: a last-MATCHING-rule
    // resolver sees the margin-only rule last and yields undefined for
    // padding. The margin-top assertion pins that the margin-only rule
    // participates at all.
    expect(cssLastDeclaring(fixture, ".kn-chat .kn-restored-notice", "padding")).toBe("4px");
    expect(cssLastDeclaring(fixture, ".kn-chat .kn-restored-notice", "margin-top")).toBe("0");
  });

  it("extracts declarations robustly: adjacent duplicates last-win, no trailing semicolon, wrapped values", () => {
    expect(cssDeclarationsOf("padding: 0.5rem 1rem; padding: 9px").get("padding")).toBe("9px");
    expect(cssDeclarationsOf("padding: 0.5rem 1rem").get("padding")).toBe("0.5rem 1rem");
    expect(cssDeclarationsOf("padding: 0.5rem\n  1rem").get("padding")).toBe("0.5rem 1rem");
  });
});
