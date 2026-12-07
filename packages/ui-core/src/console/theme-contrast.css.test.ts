import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

// #175 dark-theme contrast qualification: native controls and bare links
// inside the shell fall back to UA/PatternFly light palettes (blue links,
// near-black button text on gray chrome) and become unreadable on the paired
// dark canvas. The unit tier pins the presence of the theme-token rules; the
// browser tier (e2e/console-foundation/a11y-device-matrix.production.spec.ts,
// E2E-CONSOLE-175-030) proves the rendered contrast with axe in both themes.

const foundation = readFileSync(resolve(process.cwd(), "src/console/foundation.css"), "utf8");
const workflows = readFileSync(resolve(process.cwd(), "src/console/workflows-page.css"), "utf8");

describe("console shell paired-theme contrast tokens (#175)", () => {
  it("themes header links and host header-action buttons instead of UA/PatternFly defaults", () => {
    expect(foundation).toMatch(/\.kn-foundation-header a\s*\{\s*color: var\(--kn-link\);/);
    expect(foundation).toMatch(/\.kn-foundation-header-actions button\s*\{[\s\S]*color: var\(--kn-text\);[\s\S]*background: var\(--kn-surface\);/);
  });

  it("keeps the dark header chrome readable through the same tokens as the light theme", () => {
    // The tokens are defined per data-theme on .kn-foundation; the header
    // rules must reference the tokens (not literal colors) so both themes
    // stay paired.
    expect(foundation).toMatch(/\.kn-foundation\[data-theme="dark"\]\s*\{[\s\S]*--kn-link:/);
    expect(foundation).toMatch(/\.kn-foundation\s*\{[\s\S]*--kn-link:/);
  });
});

describe("workflows catalog paired-theme contrast tokens (#175)", () => {
  it("themes catalog tabs, selects and links through shell tokens", () => {
    expect(workflows).toMatch(/\.kn-workflows-page \[role="tab"\]\s*\{[\s\S]*color: var\(--kn-text, #172b3a\);/);
    expect(workflows).toMatch(/\.kn-workflows-page select\s*\{[\s\S]*color: var\(--kn-text, #172b3a\);[\s\S]*background-color: var\(--kn-surface, #fff\);/);
    expect(workflows).toMatch(/\.kn-workflows-page a\s*\{\s*color: var\(--kn-link, #06636d\);/);
  });
});
