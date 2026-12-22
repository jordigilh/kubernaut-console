import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { expectPaintedDeclarationsResolveThroughShellTokens } from "../test/css-token-pin";

// #353: the Overview landing screen's scoped stylesheet. The unit tier
// pins the presentation contract the browser tier cannot cheaply prove
// per-rule: every color resolves through the shell's paired light/dark
// --kn-* tokens (so the dark canvas keeps WCAG 1.4.3 contrast — the #175
// rationale, FedRAMP AC-6/AC-12 presentation adjuncts, SOC 2 CC6.1,
// OWASP ASVS V14.1), the interactive elements (links and the retry
// button) carry the mock's 44px touch targets, the read tiles render as
// cards on the theme surface, and the honesty notes (loaded-page /
// not-live) are demarcated as muted annotations rather than recorded
// content. Every pin scans the comment-stripped rules text so a prose
// mention of a selector can never satisfy it (the same fail-safe rule
// the build tier's checker applies). Regexes are bounded to their
// blocks so a sibling rule cannot satisfy a pin. The build-artifact hook
// contract (scripts/check-console-screen-styles.py,
// docs/design/console/screen-style-hooks.json) proves the stylesheet
// ships in the standalone bundle; that tier is not duplicated here.

const overview = readFileSync(resolve(process.cwd(), "src/console/overview-page.css"), "utf8");
// Comments are stripped before every scan so a prose mention of a hook
// or selector name can never satisfy a pin (the same fail-safe rule the
// build tier's checker applies).
const overviewRules = overview.replace(/\/\*[\s\S]*?\*\//g, "");

describe("overview screen paired-theme contrast tokens (#353)", () => {
  it("themes links and the retry button through shell tokens instead of UA/PatternFly defaults", () => {
    expect(overviewRules).toMatch(
      /\.kn-overview a\s*\{[^}]*color: var\(--kn-link, #06636d\);/,
    );
    // #175: the screen's one native control (ReadStatePanel's retry
    // button) must not fall back to the UA light palette on the dark
    // canvas.
    expect(overviewRules).toMatch(
      /\.kn-overview \.kn-foundation-read button\s*\{[^}]*color: var\(--kn-text, #172b3a\);[^}]*background: var\(--kn-surface, #fff\);[^}]*border: 1px solid var\(--kn-edge, #d9e2ee\);/,
    );
  });

  it("colors notes through the muted token and demarcates them with the primary accent bar", () => {
    // The loaded-page and not-live notes must read as annotations on both
    // canvases: a hardcoded light-palette ink would vanish on the dark
    // theme (WCAG 1.4.3), and without the accent bar the caveat reads as
    // recorded content.
    expect(overviewRules).toMatch(
      /\.kn-overview-loaded-note,\s*\n\.kn-overview-not-live-note\s*\{[^}]*color: var\(--kn-muted, #526575\);[^}]*border-left: 3px solid var\(--kn-primary, #087f8c\);[^}]*padding-left: 12px;/,
    );
  });

  it("resolves every card, row and hover surface through the paired surface/edge/tint tokens", () => {
    expect(overviewRules).toMatch(
      /\.kn-overview \.kn-foundation-read,\s*\n\.kn-overview-explore\s*\{[^}]*background: var\(--kn-surface, #fff\);[^}]*border: 1px solid var\(--kn-edge, #d9e2ee\);/,
    );
    expect(overviewRules).toMatch(
      /\.kn-overview-attention > li\s*\{[^}]*border-bottom: 1px solid var\(--kn-edge, #d9e2ee\);/,
    );
    // Hover tint must come from the themed token, never a literal fill.
    expect(overviewRules).toMatch(
      /\.kn-overview a:hover\s*\{[^}]*background: var\(--kn-tint, #e4f7f7\);/,
    );
    // No color-ish declaration may bypass the tokens: every painted
    // property must resolve through var(--kn-*), in any theme. The shared
    // engine strips var() fallbacks first (their hex is the theme value,
    // not a literal) and fails on hex, CSS color functions and named-color
    // keywords across the full painted-property list (the original
    // hex-only form was hardened per CodeRabbit r5009579995).
    expectPaintedDeclarationsResolveThroughShellTokens(overviewRules, "overview screen");
  });
});

describe("overview screen recorded-work presentation (#353)", () => {
  it("renders the attention list as separator-based queue rows, not an unstyled marker list", () => {
    expect(overviewRules).toMatch(/\.kn-overview-attention\s*\{[^}]*list-style: none;/);
    // Long recorded identifiers must wrap inside the row instead of
    // overflowing the card (the shell's anywhere-wrap contract).
    expect(overviewRules).toMatch(/\.kn-overview-attention > li\s*\{[^}]*overflow-wrap: anywhere;/);
    // The alert summary line is the row's lead text; the rest of the row
    // reads as detail at the shell's small size.
    expect(overviewRules).toMatch(
      /\.kn-overview-attention > li > p:first-child\s*\{[^}]*font-weight: 600;/,
    );
    expect(overviewRules).toMatch(
      /\.kn-overview-attention > li > p,\s*\n\.kn-overview-attention > li > a\s*\{[^}]*font-size: 0\.875rem;/,
    );
  });

  it("puts the 44px touch target on the interactive elements, not the row", () => {
    // The mock's chip treatment (console-ux.css .study-queue>li>a): the
    // link is the interactive element, so it carries the target height,
    // hairline border and radius; the retry button matches it.
    expect(overviewRules).toMatch(
      /\.kn-overview a\s*\{[^}]*min-height: 44px;[^}]*padding: 8px 10px;[^}]*border: 1px solid var\(--kn-edge, #d9e2ee\);[^}]*border-radius: 6px;/,
    );
    expect(overviewRules).toMatch(
      /\.kn-overview \.kn-foundation-read button\s*\{[^}]*min-height: 44px;/,
    );
  });

  it("styles every mount hook the screen's markup actually renders", () => {
    // The #357 hook contract scans the BUILT bundle; this pin guards the
    // authored side against a hook class gaining markup with no rule
    // (the source half of the same failure class). Scanned on the
    // comment-stripped rules text.
    for (const hook of [
      "kn-overview",
      "kn-overview-attention",
      "kn-overview-loaded-note",
      "kn-overview-explore",
      "kn-overview-not-live-note",
    ]) {
      expect(overviewRules).toMatch(new RegExp("\\." + hook + "(?=[{,:.\\[\\s>+~)#])"));
    }
  });
});
