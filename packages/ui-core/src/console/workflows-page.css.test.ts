import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

// #356 (PR 2 of the #354 family): the workflows screens' stylesheet
// completion. The shared console-screen shell (foundation.css, #354 PR 1)
// provides the page heading, read-panel card, control theming, link chips
// and the table surface; this sheet keeps only the workflows-local
// contracts. Pins follow the #353 overview precedent (comment-stripped
// rule scans, regexes bounded to blocks); the #357 build tier proves the
// bundle side and is not duplicated here.
//
// Control objectives: WCAG 1.4.3 / AC-6 + AC-12 presentation adjuncts /
// SOC2 CC6.1 / OWASP ASVS V14.1 (paired-token discipline), WCAG 1.4.10
// reflow (the wide-table overflow contract).

const workflows = readFileSync(resolve(process.cwd(), "src/console/workflows-page.css"), "utf8");
const workflowsRules = workflows.replace(/\/\*[\s\S]*?\*\//g, "");

describe("workflows screens completion (#356)", () => {
  it("adopts the shell's mock table surface instead of the dense 6px grid", () => {
    // The issue's measured gap: cells at 6px with full borders vs the mock's
    // card-panel presentation. The dense th/td override is GONE — the shell
    // supplies 15px/10px padding, hairline row separators and the
    // thead-scoped header row.
    expect(workflowsRules).not.toMatch(
      /\.kn-workflows-page th,\s*\n\.kn-workflows-page td\s*\{/,
    );
    // The wide-table contract stays local: the min-width that makes the
    // scroll wrapper own the overflow (#175 reflow suite, E2E-CONSOLE-175-012).
    expect(workflowsRules).toMatch(
      /\.kn-workflows-page table\s*\{[^}]*min-width: 720px;/,
    );
    // The filters form is nested inside the tabpanel (not a grid child), so
    // its bottom margin is load-bearing spacing, not a shell-gap duplicate.
    expect(workflowsRules).toMatch(
      /\.kn-workflows-page \.kn-workflows-filters\s*\{[^}]*margin-bottom: 0\.75rem;/,
    );
  });

  it("renders the detail definition sections as the mock's stacked cards", () => {
    expect(workflowsRules).toMatch(
      /\.kn-workflows-page \.kn-foundation-read section\s*\{[^}]*border: 1px solid var\(--kn-edge, #d9e2ee\);[^}]*border-radius: 9px;/,
    );
    expect(workflowsRules).toMatch(
      /\.kn-workflows-page \.kn-foundation-read section > h2\s*\{[^}]*font-size: 1\.05rem;/,
    );
  });

  it("keeps the tab treatment local and does not duplicate the shell's link/select theming", () => {
    // #113's deliberate tab chrome survives the shell composition…
    expect(workflowsRules).toMatch(
      /\.kn-workflows-page \[role="tab"\]\s*\{[^}]*border-bottom: none;/,
    );
    expect(workflowsRules).toMatch(
      /\.kn-workflows-page \[role="tab"\]\[aria-selected="true"\]\s*\{[^}]*color: var\(--kn-link, #06636d\);/,
    );
    // …while the shell's generic link-color and select rules are not
    // re-declared here (PR 1 removed the duplication the round-2 review
    // flagged on overview; this family does not reintroduce it).
    expect(workflowsRules).not.toMatch(/\.kn-workflows-page a\s*\{/);
    expect(workflowsRules).not.toMatch(/\.kn-workflows-page select\s*\{/);
  });

  it("keeps every painted property on the --kn-* tokens", () => {
    const withoutTokenValues = workflowsRules.replace(/var\([^)]*\)/g, "");
    expect(withoutTokenValues).not.toMatch(
      /(?:background(?:-color)?|color|border(?:-(?:top|right|bottom|left|color))?|box-shadow|outline(?:-color)?|fill|caret-color|accent-color|text-decoration-color)\s*:\s*[^;}{]*#/,
    );
  });
});
