import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

// #354 (PR 2) / #381: the executions family's scoped stylesheet. The unit
// tier pins the presentation contract per the #353 overview precedent
// (comment-stripped rule scans, regexes bounded to blocks) and mirrors the
// build tier's fail-safe rule (a prose mention of a selector never
// satisfies a pin). The #357 build-artifact hook contract
// (scripts/check-console-screen-styles.py) proves the sheet ships and that
// every hook (kn-executions-live, kn-exec-verification, kn-history-detail)
// has rules in the built bundle; that tier is not duplicated here.
//
// Control objectives (pinned in these scans):
// - WCAG 1.4.3 / FedRAMP AC-6 + AC-12 presentation adjuncts / SOC2 CC6.1 /
//   OWASP ASVS V14.1: every painted property resolves through the paired
//   light/dark --kn-* tokens (#175 dark-canvas rationale).
// - FedRAMP AU-2/AU-3 presentation adjunct: the honesty notes
//   (not-a-total counts, continuation state, missing dimensions) are
//   demarcated from the audit-reconstructed rows they annotate.

const executions = readFileSync(resolve(process.cwd(), "src/console/executions-page.css"), "utf8");
const executionsRules = executions.replace(/\/\*[\s\S]*?\*\//g, "");

describe("executions family paired-theme tokens (#354)", () => {
  it("resolves the phase pill, scope cards and notes through the shell tokens", () => {
    expect(executionsRules).toMatch(
      /\.kn-exec-phase\s*\{[^}]*background: var\(--kn-tint, #e4f7f7\);[^}]*color: var\(--kn-link, #06636d\);[^}]*border: 1px solid var\(--kn-primary, #087f8c\);/,
    );
    expect(executionsRules).toMatch(
      /\.kn-exec-scope\s*\{[^}]*border: 1px solid var\(--kn-edge, #d9e2ee\);[^}]*border-radius: 9px;/,
    );
    expect(executionsRules).toMatch(
      /\.kn-exec-loaded-note,[^}]*\{[^}]*color: var\(--kn-muted, #526575\);[^}]*border-left: 3px solid var\(--kn-primary, #087f8c\);/,
    );
    // The notes keep a bottom margin: they sit in normal flow inside the
    // dimension sections, where the shell's grid gap never reaches them.
    expect(executionsRules).toMatch(
      /\.kn-exec-loaded-note,[^}]*\{[^}]*margin: 0 0 0\.75rem;/,
    );
  });

  it("keeps every painted property on the --kn-* tokens", () => {
    // No color-ish declaration may bypass the tokens (var() fallbacks are
    // stripped first; their hex is the theme value, not a literal).
    const withoutTokenValues = executionsRules.replace(/var\([^)]*\)/g, "");
    expect(withoutTokenValues).not.toMatch(
      /(?:background(?:-color)?|color|border(?:-(?:top|right|bottom|left|color))?|box-shadow|outline(?:-color)?|fill|caret-color|accent-color|text-decoration-color)\s*:\s*[^;}{]*#/,
    );
  });
});

describe("executions family composition (#354 / #381)", () => {
  it("lays the filter forms out as the mock's tool rows, with their own spacing", () => {
    // Both forms are nested inside their dimension sections — the shell's
    // grid gap never reaches them, so the bottom margin is load-bearing.
    expect(executionsRules).toMatch(
      /\.kn-executions-filter\s*\{[^}]*display: flex;[^}]*margin-bottom: 0\.75rem;/,
    );
    expect(executionsRules).toMatch(
      /\.kn-executions-filter label\s*\{[^}]*flex-direction: column;/,
    );
  });

  it("stacks the qualified dimension views and their scope cards", () => {
    // Detail, verification and reconstructed history never merge dimensions
    // (#322/#381); the visual composition keeps each dimension its own card.
    expect(executionsRules).toMatch(
      /\.kn-exec-detail,\s*\n\.kn-history-detail-view,\s*\n\.kn-exec-verification\s*\{[^}]*display: grid;[^}]*gap: 1rem;/,
    );
    expect(executionsRules).toMatch(/\.kn-exec-scope > h2,\s*\n\.kn-exec-scope > h3\s*\{[^}]*font-size: 1\.05rem;/);
  });

  it("styles every mount hook the family's markup renders", () => {
    // The source half of the #357 hook contract: each declared hook — the
    // list/detail root, the verification view, the history detail — carries
    // rules in this sheet (the build tier proves the bundle side).
    expect(executionsRules).toMatch(
      /\.kn-executions-live \.kn-foundation-read p\[role="note"\]:not\(\.kn-history-error\),\s*\n\.kn-history-detail \.kn-foundation-read p\[role="note"\]\s*\{[^}]*color: var\(--kn-muted, #526575\);/,
    );
    // No duplicate margin: 0 note rule may sit above the consolidated list:
    // a hook-scoped leftover would out-specify it and flatten the note
    // spacing (CodeRabbit r7913202808).
    expect(executionsRules).not.toMatch(
      /\.kn-executions-live \.kn-executions-live-block > p\s*\{/,
    );
    expect(executionsRules).toMatch(/\.kn-history-detail(?=[{,:.\s>+~)#])/);
  });

  it("gives both dimensions' annotation lines one vocabulary", () => {
    // The live block's and the history section's not-ready/scoped/window
    // lines render with the same note treatment; the #381 amber warnings
    // are explicitly excluded (they carry the stronger treatment).
    expect(executionsRules).toMatch(
      /\.kn-executions-live-block > p,\s*\n\.kn-history-section > p:not\(\.kn-history-warning\),/,
    );
    expect(executionsRules).toMatch(
      /\.kn-exec-scope \.kn-exec-scope\s*\{[^}]*border: 0;[^}]*padding: 0;/,
    );
  });

  it("keeps the hands off the #381 history markers owned by foundation.css", () => {
    // The divider/tag/qualifier/warning/error rules stay in foundation.css;
    // this sheet must not restyle them (composition contract).
    for (const marker of ["kn-history-divider", "kn-history-tag", "kn-history-qualifier", "kn-history-warning", "kn-history-error"]) {
      expect(executionsRules).not.toMatch(new RegExp("\\." + marker + "\\s*\\{"));
    }
  });
});
