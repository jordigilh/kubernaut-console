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
import { cssLastDeclaring } from "../test/css-rule-pin";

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

  it("pads the #510 standing note in parity with the chat root's rule (source-order, per property)", () => {
    // The pane carries its own scoped copy of the chat root's ResyncNote
    // padding (the .kn-chat-scoped rule never matches here). Parity is
    // pinned against the chat stylesheet itself with the SHARED walker
    // (test/css-rule-pin.ts — one parser, self-tested in its own file,
    // the css-token-pin.ts precedent): a rule matches only when the
    // sought selector is one of its comma-separated selectors exactly,
    // and the winner for a property is the LAST matching rule DECLARING
    // it. The walker's receipted limitations (exact-selector only,
    // at-rule blocks unconditional) are stated in the module.
    const chatPadding = cssLastDeclaring(chatCss, ".kn-chat .kn-restored-notice", "padding");
    expect(chatPadding).toBeDefined();
    const panePadding = cssLastDeclaring(css, ".kn-inv-terminal-history > .kn-restored-notice", "padding");
    expect(panePadding).toBeDefined(); // a missing rule yields undefined, never a silent pass
    expect(panePadding).toBe(chatPadding);
  });
});
