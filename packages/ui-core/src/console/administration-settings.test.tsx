// Business-level tests for the #173 administration and settings screens.
//
// Control objectives:
// - Ownership separation (AC-6/CM-5): browser preferences, platform/GitOps
//   configuration and trusted identity/access context are distinct
//   destinations with distinct owners; unknowns stay unknown. The
//   platform-configuration read was declined upstream (kubernaut#2767,
//   NOT_PLANNED) and the settings.platform screen was retired by the #323
//   contract audit; the hub states that boundary as a static note.
// - Read-only (AU-9/CM-3): no credential, role, token or configuration
//   mutation affordance anywhere; no save/restart/rollback/connection test.
// - Honest state reporting: loading, ready, valid empty, partial, stale,
//   unavailable (+ retry), forbidden; fail-closed without a qualified read.
// - Least privilege (AC-6): direct links fail closed without the area grant;
//   trusted identity comes only from the host-verified session; display
//   fields are explicitly not identity or capability evidence; no secrets
//   or tokens in the browser (ASVS 14.4).

import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { AdministrationScreen } from "./administration-page";
import { SettingsAccessScreen, SettingsConsoleScreen } from "./settings-screens";
import type { AccessContextReadOutcome } from "./settings-screens";
import { parseConsoleRoute } from "./routes";

const access = ["administration", "policies"] as const;
const noAccess = ["overview"] as const;

function routeFor(path: string) {
  const route = parseConsoleRoute(path);
  if (route === null) throw new Error(`route ${path} did not parse`);
  return route;
}

describe("UT-CONSOLE-173-ADMIN: administration hub", () => {
  it("separates the three ownership domains and links their live destinations", () => {
    const navigate = vi.fn();
    render(<AdministrationScreen route={routeFor("/administration")} access={access} navigate={navigate} />);
    expect(screen.getByRole("heading", { name: "Settings", level: 1 })).toBeInTheDocument();
    const consoleLink = screen.getByRole("link", { name: "Open console settings" });
    const accessLink = screen.getByRole("link", { name: "Open access context" });
    expect(consoleLink).toHaveAttribute("href", "/settings/console");
    expect(accessLink).toHaveAttribute("href", "/settings/access");
    fireEvent.click(consoleLink);
    expect(navigate).toHaveBeenCalledWith("/settings/console");
    expect(screen.getByText(/Browser-local appearance and display preferences/i)).toBeInTheDocument();
    expect(screen.getByText(/Operator- and GitOps-managed effective configuration/i)).toBeInTheDocument();
    expect(screen.getByText(/Trusted identity and capability context from the verified session/i)).toBeInTheDocument();
    expect(screen.getByText(/does not manage credentials, roles or platform writes/i)).toBeInTheDocument();
  });

  it("states the declined platform-configuration read as a boundary, not a destination (#323)", () => {
    render(<AdministrationScreen route={routeFor("/administration")} access={access} navigate={vi.fn()} />);
    // kubernaut#2767 closed the sanitized effective-configuration read as
    // NOT_PLANNED: no settings.platform destination may exist or be linked.
    expect(screen.getByText(/sanitized effective-configuration read is not planned upstream \(kubernaut#2767\)/i)).toBeInTheDocument();
    expect(screen.queryByRole("link", { name: "Open platform settings" })).not.toBeInTheDocument();
  });

  it("keeps modified link clicks native", () => {
    const navigate = vi.fn();
    render(<AdministrationScreen route={routeFor("/administration")} access={access} navigate={navigate} />);
    fireEvent.click(screen.getByRole("link", { name: "Open access context" }), { metaKey: true });
    expect(navigate).not.toHaveBeenCalled();
  });

  it("fails closed without the administration area grant", () => {
    render(<AdministrationScreen route={routeFor("/administration")} access={noAccess} navigate={vi.fn()} />);
    expect(screen.getByText(/Settings: Access denied/i)).toBeInTheDocument();
    expect(screen.queryByRole("link", { name: "Open console settings" })).not.toBeInTheDocument();
  });

  it("offers no credential/role/mutation affordances", () => {
    render(<AdministrationScreen route={routeFor("/administration")} access={access} navigate={vi.fn()} />);
    for (const label of [/^assign/i, /^create/i, /^edit/i, /^delete/i, /^save/i, /^restart/i, /^rollback/i, /^rotate/i]) {
      expect(screen.queryByRole("button", { name: label })).not.toBeInTheDocument();
    }
  });

  it("keeps modified settings and case links native across modifier keys", () => {
    const navigate = vi.fn();
    render(<AdministrationScreen route={routeFor("/administration")} access={access} navigate={navigate} />);
    for (const modifiers of [{ metaKey: true }, { ctrlKey: true }, { shiftKey: true }, { altKey: true }]) {
      fireEvent.click(screen.getByRole("link", { name: "Open console settings" }), modifiers);
      fireEvent.click(screen.getByRole("link", { name: "Open access context" }), modifiers);
    }
    expect(navigate).not.toHaveBeenCalled();
  });
});

describe("UT-CONSOLE-173-SETTINGS-CONSOLE: browser preferences screen", () => {
  it("shows the in-memory theme preview and preview toggle as browser-local", () => {
    const onPreviewTheme = vi.fn();
    render(<SettingsConsoleScreen route={routeFor("/settings/console")} access={access} navigate={vi.fn()} theme="light" onPreviewTheme={onPreviewTheme} />);
    expect(screen.getByRole("heading", { name: "Console settings", level: 1 })).toBeInTheDocument();
    expect(screen.getByText("Appearance (in-memory preview): light")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Preview dark theme" }));
    expect(onPreviewTheme).toHaveBeenCalledTimes(1);
    expect(screen.getByText(/browser-local and are not persisted by this console/i)).toBeInTheDocument();
    expect(screen.getByText("UTC display preference: not recorded.")).toBeInTheDocument();
    expect(screen.getByText("Reduced-motion preference: not recorded.")).toBeInTheDocument();
  });

  it("states honestly when the host supplies no theme or preview control", () => {
    render(<SettingsConsoleScreen route={routeFor("/settings/console")} access={access} navigate={vi.fn()} />);
    expect(screen.getByText(/Appearance \(in-memory preview\): Not supplied by this host/i)).toBeInTheDocument();
    expect(screen.getByText(/Theme preview change is not available in this host/i)).toBeInTheDocument();
  });

  it("fails closed without the administration area grant", () => {
    render(<SettingsConsoleScreen route={routeFor("/settings/console")} access={noAccess} navigate={vi.fn()} theme="light" />);
    expect(screen.getByText(/Console settings: Access denied/i)).toBeInTheDocument();
  });
});

describe("UT-CONSOLE-173-SETTINGS-ACCESS: access context screen", () => {
  it("fails closed honestly when no trusted identity read is wired", () => {
    render(<SettingsAccessScreen route={routeFor("/settings/access")} access={access} navigate={vi.fn()} />);
    expect(screen.getByText(/Access context read: Unavailable/i)).toBeInTheDocument();
    expect(screen.getByText(/No trusted identity read is wired in this host/i)).toBeInTheDocument();
    expect(screen.getByText(/No role assignment, token or credential management exists here/i)).toBeInTheDocument();
  });

  it("renders the trusted principal, session-generation presence and honest capability unknown", async () => {
    const read = () => Promise.resolve({
      status: "ready",
      data: { principalKey: "user-alice", authSessionRecorded: true, displayName: "Alice", email: "alice@example.com" },
    } as AccessContextReadOutcome);
    render(<SettingsAccessScreen route={routeFor("/settings/access")} access={access} navigate={vi.fn()} readAccessContext={read} />);
    await waitFor(() => expect(screen.getByText("Trusted principal: user-alice")).toBeInTheDocument());
    expect(screen.getByText("Trusted principal: user-alice")).toBeInTheDocument();
    expect(screen.getByText("Verified session generation: recorded")).toBeInTheDocument();
    expect(screen.getByText("Trusted capabilities: Unknown — no trusted capability source is wired yet.")).toBeInTheDocument();
    expect(screen.getByText(/display fields are not trusted identity or capability evidence/i)).toBeInTheDocument();
  });

  it("keeps an absent session generation honest", async () => {
    const read = () => Promise.resolve({ status: "ready", data: { principalKey: "user-bob", authSessionRecorded: false, displayName: undefined, email: undefined } } as AccessContextReadOutcome);
    render(<SettingsAccessScreen route={routeFor("/settings/access")} access={access} navigate={vi.fn()} readAccessContext={read} />);
    await waitFor(() => expect(screen.getByText("Verified session generation: not recorded")).toBeInTheDocument());
    expect(screen.getByText(/Display name: not supplied · Email: not supplied/i)).toBeInTheDocument();
  });

  it("renders denied and unavailable authentication states distinctly", async () => {
    const denied = () => Promise.resolve({ status: "forbidden", message: "Authentication is required for the access context." } as AccessContextReadOutcome);
    const view = render(<SettingsAccessScreen route={routeFor("/settings/access")} access={access} navigate={vi.fn()} readAccessContext={denied} />);
    await waitFor(() => expect(screen.getByText(/Access context read: Access denied/i)).toBeInTheDocument());
    expect(screen.getByText(/Authentication is required for the access context/i)).toBeInTheDocument();
    view.unmount();
    const unavailable = () => Promise.resolve({ status: "unavailable", message: "The identity source is temporarily unavailable." } as AccessContextReadOutcome);
    render(<SettingsAccessScreen route={routeFor("/settings/access")} access={access} navigate={vi.fn()} readAccessContext={unavailable} />);
    await waitFor(() => expect(screen.getByText(/Access context read: Unavailable/i)).toBeInTheDocument());
    expect(screen.getByText(/The identity source is temporarily unavailable/i)).toBeInTheDocument();
  });

  it("offers an explicit retry from unavailable", async () => {
    const read = vi.fn()
      .mockResolvedValueOnce({ status: "unavailable" } as AccessContextReadOutcome)
      .mockResolvedValueOnce({ status: "ready", data: { principalKey: "user-carol", authSessionRecorded: false, displayName: undefined, email: undefined } } as AccessContextReadOutcome);
    render(<SettingsAccessScreen route={routeFor("/settings/access")} access={access} navigate={vi.fn()} readAccessContext={read as () => Promise<AccessContextReadOutcome>} />);
    await waitFor(() => expect(screen.getByText(/Access context read: Unavailable/i)).toBeInTheDocument());
    fireEvent.click(screen.getByRole("button", { name: /Retry Access context read/i }));
    await waitFor(() => expect(screen.getByText("Trusted principal: user-carol")).toBeInTheDocument());
    expect(read).toHaveBeenCalledTimes(2);
  });

  it("fails closed when the read throws, including synchronously", async () => {
    const rejected = render(<SettingsAccessScreen route={routeFor("/settings/access")} access={access} navigate={vi.fn()} readAccessContext={() => Promise.reject(new Error("boom"))} />);
    await waitFor(() => expect(screen.getByText(/Access context read: Unavailable/i)).toBeInTheDocument());
    rejected.unmount();
    const syncThrow: () => Promise<AccessContextReadOutcome> = () => { throw new Error("sync boom"); };
    const view = render(<SettingsAccessScreen route={routeFor("/settings/access")} access={access} navigate={vi.fn()} readAccessContext={syncThrow} />);
    await waitFor(() => expect(screen.getByText(/Access context read: Unavailable/i)).toBeInTheDocument());
    view.unmount();
  });

  it("fails closed without the administration area grant", () => {
    render(<SettingsAccessScreen route={routeFor("/settings/access")} access={noAccess} navigate={vi.fn()} />);
    expect(screen.getByText(/Access context: Access denied/i)).toBeInTheDocument();
  });

  it("invokes no host read (no provider.getUser) without the administration area grant", async () => {
    const read = vi.fn(() => new Promise<AccessContextReadOutcome>(() => { /* never resolves */ }));
    render(<SettingsAccessScreen route={routeFor("/settings/access")} access={noAccess} navigate={vi.fn()} readAccessContext={read} />);
    await waitFor(() => expect(screen.getByText(/Access context: Access denied/i)).toBeInTheDocument());
    expect(read).not.toHaveBeenCalled();
  });

  it("renders a read identity change as loading, never the previous outcome's data", async () => {
    const first = () => Promise.resolve({ status: "ready", data: { principalKey: "user-alice", authSessionRecorded: true, displayName: "A", email: undefined } } as AccessContextReadOutcome);
    const view = render(<SettingsAccessScreen route={routeFor("/settings/access")} access={access} navigate={vi.fn()} readAccessContext={first} />);
    await waitFor(() => expect(screen.getByText("Trusted principal: user-alice")).toBeInTheDocument());
    const second = () => new Promise<AccessContextReadOutcome>(() => { /* never resolves */ });
    view.rerender(<SettingsAccessScreen route={routeFor("/settings/access")} access={access} navigate={vi.fn()} readAccessContext={second} />);
    expect(screen.getByText(/Access context read: Loading/i)).toBeInTheDocument();
    expect(screen.queryByText("Trusted principal: user-alice")).not.toBeInTheDocument();
  });

  it("offers no token/credential/session mutation affordances", async () => {
    const read = () => Promise.resolve({ status: "ready", data: { principalKey: "user-alice", authSessionRecorded: true, displayName: undefined, email: undefined } } as AccessContextReadOutcome);
    render(<SettingsAccessScreen route={routeFor("/settings/access")} access={access} navigate={vi.fn()} readAccessContext={read} />);
    await waitFor(() => expect(screen.getByText("Trusted principal: user-alice")).toBeInTheDocument());
    for (const label of [/^assign/i, /^revoke/i, /^rotate/i, /^create/i, /^delete/i, /^sign ?out/i, /^log ?out/i]) {
      expect(screen.queryByRole("button", { name: label })).not.toBeInTheDocument();
    }
    // The session-generation value itself is never displayed.
    expect(screen.queryByText(/sid/i)).not.toBeInTheDocument();
  });
});
