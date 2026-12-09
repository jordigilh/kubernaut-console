import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

// #270 paired chat theming: the chat surface follows the shell's data-theme
// instead of pinning a white panel inside the dark console. The unit tier
// pins the presence of the paired token blocks (approval-console.css
// precedent); the browser tier proves the rendered result — theme
// propagation without remounting the chat (chat-theme.production.spec.ts)
// and axe color-contrast in both themes (E2E-CONSOLE-175-030).

const css = readFileSync(resolve(process.cwd(), "src/styles/kubernaut-chat.css"), "utf8");

describe("chat surface paired light/dark theming (#270)", () => {
  it("scopes the chat theme tokens to .kn-chat so the shell palette is never shadowed", () => {
    // The chat defines its own presentation tokens on its own subtree; a
    // :root-level chat token would leak into the shell's surfaces.
    expect(css).toMatch(/\.kn-chat\s*\{[^}]*--kn-chat-bg:\s*#fff;/);
    expect(css).not.toMatch(/:root\s*\{[^}]*--kn-chat-/);
  });

  it("themes the chat shell surface through tokens instead of literal white", () => {
    expect(css).toMatch(/\.kn-chat\s*\{[^}]*background: var\(--kn-chat-bg\);[^}]*border: 1px solid var\(--kn-chat-border\);/);
    // The composer wrapper is the chat's principal control surface: it must
    // not fall back to a literal light background on the dark canvas.
    expect(css).toMatch(/\.kn-input-wrapper\s*\{[^}]*background: var\(--kn-chat-bg\);/);
  });

  it("re-maps the paired dark palette under the dark shell theme", () => {
    expect(css).toMatch(
      /\.kn-foundation\[data-theme="dark"\] \.kn-chat\s*\{[^}]*--kn-chat-bg:\s*#182334;[^}]*--kn-chat-text:\s*#E8F0F9;[^}]*--kn-chat-accent:\s*#4DD0CD;[^}]*color-scheme:\s*dark;/,
    );
  });

  it("keeps the light shell theme explicit so a dark OS preference cannot bleed into a light shell", () => {
    expect(css).toMatch(
      /\.kn-foundation\[data-theme="light"\] \.kn-chat\s*\{[^}]*--kn-chat-bg:\s*#fff;[^}]*--kn-chat-text:\s*#151515;[^}]*color-scheme:\s*light;/,
    );
  });

  it("follows the OS color scheme when the chat is embedded without the shell", () => {
    expect(css).toMatch(
      /@media \(prefers-color-scheme: dark\)[\s\S]*?\.kn-chat\s*\{[^}]*--kn-chat-bg:\s*#182334;[^}]*color-scheme:\s*dark;/,
    );
  });

  it("keeps every theme-relevant chat rule on chat-scoped tokens, not the standalone :root palette", () => {
    // The :root palette stays for standalone light use (and the decorative
    // teal-400 reasoning rule), but no theme-relevant chat rule may consume
    // it directly: a direct reference would be theme-invariant and re-create
    // the #270 gap (light chrome inside the dark shell).
    const rules = css.replace(/\/\*[\s\S]*?\*\//g, "");
    for (const legacy of [
      "var(--kn-border)",
      "var(--kn-surface)",
      "var(--kn-surface-secondary)",
      "var(--kn-text-primary)",
      "var(--kn-text-secondary)",
      "var(--kn-text-muted)",
      "var(--kn-text-dim)",
      "var(--kn-user-bubble)",
      "var(--kn-user-text)",
      "var(--kn-teal-50)",
      "var(--kn-teal-200)",
      "var(--kn-teal-600)",
      "var(--kn-teal-700)",
      "var(--kn-teal-800)",
      "var(--kn-teal-900)",
    ]) {
      expect(rules, legacy).not.toContain(legacy);
    }
  });
});
