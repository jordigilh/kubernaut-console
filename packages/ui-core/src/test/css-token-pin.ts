import { expect } from "vitest";

// #354 / #175: the token-bypass pin's shared engine, strengthened per the
// CodeRabbit finding on PR #413 (r5009579995): the per-sheet pins used to
// fail only on a `#` after a short list of properties, so rgb()/hsl(),
// named-color keywords, and painted properties outside the list
// (text-shadow, stroke, column-rule, the border-inline/block families,
// background-image gradients) bypassed the paired-theme --kn-* discipline.
// One engine, every pin file: after var() fallbacks are stripped (their
// hex is the theme value, not a literal), a painted declaration may not
// carry ANY literal color — hex, CSS color function, or named-color
// keyword. transparent/currentcolor are allowed (theme-neutral resets the
// shell itself uses); `none`/`inherit`/keyword lengths are not colors.
//
// Control objectives: WCAG 1.4.3 / FedRAMP AC-6 + AC-12 presentation
// adjuncts / SOC2 CC6.1 / OWASP ASVS V14.1 (paired-token discipline — the
// #175 dark-canvas rationale: a literal light-palette color is unreadable
// on the paired dark canvas).

/** Properties that paint color. Grouped families cover their longhands. */
const PAINTED_PROPERTIES = [
  "background(?:-color)?",
  "background-image",
  "color",
  "border(?:-(?:top|right|bottom|left|inline(?:-(?:start|end))?|block(?:-(?:start|end))?|color))?",
  "box-shadow",
  "text-shadow",
  "outline(?:-color)?",
  "fill",
  "stroke",
  "caret-color",
  "accent-color",
  "text-decoration-color",
  "column-rule(?:-color)?",
].join("|");

/** CSS color functions (legacy + modern). */
const COLOR_FUNCTIONS = "(?:rgb|rgba|hsl|hsla|hwb|lab|lch|oklab|oklch|color)\\(";

/**
 * CSS named-color keywords. transparent and currentcolor are DELIBERATELY
 * absent: transparent is the shell's own neutral reset and currentcolor
 * adapts to the theme — neither is a palette bypass.
 */
const NAMED_COLORS = [
  "aliceblue", "antiquewhite", "aqua", "aquamarine", "azure", "beige", "bisque", "black",
  "blanchedalmond", "blue", "blueviolet", "brown", "burlywood", "cadetblue", "chartreuse",
  "chocolate", "coral", "cornflowerblue", "cornsilk", "crimson", "cyan", "darkblue",
  "darkcyan", "darkgoldenrod", "darkgray", "darkgreen", "darkgrey", "darkkhaki",
  "darkmagenta", "darkolivegreen", "darkorange", "darkorchid", "darkred", "darksalmon",
  "darkseagreen", "darkslateblue", "darkslategray", "darkslategrey", "darkturquoise",
  "darkviolet", "deeppink", "deepskyblue", "dimgray", "dimgrey", "dodgerblue", "firebrick",
  "floralwhite", "forestgreen", "fuchsia", "gainsboro", "ghostwhite", "gold", "goldenrod",
  "gray", "grey", "green", "greenyellow", "honeydew", "hotpink", "indianred", "indigo",
  "ivory", "khaki", "lavender", "lavenderblush", "lawngreen", "lemonchiffon", "lightblue",
  "lightcoral", "lightcyan", "lightgoldenrodyellow", "lightgray", "lightgreen", "lightgrey",
  "lightpink", "lightsalmon", "lightseagreen", "lightskyblue", "lightslategray",
  "lightslategrey", "lightsteelblue", "lightyellow", "lime", "limegreen", "linen",
  "magenta", "maroon", "mediumaquamarine", "mediumblue", "mediumorchid", "mediumpurple",
  "mediumseagreen", "mediumslateblue", "mediumspringgreen", "mediumturquoise",
  "mediumvioletred", "midnightblue", "mintcream", "mistyrose", "moccasin", "navajowhite",
  "navy", "oldlace", "olive", "olivedrab", "orange", "orangered", "orchid", "palegoldenrod",
  "palegreen", "paleturquoise", "palevioletred", "papayawhip", "peachpuff", "peru", "pink",
  "plum", "powderblue", "purple", "rebeccapurple", "red", "rosybrown", "royalblue",
  "saddlebrown", "salmon", "sandybrown", "seagreen", "seashell", "sienna", "silver",
  "skyblue", "slateblue", "slategray", "slategrey", "snow", "springgreen", "steelblue",
  "tan", "teal", "thistle", "tomato", "turquoise", "violet", "wheat", "white", "whitesmoke",
  "yellow", "yellowgreen",
].join("|");

const LITERAL_COLOR_IN_PAINTED_DECLARATION = new RegExp(
  `(?:${PAINTED_PROPERTIES})\\s*:\\s*[^;}{]*(?:#|${COLOR_FUNCTIONS}|\\b(?:${NAMED_COLORS})\\b)`,
  // Case-insensitive: CSS properties, functions and keywords are all
  // case-insensitive, so `COLOR: RGB(...)`/`color: TeAl` must fail exactly
  // like their lowercase forms (CodeRabbit r5009702627).
  "i",
);

/**
 * Asserts that every painted declaration in `rules` (comment-stripped,
 * var()-fallback-stripped) resolves through the paired --kn-* tokens.
 * `label` names the sheet in the assertion message so a violation report
 * points at the offending stylesheet.
 */
export function expectPaintedDeclarationsResolveThroughShellTokens(rules: string, label: string): void {
  const withoutTokenValues = rules.replace(/var\([^)]*\)/g, "");
  expect(
    withoutTokenValues.match(LITERAL_COLOR_IN_PAINTED_DECLARATION),
    `${label}: a painted declaration bypasses the --kn-* tokens with a literal color`,
  ).toBeNull();
}
