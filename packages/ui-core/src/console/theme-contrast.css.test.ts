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
    expect(workflows).toMatch(/\.kn-workflows-page \[role="tab"\]\s*\{[\s\S]*color: var\(--kn-text, #172b3a\);/);
    expect(workflows).toMatch(/\.kn-workflows-page select\s*\{[\s\S]*color: var\(--kn-text, #172b3a\);[\s\S]*background-color: var\(--kn-surface, #fff\);/);
    expect(workflows).toMatch(/\.kn-workflows-page a\s*\{\s*color: var\(--kn-link, #06636d\);/);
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

  it("keeps the copy popover readable on its fixed-white inline background in both themes", () => {
    // InvestigationContext hardcodes background:#fff inline and reads its
    // ink from var(--kn-text-primary); without this pin the dark-theme token
    // override would render light ink on the fixed-light popover. Scoped to
    // the context field so a future themed tooltip is not forced to light
    // ink on a dark surface.
    expect(chat).toMatch(/\.kn-chat \.kn-context-field \[role="tooltip"\]\s*\{[^}]*--kn-text-primary:\s*#151515;/);
  });

  it("activates PatternFly's dark token palette inside the dark chat so in-chat cards follow the shell theme", () => {
    // PF only enables its dark theme via a class on <html>, which CSS cannot
    // set; the chat re-declares PF's own dark globals scoped to the dark
    // chat. Without them the RCA/workflow cards keep light surfaces under
    // dark-theme text. PF's Content component also declares its tokens on
    // :root (frozen against the light globals before inheritance), so those
    // are re-declared inside the scope too. #271 removes this with the
    // PatternFly components themselves.
    expect(chat).toMatch(/\.kn-foundation\[data-theme="dark"\]\s*\.kn-chat\s*\{[^}]*--pf-t--global--background--color--primary--default:\s*var\(--pf-t--global--dark--background--color--200\);/);
    expect(chat).toMatch(/\.kn-foundation\[data-theme="dark"\]\s*\.kn-chat\s*\{[^}]*--pf-t--global--text--color--regular:\s*var\(--pf-t--global--dark--text--color--100\);/);
    expect(chat).toMatch(/\.kn-foundation\[data-theme="dark"\]\s*\.kn-chat\s*\{[^}]*--pf-v6-c-content--Color:\s*var\(--pf-t--global--text--color--regular\);/);
  });
});
