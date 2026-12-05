// Business-level tests for the #173 renderer-registry entries
// (administration/settings screens and the policy-context screen).
//
// Control objective (AC-6 / fail-closed mounting): a screen renders its
// purpose-built renderer only when the host supplies the matching context
// group; without it the registry returns undefined so the honest
// not-live-ready fallback mounts — never fixture data, never a silently
// half-wired screen.

import { render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { consoleScreenRenderers } from "./screen-renderers";
import { parseConsoleRoute } from "./routes";
import type { PolicyContextReadOutcome } from "./policy-context-read";

const access = ["administration", "policies"] as const;
const administration = { access, navigate: vi.fn() };

function route(path: string) {
  const parsed = parseConsoleRoute(path);
  if (parsed === null) throw new Error(`route ${path} did not parse`);
  return parsed;
}

describe("UT-CONSOLE-173-RENDERERS: #173 renderer registry entries", () => {
  it("mounts the administration and settings screens with the administration context", () => {
    for (const [screenId, path, heading] of [
      ["administration", "/administration", "Administration"],
      ["settings.console", "/settings/console", "Console settings"],
      ["settings.platform", "/settings/platform", "Platform settings"],
      ["settings.access", "/settings/access", "Access context"],
    ] as const) {
      const node = consoleScreenRenderers[screenId]?.(route(path), { administration });
      expect(node).toBeDefined();
      render(node as React.ReactElement);
      expect(screen.getByRole("heading", { name: heading, level: 1 })).toBeInTheDocument();
    }
  });

  it("returns undefined for the settings screens without the administration context (not-live-ready fallback)", () => {
    for (const screenId of ["administration", "settings.console", "settings.platform", "settings.access"] as const) {
      const path = { administration: "/administration", "settings.console": "/settings/console", "settings.platform": "/settings/platform", "settings.access": "/settings/access" }[screenId];
      expect(consoleScreenRenderers[screenId]?.(route(path), {})).toBeUndefined();
    }
  });

  it("mounts the policy-context screen only with the host-injected read", () => {
    const read = () => Promise.resolve({ status: "ready" } as PolicyContextReadOutcome);
    const node = consoleScreenRenderers["policies.approval"]?.(route("/policies/approval"), { policyContext: { access, navigate: vi.fn(), readPolicyContext: read } });
    expect(node).toBeDefined();
    render(node as React.ReactElement);
    expect(screen.getByRole("heading", { name: "Policy context", level: 1 })).toBeInTheDocument();
    expect(consoleScreenRenderers["policies.approval"]?.(route("/policies/approval"), {})).toBeUndefined();
    expect(consoleScreenRenderers["policies.approval"]?.(route("/policies/approval"), { policyContext: { access, navigate: vi.fn() } })).toBeUndefined();
  });

  it("passes the theme preview controls through to the console-settings screen", () => {
    const node = consoleScreenRenderers["settings.console"]?.(route("/settings/console"), { administration: { ...administration, theme: "dark", onPreviewTheme: vi.fn() } });
    render(node as React.ReactElement);
    expect(screen.getByText("Appearance (in-memory preview): dark")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Preview light theme" })).toBeInTheDocument();
  });
});
