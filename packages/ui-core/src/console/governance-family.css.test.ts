import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

// #354 (PR 4): the governance family's stylesheets — the shared pin tier
// for the four per-screen files (policies-page, policy-context-page,
// policies-scope-page, audit-screen). Pins follow the #353 overview
// precedent (comment-stripped rule scans, bounded block regexes); the
// #357 build tier proves bundle shipment and per-hook rules.
//
// Control objectives: WCAG 1.4.3 / FedRAMP AC-6 + AC-12 presentation
// adjuncts / SOC2 CC6.1 / OWASP ASVS V14.1 (paired-token discipline);
// WCAG 2.5.5 / AC-12 (44px targets); FedRAMP AU-2/AU-3 adjunct (audit
// continuity errors and honesty notes stay distinguishable from rows).

const read = (name: string) =>
  readFileSync(resolve(process.cwd(), "src/console", name), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");

const policiesHub = read("policies-page.css");
const policyContext = read("policy-context-page.css");
const policiesScope = read("policies-scope-page.css");
const auditScreen = read("audit-screen.css");
const family = policiesHub + policyContext + policiesScope + auditScreen;

describe("governance family paired-theme tokens (#354)", () => {
  it("keeps every painted property on the --kn-* tokens", () => {
    const withoutTokenValues = family.replace(/var\([^)]*\)/g, "");
    expect(withoutTokenValues).not.toMatch(
      /(?:background(?:-color)?|color|border(?:-(?:top|right|bottom|left|color))?|box-shadow|outline(?:-color)?|fill|caret-color|accent-color|text-decoration-color)\s*:\s*[^;}{]*#/,
    );
  });

  it("defines the shared card treatment once, in the shell sheet", () => {
    // The .kn-console-card vocabulary mounts on the hub, the context
    // engine cards and the administration grid — one unscoped definition
    // in foundation.css (moved from the hub sheet in PR 5's OCR round so
    // per-export consumers are not import-order dependent); the per-screen
    // sheets must not re-declare it in ANY form (drift guard; regex
    // catches newline, compound and grouped re-declarations).
    const foundation = readFileSync(resolve(process.cwd(), "src/console/foundation.css"), "utf8")
      .replace(/\/\*[\s\S]*?\*\//g, "");
    expect(foundation).toMatch(
      /\.kn-console-card\s*\{[^}]*background: var\(--kn-surface, #fff\);[^}]*border: 1px solid var\(--kn-edge, #d9e2ee\);[^}]*border-radius: 9px;/,
    );
    for (const sheet of [policiesHub, policyContext, policiesScope, auditScreen]) {
      expect(sheet).not.toMatch(/\.kn-console-card[\s,{:]/);
    }
  });
});

describe("governance family composition (#354)", () => {
  it("flows the hub and context cards into the mock's card grids", () => {
    expect(policiesHub).toMatch(
      /\.kn-console-policies-hub \.kn-console-policies-grid\s*\{[^}]*display: grid;[^}]*repeat\(auto-fit, minmax\(min\(100%, 260px\), 1fr\)\);/,
    );
    expect(policyContext).toMatch(
      /\.kn-console-policy-context \.kn-console-policy-context-grid\s*\{[^}]*display: grid;/,
    );
  });

  it("renders each scope item as an inventory-row card", () => {
    expect(policiesScope).toMatch(
      /\.kn-console-policy-scope \.kn-console-policy-scope-list \{[^}]*list-style: none;/,
    );
    expect(policiesScope).toMatch(
      /\.kn-console-policy-scope \.kn-console-policy-scope-list > li\s*\{[^}]*border: 1px solid var\(--kn-edge, #d9e2ee\);[^}]*border-radius: 9px;/,
    );
  });

  it("styles every mount hook the family's markup renders", () => {
    // Source half of the #357 hook contract. The audit screens keep their
    // declared kn-audit-query hook (owner ruling §5-C); the phase groups
    // and notes ride the data-audit-screen attribute selectors.
    expect(policiesHub).toMatch(/\.kn-console-policies-hub(?=[{,:.\s>+~)#])/);
    expect(policyContext).toMatch(/\.kn-console-policy-context(?=[{,:.\s>+~)#])/);
    expect(policiesScope).toMatch(/\.kn-console-policy-scope(?=[{,:.\s>+~)#])/);
    expect(auditScreen).toMatch(/\.kn-audit-query(?=[{,:.\s>+~)#])/);
  });

  it("themes the out-of-section audit controls with 44px targets", () => {
    // The live audit screen's form, load-more button and error note render
    // OUTSIDE the .kn-console-screen section — the shell never reaches
    // them; this sheet carries the #175 treatment (UA palettes would be
    // unreadable on the dark canvas).
    expect(auditScreen).toMatch(
      /\.kn-audit-query input,\s*\n\.kn-audit-query button,\s*\n\.kn-audit-load-more\s*\{[^}]*color: var\(--kn-text, #172b3a\);[^}]*min-height: 44px;/,
    );
  });

  it("keeps the audit continuity error on the #381 error-marker treatment", () => {
    // AU-2/AU-3 adjunct: a continuation failure must not read as an
    // annotation — the red-edge surface tokens, both themes.
    expect(auditScreen).toMatch(
      /\.kn-audit-more-error\s*\{[^}]*background: var\(--kn-err-bg, #fdecec\);[^}]*border: 1px solid var\(--kn-err-edge, #a83226\);/,
    );
  });

  it("keeps grid-child annotations on gap-driven rhythm", () => {
    // PR 5 OCR r(PR5)-2 sibling sweep: the section-level audit notes are
    // direct children of the screen section (shell grid children) — they
    // carry NO margin; the grid gap provides the separation, like the
    // settings root note and the administration disclaimer.
    expect(auditScreen).toMatch(
      /\.kn-console-screen\[data-audit-screen\] > p\[role="note"\],\s*\n\.kn-console-screen\[data-audit-screen\] \.kn-console-requested-reference\s*\{[^}]*margin: 0;/,
    );
  });
});
