import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import manifest from "../../../../docs/design/console/screen-style-hooks.json";
import { expectPaintedDeclarationsResolveThroughShellTokens } from "../test/css-token-pin";

// #354 (PR 5, the closing phase): the final three stylesheets — resources
// (list + detail), the administration hub and both settings screens. Pins
// follow the family precedent (comment-stripped rule scans, bounded block
// regexes); the #357 build tier proves bundle shipment and per-hook rules.
//
// Control objectives: WCAG 1.4.3 / FedRAMP AC-6 + AC-12 presentation
// adjuncts / SOC2 CC6.1 / OWASP ASVS V14.1 (paired-token discipline);
// the honesty-note vocabulary stays consistent family-wide.

const read = (name: string) =>
  readFileSync(resolve(process.cwd(), "src/console", name), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");

const resources = read("resources-page.css");
const administration = read("administration-page.css");
const settings = read("settings-screens.css");
const family = resources + administration + settings;

describe("final screens paired-theme tokens (#354)", () => {
  it("keeps every painted property on the --kn-* tokens", () => {
    // The shared engine (CodeRabbit r5009579995): hex, CSS color functions
    // and named-color keywords all fail, across the full painted-property
    // list — probes in css-token-pin.test.ts.
    expectPaintedDeclarationsResolveThroughShellTokens(family, "final screens");
  });
});

describe("final screens composition (#354)", () => {
  it("renders each managed resource as an inventory-row card", () => {
    expect(resources).toMatch(
      /\.kn-console-resources \.kn-console-resources-list \{[^}]*list-style: none;/,
    );
    expect(resources).toMatch(
      /\.kn-console-resources \.kn-console-resources-list > li\s*\{[^}]*border: 1px solid var\(--kn-edge, #d9e2ee\);[^}]*border-radius: 9px;/,
    );
    expect(resources).toMatch(
      /\.kn-console-resources \.kn-console-resources-append-failed\s*\{[^}]*color: var\(--kn-muted, #526575\);[^}]*border-left: 3px solid var\(--kn-primary, #087f8c\);/,
    );
  });

  it("flows the administration destinations into the mock's card grid", () => {
    expect(administration).toMatch(
      /\.kn-console-administration \.kn-console-administration-grid\s*\{[^}]*display: grid;[^}]*repeat\(auto-fit, minmax\(min\(100%, 260px\), 1fr\)\);/,
    );
    // The cards ride the shell sheet's shared .kn-console-card
    // definition (foundation.css, hoisted in the OCR round) — no local
    // re-declaration (drift guard, regex form).
    expect(administration).not.toMatch(/\.kn-console-card[\s,{:]/);
    expect(settings).not.toMatch(/\.kn-console-card[\s,{:]/);
    expect(resources).not.toMatch(/\.kn-console-card[\s,{:]/);
  });

  it("renders the settings qualification notes as annotations", () => {
    // Both the in-read note and the access screen's outer
    // no-credential-management qualification (a direct child of the root)
    // carry the annotation language — the same vocabulary as the
    // administration hub's read-only disclaimer. The two selectors split
    // on margin: the in-read note owns its spacing (normal flow in the
    // panel); the root-level note is a shell grid child where the gap
    // already separates it (OCR r(PR5)-2).
    expect(settings).toMatch(
      /\.kn-console-settings \.kn-foundation-read > p:last-child\s*\{[^}]*color: var\(--kn-muted, #526575\);[^}]*margin: 1rem 0 0;/,
    );
    expect(settings).toMatch(
      /\.kn-console-settings > p:last-child\s*\{[^}]*color: var\(--kn-muted, #526575\);[^}]*margin: 0;/,
    );
    // The display-fields disclaimer is its own paragraph: the recorded
    // display values must NOT read as an annotation (AU-2/AU-3
    // demarcation, OCR r(PR5)-4).
    const settingsSource = readFileSync(resolve(process.cwd(), "src/console/settings-screens.tsx"), "utf8");
    expect(settingsSource).toMatch(
      /<p>Display name: \{data\.displayName \?\? "not supplied"\} · Email: \{data\.email \?\? "not supplied"\}<\/p>/,
    );
    expect(settingsSource).toMatch(
      /<p>Display fields are not trusted identity or capability evidence\.<\/p>/,
    );
    // And the two are NOT one mixed paragraph anymore.
    expect(settingsSource).not.toMatch(
      /not supplied"\} — display fields are not trusted/,
    );
  });

  it("keeps the two settings annotation blocks identical except margin", () => {
    // The fresh-eyes pass named the max-drift shape: the in-read and
    // root-level blocks differ only by margin today; any future change to
    // the shared declarations (color/size/rail/padding) must move both or
    // this pin fails (PR 5 OCR loop).
    const core = (selector: string) => {
      const match = settings.match(
        new RegExp(selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + "\\s*\\{([^}]*)\\}"),
      );
      expect(match, selector).not.toBeNull();
      return match![1].replace(/margin: [^;]+;/, "").replace(/\s+/g, " ").trim();
    };
    expect(core(".kn-console-settings .kn-foundation-read > p:last-child")).toBe(
      core(".kn-console-settings > p:last-child"),
    );
  });

  it("styles every mount hook the family's markup renders", () => {
    // Source half of the #357 hook contract; the build tier proves the
    // bundle side. Both settings screens share the kn-console-settings
    // hook; both resources screens share kn-console-resources.
    expect(resources).toMatch(/\.kn-console-resources(?=[{,:.\s>+~)#])/);
    expect(administration).toMatch(/\.kn-console-administration(?=[{,:.\s>+~)#])/);
    expect(settings).toMatch(/\.kn-console-settings(?=[{,:.\s>+~)#])/);
  });

  it("keeps the hook manifest at the #354 end state: no pending tokens", () => {
    // The contract is now hard for every screen — a rule removed fails CI
    // with no pending escape hatch left.
    expect(Object.keys(manifest.pending)).toHaveLength(0);
  });
});
