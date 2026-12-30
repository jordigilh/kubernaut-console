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
    // against the chat stylesheet itself, extracting declarations the same
    // hardened way as investigations-page.css.test.ts (comments stripped,
    // split-on-;-exact property names, LAST declared value wins, trailing
    // semicolon optional) and comparing the CASCADE WINNER — the LAST
    // matching chat block, so a later theme/media override cannot go
    // unnoticed. The extractor is self-tested below against the false-pass
    // shapes the review rounds found.
    const blockOf = (source: string, selector: string): string => {
      const match = source.replace(/\/\*[\s\S]*?\*\//g, "").match(new RegExp(selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + "\\s*\\{([^}]*)\\}"));
      expect(match, selector).not.toBeNull();
      return match![1];
    };
    const lastBlockOf = (source: string, selector: string): string => {
      const matches = [...source.replace(/\/\*[\s\S]*?\*\//g, "").matchAll(new RegExp(selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + "\\s*\\{([^}]*)\\}", "g"))];
      expect(matches.length, selector).toBeGreaterThan(0);
      return matches.at(-1)![1];
    };
    const declarations = (block: string): Map<string, string> => {
      const map = new Map<string, string>();
      for (const declaration of block.split(";")) {
        const parsed = declaration.match(/^\s*([a-z-]+)\s*:\s*(\S.*?)\s*$/);
        if (parsed) map.set(parsed[1], parsed[2].toLowerCase());
      }
      return map;
    };
    // Self-tests (r5010064875's discipline): adjacent duplicates resolve to
    // the LAST value, and a trailing declaration without its semicolon
    // still parses.
    expect(declarations("padding: 0.5rem 1rem; padding: 9px;").get("padding")).toBe("9px");
    expect(declarations("padding: 0.5rem 1rem").get("padding")).toBe("0.5rem 1rem");
    const chatPadding = declarations(lastBlockOf(chatCss, ".kn-chat .kn-restored-notice")).get("padding");
    expect(chatPadding).toBeDefined();
    expect(declarations(blockOf(css, ".kn-inv-history-transcript .kn-restored-notice")).get("padding")).toBe(chatPadding);
    // The p override's declarations — the specificity argument is
    // structural in the selector itself.
    const override = declarations(blockOf(css, ".kn-inv-history-transcript .kn-restored-notice p"));
    expect(override.get("margin")).toBe("1em 0");
    expect(override.get("white-space")).toBe("normal");
    expect(override.get("word-break")).toBe("normal");
  });
});
