import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { expectPaintedDeclarationsResolveThroughShellTokens } from "../test/css-token-pin";

// #354 (PR 3): the investigations family's scoped stylesheet. The unit
// tier pins the presentation contract per the #353 overview precedent
// (comment-stripped rule scans, regexes bounded to blocks). The #357
// build-artifact hook contract proves the sheet ships and that every
// hook (kn-investigations-live, kn-inv-workspace-view) has rules in the
// built bundle; that tier is not duplicated here.
//
// Control objectives (pinned in these scans):
// - WCAG 1.4.3 / FedRAMP AC-6 + AC-12 presentation adjuncts / SOC2 CC6.1 /
//   OWASP ASVS V14.1: every painted property resolves through the paired
//   light/dark --kn-* tokens (#175 dark-canvas rationale).
// - WCAG 1.4.10 reflow: the wide list table owns its overflow inside the
//   scroll wrapper (#175 reflow suite).
// - FedRAMP AU-2/AU-3 presentation adjunct: the honesty notes
//   (not-a-total counts, continuation state, not-supplied/withheld lines)
//   stay distinguishable from the recorded rows they annotate.
// - Composition contract: the sheet never restyles the #355 dual-wrapper
//   fixture rules (fixture-investigations.css) or the chat-surface
//   terminal-history rules (investigation-chat-surface.css).

const investigations = readFileSync(resolve(process.cwd(), "src/console/investigations-page.css"), "utf8");
const fixtureInvestigations = readFileSync(resolve(process.cwd(), "src/console/fixture-investigations.css"), "utf8");
const executionsSheet = readFileSync(resolve(process.cwd(), "src/console/executions-page.css"), "utf8");
const investigationsRules = investigations.replace(/\/\*[\s\S]*?\*\//g, "");

describe("investigations family paired-theme tokens (#354)", () => {
  it("resolves the notes through the shell tokens with the accent-bar demarcation", () => {
    expect(investigationsRules).toMatch(
      /\.kn-inv-loaded-note,[^}]*\{[^}]*color: var\(--kn-muted, #526575\);[^}]*border-left: 3px solid var\(--kn-primary, #087f8c\);[^}]*margin: 0 0 0\.75rem;/,
    );
  });

  it("keeps every painted property on the --kn-* tokens", () => {
    expectPaintedDeclarationsResolveThroughShellTokens(investigationsRules, "investigations family");
  });
});

describe("investigations family composition (#354)", () => {
  it("keeps the primary affordance at body size despite the shell's intro muting", () => {
    // The New-investigation paragraph is a direct grid child the shell
    // mutes as an intro line; the action itself must not shrink to 12px.
    // The button-scoped selector TIES the shell's button rule on
    // specificity and wins the later import — a bare class rule would be
    // cascade-dead against the shell's font: inherit (review r(PR3)-1).
    expect(investigationsRules).toMatch(
      /\.kn-investigations-live button\.kn-inv-new-investigation \{ font-size: 1rem; \}/,
    );
  });

  it("keeps the wide list table's overflow contract local", () => {
    expect(investigationsRules).toMatch(
      /\.kn-inv-table-scroll \{[^}]*overflow-x: auto;/,
    );
    expect(investigationsRules).toMatch(
      /\.kn-investigations-live table \{[^}]*min-width: 720px;/,
    );
  });

  it("unifies the phase-chip vocabulary with the executions family", () => {
    // Owner ruling 2026-12-21: .kn-inv-phase and .kn-exec-phase are ONE
    // pill language (the mock's .pill) — same core declarations in the
    // fixture sheet's dual-wrapper rule and the executions sheet.
    const pillCore = (source: string, selector: string) => {
      const match = source.replace(/\/\*[\s\S]*?\*\//g, "").match(
        new RegExp(selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + "\\s*\\{([^}]*)\\}"),
      );
      expect(match, selector).not.toBeNull();
      return match![1];
    };
    // CodeRabbit r5010064875: parse EXACT declaration names, require every
    // property present in BOTH blocks, and compare the LAST declared value
    // (the CSS cascade's winner) — the earlier whole-value regex let a
    // declaration missing from both blocks read as "" == "", and a
    // duplicated declaration hide its later value.
    const declarations = (block: string) => {
      const map = new Map<string, string>();
      for (const declaration of block.split(";")) {
        const parsed = declaration.match(/^\s*([a-z-]+)\s*:\s*(\S.*?)\s*$/);
        if (parsed) map.set(parsed[1], parsed[2].toLowerCase());
      }
      return map;
    };
    const REQUIRED = ["display", "font-size", "font-weight", "letter-spacing", "text-transform", "padding", "border-radius", "background", "color", "border"] as const;
    const inv = declarations(pillCore(fixtureInvestigations, ":is(.kn-investigation-fixture, .kn-investigations-live) .kn-inv-phase"));
    const exec = declarations(pillCore(executionsSheet, ".kn-exec-phase"));
    for (const property of REQUIRED) {
      expect(inv.get(property), `.kn-inv-phase is missing ${property}`).toBeDefined();
      expect(exec.get(property), `.kn-exec-phase is missing ${property}`).toBeDefined();
    }
    expect(inv).toEqual(exec);
    // The finding's two false-pass scenarios must fail the extractor:
    // (a) a declaration missing from both blocks.
    const noDisplay = declarations("display-x: none; font-weight: 700;");
    expect(noDisplay.get("display")).toBeUndefined();
    // (b) a duplicated declaration — the LAST value wins, not the first.
    expect(declarations("font-size: 1rem; font-size: 2rem;").get("font-size")).toBe("2rem");
  });

  it("styles every mount hook the family's markup renders", () => {
    // The source half of the #357 hook contract: the list root and the
    // workspace view each carry rules (the build tier proves the bundle
    // side). The case view's hook (kn-inv-case) keeps its rules from the
    // #355 dual-wrapper fixture scope — not duplicated here.
    expect(investigationsRules).toMatch(
      /\.kn-investigations-live(?=[{,:.\s>+~)#])/,
    );
    expect(investigationsRules).toMatch(/\.kn-inv-workspace-view(?=[{,:.\s>+~)#])/);
  });

  it("stacks the workspace view's context lines without double spacing", () => {
    expect(investigationsRules).toMatch(
      /\.kn-inv-workspace-view \{[^}]*display: grid;[^}]*gap: 0\.75rem;/,
    );
    expect(investigationsRules).toMatch(/\.kn-inv-workspace-view > \* \{ margin: 0; \}/);
  });

  it("keeps the hands off the fixture and chat-surface contracts", () => {
    // The #355 dual-wrapper rules (kn-inv-case/kn-inv-scope/kn-inv-phase)
    // and the chat-surface terminal-history rules own their surfaces.
    // Substring pins, not bare `.class {` blocks: a descendant restyle
    // (`.kn-inv-case p { … }`) or a variant class
    // (`.kn-inv-workspace-conversation-terminal`) is equally forbidden
    // (review r(PR3)-3 — the block-form pins were structurally blind).
    // Comments are stripped first, so the header's prose mentions of
    // these contracts cannot fail the pin.
    for (const owned of [
      "kn-inv-case",
      "kn-inv-phase",
      "kn-inv-scope",
      "kn-inv-terminal-history",
      "kn-inv-history-transcript",
      "kn-inv-workspace-conversation",
    ]) {
      expect(investigationsRules).not.toContain(owned);
    }
    // The chat-surface note class may appear ONLY inside the :not()
    // exclusion (a reference, not a restyle); a bare restyle block is
    // forbidden.
    expect(investigationsRules).not.toMatch(/\.kn-inv-history-note\s*\{/);
  });

  it("excludes the chat-surface notes from the panel-note treatment", () => {
    // The terminal-history closed-remediation note is chat-surface
    // property; the panel-note arm must carry the :not exclusion.
    expect(investigationsRules).toMatch(
      /\.kn-investigations-live \.kn-foundation-read p\[role="note"\]:not\(\.kn-inv-history-note\)/,
    );
  });
});
