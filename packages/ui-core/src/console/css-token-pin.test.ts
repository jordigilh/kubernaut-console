import { describe, expect, it } from "vitest";
import { expectPaintedDeclarationsResolveThroughShellTokens } from "../test/css-token-pin";

// #354 / #175: the discriminating probes for the shared token-bypass
// engine (CodeRabbit r5009579995 asked for exactly these bypass forms to
// fail and the legitimate forms to keep passing). Every probe names its
// boundary: the bypass forms from the finding's two fields, and the
// allowed forms the family's real stylesheets use (transparent resets,
// keyword shorthands, stripped var() fallbacks, non-painted properties).

describe("css token pin engine (#175 / #354)", () => {
  it("rejects hex in every painted property family the finding listed", () => {
    // The original pin's blind spots: text-shadow and background-image
    // gradients were not in the property list.
    expect(() => expectPaintedDeclarationsResolveThroughShellTokens(".x{ text-shadow: 0 0 2px #000; }", "probe")).toThrow();
    expect(() => expectPaintedDeclarationsResolveThroughShellTokens(".x{ background-image: linear-gradient(#000, #fff); }", "probe")).toThrow();
    expect(() => expectPaintedDeclarationsResolveThroughShellTokens(".x{ stroke: #fff; }", "probe")).toThrow();
    expect(() => expectPaintedDeclarationsResolveThroughShellTokens(".x{ column-rule: 1px solid #d9e2ee; }", "probe")).toThrow();
    expect(() => expectPaintedDeclarationsResolveThroughShellTokens(".x{ border-inline-start: 3px solid #825000; }", "probe")).toThrow();
    expect(() => expectPaintedDeclarationsResolveThroughShellTokens(".x{ border-block: 1px solid #a83226; }", "probe")).toThrow();
    // The classic shorthand-bypass form still fails.
    expect(() => expectPaintedDeclarationsResolveThroughShellTokens(".x{ border: 1px solid #d9e2ee; }", "probe")).toThrow();
  });

  it("rejects the CSS color functions", () => {
    for (const fn of ["rgb(16, 127, 140)", "rgba(0,0,0,.5)", "hsl(180, 50%, 30%)", "hsla(0,0%,100%,.1)", "hwb(180 10% 20%)", "lab(50% 0 0)", "lch(50% 0 0)", "oklab(0.5 0 0)", "oklch(0.5 0 0)", "color(srgb 0 0 0)"]) {
      expect(() =>
        expectPaintedDeclarationsResolveThroughShellTokens(`.x{ color: ${fn}; }`, "probe"),
      ).toThrow();
    }
  });

  it("rejects mixed-case properties, functions and keywords", () => {
    // CSS is case-insensitive: the pin must not be bypassable by casing
    // (CodeRabbit r5009702627).
    expect(() => expectPaintedDeclarationsResolveThroughShellTokens(".x{ color: RGB(16, 127, 140); }", "probe")).toThrow();
    expect(() => expectPaintedDeclarationsResolveThroughShellTokens(".x{ COLOR: rgb(16,127,140); }", "probe")).toThrow();
    expect(() => expectPaintedDeclarationsResolveThroughShellTokens(".x{ color: TeAl; }", "probe")).toThrow();
    expect(() => expectPaintedDeclarationsResolveThroughShellTokens(".x{ TEXT-SHADOW: 0 0 2px #000; }", "probe")).toThrow();
    expect(() => expectPaintedDeclarationsResolveThroughShellTokens(".x{ Background-Image: LINEAR-GRADIENT(#000, #FFF); }", "probe")).toThrow();
    expect(() => expectPaintedDeclarationsResolveThroughShellTokens(".x{ BORDER-INLINE-START: 3px solid #825000; }", "probe")).toThrow();
    // The legitimate keyword resets still pass case-insensitively.
    expect(() => expectPaintedDeclarationsResolveThroughShellTokens(".x{ BACKGROUND: TRANSPARENT; outline-color: CURRENTCOLOR; }", "probe")).not.toThrow();
  });

  it("rejects named-color keywords", () => {
    for (const keyword of ["teal", "red", "white", "aliceblue", "rebeccapurple"]) {
      expect(() =>
        expectPaintedDeclarationsResolveThroughShellTokens(`.x{ color: ${keyword}; }`, "probe"),
      ).toThrow();
    }
    // Inside shorthand values too, not only as the whole value.
    expect(() =>
      expectPaintedDeclarationsResolveThroughShellTokens(".x{ background: teal; }", "probe"),
    ).toThrow();
    expect(() =>
      expectPaintedDeclarationsResolveThroughShellTokens(".x{ box-shadow: 0 0 2px red; }", "probe"),
    ).toThrow();
  });

  it("accepts the family's legitimate forms", () => {
    // Token-resolved declarations (var() fallback hexes are theme values).
    expect(() => expectPaintedDeclarationsResolveThroughShellTokens(".x{ color: var(--kn-link, #06636d); background: var(--kn-surface, #fff); border: 1px solid var(--kn-edge, #d9e2ee); }", "probe")).not.toThrow();
    // Keyword resets the shell itself uses.
    expect(() => expectPaintedDeclarationsResolveThroughShellTokens(".x{ background: transparent; background: none; color: inherit; outline-color: currentcolor; }", "probe")).not.toThrow();
    // Non-painted properties and non-color keywords.
    expect(() => expectPaintedDeclarationsResolveThroughShellTokens(".x{ margin: 1rem 0 0; display: grid; border: 1px solid; color-scheme: dark; font: inherit; overflow-wrap: anywhere; }", "probe")).not.toThrow();
    // box-shadow with only lengths and a stripped var color.
    expect(() => expectPaintedDeclarationsResolveThroughShellTokens(".x{ box-shadow: inset 3px 0 var(--kn-primary, #087f8c); }", "probe")).not.toThrow();
  });
});
