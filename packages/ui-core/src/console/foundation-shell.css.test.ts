import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import manifest from "../../../../docs/design/console/screen-style-hooks.json";

// #354 (PR 1): the shared console-screen shell in foundation.css. The unit
// tier pins the presentation contract the browser tier cannot cheaply prove
// per-rule, mirroring the overview tier (overview-page.css.test.ts, #353).
//
// Control objectives (pinned in these scans):
// - WCAG 1.4.3 / FedRAMP AC-6 + AC-12 presentation adjuncts / SOC 2 CC6.1 /
//   OWASP ASVS V14.1: every painted property resolves through the shell's
//   paired light/dark --kn-* tokens, so the dark canvas keeps contrast (the
//   #175 rationale — a native control left to the UA light palette is
//   unreadable on the paired dark theme).
// - WCAG 2.5.5 / AC-12: form controls carry the 44px minimum target.
// - The mock L&F contract (mockups/console/navigation.html): the page
//   heading treatment (29px/600 Red Hat Display, 25px at phone width), the
//   .card treatment on the read panel, and the table surface (hairline row
//   separators, canvas-backed header row).
//
// Every pin scans the comment-stripped rules text so a prose mention of a
// selector can never satisfy it (the same fail-safe rule the build tier's
// checker applies, scripts/check-console-screen-styles.py). The #357
// build-artifact hook contract proves the shell ships in the standalone
// bundle; that tier is not duplicated here.

const foundation = readFileSync(resolve(process.cwd(), "src/console/foundation.css"), "utf8");
const foundationRules = foundation.replace(/\/\*[\s\S]*?\*\//g, "");

describe("console-screen shell paired-theme tokens (#354)", () => {
  it("themes every native control through the shell tokens instead of the UA palette", () => {
    // The #175 failure class: button/input/select/textarea fall back to the
    // UA light palette and vanish on the dark canvas. The shell rule covers
    // all four controls at once.
    expect(foundationRules).toMatch(
      /\.kn-console-screen button,\s*\n\.kn-console-screen input,\s*\n\.kn-console-screen select,\s*\n\.kn-console-screen textarea\s*\{[^}]*color: var\(--kn-text, #172b3a\);[^}]*background: var\(--kn-surface, #fff\);[^}]*border: 1px solid var\(--kn-edge, #d9e2ee\);/,
    );
  });

  it("colors links through the link token", () => {
    expect(foundationRules).toMatch(
      /\.kn-console-screen a\s*\{[^}]*color: var\(--kn-link, #06636d\);/,
    );
  });

  it("puts the 44px chip target on links, except inside table cells", () => {
    // WCAG 2.5.5 / AC-12: the interactive element itself carries the
    // target height (the #353 overview chip precedent). Table-cell links
    // stay the mock's plain row links — chips would balloon every row.
    expect(foundationRules).toMatch(
      /\.kn-console-screen a\s*\{[^}]*min-height: 44px;[^}]*padding: 8px 10px;[^}]*border: 1px solid var\(--kn-edge, #d9e2ee\);[^}]*border-radius: 6px;/,
    );
    expect(foundationRules).toMatch(
      /\.kn-console-screen td a,\s*\n\.kn-console-screen th a,\s*\n\.kn-console-screen \.kn-console-inline-link\s*\{[^}]*min-height: 0;[^}]*padding: 0;[^}]*border: 0;/,
    );
    // The two mid-sentence prose references opt out of the chip via the
    // class (a chip would inflate the line box and orphan the sentence).
    const historyDetail = readFileSync(resolve(process.cwd(), "src/console/executions-page.tsx"), "utf8");
    expect(historyDetail).toMatch(/<a className="kn-console-inline-link" href=\{liveDetailHref\}/);
    const policyContext = readFileSync(resolve(process.cwd(), "src/console/policy-context-page.tsx"), "utf8");
    expect(policyContext).toMatch(/<a className="kn-console-inline-link" href=\{auditHref\(caseId\)\}/);
    expect(foundationRules).toMatch(
      /\.kn-console-screen a:hover\s*\{[^}]*background: var\(--kn-tint, #e4f7f7\);/,
    );
  });

  it("renders the fenced session-state action row inline, not as grid rows", () => {
    // The Re-verify/Sign-in pair shares one flex row; a bare text node
    // between them would become its own anonymous grid item.
    expect(foundationRules).toMatch(
      /\.kn-console-screen-actions\s*\{[^}]*display: flex;/,
    );
  });

  it("resolves the read panel card through the paired surface/edge tokens", () => {
    // The .card treatment on the panel every screen renders: surface
    // background, hairline edge, 9px radius (mock navigation.html .card).
    expect(foundationRules).toMatch(
      /\.kn-console-screen \.kn-foundation-read\s*\{[^}]*background: var\(--kn-surface, #fff\);[^}]*border: 1px solid var\(--kn-edge, #d9e2ee\);[^}]*border-radius: 9px;/,
    );
  });

  it("keeps every painted property of the shell on the --kn-* tokens", () => {
    // No color-ish declaration in the whole shell stylesheet may bypass the
    // tokens: var() fallbacks are stripped first — their hex is the theme
    // value, not a literal — so the check catches shorthand bypasses
    // (border: 1px solid #d9e2ee) on any rule, in any theme. The property
    // list covers every property foundation.css paints with a color-ish
    // value, including box-shadow/outline (both already tokenized).
    const withoutTokenValues = foundationRules.replace(/var\([^)]*\)/g, "");
    expect(withoutTokenValues).not.toMatch(
      /(?:background(?:-color)?|color|border(?:-(?:top|right|bottom|left|color))?|box-shadow|outline(?:-color)?|fill|caret-color|accent-color|text-decoration-color)\s*:\s*[^;}{]*#/,
    );
  });
});

describe("console-screen shell mock look-and-feel (#354)", () => {
  it("carries the mock page-heading treatment onto every screen h1", () => {
    // mockups/console/navigation.html .page-heading h1: Red Hat Display,
    // 29px, weight 600 — the accepted L&F the deployed bundle lacked.
    expect(foundationRules).toMatch(
      /\.kn-console-screen h1\s*\{[^}]*font-family: "Red Hat Display", "Red Hat Text", system-ui, sans-serif;[^}]*font-size: 29px;[^}]*font-weight: 600;/,
    );
    // The mock drops the heading to 25px at phone width; the shell's
    // established layout breakpoint (699px) carries it.
    expect(foundationRules).toMatch(
      /@media \(max-width: 699px\) \{\s*\n\s*\.kn-console-screen h1 \{ font-size: 25px; \}\s*\n\}/,
    );
  });

  it("puts the 44px minimum target on the shell's form controls", () => {
    expect(foundationRules).toMatch(
      /\.kn-console-screen button,\s*\n\.kn-console-screen input,\s*\n\.kn-console-screen select,\s*\n\.kn-console-screen textarea\s*\{[^}]*min-height: 44px;/,
    );
  });

  it("renders the mock table surface: hairline row separators, canvas header", () => {
    expect(foundationRules).toMatch(
      /\.kn-console-screen th,\s*\n\.kn-console-screen td\s*\{[^}]*border-bottom: 1px solid var\(--kn-edge, #d9e2ee\);[^}]*padding: 15px 10px;/,
    );
    // The header treatment scopes to thead th: tbody th cells are
    // data-bearing row identifiers (th[scope=row]), not header chips.
    expect(foundationRules).toMatch(
      /\.kn-console-screen thead th\s*\{[^}]*color: var\(--kn-muted, #526575\);[^}]*background: var\(--kn-canvas, #f4f7fb\);/,
    );
  });

  it("renders the intro paragraph as the mock's muted small annotation", () => {
    expect(foundationRules).toMatch(
      /\.kn-console-screen header > p,\s*\n\.kn-console-screen > p\s*\{[^}]*color: var\(--kn-muted, #526575\);[^}]*font-size: 0\.75rem;/,
    );
  });

  it("keeps the history divider's designed rhythm against the child margin reset", () => {
    // #381: the divider is a direct child of the screen section; the > *
    // margin reset must not collapse its 1.6rem/.4rem breathing.
    expect(foundationRules).toMatch(
      /\.kn-console-screen > hr\.kn-history-divider \{ margin: 1\.6rem 0 \.4rem; \}/,
    );
  });

  it("lays the screen out as a gapped grid and resets child margins to it", () => {
    expect(foundationRules).toMatch(
      /\.kn-console-screen \{[^}]*display: grid;[^}]*gap: 1rem;/,
    );
    expect(foundationRules).toMatch(
      /\.kn-console-screen > \* \{ margin: 0; min-width: 0; \}/,
    );
    // The shell's own spacing must not double with per-screen margins on
    // the section's DIRECT children: the workflows tablist/back-link
    // bottom margins were removed when the grid landed. The filters form
    // keeps its margin — it nests inside a tabpanel, out of the grid.
    const workflows = readFileSync(resolve(process.cwd(), "src/console/workflows-page.css"), "utf8");
    const workflowsRules = workflows.replace(/\/\*[\s\S]*?\*\//g, "");
    expect(workflowsRules).not.toMatch(
      /\.kn-workflows-page \.kn-workflows-back\s*\{[^}]*margin-bottom:/,
    );
    expect(workflowsRules).not.toMatch(
      /\.kn-workflows-page \[role="tablist"\]\s*\{[^}]*margin-bottom:/,
    );
  });

  it("styles the shared hook the screen markup mounts", () => {
    // The source half of the #357 hook contract for the shared token: the
    // .kn-console-screen selector carries rules (the build tier proves the
    // built bundle does).
    expect(foundationRules).toMatch(/\.kn-console-screen(?=[{,:.\s>+~)#])/);
  });
});

describe("console-screen shell reaches every screen root (#354)", () => {
  // The six screens that mounted plain div roots (no .kn-console-screen
  // section) would silently miss the shared shell — the #353/#354 failure
  // class. This pins the class-only markup alignment (owner ruling §5-B).
  const rootFiles: Array<[file: string, hook: string]> = [
    ["administration-page.tsx", "kn-console-administration"],
    ["policies-hub.tsx", "kn-console-policies-hub"],
    ["policy-context-page.tsx", "kn-console-policy-context"],
    ["policies-scope-page.tsx", "kn-console-policy-scope"],
    ["resources-page.tsx", "kn-console-resources"],
    ["settings-screens.tsx", "kn-console-settings"],
  ];

  it.each(rootFiles)("mounts kn-console-screen on the %s root", (file, hook) => {
    const source = readFileSync(resolve(process.cwd(), "src/console", file), "utf8");
    expect(source).toMatch(
      new RegExp(`className="kn-console-screen ${hook}"`),
    );
  });

  it("keeps the shell token graduated in the hook manifest", () => {
    // The build tier fails CI if kn-console-screen has no rules in the
    // bundle; this pin fails when someone re-adds it to `pending` (which
    // would overstate the remaining #354 work and suspend the contract).
    expect(manifest.shared).toContain("kn-console-screen");
    expect(manifest.pending).not.toHaveProperty("kn-console-screen");
  });
});
