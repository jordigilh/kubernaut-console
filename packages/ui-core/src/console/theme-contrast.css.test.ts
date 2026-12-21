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
const chat = readFileSync(resolve(process.cwd(), "src/styles/kubernaut-chat.css"), "utf8");
// #293: the three chat surfaces whose colors live in TSX inline styles, out
// of reach of the CSS cascade for literals. The pins assert the components
// read the paired theme tokens (so both themes resolve through the cascade)
// instead of hardcoded colors — see the #293 describe below for the
// pyramid-tier rationale.
const chatContainerComponent = readFileSync(resolve(process.cwd(), "src/components/ChatContainer.tsx"), "utf8");
const thinkingPanelComponent = readFileSync(resolve(process.cwd(), "src/components/ThinkingPanel.tsx"), "utf8");
const investigationContextComponent = readFileSync(resolve(process.cwd(), "src/components/InvestigationContext.tsx"), "utf8");

describe("console shell paired-theme contrast tokens (#175)", () => {
  it("themes header links and host header-action buttons instead of UA/PatternFly defaults", () => {
    expect(foundation).toMatch(/\.kn-foundation-header a\s*\{\s*color: var\(--kn-link\);/);
    expect(foundation).toMatch(/\.kn-foundation-header-actions button\s*\{[\s\S]*color: var\(--kn-text\);[\s\S]*background: var\(--kn-surface\);/);
  });

  it("keeps the dark header chrome readable through the same tokens as the light theme", () => {
    // The tokens are defined per data-theme on .kn-foundation; the header
    // rules must reference the tokens (not literal colors) so both themes
    // stay paired. The regexes are bounded to the block ([^}]*) so a dark
    // block that lost its link token cannot pass via a later definition.
    expect(foundation).toMatch(/\.kn-foundation\[data-theme="dark"\]\s*\{[^}]*--kn-link:\s*#79E1DB/);
    expect(foundation).toMatch(/\.kn-foundation\s*\{[^}]*--kn-link:\s*#06636D/);
  });
});

describe("workflows catalog paired-theme contrast tokens (#175)", () => {
  it("themes catalog tabs, selects and links through shell tokens", () => {
    // #354 PR 2: the select/link theming moved from workflows-page.css to
    // the shared shell (foundation.css) — the guarantee is unchanged, the
    // owning layer moved. The tab chrome stays workflows-local (#113).
    expect(workflows).toMatch(/\.kn-workflows-page \[role="tab"\]\s*\{[\s\S]*color: var\(--kn-text, #172b3a\);/);
    expect(foundation).toMatch(
      /\.kn-console-screen select:not\(\.kn-chat \*\)[\s\S]*color: var\(--kn-text, #172b3a\);[\s\S]*background: var\(--kn-surface, #fff\);/,
    );
    expect(foundation).toMatch(
      /\.kn-console-screen a:not\(\.kn-chat \*\) \{ color: var\(--kn-link, #06636d\);/,
    );
  });
});

describe("chat composer keyboard focus indicator (#175)", () => {
  it("carries a visible focus ring on the delegate wrapper after the inner textarea strips its own", () => {
    // The delegate rules intentionally remove every indicator from the
    // textarea; without the wrapper ring the composer — the chat's principal
    // control — has no visible focus at all (WCAG 2.4.7). Both regexes are
    // bounded to their block so a sibling rule with the same declaration
    // cannot satisfy them.
    expect(chat).toMatch(/\.kn-chat \[data-focus-delegate\] textarea:focus-visible\s*\{[^}]*outline: none !important;/);
    expect(chat).toMatch(/\.kn-chat \[data-focus-delegate\]:focus-within\s*\{[^}]*outline: 2px solid var\(--kn-teal-600\);/);
  });
});

// #270 paired light/dark chat-surface theming: the chat used to keep a
// hardcoded light palette regardless of the shell's data-theme, so the dark
// shell rendered a light chat panel (Section-508-adjacent presentation,
// FedRAMP AC-6/AC-12 adjuncts, SOC 2 CC6.1, OWASP ASVS V14.1). The unit tier
// pins the token wiring for every operator-read surface, including the
// message surfaces the browser gate's seeded conversation renders; the
// browser tier (E2E-CONSOLE-175-030, both themes) proves the rendered
// contrast with axe. Regexes are bounded to their blocks so a sibling rule
// with the same declaration cannot satisfy them.

describe("chat surface paired-theme tokens (#270)", () => {
  it("defines light and dark token blocks on .kn-chat with the shell theme overriding the OS preference", () => {
    // Approval-console precedent: OS-preference dark block plus explicit
    // .kn-foundation[data-theme] blocks (specificity 0,3,0 beats the media
    // block's 0,1,0), so a dark-OS session under a light shell stays light.
    expect(chat).toMatch(/^\.kn-chat\s*\{[^}]*--kn-chat-accent-soft:\s*#F0FDFA/m);
    expect(chat).toMatch(/@media \(prefers-color-scheme: dark\)\s*\{\s*\.kn-chat\s*\{[^}]*--kn-chat-accent-soft:\s*#153C43/);
    expect(chat).toMatch(/\.kn-foundation\[data-theme="light"\]\s*\.kn-chat\s*\{[^}]*--kn-chat-accent-soft:\s*#F0FDFA/);
    expect(chat).toMatch(/\.kn-foundation\[data-theme="dark"\]\s*\.kn-chat\s*\{[^}]*--kn-chat-accent-soft:\s*#153C43/);
    // The dark ink and native-control palette (UA scrollbars, caret) must
    // follow the theme, not just the painted surfaces.
    expect(chat).toMatch(/\.kn-foundation\[data-theme="dark"\]\s*\.kn-chat\s*\{[^}]*--kn-text-primary:\s*#E8F0F9/);
    expect(chat).toMatch(/\.kn-foundation\[data-theme="dark"\]\s*\.kn-chat\s*\{[^}]*color-scheme:\s*dark/);
  });

  it("themes every operator-read chat surface through the tokens instead of hardcoded light palettes", () => {
    // Surfaces (chat shell, composer, thinking header, modal).
    expect(chat).toMatch(/\.kn-chat\s*\{[^}]*background: var\(--kn-surface\);/);
    expect(chat).toMatch(/\.kn-input-wrapper\s*\{[^}]*background: var\(--kn-surface\);/);
    expect(chat).toMatch(/\.kn-thinking-header\s*\{[^}]*background: var\(--kn-surface\);/);
    expect(chat).toMatch(/\.kn-modal\s*\{[^}]*background: var\(--kn-surface\);/);
    expect(chat).toMatch(/\.kn-scrollbar-thin::-webkit-scrollbar-thumb\s*\{[^}]*background: var\(--kn-chat-scroll-thumb\);/);
    // Bubbles, welcome state and streaming chrome.
    expect(chat).toMatch(/\.kn-agent-bubble\s*\{[^}]*background: var\(--kn-chat-accent-soft\);/);
    expect(chat).toMatch(/\.kn-welcome-modes\s*\{[^}]*background: var\(--kn-chat-accent-soft\);/);
    expect(chat).toMatch(/\.kn-typing\s*\{[^}]*background: var\(--kn-chat-accent-soft\);/);
    expect(chat).toMatch(/\.kn-agent-cta\s*\{[^}]*background: var\(--kn-chat-accent-soft\);[^}]*color: var\(--kn-chat-accent-deep\);/);
    expect(chat).toMatch(/\.kn-welcome h2\s*\{[^}]*color: var\(--kn-chat-welcome-heading\);/);
    expect(chat).toMatch(/\.kn-welcome p\s*\{[^}]*color: var\(--kn-chat-welcome-body\);/);
    expect(chat).toMatch(/\.kn-welcome-mode-btn\s*\{[^}]*color: var\(--kn-chat-welcome-body\);/);
    // Status, phase and markdown content (renders on both the accent-soft
    // bubble and the surface-secondary thinking body).
    expect(chat).toMatch(/\.kn-phase-label\s*\{[^}]*color: var\(--kn-chat-accent-strong\);/);
    expect(chat).toMatch(/\.kn-workflow-skeleton-header strong\s*\{[^}]*color: var\(--kn-chat-accent-deep\);/);
    expect(chat).toMatch(/\.kn-reasoning-content-label\s*\{[^}]*color: var\(--kn-chat-accent-deep\);/);
    expect(chat).toMatch(/\.kn-markdown h1\s*\{[^}]*color: var\(--kn-chat-accent-deep\);/);
    expect(chat).toMatch(/\.kn-markdown h2\s*\{[^}]*color: var\(--kn-chat-accent-deep\);/);
    expect(chat).toMatch(/\.kn-markdown h3\s*\{[^}]*color: var\(--kn-chat-accent-deep\);/);
    expect(chat).toMatch(/\.kn-markdown a\s*\{\s*color: var\(--kn-chat-link\);/);
    // Welcome-state details the browser gate measures only before the
    // seeded conversation replaces the panel: the pattern chip (whose whole
    // justification is a contrast remediation), caption, icon and hover.
    expect(chat).toMatch(/\.kn-welcome-mode-pattern\s*\{[^}]*color: var\(--kn-chat-accent-deep\);/);
    expect(chat).toMatch(/\.kn-welcome-mode-caption\s*\{[^}]*color: var\(--kn-chat-welcome-body\);/);
    expect(chat).toMatch(/\.kn-welcome-icon\s*\{[^}]*background: var\(--kn-chat-welcome-icon-bg\);/);
    expect(chat).toMatch(/\.kn-welcome-icon svg\s*\{[^}]*color: var\(--kn-chat-accent-strong\);/);
    expect(chat).toMatch(/\.kn-welcome-mode-btn:hover\s*\{[^}]*background: var\(--kn-chat-welcome-hover\);/);
    // Error banner.
    expect(chat).toMatch(/\.kn-error\s*\{[^}]*background: var\(--kn-chat-danger-bg\);[^}]*color: var\(--kn-chat-danger\);/);
    // Composer control focus rings stay ≥3:1 on both surfaces (blue-500 was
    // 2.84:1 on dark; WCAG 1.4.11 non-text).
    expect(chat).toMatch(/\.kn-send-btn:focus-visible\s*\{[^}]*outline: 2px solid var\(--kn-chat-send-focus\);/);
    expect(chat).toMatch(/\.kn-attach-btn:focus-visible\s*\{[^}]*outline: 2px solid var\(--kn-chat-send-focus\);/);
    // Markdown table cells carry explicit ink so the OS-dark standalone chat
    // (no .kn-foundation ancestor) cannot fall back to UA black on dark cells.
    expect(chat).toMatch(/\.kn-markdown td\s*\{[^}]*color: var\(--kn-text-primary\);/);
  });

  it("themes the #271 card primitives through the paired tokens instead of any PatternFly base.css fallthrough", () => {
    // #271 removed @patternfly/react-core (components + base.css import)
    // from the chat: the RCA/workflow/verification/approval cards now
    // render kn- primitives whose every color resolves through the paired
    // tokens, so the dark theme needs no vendored PF palette. The pins
    // assert (a) the vendored PF dark block is gone entirely, (b) the
    // primitives reference the tokens (not literals) so both themes stay
    // paired, and (c) the new primitive tokens exist in every paired
    // block — the same per-block typo guard as the #293 tokens.
    expect(chat).not.toMatch(/--pf-t--|--pf-v6/);
    expect(chat).toMatch(/\.kn-chat \.kn-card\s*\{[^}]*background: var\(--kn-surface\);/);
    expect(chat).toMatch(/\.kn-chat \.kn-badge--red\s*\{[^}]*background: var\(--kn-chat-danger-bg\);[^}]*color: var\(--kn-chat-danger\);/);
    expect(chat).toMatch(/\.kn-chat \.kn-btn--primary\s*\{[^}]*background: var\(--kn-chat-accent-strong\);[^}]*color: var\(--kn-chat-btn-primary-fg\);/);
    expect(chat).toMatch(/\.kn-chat \.kn-text-input\s*\{[^}]*background: var\(--kn-surface\);[^}]*color: var\(--kn-text-primary\);/);
    expect(chat).toMatch(/\.kn-chat \.kn-progress__bar\s*\{[^}]*background: var\(--kn-chat-accent-strong\);/);
    // New primitive tokens pinned in every one of the five blocks.
    expect(chat).toMatch(/^:root\s*\{[^}]*--kn-chat-success-fg:\s*#15803D/m);
    expect(chat).toMatch(/^\.kn-chat\s*\{[^}]*--kn-chat-success-fg:\s*#15803D/m);
    expect(chat).toMatch(/@media \(prefers-color-scheme: dark\)\s*\{\s*\.kn-chat\s*\{[^}]*--kn-chat-success-fg:\s*#86EFAC/);
    expect(chat).toMatch(/\.kn-foundation\[data-theme="light"\]\s*\.kn-chat\s*\{[^}]*--kn-chat-success-fg:\s*#15803D/);
    expect(chat).toMatch(/\.kn-foundation\[data-theme="dark"\]\s*\.kn-chat\s*\{[^}]*--kn-chat-success-fg:\s*#86EFAC/);
    expect(chat).toMatch(/^\.kn-chat\s*\{[^}]*--kn-chat-btn-primary-fg:\s*#FFFFFF/m);
    expect(chat).toMatch(/@media \(prefers-color-scheme: dark\)\s*\{\s*\.kn-chat\s*\{[^}]*--kn-chat-btn-primary-fg:\s*#0A2B29/);
    expect(chat).toMatch(/\.kn-foundation\[data-theme="dark"\]\s*\.kn-chat\s*\{[^}]*--kn-chat-btn-danger-fg:\s*#2A1518/);
  });

  it("gives the unlabelled fields a border that clears 3:1 against their own surface (#271 CodeRabbit F6)", () => {
    // A text field's border is its only visual boundary when the fill matches
    // the surrounding surface: 1.19:1 light and 1.75:1 dark failed WCAG
    // 1.4.11 for the approval/escalation reason fields and the composer. The
    // helper computes the ratio from the block's own --kn-surface rather than
    // pinning a literal that would silently rot if a surface value changed.
    const blocks = [
      { name: ":root", re: /^:root\s*\{([^}]*)\}/m },
      { name: ".kn-chat", re: /^\.kn-chat\s*\{([^}]*)\}/m },
      { name: "media dark", re: /@media \(prefers-color-scheme: dark\)\s*\{\s*\.kn-chat\s*\{([^}]*)\}/ },
      { name: "theme light", re: /\.kn-foundation\[data-theme="light"\]\s*\.kn-chat\s*\{([^}]*)\}/ },
      { name: "theme dark", re: /\.kn-foundation\[data-theme="dark"\]\s*\.kn-chat\s*\{([^}]*)\}/ },
    ];
    for (const block of blocks) {
      const body = chat.match(block.re)?.[1];
      expect(body, `${block.name} block missing`).toBeTruthy();
      const surface = body!.match(/--kn-surface:\s*(#[0-9A-Fa-f]{6})/)?.[1];
      const border = body!.match(/--kn-chat-input-border:\s*(#[0-9A-Fa-f]{6})/)?.[1];
      expect(surface, `${block.name} declares no --kn-surface`).toBeTruthy();
      expect(border, `${block.name} declares no --kn-chat-input-border`).toBeTruthy();
      expect(contrastRatio(border!, surface!), `${block.name} border/surface contrast`).toBeGreaterThanOrEqual(3);
    }
    // Wiring: a token nobody applies would pass the loop above and fix nothing.
    expect(chat).toMatch(/\.kn-chat \.kn-text-input\s*\{[^}]*border: 1px solid var\(--kn-chat-input-border\);/);
    expect(chat).toMatch(/\.kn-input-wrapper\s*\{[^}]*border: 1px solid var\(--kn-chat-input-border\);/);
    // Focus moves to the send-focus token: blue-500 measured 2.84:1 on dark,
    // weaker than the new resting border.
    expect(chat).toMatch(/\.kn-input-wrapper:focus-within\s*\{[^}]*border-color: var\(--kn-chat-send-focus\);/);
    expect(chat).not.toMatch(/\.kn-input-wrapper:focus-within\s*\{[^}]*--kn-blue-500/);
  });

  it("declares the border-box model the chat stylesheet assumes (#271 CodeRabbit F5)", () => {
    // Production inherits the reset from `.kn-foundation *`; Storybook and bare
    // embedders do not, where the reason text field measured 50px instead of
    // production's 36px and the composer wrapper 66px instead of 54px.
    // (`button` is already border-box via the UA sheet — it is not the case.)
    expect(chat).toMatch(/\.kn-chat,\s*\.kn-chat \*,\s*\.kn-chat \*::before,\s*\.kn-chat \*::after\s*\{[^}]*box-sizing:\s*border-box/);
    // Badges carry unbounded content (policy rule ids), so the box needs to
    // break them rather than let max-width clip and overflow.
    expect(chat).toMatch(/\.kn-chat \.kn-badge\s*\{[^}]*overflow-wrap:\s*anywhere;/);
  });
});

// WCAG 2.x relative luminance / contrast. Eight lines, one consumer.
function luminance(hex: string): number {
  const channels = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255);
  const [r, g, b] = channels.map((c) => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4));
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}
function contrastRatio(a: string, b: string): number {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
}

// #293 tokenization of the chat surfaces whose colors live in TSX inline
// styles, out of reach of the #270 CSS-only cascade for literals. The unit
// tier pins that the components read the paired --kn-chat-* theme tokens
// (so both themes resolve through the cascade) and that the tokens exist in
// every paired block with AA-meeting values; the browser tier
// (E2E-CONSOLE-175-030) proves the token-block machinery end-to-end and
// measures the thinking panel its seeded conversation renders. The banners
// and the copy popover are unreachable in that gate without behavior
// fixtures (forced connection loss, a click interaction), which is out of
// theming-only scope — their coverage lives here. Control objectives:
// FedRAMP AC-6/AC-12 presentation adjuncts (Section 508), SOC 2 CC6.1,
// OWASP ASVS V14.1 — scoped engineering evidence, not a certification.

describe("chat inline-style tokenization (#293)", () => {
  it("themes the copy popover through the paired tokens instead of a fixed-white inline surface", () => {
    // #293: InvestigationContext's popover previously hardcoded
    // background:#fff inline, which forced the #270 CSS pin (removed below)
    // to keep its ink readable in dark. The popover now reads the themed
    // surface/ink/edge/elevation tokens, so the cascade themes it and the
    // pin would fight the dark popover (dark surface, light ink).
    expect(investigationContextComponent).not.toMatch(/background:\s*"#fff"/);
    expect(investigationContextComponent).toMatch(/background:\s*"var\(--kn-surface\)"/);
    expect(investigationContextComponent).toMatch(/color:\s*"var\(--kn-text-primary\)"/);
    expect(investigationContextComponent).toMatch(/border:\s*"1px solid var\(--kn-border\)"/);
    // Elevation must follow the theme too: the old fixed 15% black shadow is
    // invisible on the dark canvas, and the themed --kn-border edge alone
    // (~1.75:1 on the dark surface) would not satisfy 1.4.11's second
    // visual indicator requirement.
    expect(investigationContextComponent).toMatch(/boxShadow:\s*"var\(--kn-chat-tooltip-shadow\)"/);
    // The #270 workaround pin must be gone — it would wash out the themed
    // popover's dark-surface ink.
    expect(chat).not.toMatch(/\.kn-chat \.kn-context-field \[role="tooltip"\]/);
  });

  it("defines paired light/dark status-banner, dim-ink and tooltip-shadow tokens in every theme block", () => {
    // #293: the banners render on the fixed teal --kn-teal-700 header in
    // BOTH themes, where the legacy bare #fef08a (3.89:1) and #fecaca
    // (3.13:1) were sub-AA in both themes (WCAG 1.4.3). The pill surface
    // carries its own bg/fg so the ink passes 4.5:1 inside the pill:
    // warning light #92400E on #FEF3C7 = 6.37:1, dark #FCD34D on #3B2F14 =
    // 9.09:1; danger reuses --kn-chat-danger(-bg) (light 5.91:1, dark
    // 8.48:1). --kn-chat-text-dim: light #6A6E73 ≥4.9:1 on both light
    // surfaces, dark #8B9BB0 5.58:1 on the dark surface; its :root default
    // is the AA value so standalone (Storybook) ThinkingPanel renders don't
    // fall back to the legacy 2.45:1 #A3A6A9. Regexes bounded per block so
    // a sibling definition cannot satisfy them.
    expect(chat).toMatch(/^:root\s*\{[^}]*--kn-chat-text-dim:\s*#6A6E73/m);
    expect(chat).toMatch(/^\.kn-chat\s*\{[^}]*--kn-chat-text-dim:\s*#6A6E73/m);
    expect(chat).toMatch(/@media \(prefers-color-scheme: dark\)\s*\{\s*\.kn-chat\s*\{[^}]*--kn-chat-text-dim:\s*#8B9BB0/);
    expect(chat).toMatch(/\.kn-foundation\[data-theme="light"\]\s*\.kn-chat\s*\{[^}]*--kn-chat-text-dim:\s*#6A6E73/);
    expect(chat).toMatch(/\.kn-foundation\[data-theme="dark"\]\s*\.kn-chat\s*\{[^}]*--kn-chat-text-dim:\s*#8B9BB0/);
    // Every new token is pinned in every one of the five blocks: a value
    // typo in any single block (e.g. a light block keeping a dark ink)
    // would otherwise pass these pins while rendering wrong inside that
    // theme only — and these unit pins are the banners' and popover's
    // entire coverage.
    expect(chat).toMatch(/^:root\s*\{[^}]*--kn-chat-status-warning-bg:\s*#FEF3C7/m);
    expect(chat).toMatch(/^\.kn-chat\s*\{[^}]*--kn-chat-status-warning-bg:\s*#FEF3C7/m);
    expect(chat).toMatch(/@media \(prefers-color-scheme: dark\)\s*\{\s*\.kn-chat\s*\{[^}]*--kn-chat-status-warning-bg:\s*#3B2F14/);
    expect(chat).toMatch(/\.kn-foundation\[data-theme="light"\]\s*\.kn-chat\s*\{[^}]*--kn-chat-status-warning-bg:\s*#FEF3C7/);
    expect(chat).toMatch(/\.kn-foundation\[data-theme="dark"\]\s*\.kn-chat\s*\{[^}]*--kn-chat-status-warning-bg:\s*#3B2F14/);
    expect(chat).toMatch(/^:root\s*\{[^}]*--kn-chat-status-warning-fg:\s*#92400E/m);
    expect(chat).toMatch(/^\.kn-chat\s*\{[^}]*--kn-chat-status-warning-fg:\s*#92400E/m);
    expect(chat).toMatch(/@media \(prefers-color-scheme: dark\)\s*\{\s*\.kn-chat\s*\{[^}]*--kn-chat-status-warning-fg:\s*#FCD34D/);
    expect(chat).toMatch(/\.kn-foundation\[data-theme="light"\]\s*\.kn-chat\s*\{[^}]*--kn-chat-status-warning-fg:\s*#92400E/);
    expect(chat).toMatch(/\.kn-foundation\[data-theme="dark"\]\s*\.kn-chat\s*\{[^}]*--kn-chat-status-warning-fg:\s*#FCD34D/);
    expect(chat).toMatch(/^:root\s*\{[^}]*--kn-chat-status-warning-glow:\s*rgba\(146, 64, 14, 0\.25\)/m);
    expect(chat).toMatch(/^\.kn-chat\s*\{[^}]*--kn-chat-status-warning-glow:\s*rgba\(146, 64, 14, 0\.25\)/m);
    expect(chat).toMatch(/@media \(prefers-color-scheme: dark\)\s*\{\s*\.kn-chat\s*\{[^}]*--kn-chat-status-warning-glow:\s*rgba\(252, 211, 77, 0\.25\)/);
    expect(chat).toMatch(/\.kn-foundation\[data-theme="light"\]\s*\.kn-chat\s*\{[^}]*--kn-chat-status-warning-glow:\s*rgba\(146, 64, 14, 0\.25\)/);
    expect(chat).toMatch(/\.kn-foundation\[data-theme="dark"\]\s*\.kn-chat\s*\{[^}]*--kn-chat-status-warning-glow:\s*rgba\(252, 211, 77, 0\.25\)/);
    expect(chat).toMatch(/^:root\s*\{[^}]*--kn-chat-tooltip-shadow:\s*0 4px 12px rgba\(0, 0, 0, 0\.15\)/m);
    expect(chat).toMatch(/^\.kn-chat\s*\{[^}]*--kn-chat-tooltip-shadow:\s*0 4px 12px rgba\(0, 0, 0, 0\.15\)/m);
    expect(chat).toMatch(/@media \(prefers-color-scheme: dark\)\s*\{\s*\.kn-chat\s*\{[^}]*--kn-chat-tooltip-shadow:\s*0 4px 12px rgba\(0, 0, 0, 0\.55\)/);
    expect(chat).toMatch(/\.kn-foundation\[data-theme="light"\]\s*\.kn-chat\s*\{[^}]*--kn-chat-tooltip-shadow:\s*0 4px 12px rgba\(0, 0, 0, 0\.15\)/);
    expect(chat).toMatch(/\.kn-foundation\[data-theme="dark"\]\s*\.kn-chat\s*\{[^}]*--kn-chat-tooltip-shadow:\s*0 4px 12px rgba\(0, 0, 0, 0\.55\)/);
    // The danger pill reuses the #270 danger tokens, whose per-block values
    // were never pinned (#270 pinned only the .kn-error selector). Four of
    // the six banners depend on them, so they get the same per-block typo
    // guard (light #B91C1C on #FEF2F2 = 5.91:1, dark #FF9A9A on #2A1518 =
    // 8.48:1).
    expect(chat).toMatch(/^\.kn-chat\s*\{[^}]*--kn-chat-danger:\s*#B91C1C/m);
    expect(chat).toMatch(/^\.kn-chat\s*\{[^}]*--kn-chat-danger-bg:\s*#FEF2F2/m);
    expect(chat).toMatch(/@media \(prefers-color-scheme: dark\)\s*\{\s*\.kn-chat\s*\{[^}]*--kn-chat-danger:\s*#FF9A9A/);
    expect(chat).toMatch(/@media \(prefers-color-scheme: dark\)\s*\{\s*\.kn-chat\s*\{[^}]*--kn-chat-danger-bg:\s*#2A1518/);
    expect(chat).toMatch(/\.kn-foundation\[data-theme="light"\]\s*\.kn-chat\s*\{[^}]*--kn-chat-danger:\s*#B91C1C/);
    expect(chat).toMatch(/\.kn-foundation\[data-theme="light"\]\s*\.kn-chat\s*\{[^}]*--kn-chat-danger-bg:\s*#FEF2F2/);
    expect(chat).toMatch(/\.kn-foundation\[data-theme="dark"\]\s*\.kn-chat\s*\{[^}]*--kn-chat-danger:\s*#FF9A9A/);
    expect(chat).toMatch(/\.kn-foundation\[data-theme="dark"\]\s*\.kn-chat\s*\{[^}]*--kn-chat-danger-bg:\s*#2A1518/);
  });

  it("themes the connection-loss status banners through the pill tokens with ARIA semantics and pulse preserved", () => {
    // #293: the six status spans (statusConnection reconnecting/error/
    // not_found; connectionStatus reconnecting/lost/interrupted) previously
    // read bare inline #fef08a/#fecaca. They now render the pill classes
    // whose bg/fg hit AA in both themes. role=status, the text content and
    // the kn-pulse animation are behavioral presentation contracts of the
    // banners and must stay exactly as they were.
    expect(chatContainerComponent).not.toMatch(/#fef08a|#fecaca/);
    expect((chatContainerComponent.match(/className="kn-status-pill-warning"/g) ?? []).length).toBe(2);
    expect((chatContainerComponent.match(/className="kn-status-pill-danger"/g) ?? []).length).toBe(4);
    expect((chatContainerComponent.match(/className="kn-status-pill-(?:warning|danger)"[^>]*role="status"/g) ?? []).length).toBe(6);
    // #293/CodeRabbit: the reconnecting banners keep their 2s infinite pulse
    // but on the glow-ring keyframe, NOT the opacity-based kn-pulse — the
    // 0.5-opacity keyframe composites pill text and background onto the
    // teal header, dropping mid-cycle text contrast to ~3.07:1 light /
    // ~3.05:1 dark. box-shadow does not touch the ink/surface pair, so the
    // AA ratios hold through the whole animation cycle.
    expect((chatContainerComponent.match(/animation: "kn-status-pill-pulse 2s infinite"/g) ?? []).length).toBe(2);
    expect(chatContainerComponent).not.toMatch(/animation: "kn-pulse/);
    // The glow ring reads the paired per-theme token and the keyframe must
    // never animate opacity on the pill.
    expect(chat).toMatch(/@keyframes kn-status-pill-pulse\s*\{[^}]*box-shadow:\s*0 0 0 0 transparent;\s*\}\s*50%\s*\{[^}]*box-shadow:\s*0 0 0 4px var\(--kn-chat-status-warning-glow\);/);
    expect(chat).not.toMatch(/@keyframes kn-status-pill-pulse\s*\{[^}]*opacity/);
    // The pill colorways resolve through the paired tokens (independent of
    // the header's theme-invariant teal); the pill edge against teal is
    // decorative — the text conveys the state.
    expect(chat).toMatch(/\.kn-status-pill-warning\s*\{[^}]*background: var\(--kn-chat-status-warning-bg\);[^}]*color: var\(--kn-chat-status-warning-fg\);/);
    expect(chat).toMatch(/\.kn-status-pill-danger\s*\{[^}]*background: var\(--kn-chat-danger-bg\);[^}]*color: var\(--kn-chat-danger\);/);
  });

  it("themes the thinking panel's dots, elapsed time and tool-call ink through chat tokens", () => {
    // #293: ThinkingPanel reads colors inline, so the literals must be
    // token reads for the paired themes to reach them. The dots are
    // decorative (no text, outside the button's accessible name) and only
    // need 3:1 non-text in 1.4.11: --kn-chat-accent-strong is 4.52:1 on the
    // light header surface and 8.44:1 on the dark one. The elapsed-time
    // span renders on the thinking-header --kn-surface and the tool-call
    // <code> on the thinking body --kn-surface-secondary;
    // --kn-chat-text-dim passes 4.5:1 on all four surfaces across both
    // themes.
    expect(thinkingPanelComponent).not.toMatch(/var\(--kn-teal-600\)|var\(--kn-text-dim\)/);
    expect((thinkingPanelComponent.match(/background: "var\(--kn-chat-accent-strong\)"/g) ?? []).length).toBe(3);
    expect(thinkingPanelComponent).toMatch(/color: "var\(--kn-chat-text-dim\)"/);
  });
});
