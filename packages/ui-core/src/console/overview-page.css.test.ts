import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

// #353: the Overview landing screen's scoped stylesheet. The unit tier
// pins the presentation contract the browser tier cannot cheaply prove
// per-rule: every color resolves through the shell's paired light/dark
// --kn-* tokens (so the dark canvas keeps WCAG 1.4.3 contrast — the #175
// rationale, FedRAMP AC-6/AC-12 presentation adjuncts, SOC 2 CC6.1,
// OWASP ASVS V14.1), recorded-work rows render as the mock's queue rows
// with 44px touch targets, the read tiles render as cards on the theme
// surface, and the honesty notes (loaded-page / not-live) are demarcated
// as muted annotations rather than recorded content. Regexes are bounded
// to their blocks so a sibling rule cannot satisfy a pin. The
// build-artifact hook contract (scripts/check-console-screen-styles.py,
// docs/design/console/screen-style-hooks.json) proves the stylesheet
// ships in the standalone bundle; that tier is not duplicated here.

const overview = readFileSync(resolve(process.cwd(), "src/console/overview-page.css"), "utf8");

describe("overview screen paired-theme contrast tokens (#353)", () => {
  it("themes links through the shell token instead of a UA/PatternFly blue", () => {
    expect(overview).toMatch(/\.kn-overview a\s*\{\s*color: var\(--kn-link, #06636d\);/);
  });

  it("colors notes through the muted token so the dark canvas keeps them readable", () => {
    // The loaded-page and not-live notes must read as annotations on both
    // canvases: a hardcoded light-palette ink would vanish on the dark
    // theme (WCAG 1.4.3).
    expect(overview).toMatch(
      /\.kn-overview-loaded-note,\s*\n\.kn-overview-not-live-note\s*\{[^}]*color: var\(--kn-muted, #526575\);/,
    );
  });

  it("resolves every card and row surface through the paired surface/edge tokens", () => {
    expect(overview).toMatch(
      /\.kn-overview \.kn-foundation-read,\s*\n\.kn-overview-explore\s*\{[^}]*background: var\(--kn-surface, #fff\);[^}]*border: 1px solid var\(--kn-edge, #d9e2ee\);/,
    );
    expect(overview).toMatch(
      /\.kn-overview-attention > li\s*\{[^}]*border: 1px solid var\(--kn-edge, #d9e2ee\);[^}]*min-height: 44px;/,
    );
    // Hover tint must come from the themed token, never a literal fill.
    expect(overview).toMatch(
      /\.kn-overview-attention > li:hover\s*\{[^}]*background: var\(--kn-tint, #e4f7f7\);/,
    );
    expect(overview).not.toMatch(/#F4F7FB|#172B3A|background:\s*#fff/);
  });
});

describe("overview screen recorded-work presentation (#353)", () => {
  it("renders the attention list as queue rows, not an unstyled marker list", () => {
    expect(overview).toMatch(/\.kn-overview-attention\s*\{[^}]*list-style: none;/);
    // Long recorded identifiers must wrap inside the row instead of
    // overflowing the card (the shell's anywhere-wrap contract).
    expect(overview).toMatch(/\.kn-overview-attention > li\s*\{[^}]*overflow-wrap: anywhere;/);
    // The alert summary line is the row's lead text; the rest of the row
    // reads as detail at the shell's small size.
    expect(overview).toMatch(
      /\.kn-overview-attention > li > p:first-child\s*\{[^}]*font-weight: 600;/,
    );
  });

  it("styles every mount hook the screen's markup actually renders", () => {
    // The #357 hook contract scans the BUILT bundle; this pin guards the
    // authored side against a hook class gaining markup with no rule
    // (the source half of the same failure class).
    for (const hook of [
      "kn-overview",
      "kn-overview-attention",
      "kn-overview-loaded-note",
      "kn-overview-explore",
      "kn-overview-not-live-note",
    ]) {
      expect(overview).toMatch(new RegExp("\\." + hook + "(?=[{,:.\\[\\s>+~)#])"));
    }
  });
});
