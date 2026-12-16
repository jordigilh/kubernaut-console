import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

// #355: the standalone entry is the only shipping path for ui-core authored
// stylesheets -- the standalone consumes ui-core's dist JS, so CSS imported
// from the ui-core component modules (fixture-investigations.tsx,
// fixture-scope.tsx) never reaches that bundle. This unit tier pins the
// wiring regression the issue fixed: the entry's @import chain must reach
// both stylesheets, and each must style the mount hooks its screens'
// markup actually renders (investigations.case -> kn-inv-case on the live
// .kn-investigations-live case view AND the fixture fallback;
// clusters.list and clusters.detail -> kn-scope-visual via clusters-page's
// FixtureScope view, which both the live and fallback paths render). The
// build tier (scripts/check-console-screen-styles.py against
// docs/design/console/screen-style-hooks.json) proves the same contract on
// the built bundle; this tier fails faster, at the source, before a build
// is produced. The presentation pins (44px touch targets, paired --kn-*
// theme tokens for the dark canvas, WCAG 1.4.3 -- the #175 rationale,
// FedRAMP AC-6/AC-12 presentation adjuncts, SOC 2 CC6.1, OWASP ASVS
// V14.1) follow the overview-page.css.test.ts precedent: the fallback
// views must not regress to unstyled markup on either canvas. Lives in
// ui-core (not standalone) per the error-boundary.css.test.ts precedent:
// it reads the standalone entry cross-package, and standalone's `tsc -b`
// build typechecks its src test files, which have no node types.
// Comments are stripped before EVERY scan (the guard's fail-safe rule) so
// a prose mention of a selector can never satisfy a pin.

// Resolve from this file's location, not process.cwd(): the root
// vitest.config.ts also includes this tree, and a cwd-based read would
// fail there with a confusing ENOENT instead of resolving correctly.
const uiCoreRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const entry = readFileSync(resolve(uiCoreRoot, "../standalone/src/index.css"), "utf8");
const entryRules = entry.replace(/\/\*[\s\S]*?\*\//g, "");

// Resolve the ui-core stylesheets through the package exports map -- the
// same resolution the build-tier guard uses -- instead of hard-coded
// paths, so a relocation surfaces as a missing-exports error rather than
// a confusing ENOENT.
const pkg = JSON.parse(readFileSync(resolve(uiCoreRoot, "package.json"), "utf8")) as {
  exports: Record<string, string>;
};
function styleSheet(specifier: string): string {
  const target = pkg.exports["./styles/" + specifier];
  if (typeof target !== "string") {
    throw new Error(`no exports entry for @kubernaut/ui-core/styles/${specifier}`);
  }
  // Comment-stripped once here: every scan below runs on the rules text.
  return readFileSync(resolve(uiCoreRoot, target), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
}
const investigations = styleSheet("fixture-investigations.css");
const scopeVisual = styleSheet("fixture-scope-visual.css");

function hookRules(css: string, hook: string): number {
  return (css.match(new RegExp("\\." + hook + "(?=[{,:.\\[\\s>+~)#])")) ?? []).length;
}

/** Selector texts before every `{`, with the span reset at every `}`.
 * Collecting at every depth (not just top level, not by index parity)
 * keeps the scan sound past @media blocks: a fixture-only rule inside or
 * after a media block is caught exactly like a top-level one. @media
 * preludes surface as selector texts too; they never contain the hooks. */
function selectorsOf(css: string): string[] {
  const selectors: string[] = [];
  let start = 0;
  for (let i = 0; i < css.length; i++) {
    if (css[i] === "{") {
      selectors.push(css.slice(start, i));
    } else if (css[i] === "}") {
      start = i + 1;
    }
  }
  return selectors;
}

describe("standalone entry ships the ui-core authored screen stylesheets (#355)", () => {
  it("imports fixture-investigations.css and fixture-scope-visual.css through the styles exports", () => {
    // The comment-stripped scan means a commented-out @import can never
    // satisfy the pin (the #355 failure class would silently return).
    for (const specifier of [
      "@kubernaut/ui-core/styles/fixture-investigations.css",
      "@kubernaut/ui-core/styles/fixture-scope-visual.css",
    ]) {
      expect(entryRules).toContain(`@import "${specifier}"`);
    }
  });

  it("each bundled stylesheet styles the mount hooks its screens render", () => {
    // investigations.case graduated from pending in #355; kn-inv-case must
    // have real rules, not just appear in a selector fragment.
    expect(hookRules(investigations, "kn-inv-case")).toBeGreaterThan(0);
    // clusters.list / clusters.detail share the kn-scope-visual hook.
    expect(hookRules(scopeVisual, "kn-scope-visual")).toBeGreaterThan(0);
  });

  it("styles the live investigations case view, not only the fixture fallback", () => {
    // The guard's token count would pass even if every kn-inv-case rule sat
    // under the fixture wrapper alone: the live CaseView (investigations-
    // page.tsx) mounts kn-inv-case/kn-inv-scope inside
    // .kn-investigations-live, NOT .kn-investigation-fixture (kn-inv-phase
    // mounts in the live LIST table), so fixture-only descendant selectors
    // can never match it -- the false green #355 exists to close.
    // Selector-level check: every rule selecting these hooks must carry
    // the live wrapper in the same selector, in any form -- the dual
    // :is() scope, a degenerate single-arg :is(.kn-investigation-fixture),
    // or a plain fixture-scoped descendant all reduce to "mentions the
    // fixture wrapper without the live wrapper" and fail here.
    for (const hook of ["kn-inv-case", "kn-inv-scope", "kn-inv-phase"]) {
      expect(investigations).toMatch(
        new RegExp(":is\\(\\.kn-investigation-fixture, \\.kn-investigations-live\\) [^{]*\\." + hook + "(?=[{,:.\\[\\s>+~)#])"),
      );
      const selectors = selectorsOf(investigations);
      for (const selector of selectors) {
        if (new RegExp("\\." + hook + "(?=[{,:.\\[\\s>+~)#])").test(selector)) {
          expect(selector, selector).toContain("kn-investigations-live");
        }
      }
    }
  });

  it("keeps the fallback views on the shell theme tokens with 44px touch targets", () => {
    // Both fallback views render native buttons (open case, open resource,
    // retry): they must resolve through the paired light/dark --kn-*
    // tokens and carry the mock's touch target, never UA defaults.
    // Boundary: the fixture wrapper carries the touch-target and table
    // chrome; the LIVE investigations screens' buttons and tables stay
    // pending #354 (their kn-investigations-live hook has no rules yet).
    // #355 graduates only the case view's structural classes above.
    expect(investigations).toMatch(
      /\.kn-investigation-fixture button\s*\{[^}]*min-height: 44px;[^}]*border: 1px solid var\(--kn-edge, #D9E2EE\);[^}]*color: var\(--kn-link, #06636D\);[^}]*background: var\(--kn-surface, #fff\);/,
    );
    expect(scopeVisual).toMatch(
      /\.kn-scope-visual button\s*\{[^}]*min-height: 44px;[^}]*border: 1px solid var\(--kn-edge, #d9e2ee\);[^}]*background: var\(--kn-surface, #fff\);[^}]*color: var\(--kn-link, #06636d\);/,
    );
    // No color-ish declaration may bypass the tokens on the interactive
    // controls (the WCAG-relevant surface): every painted property on the
    // buttons must resolve through var(--kn-*), in any theme. var()
    // fallbacks are stripped first -- their hex is the theme value, not a
    // literal -- so the scan catches shorthand bypasses that place a hex
    // after the width and style keywords (the overview precedent's rule).
    // Scope: button rules only. The fixture notice's #825000 accent is
    // deliberately literal (no --kn-warning token exists in the shell
    // palette; adding one is out of #355 scope) and is fixture-only
    // chrome, not an interactive surface.
    const buttonBlocks = [
      ...investigations.matchAll(/\.kn-investigation-fixture button[^{]*\{[^}]*\}/g),
      ...scopeVisual.matchAll(/\.kn-scope-visual button[^{]*\{[^}]*\}/g),
    ].map((m) => m[0]);
    expect(buttonBlocks.length).toBeGreaterThanOrEqual(4);
    for (const block of buttonBlocks) {
      const withoutTokenValues = block.replace(/var\([^)]*\)/g, "");
      expect(withoutTokenValues).not.toMatch(
        /(?:background(?:-color)?|color|border(?:-(?:top|right|bottom|left|color))?)\s*:\s*[^;}{]*#/,
      );
    }
  });
});
