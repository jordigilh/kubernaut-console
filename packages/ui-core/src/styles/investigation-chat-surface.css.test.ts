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
    // against the chat stylesheet itself: FULL declaration values, exact
    // equality, extracted the same hardened way as
    // investigations-page.css.test.ts (comments stripped first, exact
    // property anchoring, LAST declared value wins — a prefix match or an
    // earlier duplicate cannot pass).
    const declarationOf = (block: string, property: string): string | undefined => {
      const withoutComments = block.replace(/\/\*[\s\S]*?\*\//g, "");
      const matches = [...withoutComments.matchAll(new RegExp(`(?:^|;)\\s*${property}:\\s*([^;]+);`, "g"))];
      return matches.at(-1)?.[1]?.trim();
    };
    const chatBlock = /\.kn-chat \.kn-restored-notice \{([^}]*)\}/.exec(chatCss);
    expect(chatBlock).not.toBeNull();
    const chatPadding = declarationOf(chatBlock![1], "padding");
    expect(chatPadding).toBeDefined();
    const paneBlock = /\.kn-inv-history-transcript \.kn-restored-notice \{([^}]*)\}/.exec(css);
    expect(paneBlock).not.toBeNull();
    expect(declarationOf(paneBlock![1], "padding")).toBe(chatPadding);
    // The p override's declarations, each anchored by its terminating
    // semicolon — the specificity argument is structural in the selector.
    const override = /\.kn-inv-history-transcript \.kn-restored-notice p \{([^}]*)\}/.exec(css);
    expect(override).not.toBeNull();
    for (const [property, value] of [["margin", "1em 0"], ["white-space", "normal"], ["word-break", "normal"]] as const) {
      expect(declarationOf(override![1], property)).toBe(value);
    }
  });
});
