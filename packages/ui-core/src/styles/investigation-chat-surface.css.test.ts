/**
 * #358 Rev 1 — chat-surface stylesheet contract (ADR-014 Rev 1 rules 12, 14).
 *
 * A jsdom DOM test cannot resolve CSS custom properties or media queries, so
 * the theme/motion contract is pinned at the source level (same discipline as
 * approval-console.css.test.ts). Control objectives: WCAG 1.4.3/1.4.11
 * (contrast in BOTH themes — a dark console must never show a light strip),
 * WCAG 2.3.3 (motion honored), OWASP ASVS V14 (no untrusted styling).
 */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

const css = readFileSync(resolve(process.cwd(), "src/styles/investigation-chat-surface.css"), "utf8");
const chatCss = readFileSync(resolve(process.cwd(), "src/styles/kubernaut-chat.css"), "utf8");

describe("investigation-chat-surface.css (rules 12/14)", () => {
  const TOKENS = ["--kn-cs-surface-2", "--kn-cs-warn-bg", "--kn-cs-warn-edge", "--kn-cs-warn-text", "--kn-cs-ok-bg", "--kn-cs-ok-text", "--kn-cs-bad-bg", "--kn-cs-bad-text", "--kn-cs-info-bg", "--kn-cs-info-text"];

  it("defines the surface tokens with a DARK override for EVERY semantic color (no light strip in dark mode, no drift)", () => {
    const light = /\.kn-chat-popover,\n\.kn-surface-notice \{([\s\S]*?)\n\}/.exec(css);
    expect(light).not.toBeNull();
    for (const token of TOKENS) {
      expect(light![1], `missing light definition for ${token}`).toContain(`${token}:`);
    }
    const dark = /\.kn-foundation\[data-theme="dark"\] \.kn-chat-popover[\s\S]*?\{([\s\S]*?)\n\}/.exec(css);
    expect(dark).not.toBeNull();
    for (const token of TOKENS) {
      expect(dark![1], `dark override missing ${token}`).toContain(`${token}:`);
    }
    // The dark surface derives from the foundation canvas, never a
    // coincidence-of-palette literal.
    expect(dark![1]).toContain("var(--kn-canvas");
  });

  it("pins the invisible-until-positioned contract (no corner flash before placement)", () => {
    expect(css).toMatch(/\.kn-chat-popover \{[\s\S]*?visibility: hidden/);
    expect(css).toMatch(/\.kn-chat-popover\[data-positioned="true"\] \{[\s\S]*?visibility: visible/);
  });

  it("uses the console foundation tokens instead of retired --kn-gray/--kn-blue scales", () => {
    expect(css).not.toMatch(/--kn-gray-\d/);
    expect(css).not.toMatch(/--kn-blue-\d/);
    expect(css).not.toMatch(/--kn-amber-\d/);
    for (const token of ["--kn-surface", "--kn-text", "--kn-muted", "--kn-edge", "--kn-primary", "--kn-tint"]) {
      expect(css).toContain(`var(${token}`);
    }
  });

  it("stacks page chrome < popover < in-pane modals and honors reduced motion", () => {
    expect(css).toMatch(/\.kn-chat-popover \{[\s\S]*?z-index: 70/);
    expect(css).toMatch(/\.kn-surface-notice \{[\s\S]*?z-index: 80/);
    expect(css).toContain("@media (prefers-reduced-motion: reduce)");
    expect(css).toMatch(/prefers-reduced-motion: reduce\)[\s\S]*?transition: none/);
  });

  it("pads the #510 incomplete-history note in parity with the chat root's rule, and restores its body's UA defaults", () => {
    // The pane carries its own scoped copy of the chat root's ResyncNote
    // padding (the .kn-chat-scoped rule never matches here); the p override
    // undoes the transcript's margin-0/pre-wrap capture so the note body
    // gets the same UA defaults the chat surface gets. Parity is pinned
    // against the chat stylesheet itself: rules are walked structurally
    // (every {...} block with its selector text, nested at-rule blocks
    // included) and a rule MATCHES only when the sought selector is one of
    // its comma-separated selectors EXACTLY — grouped and multiline
    // selectors participate the way a browser's cascade would, and a
    // longer compound selector ending in the same text does not. The LAST
    // matching rule in source order is the equal-specificity cascade
    // winner, so a later override in either sheet cannot go unnoticed.
    // Declarations keep the sibling's hardened extraction
    // (investigations-page.css.test.ts): split-on-;, exact property names,
    // LAST declared value wins, trailing semicolon optional.
    const rulesOf = (source: string, selector: string): Array<Map<string, string>> => {
      const stripped = source.replace(/\/\*[\s\S]*?\*\//g, "");
      const declarations = (block: string): Map<string, string> => {
        const map = new Map<string, string>();
        for (const declaration of block.split(";")) {
          const parsed = declaration.match(/^\s*([a-z-]+)\s*:\s*(\S.*?)\s*$/);
          if (parsed) map.set(parsed[1], parsed[2].toLowerCase());
        }
        return map;
      };
      const rules: Array<Map<string, string>> = [];
      for (const [, selectorText, body] of stripped.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
        if (selectorText.split(",").map((part) => part.trim()).includes(selector)) rules.push(declarations(body));
      }
      return rules;
    };
    const lastRuleOf = (source: string, selector: string): Map<string, string> => {
      const rules = rulesOf(source, selector);
      expect(rules.length, selector).toBeGreaterThan(0);
      return rules.at(-1)!;
    };
    // Self-tests — the walker's semantics, not just the extractor's:
    // comment-hidden blocks are invisible; a GROUPED selector containing
    // the sought one participates (browser semantics); a longer compound
    // selector ENDING in the same text does not; a later block WINS.
    const fixture = [
      "/* .kn-chat .kn-restored-notice { padding: 1px; } (commented) */",
      ".kn-chat .kn-restored-notice { padding: 1px; }",
      ".kn-dock .kn-chat .kn-restored-notice { padding: 2px; }",
      ".kn-chat .kn-restored-notice, .other { padding: 3px }",
    ].join("\n");
    expect(lastRuleOf(fixture, ".kn-chat .kn-restored-notice").get("padding")).toBe("3px");
    expect(rulesOf(fixture, ".kn-chat .kn-restored-notice").length).toBe(2); // rules 2 and 4 — the compound-tail rule is not one of them
    // Extractor self-tests: adjacent duplicates resolve to the LAST value;
    // a trailing declaration without its semicolon still parses.
    expect(lastRuleOf("a { padding: 0.5rem 1rem; padding: 9px; }", "a").get("padding")).toBe("9px");
    const chatPadding = lastRuleOf(chatCss, ".kn-chat .kn-restored-notice").get("padding");
    expect(chatPadding).toBeDefined();
    expect(lastRuleOf(css, ".kn-inv-history-transcript .kn-restored-notice").get("padding")).toBe(chatPadding);
    // The p override's declarations — the specificity argument is
    // structural in the selector itself.
    const override = lastRuleOf(css, ".kn-inv-history-transcript .kn-restored-notice p");
    expect(override.get("margin")).toBe("1em 0");
    expect(override.get("white-space")).toBe("normal");
    expect(override.get("word-break")).toBe("normal");
  });
});
